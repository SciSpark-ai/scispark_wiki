// @vitest-environment jsdom
import { act, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { describe, expect, it, vi } from "vitest"
import { useModalFocus } from "../useModalFocus"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe("useModalFocus", () => {
  it("contains keyboard focus, makes the background inert, and restores focus on Escape", async () => {
    function Harness() {
      const [open, setOpen] = useState(false)
      const panel = useRef<HTMLDivElement>(null)
      useModalFocus(panel, open, () => setOpen(false))
      return <><button onClick={() => setOpen(true)}>Open</button><input aria-label="Background" />
        {open && <div ref={panel} role="dialog" tabIndex={-1}><button>First</button><button>Last</button></div>}</>
    }
    const host = document.createElement("div"); document.body.append(host)
    const root = createRoot(host)
    await act(async () => root.render(<Harness />))
    const trigger = host.querySelector("button")!
    trigger.focus()
    await act(async () => trigger.click())
    const panel = host.querySelector('[role="dialog"]') as HTMLElement
    const [first, last] = [...panel.querySelectorAll("button")]
    expect(document.activeElement).toBe(panel)
    expect(trigger.hasAttribute("inert")).toBe(true)
    act(() => panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true })))
    expect(document.activeElement).toBe(last)
    act(() => last.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })))
    expect(document.activeElement).toBe(first)
    act(() => host.querySelector("input")!.focus())
    expect(panel.contains(document.activeElement)).toBe(true)
    act(() => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })))
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(trigger.hasAttribute("inert")).toBe(false)
    expect(document.activeElement).toBe(trigger)
    act(() => root.unmount()); host.remove()
  })

  it("includes <summary> in focusable Tab order and skips hidden controls inside closed <details>", async () => {
    function Harness() {
      const panel = useRef<HTMLDivElement>(null)
      useModalFocus(panel, true, () => {})
      return (
        <div ref={panel} role="dialog" tabIndex={-1}>
          <button>First</button>
          <details>
            <summary>Advanced</summary>
            <button>Hidden inside closed details</button>
          </details>
        </div>
      )
    }
    const host = document.createElement("div"); document.body.append(host)
    const root = createRoot(host)
    try {
      await act(async () => root.render(<Harness />))
      const panel = host.querySelector('[role="dialog"]') as HTMLElement
      const summary = panel.querySelector("summary") as HTMLElement
      const first = panel.querySelector("button") as HTMLButtonElement
      const summaryFocus = vi.spyOn(summary, "focus")

      // Shift+Tab from panel wraps to <summary> (NOT the hidden button inside closed <details>)
      act(() => panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true })))
      expect(summaryFocus).toHaveBeenCalledTimes(1)

      // Forward Tab when activeElement is <summary> wraps back to First
      Object.defineProperty(document, "activeElement", { configurable: true, get: () => summary })
      try {
        act(() => summary.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })))
      } finally {
        delete (document as unknown as { activeElement?: unknown }).activeElement
      }
      expect(document.activeElement).toBe(first)
    } finally {
      act(() => root.unmount()); host.remove()
    }
  })

  it("does not close the modal on Escape inside a non-empty search input, then closes once cleared", async () => {
    function Harness() {
      const [open, setOpen] = useState(true)
      const panel = useRef<HTMLDivElement>(null)
      useModalFocus(panel, open, () => setOpen(false))
      return open ? (
        <div ref={panel} role="dialog" tabIndex={-1}>
          <input type="search" aria-label="Filter fields" defaultValue="neuroscience" />
        </div>
      ) : null
    }
    const host = document.createElement("div"); document.body.append(host)
    const root = createRoot(host)
    try {
      await act(async () => root.render(<Harness />))
      const search = host.querySelector('input[type="search"]') as HTMLInputElement
      search.focus()

      // First Escape while non-empty: modal stays open and event is NOT prevented
      const ev1 = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      act(() => { search.dispatchEvent(ev1) })
      expect(ev1.defaultPrevented).toBe(false)
      expect(host.querySelector('[role="dialog"]')).not.toBeNull()

      // Once cleared, Escape closes the modal
      search.value = ""
      const ev2 = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      act(() => { search.dispatchEvent(ev2) })
      expect(ev2.defaultPrevented).toBe(true)
      expect(host.querySelector('[role="dialog"]')).toBeNull()
    } finally {
      act(() => root.unmount()); host.remove()
    }
  })

  it("preserves inert and body scroll-lock across stacked modals (both LIFO and out-of-order close)", async () => {
    document.body.style.overflow = "auto"

    function Harness({ openA, openB, onCloseA, onCloseB }: { openA: boolean; openB: boolean; onCloseA: () => void; onCloseB: () => void }) {
      const refA = useRef<HTMLDivElement>(null)
      const refB = useRef<HTMLDivElement>(null)
      useModalFocus(refA, openA, onCloseA)
      useModalFocus(refB, openB, onCloseB)
      return (
        <>
          <main id="app-bg"><button>Bg</button></main>
          <div id="always-inert" inert={true} />
          {openA && <div ref={refA} id="modal-a" role="dialog" tabIndex={-1}><button>In A</button></div>}
          {openB && <div ref={refB} id="modal-b" role="dialog" tabIndex={-1}><button>In B</button></div>}
        </>
      )
    }

    const host = document.createElement("div"); document.body.append(host)
    const root = createRoot(host)
    const onCloseA = vi.fn()
    const onCloseB = vi.fn()
    try {
      await act(async () => root.render(<Harness openA={false} openB={false} onCloseA={onCloseA} onCloseB={onCloseB} />))
      const bg = host.querySelector("#app-bg") as HTMLElement
      const preInert = host.querySelector("#always-inert") as HTMLElement

      // Open Modal A, then Modal B on top
      await act(async () => root.render(<Harness openA={true} openB={false} onCloseA={onCloseA} onCloseB={onCloseB} />))
      expect(bg.hasAttribute("inert")).toBe(true)
      expect(document.body.style.overflow).toBe("hidden")

      await act(async () => root.render(<Harness openA={true} openB={true} onCloseA={onCloseA} onCloseB={onCloseB} />))
      expect(bg.hasAttribute("inert")).toBe(true)
      expect(document.body.style.overflow).toBe("hidden")
      expect(host.querySelector("#modal-a")!.hasAttribute("inert")).toBe(true)

      // Escape only closes the topmost modal (Modal B), leaving Modal A open
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
      })
      expect(onCloseB).toHaveBeenCalledTimes(1)
      expect(onCloseA).not.toHaveBeenCalled()

      await act(async () => root.render(<Harness openA={true} openB={false} onCloseA={onCloseA} onCloseB={onCloseB} />))
      expect(host.querySelector("#modal-b")).toBeNull()
      expect(host.querySelector("#modal-a")).not.toBeNull()
      expect(host.querySelector("#modal-a")!.hasAttribute("inert")).toBe(false)
      expect(bg.hasAttribute("inert")).toBe(true)
      expect(document.body.style.overflow).toBe("hidden")

      // Re-open Modal B and close Modal A FIRST (out-of-order close)
      await act(async () => root.render(<Harness openA={true} openB={true} onCloseA={onCloseA} onCloseB={onCloseB} />))
      await act(async () => root.render(<Harness openA={false} openB={true} onCloseA={onCloseA} onCloseB={onCloseB} />))
      expect(host.querySelector("#modal-a")).toBeNull()
      expect(host.querySelector("#modal-b")).not.toBeNull()
      // Background must stay inert and scroll-locked while Modal B is still open
      expect(bg.hasAttribute("inert")).toBe(true)
      expect(document.body.style.overflow).toBe("hidden")

      // Closing Modal B finally releases inert and restores original body overflow
      await act(async () => root.render(<Harness openA={false} openB={false} onCloseA={onCloseA} onCloseB={onCloseB} />))
      expect(bg.hasAttribute("inert")).toBe(false)
      expect(preInert.hasAttribute("inert")).toBe(true)
      expect(document.body.style.overflow).toBe("auto")
    } finally {
      document.body.style.overflow = ""
      act(() => root.unmount()); host.remove()
    }
  })
})
