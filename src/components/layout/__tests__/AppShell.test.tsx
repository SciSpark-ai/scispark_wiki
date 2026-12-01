// @vitest-environment jsdom
import { act, useEffect, useState, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { describe, expect, it, vi } from "vitest"

const route = vi.hoisted(() => ({ pathname: "/chat" }))
vi.mock("next/navigation", () => ({ usePathname: () => route.pathname }))
vi.mock("@/stores/ui-store", () => ({ useUIStore: (select: (state: object) => unknown) => select({ desktopSidebarOpen: true }) }))
vi.mock("../Sidebar", () => ({ Sidebar: () => null }))
vi.mock("../MobileNav", () => ({ MobileNav: () => null }))
vi.mock("../ThemeApplier", () => ({ default: () => null }))
vi.mock("../NavHistoryTracker", () => ({ default: () => null }))
vi.mock("../UserIdentityHydrator", () => ({ UserIdentityHydrator: () => null }))
vi.mock("../ProfileGate", () => ({ ProfileGate: ({ children }: { children: ReactNode }) => children }))
vi.mock("@/components/notes/SelectionToNoteBubble", () => ({ SelectionToNoteBubble: () => null }))
vi.mock("@/components/companion/CompanionMascot", () => ({ CompanionMascot: () => <div data-testid="companion-mascot" /> }))
vi.mock("@/components/settings/SettingsModal", () => ({ default: () => null }))

import { AppShell } from "../AppShell"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe("App Router page ownership", () => {
  it.each([["/chat", "/chat/chat_fixture"], ["/trending", "/paper/fixture"], ["/onboarding", "/setup"]])(
    "does not remount destination content when pathname catches up: %s -> %s",
    async (from, to) => {
      const mounts = vi.fn()
      function DestinationPage() {
        const [draft, setDraft] = useState(false)
        useEffect(() => { mounts() }, [])
        return <button onClick={() => setDraft(true)}>{draft ? "Unsaved input" : "Empty"}</button>
      }
      const container = document.createElement("div")
      const root = createRoot(container)
      try {
        // Next can replace children before usePathname updates. The shell must
        // not give those same destination children a new key on that update.
        route.pathname = from
        await act(async () => root.render(<AppShell><DestinationPage /></AppShell>))
        await act(async () => container.querySelector("button")!.click())
        route.pathname = to
        await act(async () => root.render(<AppShell><DestinationPage /></AppShell>))
        expect(container.textContent).toContain("Unsaved input")
        expect(mounts).toHaveBeenCalledTimes(1)
      } finally {
        await act(async () => root.unmount())
      }
    },
  )

  it.each(["/setup", "/onboarding", "/chat", "/chat/chat_1", "/papers"])(
    "hides CompanionMascot on %s",
    async (pathname) => {
      const container = document.createElement("div")
      const root = createRoot(container)
      try {
        route.pathname = pathname
        await act(async () => root.render(<AppShell><p>Page</p></AppShell>))
        expect(container.querySelector('[data-testid="companion-mascot"]')).toBeNull()
      } finally {
        await act(async () => root.unmount())
      }
    },
  )

  it.each(["/", "/wiki", "/paper/abc"])(
    "renders CompanionMascot on %s",
    async (pathname) => {
      const container = document.createElement("div")
      const root = createRoot(container)
      try {
        route.pathname = pathname
        await act(async () => root.render(<AppShell><p>Page</p></AppShell>))
        expect(container.querySelector('[data-testid="companion-mascot"]')).not.toBeNull()
      } finally {
        await act(async () => root.unmount())
      }
    },
  )
})
