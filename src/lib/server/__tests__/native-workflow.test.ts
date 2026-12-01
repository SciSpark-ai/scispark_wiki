import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { enableNativeFixture } from "./native-fixture"
import { nativeSkillRoute, observeNativeResult, setNativeWorkflowContextForTests } from "../native-workflow"
import { setServerVaultForTests } from "../vault"
import { setSkillTestOverrides } from "../skill-route"
import { MemoryVaultStorage } from "../../vault/memory-storage"
import { DEFAULT_SETTINGS } from "../../llm/settings"
import type { LLMResult } from "../../llm/types"
import type { WorkflowContext } from "../../workflows/context"
import { observeRun, waitForWorkflowIdle } from "../../workflows/coordinator"
import { writeRun } from "../../workflows/store"
import { claimRunLease, releaseRunLease } from "../../workflows/journal"
import { workflowFixture } from "../../workflows/__tests__/fixtures"

function structured(value: unknown): LLMResult {
  return {
    text: JSON.stringify(value),
    json: value,
    usage: { inputTokens: 20, outputTokens: 10 },
    model: "claude-haiku-4-5-20251001",
    provider: "anthropic",
    stopReason: "end_turn",
  }
}

describe("native workflow observation disconnect & poll backoff", () => {
  let storage: MemoryVaultStorage
  let ctx: WorkflowContext

  beforeEach(async () => {
    storage = new MemoryVaultStorage()
    await storage.write("profile.md", "# Profile\n\nStudies auditory neuroscience.\n")
    await storage.write("interests.md", "# Interests\n\n- attention decoding\n")
    await storage.write(".scispark/settings.json", JSON.stringify({ ...DEFAULT_SETTINGS, keys: { anthropic: "sk-test" } }))
    setServerVaultForTests(storage)
    ctx = await enableNativeFixture(storage)
  })

  afterEach(async () => {
    await waitForWorkflowIdle()
    setServerVaultForTests(null)
    setNativeWorkflowContextForTests()
    setSkillTestOverrides()
    vi.restoreAllMocks()
  })

  it("aborts observeNativeResult immediately on signal abort and stops reading storage", async () => {
    const f = workflowFixture()
    await writeRun(f.ctx, { ...f.run, status: "running" })
    const lease = (await claimRunLease(f.ctx, f.run.id))!
    const readSpy = vi.spyOn(f.ctx.storage, "read")
    const abort = new AbortController()
    let sleepStarted!: () => void
    const sleeping = new Promise<void>((resolve) => { sleepStarted = resolve })
    const sleep = vi.fn((ms: number, signal?: AbortSignal) => {
      sleepStarted()
      return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) { reject(new DOMException("Aborted", "AbortError")); return }
        const onAbort = () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")) }
        const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve() }, ms)
        signal?.addEventListener("abort", onAbort, { once: true })
      })
    })

    const observing = observeNativeResult(f.ctx, f.run.id, () => {}, { signal: abort.signal, sleep })
    await sleeping
    const readsAtAbort = readSpy.mock.calls.length
    abort.abort()
    await expect(observing).rejects.toMatchObject({ name: "AbortError" })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(readSpy.mock.calls.length).toBe(readsAtAbort)
    await releaseRunLease(f.ctx, f.run.id, lease)
  })

  it("rejects immediately without reading storage when signal is already aborted", async () => {
    const f = workflowFixture()
    const readSpy = vi.spyOn(f.ctx.storage, "read")
    const abort = new AbortController()
    abort.abort()
    await expect(observeNativeResult(f.ctx, f.run.id, () => {}, { signal: abort.signal })).rejects.toMatchObject({ name: "AbortError" })
    expect(readSpy).not.toHaveBeenCalled()
  })

  it("backs off idle poll delays (25ms -> 75ms -> 150ms) and resets on new progress", async () => {
    const f = workflowFixture()
    await writeRun(f.ctx, { ...f.run, status: "running" })
    const lease = (await claimRunLease(f.ctx, f.run.id))!
    const delays: number[] = []
    const emitted: object[] = []
    const abort = new AbortController()

    const sleep = vi.fn(async (ms: number) => {
      delays.push(ms)
      if (delays.length === 4) {
        await f.ctx.storage.write(`.scispark/tool-runs/${f.run.id}/native-progress.json`, JSON.stringify([{ type: "progress", stage: "searching" }]))
      } else if (delays.length === 6) {
        abort.abort()
      }
    })

    await expect(observeNativeResult(f.ctx, f.run.id, (e) => emitted.push(e), { signal: abort.signal, sleep })).rejects.toMatchObject({ name: "AbortError" })
    expect(emitted).toEqual([{ type: "progress", stage: "searching" }])
    expect(delays).toEqual([25, 75, 150, 150, 25, 75])
    await releaseRunLease(f.ctx, f.run.id, lease)
  })

  it("stops NDJSON route polling immediately on stream cancel while background workflow completes", async () => {
    let releaseProvider!: () => void
    const blocked = new Promise<void>((resolve) => { releaseProvider = resolve })
    let providerEntered!: () => void
    const entered = new Promise<void>((resolve) => { providerEntered = resolve })
    let calls = 0

    const route = nativeSkillRoute("find-papers", "ndjson", (raw) => ({ ...(raw as Record<string, unknown>), transport: "search" }))
    setSkillTestOverrides({
      providerOverride: {
        fast: {
          id: "anthropic",
          async complete() {
            calls++
            if (calls === 1) {
              providerEntered()
              await blocked
              return structured({
                interpretation: "Auditory decoding",
                sort: "relevance",
                fromDate: null,
                queries: [{ source: "openalex", query: "auditory decoding", rationale: "match" }],
              })
            }
            return structured({
              items: [{ key: "doi:10.1/search", score: 92, whyMatch: "Matches auditory decoding." }],
            })
          },
        },
      },
      searchFn: async () => [{
        ids: { doi: "10.1/search" },
        title: "Auditory decoding fixture",
        abstract: "Fixture abstract about auditory decoding.",
        authors: [{ name: "A. Author" }],
        year: 2026,
        venue: "Test Journal",
        citationCount: 2,
        fields: ["Neuroscience"],
        source: "openalex",
      }],
    })

    const readSpy = vi.spyOn(ctx.storage, "read")
    const response = await route(new Request("http://x/api/skills/research-search", {
      method: "POST",
      body: JSON.stringify({ query: "Find decoding papers", sources: ["openalex"] }),
    }))
    const runId = response.headers.get("x-scispark-workflow-id")!
    expect(runId).toBeTruthy()

    await entered
    await response.body!.cancel()
    // Allow any in-flight storage read from the current tick to settle, then verify polling stopped.
    await new Promise((resolve) => setTimeout(resolve, 40))
    const readsAfterCancel = readSpy.mock.calls.filter(([path]) => path.includes(`native-progress`) || path.includes(`native-result-`)).length
    await new Promise((resolve) => setTimeout(resolve, 250))
    const readsLater = readSpy.mock.calls.filter(([path]) => path.includes(`native-progress`) || path.includes(`native-result-`)).length
    expect(readsLater).toBe(readsAfterCancel)

    // Observer cancellation must NOT cancel the underlying background workflow.
    releaseProvider()
    await waitForWorkflowIdle()
    expect((await observeRun(ctx, runId)).status).toBe("completed")
  })

  it("stops NDJSON and JSON route polling on request.signal abort without cancelling background work", async () => {
    for (const transport of ["ndjson", "json"] as const) {
      let releaseProvider!: () => void
      const blocked = new Promise<void>((resolve) => { releaseProvider = resolve })
      let providerEntered!: () => void
      const entered = new Promise<void>((resolve) => { providerEntered = resolve })
      let calls = 0

      const route = nativeSkillRoute("find-papers", transport, (raw) => ({ ...(raw as Record<string, unknown>), transport: "search" }))
      setSkillTestOverrides({
        providerOverride: {
          fast: {
            id: "anthropic",
            async complete() {
              calls++
              if (calls === 1) {
                providerEntered()
                await blocked
                return structured({
                  interpretation: "Auditory decoding",
                  sort: "relevance",
                  fromDate: null,
                  queries: [{ source: "openalex", query: "auditory decoding", rationale: "match" }],
                })
              }
              return structured({
                items: [{ key: "doi:10.1/search", score: 92, whyMatch: "Matches auditory decoding." }],
              })
            },
          },
        },
        searchFn: async () => [{
          ids: { doi: "10.1/search" },
          title: "Auditory decoding fixture",
          abstract: "Fixture abstract about auditory decoding.",
          authors: [{ name: "A. Author" }],
          year: 2026,
          venue: "Test Journal",
          citationCount: 2,
          fields: ["Neuroscience"],
          source: "openalex",
        }],
      })

      const readSpy = vi.spyOn(ctx.storage, "read")
      const reqAbort = new AbortController()
      const responsePromise = route(new Request("http://x/api/skills/research-search", {
        method: "POST",
        signal: reqAbort.signal,
        body: JSON.stringify({ query: `Find decoding papers ${transport}`, sources: ["openalex"] }),
      }))

      await entered
      reqAbort.abort()
      const response = await responsePromise
      const runId = response.headers.get("x-scispark-workflow-id")
      if (transport === "ndjson") {
        expect(runId).toBeTruthy()
        await response.body?.cancel()
      } else {
        expect(response.status).toBe(409)
      }

      await new Promise((resolve) => setTimeout(resolve, 40))
      const readsAfterAbort = readSpy.mock.calls.filter(([path]) => path.includes(`native-progress`) || path.includes(`native-result-`)).length
      await new Promise((resolve) => setTimeout(resolve, 250))
      const readsLater = readSpy.mock.calls.filter(([path]) => path.includes(`native-progress`) || path.includes(`native-result-`)).length
      expect(readsLater).toBe(readsAfterAbort)

      releaseProvider()
      await waitForWorkflowIdle()
      if (runId) expect((await observeRun(ctx, runId)).status).toBe("completed")
      readSpy.mockRestore()
    }
  })

  it("honors explicit pollMs option in observeNativeResult", async () => {
    const f = workflowFixture()
    await writeRun(f.ctx, { ...f.run, status: "running" })
    const lease = (await claimRunLease(f.ctx, f.run.id))!
    const delays: number[] = []
    const abort = new AbortController()
    const sleep = vi.fn(async (ms: number) => {
      delays.push(ms)
      if (delays.length === 3) abort.abort()
    })

    await expect(observeNativeResult(f.ctx, f.run.id, () => {}, { signal: abort.signal, pollMs: 120, sleep })).rejects.toMatchObject({ name: "AbortError" })
    expect(delays).toEqual([120, 120, 120])
    await releaseRunLease(f.ctx, f.run.id, lease)
  })
})
