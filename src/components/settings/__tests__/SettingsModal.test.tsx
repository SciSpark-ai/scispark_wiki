// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from "vitest"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { useUIStore } from "@/stores/ui-store"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const route = { pathname: "/" }
vi.mock("next/navigation", () => ({
  usePathname: () => route.pathname,
}))

// The hosted cards fetch on mount — stub network so mounting is inert.
vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })))

import SettingsModal from "../SettingsModal"

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  useUIStore.getState().closeSettingsModal()
  route.pathname = "/"
  document.body.innerHTML = ""
})

function mount() {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const root = createRoot(host)
  roots.push(root)
  act(() => root.render(<SettingsModal />))
  return { host, root }
}

describe("SettingsModal", () => {
  it("renders nothing when closed", () => {
    act(() => useUIStore.getState().closeSettingsModal())
    const { host } = mount()
    expect(host.querySelector('[role="dialog"]')).toBeNull()
  })

  it("opens on the requested section, sets aria-current on active nav button, and lists sections", () => {
    act(() => useUIStore.getState().openSettingsModal("appearance"))
    const { host } = mount()
    expect(host.querySelector('[role="dialog"]')).not.toBeNull()
    for (const label of ["Connect your AI", "Spend & budget", "Companion", "Appearance", "Trending fields"]) {
      expect(host.textContent).toContain(label)
    }
    expect(host.textContent).toContain("Theme")
    const navButtons = Array.from(host.querySelectorAll("nav button"))
    const current = navButtons.filter((b) => b.getAttribute("aria-current") === "page")
    expect(current).toHaveLength(1)
    expect(current[0].textContent).toBe("Appearance")
  })

  it("closes via Escape", () => {
    act(() => useUIStore.getState().openSettingsModal("ai"))
    mount()
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    })
    expect(useUIStore.getState().settingsModalSection).toBeNull()
  })

  it("closes automatically when navigating to a different route", () => {
    route.pathname = "/"
    act(() => useUIStore.getState().openSettingsModal("ai"))
    const { root } = mount()
    expect(useUIStore.getState().settingsModalSection).toBe("ai")

    route.pathname = "/wiki"
    act(() => root.render(<SettingsModal />))
    expect(useUIStore.getState().settingsModalSection).toBeNull()
  })

  it("stays open across the /settings -> / redirect handoff", async () => {
    route.pathname = "/settings"
    act(() => useUIStore.getState().openSettingsModal("appearance"))
    const { root } = mount()

    route.pathname = "/"
    await act(async () => root.render(<SettingsModal />))
    expect(useUIStore.getState().settingsModalSection).toBe("appearance")
  })
})
