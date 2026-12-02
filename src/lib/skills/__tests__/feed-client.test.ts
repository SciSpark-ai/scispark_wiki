import { describe, expect, it, vi } from "vitest"
import { refreshFeed, resumeFeedRefresh } from "../feed-client"

function ndjsonResponse(lines: unknown[]): Response {
  const payload = lines.map((line) => `${JSON.stringify(line)}\n`).join("")
  return new Response(payload, {
    status: 200,
    headers: { "content-type": "application/x-ndjson" },
  })
}

describe("feed-client projectId forwarding", () => {
  it("forwards projectId in POST body for refreshFeed and omits it for global feed", async () => {
    const calls: Array<{ url: string; body: string }> = []
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      calls.push({ url: String(input), body: String(init?.body ?? "") })
      return ndjsonResponse([{ type: "result", payload: { generatedAt: "2026-07-12T00:00:00.000Z", items: [] } }])
    })

    await refreshFeed(undefined, fetchFn, undefined)
    await refreshFeed(undefined, fetchFn, undefined, "auditory-eeg")

    expect(calls).toEqual([
      { url: "/api/skills/feed/refresh", body: "{}" },
      { url: "/api/skills/feed/refresh", body: JSON.stringify({ projectId: "auditory-eeg" }) },
    ])
  })

  it("forwards projectId as query parameter for resumeFeedRefresh and omits it for global feed", async () => {
    const urls: string[] = []
    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      urls.push(String(input))
      return ndjsonResponse([{ type: "result", payload: null }])
    })

    await resumeFeedRefresh(undefined, fetchFn, undefined, "2026-07-12T00:00:00.000Z")
    await resumeFeedRefresh(undefined, fetchFn, undefined, "2026-07-12T00:00:00.000Z", "auditory-eeg")

    expect(urls).toEqual([
      "/api/skills/feed/refresh",
      "/api/skills/feed/refresh?projectId=auditory-eeg",
    ])
  })
})
