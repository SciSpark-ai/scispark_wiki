import { clampLimit, SOURCE_FETCH_TIMEOUT_MS } from "./types"
import { openAlexSubfield } from "../trending/openalex-subfields"
import { openAlexField } from "../trending/openalex-fields"
import { PaperSourceError, nonEmpty, normalizeDoi, type PaperAuthor, type PaperRecord, type PaperSourceQuality } from "./types"
import { feedExclusionReason } from "./eligibility"

const OPENALEX_WORKS_URL = "https://api.openalex.org/works"
const MAX_FIELDS = 5
// Max group_by page size per OpenAlex's docs — one grouped request covers up
// to 200 daily buckets, comfortably spanning trending's 8-week (56-day) window.
const GROUP_BY_PER_PAGE = 200

interface OpenAlexAuthor {
  id?: string | null
  display_name?: string | null
}

interface OpenAlexAuthorship {
  author?: OpenAlexAuthor | null
}

interface OpenAlexSourceSummaryStats {
  "2yr_mean_citedness"?: number | null
  h_index?: number | null
}

interface OpenAlexSource {
  display_name?: string | null
  is_core?: boolean | null
  is_in_doaj?: boolean | null
  type?: string | null
  summary_stats?: OpenAlexSourceSummaryStats | null
}

interface OpenAlexPrimaryLocation {
  source?: OpenAlexSource | null
  pdf_url?: string | null
}

interface OpenAlexOpenAccess {
  oa_url?: string | null
}

interface OpenAlexTopic {
  display_name?: string | null
  score?: number | null
}

interface OpenAlexIds {
  doi?: string | null
}

export interface OpenAlexCountByYear {
  year?: number | null
  cited_by_count?: number | null
}

interface OpenAlexWork {
  type?: string | null
  is_retracted?: boolean
  id?: string | null
  doi?: string | null
  display_name?: string | null
  publication_year?: number | null
  publication_date?: string | null
  ids?: OpenAlexIds | null
  primary_location?: OpenAlexPrimaryLocation | null
  open_access?: OpenAlexOpenAccess | null
  authorships?: OpenAlexAuthorship[] | null
  cited_by_count?: number | null
  counts_by_year?: OpenAlexCountByYear[] | null
  topics?: OpenAlexTopic[] | null
  abstract_inverted_index?: Record<string, number[]> | null
}

export interface BreakoutWorkCandidate {
  type?: string | null
  is_retracted?: boolean
  publication_year?: number | null
  publication_date?: string | null
  cited_by_count?: number | null
  counts_by_year?: OpenAlexCountByYear[] | null
}

interface OpenAlexWorksResponse {
  results?: OpenAlexWork[] | null
  meta?: { count?: number } | null
}

export interface OpenAlexQuery {
  query: string
  limit?: number
  fromDate?: string
  toDate?: string
  /**
   * Ranking preference, chosen upstream by intent extraction: "date" →
   * newest-first (sort=publication_date:desc); "relevance" or omitted →
   * OpenAlex's default relevance_score ranking for a `search` query.
   */
  sort?: "relevance" | "date"
}

/**
 * A works request scoped by OpenAlex ENTITY ids rather than (or in addition to)
 * free text — see `searchTopCitedWorks`. At least one of `query`/`topicId`/
 * `fieldId` should be set; a bare date window would return the whole corpus.
 */
export interface TopCitedWorksQuery {
  /** Optional free-text `search=` scope. Omitted → no `search` param at all. */
  query?: string
  /** `primary_topic.id:` filter — a topic key as returned by `groupWorksByTopic`. */
  topicId?: string
  /** `primary_topic.field.id:` filter — a field key as returned by `groupWorksByTopicField`. */
  fieldId?: string
  /** Optional union of subfields inside the selected parent field. */
  subfieldIds?: string[]
  fromDate: string
  toDate: string
  limit?: number
  /**
   * When true, exclude non-research breakout work types and misdated /
   * re-indexed historical works whose `counts_by_year` show citations before
   * publication or large unattributed historical citation totals.
   */
  excludeAnomalousCitations?: boolean
}

/** Drops OpenAlex's journal-/issue-level records, which are venues rather than papers. */
const NON_PARATEXT_FILTER = "is_paratext:false"
/** Drops retracted records at query time so citation-ranked strips never surface them. */
const NON_RETRACTED_FILTER = "is_retracted:false"
const CITED_BY_COUNT_DESC = "cited_by_count:desc"

/**
 * Valid OpenAlex `/works` `type` values excluded from citation-ranked breakout
 * strips. Comma-chained as `type:!<v>` (logical AND in OpenAlex's filter
 * syntax) so books, chapters, reference entries, datasets, errata, editorials,
 * paratext, letters, and peer-review reports don't hijack "Highly cited papers".
 */
const BREAKOUT_EXCLUDED_OPENALEX_TYPES = [
  "book",
  "book-chapter",
  "reference-entry",
  "dataset",
  "erratum",
  "editorial",
  "paratext",
  "letter",
  "peer-review",
] as const

const normalizeType = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "")

const NON_RESEARCH_BREAKOUT_TYPES = new Set([
  "book",
  "bookchapter",
  "bookreview",
  "referenceentry",
  "dataset",
  "libguides",
  "erratum",
  "publishederratum",
  "editorial",
  "paratext",
  "letter",
  "comment",
  "peerreview",
  "reviewerreport",
  "retraction",
  "retractionofpublication",
  "retractedpublication",
  "expressionofconcern",
  "conferenceabstract",
  "supplementarymaterials",
  "supplement",
  "other",
])

/** True when any publication type string names a non-research breakout work. */
export function isNonResearchBreakoutType(types: readonly string[] | null | undefined): boolean {
  if (!types || types.length === 0) return false
  return types.some((t) => typeof t === "string" && NON_RESEARCH_BREAKOUT_TYPES.has(normalizeType(t)))
}

function parseIsoYear(date: string | null | undefined): number | undefined {
  if (!date) return undefined
  const match = /^(\d{4})/.exec(date.trim())
  if (!match) return undefined
  const year = Number(match[1])
  return Number.isFinite(year) ? year : undefined
}

/**
 * Pure anomaly check for citation-ranked recent breakout works.
 *
 * OpenAlex's `cited_by_count` is ALL-TIME cumulative citations. Re-indexed
 * classic papers, new editions, datasets, books, or errata assigned a recent
 * `publication_date` inherit thousands of historical citations and dominate a
 * 90-day Top-5 strip. Returns a short reason string if the work should be
 * excluded, or `null` when it passes all checks.
 */
export function breakoutAnomalyReason(
  work: BreakoutWorkCandidate,
  mapped: PaperRecord,
  window: { fromDate: string; toDate: string },
): string | null {
  if (work.is_retracted || mapped.isRetracted) return "Retracted work"

  const feedReason = feedExclusionReason(mapped)
  if (feedReason) return feedReason

  if (
    (typeof work.type === "string" && isNonResearchBreakoutType([work.type])) ||
    isNonResearchBreakoutType(mapped.publicationTypes)
  ) {
    return `Non-research breakout type: ${work.type ?? mapped.publicationTypes?.join(", ") ?? "unknown"}`
  }

  const fromYear = parseIsoYear(window.fromDate)
  const explicitPubYear =
    typeof work.publication_year === "number" && Number.isFinite(work.publication_year)
      ? work.publication_year
      : undefined

  if (explicitPubYear !== undefined && fromYear !== undefined && explicitPubYear < fromYear) {
    return `Publication year ${explicitPubYear} predates lookback window (${fromYear})`
  }

  const pubYear = explicitPubYear ?? parseIsoYear(work.publication_date ?? mapped.date)
  const totalCitations =
    typeof work.cited_by_count === "number" && Number.isFinite(work.cited_by_count)
      ? work.cited_by_count
      : (mapped.citationCount ?? 0)

  if (pubYear !== undefined && Array.isArray(work.counts_by_year)) {
    const counts = work.counts_by_year.filter(
      (entry): entry is { year: number; cited_by_count: number } =>
        entry != null &&
        typeof entry.year === "number" &&
        Number.isFinite(entry.year) &&
        typeof entry.cited_by_count === "number" &&
        Number.isFinite(entry.cited_by_count) &&
        entry.cited_by_count >= 0,
    )

    const priorCitations = counts
      .filter((entry) => entry.year < pubYear)
      .reduce((sum, entry) => sum + entry.cited_by_count, 0)

    if (priorCitations > 2 || (totalCitations > 0 && priorCitations / totalCitations > 0.1)) {
      return `Anomalous citations before publication year ${pubYear} (${priorCitations} prior of ${totalCitations} total)`
    }

    const recentCitations = counts
      .filter((entry) => entry.year >= pubYear - 1)
      .reduce((sum, entry) => sum + entry.cited_by_count, 0)

    if (totalCitations > 0 && recentCitations < totalCitations * 0.7 && totalCitations - recentCitations > 5) {
      return `Unattributed historical citations (${recentCitations} recent vs ${totalCitations} total)`
    }
  }

  return null
}

export interface OpenAlexDeps {
  fetchFn?: typeof fetch
  mailto?: string
  /**
   * OpenAlex API key (from OPENALEX_API_KEY / openalex.org/settings/api).
   * Raises the daily credit budget from ~$0.10 (keyless) to $1/day. Sent as
   * the `api_key` query param — NEVER logged (same privacy contract as the
   * query text itself).
   */
  apiKey?: string
  /** Injectable delay for retry backoff (tests pass a no-op to avoid real waits). */
  sleep?: (ms: number) => Promise<void>
  /** Total attempts including the first (default 3). */
  maxAttempts?: number
}

// Mirrors arxiv.ts's retry hardening: OpenAlex is politeness-rate-limited and sheds
// load under bursts with 429s (trending's per-week count queries fan out several
// calls back to back). Retry those transient statuses with backoff rather than
// failing the whole series on the first blip. Constants are kept local to this
// file (same as arxiv.ts keeps its own) rather than shared, to avoid coupling the
// two source modules.
const RETRYABLE_STATUS = (status: number): boolean => status === 429 || status >= 500
const DEFAULT_MAX_ATTEMPTS = 3
const BACKOFF_BASE_MS = 500
const BACKOFF_CAP_MS = 8000

function backoffDelayMs(attempt: number, retryAfterHeader: string | null): number {
  const ra = retryAfterHeader != null ? Number(retryAfterHeader) : NaN
  if (Number.isFinite(ra) && ra > 0) return Math.min(ra * 1000, BACKOFF_CAP_MS)
  return Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_CAP_MS)
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Extracts the trailing path segment from an OpenAlex entity URL, e.g.
 * "https://openalex.org/W3138516171" -> "W3138516171". Returns undefined
 * for missing/empty input.
 */
function idTail(url: string | null | undefined): string | undefined {
  if (url == null) return undefined
  const trimmed = url.trim()
  if (trimmed === "") return undefined
  const segments = trimmed.split("/")
  const tail = segments[segments.length - 1]
  return tail === "" ? undefined : tail
}

/**
 * Reconstructs a plaintext abstract from OpenAlex's inverted index
 * representation (word -> array of positions). Returns undefined when the
 * index is missing, null, or empty.
 */
function reconstructAbstract(index: Record<string, number[]> | null | undefined): string | undefined {
  if (index == null) return undefined
  const entries = Object.entries(index)
  if (entries.length === 0) return undefined

  let maxPosition = -1
  for (const [, positions] of entries) {
    for (const position of positions) {
      if (position > maxPosition) maxPosition = position
    }
  }
  if (maxPosition < 0) return undefined

  const words: (string | undefined)[] = new Array(maxPosition + 1).fill(undefined)
  for (const [word, positions] of entries) {
    for (const position of positions) {
      words[position] = word
    }
  }

  return words.filter((w): w is string => w !== undefined).join(" ")
}

function mapAuthors(authorships: OpenAlexAuthorship[] | null | undefined): PaperAuthor[] {
  if (!authorships) return []
  const authors: PaperAuthor[] = []
  for (const authorship of authorships) {
    const author = authorship.author
    if (!author?.display_name) continue
    authors.push({
      name: author.display_name,
      openalexId: idTail(author.id),
    })
  }
  return authors
}

function mapFields(topics: OpenAlexTopic[] | null | undefined): string[] {
  if (!topics) return []
  return [...topics]
    .filter((t): t is OpenAlexTopic & { display_name: string; score: number } => t.display_name != null && t.score != null)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_FIELDS)
    .map((t) => t.display_name)
}

function mapSourceQuality(source: OpenAlexSource | null | undefined): PaperSourceQuality | undefined {
  if (!source) return undefined
  const isCore = typeof source.is_core === "boolean" ? source.is_core : undefined
  const citedness =
    typeof source.summary_stats?.["2yr_mean_citedness"] === "number" &&
    Number.isFinite(source.summary_stats["2yr_mean_citedness"])
      ? source.summary_stats["2yr_mean_citedness"]
      : undefined
  const hIndex =
    typeof source.summary_stats?.h_index === "number" &&
    Number.isFinite(source.summary_stats.h_index)
      ? source.summary_stats.h_index
      : undefined
  const isInDoaj = typeof source.is_in_doaj === "boolean" ? source.is_in_doaj : undefined
  const sourceType = nonEmpty(source.type)
  const quality: PaperSourceQuality = {
    ...(isCore !== undefined ? { isCore } : {}),
    ...(citedness !== undefined ? { twoYrMeanCitedness: citedness } : {}),
    ...(hIndex !== undefined ? { hIndex } : {}),
    ...(isInDoaj !== undefined ? { isInDoaj } : {}),
    ...(sourceType !== undefined ? { sourceType } : {}),
  }
  return Object.keys(quality).length > 0 ? quality : undefined
}

function mapWork(work: OpenAlexWork): PaperRecord {
  const sourceQuality = mapSourceQuality(work.primary_location?.source)
  return {
    ids: {
      doi: normalizeDoi(work.ids?.doi),
      openalex: idTail(work.id),
    },
    title: work.display_name ?? "",
    abstract: reconstructAbstract(work.abstract_inverted_index),
    authors: mapAuthors(work.authorships),
    year: work.publication_year ?? undefined,
    date: work.publication_date ?? undefined,
    venue: work.primary_location?.source?.display_name ?? undefined,
    citationCount: work.cited_by_count ?? undefined,
    oaUrl: nonEmpty(work.open_access?.oa_url),
    pdfUrl: nonEmpty(work.primary_location?.pdf_url),
    fields: mapFields(work.topics),
    source: "openalex",
    publicationTypes: work.type ? [work.type] : undefined,
    isRetracted: work.is_retracted,
    ...(sourceQuality ? { sourceQuality } : {}),
  }
}

interface BuildUrlOpts {
  /** Sets group_by=<value> and forces per_page to GROUP_BY_PER_PAGE (a group_by response has no per-work rows, so the normal limit clamp doesn't apply). */
  groupBy?: string
  /** Extra `filter=` clauses, joined ahead of the date clauses (e.g. `primary_topic.id:T10689`). */
  filters?: string[]
  /** Literal OpenAlex `sort=` value (e.g. "cited_by_count:desc"). Takes precedence over `q.sort`; ignored for a group_by request. */
  sort?: string
}

/**
 * `primary_topic.id:<id>` clause for a topic key. `group_by` returns keys as
 * full entity URLs ("https://openalex.org/T10689"); OpenAlex accepts either
 * form in a filter, but the bare id keeps the request URL short and
 * unambiguous once URLSearchParams percent-encodes the value.
 */
function topicFilterClause(topicId: string): string {
  return `primary_topic.id:${idTail(topicId) ?? topicId}`
}

/**
 * `primary_topic.field.id:<id>` clause for a FIELD key (the coarser grouping
 * topics roll up into — what `group_by=primary_topic.field.id` returns, e.g.
 * "https://openalex.org/fields/17"). Same id-tail normalization as
 * `topicFilterClause`; verified live 2026-07-25 that OpenAlex accepts the
 * bare "17", "fields/17" and the full URL identically.
 */
function fieldFilterClause(fieldId: string): string {
  return `primary_topic.field.id:${idTail(fieldId) ?? fieldId}`
}

function subfieldFilters(q: { fieldId?: string; subfieldIds?: string[] }): string[] {
  if (q.subfieldIds === undefined) return []
  if (!Array.isArray(q.subfieldIds)) throw new PaperSourceError("Invalid OpenAlex subfield selection")
  if (!q.subfieldIds.length) return []
  const field = q.fieldId ? openAlexField(q.fieldId) : undefined
  const ids = q.subfieldIds.map((id) => {
    const subfield = typeof id === "string" ? openAlexSubfield(id) : undefined
    if (!field || !subfield || subfield.fieldId !== field.id) throw new PaperSourceError("Subfields must belong to the selected OpenAlex field")
    return idTail(subfield.id)!
  })
  return [`primary_topic.subfield.id:${[...new Set(ids)].sort().join("|")}`]
}

function buildUrl(q: OpenAlexQuery, deps: OpenAlexDeps, opts: BuildUrlOpts = {}): string {
  const url = new URL(OPENALEX_WORKS_URL)
  // An EMPTY query means "no text scope at all" (an entity-filtered request
  // such as `searchTopCitedWorks({topicId})`), not "search for nothing":
  // sending `search=` would make OpenAlex reject or mis-rank the request.
  if (q.query.trim() !== "") {
    url.searchParams.set("search", q.query)
  }
  url.searchParams.set("per_page", String(opts.groupBy ? GROUP_BY_PER_PAGE : clampLimit(q.limit)))
  if (deps.mailto) {
    url.searchParams.set("mailto", deps.mailto)
  }
  if (deps.apiKey) {
    url.searchParams.set("api_key", deps.apiKey)
  }
  const filterClauses: string[] = [...(opts.filters ?? [])]
  if (q.fromDate) {
    filterClauses.push(`from_publication_date:${q.fromDate}`)
  }
  if (q.toDate) {
    filterClauses.push(`to_publication_date:${q.toDate}`)
  }
  if (filterClauses.length > 0) {
    url.searchParams.set("filter", filterClauses.join(","))
  }
  if (opts.groupBy) {
    url.searchParams.set("group_by", opts.groupBy)
  } else if (opts.sort) {
    url.searchParams.set("sort", opts.sort)
  } else if (q.sort === "date") {
    // Recency-intent search: newest-first. Relevance ("relevance"/omitted) is
    // OpenAlex's default for a `search` query, so we leave sort unset there.
    // Never applied to a group_by request (it has no per-work ordering).
    url.searchParams.set("sort", "publication_date:desc")
  }
  return url.toString()
}

/**
 * Shared fetch-with-retry loop used by both searchOpenAlex and
 * countOpenAlexWorks. Attempts the request up to maxAttempts times, retrying
 * on retryable HTTP statuses (429/5xx) and network/timeout errors with
 * backoff (honoring Retry-After when present); returns the parsed JSON body
 * on success or throws PaperSourceError on exhaustion / non-retryable status.
 */
async function fetchOpenAlexJson(url: string, deps: OpenAlexDeps): Promise<unknown> {
  const fetchFn = deps.fetchFn ?? fetch
  const sleep = deps.sleep ?? realSleep
  const maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS

  let lastError: PaperSourceError | undefined
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let response: Response
    try {
      response = await fetchFn(url, { signal: AbortSignal.timeout(SOURCE_FETCH_TIMEOUT_MS) })
    } catch (err) {
      // Network error — transient, retry with backoff.
      lastError = new PaperSourceError(err instanceof Error ? err.message : "OpenAlex request failed")
      if (attempt < maxAttempts - 1) {
        await sleep(backoffDelayMs(attempt, null))
        continue
      }
      throw lastError
    }

    if (response.ok) {
      return (await response.json()) as unknown
    }

    lastError = new PaperSourceError(`OpenAlex request failed with status ${response.status}`, response.status)
    if (RETRYABLE_STATUS(response.status) && attempt < maxAttempts - 1) {
      await sleep(backoffDelayMs(attempt, response.headers.get("retry-after")))
      continue
    }
    throw lastError
  }

  // Unreachable: the loop returns or throws on every path.
  throw lastError ?? new PaperSourceError("OpenAlex request failed")
}

/**
 * Searches OpenAlex's /works endpoint and maps results into the unified
 * PaperRecord schema. Never logs the query text (privacy constraint).
 */
export async function searchOpenAlex(q: OpenAlexQuery, deps: OpenAlexDeps = {}): Promise<PaperRecord[]> {
  const url = buildUrl(q, deps)
  const body = (await fetchOpenAlexJson(url, deps)) as OpenAlexWorksResponse
  const results = body.results ?? []
  return results.map(mapWork)
}

/**
 * An ENTITY-SCOPED works request: the papers OpenAlex itself classifies under a
 * topic (or field), within a date window, most-cited first.
 *
 * `topicId`/`fieldId` are the point of this function. A topic's identity is its
 * `primary_topic.id`, NOT its display name, and the two are not
 * interchangeable: a free-text `search=Teaching and Learning Programming`
 * returns "English Language Teaching and Learning Program", "Teaching styles of
 * Australian tennis coaches" and "Rewiring our teaching practice" — none of
 * which carry that topic — while `filter=primary_topic.id:T10533` over the same
 * window returns papers about teaching programming (both verified live against
 * api.openalex.org, 2026-07-25). Every other number the trending board shows
 * comes from `primary_topic.id`, so its papers must too.
 *
 * `query` is an OPTIONAL additional free-text scope, kept for the callers whose
 * scope really is a text query. Trending omits it and the request
 * carries no `search` at all — pure entity + date filtering.
 *
 * Always `is_paratext:false`: without it a citation-sorted recent window is
 * topped by OpenAlex's journal-level records ("Image Processing On Line",
 * "IJARCCE", "Sociological Science" — all `is_paratext: true`, all carrying
 * hundreds of inherited citations), which are venues, not papers. Preprints,
 * conference papers and dissertations are all kept (a `type:article` filter
 * would drop half of a CS window's real output).
 *
 * Ordering is `cited_by_count:desc` — "the most-noticed work in this window".
 * Relevance ranking needs a text query (the very thing this call exists to
 * avoid) and date ranking inside an already date-bounded window is arbitrary
 * churn. CAVEAT: over a two-week window most papers have 0 citations, so ties
 * fall back to OpenAlex's own ordering; the guarantee this call makes is
 * MEMBERSHIP (every result provably carries the topic), not that the top result
 * is the most important paper of the fortnight.
 */
export async function searchTopCitedWorks(q: TopCitedWorksQuery, deps: OpenAlexDeps = {}): Promise<PaperRecord[]> {
  const filters = [NON_PARATEXT_FILTER, NON_RETRACTED_FILTER]
  if (q.excludeAnomalousCitations) {
    filters.push(...BREAKOUT_EXCLUDED_OPENALEX_TYPES.map((type) => `type:!${type}`))
  }
  if (q.topicId) filters.push(topicFilterClause(q.topicId))
  if (q.fieldId) filters.push(fieldFilterClause(q.fieldId))
  filters.push(...subfieldFilters(q))
  const url = buildUrl({ query: q.query ?? "", fromDate: q.fromDate, toDate: q.toDate, limit: q.limit }, deps, {
    filters,
    sort: CITED_BY_COUNT_DESC,
  })
  const body = (await fetchOpenAlexJson(url, deps)) as OpenAlexWorksResponse
  const works = body.results ?? []
  if (!q.excludeAnomalousCitations) {
    return works.map(mapWork)
  }
  const clean: PaperRecord[] = []
  for (const work of works) {
    const mapped = mapWork(work)
    if (breakoutAnomalyReason(work, mapped, { fromDate: q.fromDate, toDate: q.toDate }) !== null) continue
    clean.push(mapped)
  }
  return clean
}

/**
 * Returns the total OpenAlex work count for a query within a date range,
 * without fetching any paper records (per_page is fixed at 1). This is
 * trending's counting primitive: it measures each anchor discipline's corpus
 * size in both windows (the share denominators) and every candidate topic's
 * prior-window count.
 *
 * THROWS when the response carries no `meta.count`. It must never return 0 for
 * a malformed-but-200 body: on the prior-count path a fabricated zero reads as
 * `growth: null` → rendered "new" → sorted FIRST, which is precisely the
 * artifact class SP4 removed by looking prior counts up instead of joining two
 * grouped lists. Callers already treat a throw as "unmeasured" and omit the
 * discipline/topic, which is the honest outcome.
 *
 * `topicId` additionally scopes the count to one `primary_topic.id`. That is
 * the leaderboard's PRIOR-count lookup (SP4 §3): a count carries no 200-bucket
 * horizon, so it reads a topic's true total where `groupWorksByTopic` would
 * simply omit the topic below its visibility threshold. Pass the SAME field
 * scope as the grouped call being compared against. Trending uses `fieldId`
 * with an empty query for every metric; non-paratext filtering also matches
 * its paper requests. Other callers can still supply a text query.
 */
export async function countOpenAlexWorks(
  q: { query: string; fromDate: string; toDate: string; topicId?: string; fieldId?: string; subfieldIds?: string[] },
  deps: OpenAlexDeps = {},
): Promise<number> {
  const url = buildUrl({ query: q.query, fromDate: q.fromDate, toDate: q.toDate, limit: 1 }, deps, {
    filters: [
      ...(q.topicId ? [topicFilterClause(q.topicId)] : []),
      ...(q.fieldId ? [fieldFilterClause(q.fieldId), NON_PARATEXT_FILTER] : []),
      ...subfieldFilters(q),
    ],
  })
  const body = (await fetchOpenAlexJson(url, deps)) as OpenAlexWorksResponse
  const count = body.meta?.count
  if (typeof count !== "number" || !Number.isFinite(count)) {
    throw new PaperSourceError("OpenAlex count response carried no meta.count")
  }
  return count
}

interface OpenAlexGroupByEntry {
  key?: unknown
  key_display_name?: unknown
  count?: unknown
}

interface OpenAlexGroupByResponse {
  group_by?: OpenAlexGroupByEntry[] | null
}

/**
 * NOTE (2026-07-25): there is deliberately NO `group_by=publication_date`
 * helper here. Trending once used one to buy a whole weekly series for 1
 * credit, but OpenAlex now rejects that grouping outright — HTTP 400 "Invalid
 * query parameters error" in every form tried (plain, with date filters, with
 * and without an API key), while `group_by=publication_year` and
 * `group_by=primary_topic.id` on the same endpoint return 200. The helper was
 * therefore permanently falling back to the per-week count ladder, and it is
 * removed rather than left as a path that can never succeed. Don't reintroduce
 * it without re-verifying against the live API first.
 */

export interface GroupEntry {
  key: string
  label: string
  count: number
}

/**
 * Shared body-parsing/mapping for the labeled group_by variants used by
 * trending's "heating topics" leaderboard (SP4): each bucket carries a
 * key_display_name that becomes the human-readable label. Drops entries with
 * no display name and OpenAlex's literal "unknown" bucket (its catch-all for
 * unclassified works — never a real topic/field).
 */
function mapGroupByEntries(groups: OpenAlexGroupByEntry[]): GroupEntry[] {
  const result: GroupEntry[] = []
  for (const g of groups) {
    if (g == null) continue
    const key = typeof g.key === "string" ? g.key : undefined
    const label = typeof g.key_display_name === "string" ? g.key_display_name : undefined
    const count = typeof g.count === "number" ? g.count : undefined
    if (key === undefined || label === undefined || count === undefined) continue
    if (key === "unknown") continue
    result.push({ key, label, count })
  }
  return result
}

/**
 * Fetches per-topic work counts for a query within a date range via a SINGLE
 * `group_by=primary_topic.id` request (1 OpenAlex credit). Used by trending's
 * "heating topics" leaderboard (SP4) to find which fine-grained topics are
 * trending within a field. Same retry/backoff/timeout contract as the other
 * OpenAlex calls; tolerates missing/malformed entries by skipping them.
 */
export async function groupWorksByTopic(
  q: { query: string; fromDate: string; toDate: string; fieldId?: string; subfieldIds?: string[] },
  deps: OpenAlexDeps = {},
): Promise<GroupEntry[]> {
  const url = buildUrl({ query: q.query, fromDate: q.fromDate, toDate: q.toDate }, deps, {
    groupBy: "primary_topic.id",
    filters: [...(q.fieldId ? [fieldFilterClause(q.fieldId), NON_PARATEXT_FILTER] : []), ...subfieldFilters(q)],
  })
  const body = (await fetchOpenAlexJson(url, deps)) as OpenAlexGroupByResponse
  return mapGroupByEntries(body.group_by ?? [])
}

/**
 * Fetches per-field work counts for a query within a date range via a SINGLE
 * `group_by=primary_topic.field.id` request (1 OpenAlex credit). Same shape
 * as groupWorksByTopic, one level up OpenAlex's topic hierarchy (field is the
 * coarser grouping topics roll up into).
 */
export async function groupWorksByTopicField(
  q: { query: string; fromDate: string; toDate: string },
  deps: OpenAlexDeps = {},
): Promise<GroupEntry[]> {
  const url = buildUrl({ query: q.query, fromDate: q.fromDate, toDate: q.toDate }, deps, {
    groupBy: "primary_topic.field.id",
  })
  const body = (await fetchOpenAlexJson(url, deps)) as OpenAlexGroupByResponse
  return mapGroupByEntries(body.group_by ?? [])
}
