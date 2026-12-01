import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { MemoryVaultStorage } from "@/lib/vault/memory-storage"
import { setServerVaultForTests } from "@/lib/server/vault"
import { saveSession, type ChatSession } from "@/lib/chat/session"
import { GET } from "../route"

function makeSession(id: string, updatedAt: string, firstUserContent: string): ChatSession {
  return {
    id,
    title: `Title ${id}`,
    createdAt: updatedAt,
    updatedAt,
    messages: [
      { role: "user", content: firstUserContent },
      {
        role: "assistant",
        content: "A very long assistant response that should never be transferred to the sidebar.",
        blocks: [{ type: "paper-citations", papers: [] }],
      },
    ],
  }
}

describe("GET /api/sidebar/summary", () => {
  let storage: MemoryVaultStorage

  beforeEach(() => {
    storage = new MemoryVaultStorage()
    setServerVaultForTests(storage)
  })

  afterEach(() => {
    setServerVaultForTests(null)
  })

  it("returns active review inbox count and lightweight top-5 sessions without transcripts", async () => {
    await storage.write(".scispark/review/r1.json", JSON.stringify({ id: "r1", createdAt: "2026-09-01T00:00:00Z", kind: "suggestion", title: "A", description: "a", pages: [] }))
    await storage.write(".scispark/review/r2.json", JSON.stringify({ id: "r2", createdAt: "2026-09-02T00:00:00Z", kind: "suggestion", title: "B", description: "b", pages: [] }))
    await storage.write(".scispark/review/archived/r3.json", JSON.stringify({ id: "r3", createdAt: "2026-09-03T00:00:00Z", kind: "suggestion", title: "C", description: "c", pages: [] }))

    for (let i = 1; i <= 7; i++) {
      await saveSession(
        storage,
        makeSession(`chat_${i}`, `2026-09-0${i}T12:00:00Z`, `Question number ${i}`),
      )
    }

    const res = await GET(new Request("http://local/api/sidebar/summary"))
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toBe("no-store")
    const body = await res.json()

    expect(body.inboxCount).toBe(2)
    expect(body.recentSessions).toHaveLength(5)
    expect(body.recentSessions.map((s: { id: string }) => s.id)).toEqual([
      "chat_7",
      "chat_6",
      "chat_5",
      "chat_4",
      "chat_3",
    ])
    expect(body.recentSessions[0]).toEqual({
      id: "chat_7",
      title: "Title chat_7",
      createdAt: "2026-09-07T12:00:00Z",
      updatedAt: "2026-09-07T12:00:00Z",
      preview: "Question number 7",
    })
    // Full transcript and blocks must not be serialized in the sidebar payload.
    expect("messages" in body.recentSessions[0]).toBe(false)
  })

  it("truncates oversized user prompts in preview", async () => {
    const hugePrompt = "A".repeat(500)
    await saveSession(storage, makeSession("chat_huge", "2026-09-10T00:00:00Z", hugePrompt))

    const res = await GET(new Request("http://local/api/sidebar/summary"))
    const body = await res.json()
    expect(body.recentSessions[0].preview.length).toBe(241)
    expect(body.recentSessions[0].preview.endsWith("…")).toBe(true)
  })
})
