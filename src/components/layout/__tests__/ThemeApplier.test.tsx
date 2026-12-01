// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import ThemeApplier, { THEME_CHANGED_EVENT } from "../ThemeApplier"
import { ThemeToggle } from "../ThemeToggle"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function installMatchMedia(initialDark = false) {
  const listeners = new Set<() => void>()
  const media = {
    matches: initialDark,
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  }
  vi.stubGlobal("matchMedia", vi.fn(() => media))
  return {
    setDark(next: boolean) {
      media.matches = next
      listeners.forEach((fn) => fn())
    },
  }
}

describe("ThemeApplier & ThemeToggle transient-error safety", () => {
  beforeEach(() => {
    delete document.documentElement.dataset.theme
    localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("never clobbers localStorage scispark-theme to system on HTTP 500 or network error", async () => {
    installMatchMedia(false)
    localStorage.setItem("scispark-theme", "dark")
    document.documentElement.dataset.theme = "dark"

    // Transient HTTP 500 from /api/settings
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response("error", { status: 500 })))
    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      await act(async () => root.render(<><ThemeApplier /><ThemeToggle /></>))
      expect(localStorage.getItem("scispark-theme")).toBe("dark")
      expect(document.documentElement.dataset.theme).toBe("dark")
      const btn = host.querySelector("button") as HTMLButtonElement
      expect(btn.getAttribute("aria-label")).toBe("Switch to light mode")
    } finally {
      act(() => root.unmount())
      host.remove()
    }

    // Transient network throw from /api/settings
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")))
    const host2 = document.createElement("div")
    document.body.appendChild(host2)
    const root2 = createRoot(host2)
    try {
      await act(async () => root2.render(<><ThemeApplier /><ThemeToggle /></>))
      expect(localStorage.getItem("scispark-theme")).toBe("dark")
      expect(document.documentElement.dataset.theme).toBe("dark")
    } finally {
      act(() => root2.unmount())
      host2.remove()
    }
  })

  it("applies server theme on success and dispatches scispark-theme-changed on OS flip in system mode", async () => {
    const mq = installMatchMedia(false)
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({ ui: { theme: "system" } })))
    const events: string[] = []
    const onChanged = (event: Event) => {
      events.push(String((event as CustomEvent<{ theme?: string }>).detail?.theme ?? ""))
    }
    window.addEventListener(THEME_CHANGED_EVENT, onChanged)

    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      await act(async () => root.render(<><ThemeApplier /><ThemeToggle /></>))
      expect(localStorage.getItem("scispark-theme")).toBe("system")
      expect(document.documentElement.dataset.theme).toBeUndefined()

      await act(async () => mq.setDark(true))
      expect(document.documentElement.dataset.theme).toBe("dark")
      const btn = host.querySelector("button") as HTMLButtonElement
      expect(btn.getAttribute("aria-label")).toBe("Switch to light mode")
      expect(events).toContain("system")
    } finally {
      window.removeEventListener(THEME_CHANGED_EVENT, onChanged)
      act(() => root.unmount())
      host.remove()
    }
  })
})
