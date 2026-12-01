import { mergeRecords, paperKey, PaperSourceError, type PaperRecord } from "../papers/types"
import { feedExclusionReason } from "../papers/eligibility"
import type { FeedPreferenceMemory } from "../usermodel/feed-memory"
import { FEEDBACK_LIMIT, preferenceEffects } from "./preference-effects"
import { deriveVenueSignal, isCampusOrStudentBulletin, isDissertationOrThesis } from "./venue-quality"
import type { SearchFn, FeedStrategy } from "../skills/feed"
import {
  AssessmentSchema, VenueSignalSchema, RECOMMENDATION_VERSION,
  type Assessment, type RecommendationPreferences,
  type RecommendationRun, type ScoreBreakdown, type VenueSignal,
  type ResearchFieldPreference,
} from "./contract"

export const WEIGHTS = { relevance: 70, recency: 20, venue: 10 } as const
const DAY = 86_400_000
const DEFAULT_RETRIEVAL_TIMEOUT_MS = 12_000
const MIN_QUALITY_DATED_CANDIDATES = 15

/**
 * Normalizes case, whitespace (including NBSP/Unicode spaces), and typographic
 * punctuation (curly quotes/apostrophes/primes, en/em/minus dashes) so grounded
 * evidence verification never drops valid scientific quotes over punctuation variants.
 */
export const fold = (text: string) =>
  text
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u00AD\u200B]/g, "")
    .replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
const round = (value: number) => Math.round(value * 10) / 10
const clamp = (value: number, limit: number) => Math.max(-limit, Math.min(limit, value))

const PRE_RANK_STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "study", "paper", "of",
  "in", "on", "to", "an", "is", "are", "a", "by", "or", "as", "be", "we", "our",
  "using", "based", "research", "analysis", "methods", "method", "approach",
])

function preRankTokens(text: string): Set<string> {
  return new Set(
    (fold(text).match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter((word) => !PRE_RANK_STOP_WORDS.has(word)),
  )
}

export interface RecommendationContext {
  text: string
  topics: string[]
  hasQuestion: boolean
  hasApproach: boolean
  memories?: FeedPreferenceMemory[]
  fieldPreferences?: ResearchFieldPreference[]
  diversity?: RecommendationPreferences["diversity"]
}
export interface Candidate {
  paper: PaperRecord
  sources: string[]
  queries: string[]
}
export interface RecommendedPaper extends Candidate { ranking: ScoreBreakdown }

/** Exact source dates only; an impossible date must never earn a freshness bonus. */
export function publicationDate(paper: PaperRecord): string | null {
  const date = paper.date?.slice(0, 10)
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const timestamp = Date.parse(`${date}T00:00:00Z`)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === date ? date : null
}

export function recencyScore(paper: PaperRecord, now: Date, halfLifeDays = 14): number | null {
  const date = publicationDate(paper)
  if (!date || date > now.toISOString().slice(0, 10)) return null
  return round(100 * 2 ** (-(now.getTime() - Date.parse(`${date}T00:00:00Z`)) / DAY / Math.max(7, Math.min(14, halfLifeDays))))
}

/** No embeddings or learned model: exact alias joins, with normalized-title fallback
 * only when at least one side lacks a DOI. Conflicting DOIs must not be conflated. */
function sameWork(a: PaperRecord, b: PaperRecord): boolean {
  if (a.ids.doi && b.ids.doi && fold(a.ids.doi) !== fold(b.ids.doi)) return false
  if (paperKey(a) === paperKey(b)) return true
  for (const kind of ["doi", "arxiv", "pmid", "s2", "openalex"] as const) {
    if (a.ids[kind] && b.ids[kind] && fold(a.ids[kind]!) === fold(b.ids[kind]!)) return true
  }
  return !(a.ids.doi && b.ids.doi) && fold(a.title) === fold(b.title)
}

export function interleaveCandidates(groups: Candidate[][], excluded: Set<string>): Candidate[] {
  const result: Candidate[] = []
  for (let row = 0; row < Math.max(0, ...groups.map((group) => group.length)); row++) {
    for (const group of groups) {
      const candidate = group[row]
      if (!candidate) continue
      const existing = result.find((entry) => sameWork(entry.paper, candidate.paper))
      if (existing) {
        const oldDate = publicationDate(existing.paper)
        const newDate = publicationDate(candidate.paper)
        existing.paper = mergeRecords(existing.paper, candidate.paper)
        if (oldDate && newDate) existing.paper.date = oldDate < newDate ? oldDate : newDate
        existing.sources = [...new Set([...existing.sources, ...candidate.sources])]
        existing.queries = [...new Set([...existing.queries, ...candidate.queries])]
      } else result.push({ ...candidate, paper: { ...candidate.paper } })
    }
  }
  return result.filter(({ paper }) => {
    if (feedExclusionReason(paper)) return false
    // Source adapters retain optional ID keys with undefined values. Only real,
    // non-empty identifiers can participate in saved/dismissed-paper exclusions.
    const aliases = Object.entries(paper.ids).flatMap(([kind, id]) =>
      typeof id === "string" && id.trim() ? [`${kind}:${fold(id)}`] : [],
    )
    return ![paperKey(paper), ...aliases, `title:${fold(paper.title)}`].some((key) => excluded.has(key))
  })
}

export function candidateText(paper: PaperRecord): string {
  return `${paper.title}\n${paper.abstract?.slice(0, 2000) ?? ""}`
}

export function scoreCandidate(
  candidate: Candidate, raw: Assessment, context: RecommendationContext,
  learned: RecommendationRun["learnedTopics"], now: Date, rawVenue?: VenueSignal,
): RecommendedPaper | null {
  const parsed = AssessmentSchema.safeParse(raw)
  if (!parsed.success || parsed.data.excluded) return null
  const assessment = structuredClone(parsed.data)
  const sourceText = fold(candidateText(candidate.paper))
  const supported = (evidence: string) => evidence.trim().length >= 8 && sourceText.includes(fold(evidence))
  let numerator = 0
  let denominator = 0
  for (const [dimension, weight, applicable] of [
    ["question", 50, context.hasQuestion], ["topic", 30, true], ["approach", 20, context.hasApproach],
  ] as const) {
    const score = assessment[dimension]
    if (!applicable) { score.grade = null; score.evidence = ""; continue }
    // Missing/unsupported evidence is not silently renormalized into a high score.
    if (score.grade === null || (score.grade > 0 && !supported(score.evidence))) score.grade = 0
    numerator += (score.grade / 4) * weight
    denominator += weight
  }
  const relevance = round(numerator / denominator * 100)
  if (relevance < 50) return null
  const matchedTopics = [...new Set(assessment.matches.filter((match) =>
    context.topics.some((topic) => fold(topic) === fold(match.topic)) && supported(match.evidence),
  ).map((match) => fold(match.topic)))]
  assessment.matches = assessment.matches.filter((match) => matchedTopics.includes(fold(match.topic)) && supported(match.evidence))
  const effects = preferenceEffects(assessment.memoryMatches ?? [], context.memories ?? [], candidateText(candidate.paper), now)
  // Keep the old helper usable for callers with no memory contract. The live
  // v2 pipeline never stacks its old topic bonus onto evidence-backed effects.
  const adjustments = context.memories === undefined ? learned.filter((entry) => matchedTopics.includes(entry.topic)).map((entry) => entry.adjustment) : []
  const legacyAdjustment = adjustments.length ? clamp(adjustments.reduce((a, b) => a + b, 0) / adjustments.length, 5) : 0
  const rawAdjustment = effects.effects.filter((effect) => effect.effect !== "freshness").reduce((sum, effect) => sum + effect.adjustment, 0)
  const cappedAdjustment = clamp(rawAdjustment, FEEDBACK_LIMIT)
  const feedbackAdjustment = round(cappedAdjustment + legacyAdjustment)
  const parsedVenue = VenueSignalSchema.safeParse(rawVenue)
  const venue = parsedVenue.success && parsedVenue.data.year <= now.getUTCFullYear() ? parsedVenue.data : null
  const baselineRecency = recencyScore(candidate.paper, now)
  const recencyHalfLifeDays = baselineRecency === null ? 14 : round(14 / (1 + effects.freshnessStrength))
  const recency = recencyScore(candidate.paper, now, recencyHalfLifeDays)
  const memoryEffects = effects.effects.filter((effect) => effect.effect !== "freshness" || baselineRecency !== null).map((effect) => ({ ...effect,
    adjustment: round(effect.effect === "freshness"
      ? effect.paperKey === effects.freshnessPaperKey ? ((recency ?? 0) - (recencyScore(candidate.paper, now) ?? 0)) * .2 : 0
      : effect.adjustment * (rawAdjustment ? cappedAdjustment / rawAdjustment : 1)),
  }))
  // Allocate the final rounding tenth to the last non-freshness effect so the
  // visible contributions sum exactly to the displayed feedback adjustment.
  const scoredEffects = memoryEffects.filter((effect) => effect.effect !== "freshness")
  if (scoredEffects.length) {
    const preceding = scoredEffects.slice(0, -1).reduce((sum, effect) => sum + effect.adjustment, 0)
    scoredEffects[scoredEffects.length - 1].adjustment = round(feedbackAdjustment - preceding)
  }
  // Never persist rejected model matches as if they were applied preferences.
  if (assessment.memoryMatches) assessment.memoryMatches = memoryEffects.map(({ paperKey, facet, effect, match, candidateEvidence, memoryEvidence }) => ({ paperKey, facet, effect, match, candidateEvidence, memoryEvidence }))
  if (assessment.whyMatch !== undefined) {
    const trimmed = assessment.whyMatch.trim()
    assessment.whyMatch = trimmed.length > 0 ? trimmed.slice(0, 260) : undefined
  }
  const total = round(Math.max(0, Math.min(100, relevance * .7 + (recency ?? 0) * .2 + (venue?.score ?? 50) * .1 + feedbackAdjustment)))
  return { ...candidate, ranking: {
    version: RECOMMENDATION_VERSION, relevance, recency, venue, feedbackAdjustment, total, assessment,
    memoryEffects, recencyHalfLifeDays,
    matchedTopics, confidence: candidate.paper.abstract ? "abstract" : "title-only",
    dateStatus: recency === null ? "unknown" : publicationDate(candidate.paper)! >= new Date(now.getTime() - 14 * DAY).toISOString().slice(0, 10) ? "recent" : "older",
    sources: candidate.sources, queries: candidate.queries,
  } }
}

function similarity(a: RecommendedPaper, b: RecommendedPaper): number {
  const tokens = (paper: RecommendedPaper) => new Set(fold(paper.paper.title).match(/[\p{L}\p{N}]{4,}/gu) ?? [])
  const x = tokens(a), y = tokens(b)
  const overlap = [...x].filter((word) => y.has(word)).length
  const lexical = overlap / Math.max(1, x.size + y.size - overlap)
  const topicOverlap = a.ranking.matchedTopics.some((topic) => b.ranking.matchedTopics.includes(topic))
  return Math.max(lexical, topicOverlap ? .6 : 0)
}

/** Greedy MMR-style selection. Stable ties; no model can override the score order.
 * Date buckets stay separate; diversification cannot promote older papers into "recent". */
export function selectRecommendations(items: RecommendedPaper[], preferences: RecommendationPreferences, limit = 12): RecommendedPaper[] {
  const penalty = { focused: 3, balanced: 10, exploratory: 18 }[preferences.diversity]
  const selected: RecommendedPaper[] = []
  for (const status of ["recent", "older", "unknown"] as const) {
    const remaining = items.filter((item) => item.ranking.dateStatus === status)
    while (remaining.length && selected.length < limit) {
      const value = (item: RecommendedPaper) => (item.ranking.total ?? 0) - penalty * Math.max(0, ...selected.map((chosen) => similarity(item, chosen)))
      remaining.sort((a, b) => value(b) - value(a) || paperKey(a.paper).localeCompare(paperKey(b.paper)))
      selected.push(remaining.shift()!)
    }
  }
  return selected
}

export async function withDeadline<T>(task: Promise<T>, milliseconds: number, controller?: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new DOMException("Source timed out", "TimeoutError")
        controller?.abort(error)
        reject(error)
      }, milliseconds)
    })])
  } finally { clearTimeout(timer) }
}

/**
 * Deterministic pre-ranking used before bounded local-CLI assessment (where each
 * sequential subprocess carries cold-start latency). Combines best-topic lexical
 * overlap (50%), derived venue standing (30%), recency (20%), and abstract presence.
 */
export function preRankCandidatesForAssessment(
  candidates: Candidate[],
  topics: string[],
  now: Date,
  limit: number,
  venueSignals?: Record<string, VenueSignal>,
): Candidate[] {
  const normalizedTopics = topics
    .map((topic) => ({ phrase: fold(topic), tokens: [...preRankTokens(topic)] }))
    .filter((entry) => entry.phrase.length >= 2 && entry.tokens.length > 0)
  const allTopicTokens = new Set(normalizedTopics.flatMap((entry) => entry.tokens))

  const scored = candidates.map((candidate, originalIndex) => {
    const text = fold(candidateText(candidate.paper))
    const paperTokens = preRankTokens(text)

    let bestTopicOverlap = 0
    for (const topic of normalizedTopics) {
      if (topic.phrase.length >= 4 && text.includes(topic.phrase)) {
        bestTopicOverlap = 1
        break
      }
      const hits = topic.tokens.filter((token) => paperTokens.has(token)).length
      const ratio = hits / topic.tokens.length
      if (ratio > bestTopicOverlap) bestTopicOverlap = ratio
    }

    let unionRatio = 0
    if (allTopicTokens.size > 0) {
      let unionHits = 0
      for (const token of allTopicTokens) {
        if (paperTokens.has(token)) unionHits++
      }
      unionRatio = Math.min(1, unionHits / Math.min(allTopicTokens.size, 8))
    }

    const lexicalScore = normalizedTopics.length > 0
      ? Math.min(1, bestTopicOverlap * 0.85 + unionRatio * 0.15)
      : 0.5
    const venue = venueSignals?.[paperKey(candidate.paper)] ?? deriveVenueSignal(candidate.paper, now)
    const venueScore = venue ? venue.score : 50
    const recency = recencyScore(candidate.paper, now) ?? 25
    const abstractBonus = (candidate.paper.abstract?.trim().length ?? 0) >= 40 ? 5 : 0
    const score = lexicalScore * 50 + venueScore * 0.3 + recency * 0.2 + abstractBonus
    return { candidate, score, originalIndex }
  })

  scored.sort((a, b) => b.score - a.score || a.originalIndex - b.originalIndex)
  return scored.slice(0, limit).map((entry) => entry.candidate)
}

/** Reusable, storage-free retrieval stage. A source adapter must throw on failure,
 * and preserve the requested source; adapters that swallow errors lose diagnostics. */
export async function retrieveRecommendationCandidates(
  strategy: FeedStrategy, search: SearchFn, excluded: Set<string>, now: Date,
  opts: { cap?: number; timeoutMs?: number; fromDate?: string; skipOlderWidening?: boolean } = {},
): Promise<{ candidates: Candidate[]; retrieval: RecommendationRun["retrieval"]; olderFromDate: string | null }> {
  const fromDate = opts.fromDate ?? new Date(now.getTime() - 14 * DAY).toISOString().slice(0, 10)
  const toDate = now.toISOString().slice(0, 10)
  const retrieval: RecommendationRun["retrieval"] = []
  const run = async (from: string): Promise<Candidate[]> => {
    const groups = await Promise.all(strategy.queries.map(async (query) => {
      const trace: RecommendationRun["retrieval"][number] = { source: query.source, query: query.query, fromDate: from, count: 0 }
      retrieval.push(trace)
      const controller = new AbortController()
      try {
        const papers = await withDeadline(search(query.source, query.query, 25, { fromDate: from, sort: "relevance", signal: controller.signal }), opts.timeoutMs ?? DEFAULT_RETRIEVAL_TIMEOUT_MS, controller)
        const eligible = papers.filter((paper) => {
          if (feedExclusionReason(paper)) return false
          const date = publicationDate(paper)
          // Unknown dates remain inspectable, never described as inside the window.
          if (date) return date >= from && date <= toDate
          const year = paper.year ?? Number(paper.date?.slice(0, 4))
          return !year || (year >= Number(from.slice(0, 4)) && year <= now.getUTCFullYear())
        })
        trace.count = eligible.length
        return eligible.map((paper) => ({ paper, sources: [query.source], queries: [query.query] }))
      } catch (error) {
        // Do not expose arbitrary adapter errors: URLs can include data-source keys.
        trace.error = error instanceof PaperSourceError && error.status === 429
          ? "Rate limited; some papers could not be retrieved."
          : error instanceof PaperSourceError && (error.status === 401 || error.status === 403)
            ? "Access denied by this source; check its API key or access permissions."
            : error instanceof Error && error.name === "TimeoutError"
              ? "Search timed out; some papers could not be retrieved."
              : "Search failed; some papers could not be retrieved."
        return []
      }
    }))
    return interleaveCandidates(groups, excluded)
  }
  const isLowQualityOrDissertation = (paper: PaperRecord) =>
    isDissertationOrThesis(paper) || isCampusOrStudentBulletin(paper.venue)
  let candidates = await run(fromDate)
  let olderFromDate: string | null = null
  const qualityDatedCount = candidates.filter(({ paper }) =>
    Boolean(publicationDate(paper)) && !isLowQualityOrDissertation(paper),
  ).length
  if (!opts.skipOlderWidening && qualityDatedCount < MIN_QUALITY_DATED_CANDIDATES) {
    olderFromDate = new Date(now.getTime() - 90 * DAY).toISOString().slice(0, 10)
    candidates = interleaveCandidates([candidates, await run(olderFromDate)], excluded)
  }
  // Keep actual recent peer-reviewed/preprint work ahead of older, dissertation, and undated fallbacks.
  candidates.sort((a, b) => {
    const bucket = (c: Candidate) => {
      const lowTier = isLowQualityOrDissertation(c.paper)
      const date = publicationDate(c.paper)
      if (!date) return lowTier ? 4 : 3
      if (lowTier) return 2
      return date >= fromDate ? 0 : 1
    }
    return bucket(a) - bucket(b)
  })
  return { candidates: candidates.slice(0, opts.cap ?? 50), retrieval, olderFromDate }
}
