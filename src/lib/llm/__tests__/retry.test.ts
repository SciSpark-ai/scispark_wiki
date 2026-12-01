import { describe, it, expect } from "vitest"
import { withRetry } from "../retry"
import { MockProvider } from "../mock-provider"
import { LLMError, LLMTransientError, LLMAuthError, LLMRateLimitError, type LLMResult } from "../types"

const ok = (text: string): LLMResult => ({
  text, usage: { inputTokens: 1, outputTokens: 1 },
  model: "m", provider: "anthropic", stopReason: "end_turn",
})

describe("withRetry", () => {
  it("retries transient errors then succeeds", async () => {
    const p = new MockProvider([new LLMTransientError("overloaded"), ok("hi")])
    const sleeps: number[] = []
    const result = await withRetry(() => p.complete("m", { messages: [] }), {
      sleep: async (ms) => { sleeps.push(ms) },
    })
    expect(result.text).toBe("hi")
    expect(sleeps).toHaveLength(1)
  })
  it("does not retry auth errors", async () => {
    const p = new MockProvider([new LLMAuthError("bad key"), ok("never")])
    await expect(withRetry(() => p.complete("m", { messages: [] }), { sleep: async () => {} }))
      .rejects.toThrow(LLMAuthError)
    expect(p.calls).toHaveLength(1)
  })
  it("gives up after retries and rethrows", async () => {
    const p = new MockProvider([
      new LLMTransientError("1"), new LLMTransientError("2"), new LLMTransientError("3"),
    ])
    await expect(withRetry(() => p.complete("m", { messages: [] }), { retries: 2, sleep: async () => {} }))
      .rejects.toThrow("3")
  })
  it("honors retryAfterMs hint from LLMRateLimitError", async () => {
    const p = new MockProvider([new LLMRateLimitError("slow", 2500), ok("success")])
    const sleeps: number[] = []
    const result = await withRetry(() => p.complete("m", { messages: [] }), {
      sleep: async (ms) => { sleeps.push(ms) },
    })
    expect(result.text).toBe("success")
    expect(sleeps).toEqual([2500])
  })
  it("falls back to exponential backoff when retryAfterMs is absent", async () => {
    const p = new MockProvider([new LLMRateLimitError("slow"), ok("success")])
    const sleeps: number[] = []
    const result = await withRetry(() => p.complete("m", { messages: [] }), {
      baseDelayMs: 100,
      sleep: async (ms) => { sleeps.push(ms) },
    })
    expect(result.text).toBe("success")
    expect(sleeps).toEqual([100])
  })
  it("aborts immediately during backoff sleep when signal fires", async () => {
    const p = new MockProvider([new LLMTransientError("overloaded"), ok("never")])
    const controller = new AbortController()
    const started = Date.now()
    const pending = withRetry(() => p.complete("m", { messages: [] }), {
      baseDelayMs: 60_000,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 15)
    await expect(pending).rejects.toThrow(LLMError)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(p.calls).toHaveLength(1)
  })
  it("rejects without calling fn when signal is already aborted", async () => {
    const p = new MockProvider([ok("never")])
    const controller = new AbortController()
    controller.abort()
    await expect(withRetry(() => p.complete("m", { messages: [] }), { signal: controller.signal }))
      .rejects.toThrow(/cancelled/i)
    expect(p.calls).toHaveLength(0)
  })
})
