import { describe, it, expect, vi } from "vitest"
import { MemoryVaultStorage } from "../../vault/memory-storage"
import { MockProvider } from "../../llm/mock-provider"
import type { LLMProvider, LLMResult } from "../../llm/types"
import type { Frontmatter } from "../../vault/types"
import { serializeDocument } from "../../vault/frontmatter"
import { loadSession, saveSession, type ChatSession } from "../session"
import {
  askChat,
  ChatScopeError,
  MAX_CONTEXT_CHARS_PER_PAGE,
  MAX_CONTEXT_CHARS_TOTAL,
  MAX_HISTORY_TURNS,
} from "../orchestrator"

const NOW = () => new Date("2026-07-26T10:00:00.000Z")

const SETTINGS = {
  keys: { openai: "sk" },
  tierModels: { fast: { provider: "openai", model: "m" }, strong: { provider: "openai", model: "m" } },
  dailyBudgetUsd: 100,
  baseUrls: { openai: "https://x/v1" },
} as const

function structured(output: unknown): LLMResult {
  return {
    text: JSON.stringify(output),
    json: output,
    usage: { inputTokens: 10, outputTokens: 5 },
    model: "m",
    provider: "anthropic",
    stopReason: "end_turn",
  }
}

async function writePage(
  storage: MemoryVaultStorage,
  path: string,
  frontmatter: Partial<Frontmatter> & { type: string; title: string },
  body: string,
): Promise<void> {
  const full: Frontmatter = {
    created: "2026-07-01",
    updated: "2026-07-01",
    tags: [],
    related: [],
    sources: [],
    ...frontmatter,
  }
  await storage.write(path, serializeDocument(full, body))
}

/** A vault with one concept page and one saved paper page. */
async function seedVault(storage: MemoryVaultStorage): Promise<void> {
  await writePage(
    storage,
    "wiki/concepts/temporal-response-function.md",
    { type: "concept", title: "Temporal Response Function (TRF) Estimation", tags: ["trf", "eeg"] },
    "# Temporal Response Function (TRF) Estimation\n\nA TRF is a linear filter mapping a stimulus envelope onto neural response.",
  )
  await writePage(
    storage,
    "wiki/papers/ohara2024-decoding.md",
    {
      type: "paper",
      title: "Decoding attention from ear-EEG",
      tags: ["ear-eeg"],
      tldr: "Shows ear-EEG can decode auditory attention above chance.",
    },
    [
      "# Decoding attention from ear-EEG",
      "",
      "## Digest",
      "",
      "SYNTHESIS-ONLY-MARKER: the agent's own written digest of this paper.",
      "",
      "## Abstract",
      "",
      "ABSTRACT-MARKER: we recorded ear-EEG from 20 listeners during a competing-talkers task.",
      "",
      "## Links",
      "",
      "- DOI: [10.1/x](https://doi.org/10.1/x)",
    ].join("\n"),
  )
}

const CONCEPT_ID = "wiki/concepts/temporal-response-function"
const PAPER_ID = "wiki/papers/ohara2024-decoding"

async function writeProject(storage: MemoryVaultStorage, id = "auditory-biomarkers"): Promise<void> {
  await writePage(
    storage,
    `wiki/projects/${id}.md`,
    {
      type: "project",
      title: "Auditory Biomarkers",
      description: "Auditory project",
      instructions: "Prefer reliability evidence and call out uncertainty.",
    },
    "Project overview.",
  )
}

/** Storage whose reads of one path throw from the second read onwards. */
class FlakyReadStorage extends MemoryVaultStorage {
  private reads = new Map<string, number>()
  constructor(private failPath: string) {
    super()
  }
  async read(path: string): Promise<string | null> {
    const count = (this.reads.get(path) ?? 0) + 1
    this.reads.set(path, count)
    if (path === this.failPath && count > 1) throw new Error("disk on fire")
    return super.read(path)
  }
}

function providers(fast: Array<LLMResult | Error>, strong: Array<LLMResult | Error>) {
  const fastProvider = new MockProvider(fast)
  const strongProvider = new MockProvider(strong)
  return { fastProvider, strongProvider, override: { fast: fastProvider, strong: strongProvider } }
}

function promptOf(provider: MockProvider, call = 0): string {
  return provider.calls[call].req.messages.map((m) => m.content).join("\n")
}

describe("askChat — happy path", () => {
  it("persists the user turn and the assistant answer with validated citations", async () => {
    const storage = new MemoryVaultStorage()
    await seedVault(storage)
    const { fastProvider, strongProvider, override } = providers(
      [structured({ pageIds: ["temporal-response-function"] })],
      [structured({ answer: "A TRF is a linear filter.", citedPageIds: [CONCEPT_ID] })],
    )

    const stages: string[] = []
    const result = await askChat(storage, {
      input: { sessionId: null, question: "What is a TRF?", readSourcesOnly: false },
      settings: SETTINGS,
      providerOverride: override,
      now: NOW,
      onProgress: (stage) => stages.push(stage),
    })

    expect(stages).toEqual(["selecting", "answering"])
    expect(result.message.content).toBe("A TRF is a linear filter.")
    expect(result.message.citedPageIds).toEqual([CONCEPT_ID])
    expect(result.message.readSourcesOnly).toBe(false)
    expect(result.message.error).toBeUndefined()
    expect(result.message.selectionFallback).toBeUndefined()

    const session = await loadSession(storage, result.sessionId)
    expect(session?.title).toBe("What is a TRF?")
    expect(session?.messages).toHaveLength(2)
    expect(session?.messages[0]).toEqual({ role: "user", content: "What is a TRF?" })
    expect(session?.messages[1]).toEqual(result.message)

    // The selected page's body reached the answering call.
    expect(promptOf(strongProvider, 0)).toContain("linear filter mapping a stimulus envelope")
    expect(fastProvider.calls).toHaveLength(1)
    expect(strongProvider.calls).toHaveLength(1)
  })

  /**
   * The brief's headline invariant, pinned where it can actually fail: asserting
   * the transcript AFTER the turn passes even without the pre-LLM save, because
   * the final save writes both turns anyway. So this asserts the ON-DISK state
   * from INSIDE the answering call. Mutation-checked: deleting the `saveSession`
   * before the pipeline turns this red (the file does not exist yet).
   */
  it("has already persisted the user turn by the time the LLM is called", async () => {
    const storage = new MemoryVaultStorage()
    await seedVault(storage)
    const seenMidCall: Array<ChatSession | null> = []
    const strongProvider: LLMProvider = {
      id: "anthropic",
      async complete() {
        seenMidCall.push(await loadSession(storage, "chat_mid_call"))
        return structured({ answer: "A TRF is a linear filter.", citedPageIds: [] })
      },
    }

    await askChat(storage, {
      input: { sessionId: "chat_mid_call", question: "What is a TRF?", readSourcesOnly: false },
      settings: SETTINGS,
      providerOverride: { fast: new MockProvider([structured({ pageIds: [] })]), strong: strongProvider },
      now: NOW,
    })

    expect(seenMidCall).toHaveLength(1)
    expect(seenMidCall[0]?.messages).toEqual([{ role: "user", content: "What is a TRF?" }])
  })

  it("appends to an existing session rather than starting a new one", async () => {
    const storage = new MemoryVaultStorage()
    await seedVault(storage)
    const existing: ChatSession = {
      id: "chat_1",
      title: "Earlier question",
      createdAt: "2026-07-20T00:00:00.000Z",
      updatedAt: "2026-07-20T00:00:00.000Z",
      messages: [
        { role: "user", content: "Earlier question" },
        { role: "assistant", content: "Earlier answer" },
      ],
    }
    await saveSession(storage, existing)
    const { override } = providers(
      [structured({ pageIds: [] })],
      [structured({ answer: "Second answer.", citedPageIds: [] })],
    )

    const result = await askChat(storage, {
      input: { sessionId: "chat_1", question: "And what about ear-EEG?", readSourcesOnly: false },
      settings: SETTINGS,
      providerOverride: override,
      now: NOW,
    })

    expect(result.sessionId).toBe("chat_1")
    const session = await loadSession(storage, "chat_1")
    expect(session?.title).toBe("Earlier question")
    expect(session?.messages).toHaveLength(4)
    expect(session?.messages[2]).toEqual({ role: "user", content: "And what about ear-EEG?" })
    expect(session?.updatedAt).toBe(NOW().toISOString())
  })
})

describe("askChat — project scope", () => {
  it("persists a stable project snapshot and never retrieves an unassigned page", async () => {
    const storage = new MemoryVaultStorage()
    await writeProject(storage)
    await writePage(
      storage,
      "wiki/notes/member-note.md",
      { type: "note", title: "Member note", projects: ["auditory-biomarkers"] },
      "ASSIGNED-MARKER: reliability evidence.",
    )
    await writePage(
      storage,
      "wiki/notes/private-note.md",
      { type: "note", title: "Private note", projects: [] },
      "UNASSIGNED-MARKER: must never enter project context.",
    )
    const { strongProvider, override } = providers(
      [structured({ pageIds: ["private-note", "member-note"] })],
      [structured({ answer: "Scoped answer.", citedPageIds: ["wiki/notes/member-note", "wiki/notes/private-note"] })],
    )

    const result = await askChat(storage, {
      input: {
        sessionId: null,
        question: "What does this project say?",
        readSourcesOnly: false,
        projectId: "auditory-biomarkers",
      },
      settings: SETTINGS,
      providerOverride: override,
      now: NOW,
    })

    const prompt = promptOf(strongProvider)
    expect(prompt).toContain("ASSIGNED-MARKER")
    expect(prompt).not.toContain("UNASSIGNED-MARKER")
    expect(prompt).toContain("Prefer reliability evidence and call out uncertainty.")
    expect(result.message.citedPageIds).toEqual(["wiki/notes/member-note"])
    await expect(loadSession(storage, result.sessionId)).resolves.toMatchObject({
      projectId: "auditory-biomarkers",
      projectTitle: "Auditory Biomarkers",
    })
  })

  it("makes Read Sources Only a paper subset of current project members", async () => {
    const storage = new MemoryVaultStorage()
    await writeProject(storage)
    await writePage(
      storage,
      "wiki/notes/member-note.md",
      { type: "note", title: "Member note", projects: ["auditory-biomarkers"] },
      "NOTE-MARKER",
    )
    await writePage(
      storage,
      "wiki/papers/member-paper.md",
      {
        type: "paper",
        title: "Member paper",
        projects: ["auditory-biomarkers"],
        tldr: "PAPER-MARKER",
      },
      "## Abstract\n\nPROJECT-PAPER-ABSTRACT",
    )
    await writePage(
      storage,
      "wiki/papers/unassigned-paper.md",
      { type: "paper", title: "Unassigned paper", projects: [], tldr: "UNASSIGNED-PAPER" },
      "## Abstract\n\nUNASSIGNED-PAPER-ABSTRACT",
    )
    const { fastProvider, strongProvider, override } = providers(
      [structured({ pageIds: ["member-note", "member-paper", "unassigned-paper"] })],
      [structured({ answer: "Paper answer.", citedPageIds: ["wiki/papers/member-paper"] })],
    )

    await askChat(storage, {
      input: {
        sessionId: null,
        question: "What is the evidence?",
        readSourcesOnly: true,
        projectId: "auditory-biomarkers",
      },
      settings: SETTINGS,
      providerOverride: override,
      now: NOW,
    })

    expect(promptOf(fastProvider)).toContain("member-paper")
    expect(promptOf(fastProvider)).not.toContain("member-note")
    expect(promptOf(fastProvider)).not.toContain("unassigned-paper")
    expect(promptOf(strongProvider)).toContain("PROJECT-PAPER-ABSTRACT")
    expect(promptOf(strongProvider)).not.toContain("NOTE-MARKER")
    expect(promptOf(strongProvider)).not.toContain("UNASSIGNED-PAPER")
  })

  it("keeps a deleted-project transcript readable but rejects continuation before appending", async () => {
    const storage = new MemoryVaultStorage()
    await writeProject(storage)
    await writePage(
      storage,
      "wiki/notes/member.md",
      { type: "note", title: "Member", projects: ["auditory-biomarkers"] },
      "Member context.",
    )
    const first = await askChat(storage, {
      input: {
        sessionId: null,
        question: "First question",
        readSourcesOnly: false,
        projectId: "auditory-biomarkers",
      },
      settings: SETTINGS,
      providerOverride: providers(
        [structured({ pageIds: [] })],
        [structured({ answer: "First answer", citedPageIds: [] })],
      ).override,
      now: NOW,
    })
    const before = await loadSession(storage, first.sessionId)
    await storage.delete("wiki/projects/auditory-biomarkers.md")

    await expect(askChat(storage, {
      input: {
        sessionId: first.sessionId,
        question: "Should not append",
        readSourcesOnly: false,
        projectId: "auditory-biomarkers",
      },
      settings: SETTINGS,
      providerOverride: {},
      now: NOW,
    })).rejects.toBeInstanceOf(ChatScopeError)
    await expect(loadSession(storage, first.sessionId)).resolves.toEqual(before)
  })

  it("rejects attempts to switch an existing conversation's project scope", async () => {
    const storage = new MemoryVaultStorage()
    await writeProject(storage)
    await saveSession(storage, {
      id: "global-chat",
      title: "Global",
      createdAt: NOW().toISOString(),
      updatedAt: NOW().toISOString(),
      messages: [],
    })

    await expect(askChat(storage, {
      input: {
        sessionId: "global-chat",
        question: "Upgrade scope",
        readSourcesOnly: false,
        projectId: "auditory-biomarkers",
      },
      settings: SETTINGS,
      providerOverride: {},
      now: NOW,
    })).rejects.toBeInstanceOf(ChatScopeError)
  })
})

describe("askChat — deterministic context budgets", () => {
  it("caps each page at 16k and total context at 64k while recording affected ids", async () => {
    const storage = new MemoryVaultStorage()
    const ids: string[] = []
    for (let index = 0; index < 5; index += 1) {
      const slug = `long-${index}`
      ids.push(`wiki/notes/${slug}`)
      await writePage(
        storage,
        `wiki/notes/${slug}.md`,
        { type: "note", title: `Long ${index}` },
        `${index}`.repeat(MAX_CONTEXT_CHARS_PER_PAGE + 4_000),
      )
    }
    const { strongProvider, override } = providers(
      [structured({ pageIds: ids })],
      [structured({ answer: "Budgeted answer.", citedPageIds: ids })],
    )

    const result = await askChat(storage, {
      input: { sessionId: null, question: "Read long pages", readSourcesOnly: false },
      settings: SETTINGS,
      providerOverride: override,
      now: NOW,
    })

    const userPrompt = strongProvider.calls[0].req.messages.find((message) => message.role === "user")?.content ?? ""
    const context = userPrompt.match(/<<<CONTEXT>>>\n([\s\S]*?)\n<<<END-CONTEXT>>>/)?.[1] ?? ""
    expect(context.length).toBeLessThanOrEqual(MAX_CONTEXT_CHARS_TOTAL)
    expect(context.split("\n\n---\n\n")[0].length).toBe(MAX_CONTEXT_CHARS_PER_PAGE)
    expect(result.message.truncatedPageIds).toEqual(ids)
    expect(result.message.citedPageIds).toEqual(ids.slice(0, 4))
  })
})

describe("askChat — validation is the orchestrator's job", () => {
  it("drops a fabricated page id before context assembly", async () => {
    const storage = new MemoryVaultStorage()
    await seedVault(storage)
    const { strongProvider, override } = providers(
      [structured({ pageIds: ["wiki/concepts/ghost-page-that-does-not-exist", "temporal-response-function"] })],
      [structured({ answer: "A TRF is a linear filter.", citedPageIds: [CONCEPT_ID] })],
    )

    const result = await askChat(storage, {
      input: { sessionId: null, question: "What is a TRF?", readSourcesOnly: false },
      settings: SETTINGS,
      providerOverride: override,
      now: NOW,
    })

    const prompt = promptOf(strongProvider, 0)
    expect(prompt).not.toContain("ghost-page-that-does-not-exist")
    expect(prompt).toContain(CONCEPT_ID)
    expect(result.message.citedPageIds).toEqual([CONCEPT_ID])
  })

  /**
   * Pins the DROPPING, not just the resolution. A single ghost id proves
   * nothing: `assembleContext` independently skips ids missing from the bundle,
   * so the ghost never reaches the prompt either way. With MAX_SELECTED_PAGES
   * ghosts ahead of it, only a filter that removes them leaves room for the one
   * real page — without it the cap fills with ghosts and the real page is
   * squeezed out. Mutation-checked against `canonicalId` returning unknown ids
   * unchanged.
   */
  it("keeps the one real page when the selector buries it under a full cap of fabricated ids", async () => {
    const storage = new MemoryVaultStorage()
    await seedVault(storage)
    const ghosts = Array.from({ length: 8 }, (_, i) => `wiki/concepts/ghost-${i}`)
    const { strongProvider, override } = providers(
      [structured({ pageIds: [...ghosts, "temporal-response-function"] })],
      [structured({ answer: "A TRF is a linear filter.", citedPageIds: [CONCEPT_ID] })],
    )

    const result = await askChat(storage, {
      input: { sessionId: null, question: "What is a TRF?", readSourcesOnly: false },
      settings: SETTINGS,
      providerOverride: override,
      now: NOW,
    })

    const prompt = promptOf(strongProvider, 0)
    expect(prompt).toContain("linear filter mapping a stimulus envelope")
    for (const ghost of ghosts) expect(prompt).not.toContain(ghost)
    expect(result.message.citedPageIds).toEqual([CONCEPT_ID])
  })

  it("drops a citedPageId that was never in the supplied context", async () => {
    const storage = new MemoryVaultStorage()
    await seedVault(storage)
    const { override } = providers(
      [structured({ pageIds: ["temporal-response-function"] })],
      [
        structured({
          answer: "A TRF is a linear filter.",
          citedPageIds: [CONCEPT_ID, "wiki/concepts/invented-by-the-model"],
        }),
      ],
    )

    const result = await askChat(storage, {
      input: { sessionId: null, question: "What is a TRF?", readSourcesOnly: false },
      settings: SETTINGS,
      providerOverride: override,
      now: NOW,
    })

    expect(result.message.citedPageIds).toEqual([CONCEPT_ID])
    const session = await loadSession(storage, result.sessionId)
    expect(session?.messages[1].citedPageIds).toEqual([CONCEPT_ID])
  })
})

describe("askChat — degradation ladder", () => {
  it("falls back to deterministic selection and flags it when the selection call fails", async () => {
    const storage = new MemoryVaultStorage()
    await seedVault(storage)
    const { strongProvider, override } = providers(
      [new Error("selection provider exploded")],
      [structured({ answer: "A TRF is a linear filter.", citedPageIds: [CONCEPT_ID] })],
    )

    const result = await askChat(storage, {
      input: {
        sessionId: null,
        question: "What is temporal response function estimation?",
        readSourcesOnly: false,
      },
      settings: SETTINGS,
      providerOverride: override,
      now: NOW,
    })

    expect(result.message.selectionFallback).toBe(true)
    expect(result.message.error).toBeUndefined()
    expect(result.message.content).toBe("A TRF is a linear filter.")
    // The deterministic selector found the TRF page by term overlap.
    expect(promptOf(strongProvider, 0)).toContain("linear filter mapping a stimulus envelope")
  })

  it("skips a selected page that fails to read and answers from the rest", async () => {
    // Fails only on the SECOND read of the paper page: the first read is
    // `loadBundle`'s (so the page is a real, selectable candidate), the second
    // is the orchestrator's own context read — the failure this path exists for.
    const storage = new FlakyReadStorage(`${PAPER_ID}.md`)
    await seedVault(storage)

    const { strongProvider, override } = providers(
      [structured({ pageIds: ["temporal-response-function", "ohara2024-decoding"] })],
      [structured({ answer: "A TRF is a linear filter.", citedPageIds: [CONCEPT_ID] })],
    )

    const result = await askChat(storage, {
      input: { sessionId: null, question: "What is a TRF?", readSourcesOnly: false },
      settings: SETTINGS,
      providerOverride: override,
      now: NOW,
    })

    const prompt = promptOf(strongProvider, 0)
    expect(prompt).toContain("linear filter mapping a stimulus envelope")
    expect(prompt).not.toContain("ABSTRACT-MARKER")
    expect(result.message.content).toBe("A TRF is a linear filter.")
    expect(result.message.skippedPageIds).toEqual([PAPER_ID])
  })

  it("persists an assistant message carrying the real error, keeping the user turn, when answering fails", async () => {
    const storage = new MemoryVaultStorage()
    await seedVault(storage)
    const { override } = providers(
      [structured({ pageIds: ["temporal-response-function"] })],
      [new Error("answer provider exploded")],
    )

    const result = await askChat(storage, {
      input: { sessionId: null, question: "What is a TRF?", readSourcesOnly: false },
      settings: SETTINGS,
      providerOverride: override,
      now: NOW,
    })

    expect(result.message.error).toContain("answer provider exploded")
    expect(result.message.citedPageIds).toEqual([])

    const session = await loadSession(storage, result.sessionId)
    expect(session?.messages).toHaveLength(2)
    expect(session?.messages[0]).toEqual({ role: "user", content: "What is a TRF?" })
    expect(session?.messages[1].error).toContain("answer provider exploded")
  })

  it("degrades to an error message, keeping the user turn, when the vault itself cannot be read", async () => {
    class UnlistableStorage extends MemoryVaultStorage {
      async list(prefix = ""): Promise<string[]> {
        if (prefix === "wiki/") throw new Error("vault unreadable")
        return super.list(prefix)
      }
    }
    const storage = new UnlistableStorage()
    const { fastProvider, strongProvider, override } = providers([], [])

    const result = await askChat(storage, {
      input: { sessionId: null, question: "What is a TRF?", readSourcesOnly: false },
      settings: SETTINGS,
      providerOverride: override,
      now: NOW,
    })

    expect(result.message.error).toContain("vault unreadable")
    expect(fastProvider.calls).toHaveLength(0)
    expect(strongProvider.calls).toHaveLength(0)
    const session = await loadSession(storage, result.sessionId)
    expect(session?.messages[0]).toEqual({ role: "user", content: "What is a TRF?" })
    expect(session?.messages).toHaveLength(2)
  })

  it("answers an empty vault without calling the LLM at all and marks it as an empty-kb systemNotice", async () => {
    const storage = new MemoryVaultStorage()
    const { fastProvider, strongProvider, override } = providers([], [])

    const result = await askChat(storage, {
      input: { sessionId: null, question: "What do I know about TRFs?", readSourcesOnly: false },
      settings: SETTINGS,
      providerOverride: override,
      now: NOW,
    })

    expect(fastProvider.calls).toHaveLength(0)
    expect(strongProvider.calls).toHaveLength(0)
    expect(result.message.content).not.toContain("/papers")
    expect(result.message.content).toMatch(/Find papers/i)
    expect(result.message.content).toMatch(/Home Feed/i)
    expect(result.message.systemNotice).toBe(true)
    expect(result.message.noticeKind).toBe("empty-kb")
    expect(result.message.citedPageIds).toEqual([])

    const session = await loadSession(storage, result.sessionId)
    expect(session?.messages).toHaveLength(2)
    expect(session?.messages[1].systemNotice).toBe(true)
    expect(session?.messages[1].noticeKind).toBe("empty-kb")
  })

  it("marks an empty project notice with systemNotice and empty-project noticeKind", async () => {
    const storage = new MemoryVaultStorage()
    await writeProject(storage)
    const { fastProvider, strongProvider, override } = providers([], [])

    const result = await askChat(storage, {
      input: { sessionId: null, question: "Summarize project findings", readSourcesOnly: false, projectId: "auditory-biomarkers" },
      settings: SETTINGS,
      providerOverride: override,
      now: NOW,
    })

    expect(fastProvider.calls).toHaveLength(0)
    expect(strongProvider.calls).toHaveLength(0)
    expect(result.message.systemNotice).toBe(true)
    expect(result.message.noticeKind).toBe("empty-project")
  })

  it("says pages failed to load — never 'empty' — when every page failed to parse", async () => {
    const storage = new MemoryVaultStorage()
    await storage.write("wiki/concepts/broken.md", "no frontmatter here at all\n")
    const { fastProvider, strongProvider, override } = providers([], [])

    const result = await askChat(storage, {
      input: { sessionId: null, question: "What is a TRF?", readSourcesOnly: false },
      settings: SETTINGS,
      providerOverride: override,
      now: NOW,
    })

    expect(fastProvider.calls).toHaveLength(0)
    expect(strongProvider.calls).toHaveLength(0)
    expect(result.message.content).not.toContain("empty")
    expect(result.message.content).toContain("failed to load")
    expect(result.message.error).toContain("wiki/concepts/broken.md")
  })

  it("treats a vault with no paper pages as empty when Read Sources Only is on", async () => {
    const storage = new MemoryVaultStorage()
    await writePage(
      storage,
      "wiki/concepts/temporal-response-function.md",
      { type: "concept", title: "Temporal Response Function (TRF) Estimation" },
      "# TRF\n\nA linear filter.",
    )
    const { fastProvider, strongProvider, override } = providers([], [])

    const result = await askChat(storage, {
      input: { sessionId: null, question: "What is a TRF?", readSourcesOnly: true },
      settings: SETTINGS,
      providerOverride: override,
      now: NOW,
    })

    expect(fastProvider.calls).toHaveLength(0)
    expect(strongProvider.calls).toHaveLength(0)
    expect(result.message.content).not.toContain("/papers")
    expect(result.message.content).toMatch(/Find papers/i)
    expect(result.message.systemNotice).toBe(true)
    expect(result.message.noticeKind).toBe("empty-kb")
    expect(result.message.readSourcesOnly).toBe(true)
  })
})

describe("askChat — candidate scoping and context shape", () => {
  it("narrows the index to paper pages when Read Sources Only is on", async () => {
    const storage = new MemoryVaultStorage()
    await seedVault(storage)
    const { fastProvider, strongProvider, override } = providers(
      [structured({ pageIds: ["ohara2024-decoding"] })],
      [structured({ answer: "Ear-EEG decodes attention.", citedPageIds: [PAPER_ID] })],
    )

    await askChat(storage, {
      input: { sessionId: null, question: "Which paper covers ear-EEG?", readSourcesOnly: true },
      settings: SETTINGS,
      providerOverride: override,
      now: NOW,
    })

    const indexPrompt = promptOf(fastProvider, 0)
    expect(indexPrompt).toContain("ohara2024-decoding")
    expect(indexPrompt).not.toContain("temporal-response-function")

    // Paper context is the TL;DR + abstract, never the agent's digest synthesis.
    const answerPrompt = promptOf(strongProvider, 0)
    expect(answerPrompt).toContain("ABSTRACT-MARKER")
    expect(answerPrompt).toContain("Shows ear-EEG can decode auditory attention above chance.")
    expect(answerPrompt).not.toContain("SYNTHESIS-ONLY-MARKER")
  })

  it("sends only the last MAX_HISTORY_TURNS turns, and not the current question, as history", async () => {
    const storage = new MemoryVaultStorage()
    await seedVault(storage)
    const messages = Array.from({ length: 10 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `turn-${String(i + 1).padStart(2, "0")}`,
    }))
    await saveSession(storage, {
      id: "chat_1",
      title: "Long chat",
      createdAt: "2026-07-20T00:00:00.000Z",
      updatedAt: "2026-07-20T00:00:00.000Z",
      messages,
    })
    const { fastProvider, strongProvider, override } = providers(
      [structured({ pageIds: [] })],
      [structured({ answer: "ok", citedPageIds: [] })],
    )

    await askChat(storage, {
      input: { sessionId: "chat_1", question: "latest question", readSourcesOnly: false },
      settings: SETTINGS,
      providerOverride: override,
      now: NOW,
    })

    for (const prompt of [promptOf(fastProvider, 0), promptOf(strongProvider, 0)]) {
      expect(prompt).not.toContain("turn-04")
      expect(prompt).toContain("turn-05")
      expect(prompt).toContain("turn-10")
      // The current question travels in its own field, not in the history block.
      expect(prompt.match(/latest question/g) ?? []).toHaveLength(1)
    }
    expect(MAX_HISTORY_TURNS).toBe(6)
  })

  it("drops degraded turns from history — before the slice, so they don't evict real ones", async () => {
    const storage = new MemoryVaultStorage()
    await seedVault(storage)
    await saveSession(storage, {
      id: "chat_1",
      title: "Chat with failures",
      createdAt: "2026-07-20T00:00:00.000Z",
      updatedAt: "2026-07-20T00:00:00.000Z",
      messages: [
        { role: "user", content: "real-question-01" },
        { role: "assistant", content: "real-answer-01" },
        { role: "user", content: "failed-question-01" },
        {
          role: "assistant",
          content: "BOILERPLATE-MARKER: I couldn't answer that just now — the answer step failed.",
          error: "provider exploded",
        },
        { role: "user", content: "failed-question-02" },
        {
          role: "assistant",
          content: "BOILERPLATE-MARKER: I couldn't answer that just now — the answer step failed.",
          error: "provider exploded again",
        },
      ],
    })
    const { fastProvider, strongProvider, override } = providers(
      [structured({ pageIds: [] })],
      [structured({ answer: "ok", citedPageIds: [] })],
    )

    await askChat(storage, {
      input: { sessionId: "chat_1", question: "latest question", readSourcesOnly: false },
      settings: SETTINGS,
      providerOverride: override,
      now: NOW,
    })

    for (const prompt of [promptOf(fastProvider, 0), promptOf(strongProvider, 0)]) {
      expect(prompt).not.toContain("BOILERPLATE-MARKER")
      // Filtering BEFORE the slice keeps the oldest real exchange in the window
      // even though six messages precede the current question.
      expect(prompt).toContain("real-question-01")
      expect(prompt).toContain("real-answer-01")
    }
  })
})

describe("askChat — session id minting", () => {
  it("never overwrites an existing session when two are minted from the same instant", async () => {
    const storage = new MemoryVaultStorage()
    await seedVault(storage)

    const first = await askChat(storage, {
      input: { sessionId: null, question: "First question", readSourcesOnly: false },
      settings: SETTINGS,
      providerOverride: providers(
        [structured({ pageIds: [] })],
        [structured({ answer: "one", citedPageIds: [] })],
      ).override,
      now: NOW,
    })
    const second = await askChat(storage, {
      input: { sessionId: null, question: "Second question", readSourcesOnly: false },
      settings: SETTINGS,
      providerOverride: providers(
        [structured({ pageIds: [] })],
        [structured({ answer: "two", citedPageIds: [] })],
      ).override,
      now: NOW,
    })

    expect(second.sessionId).not.toBe(first.sessionId)
    const one = await loadSession(storage, first.sessionId)
    const two = await loadSession(storage, second.sessionId)
    expect(one?.messages[0].content).toBe("First question")
    expect(two?.messages[0].content).toBe("Second question")
  })

  it("gives concurrent new sessions distinct ids", async () => {
    const storage = new MemoryVaultStorage()
    await seedVault(storage)
    const ask = (question: string) =>
      askChat(storage, {
        input: { sessionId: null, question, readSourcesOnly: false },
        settings: SETTINGS,
        providerOverride: providers(
          [structured({ pageIds: [] })],
          [structured({ answer: "ok", citedPageIds: [] })],
        ).override,
        now: NOW,
      })

    const [a, b, c] = await Promise.all([ask("Q one"), ask("Q two"), ask("Q three")])
    expect(new Set([a.sessionId, b.sessionId, c.sessionId]).size).toBe(3)
    for (const r of [a, b, c]) {
      expect((await loadSession(storage, r.sessionId))?.messages).toHaveLength(2)
    }
  })
})

describe("askChat — same-session concurrency", () => {
  it("serializes concurrent turns so neither transcript update is overwritten", async () => {
    const storage = new MemoryVaultStorage()
    const ask = (question: string) =>
      askChat(storage, {
        input: { sessionId: "chat_shared", question, readSourcesOnly: false },
        settings: SETTINGS,
        now: NOW,
      })

    await Promise.all([ask("First concurrent question"), ask("Second concurrent question")])

    const session = await loadSession(storage, "chat_shared")
    expect(session?.messages).toHaveLength(4)
    expect(session?.messages.map((message) => message.content)).toEqual([
      "First concurrent question",
      expect.stringContaining("knowledge base is empty"),
      "Second concurrent question",
      expect.stringContaining("knowledge base is empty"),
    ])
  })
})

describe("askChat — tool routing notices & skipToolRouting (P0 #2)", () => {
  it("validates skipToolRouting in parseAskChatInput and marks clarify/add-tool notices as systemNotice", async () => {
    const { parseAskChatInput } = await import("../orchestrator")
    expect(
      parseAskChatInput({
        sessionId: "chat_1",
        question: "Compare these",
        readSourcesOnly: false,
        skipToolRouting: true,
      }).skipToolRouting,
    ).toBe(true)
    expect(() =>
      parseAskChatInput({
        sessionId: "chat_1",
        question: "Compare these",
        readSourcesOnly: false,
        skipToolRouting: "yes",
      }),
    ).toThrow(/skipToolRouting/i)

    const intentMod = await import("../../extensions/intent")
    const resolveSpy = vi.spyOn(intentMod, "resolveToolIntent")
    try {
      const storage = new MemoryVaultStorage()
      const fakeCtx = {
        profileId: "11111111-1111-4111-8111-111111111111",
        vaultId: "a".repeat(64),
        vaultPath: "/tmp/fake",
        runtimeRoot: "/tmp/fake-rt",
        storage,
      }

      resolveSpy.mockResolvedValueOnce({
        kind: "clarify",
        question: "Would you like to discuss this, find papers, or run a research tool?",
      })
      const clarified = await askChat(storage, {
        workflowContext: fakeCtx,
        input: { sessionId: "chat_clarify", question: "Do something with this", readSourcesOnly: false },
        settings: SETTINGS,
        now: NOW,
      })
      expect(clarified.message.systemNotice).toBe(true)
      expect(clarified.message.noticeKind).toBe("tool-clarify")
      const savedClarify = await loadSession(storage, "chat_clarify")
      expect(savedClarify?.messages[1].systemNotice).toBe(true)
      expect(savedClarify?.messages[1].noticeKind).toBe("tool-clarify")

      resolveSpy.mockResolvedValueOnce({
        kind: "add-tool",
        message: "Add a tool from Tools for this research task.",
      })
      const unavailable = await askChat(storage, {
        workflowContext: fakeCtx,
        input: { sessionId: "chat_unavail", question: "Conduct a literature review", readSourcesOnly: false },
        settings: SETTINGS,
        now: NOW,
      })
      expect(unavailable.message.systemNotice).toBe(true)
      expect(unavailable.message.noticeKind).toBe("tool-unavailable")

      // skipToolRouting: true bypasses resolveToolIntent and goes straight to Discuss.
      resolveSpy.mockClear()
      const skipped = await askChat(storage, {
        workflowContext: fakeCtx,
        input: {
          sessionId: "chat_clarify",
          question: "Do something with this",
          readSourcesOnly: false,
          skipToolRouting: true,
        },
        settings: SETTINGS,
        now: NOW,
      })
      expect(resolveSpy).not.toHaveBeenCalled()
      expect(skipped.message.noticeKind).toBe("empty-kb")
    } finally {
      resolveSpy.mockRestore()
    }
  })
})
