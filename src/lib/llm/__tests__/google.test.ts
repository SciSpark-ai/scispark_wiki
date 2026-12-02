import { describe, it, expect } from "vitest"
import { GoogleProvider, stripUnsupportedSchemaKeywords } from "../providers/google"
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

const OK_RESPONSE = {
  candidates: [
    {
      content: { role: "model", parts: [{ text: "hello" }] },
      finishReason: "STOP",
    },
  ],
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
  modelVersion: "gemini-test",
}

describe("GoogleProvider", () => {
  it("sends a generateContent request with x-goog-api-key auth, systemInstruction, and role mapping", async () => {
    const { fn, captured } = fakeFetch(200, OK_RESPONSE)
    const p = new GoogleProvider("key-test", fn)
    const result = await p.complete("gemini-test", {
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "hi" },
        { role: "assistant", content: "sure" },
      ],
    })

    expect(captured.url).toContain("models/gemini-test:generateContent")
    const headers = captured.init?.headers as Record<string, string>
    expect(headers["x-goog-api-key"]).toBe("key-test")

    const sent = JSON.parse(String(captured.init?.body))
    expect(sent.systemInstruction).toEqual({ parts: [{ text: "be brief" }] })
    expect(sent.contents).toEqual([
      { role: "user", parts: [{ text: "hi" }] },
      { role: "model", parts: [{ text: "sure" }] },
    ]) // assistant -> model role mapping

    expect(result.text).toBe("hello")
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 })
    expect(result.provider).toBe("google")
    expect(result.stopReason).toBe("STOP")
  })

  it("joins multiple text parts from candidates[0].content.parts", async () => {
    const { fn } = fakeFetch(200, {
      ...OK_RESPONSE,
      candidates: [
        {
          content: { role: "model", parts: [{ text: "hello " }, { text: "world" }] },
          finishReason: "STOP",
        },
      ],
    })
    const p = new GoogleProvider("key-test", fn)
    const result = await p.complete("gemini-test", { messages: [{ role: "user", content: "hi" }] })
    expect(result.text).toBe("hello world")
  })

  it("defaults stopReason to 'unknown' when finishReason is missing", async () => {
    const { fn } = fakeFetch(200, {
      candidates: [{ content: { role: "model", parts: [{ text: "hi" }] } }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
    })
    const p = new GoogleProvider("key-test", fn)
    const result = await p.complete("gemini-test", { messages: [{ role: "user", content: "hi" }] })
    expect(result.stopReason).toBe("unknown")
  })

  it("gracefully defaults on a malformed 200 response (no candidates)", async () => {
    const { fn } = fakeFetch(200, {})
    const p = new GoogleProvider("key-test", fn)
    const result = await p.complete("gemini-test", { messages: [{ role: "user", content: "hi" }] })
    expect(result.text).toBe("")
    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0, reported: false })
    expect(result.stopReason).toBe("unknown")
  })

  it("maps usage from usageMetadata.promptTokenCount/candidatesTokenCount", async () => {
    const { fn } = fakeFetch(200, { ...OK_RESPONSE, usageMetadata: { promptTokenCount: 42, candidatesTokenCount: 7, totalTokenCount: 49 } })
    const p = new GoogleProvider("key-test", fn)
    const result = await p.complete("gemini-test", { messages: [{ role: "user", content: "hi" }] })
    expect(result.usage).toEqual({ inputTokens: 42, outputTokens: 7 })
  })

  it("sends generationConfig.maxOutputTokens when maxTokens is set", async () => {
    const { fn, captured } = fakeFetch(200, OK_RESPONSE)
    const p = new GoogleProvider("key-test", fn)
    await p.complete("gemini-test", { messages: [{ role: "user", content: "hi" }], maxTokens: 2048 })
    const sent = JSON.parse(String(captured.init?.body))
    expect(sent.generationConfig.maxOutputTokens).toBe(2048)
  })

  it("sends responseMimeType/responseSchema for jsonSchema and strips unsupported keywords (additionalProperties), and parses json", async () => {
    const { fn, captured } = fakeFetch(200, {
      ...OK_RESPONSE,
      candidates: [{ content: { role: "model", parts: [{ text: '{"a":1}' }] }, finishReason: "STOP" }],
    })
    const p = new GoogleProvider("key-test", fn)
    const result = await p.complete("gemini-test", {
      messages: [{ role: "user", content: "extract" }],
      jsonSchema: {
        type: "object",
        properties: { a: { type: "number" } },
        required: ["a"],
        additionalProperties: false,
      },
    })

    const sent = JSON.parse(String(captured.init?.body))
    expect(sent.generationConfig.responseMimeType).toBe("application/json")
    expect(sent.generationConfig.responseSchema).toEqual({
      type: "object",
      properties: { a: { type: "number" } },
      required: ["a"],
    }) // additionalProperties stripped — unsupported in Gemini's Schema dialect (subset of OpenAPI 3.0)
    expect(sent.generationConfig.responseSchema.additionalProperties).toBeUndefined()
    expect(result.json).toEqual({ a: 1 })
  })

  it("strips additionalProperties recursively from nested schemas", async () => {
    const { fn, captured } = fakeFetch(200, OK_RESPONSE)
    const p = new GoogleProvider("key-test", fn)
    await p.complete("gemini-test", {
      messages: [{ role: "user", content: "extract" }],
      jsonSchema: {
        type: "object",
        properties: {
          items: {
            type: "array",
            items: { type: "object", properties: { b: { type: "string" } }, additionalProperties: false },
          },
        },
        additionalProperties: false,
      },
    })
    const sent = JSON.parse(String(captured.init?.body))
    expect(sent.generationConfig.responseSchema.additionalProperties).toBeUndefined()
    expect(sent.generationConfig.responseSchema.properties.items.items.additionalProperties).toBeUndefined()
  })

  it("maps 401 to LLMAuthError", async () => {
    const { fn } = fakeFetch(401, { error: { code: 401, message: "bad key", status: "UNAUTHENTICATED" } })
    const p = new GoogleProvider("key-bad", fn)
    await expect(p.complete("gemini-test", { messages: [{ role: "user", content: "hi" }] }))
      .rejects.toThrow(LLMAuthError)
  })

  it("maps 403 to LLMAuthError", async () => {
    const { fn } = fakeFetch(403, { error: { code: 403, message: "forbidden", status: "PERMISSION_DENIED" } })
    const p = new GoogleProvider("key-bad", fn)
    await expect(p.complete("gemini-test", { messages: [{ role: "user", content: "hi" }] }))
      .rejects.toThrow(LLMAuthError)
  })

  it("maps 429 with retry-after header to LLMRateLimitError with retryAfterMs", async () => {
    const { fn } = fakeFetch(429, { error: { code: 429, message: "rate limited" } }, { "retry-after": "2" })
    const p = new GoogleProvider("key-test", fn)
    try {
      await p.complete("gemini-test", { messages: [{ role: "user", content: "hi" }] })
      throw new Error("expected rejection")
    } catch (e) {
      expect(e).toBeInstanceOf(LLMRateLimitError)
      expect((e as LLMRateLimitError).retryAfterMs).toBe(2000)
    }
  })

  it("maps 429 without retry-after header to LLMRateLimitError with undefined retryAfterMs", async () => {
    const { fn } = fakeFetch(429, { error: { code: 429, message: "rate limited" } })
    const p = new GoogleProvider("key-test", fn)
    try {
      await p.complete("gemini-test", { messages: [{ role: "user", content: "hi" }] })
      throw new Error("expected rejection")
    } catch (e) {
      expect(e).toBeInstanceOf(LLMRateLimitError)
      expect((e as LLMRateLimitError).retryAfterMs).toBeUndefined()
    }
  })

  it("maps 500 to LLMTransientError", async () => {
    const { fn } = fakeFetch(500, { error: { code: 500, message: "server error" } })
    const p = new GoogleProvider("key-test", fn)
    await expect(p.complete("gemini-test", { messages: [{ role: "user", content: "hi" }] }))
      .rejects.toThrow(LLMTransientError)
  })

  it("maps other 4xx to LLMBadRequestError", async () => {
    const { fn } = fakeFetch(400, { error: { code: 400, message: "bad request" } })
    const p = new GoogleProvider("key-test", fn)
    await expect(p.complete("gemini-test", { messages: [{ role: "user", content: "hi" }] }))
      .rejects.toThrow(LLMBadRequestError)
  })

  it("maps network errors to LLMTransientError", async () => {
    const fn = (async () => { throw new Error("network down") }) as typeof fetch
    const p = new GoogleProvider("key-test", fn)
    await expect(p.complete("gemini-test", { messages: [{ role: "user", content: "hi" }] }))
      .rejects.toThrow(LLMTransientError)
  })

  it("has id 'google'", () => {
    const p = new GoogleProvider("key-test")
    expect(p.id).toBe("google")
  })

  it("inlines reused (non-recursive) $ref against $defs at every reference site, leaving no $ref/$defs behind", async () => {
    const { fn, captured } = fakeFetch(200, OK_RESPONSE)
    const p = new GoogleProvider("key-test", fn)
    const schema = {
      type: "object",
      properties: {
        a: { $ref: "#/$defs/Point" },
        b: { $ref: "#/$defs/Point" },
      },
      $defs: {
        Point: {
          type: "object",
          properties: { x: { type: "number" } },
          additionalProperties: false,
        },
      },
    }
    await p.complete("gemini-test", {
      messages: [{ role: "user", content: "extract" }],
      jsonSchema: schema,
    })

    const sent = JSON.parse(String(captured.init?.body))
    const responseSchema = sent.generationConfig.responseSchema
    expect(responseSchema).toEqual({
      type: "object",
      properties: {
        a: { type: "object", properties: { x: { type: "number" } } },
        b: { type: "object", properties: { x: { type: "number" } } },
      },
    })
    const serialized = JSON.stringify(responseSchema)
    expect(serialized).not.toContain("$ref")
    expect(serialized).not.toContain("$defs")
  })

  it("rejects recursive schemas with LLMBadRequestError mentioning recursive", async () => {
    const { fn } = fakeFetch(200, OK_RESPONSE)
    const p = new GoogleProvider("key-test", fn)
    const schema = {
      $ref: "#/$defs/Node",
      $defs: {
        Node: {
          type: "object",
          properties: {
            value: { type: "string" },
            items: { $ref: "#/$defs/Node" },
          },
        },
      },
    }
    await expect(
      p.complete("gemini-test", {
        messages: [{ role: "user", content: "extract" }],
        jsonSchema: schema,
      }),
    ).rejects.toThrow(LLMBadRequestError)
    await expect(
      p.complete("gemini-test", {
        messages: [{ role: "user", content: "extract" }],
        jsonSchema: schema,
      }),
    ).rejects.toThrow(/recursive/)
  })

  it("does not mutate the caller's schema object", async () => {
    const { fn } = fakeFetch(200, OK_RESPONSE)
    const p = new GoogleProvider("key-test", fn)
    const schema = {
      type: "object",
      properties: {
        a: { $ref: "#/$defs/Point" },
        b: { $ref: "#/$defs/Point" },
      },
      $defs: {
        Point: {
          type: "object",
          properties: { x: { type: "number" } },
          additionalProperties: false,
        },
      },
    }
    const before = JSON.parse(JSON.stringify(schema))
    await p.complete("gemini-test", {
      messages: [{ role: "user", content: "extract" }],
      jsonSchema: schema,
    })
    expect(schema).toEqual(before)
  })

  it("folds leading assistant messages into systemInstruction so contents start with user", async () => {
    const { fn, captured } = fakeFetch(200, OK_RESPONSE)
    await new GoogleProvider("key-test", fn).complete("gemini-2.0-flash", {
      messages: [
        { role: "system", content: "system prompt" },
        { role: "assistant", content: "Hello researcher!" },
        { role: "user", content: "Hi" },
      ],
    })
    const sent = JSON.parse(String(captured.init?.body))
    expect(sent.contents).toEqual([{ role: "user", parts: [{ text: "Hi" }] }])
    expect(sent.systemInstruction.parts[0].text).toContain("Hello researcher!")
  })

  it("rewrites Zod v4 nullable anyOf schemas into OpenAPI nullable:true and preserves property/$defs names matching stripped keywords", async () => {
    const { fn, captured } = fakeFetch(200, OK_RESPONSE)
    const p = new GoogleProvider("key-test", fn)
    await p.complete("gemini-2.5-pro", {
      messages: [{ role: "user", content: "extract" }],
      jsonSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          mode: { anyOf: [{ type: "string", enum: ["a", "b"] }, { type: "null" }] },
          nested: { anyOf: [{ $ref: "#/$defs/Item" }, { type: "null" }] },
          // Property names colliding with unsupported JSON Schema keywords must NOT be stripped.
          const: { type: "string" },
          allOf: { type: "number" },
          $defs: { type: "boolean" },
        },
        required: ["mode", "nested", "const", "allOf", "$defs"],
        additionalProperties: false,
        $defs: {
          Item: { type: "object", properties: { name: { type: "string" } }, additionalProperties: false },
        },
      },
    })
    const sent = JSON.parse(String(captured.init?.body))
    expect(sent.generationConfig.responseSchema).toEqual({
      type: "object",
      properties: {
        mode: { type: "string", enum: ["a", "b"], nullable: true },
        nested: { type: "object", properties: { name: { type: "string" } }, nullable: true },
        const: { type: "string" },
        allOf: { type: "number" },
        $defs: { type: "boolean" },
      },
      required: ["mode", "nested", "const", "allOf", "$defs"],
    })
    // Direct unit check for $defs map preservation when stripUnsupportedSchemaKeywords runs standalone
    expect(stripUnsupportedSchemaKeywords({
      type: "object",
      $defs: { const: { type: "string", additionalProperties: false }, oneOf: { type: "number" } },
    })).toEqual({
      type: "object",
      $defs: { const: { type: "string" }, oneOf: { type: "number" } },
    })
  })

  it("wires req.signal to abort requests as non-retryable LLMError while keeping timeout retryable", async () => {
    const midFlight = new AbortController()
    const hangingFetch = ((_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })
      })) as typeof fetch
    const p = new GoogleProvider("key-test", hangingFetch, 10_000)
    const pending = p.complete("gemini-2.0-flash", { messages: [{ role: "user", content: "hi" }], signal: midFlight.signal })
    midFlight.abort()
    const err = await pending.catch((e) => e)
    expect(err).toBeInstanceOf(LLMError)
    expect(isRetryable(err)).toBe(false)

    const shortTimeout = new GoogleProvider("key-test", hangingFetch, 10)
    await expect(shortTimeout.complete("gemini-2.0-flash", { messages: [{ role: "user", content: "hi" }] }))
      .rejects.toThrow(LLMTransientError)
  })
})
