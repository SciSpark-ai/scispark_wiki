import { afterEach, describe, expect, it, vi } from "vitest"
import { ACTIVE_POLL_DELAY_MS, IDLE_POLL_DELAY_MS, watchToolRunRemote } from "../client"
import { ToolRunDtoSchema } from "../contracts"
import { workflowFixture } from "./fixtures"

afterEach(() => {
  vi.useRealTimers()
})

describe("run observer transport boundaries", () => {
  it.each([null, {}, { result: null }])("fails malformed snapshot %j instead of retrying forever", async body => {
    const run = workflowFixture().run, fetcher = vi.fn(async (url: string | URL | Request) => String(url).includes("events") ? new Response("") : Response.json(body))
    await expect(watchToolRunRemote(run.id, () => {}, new AbortController().signal, 0, fetcher)).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
  it("ignores duplicate cursors and drains the terminal public text exactly once", async () => {
    const run = ToolRunDtoSchema.strip().parse({ ...workflowFixture().run, status: "completed", eventCursor: 2 })
    const events = [{ runId: run.id, seq: 1, type: "text", text: "Partial" }, { runId: run.id, seq: 1, type: "text", text: "Partial" }, { runId: run.id, seq: 2, type: "text", text: "Final" }]
    const seen: string[] = [], fetcher = vi.fn(async (url: string | URL | Request) => String(url).includes("events") ? new Response(events.map(e => JSON.stringify(e)).join("\n")) : Response.json({ result: run }))
    await watchToolRunRemote(run.id, event => { if (event.type === "text") seen.push(event.text) }, new AbortController().signal, 0, fetcher)
    expect(seen).toEqual(["Partial", "Final"])
  })
  it("backs off polling to 5s when paused or waiting while keeping fast polling when running", async () => {
    vi.useFakeTimers()
    const base = workflowFixture().run
    const paused = ToolRunDtoSchema.strip().parse({ ...base, status: "paused_limit" })
    const running = ToolRunDtoSchema.strip().parse({ ...base, status: "running" })

    const pausedAbort = new AbortController()
    const pausedFetcher = vi.fn(async (url: string | URL | Request) => String(url).includes("events") ? new Response("") : Response.json({ result: paused }))
    const pausedLoop = watchToolRunRemote(paused.id, () => {}, pausedAbort.signal, 0, pausedFetcher)
    await vi.advanceTimersByTimeAsync(ACTIVE_POLL_DELAY_MS)
    // First cycle did 1 events + 1 run snapshot; at 750ms it must still be backed off.
    expect(pausedFetcher).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(IDLE_POLL_DELAY_MS - ACTIVE_POLL_DELAY_MS - 1)
    expect(pausedFetcher).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(pausedFetcher).toHaveBeenCalledTimes(4)
    pausedAbort.abort()
    await pausedLoop

    const runningAbort = new AbortController()
    const runningFetcher = vi.fn(async (url: string | URL | Request) => String(url).includes("events") ? new Response("") : Response.json({ result: running }))
    const runningLoop = watchToolRunRemote(running.id, () => {}, runningAbort.signal, 0, runningFetcher)
    await vi.advanceTimersByTimeAsync(ACTIVE_POLL_DELAY_MS)
    expect(runningFetcher).toHaveBeenCalledTimes(4)
    runningAbort.abort()
    await runningLoop
  })
  it("wakes immediately from idle backoff when a wake event is dispatched", async () => {
    vi.useFakeTimers()
    const paused = ToolRunDtoSchema.strip().parse({ ...workflowFixture().run, status: "waiting_for_choice" })
    const abort = new AbortController()
    const wake = new EventTarget()
    const fetcher = vi.fn(async (url: string | URL | Request) => String(url).includes("events") ? new Response("") : Response.json({ result: paused }))
    const loop = watchToolRunRemote(paused.id, () => {}, abort.signal, 0, fetcher, undefined, wake)
    await vi.advanceTimersByTimeAsync(10)
    expect(fetcher).toHaveBeenCalledTimes(2)
    wake.dispatchEvent(new Event("wake"))
    await vi.advanceTimersByTimeAsync(0)
    expect(fetcher).toHaveBeenCalledTimes(4)
    abort.abort()
    await loop
  })
})
