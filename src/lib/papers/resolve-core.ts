import { TtlCache } from "../server/ttl-cache"
import { TokenBucket } from "../server/rate-limit"
import { PaperSourceError, nonEmpty, normalizeDoi } from "./types"
import { resolveOa } from "./unpaywall"

const CACHE_TTL_MS = 24 * 60 * 60 * 1000 // 24h
const CACHE_MAX_ENTRIES = 5000
const BUCKET_CAPACITY = 10
const BUCKET_REFILL_PER_SEC = 5
const BUCKET_KEY = "oa-resolve"
const RETRY_AFTER_SECONDS = "1"
const RESOLVE_CACHE_CONTROL = "public, s-maxage=86400"
const UPSTREAM_TIMEOUT_MS = 10_000

const OPENALEX_WORKS_URL = "https://api.openalex.org/works"
const EUROPE_PMC_SEARCH_URL = "https://www.ebi.ac.uk/europepmc/webservices/rest/search"

const defaultCache = new TtlCache<object>({ ttlMs: CACHE_TTL_MS, maxEntries: CACHE_MAX_ENTRIES })
const defaultBucket = new TokenBucket({ capacity: BUCKET_CAPACITY, refillPerSec: BUCKET_REFILL_PER_SEC })

export type ResolveProviderSource = "unpaywall" | "openalex" | "europepmc" | "none"

export interface ResolvePayload {
  isOa: boolean
  oaUrl?: string | null
  pdfUrl?: string | null
  htmlUrl?: string | null
  source: ResolveProviderSource
}

export interface HandleResolveDeps {
  fetchFn?: typeof fetch
  email?: string
  openalexApiKey?: string
  cache?: TtlCache<object>
  bucket?: TokenBucket
}

export interface HandleResolveResponse {
  status: number
  body: unknown
  headers?: Record<string, string>
}

type ProviderLookup =
  | { status: "found"; payload: ResolvePayload }
  | { status: "not_oa" }
  | { status: "error" }

interface OpenAlexOaLocation {
  is_oa?: boolean | null
  landing_page_url?: string | null
  pdf_url?: string | null
}

interface OpenAlexWorkOaResponse {
  open_access?: {
    is_oa?: boolean | null
    oa_url?: string | null
  } | null
  best_oa_location?: OpenAlexOaLocation | null
  primary_location?: OpenAlexOaLocation | null
}

interface EuropePmcFullTextUrl {
  availability?: string | null
  availabilityCode?: string | null
  documentStyle?: string | null
  url?: string | null
}

interface EuropePmcResult {
  doi?: string | null
  pmcid?: string | null
  isOpenAccess?: string | null
  fullTextUrlList?: {
    fullTextUrl?: EuropePmcFullTextUrl[] | null
  } | null
}

interface EuropePmcSearchResponse {
  resultList?: {
    result?: EuropePmcResult[] | null
  } | null
}

function encodeDoiPath(doi: string): string {
  return doi.split("/").map(encodeURIComponent).join("/")
}

function httpUrl(value: string | null | undefined): string | undefined {
  const cleaned = nonEmpty(value)
  return cleaned && /^https?:\/\//i.test(cleaned) ? cleaned : undefined
}

function looksLikePdfUrl(url: string): boolean {
  return /\.pdf(?:$|[?#])|\/pdf(?:$|[/?#])/i.test(url)
}

function buildFoundPayload(
  oaUrl: string | undefined,
  pdfUrl: string | undefined,
  source: Exclude<ResolveProviderSource, "none">,
): ResolvePayload {
  return {
    isOa: true,
    ...(oaUrl ? { oaUrl, htmlUrl: oaUrl } : { htmlUrl: null }),
    ...(pdfUrl ? { pdfUrl } : { pdfUrl: null }),
    source,
  }
}

async function resolveViaOpenAlex(
  doi: string,
  deps: { fetchFn?: typeof fetch; email?: string; openalexApiKey?: string },
): Promise<ProviderLookup> {
  const fetchFn = deps.fetchFn ?? fetch
  const url = new URL(`${OPENALEX_WORKS_URL}/https://doi.org/${encodeDoiPath(doi)}`)
  url.searchParams.set("select", "open_access,primary_location,best_oa_location")
  if (deps.openalexApiKey?.trim()) url.searchParams.set("api_key", deps.openalexApiKey.trim())
  if (deps.email?.trim()) url.searchParams.set("mailto", deps.email.trim())

  let response: Response
  try {
    response = await fetchFn(url.toString(), { signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) })
  } catch {
    return { status: "error" }
  }

  if (response.status === 404) return { status: "not_oa" }
  if (!response.ok) return { status: "error" }

  let body: OpenAlexWorkOaResponse
  try {
    body = (await response.json()) as OpenAlexWorkOaResponse
  } catch {
    return { status: "error" }
  }

  const openAccessUrl = httpUrl(body.open_access?.oa_url)
  const pdfUrl =
    httpUrl(body.best_oa_location?.pdf_url) ??
    httpUrl(body.primary_location?.pdf_url) ??
    (openAccessUrl && looksLikePdfUrl(openAccessUrl) ? openAccessUrl : undefined)
  const landingUrl =
    httpUrl(body.best_oa_location?.landing_page_url) ??
    (body.open_access?.is_oa === true || body.primary_location?.is_oa === true
      ? httpUrl(body.primary_location?.landing_page_url)
      : undefined) ??
    openAccessUrl
  const isOa = body.open_access?.is_oa === true || Boolean(pdfUrl || landingUrl)

  if (isOa && (landingUrl || pdfUrl)) {
    return { status: "found", payload: buildFoundPayload(landingUrl, pdfUrl, "openalex") }
  }
  return { status: "not_oa" }
}

async function resolveViaEuropePmc(
  doi: string,
  deps: { fetchFn?: typeof fetch },
): Promise<ProviderLookup> {
  const fetchFn = deps.fetchFn ?? fetch
  const url = new URL(EUROPE_PMC_SEARCH_URL)
  url.searchParams.set("query", `DOI:"${doi}"`)
  url.searchParams.set("format", "json")
  url.searchParams.set("resultType", "core")
  url.searchParams.set("pageSize", "3")

  let response: Response
  try {
    response = await fetchFn(url.toString(), { signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) })
  } catch {
    return { status: "error" }
  }

  if (response.status === 404) return { status: "not_oa" }
  if (!response.ok) return { status: "error" }

  let body: EuropePmcSearchResponse
  try {
    body = (await response.json()) as EuropePmcSearchResponse
  } catch {
    return { status: "error" }
  }

  const results = body.resultList?.result ?? []
  const match = results.find((entry) => normalizeDoi(entry.doi) === doi)
  if (!match) return { status: "not_oa" }

  const openEntries = (match.fullTextUrlList?.fullTextUrl ?? []).filter((entry) => {
    const code = entry.availabilityCode?.toUpperCase()
    return code === "OA" || code === "F" || /open access|free/i.test(entry.availability ?? "")
  })
  const pdfUrl = openEntries
    .filter((entry) => entry.documentStyle?.toLowerCase() === "pdf")
    .map((entry) => httpUrl(entry.url))
    .find((u): u is string => Boolean(u))
  const htmlEntry = openEntries
    .filter((entry) => {
      const style = entry.documentStyle?.toLowerCase()
      return style === "html" || style === "doi"
    })
    .map((entry) => httpUrl(entry.url))
    .find((u): u is string => Boolean(u))
  const pmcFallback =
    match.isOpenAccess === "Y" && /^PMC\d+$/.test(match.pmcid ?? "")
      ? `https://europepmc.org/article/PMC/${match.pmcid}`
      : undefined
  const oaUrl = htmlEntry ?? pmcFallback

  if (oaUrl || pdfUrl) {
    return { status: "found", payload: buildFoundPayload(oaUrl, pdfUrl, "europepmc") }
  }
  return { status: "not_oa" }
}

/**
 * Core handler for GET /api/resolve?doi=<doi>. Framework-free so it can be
 * unit tested directly; `route.ts` is a thin wrapper that wires in
 * NextRequest/NextResponse and process.env.
 *
 * Resolution chain:
 * 1. Validate DOI shape (400) -> cache hit (200) -> rate limit (429).
 * 2. Unpaywall (when UNPAYWALL_EMAIL is configured) -> OpenAlex -> Europe PMC.
 * 3. Returns 200 with `{ doi, isOa: false, oaUrl: null, pdfUrl: null, htmlUrl: null, source: "none" }`
 *    when at least one upstream definitively confirms no open access, or 502 when
 *    every configured upstream fails. Never crashes with 503 solely because
 *    UNPAYWALL_EMAIL is unset.
 */
export async function handleResolve(rawDoi: string | null, deps: HandleResolveDeps): Promise<HandleResolveResponse> {
  const doi = normalizeDoi(rawDoi)
  if (!doi || !doi.startsWith("10.") || /[\s"<>]/.test(doi)) {
    return { status: 400, body: { error: "invalid doi" } }
  }

  const cache = deps.cache ?? defaultCache
  const cached = cache.get(doi)
  if (cached) {
    return {
      status: 200,
      body: { doi, ...cached },
      headers: { "Cache-Control": RESOLVE_CACHE_CONTROL },
    }
  }

  const bucket = deps.bucket ?? defaultBucket
  if (!bucket.take(BUCKET_KEY)) {
    return { status: 429, body: { error: "rate limited" }, headers: { "Retry-After": RETRY_AFTER_SECONDS } }
  }

  let sawDefinitiveResponse = false
  let hadUpstreamError = false

  const email = deps.email?.trim()
  if (email) {
    try {
      const result = await resolveOa(doi, { fetchFn: deps.fetchFn, email })
      if (result.isOa && (result.oaUrl || result.pdfUrl)) {
        const payload = buildFoundPayload(result.oaUrl, result.pdfUrl, "unpaywall")
        cache.set(doi, payload)
        return {
          status: 200,
          body: { doi, ...payload },
          headers: { "Cache-Control": RESOLVE_CACHE_CONTROL },
        }
      }
      sawDefinitiveResponse = true
    } catch (err) {
      if (err instanceof PaperSourceError) {
        hadUpstreamError = true
      } else {
        throw err
      }
    }
  }

  for (const lookup of [
    () => resolveViaOpenAlex(doi, { fetchFn: deps.fetchFn, email, openalexApiKey: deps.openalexApiKey }),
    () => resolveViaEuropePmc(doi, { fetchFn: deps.fetchFn }),
  ]) {
    const outcome = await lookup()
    if (outcome.status === "found") {
      cache.set(doi, outcome.payload)
      return {
        status: 200,
        body: { doi, ...outcome.payload },
        headers: { "Cache-Control": RESOLVE_CACHE_CONTROL },
      }
    }
    if (outcome.status === "not_oa") {
      sawDefinitiveResponse = true
    } else {
      hadUpstreamError = true
    }
  }

  if (sawDefinitiveResponse) {
    const nonePayload: ResolvePayload = {
      isOa: false,
      oaUrl: null,
      pdfUrl: null,
      htmlUrl: null,
      source: "none",
    }
    cache.set(doi, nonePayload)
    return {
      status: 200,
      body: { doi, ...nonePayload },
      headers: { "Cache-Control": RESOLVE_CACHE_CONTROL },
    }
  }

  if (hadUpstreamError) {
    return { status: 502, body: { error: "upstream error" } }
  }

  return {
    status: 200,
    body: { doi, isOa: false, oaUrl: null, pdfUrl: null, htmlUrl: null, source: "none" },
    headers: { "Cache-Control": RESOLVE_CACHE_CONTROL },
  }
}
