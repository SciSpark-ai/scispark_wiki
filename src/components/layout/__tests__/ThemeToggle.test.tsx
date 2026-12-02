// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { beforeEach, describe, expect, it, vi } from "vitest"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { applyThemeMock, loadUiSettingsMock, saveUiSettingsMock } = vi.hoisted(() => ({
  applyThemeMock: vi.fn(),
  loadUiSettingsMock: vi.fn(),
  saveUiSettingsMock: vi.fn(),
}))

vi.mock("@/lib/ui/settings-client", () => ({
  loadUiSettingsRemote: loadUiSettingsMock,
  saveUiSettingsRemote: saveUiSettingsMock,
  applyTheme: applyThemeMock,
}))

import { THEME_CHANGED_EVENT, ThemeToggle } from "../ThemeToggle"

function mount(): { host: HTMLDivElement; root: Root } {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const root = createRoot(host)
  return { host, root }
}

describe("ThemeToggle", () => {
  beforeEach(() => {
    delete document.documentElement.dataset.theme
    localStorage.clear()
    loadUiSettingsMock.mockReset().mockResolvedValue({ theme: "light" })
    saveUiSettingsMock.mockReset().mockResolvedValue(undefined)
    applyThemeMock.mockReset().mockImplementation((mode: string) => {
      if (mode === "dark") document.documentElement.dataset.theme = "dark"
      else delete document.documentElement.dataset.theme
    })
  })

  it("switches the live theme and persists the explicit choice", async () => {
    const { host, root } = mount()
    await act(async () => root.render(<ThemeToggle />))

    const button = host.querySelector("button") as HTMLButtonElement
    expect(button.getAttribute("aria-label")).toBe("Switch to dark mode")

    await act(async () => button.click())

    expect(document.documentElement.dataset.theme).toBe("dark")
    expect(saveUiSettingsMock).toHaveBeenCalledWith({ theme: "dark" })
    expect(button.getAttribute("aria-label")).toBe("Switch to light mode")

    act(() => root.unmount())
    host.remove()
  })

  it("syncs theme state across multiple ThemeToggle instances and Settings events", async () => {
    const first = mount()
    const second = mount()
    try {
      await act(async () => {
        first.root.render(<ThemeToggle />)
        second.root.render(<ThemeToggle />)
      })

      const btn1 = first.host.querySelector("button") as HTMLButtonElement
      const btn2 = second.host.querySelector("button") as HTMLButtonElement
      expect(btn1.getAttribute("aria-label")).toBe("Switch to dark mode")
      expect(btn2.getAttribute("aria-label")).toBe("Switch to dark mode")

      // Clicking toggle #1 syncs toggle #2 via scispark-theme-changed
      await act(async () => btn1.click())
      expect(btn1.getAttribute("aria-label")).toBe("Switch to light mode")
      expect(btn2.getAttribute("aria-label")).toBe("Switch to light mode")
      expect(btn2.getAttribute("data-theme-mode")).toBe("dark")

      // Settings / external caller dispatching scispark-theme-changed updates both
      delete document.documentElement.dataset.theme
      await act(async () => {
        window.dispatchEvent(new CustomEvent(THEME_CHANGED_EVENT, { detail: { theme: "light" } }))
      })
      expect(btn1.getAttribute("aria-label")).toBe("Switch to dark mode")
      expect(btn2.getAttribute("aria-label")).toBe("Switch to dark mode")
      expect(btn1.getAttribute("data-theme-mode")).toBe("light")
    } finally {
      act(() => {
        first.root.unmount()
        second.root.unmount()
      })
      first.host.remove()
      second.host.remove()
    }
  })

  it("does not clobber localStorage or DOM theme when remote load fails transiently", async () => {
    localStorage.setItem("scispark-theme", "dark")
    document.documentElement.dataset.theme = "dark"
    loadUiSettingsMock.mockRejectedValueOnce(new Error("offline"))

    const { host, root } = mount()
    try {
      await act(async () => root.render(<ThemeToggle />))
      const button = host.querySelector("button") as HTMLButtonElement
      expect(applyThemeMock).not.toHaveBeenCalled()
      expect(localStorage.getItem("scispark-theme")).toBe("dark")
      expect(document.documentElement.dataset.theme).toBe("dark")
      expect(button.getAttribute("aria-label")).toBe("Switch to light mode")
      expect(button.getAttribute("data-theme-mode")).toBe("dark")
    } finally {
      act(() => root.unmount())
      host.remove()
    }
  })
})
