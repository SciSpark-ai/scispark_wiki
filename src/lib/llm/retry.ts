import { isRetryable, LLMError, LLMRateLimitError } from "./types"

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms))
  if (signal.aborted) return Promise.reject(new LLMError("AI request cancelled."))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new LLMError("AI request cancelled."))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: { retries?: number; baseDelayMs?: number; sleep?: (ms: number) => Promise<void>; signal?: AbortSignal } = {},
): Promise<T> {
  const retries = Math.max(0, opts.retries ?? 2)
  const base = opts.baseDelayMs ?? 1000
  const sleep = opts.sleep ?? ((ms: number) => abortableSleep(ms, opts.signal))

  let lastError: unknown
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (opts.signal?.aborted) throw new LLMError("AI request cancelled.")
    try {
      return await fn()
    } catch (e) {
      lastError = e
      if (opts.signal?.aborted || !isRetryable(e) || attempt === retries) throw e
      const hinted = e instanceof LLMRateLimitError ? e.retryAfterMs : undefined
      await sleep(hinted ?? base * 2 ** attempt)
    }
  }
  throw lastError
}
