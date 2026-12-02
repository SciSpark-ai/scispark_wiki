// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import type { PaperRecord } from "@/lib/papers/types"
import { MemoryVaultStorage } from "@/lib/vault/memory-storage"
import type { SurfaceSelection } from "../HtmlSurface"
import type { AskableSurfaceRenderProps } from "../AskableSurface"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// Reading surfaces hand selections to the global Sparky conversation.
// Capture and project-note actions keep their independent storage contracts.
vi.mock("@/lib/reader/client", () => ({ askRemote: vi.fn(), saveReadingAnswerRemote: vi.fn() }))
vi.mock("@/lib/companion/settings-client", () => ({ loadCompanionSettingsRemote: vi.fn() }))
vi.mock("@/lib/reader/capture-idea", () => ({ captureIdeaAsNote: vi.fn() }))
vi.mock("@/lib/projects/client", () => ({ listProjectsRemote: vi.fn(), createProjectNoteRemote: vi.fn() }))

import { askRemote } from "@/lib/reader/client"
import { SPARKY_SELECTION_REQUEST, type SparkySelectionRequest } from "@/components/companion/selection-request"
import { captureIdeaAsNote } from "@/lib/reader/capture-idea"

import AskableSurface from "../AskableSurface"
import { SelectionToNoteBubble } from "@/components/notes/SelectionToNoteBubble"
import { listProjectsRemote, createProjectNoteRemote } from "@/lib/projects/client"

const askRemoteMock = vi.mocked(askRemote)
const captureIdeaAsNoteMock = vi.mocked(captureIdeaAsNote)

let roots: Root[] = []

function mount(el: React.ReactElement) {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => root.render(el))
  roots.push(root)
  return { host, rerender: (next: React.ReactElement) => act(() => root.render(next)) }
}

afterEach(() => {
  for (const root of roots) act(() => root.unmount())
  roots = []
  document.body.innerHTML = ""
  vi.clearAllMocks()
})

const PAPER: PaperRecord = {
  ids: { arxiv: "2401.00001" },
  title: "Sparse Attention Transformers",
  authors: [{ name: "Ada Lovelace" }],
  fields: [],
  source: "arxiv",
}

const SELECTION: SurfaceSelection = { start: 0, end: 11, text: "hello world", rectTop: 100, rectLeft: 50 }

function findButton(host: HTMLElement, text: string): HTMLButtonElement {
  const btn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === text)
  if (!btn) throw new Error(`button "${text}" not found`)
  return btn
}

/** Scoped to the selection bubble (`role="toolbar"`) — its "Ask" button has
 * the same text as AskPanel's (initially-disabled) submit button, so a
 * document-wide text match is ambiguous and would silently click the wrong
 * (disabled, inert) one. */
function findBubbleButton(host: HTMLElement, text: string): HTMLButtonElement {
  const toolbar = host.querySelector('[role="toolbar"]')
  if (!toolbar) throw new Error("selection bubble not rendered")
  const btn = Array.from(toolbar.querySelectorAll("button")).find((b) => b.textContent === text)
  if (!btn) throw new Error(`bubble button "${text}" not found`)
  return btn
}

/** Waits out every pending microtask (a macrotask boundary guarantees the
 * whole microtask queue — including chained async/awaits inside runAsk —
 * has drained) inside act() so state updates from a fire-and-forget async
 * handler are flushed and reflected in the DOM before assertions run. */
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function renderSurface(props: Partial<React.ComponentProps<typeof AskableSurface>> = {}) {
  const storage = new MemoryVaultStorage()
  let latest: AskableSurfaceRenderProps | null = null
  const { host } = mount(
    <AskableSurface storage={storage} paper={PAPER} surfaceText="hello world, this is the surrounding text" {...props}>
      {(renderProps) => {
        latest = renderProps
        return (
          <>
            <div data-testid="content" data-note-source="paper" data-selection-actions="paper">paper content</div>
          </>
        )
      }}
    </AskableSurface>,
  )
  return {
    host,
    storage,
    getRenderProps: () => {
      if (!latest) throw new Error("render props not captured")
      return latest as AskableSurfaceRenderProps
    },
  }
}

describe("AskableSurface", () => {
  it("hands the snapshot and paper to Sparky only after Ask, without a second panel or legacy request", () => {
    const requests: SparkySelectionRequest[] = []
    const receive = (event: Event) => requests.push((event as CustomEvent<SparkySelectionRequest>).detail)
    document.addEventListener(SPARKY_SELECTION_REQUEST, receive)
    try {
      const { host, getRenderProps } = renderSurface()
      act(() => getRenderProps().onHtmlSelectionChange(SELECTION))
      expect(requests).toHaveLength(0)
      act(() => findBubbleButton(host, "Ask Sparky").click())
      act(() => getRenderProps().onHtmlSelectionChange(null))
      expect(requests).toHaveLength(1)
      expect(requests[0]).toEqual({ id: expect.any(String), paperSlug: "2401-00001", selection: { text: "hello world", surrounding: "hello world, this is the surrounding text" } })
      expect(host.querySelector('[role="toolbar"]')).toBeNull()
      expect(host.querySelector('[role="dialog"]')).toBeNull()
      expect(askRemoteMock).not.toHaveBeenCalled()
    } finally { document.removeEventListener(SPARKY_SELECTION_REQUEST, receive) }
  })

  it("uses one selection menu and hands the snapshotted quote to the project-note picker", async () => {
    vi.mocked(listProjectsRemote).mockResolvedValue([{ id: "project-1", title: "Research" }] as Awaited<ReturnType<typeof listProjectsRemote>>)
    vi.mocked(createProjectNoteRemote).mockResolvedValue({} as Awaited<ReturnType<typeof createProjectNoteRemote>>)
    const picker = mount(<SelectionToNoteBubble />)
    const { host, getRenderProps } = renderSurface({ enableSaveToNote: true, sourcePageId: "wiki/papers/source.md" })
    const range = document.createRange()
    range.selectNodeContents(host.querySelector('[data-testid="content"]')!)
    window.getSelection()!.addRange(range)
    act(() => document.dispatchEvent(new MouseEvent("mouseup")))
    await flush()
    expect(picker.host.querySelector("button")).toBeNull()
    act(() => getRenderProps().onHtmlSelectionChange(SELECTION))
    expect(host.querySelectorAll('[role="toolbar"]')).toHaveLength(1)
    expect(host.textContent).toContain("Save to note")
    act(() => findBubbleButton(host, "Save to note").click())
    await flush()
    expect(host.querySelector('[role="toolbar"]')).toBeNull()
    expect(picker.host.textContent).toContain("Research")
    expect(createProjectNoteRemote).not.toHaveBeenCalled()
    act(() => findButton(picker.host, "Save").click())
    await flush()
    expect(createProjectNoteRemote).toHaveBeenCalledWith("project-1", { title: "hello world", content: "hello world", sources: ["paper:wiki/papers/source.md"] })
    expect(askRemoteMock).not.toHaveBeenCalled()
  })
  it("renders children and stays bubble-free with no selection", () => {
    const { host } = renderSurface()
    expect(host.textContent).toContain("paper content")
    expect(host.querySelector('[role="toolbar"]')).toBeNull()
  })

  it("shows the selection bubble once a selection is reported", () => {
    const { host, getRenderProps } = renderSurface()
    act(() => getRenderProps().onHtmlSelectionChange(SELECTION))
    expect(host.querySelector('[role="toolbar"]')).not.toBeNull()
    expect(host.textContent).toContain("Ask")
    expect(host.textContent).toContain("Capture idea")
  })

  it("hides the Highlight action by default, shows it and forwards clicks when enableHighlight is set", () => {
    const onHighlight = vi.fn()
    const { host, getRenderProps } = renderSurface({ enableHighlight: true, onHighlight })
    act(() => getRenderProps().onHtmlSelectionChange(SELECTION))
    expect(host.textContent).toContain("Highlight")

    act(() => findBubbleButton(host, "Highlight").dispatchEvent(new MouseEvent("click", { bubbles: true })))
    expect(onHighlight).toHaveBeenCalledWith(SELECTION)
    // Clicking Highlight snapshots + clears the live selection — the bubble
    // must disappear immediately (same "clearSelection" semantics ReaderView
    // relied on before extraction).
    expect(host.querySelector('[role="toolbar"]')).toBeNull()
  })

  it("without enableHighlight, the bubble never shows a Highlight action", () => {
    const { host, getRenderProps } = renderSurface()
    act(() => getRenderProps().onHtmlSelectionChange(SELECTION))
    expect(host.textContent).not.toContain("Highlight")
  })



  it("Capture opens the inline card with the selected passage", () => {
    const { host, getRenderProps } = renderSurface()
    act(() => getRenderProps().onHtmlSelectionChange(SELECTION))
    act(() => findBubbleButton(host, "Capture idea").dispatchEvent(new MouseEvent("click", { bubbles: true })))

    expect(host.querySelector('[role="dialog"]')).not.toBeNull()
    expect(host.textContent).toContain("hello world")
    // Opening the card clears the live selection immediately (bubble gone).
    expect(host.querySelector('[role="toolbar"]')).toBeNull()
  })

  it("typing in the capture textarea (which collapses the native selection) does not dismiss the card", () => {
    const { host, getRenderProps } = renderSurface()
    act(() => getRenderProps().onHtmlSelectionChange(SELECTION))
    act(() => findBubbleButton(host, "Capture idea").dispatchEvent(new MouseEvent("click", { bubbles: true })))
    expect(host.querySelector('[role="dialog"]')).not.toBeNull()

    // The browser's selectionchange fires with null once the textarea steals
    // focus — captureState must be immune to this (snapshotted at open-time).
    act(() => getRenderProps().onHtmlSelectionChange(null))
    expect(host.querySelector('[role="dialog"]')).not.toBeNull()
    expect(host.textContent).toContain("hello world")
  })

  it("saving a captured idea calls captureIdeaAsNote with sourcePageId threaded through and shows the confirmation link", async () => {
    captureIdeaAsNoteMock.mockResolvedValue({ changesetId: "cs1", path: "wiki/notes/hello-world.md" })

    const { host, getRenderProps } = renderSurface({ sourcePageId: "wiki/papers/sparse-attn" })
    act(() => getRenderProps().onHtmlSelectionChange(SELECTION))
    act(() => findBubbleButton(host, "Capture idea").dispatchEvent(new MouseEvent("click", { bubbles: true })))

    act(() => findButton(host, "Save").dispatchEvent(new MouseEvent("click", { bubbles: true })))
    await flush()

    expect(captureIdeaAsNoteMock).toHaveBeenCalledTimes(1)
    const input = captureIdeaAsNoteMock.mock.calls[0][0]
    expect(input.sourcePageId).toBe("wiki/papers/sparse-attn")
    expect(input.selection).toBe("hello world")
    expect(input.paperKey).toBe("arxiv:2401.00001")

    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(host.textContent).toContain("Idea captured.")
    expect(host.textContent).toContain("View note")
  })

  it("surfaces a capture save error inline instead of failing silently", async () => {
    captureIdeaAsNoteMock.mockRejectedValue(new Error("changeset conflict: index.md changed"))

    const { host, getRenderProps } = renderSurface()
    act(() => getRenderProps().onHtmlSelectionChange(SELECTION))
    act(() => findBubbleButton(host, "Capture idea").dispatchEvent(new MouseEvent("click", { bubbles: true })))
    act(() => findButton(host, "Save").dispatchEvent(new MouseEvent("click", { bubbles: true })))
    await flush()

    expect(host.querySelector('[role="dialog"]')).not.toBeNull()
    expect(host.textContent).toContain("changeset conflict: index.md changed")
  })

  it("dismisses SelectionBubble when document receives scispark-dismiss-selection", () => {
    const { host, getRenderProps } = renderSurface()
    act(() => getRenderProps().onHtmlSelectionChange(SELECTION))
    expect(host.querySelector('[role="toolbar"]')).not.toBeNull()

    act(() => {
      document.dispatchEvent(new CustomEvent("scispark-dismiss-selection"))
    })
    expect(host.querySelector('[role="toolbar"]')).toBeNull()
  })

  it("renders the Idea captured toast with semantic tokens, close button, and auto-dismiss timer", async () => {
    captureIdeaAsNoteMock.mockResolvedValue({ changesetId: "cs2", path: "wiki/notes/toast-test.md" })

    const { host, getRenderProps } = renderSurface()
    act(() => getRenderProps().onHtmlSelectionChange(SELECTION))
    act(() => findBubbleButton(host, "Capture idea").click())
    act(() => findButton(host, "Save").click())
    await flush()

    const toast = host.querySelector<HTMLElement>('[role="status"]')
    expect(toast).not.toBeNull()
    expect(toast?.className).toContain("bg-light-surface")
    expect(toast?.className).toContain("text-espresso")
    expect(toast?.className).not.toContain("bg-espresso")
    expect(toast?.className).not.toContain("text-white")

    // Close button immediately dismisses the toast.
    const closeBtn = toast?.querySelector<HTMLButtonElement>('button[aria-label="Dismiss notice"]')
    expect(closeBtn).not.toBeNull()
    act(() => {
      closeBtn!.click()
    })
    expect(host.querySelector('[role="status"]')).toBeNull()
  })

  it("auto-dismisses the Idea captured toast after timeout and cleans up timer on unmount", async () => {
    vi.useFakeTimers()
    try {
      captureIdeaAsNoteMock.mockResolvedValue({ changesetId: "cs3", path: "wiki/notes/auto-dismiss.md" })

      const { host, getRenderProps } = renderSurface()
      act(() => getRenderProps().onHtmlSelectionChange(SELECTION))
      act(() => findBubbleButton(host, "Capture idea").click())
      await act(async () => {
        findButton(host, "Save").click()
        await Promise.resolve()
      })

      expect(host.querySelector('[role="status"]')).not.toBeNull()
      act(() => {
        vi.advanceTimersByTime(6000)
      })
      expect(host.querySelector('[role="status"]')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

})
