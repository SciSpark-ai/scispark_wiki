// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { createRoot } from "react-dom/client"
import { act } from "react"
import type { ChatSession } from "@/lib/chat/session"
import type { AskChatResult } from "@/lib/chat/orchestrator"
import type { Bundle } from "@/lib/vault/bundle"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const observeSkillJobMock = vi.fn()
const getOpenVaultMock = vi.fn()
const listSessionsMock = vi.fn()
const loadSessionMock = vi.fn()
const loadBundleMock = vi.fn()
const askChatRemoteMock = vi.fn()
const chooseToolRemoteMock = vi.fn()
const saveAnswerAsQueryRemoteMock = vi.fn()
const getProjectRemoteMock = vi.fn()
const routerPushMock = vi.fn()
const routerMock = { push: routerPushMock, replace: vi.fn() }
let searchParamsValue = new URLSearchParams("new=1")
let paramsValue: { id?: string } = {}
const findPapersTool = { packageId: "scispark.builtin", skillId: "find-papers", version: "1", digest: "a".repeat(64) }
const reviewTool = { packageId: "fixture.import", skillId: "review", version: "1", digest: "b".repeat(64) }
const listToolsRemoteMock = vi.fn()
const updateToolVersionRemoteMock = vi.fn()

vi.mock("@/lib/skills/job-client", () => ({
  observeSkillJob: (...args: unknown[]) => observeSkillJobMock(...args),
}))
// Tools observation has its own fixture so source preferences retain their
// original response and narrowing assertions.
vi.mock("@/lib/extensions/client", async original => ({
  ...await original<object>(),
  listToolsRemote: (...args: unknown[]) => listToolsRemoteMock(...args),
  updateToolVersionRemote: (...args: unknown[]) => updateToolVersionRemoteMock(...args),
  chooseToolRemote: (...args: unknown[]) => chooseToolRemoteMock(...args),
}))
vi.mock("@/components/chat/ToolRunBlock", () => ({ ToolRunBlock: ({ runId }: { runId: string }) => <div>Research run {runId}</div> }))
vi.mock("@/lib/vault/get-vault", () => ({
  getOpenVault: (...args: unknown[]) => getOpenVaultMock(...args),
}))
// Only the two pure/session functions the pages need — NOT the whole real
// module, which would pull VaultStorage plumbing along for the ride.
vi.mock("@/lib/chat/session", () => ({
  listSessions: (...args: unknown[]) => listSessionsMock(...args),
  loadSession: (...args: unknown[]) => loadSessionMock(...args),
}))
vi.mock("@/lib/vault/bundle", () => ({
  loadBundle: (...args: unknown[]) => loadBundleMock(...args),
}))
vi.mock("@/lib/chat/client", async importOriginal => ({
  ...await importOriginal<object>(),
  askChatRemote: (...args: unknown[]) => askChatRemoteMock(...args),
}))
vi.mock("@/lib/chat/save-query-client", () => ({
  saveAnswerAsQueryRemote: (...args: unknown[]) => saveAnswerAsQueryRemoteMock(...args),
}))
vi.mock("@/lib/projects/client", () => ({
  getProjectRemote: (...args: unknown[]) => getProjectRemoteMock(...args),
  ProjectApiError: class ProjectApiError extends Error {
    constructor(public status: number, message: string) {
      super(message)
    }
  },
}))
vi.mock("next/navigation", () => ({
  useRouter: () => routerMock,
  useParams: () => paramsValue,
  useSearchParams: () => searchParamsValue,
}))

import ChatEntryPage from "../page"
import ChatSessionPage from "../[id]/page"

function session(overrides: Partial<ChatSession> = {}): ChatSession {
  return {
    id: "chat_1",
    title: "What is a TRF?",
    createdAt: "2026-07-20T00:00:00.000Z",
    updatedAt: "2026-07-20T00:00:00.000Z",
    messages: [
      { role: "user", content: "What is a TRF?" },
      { role: "assistant", content: "A TRF is a temporal response function.", citedPageIds: [] },
    ],
    ...overrides,
  }
}

function emptyBundle(): Bundle {
  return { pages: new Map(), links: [], errors: [] }
}

async function renderPage(el: React.ReactElement): Promise<{ container: HTMLElement; cleanup: () => void }> {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(el)
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
  return {
    container,
    cleanup: () => {
      act(() => root.unmount())
      container.remove()
    },
  }
}

function findByText(container: HTMLElement, selector: string, text: string): HTMLElement | undefined {
  return Array.from(container.querySelectorAll(selector)).find((e) => (e.getAttribute("aria-label") ?? e.textContent?.trim()) === text) as
    | HTMLElement
    | undefined
}

beforeEach(() => {
  vi.clearAllMocks()
  askChatRemoteMock.mockReset()
  chooseToolRemoteMock.mockReset()
  listToolsRemoteMock.mockReset().mockResolvedValue({
    tools: [
      { ref: findPapersTool, name: "Find papers", enabled: true, readiness: { status: "ready" } },
      { ref: reviewTool, name: "Evidence Atlas", enabled: true, readiness: { status: "ready" } },
    ],
  })
  updateToolVersionRemoteMock.mockReset().mockResolvedValue({ updated: true })
  observeSkillJobMock.mockReset().mockResolvedValue(undefined)
  paramsValue = {}
  searchParamsValue = new URLSearchParams("new=1")
  sessionStorage.clear()
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ enabledSources: ["openalex"] })))
  getOpenVaultMock.mockResolvedValue({})
  listSessionsMock.mockResolvedValue([])
  loadSessionMock.mockResolvedValue(null)
  loadBundleMock.mockResolvedValue(emptyBundle())
  getProjectRemoteMock.mockResolvedValue({ id: "auditory-biomarkers" })
})
afterEach(() => vi.unstubAllGlobals())

describe("ChatEntryPage (/chat)", () => {
  it("renders the composer and no clinical suggestion chips", async () => {
    const { container, cleanup } = await renderPage(<ChatEntryPage />)

    expect(container.querySelector("textarea")).toBeTruthy()
    expect(container.textContent).not.toContain("Compare treatments")
    expect(container.textContent).not.toContain("Summarize RCT")
    expect(container.textContent).not.toContain("Find guidelines")
    expect(container.textContent).not.toContain("Risk vs benefit")

    cleanup()
  })

  it("keeps research controls in the collapsed chat options menu", async () => {
    const { container, cleanup } = await renderPage(<ChatEntryPage />)
    const options = container.querySelector<HTMLElement>('summary[aria-label="Chat options"]')?.parentElement as HTMLDetailsElement | undefined
    expect(options?.open).toBe(false)
    expect(options?.querySelector<HTMLInputElement>('[role="switch"]')).toBeTruthy()
    cleanup()
  })

  it("lists recent sessions from the vault", async () => {
    listSessionsMock.mockResolvedValue([session(), session({ id: "chat_2", title: "Second question" })])

    const { container, cleanup } = await renderPage(<ChatEntryPage />)

    expect(container.textContent).toContain("What is a TRF?")
    expect(container.textContent).toContain("Second question")

    cleanup()
  })

  it("submitting calls the orchestrator client and routes to the returned session id", async () => {
    const result: AskChatResult = {
      sessionId: "chat_42",
      message: { role: "assistant", content: "A TRF is...", citedPageIds: [] },
    }
    askChatRemoteMock.mockResolvedValue(result)

    const { container, cleanup } = await renderPage(<ChatEntryPage />)

    const textarea = container.querySelector("textarea")! as HTMLTextAreaElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!
      setter.call(textarea, "What is a TRF?")
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
    })

    const sendButton = findByText(container, "button", "Send")!
    await act(async () => {
      sendButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
      await new Promise((r) => setTimeout(r, 0))
    })

    expect(askChatRemoteMock).toHaveBeenCalledTimes(1)
    const [input] = askChatRemoteMock.mock.calls[0]
    expect(input).toMatchObject({ sessionId: expect.stringMatching(/^chat_/), operationId: expect.any(String), question: "What is a TRF?", readSourcesOnly: false })
    expect(routerPushMock).toHaveBeenCalledWith("/chat/chat_42")

    cleanup()
  })

  it("shows the request error inline and does not route when the orchestrator call rejects", async () => {
    askChatRemoteMock.mockRejectedValue(new Error("network down"))

    const { container, cleanup } = await renderPage(<ChatEntryPage />)

    const textarea = container.querySelector("textarea")! as HTMLTextAreaElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!
      setter.call(textarea, "What is a TRF?")
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
    })

    const sendButton = findByText(container, "button", "Send")!
    await act(async () => {
      sendButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
      await new Promise((r) => setTimeout(r, 0))
    })

    expect(container.textContent).toContain("network down")
    expect(routerPushMock).not.toHaveBeenCalled()

    cleanup()
  })

  it("shows a concise guidance hint on /chat when the vault has no saved papers and hides it once papers exist", async () => {
    const empty = await renderPage(<ChatEntryPage />)
    expect(empty.container.textContent).toMatch(/No saved papers yet/i)
    expect(empty.container.querySelector('a[href="/"]')?.textContent).toContain("Home Feed")
    empty.cleanup()

    loadBundleMock.mockResolvedValue({
      pages: new Map([
        ["wiki/papers/p1", { id: "wiki/papers/p1", path: "wiki/papers/p1.md", frontmatter: { type: "paper", title: "Saved Paper", created: "2026-09-01", updated: "2026-09-01", tags: [], related: [], sources: [] }, body: "" }],
      ]),
      links: [],
      errors: [],
    })
    const populated = await renderPage(<ChatEntryPage />)
    expect(populated.container.textContent).not.toMatch(/No saved papers yet/i)
    populated.cleanup()
  })

  it("clears new-chat draft options on /chat?new=1 and on submit so hidden tools do not leak", async () => {
    // 1) Pre-existing leaked tool in sessionStorage is cleared on /chat?new=1.
    sessionStorage.setItem("scispark:chat-draft:new:options", JSON.stringify({ mode: "chat", readSourcesOnly: false, tool: findPapersTool, toolSelection: "manual" }))
    const freshRender = await renderPage(<ChatEntryPage />)
    expect(freshRender.container.querySelector("[data-active-option]")).toBeNull()
    expect(sessionStorage.getItem("scispark:chat-draft:new:options")).toBeNull()

    // 2) Selecting a tool shows the active chip + accurate placeholder, and submitting clears new:options.
    await act(async () => findByText(freshRender.container, "button", "Find papers")!.click())
    expect(freshRender.container.querySelector('[data-active-option="tool"]')?.textContent).toContain("Find papers")
    expect(freshRender.container.querySelector<HTMLTextAreaElement>("textarea")?.placeholder).toMatch(/find papers/i)

    askChatRemoteMock.mockResolvedValue({ sessionId: "chat_99", message: { role: "assistant", content: "Found papers" } })
    const textarea = freshRender.container.querySelector<HTMLTextAreaElement>("textarea")!
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Find EEG papers")
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => {
      findByText(freshRender.container, "button", "Send")!.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(sessionStorage.getItem("scispark:chat-draft:new:options")).toBeNull()
    expect(JSON.parse(sessionStorage.getItem("scispark:chat-draft:chat_99:options")!)).toMatchObject({ tool: findPapersTool })
    freshRender.cleanup()
  })

  it("shows active option chip with × clear button for tools and Saved papers only, updating placeholders", async () => {
    const { container, cleanup } = await renderPage(<ChatEntryPage />)
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!
    expect(textarea.placeholder).toContain("Ask Sparky about your research")

    // Select Evidence Atlas tool
    await act(async () => findByText(container, "button", "Evidence Atlas")!.click())
    expect(container.querySelector('[data-active-option="tool"]')?.textContent).toContain("Evidence Atlas")
    expect(textarea.placeholder).toContain("Evidence Atlas")

    // Click × to clear back to ordinary Discuss
    await act(async () => findByText(container, "button", "Clear Evidence Atlas")!.click())
    expect(container.querySelector("[data-active-option]")).toBeNull()
    expect(textarea.placeholder).toContain("Ask Sparky about your research")

    // Toggle Saved papers only
    await act(async () => container.querySelector<HTMLInputElement>('[role="switch"]')!.click())
    expect(container.querySelector('[data-active-option="saved-papers"]')?.textContent).toContain("Saved papers only")
    expect(textarea.placeholder).toMatch(/saved papers/i)

    // Clear Saved papers only via ×
    await act(async () => findByText(container, "button", "Clear Saved papers only")!.click())
    expect(container.querySelector("[data-active-option]")).toBeNull()
    cleanup()
  })
})

describe("ChatSessionPage (/chat/[id])", () => {
  async function send(container: HTMLElement, question: string) {
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, question)
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => { findByText(container, "button", "Send")!.click() })
  }

  it("switches between automatic tool matches and discussion without locking the next turn", async () => {
    paramsValue = { id: "chat_1" }
    loadSessionMock.mockResolvedValue(session())
    askChatRemoteMock
      .mockResolvedValueOnce({ sessionId: "chat_1", message: { role: "assistant", content: "", blocks: [{ type: "tool-run", runId: "11111111-1111-4111-8111-111111111111", tool: findPapersTool }] } })
      .mockResolvedValueOnce({ sessionId: "chat_1", message: { role: "assistant", content: "", blocks: [{ type: "tool-run", runId: "22222222-2222-4222-8222-222222222222", tool: reviewTool }] } })
      .mockResolvedValueOnce({ sessionId: "chat_1", message: { role: "assistant", content: "A TRF maps acoustic features to neural responses." } })
    const { container, cleanup } = await renderPage(<ChatSessionPage />)

    await send(container, "Find recent TRF papers")
    expect(findByText(container, "button", "Find papers")?.getAttribute("aria-pressed")).toBe("true")
    await send(container, "Now conduct a review of that literature")
    expect(findByText(container, "button", "Evidence Atlas")?.getAttribute("aria-pressed")).toBe("true")
    expect(findByText(container, "button", "Find papers")?.getAttribute("aria-pressed")).toBe("false")
    await send(container, "Explain what a TRF means")
    expect(findByText(container, "button", "Discuss research")?.getAttribute("aria-pressed")).toBe("true")
    expect(askChatRemoteMock).toHaveBeenCalledTimes(3)
    for (const [input] of askChatRemoteMock.mock.calls) expect(input).not.toHaveProperty("explicitTool")
    expect(JSON.parse(sessionStorage.getItem("scispark:chat-draft:chat_1:options")!)).not.toHaveProperty("tool")
    cleanup()
  })

  it("adopts a successful overlap choice for this turn and reclassifies the next", async () => {
    paramsValue = { id: "chat_1" }
    const choice = { id: "11111111-1111-4111-8111-111111111111", prompt: "Choose a tool", candidates: [
      { tool: findPapersTool, name: "Find papers", source: "Built-in", distinction: "Search papers" },
      { tool: reviewTool, name: "Evidence Atlas", source: "Imported", distinction: "Review evidence" },
    ] }
    loadSessionMock.mockResolvedValue(session({ messages: [{ role: "assistant", content: "", blocks: [{ type: "tool-choice", choice }] }] }))
    chooseToolRemoteMock.mockResolvedValue({ id: choice.id, tool: reviewTool })
    askChatRemoteMock.mockResolvedValue({ sessionId: "chat_1", message: { role: "assistant", content: "Discussion" } })
    const { container, cleanup } = await renderPage(<ChatSessionPage />)
    const choiceButton = Array.from(container.querySelectorAll<HTMLButtonElement>('[aria-label="Choose a research tool"] button')).find(button => button.textContent?.includes("Evidence Atlas"))!
    await act(async () => choiceButton.click())
    expect(chooseToolRemoteMock).toHaveBeenCalledWith(choice.id, reviewTool, choice.id)
    expect(findByText(container, "button", "Evidence Atlas")?.getAttribute("aria-pressed")).toBe("true")
    await send(container, "What does that result mean?")
    expect(askChatRemoteMock.mock.calls[0][0]).not.toHaveProperty("explicitTool")
    cleanup()
  })

  it("keeps a manual tool choice explicit across replies until Discuss research is chosen", async () => {
    paramsValue = { id: "chat_1" }
    loadSessionMock.mockResolvedValue(session())
    askChatRemoteMock.mockResolvedValue({ sessionId: "chat_1", message: { role: "assistant", content: "", blocks: [{ type: "tool-run", runId: "11111111-1111-4111-8111-111111111111", tool: findPapersTool }] } })
    const { container, cleanup } = await renderPage(<ChatSessionPage />)
    await act(async () => findByText(container, "button", "Find papers")!.click())
    await send(container, "Recent TRF papers")
    await send(container, "Only adult EEG studies")
    for (const [input] of askChatRemoteMock.mock.calls) expect(input).toMatchObject({ explicitTool: findPapersTool, sources: ["openalex"] })
    await act(async () => findByText(container, "button", "Discuss research")!.click())
    await send(container, "Explain the difference")
    expect(askChatRemoteMock.mock.calls[2][0]).not.toHaveProperty("explicitTool")
    cleanup()
  })

  it("restores an automatic match after navigation without making it an explicit choice", async () => {
    paramsValue = { id: "chat_1" }
    loadSessionMock.mockResolvedValue(session())
    sessionStorage.setItem("scispark:chat-draft:chat_1:options", JSON.stringify({ mode: "chat", readSourcesOnly: false, tool: findPapersTool, toolSelection: "auto" }))
    askChatRemoteMock.mockResolvedValue({ sessionId: "chat_1", message: { role: "assistant", content: "Discussion" } })
    const { container, cleanup } = await renderPage(<ChatSessionPage />)
    expect(findByText(container, "button", "Find papers")?.getAttribute("aria-pressed")).toBe("true")
    await send(container, "What about the sample sizes?")
    expect(askChatRemoteMock.mock.calls[0][0]).not.toHaveProperty("explicitTool")
    cleanup()
  })

  it("keeps saved-papers scope available after an automatic match", async () => {
    paramsValue = { id: "chat_1" }
    loadSessionMock.mockResolvedValue(session())
    sessionStorage.setItem("scispark:chat-draft:chat_1:options", JSON.stringify({ mode: "chat", readSourcesOnly: false, tool: findPapersTool, toolSelection: "auto" }))
    askChatRemoteMock.mockResolvedValue({ sessionId: "chat_1", message: { role: "assistant", content: "Saved papers" } })
    const { container, cleanup } = await renderPage(<ChatSessionPage />)
    await act(async () => container.querySelector<HTMLInputElement>('[role="switch"]')!.click())
    await send(container, "Find my saved EEG studies")
    expect(askChatRemoteMock.mock.calls[0][0]).toMatchObject({ readSourcesOnly: true })
    expect(askChatRemoteMock.mock.calls[0][0]).not.toHaveProperty("explicitTool")
    cleanup()
  })

  it("restores the draft and Read Sources Only choice without widening its context", async () => {
    paramsValue = { id: "chat_1" }
    loadSessionMock.mockResolvedValue(session())
    sessionStorage.setItem("scispark:chat-draft:chat_1", "Compare the papers")
    sessionStorage.setItem("scispark:chat-draft:chat_1:options", JSON.stringify({ mode: "chat", readSourcesOnly: true }))
    const { container, cleanup } = await renderPage(<ChatSessionPage />)
    expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("Compare the papers")
    expect(container.querySelector<HTMLInputElement>('[role="switch"]')?.checked).toBe(true)
    expect(askChatRemoteMock).not.toHaveBeenCalled()
    cleanup()
  })

  it("restores search mode without silently disabling textarea, shows an inline source alert, and disables Send", async () => {
    paramsValue = { id: "chat_1" }
    loadSessionMock.mockResolvedValue(session())
    // Only OpenAlex is currently enabled. The draft requested PubMed alone.
    sessionStorage.setItem("scispark:chat-draft:chat_1", "Find adult EEG studies")
    sessionStorage.setItem("scispark:chat-draft:chat_1:options", JSON.stringify({ mode: "search", readSourcesOnly: false, sources: ["pubmed"] }))
    const { container, cleanup } = await renderPage(<ChatSessionPage />)
    expect(findByText(container, "button", "Find papers")?.getAttribute("aria-pressed")).toBe("true")
    expect((container.querySelector("textarea") as HTMLTextAreaElement).disabled).toBe(false)
    expect((findByText(container, "button", "Send") as HTMLButtonElement).disabled).toBe(true)
    expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/search source/i)
    await act(async () => container.querySelector<HTMLElement>('summary[aria-label="Chat options"]')!.click())
    expect(container.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false)
    expect(askChatRemoteMock).not.toHaveBeenCalled()
    cleanup()
  })

  it("renders a persisted session's turns", async () => {
    paramsValue = { id: "chat_1" }
    loadSessionMock.mockResolvedValue(session())

    const { container, cleanup } = await renderPage(<ChatSessionPage />)

    expect(container.textContent).toContain("What is a TRF?")
    expect(container.textContent).toContain("A TRF is a temporal response function.")

    cleanup()
  })

  it("labels a project-scoped transcript and verifies its live scope", async () => {
    paramsValue = { id: "chat_project" }
    loadSessionMock.mockResolvedValue(session({
      id: "chat_project",
      projectId: "auditory-biomarkers",
      projectTitle: "Auditory Biomarkers",
    }))

    const { container, cleanup } = await renderPage(<ChatSessionPage />)

    expect(container.textContent).toContain("Project · Auditory Biomarkers")
    expect(getProjectRemoteMock).toHaveBeenCalledWith("auditory-biomarkers")
    cleanup()
  })

  it("keeps a deleted-project transcript readable and disables continuation", async () => {
    paramsValue = { id: "chat_deleted" }
    loadSessionMock.mockResolvedValue(session({
      id: "chat_deleted",
      projectId: "deleted-project",
      projectTitle: "Deleted Project",
    }))
    const { ProjectApiError } = await import("@/lib/projects/client")
    getProjectRemoteMock.mockRejectedValue(new ProjectApiError(404, "not found"))

    const { container, cleanup } = await renderPage(<ChatSessionPage />)

    expect(container.textContent).toContain("The transcript is preserved")
    expect(container.textContent).toContain("A TRF is a temporal response function")
    expect((container.querySelector("textarea") as HTMLTextAreaElement).disabled).toBe(true)
    cleanup()
  })

  it("renders a not-found state instead of crashing when the session id does not resolve", async () => {
    paramsValue = { id: "chat_missing" }
    loadSessionMock.mockResolvedValue(null)

    const { container, cleanup } = await renderPage(<ChatSessionPage />)

    expect(container.textContent).toMatch(/not found|doesn.t exist|couldn.t find/i)

    cleanup()
  })

  // The case above mocks a RESOLVED null with a valid-shaped id, so it passes
  // whether or not the load is error-handled. This one covers the other exit:
  // `loadSession` REJECTS for an id that isn't a legal path segment (the
  // `sessionPath` guard), and `sessionId` comes straight off the URL — so a
  // stale or hand-typed `/chat/<id>` must still land on the not-found card
  // rather than spinning on "Loading conversation…" forever.
  it("renders not-found (never a permanent spinner) when loading the session rejects", async () => {
    paramsValue = { id: "bad id" }
    loadSessionMock.mockRejectedValue(new Error("invalid session id: bad id"))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})

    const { container, cleanup } = await renderPage(<ChatSessionPage />)

    expect(container.textContent).toMatch(/not found|doesn.t exist|couldn.t find/i)
    expect(container.textContent).not.toMatch(/Loading conversation/i)

    warn.mockRestore()
    cleanup()
  })

  it("appends the new turn returned by the orchestrator client after a follow-up submit", async () => {
    paramsValue = { id: "chat_1" }
    loadSessionMock.mockResolvedValueOnce(session())

    const { container, cleanup } = await renderPage(<ChatSessionPage />)
    expect(container.textContent).toContain("A TRF is a temporal response function.")

    const followUp = session({
      messages: [
        ...session().messages,
        { role: "user", content: "And what modulates it?" },
        { role: "assistant", content: "Attention modulates TRF amplitude.", citedPageIds: [] },
      ],
    })
    loadSessionMock.mockResolvedValueOnce(followUp)
    askChatRemoteMock.mockResolvedValue({
      sessionId: "chat_1",
      message: { role: "assistant", content: "Attention modulates TRF amplitude.", citedPageIds: [] },
    })

    const textarea = container.querySelector("textarea")! as HTMLTextAreaElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!
      setter.call(textarea, "And what modulates it?")
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
    })
    const sendButton = findByText(container, "button", "Send")!
    await act(async () => {
      sendButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
      await new Promise((r) => setTimeout(r, 0))
    })

    expect(askChatRemoteMock).toHaveBeenCalledTimes(1)
    const [input] = askChatRemoteMock.mock.calls[0]
    expect(input).toMatchObject({ sessionId: "chat_1", question: "And what modulates it?" })
    expect(container.textContent).toContain("Attention modulates TRF amplitude.")

    cleanup()
  })

  it("routes a Save click through saveAnswerAsQueryRemote with the cited page ids", async () => {
    paramsValue = { id: "chat_1" }
    loadSessionMock.mockResolvedValue(
      session({
        messages: [
          { role: "user", content: "What is a TRF?" },
          { role: "assistant", content: "A TRF is...", citedPageIds: ["wiki/concepts/trf"] },
        ],
      }),
    )
    saveAnswerAsQueryRemoteMock.mockResolvedValue({ changesetId: "cs_1", pageId: "wiki/queries/what-is-a-trf" })

    const { container, cleanup } = await renderPage(<ChatSessionPage />)

    const saveButton = findByText(container, "button", "Save to knowledge base")!
    await act(async () => {
      saveButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
      await new Promise((r) => setTimeout(r, 0))
    })

    expect(saveAnswerAsQueryRemoteMock).toHaveBeenCalledTimes(1)
    const [opts] = saveAnswerAsQueryRemoteMock.mock.calls[0]
    expect(opts).toMatchObject({
      question: "What is a TRF?",
      answer: "A TRF is...",
      sessionId: "chat_1",
      citedPageIds: ["wiki/concepts/trf"],
    })
    expect(container.innerHTML).toMatch(/href="\/wiki\/queries\/what-is-a-trf"/)

    cleanup()
  })

  it("triggers Find papers in the same session when clicking Find papers for this question on an empty-kb notice", async () => {
    paramsValue = { id: "chat_1" }
    loadSessionMock.mockResolvedValue(
      session({
        messages: [
          { role: "user", content: "What is neural speech tracking?" },
          {
            role: "assistant",
            content: "Your knowledge base is empty, so there is nothing saved for me to answer from yet.",
            citedPageIds: [],
            systemNotice: true,
            noticeKind: "empty-kb",
          },
        ],
      }),
    )
    askChatRemoteMock.mockResolvedValue({
      sessionId: "chat_1",
      message: { role: "assistant", content: "Found 2 papers." },
    })

    const { container, cleanup } = await renderPage(<ChatSessionPage />)
    expect(findByText(container, "button", "Save to knowledge base")).toBeUndefined()
    const findBtn = findByText(container, "button", "Find papers for this question")!
    expect(findBtn).toBeTruthy()

    await act(async () => {
      findBtn.click()
      await new Promise((r) => setTimeout(r, 0))
    })

    expect(askChatRemoteMock).toHaveBeenCalledTimes(1)
    expect(askChatRemoteMock.mock.calls[0][0]).toMatchObject({
      sessionId: "chat_1",
      question: "What is neural speech tracking?",
      mode: "search",
      readSourcesOnly: false,
      sources: ["openalex"],
    })
    cleanup()
  })

  it("does not leave submit permanently disabled when restoring a saved tool from sessionStorage", async () => {
    paramsValue = { id: "chat_1" }
    loadSessionMock.mockResolvedValue(session())
    sessionStorage.setItem("scispark:chat-draft:chat_1", "Compare recent studies")
    sessionStorage.setItem("scispark:chat-draft:chat_1:options", JSON.stringify({ mode: "chat", readSourcesOnly: false, tool: reviewTool, toolSelection: "manual" }))

    const { container, cleanup } = await renderPage(<ChatSessionPage />)
    expect(container.querySelector('[data-active-option="tool"]')?.textContent).toContain("Evidence Atlas")
    expect((findByText(container, "button", "Send") as HTMLButtonElement).disabled).toBe(false)
    cleanup()
  })

  it("does not hijack scrollTop back to bottom during streaming once the user scrolls up", async () => {
    paramsValue = { id: "chat_1" }
    loadSessionMock.mockResolvedValue(session())
    let emitText: ((text: string) => void) | undefined
    let resolveAsk: ((value: AskChatResult) => void) | undefined
    askChatRemoteMock.mockImplementation((_input: unknown, _onStage?: unknown, _fetchFn?: unknown, onText?: (text: string) => void) => {
      emitText = onText
      return new Promise<AskChatResult>((resolve) => { resolveAsk = resolve })
    })

    const { container, cleanup } = await renderPage(<ChatSessionPage />)
    const scroller = container.querySelector<HTMLDivElement>('[aria-label="Conversation"]')!
    let scrollHeight = 1000
    let scrollTop = 600
    Object.defineProperty(scroller, "clientHeight", { get: () => 400, configurable: true })
    Object.defineProperty(scroller, "scrollHeight", { get: () => scrollHeight, configurable: true })
    Object.defineProperty(scroller, "scrollTop", {
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value },
      configurable: true,
    })

    // Start streaming a turn (snaps to end on submit).
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Stream something long")
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => { findByText(container, "button", "Send")!.click() })
    expect(scrollTop).toBe(1000)

    // User scrolls up to read earlier messages.
    scrollTop = 120
    await act(async () => { scroller.dispatchEvent(new Event("scroll")) })

    // Streaming tokens arrive and grow content height -> scrollTop must NOT be hijacked back to scrollHeight.
    scrollHeight = 1400
    await act(async () => { emitText?.("First chunk of streaming answer...") })
    expect(scrollTop).toBe(120)

    // User scrolls back near the bottom -> stickToEnd resumes auto-scroll.
    scrollTop = 980
    await act(async () => { scroller.dispatchEvent(new Event("scroll")) })
    scrollHeight = 1600
    await act(async () => { emitText?.("First chunk of streaming answer... and more tokens") })
    expect(scrollTop).toBe(1600)

    await act(async () => {
      resolveAsk?.({ sessionId: "chat_1", message: { role: "assistant", content: "Done", citedPageIds: [] } })
      await new Promise((r) => setTimeout(r, 0))
    })
    cleanup()
  })

  it("auto-enables disabled Find papers on 1-click empty-KB CTA so new profiles never hit HTTP 409", async () => {
    paramsValue = { id: "chat_cold" }
    listToolsRemoteMock.mockResolvedValue({
      tools: [
        { ref: findPapersTool, name: "Find papers", enabled: false, readiness: { status: "ready" } },
      ],
    })
    loadSessionMock.mockResolvedValue(
      session({
        id: "chat_cold",
        messages: [
          { role: "user", content: "Soft pneumatic actuators vs Kirigami grippers" },
          {
            role: "assistant",
            content: "Your knowledge base is empty, so there is nothing saved for me to answer from yet.",
            systemNotice: true,
            noticeKind: "empty-kb",
            citedPageIds: [],
          },
        ],
      }),
    )
    askChatRemoteMock.mockResolvedValue({
      sessionId: "chat_cold",
      message: { role: "assistant", content: "Found 5 papers.", citedPageIds: [] },
    })

    const { container, cleanup } = await renderPage(<ChatSessionPage />)
    const findBtn = findByText(container, "button", "Find papers for this question")
    expect(findBtn).toBeDefined()

    await act(async () => {
      findBtn!.click()
      await new Promise((r) => setTimeout(r, 0))
    })

    expect(updateToolVersionRemoteMock).toHaveBeenCalledWith(
      JSON.stringify(["scispark.builtin", "find-papers"]),
      expect.objectContaining({ action: "enable", enabled: true }),
    )
    expect(askChatRemoteMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "chat_cold",
        question: "Soft pneumatic actuators vs Kirigami grippers",
        mode: "search",
      }),
      expect.any(Function),
      undefined,
      expect.any(Function),
    )
    cleanup()
  })

  it("re-asks the preceding user question with skipToolRouting: true when clicking Discuss in chat on a tool-clarify notice", async () => {
    paramsValue = { id: "chat_clarify" }
    loadSessionMock.mockResolvedValue(
      session({
        id: "chat_clarify",
        messages: [
          { role: "user", content: "Compare the new clinical trials against my saved KB" },
          {
            role: "assistant",
            content: "Would you like to discuss this, find papers, or run a research tool?",
            systemNotice: true,
            noticeKind: "tool-clarify",
            operationId: "op_clarify_1",
          },
        ],
      }),
    )
    askChatRemoteMock.mockResolvedValue({
      sessionId: "chat_clarify",
      message: { role: "assistant", content: "Direct grounded comparison.", citedPageIds: [] },
    })

    const { container, cleanup } = await renderPage(<ChatSessionPage />)
    expect(container.textContent).not.toContain("Save to knowledge base")
    const discussBtn = findByText(container, "button", "Discuss in chat")
    expect(discussBtn).toBeDefined()

    await act(async () => {
      discussBtn!.click()
      await new Promise((r) => setTimeout(r, 0))
    })

    expect(askChatRemoteMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "chat_clarify",
        question: "Compare the new clinical trials against my saved KB",
        mode: "chat",
        skipToolRouting: true,
      }),
      expect.any(Function),
      undefined,
      expect.any(Function),
    )
    cleanup()
  })
})
