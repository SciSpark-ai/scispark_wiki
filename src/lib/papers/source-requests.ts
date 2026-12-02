/** Source transports are server-owned. Keep HTTP pacing here, below both the
 * direct feed adapters and /api/search; route-only throttles miss feed traffic.
 * Conservative even with keys: S2 <= 1/s, PubMed < 3/s (ESearch + EFetch count).
 * Limits verified 2026-09-06 against the sources' official usage guidelines.
 */
export type PacedSource = "s2" | "pubmed"
export type SourceQueueKey = "s2:keyed" | "s2:anon" | "pubmed"
const INTERVAL_MS: Record<SourceQueueKey, number> = { "s2:keyed": 1000, "s2:anon": 1000, pubmed: 350 }
const DEFAULT_COOLDOWN_MS = 5000
/** Cap upstream Retry-After pauses so a single punitive header cannot freeze local searches. */
export const MAX_COOLDOWN_MS = 15_000

/** Also releases queue/deadline bookkeeping if an injected transport ignores
 * AbortSignal. Real fetch receives the same signal, including response bodies. */
function abortable<T>(task: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return task
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new DOMException("Request cancelled", "AbortError"))
    task.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
    if (signal.aborted) abort()
    else signal.addEventListener("abort", abort, { once: true })
  })
}

async function pause(ms: number, signal?: AbortSignal | null): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await abortable(new Promise<void>((resolve) => { timer = setTimeout(resolve, ms) }), signal)
  } finally { clearTimeout(timer) }
}

function cooldownMs(value: string | null): number {
  if (!value?.trim()) return DEFAULT_COOLDOWN_MS
  const numeric = Number(value)
  const delay = Number.isFinite(numeric) ? numeric * 1000 : Date.parse(value) - Date.now()
  if (!Number.isFinite(delay) || delay < 0) return DEFAULT_COOLDOWN_MS
  return Math.min(delay, MAX_COOLDOWN_MS)
}

function hasHeaderValue(input: Parameters<typeof fetch>[0], init: RequestInit | undefined, name: string): boolean {
  const lower = name.toLowerCase()
  const headers = init?.headers
  if (headers) {
    if (headers instanceof Headers) return Boolean(headers.get(name)?.trim())
    if (Array.isArray(headers)) {
      return headers.some(([k, v]) => k.toLowerCase() === lower && typeof v === "string" && v.trim() !== "")
    }
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower && typeof v === "string" && v.trim() !== "") return true
    }
    return false
  }
  if (typeof Request !== "undefined" && input instanceof Request) {
    return Boolean(input.headers.get(name)?.trim())
  }
  return false
}

function createQueueFetch(queue: SourceQueueKey, fetchFn: typeof fetch): typeof fetch {
  let tail: Promise<unknown> = Promise.resolve()
  let nextStart = 0
  return (input, init) => {
    const signal = init?.signal
    const run = async () => {
      for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted()
        // Chunk long Retry-After delays to avoid setTimeout integer overflow.
        while (nextStart > Date.now()) await pause(Math.min(nextStart - Date.now(), 60_000), signal)
        signal?.throwIfAborted()
        nextStart = Date.now() + INTERVAL_MS[queue]
        const response = await abortable(fetchFn(input, init), signal)
        if (response.status !== 429 && response.status !== 503) return response
        nextStart = Math.max(nextStart, Date.now() + cooldownMs(response.headers.get("Retry-After")))
        if (attempt === 1) return response
        // Release the discarded body's connection before the sole retry.
        await response.body?.cancel()
      }
    }
    const result = tail.then(run)
    tail = result.catch(() => {})
    // Cancellation rejects promptly even while another request owns the queue.
    return abortable(result, signal)
  }
}

/** One queue per source partition, no bursts or overlapping header requests.
 * Semantic Scholar partitions keyed (`x-api-key`) and anonymous traffic into
 * separate queues (`s2:keyed` vs `s2:anon`) so unauthenticated 429s never freeze
 * keyed searches or Settings connection tests. Retries acquire a paced slot,
 * with at most one retry for 429/503, and upstream cooldowns are capped at
 * MAX_COOLDOWN_MS. */
export function createSourceFetch(source: PacedSource | SourceQueueKey, fetchFn: typeof fetch): typeof fetch {
  if (source === "s2") {
    const keyed = createQueueFetch("s2:keyed", fetchFn)
    const anon = createQueueFetch("s2:anon", fetchFn)
    return (input, init) => (hasHeaderValue(input, init, "x-api-key") ? keyed(input, init) : anon(input, init))
  }
  return createQueueFetch(source, fetchFn)
}

// globalThis keeps independent Next route bundles/hot reloads in one local
// server process on the same queues. Separate server processes/IP peers still
// need their own coordination; this is not a distributed rate limiter.
const runtime = globalThis as typeof globalThis & {
  __scisparkSourceFetch?: {
    "s2:keyed": typeof fetch
    "s2:anon": typeof fetch
    s2: typeof fetch
    pubmed: typeof fetch
  }
}

export function resetSourceFetchForTests(): void {
  delete runtime.__scisparkSourceFetch
}

export function sourceFetch(source: PacedSource | SourceQueueKey): typeof fetch {
  if (!runtime.__scisparkSourceFetch) {
    const keyed = createQueueFetch("s2:keyed", (...args) => fetch(...args))
    const anon = createQueueFetch("s2:anon", (...args) => fetch(...args))
    runtime.__scisparkSourceFetch = {
      "s2:keyed": keyed,
      "s2:anon": anon,
      s2: (input, init) => (hasHeaderValue(input, init, "x-api-key") ? keyed(input, init) : anon(input, init)),
      pubmed: createQueueFetch("pubmed", (...args) => fetch(...args)),
    }
  }
  return runtime.__scisparkSourceFetch[source]
}

/** Bound a whole logical search, including queue wait, retries and body parsing.
 * A feed deadline can abort the same work sooner; no delayed ghost searches. */
export async function withSourceDeadline<T>(
  parent: AbortSignal | undefined, task: (signal: AbortSignal) => Promise<T>, timeoutMs = 20_000,
): Promise<T> {
  const signal = AbortSignal.any([...(parent ? [parent] : []), AbortSignal.timeout(timeoutMs)])
  signal.throwIfAborted()
  return abortable(task(signal), signal)
}
