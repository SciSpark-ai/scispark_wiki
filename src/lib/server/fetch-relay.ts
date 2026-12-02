import { TokenBucket } from "./rate-limit"

/**
 * Allowlisted publisher/OA hosts for the /api/fetch CORS relay. Matching is
 * by exact host or dot-suffix ("www.arxiv.org" matches "arxiv.org") - never
 * substring `includes`, which lookalikes like "evil-arxiv.org" or
 * suffix-attacks like "arxiv.org.evil.com" would defeat.
 */
export const RELAY_ALLOWED_HOSTS = [
  "arxiv.org",
  "europepmc.org",
  "ncbi.nlm.nih.gov",
  "biorxiv.org",
  "medrxiv.org",
  "openalex.org",
  "frontiersin.org",
  "escholarship.org",
  "plos.org",
  "elifesciences.org",
  "mdpi.com",
  "biomedcentral.com",
  "springeropen.com",
  "nature.com",
  "aclanthology.org",
  "proceedings.mlr.press",
  "openreview.net",
  "proceedings.neurips.cc",
  "hal.science",
  "zenodo.org",
  "osf.io",
  "peerj.com",
  "jmir.org",
  "hindawi.com",
  "wiley.com",
]

const MAX_REDIRECT_HOPS = 3
const DEFAULT_MAX_BYTES = 50_000_000

const IP_BUCKET_CAPACITY = 120
const IP_BUCKET_REFILL_PER_SEC = 10
const RATE_LIMIT_RETRY_AFTER_SECONDS = "5"

// Raster image types cover paper figures relayed for the in-app reader
// (M6 follow-up). image/svg+xml stays deliberately excluded: SVG can carry
// script, and while <img> contexts won't run it, this relay serves bytes on
// OUR origin — a directly-navigated SVG would execute there.
const ALLOWED_CONTENT_TYPES = new Set([
  "application/pdf",
  "text/html",
  "application/xml",
  "text/xml",
  "text/plain",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
])

// Document content types that browsers can parse and execute scripts from if
// navigated directly or embedded in a frame on our loopback origin. Sandboxing
// and framing denial block script execution in browser navigation/iframe
// contexts while leaving fetch() body reads completely unaffected.
const SANDBOXED_DOCUMENT_TYPES = new Set([
  "text/html",
  "application/xml",
  "text/xml",
])

const RELAY_CACHE_CONTROL = "public, s-maxage=3600"

// Generic, URL-free rejection bodies (privacy: never echo the requested URL
// or upstream details back to the caller).
const ERROR_BAD_URL = { error: "invalid url" }
const ERROR_FORBIDDEN = { error: "url not allowed" }
const ERROR_UNSUPPORTED_TYPE = { error: "unsupported content type" }
const ERROR_RATE_LIMITED = { error: "rate limited" }
const ERROR_UPSTREAM = { error: "upstream fetch failed" }

// Module-level bucket shared across requests within a serverless instance's
// lifetime (reset on cold start - acceptable per the M3 design notes).
const defaultIpBuckets = new TokenBucket({ capacity: IP_BUCKET_CAPACITY, refillPerSec: IP_BUCKET_REFILL_PER_SEC })

export interface HandleFetchRelayDeps {
  fetchFn?: typeof fetch
  ipBuckets?: TokenBucket
  /** Byte cap for the relayed body; defaults to 50 MB. Injectable for tests. */
  maxBytes?: number
  /** Per-hop timeout also bounds consumption of the upstream response body. */
  timeoutMs?: number
}

function isAllowedHost(hostname: string): boolean {
  return RELAY_ALLOWED_HOSTS.some((entry) => hostname === entry || hostname.endsWith("." + entry))
}

function parseUrl(raw: string | null): URL | null {
  if (!raw) return null
  try {
    return new URL(raw)
  } catch {
    return null
  }
}

/**
 * Validates a candidate URL (the original request, or a redirect hop)
 * against the relay's security rules. Returns the rejection status (403)
 * or null when the URL is allowed. Order: scheme -> userinfo -> allowlist ->
 * port (only default ports; non-default ports are the unpinned SSRF class).
 */
function rejectionStatus(url: URL): number | null {
  if (url.protocol !== "https:") return 403
  if (url.username || url.password) return 403
  // Europe PMC's documented OA lookup/XML API only; not arbitrary EBI paths.
  const europePmcApi = url.hostname === "www.ebi.ac.uk"
    && /^\/europepmc\/webservices\/rest\/(?:search|PMC\d+\/fullTextXML)$/.test(url.pathname)
  if (!isAllowedHost(url.hostname) && !europePmcApi) return 403
  if (url.port !== "") return 403
  return null
}

/**
 * Wraps a byte stream with a hard cap: once the running total of bytes
 * enqueued exceeds `maxBytes`, the stream is terminated with an error
 * (`controller.error`) rather than silently truncated - callers reading the
 * relayed body will see the read reject/throw partway through. This is a
 * deliberate abort, not a clean truncation; documented in the plan as
 * "clients see a truncated/aborted body".
 */
function capStream(maxBytes: number): TransformStream<Uint8Array, Uint8Array> {
  let total = 0
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength
      if (total > maxBytes) {
        controller.error(new Error("relayed response exceeded the size cap"))
        return
      }
      controller.enqueue(chunk)
    },
  })
}

/**
 * Core handler for GET /api/fetch?url=. Framework-free CORS relay for
 * public paper full texts. Every rule here is a security boundary:
 *
 * 1. IP rate limit checked first, before any network call.
 * 2. The URL must parse, use https, carry no userinfo, and target an
 *    allowlisted host (exact or subdomain match - never substring `includes`).
 * 3. Upstream is fetched with redirect: "manual"; each 3xx hop is resolved
 *    and re-validated against the same rules, up to 3 hops.
 * 4. The final response's Content-Type must be one of a small allowlist;
 *    the body is streamed through a byte-capped TransformStream; response
 *    headers are rebuilt from scratch (Content-Type, Cache-Control - never
 *    the upstream Content-Length, which the byte cap can invalidate) so
 *    upstream Set-Cookie is never forwarded.
 *
 * No part of this function logs the requested URL, and no rejection body
 * echoes it back to the caller.
 */
export async function handleFetchRelay(
  rawUrl: string | null,
  clientKey: string,
  deps: HandleFetchRelayDeps = {},
): Promise<Response> {
  const buckets = deps.ipBuckets ?? defaultIpBuckets
  if (!buckets.take(clientKey)) {
    return Response.json(ERROR_RATE_LIMITED, { status: 429, headers: { "Retry-After": RATE_LIMIT_RETRY_AFTER_SECONDS } })
  }

  let url = parseUrl(rawUrl)
  if (!url) {
    return Response.json(ERROR_BAD_URL, { status: 400 })
  }

  const initialRejection = rejectionStatus(url)
  if (initialRejection) {
    return Response.json(ERROR_FORBIDDEN, { status: initialRejection })
  }

  const fetchFn = deps.fetchFn ?? fetch
  const maxBytes = deps.maxBytes ?? DEFAULT_MAX_BYTES

  let response: Response
  let hops = 0
  for (;;) {
    try {
      response = await fetchFn(url.toString(), { redirect: "manual", signal: AbortSignal.timeout(deps.timeoutMs ?? 20_000) })
    } catch {
      // Network failure talking to an already-allowlisted host: generic
      // 502, no upstream error message or URL leaked to the caller.
      return Response.json(ERROR_UPSTREAM, { status: 502 })
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location")
      if (!location) break // Redirect with no Location: treat as the final (non-redirect) response.

      await response.body?.cancel().catch(() => {})

      if (hops >= MAX_REDIRECT_HOPS) {
        return Response.json(ERROR_FORBIDDEN, { status: 403 })
      }

      let nextUrl: URL
      try {
        nextUrl = new URL(location, url)
      } catch {
        return Response.json(ERROR_BAD_URL, { status: 400 })
      }

      const hopRejection = rejectionStatus(nextUrl)
      if (hopRejection) {
        return Response.json(ERROR_FORBIDDEN, { status: hopRejection })
      }

      hops += 1
      url = nextUrl
      continue
    }

    break
  }

  const contentType = response.headers.get("content-type") ?? ""
  const contentTypePrefix = contentType.split(";")[0].trim().toLowerCase()
  if (!ALLOWED_CONTENT_TYPES.has(contentTypePrefix)) {
    await response.body?.cancel().catch(() => {})
    return Response.json(ERROR_UNSUPPORTED_TYPE, { status: 415 })
  }

  const outHeaders = new Headers()
  outHeaders.set("Content-Type", contentType)
  // Belt-and-suspenders for the image types above: the browser must never
  // re-interpret a relayed body as something scriptable on our origin.
  outHeaders.set("X-Content-Type-Options", "nosniff")
  if (SANDBOXED_DOCUMENT_TYPES.has(contentTypePrefix)) {
    outHeaders.set("Content-Security-Policy", "sandbox")
    outHeaders.set("X-Frame-Options", "DENY")
  }
  // Deliberately NOT copying upstream Content-Length: the byte cap can abort
  // the stream mid-body, which would make an advertised length wrong (and an
  // upstream could lie about it in the first place). Chunked transfer
  // encoding (the default when no Content-Length is set) handles this fine.
  outHeaders.set("Cache-Control", RELAY_CACHE_CONTROL)

  const body = response.body ? response.body.pipeThrough(capStream(maxBytes)) : null

  return new Response(body, { status: response.status, headers: outHeaders })
}
