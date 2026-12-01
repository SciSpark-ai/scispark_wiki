import { describe, it, expect, vi } from "vitest"
import { askChat, MAX_CONTEXT_CHARS_TOTAL } from "../orchestrator"
import { listSessions, loadSession, saveSession } from "../session"
import { MemoryVaultStorage } from "../../vault/memory-storage"
import { serializeDocument } from "../../vault/frontmatter"
import { MockProvider } from "../../llm/mock-provider"
import { DEFAULT_SETTINGS } from "../../llm/settings"
import type { LLMResult } from "../../llm/types"
import type { PaperRecord } from "../../papers/types"

const paper: PaperRecord = { ids: { doi: "10.1/saved" }, title: "Saved auditory study", abstract: "Adult listeners performed better in quiet.", authors: [{ name: "Author" }], fields: ["Hearing"], source: "openalex" }
const structured = (value: unknown): LLMResult => ({ text: JSON.stringify(value), json: value, usage: { inputTokens: 10, outputTokens: 10 }, model: "fixture", provider: "openai", stopReason: "stop" })
const plan = { interpretation: "Auditory studies", sort: "relevance", fromDate: null, queries: [{ source: "openalex", query: "auditory studies", rationale: "Find auditory studies" }] }
function deps() {
  const provider = new MockProvider([structured(plan), structured({ items: [{ key: "doi:10.1/saved", score: 90, whyMatch: "Examines listening conditions." }] })])
  return { settings: { ...DEFAULT_SETTINGS, keys: { openai: "fixture" } }, providerOverride: { fast: provider }, searchFn: vi.fn(async () => [paper]) }
}
const input = { sessionId: "chat_saved", question: "Find auditory studies", readSourcesOnly: false, mode: "search", operationId: "first", sources: ["openalex"] } as const

describe("automatic search conversation History", () => {
  it("persists the question before retrieval and restores paper snapshots without new calls", async () => {
    const vault = new MemoryVaultStorage()
    const d = deps()
    d.searchFn.mockImplementation(async () => {
      expect((await loadSession(vault, input.sessionId))?.messages[0].content).toBe(input.question)
      return [paper]
    })
    const result = await askChat(vault, { ...d, input: { ...input, sources: [...input.sources] } })
    expect(result.message.error).toBeUndefined()
    expect((await listSessions(vault))[0].messages[1].blocks?.[0]).toMatchObject({ type: "paper-results", result: { items: [{ paper }] } })
    await vault.delete(".scispark/feed.json")
    expect((await loadSession(vault, input.sessionId))?.messages[1].blocks).toEqual(result.message.blocks)
    expect(d.searchFn).toHaveBeenCalledTimes(1)
  })
  it("deduplicates repeated concurrent operation IDs without new searches or lost turns", async () => {
    const vault = new MemoryVaultStorage()
    const d = deps()
    const opts = { ...d, input: { ...input, sources: [...input.sources] } }
    const [a, b] = await Promise.all([askChat(vault, opts), askChat(vault, opts)])
    expect(a).toEqual(b)
    expect(d.searchFn).toHaveBeenCalledTimes(1)
    expect((await loadSession(vault, input.sessionId))?.messages).toHaveLength(2)
    await expect(askChat(vault, { ...opts, input: { ...opts.input, mode: "chat" } })).rejects.toThrow("different search options")
  })
  it("keeps a failed search in History, rather than leaving an empty page", async () => {
    const vault = new MemoryVaultStorage()
    const d = deps()
    d.searchFn.mockRejectedValue(new Error("source unavailable"))
    const result = await askChat(vault, { ...d, input: { ...input, sources: [...input.sources] } })
    expect(result.message.error).toContain("does not mean no literature exists")
    expect((await listSessions(vault))[0].messages).toHaveLength(2)
  })
  it("answers a follow-up from persisted abstracts, not a new search or invented citation", async () => {
    const vault = new MemoryVaultStorage()
    const d = deps()
    await askChat(vault, { ...d, input: { ...input, sources: [...input.sources] } })
    const strong = new MockProvider([structured({ answer: "Listeners performed better in quiet (search-paper-1).", citedPageIds: ["search-paper-1", "invented"] })])
    const answer = await askChat(vault, { ...d, providerOverride: { strong }, input: { sessionId: input.sessionId, question: "What did the paper find?", readSourcesOnly: false } })
    expect(answer.message.blocks).toEqual([{ type: "paper-citations", papers: [paper] }])
    expect(strong.calls[0].req.messages.some((m) => m.content.includes(paper.abstract!))).toBe(true)
    expect(d.searchFn).toHaveBeenCalledTimes(1)
  })
  it("fails closed on malformed rich history and preserves legacy text sessions", async () => {
    const vault = new MemoryVaultStorage()
    const session = { id: "legacy", title: "Legacy", createdAt: "2026-09-07T00:00:00Z", updatedAt: "2026-09-07T00:00:00Z", messages: [{ role: "user" as const, content: "Question" }] }
    await saveSession(vault, session)
    expect(await loadSession(vault, "legacy")).toEqual(session)
    await vault.write(".scispark/chats/broken.json", JSON.stringify({ ...session, id: "broken", messages: [{ role: "assistant", content: "Papers", blocks: [{ type: "paper-results", result: { items: "wrong shape" } }] }] }))
    expect(await loadSession(vault, "broken")).toBeNull()
  })
  it("will not silently rerun an interrupted operation or widen a deleted project's scope", async () => {
    const vault = new MemoryVaultStorage()
    const stamp = "2026-09-07T00:00:00Z"
    await saveSession(vault, { id: input.sessionId, title: "Pending", createdAt: stamp, updatedAt: stamp, messages: [{ role: "user", content: input.question, operationId: "first" }] })
    const d = deps()
    await expect(askChat(vault, { ...d, input: { ...input, sources: [...input.sources] } })).rejects.toThrow("interrupted")
    await saveSession(vault, { id: "scoped", title: "Scoped", createdAt: stamp, updatedAt: stamp, messages: [], projectId: "deleted", projectTitle: "Deleted" })
    await expect(askChat(vault, { ...d, input: { ...input, sessionId: "scoped", sources: [...input.sources] } })).rejects.toThrow("unavailable")
    expect(d.searchFn).not.toHaveBeenCalled()
  })

  it("fuses Find papers search results WITH the Knowledge Base on follow-up and cites both sets cleanly", async () => {
    const vault = new MemoryVaultStorage()
    await vault.write(
      "wiki/concepts/listening-effort.md",
      serializeDocument(
        { type: "concept", title: "Listening Effort", created: "2026-09-01", updated: "2026-09-01", tags: ["auditory"], related: [], sources: [] },
        "KB-CONCLUSION-MARKER: Quiet conditions consistently reduce listening effort compared to babble noise.",
      ),
    )
    const d = deps()
    await askChat(vault, { ...d, input: { ...input, sources: [...input.sources] } })

    const fast = new MockProvider([structured({ pageIds: ["listening-effort"] })])
    const strong = new MockProvider([
      structured({
        answer: "Both sources agree: the newly found study shows better quiet performance (search-paper-1), consistent with your saved note on listening effort (wiki/concepts/listening-effort).",
        citedPageIds: ["search-paper-1", "wiki/concepts/listening-effort", "invented-id"],
      }),
    ])
    const stages: string[] = []
    const answer = await askChat(vault, {
      ...d,
      providerOverride: { fast, strong },
      onProgress: (stage) => stages.push(stage),
      input: { sessionId: input.sessionId, question: "Do these newly found papers agree with my saved knowledge base conclusions?", readSourcesOnly: false },
    })

    expect(stages).toEqual(["selecting", "answering"])
    expect(answer.message.blocks).toEqual([{ type: "paper-citations", papers: [paper] }])
    expect(answer.message.citedPageIds).toEqual(["wiki/concepts/listening-effort"])
    expect(answer.message.error).toBeUndefined()
    const userPrompt = strong.calls[0].req.messages.find((m) => m.role === "user")?.content ?? ""
    expect(userPrompt).toContain("<<<SEARCH-RESULTS>>>")
    expect(userPrompt).toContain(paper.abstract!)
    expect(userPrompt).toContain("<<<KNOWLEDGE-BASE>>>")
    expect(userPrompt).toContain("KB-CONCLUSION-MARKER")
    expect(d.searchFn).toHaveBeenCalledTimes(1)
  })

  it("scopes KB fusion to the session project and keeps readSourcesOnly strictly on saved papers", async () => {
    const vault = new MemoryVaultStorage()
    await vault.write(
      "wiki/projects/hearing-proj.md",
      serializeDocument(
        { type: "project", title: "Hearing Project", description: "Scoped", instructions: "Be precise.", created: "2026-09-01", updated: "2026-09-01", tags: [], related: [], sources: [] },
        "Overview.",
      ),
    )
    await vault.write(
      "wiki/notes/in-project.md",
      serializeDocument(
        { type: "note", title: "Project Note", projects: ["hearing-proj"], created: "2026-09-01", updated: "2026-09-01", tags: [], related: [], sources: [] },
        "PROJECT-KB-MARKER",
      ),
    )
    await vault.write(
      "wiki/notes/outside-project.md",
      serializeDocument(
        { type: "note", title: "Outside Note", projects: [], created: "2026-09-01", updated: "2026-09-01", tags: [], related: [], sources: [] },
        "OUTSIDE-KB-MARKER",
      ),
    )
    await vault.write(
      "wiki/papers/saved-project-paper.md",
      serializeDocument(
        { type: "paper", title: "Saved Project Paper", projects: ["hearing-proj"], tldr: "SAVED-PAPER-TLDR", created: "2026-09-01", updated: "2026-09-01", tags: [], related: [], sources: [] },
        "## Abstract\n\nSAVED-PAPER-ABSTRACT",
      ),
    )
    const d = deps()
    await askChat(vault, { ...d, input: { ...input, sessionId: "chat_proj", projectId: "hearing-proj", sources: [...input.sources] } })

    const fast = new MockProvider([structured({ pageIds: ["in-project", "outside-project"] })])
    const strong = new MockProvider([structured({ answer: "Scoped fusion.", citedPageIds: ["search-paper-1", "wiki/notes/in-project", "wiki/notes/outside-project"] })])
    const fused = await askChat(vault, {
      ...d,
      providerOverride: { fast, strong },
      input: { sessionId: "chat_proj", question: "Compare with project notes", readSourcesOnly: false },
    })
    const fusedPrompt = strong.calls[0].req.messages.map((m) => m.content).join("\n")
    expect(fusedPrompt).toContain("PROJECT-KB-MARKER")
    expect(fusedPrompt).not.toContain("OUTSIDE-KB-MARKER")
    expect(fused.message.citedPageIds).toEqual(["wiki/notes/in-project"])

    // readSourcesOnly: true must ignore search results and read only saved project papers.
    const fastStrict = new MockProvider([structured({ pageIds: ["saved-project-paper"] })])
    const strongStrict = new MockProvider([structured({ answer: "Only saved paper.", citedPageIds: ["wiki/papers/saved-project-paper", "search-paper-1"] })])
    const strict = await askChat(vault, {
      ...d,
      providerOverride: { fast: fastStrict, strong: strongStrict },
      input: { sessionId: "chat_proj", question: "Only saved papers", readSourcesOnly: true },
    })
    const strictPrompt = strongStrict.calls[0].req.messages.map((m) => m.content).join("\n")
    expect(strictPrompt).toContain("SAVED-PAPER-ABSTRACT")
    expect(strictPrompt).not.toContain(paper.abstract!)
    expect(strict.message.blocks).toBeUndefined()
    expect(strict.message.citedPageIds).toEqual(["wiki/papers/saved-project-paper"])
  })

  it("degrades gracefully when KB reading or selection fails during dual-source follow-up", async () => {
    class FailingKbStorage extends MemoryVaultStorage {
      failWiki = false
      async list(prefix = ""): Promise<string[]> {
        if (this.failWiki && prefix === "wiki/") throw new Error("kb disk unreadable")
        return super.list(prefix)
      }
    }
    const vault = new FailingKbStorage()
    await vault.write(
      "wiki/concepts/listening.md",
      serializeDocument(
        { type: "concept", title: "Listening", created: "2026-09-01", updated: "2026-09-01", tags: ["auditory"], related: [], sources: [] },
        "FALLBACK-KB-MARKER: auditory quiet advantage.",
      ),
    )
    const d = deps()
    await askChat(vault, { ...d, input: { ...input, sources: [...input.sources] } })

    // 1) Selection fails -> falls back to term overlap and still fuses KB + search results.
    const strongFallback = new MockProvider([
      structured({ answer: "Used fallback KB + search.", citedPageIds: ["search-paper-1", "wiki/concepts/listening"] }),
    ])
    const fallbackResult = await askChat(vault, {
      ...d,
      providerOverride: { fast: new MockProvider([new Error("selector down")]), strong: strongFallback },
      input: { sessionId: input.sessionId, question: "Compare auditory quiet listening", readSourcesOnly: false },
    })
    expect(fallbackResult.message.selectionFallback).toBe(true)
    expect(fallbackResult.message.error).toBeUndefined()
    expect(fallbackResult.message.blocks).toEqual([{ type: "paper-citations", papers: [paper] }])
    expect(fallbackResult.message.citedPageIds).toEqual(["wiki/concepts/listening"])

    // 2) Entire KB load fails -> still answers from search results and notes the KB degradation.
    vault.failWiki = true
    const strongDegraded = new MockProvider([
      structured({ answer: "Search abstract only answer.", citedPageIds: ["search-paper-1"] }),
    ])
    const degradedResult = await askChat(vault, {
      ...d,
      providerOverride: { strong: strongDegraded },
      input: { sessionId: input.sessionId, question: "What did the search paper say?", readSourcesOnly: false },
    })
    expect(degradedResult.message.content).toBe("Search abstract only answer.")
    expect(degradedResult.message.blocks).toEqual([{ type: "paper-citations", papers: [paper] }])
    expect(degradedResult.message.error).toContain("kb disk unreadable")
  })

  it("shares MAX_CONTEXT_CHARS_TOTAL across search results and large KB pages", async () => {
    const vault = new MemoryVaultStorage()
    for (let i = 0; i < 5; i += 1) {
      await vault.write(
        `wiki/notes/huge-${i}.md`,
        serializeDocument(
          { type: "note", title: `Huge ${i}`, created: "2026-09-01", updated: "2026-09-01", tags: [], related: [], sources: [] },
          `${i}`.repeat(20_000),
        ),
      )
    }
    const d = deps()
    await askChat(vault, { ...d, input: { ...input, sources: [...input.sources] } })
    const fast = new MockProvider([structured({ pageIds: ["huge-0", "huge-1", "huge-2", "huge-3", "huge-4"] })])
    const strong = new MockProvider([structured({ answer: "Budgeted fusion.", citedPageIds: ["search-paper-1", "wiki/notes/huge-0"] })])
    const res = await askChat(vault, {
      ...d,
      providerOverride: { fast, strong },
      input: { sessionId: input.sessionId, question: "Compare huge notes with search paper", readSourcesOnly: false },
    })
    const userPrompt = strong.calls[0].req.messages.find((m) => m.role === "user")?.content ?? ""
    const searchBody = userPrompt.match(/<<<SEARCH-RESULTS>>>\n([\s\S]*?)\n<<<END-SEARCH-RESULTS>>>/)?.[1] ?? ""
    const kbBody = userPrompt.match(/<<<KNOWLEDGE-BASE>>>\n([\s\S]*?)\n<<<END-KNOWLEDGE-BASE>>>/)?.[1] ?? ""
    expect(searchBody.length + kbBody.length).toBeLessThanOrEqual(MAX_CONTEXT_CHARS_TOTAL)
    expect(res.message.truncatedPageIds?.length).toBeGreaterThan(0)
  })
})
