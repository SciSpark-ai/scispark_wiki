import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createSourceFetch, MAX_COOLDOWN_MS, resetSourceFetchForTests, withSourceDeadline } from "../source-requests"
import { searchPubmed } from "../pubmed"
import { searchS2 } from "../s2"
import { fetchReferences } from "../citations-core"
import { MemoryVaultStorage } from "../../vault/memory-storage"
import { setServerVaultForTests } from "../../server/vault"
import { saveS2Key, testS2Connection } from "../../server/paper-source-settings"

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); resetSourceFetchForTests() })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); setServerVaultForTests(null); resetSourceFetchForTests() })

describe("source HTTP pacing", () => {
  it("uses the shared production transport and partitions keyed S2 from anonymous S2", async () => {
    const requests: { source: string; keyed: boolean; at: number }[] = []
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input, init) => {
      const source = new URL(String(input)).hostname.includes("semanticscholar") ? "s2" : "pubmed"
      const headers = init?.headers as Record<string, string> | undefined
      const keyed = Boolean(headers?.["x-api-key"])
      requests.push({ source, keyed, at: Date.now() })
      return Response.json(source === "s2" ? { data: [] } : { esearchresult: { idlist: [] } })
    }))
    const work = Promise.all([
      searchS2({ query: "a" }), searchS2({ query: "b" }), fetchReferences("DOI:10.1/example"),
      searchPubmed({ query: "a" }), searchPubmed({ query: "b" }),
      (async () => {
        const storage = new MemoryVaultStorage()
        setServerVaultForTests(storage)
        await saveS2Key(storage, "test-key")
        expect((await testS2Connection()).outcome).toBe("ok")
      })(),
    ])
    await vi.runAllTimersAsync()
    await work
    expect(requests.filter((r) => r.source === "s2" && !r.keyed).map((r) => r.at)).toEqual([0, 1000, 2000])
    expect(requests.filter((r) => r.source === "s2" && r.keyed).map((r) => r.at)).toEqual([0])
    expect(requests.filter((r) => r.source === "pubmed").map((r) => r.at)).toEqual([0, 350])
  })

  it("isolates anonymous S2 429 cooldowns from keyed S2 requests and Test Connection", async () => {
    const starts: { keyed: boolean; at: number }[] = []
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (_input, init) => {
      const headers = init?.headers as Record<string, string> | undefined
      const keyed = Boolean(headers?.["x-api-key"])
      starts.push({ keyed, at: Date.now() })
      if (!keyed) return new Response(null, { status: 429, headers: { "Retry-After": "120" } })
      return Response.json({ data: [] })
    }))

    const anonReq = searchS2({ query: "anon" }).catch(() => "rate-limited")
    // Allow anonymous request to issue and trigger 429 cooldown.
    await Promise.resolve()
    const storage = new MemoryVaultStorage()
    setServerVaultForTests(storage)
    await saveS2Key(storage, "live-s2-key")
    const testOutcome = await testS2Connection()
    expect(testOutcome.outcome).toBe("ok")
    expect(starts.filter((s) => s.keyed).map((s) => s.at)).toEqual([0])

    await vi.runAllTimersAsync()
    expect(await anonReq).toBe("rate-limited")
  })

  it("caps Retry-After cooldown at MAX_COOLDOWN_MS for both numeric and HTTP-date headers", async () => {
    const numericStarts: number[] = []
    const numericRaw = vi.fn<typeof fetch>(async () => {
      numericStarts.push(Date.now())
      if (numericStarts.length === 1) return new Response(null, { status: 429, headers: { "Retry-After": "300" } })
      return Response.json({ data: [] })
    })
    const t1 = createSourceFetch("s2", numericRaw)
    const r1 = t1("https://example.test/a")
    await vi.advanceTimersByTimeAsync(MAX_COOLDOWN_MS - 1)
    expect(numericStarts).toEqual([0])
    await vi.advanceTimersByTimeAsync(1)
    expect((await r1).ok).toBe(true)
    expect(numericStarts).toEqual([0, MAX_COOLDOWN_MS])

    const dateStarts: number[] = []
    const dateRaw = vi.fn<typeof fetch>(async () => {
      dateStarts.push(Date.now())
      if (dateStarts.length === 1) {
        return new Response(null, {
          status: 429,
          headers: { "Retry-After": new Date(Date.now() + 120_000).toUTCString() },
        })
      }
      return Response.json({ data: [] })
    })
    const t2 = createSourceFetch("s2", dateRaw)
    const startAt = Date.now()
    const r2 = t2("https://example.test/b")
    await vi.advanceTimersByTimeAsync(MAX_COOLDOWN_MS)
    expect((await r2).ok).toBe(true)
    expect(dateStarts).toEqual([startAt, startAt + MAX_COOLDOWN_MS])
  })
  it("spaces Semantic Scholar starts and shares one transport across searches", async () => {
    const times: number[] = []
    const transport = createSourceFetch("s2", async () => {
      times.push(Date.now())
      return Response.json({ data: [] })
    })
    const searches = Promise.all(["a", "b", "c"].map((query) => searchS2({ query }, { fetchFn: transport })))
    await vi.runAllTimersAsync()
    await searches
    expect(times).toEqual([0, 1000, 2000])
  })

  it("paces both PubMed endpoints across concurrent searches, not just each query", async () => {
    const requests: { at: number; endpoint: string }[] = []
    const transport = createSourceFetch("pubmed", async (input) => {
      const endpoint = new URL(String(input)).pathname.split("/").pop()!
      requests.push({ at: Date.now(), endpoint })
      return endpoint === "esearch.fcgi" ? Response.json({ esearchresult: { idlist: ["123"] } })
        : new Response("<PubmedArticleSet></PubmedArticleSet>")
    })
    const searches = Promise.all(["a", "b"].map((query) => searchPubmed({ query }, { fetchFn: transport })))
    await vi.runAllTimersAsync()
    await searches
    expect(requests.map(({ at }) => at)).toEqual([0, 350, 700, 1050])
    expect(requests.filter(({ endpoint }) => endpoint === "efetch.fcgi")).toHaveLength(2)
  })

  it("shares cooldown with queued work and retries a rate limit only once", async () => {
    const starts: number[] = []
    const raw = vi.fn<typeof fetch>(async () => {
      starts.push(Date.now())
      return new Response(null, { status: 429, headers: { "Retry-After": "2" } })
    })
    const transport = createSourceFetch("s2", raw)
    const results = Promise.all([transport("https://example.test/a"), transport("https://example.test/b")])
    await vi.runAllTimersAsync()
    expect((await results).map((r) => r.status)).toEqual([429, 429])
    expect(starts).toEqual([0, 2000, 4000, 6000])
  })

  it.each(["bad", "-1", ""])("uses a conservative cooldown for invalid Retry-After %s", async (value) => {
    const raw = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": value } }))
      .mockResolvedValueOnce(Response.json({ data: [] }))
    const transport = createSourceFetch("s2", raw)
    const result = transport("https://example.test")
    await vi.advanceTimersByTimeAsync(4999)
    expect(raw).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect((await result).ok).toBe(true)
  })

  it("honors HTTP-date Retry-After, including a cooldown beyond the query deadline", async () => {
    const raw = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 429, headers: { "Retry-After": new Date(60_000).toUTCString() } }))
    const transport = createSourceFetch("s2", raw)
    const result = withSourceDeadline(undefined, (signal) => transport("https://example.test", { signal }), 1000)
    const failed = expect(result).rejects.toMatchObject({ name: "TimeoutError" })
    await vi.advanceTimersByTimeAsync(1000)
    await failed
    await vi.advanceTimersByTimeAsync(60_000)
    expect(raw).toHaveBeenCalledTimes(1) // no ghost retry after timeout
  })

  it("does not retry auth errors, and one source cannot block the other", async () => {
    const s2 = createSourceFetch("s2", async () => new Response(null, { status: 401 }))
    const pubmed = createSourceFetch("pubmed", async () => Response.json({}))
    const first = await s2("https://example.test")
    expect(first.status).toBe(401)
    const waiting = s2("https://example.test/second")
    expect((await pubmed("https://example.test")).ok).toBe(true)
    expect(Date.now()).toBe(0)
    await vi.runAllTimersAsync()
    await waiting
  })

  it("cancels a queued request without issuing it or poisoning later work", async () => {
    const raw = vi.fn<typeof fetch>(async () => Response.json({}))
    const transport = createSourceFetch("s2", raw)
    await transport("https://example.test/first")
    const controller = new AbortController()
    const queued = transport("https://example.test/aborted", { signal: controller.signal })
    const failed = expect(queued).rejects.toMatchObject({ name: "AbortError" })
    controller.abort()
    await failed
    const next = transport("https://example.test/next")
    await vi.runAllTimersAsync()
    await next
    expect(raw).toHaveBeenCalledTimes(2)
  })

  it("aborts active fetches and stalled bodies when the adapter deadline expires", async () => {
    // Native AbortSignal.timeout uses a real clock, independent of Vitest's
    // fake timers. Exercise that native signal with a short real deadline.
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal)
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => nativeTimeout(10))
    try {
      let activeSignal: AbortSignal | undefined
      const pending = searchS2({ query: "x" }, { fetchFn: async (_url, init) => {
        activeSignal = init!.signal!
        return { ok: true, json: () => new Promise(() => {}) } as Response
      } })
      const failed = expect(pending).rejects.toMatchObject({ name: "TimeoutError" })
      await failed
      expect(timeout).toHaveBeenCalledWith(20_000)
      expect(activeSignal!.aborted).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      timeout.mockRestore()
    }
  })
})
