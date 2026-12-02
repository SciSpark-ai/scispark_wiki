import { describe, it, expect } from "vitest"
import { AnthropicProvider } from "../providers/anthropic"
import { LLMError, LLMAuthError, LLMBadRequestError, LLMRateLimitError, LLMTransientError, isRetryable } from "../types"

function fakeFetch(status: number, body: unknown, responseHeaders?: Record<string, string>): { fn: typeof fetch; captured: { url?: string; init?: RequestInit } } {
  const captured: { url?: string; init?: RequestInit } = {}
  const fn = (async (url: RequestInfo | URL, init?: RequestInit) => {
    captured.url = String(url)
    captured.init = init
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...responseHeaders },
    })
  }) as typeof fetch
  return { fn, captured }
}

const OK_MESSAGE = {
  id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-4-5",
  content: [{ type: "text", text: "hello" }],
  stop_reason: "end_turn", stop_sequence: null,
  usage: { input_tokens: 10, output_tokens: 5 },
}

describe("AnthropicProvider", () => {
  it("sends a Messages API request and maps the result", async () => {
    const { fn, captured } = fakeFetch(200, OK_MESSAGE)
    const p = new AnthropicProvider("sk-test", fn)
    const result = await p.complete("claude-haiku-4-5", {
      messages: [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }],
    })
    expect(captured.url).toContain("/v1/messages")
    const sent = JSON.parse(String(captured.init?.body))
    expect(sent.model).toBe("claude-haiku-4-5")
    expect(sent.system).toBe("be brief")                      // system extracted from messages
    expect(sent.messages).toEqual([{ role: "user", content: "hi" }])
    expect(result.text).toBe("hello")
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 })
    expect(result.provider).toBe("anthropic")
  })

  it("maps 401 to LLMAuthError", async () => {
    const { fn } = fakeFetch(401, { type: "error", error: { type: "authentication_error", message: "bad key" } })
    const p = new AnthropicProvider("sk-bad", fn)
    await expect(p.complete("claude-haiku-4-5", { messages: [{ role: "user", content: "hi" }] }))
      .rejects.toThrow(LLMAuthError)
  })

  it("passes jsonSchema through output_config and parses json", async () => {
    const { fn, captured } = fakeFetch(200, {
      ...OK_MESSAGE,
      content: [{ type: "text", text: '{"a":1}' }],
    })
    const p = new AnthropicProvider("sk-test", fn)
    const result = await p.complete("claude-haiku-4-5", {
      messages: [{ role: "user", content: "extract" }],
      jsonSchema: { type: "object", properties: { a: { type: "number" } }, required: ["a"], additionalProperties: false },
    })
    const sent = JSON.parse(String(captured.init?.body))
    expect(sent.output_config?.format?.type).toBe("json_schema")
    expect(result.json).toEqual({ a: 1 })
  })

  it("maps 429 with retry-after header to LLMRateLimitError with retryAfterMs", async () => {
    const { fn } = fakeFetch(429, { type: "error", error: { type: "rate_limit_error", message: "rate limited" } }, { "retry-after": "3" })
    const p = new AnthropicProvider("sk-test", fn)
    await expect(p.complete("claude-haiku-4-5", { messages: [{ role: "user", content: "hi" }] }))
      .rejects.toThrow(LLMRateLimitError)
    try {
      await p.complete("claude-haiku-4-5", { messages: [{ role: "user", content: "hi" }] })
    } catch (e) {
      expect(e).toBeInstanceOf(LLMRateLimitError)
      expect((e as LLMRateLimitError).retryAfterMs).toBe(3000)
    }
  })

  it("maps 429 without retry-after header to LLMRateLimitError with undefined retryAfterMs", async () => {
    const { fn } = fakeFetch(429, { type: "error", error: { type: "rate_limit_error", message: "rate limited" } })
    const p = new AnthropicProvider("sk-test", fn)
    try {
      await p.complete("claude-haiku-4-5", { messages: [{ role: "user", content: "hi" }] })
    } catch (e) {
      expect(e).toBeInstanceOf(LLMRateLimitError)
      expect((e as LLMRateLimitError).retryAfterMs).toBeUndefined()
    }
  })

  it("maps 500 to LLMTransientError", async () => {
    const { fn } = fakeFetch(500, { type: "error", error: { type: "internal_server_error", message: "server error" } })
    const p = new AnthropicProvider("sk-test", fn)
    await expect(p.complete("claude-haiku-4-5", { messages: [{ role: "user", content: "hi" }] }))
      .rejects.toThrow(LLMTransientError)
  })
  it("authenticates with x-api-key and pins the API version", async () => {
    const { fn, captured } = fakeFetch(200, OK_MESSAGE)
    await new AnthropicProvider("sk-test", fn).complete("claude-haiku-4-5", { messages: [{ role: "user", content: "hi" }] })
    const headers = captured.init?.headers as Record<string, string>
    expect(headers["x-api-key"]).toBe("sk-test")
    expect(headers["anthropic-version"]).toBe("2023-06-01")
    expect(headers["content-type"]).toBe("application/json")
  })

  it.each([false, true])("maps a mid-body timeout to LLMTransientError (streaming: %s)", async (streaming) => {
    const fetchFn = (async (_url, init) => new Response(new ReadableStream({
      start(controller) {
        // A fake fetch must reproduce native fetch's signal-driven body abort.
        const signal = init?.signal
        signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true })
      },
    }), { headers: { "content-type": streaming ? "text/event-stream" : "application/json" } })) as typeof fetch
    const provider = new AnthropicProvider("sk-test", fetchFn, 10)
    await expect(provider.complete("claude-haiku-4-5", {
      messages: [{ role: "user", content: "hi" }],
      ...(streaming ? { onText: () => {} } : {}),
    })).rejects.toThrow(LLMTransientError)
  })

  it.each([false, true])("maps malformed body JSON to LLMBadRequestError (streaming: %s)", async (streaming) => {
    const fetchFn = (async () => new Response(streaming ? "data: not-json\n\n" : "not-json")) as typeof fetch
    const provider = new AnthropicProvider("sk-test", fetchFn)
    await expect(provider.complete("claude-haiku-4-5", {
      messages: [{ role: "user", content: "hi" }],
      ...(streaming ? { onText: () => {} } : {}),
    })).rejects.toThrow(LLMBadRequestError)
  })

  it("preserves the stream's own transient errors", async () => {
    const fetchFn = (async () => new Response('data: {"type":"error","error":{"message":"overloaded"}}\n\n')) as typeof fetch
    const provider = new AnthropicProvider("sk-test", fetchFn)
    await expect(provider.complete("claude-haiku-4-5", {
      messages: [{ role: "user", content: "hi" }], onText: () => {},
    })).rejects.toThrow(LLMTransientError)
  })

  it("marks omitted usage as unreported rather than free work", async () => {
    const body: Partial<typeof OK_MESSAGE> = { ...OK_MESSAGE }
    delete body.usage
    const { fn } = fakeFetch(200, body)
    const result = await new AnthropicProvider("sk-test", fn).complete("claude-haiku-4-5", {
      messages: [{ role: "user", content: "hi" }],
    })
    expect(result.usage.reported).toBe(false)
  })

  it("folds leading assistant messages into system so messages start with a user turn", async () => {
    const { fn, captured } = fakeFetch(200, OK_MESSAGE)
    await new AnthropicProvider("sk-test", fn).complete("claude-haiku-4-5", {
      messages: [
        { role: "system", content: "be brief" },
        { role: "assistant", content: "Welcome!" },
        { role: "user", content: "hi" },
      ],
    })
    const sent = JSON.parse(String(captured.init?.body))
    expect(sent.messages).toEqual([{ role: "user", content: "hi" }])
    expect(sent.system).toContain("be brief")
    expect(sent.system).toContain("Welcome!")
  })

  it("sanitizes output_config.format.schema while preserving property names and additionalProperties", async () => {
    const { fn, captured } = fakeFetch(200, { ...OK_MESSAGE, content: [{ type: "text", text: '{"pattern":"abc"}' }] })
    await new AnthropicProvider("sk-test", fn).complete("claude-haiku-4-5", {
      messages: [{ role: "user", content: "extract" }],
      jsonSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          pattern: { type: "string", minLength: 1, maxLength: 50, pattern: "^[a-z]+$" },
          score: { type: "number", minimum: 0, maximum: 10 },
          tags: { type: "array", minItems: 1, maxItems: 5, items: { type: "string" } },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
    })
    const sent = JSON.parse(String(captured.init?.body))
    const wire = sent.output_config.format.schema
    expect(wire).not.toHaveProperty("$schema")
    expect(wire.additionalProperties).toBe(false)
    expect(wire.properties.pattern).toEqual({ type: "string" })
    expect(wire.properties.score).toEqual({ type: "number" })
    expect(wire.properties.tags).toEqual({ type: "array", items: { type: "string" } })
  })

  it("wires req.signal and maps caller cancellation to non-retryable LLMError", async () => {
    const preAborted = new AbortController()
    preAborted.abort()
    let called = false
    const provider = new AnthropicProvider("sk-test", (async () => { called = true; return new Response("{}") }) as typeof fetch)
    await expect(provider.complete("claude-haiku-4-5", { messages: [{ role: "user", content: "hi" }], signal: preAborted.signal }))
      .rejects.toThrow(/cancelled/i)
    expect(called).toBe(false)

    const midFlight = new AbortController()
    const hangingFetch = ((_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })
        queueMicrotask(() => midFlight.abort())
      })) as typeof fetch
    const err = await new AnthropicProvider("sk-test", hangingFetch, 10_000)
      .complete("claude-haiku-4-5", { messages: [{ role: "user", content: "hi" }], signal: midFlight.signal })
      .catch((e) => e)
    expect(err).toBeInstanceOf(LLMError)
    expect(isRetryable(err)).toBe(false)
  })

})
