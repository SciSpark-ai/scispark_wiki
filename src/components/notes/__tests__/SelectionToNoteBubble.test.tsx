// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SELECTION_NOTE_REQUEST } from "../selection-note-request"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { listProjectsMock, createProjectNoteMock } = vi.hoisted(() => ({
  listProjectsMock: vi.fn(),
  createProjectNoteMock: vi.fn(),
}))

vi.mock("@/lib/projects/client", () => ({
  listProjectsRemote: listProjectsMock,
  createProjectNoteRemote: createProjectNoteMock,
}))

import { SelectionToNoteBubble } from "../SelectionToNoteBubble"

let roots: Root[] = []

function mount() {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const root = createRoot(host)
  roots.push(root)
  return { host, root }
}

function openBubble(text = "Important passage") {
  document.dispatchEvent(new CustomEvent(SELECTION_NOTE_REQUEST, {
    detail: { text, top: 120, left: 120, kind: "paper", refId: "wiki/papers/p1" },
  }))
}

beforeEach(() => {
  listProjectsMock.mockReset().mockResolvedValue([{ id: "p1", title: "First Project" }])
  createProjectNoteMock.mockReset().mockResolvedValue({ ok: true })
})

afterEach(() => {
  for (const root of roots) act(() => root.unmount())
  roots = []
  document.body.innerHTML = ""
  vi.useRealTimers()
})

describe("SelectionToNoteBubble", () => {
  it("refreshes the project list whenever the bubble opens so newly created projects appear immediately", async () => {
    const { host, root } = mount()
    await act(async () => root.render(<SelectionToNoteBubble />))
    expect(listProjectsMock).not.toHaveBeenCalled()

    await act(async () => { openBubble("First quote") })
    expect(host.textContent).toContain("First Project")

    // Dismiss via Escape
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    })
    expect(host.querySelector("[data-selection-bubble]")).toBeNull()

    // New project created in the meantime -> reopening fetches fresh projects
    listProjectsMock.mockResolvedValueOnce([
      { id: "p1", title: "First Project" },
      { id: "p2", title: "Brand New Project" },
    ])
    await act(async () => { openBubble("Second quote") })
    expect(host.textContent).toContain("Brand New Project")
    expect(listProjectsMock).toHaveBeenCalledTimes(2)
  })

  it("renders below modals (z-40), uses semantic tokens on save/error, and cleans up confirmation timers on unmount", async () => {
    vi.useFakeTimers()
    createProjectNoteMock.mockRejectedValueOnce(new Error("Note save failed")).mockResolvedValueOnce({ ok: true })
    const { host, root } = mount()
    await act(async () => root.render(<SelectionToNoteBubble />))
    await act(async () => { openBubble("Saved excerpt") })

    const bubble = host.querySelector<HTMLElement>("[data-selection-bubble]")!
    expect(bubble.className).toContain("z-40")
    expect(bubble.style.zIndex).toBe("")

    // Error state uses semantic token (no text-red-*)
    const saveButton = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Save")!
    await act(async () => { saveButton.click() })
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Note save failed")
    expect(host.innerHTML).not.toMatch(/text-red-|text-emerald-/)

    // Success state uses semantic token (no text-emerald-*) and clears cleanly on unmount
    await act(async () => { saveButton.click() })
    expect(host.textContent).toContain("Saved to First Project")
    expect(host.innerHTML).not.toMatch(/text-emerald-/)

    act(() => root.unmount())
    roots = []
    // Advancing past the 1100ms confirm timer must not throw after unmount.
    expect(() => vi.advanceTimersByTime(2000)).not.toThrow()
  })
})
