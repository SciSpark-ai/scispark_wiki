// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { createRoot } from "react-dom/client"
import { act } from "react"

const routeState = vi.hoisted(() => ({ pathname: "/" }))
vi.mock("@/lib/extensions/client", () => ({ listToolsRemote: async () => ({ tools: [] }), toolHref: () => "/chat" }))
vi.mock("next/navigation", () => ({ usePathname: () => routeState.pathname }))
vi.mock("@/lib/vault/get-vault", () => ({ getOpenVault: async () => ({}) }))
vi.mock("@/lib/wiki/review-queue", () => ({ reviewCount: async () => 2 }))

const listSessionsMock = vi.fn(async (vault: unknown) => {
  void vault
  return [] as Array<{ id: string; title: string; createdAt?: string }>
})
vi.mock("@/lib/chat/session", () => ({
  listSessions: (vault: unknown) => listSessionsMock(vault),
}))

import { Sidebar } from "../Sidebar"
import { MobileNav } from "../MobileNav"
import { useUIStore } from "@/stores/ui-store"
import { useUserStore } from "@/stores/user-store"

const html = () => renderToStaticMarkup(<Sidebar collapsed={false} />)

describe("Sidebar nav map (SP1)", () => {
  it("shows the grouped real-surface map", () => {
    const out = html()
    for (const label of ["Discover", "Knowledge", "Tools", "Home", "Sparky", "Wiki", "Graph", "Projects", "History"]) {
      expect(out, label).toContain(label)
    }
    for (const href of ["/wiki", "/viz", "/tools", "/chat", "/projects", "/history"]) {
      expect(out, href).toContain(`href="${href}"`)
    }
    expect(out.match(/>Tools</g)).toHaveLength(1)
    expect(out).not.toContain('href="/papers"')
    expect(out).not.toContain('href="/trending"')
    expect(out).not.toContain('href="/spark"')
  })
  it("drops the fork-era items and settings from the rail", () => {
    const out = html()
    expect(out).not.toContain("New Chat")
    expect(out).not.toContain("Library")
    expect(out).not.toContain("Recent Chats")
    expect(out).not.toContain('href="/settings"')
    expect(out).not.toContain("Dashboard")
  })
})

describe("Sidebar recent chats (SP5 Task 10)", () => {
  async function renderMounted() {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(<Sidebar collapsed={false} />)
    })
    await act(async () => {})
    return { container, root }
  }

  it("renders the most recent sessions newest-first, each linking to its session", async () => {
    listSessionsMock.mockResolvedValueOnce([
      { id: "chat_2", title: "Second question about diffusion models" },
      { id: "chat_1", title: "First question about transformers" },
    ])

    const { container, root } = await renderMounted()

    const html = container.innerHTML
    const idx2 = html.indexOf('href="/chat/chat_2"')
    const idx1 = html.indexOf('href="/chat/chat_1"')
    expect(idx2).toBeGreaterThan(-1)
    expect(idx1).toBeGreaterThan(-1)
    expect(idx2).toBeLessThan(idx1)
    // Saved conversations are shortcuts within History, not tool children.
    expect(html.indexOf('href="/history"')).toBeLessThan(idx2)
    expect(html).toContain("Second question about diffusion models")
    expect(html).toContain("First question about transformers")

    act(() => root.unmount())
    container.remove()
  })

  it("renders nothing extra when there are no sessions", async () => {
    listSessionsMock.mockResolvedValueOnce([])

    const { container, root } = await renderMounted()

    expect(container.innerHTML).not.toContain("/chat/chat_")

    act(() => root.unmount())
    container.remove()
  })

  it("distinguishes repeated titles with visible creation times", async () => {
    listSessionsMock.mockResolvedValueOnce([
      { id: "chat_2", title: "The same long question…", createdAt: "2026-09-29T07:50:00Z" },
      { id: "chat_1", title: "The same long question…", createdAt: "2026-09-29T07:49:00Z" },
    ])
    const { container, root } = await renderMounted()
    const times = [...container.querySelectorAll("time")]
    expect(times).toHaveLength(2)
    expect(times[0].textContent).not.toEqual(times[1].textContent)
    expect(times[0].dateTime).toBe("2026-09-29T07:50:00Z")
    act(() => root.unmount()); container.remove()
  })

  it("does not render mock/hardcoded chat data — only what listSessions returns", async () => {
    listSessionsMock.mockResolvedValueOnce([{ id: "chat_9", title: "A real vault session" }])

    const { container, root } = await renderMounted()

    const html = container.innerHTML
    expect(html).toContain("A real vault session")
    expect(html).not.toContain("Compare treatments")
    expect(html).not.toContain("Summarize RCT")
    expect(html).not.toContain("No conversations yet")

    act(() => root.unmount())
    container.remove()
  })
})

it("closes the mobile drawer on destination selection and omits desktop header controls", async () => {
  const listeners = new Set<() => void>()
  const media = { matches: false, addEventListener: (_: string, listener: () => void) => listeners.add(listener), removeEventListener: (_: string, listener: () => void) => listeners.delete(listener) }
  vi.stubGlobal("matchMedia", vi.fn(() => media))
  const host = document.createElement("div"); document.body.append(host)
  const root = createRoot(host)
  await act(async () => root.render(<MobileNav />))
  await act(async () => (host.querySelector('[aria-label="Open menu"]') as HTMLButtonElement).click())
  const dialog = host.querySelector('[role="dialog"]')!
  expect(dialog.querySelector('[aria-label="Close menu"]')).not.toBeNull()
  expect(dialog.querySelector('[aria-label="Close sidebar"]')).toBeNull()
  expect(dialog.querySelector('[aria-label="Switch to dark mode"]')).toBeNull()
  const link = dialog.querySelector('a[href="/"]') as HTMLAnchorElement
  link.addEventListener("click", (event) => event.preventDefault())
  await act(async () => link.click())
  expect(useUIStore.getState().sidebarOpen).toBe(false)
  await act(async () => (host.querySelector('[aria-label="Open menu"]') as HTMLButtonElement).click())
  await act(async () => { media.matches = true; listeners.forEach((listener) => listener()) })
  expect(useUIStore.getState().sidebarOpen).toBe(false)
  expect(host.querySelector('[aria-label="Open menu"]')!.closest('[inert]')).toBeNull()
  act(() => root.unmount()); host.remove()
  expect(listeners.size).toBe(0)
  vi.unstubAllGlobals()
})

describe("Sidebar review-inbox badge (SP1)", () => {
  it("renders the review count badge on the Wiki nav item once loaded", async () => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(<Sidebar collapsed={false} />)
    })
    await act(async () => {})

    expect(container.innerHTML).toContain(">2<")

    act(() => {
      root.unmount()
    })
    container.remove()
  })
})

describe("Sidebar profile menu, tooltips, inert sections & MobileNav transition", () => {
  it("toggles profile menu on click and closes on Escape and outside click", async () => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    routeState.pathname = "/"
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => root.render(<Sidebar collapsed={false} />))
      const trigger = container.querySelector('[aria-label="Profile menu"]') as HTMLButtonElement
      expect(trigger.getAttribute("aria-expanded")).toBe("false")

      // Click toggles open
      await act(async () => trigger.click())
      expect(trigger.getAttribute("aria-expanded")).toBe("true")
      expect(container.textContent).toContain("Log out")

      // Second click toggles closed
      await act(async () => trigger.click())
      expect(trigger.getAttribute("aria-expanded")).toBe("false")
      expect(container.textContent).not.toContain("Log out")

      // Escape closes and returns focus to trigger
      await act(async () => trigger.click())
      expect(trigger.getAttribute("aria-expanded")).toBe("true")
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
      })
      expect(trigger.getAttribute("aria-expanded")).toBe("false")
      expect(document.activeElement).toBe(trigger)

      // Outside mousedown closes menu
      await act(async () => trigger.click())
      expect(trigger.getAttribute("aria-expanded")).toBe("true")
      await act(async () => {
        document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
      })
      expect(trigger.getAttribute("aria-expanded")).toBe("false")
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })

  it("adds title tooltips on collapsed rail links and marks hidden/disabled sections inert", async () => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    routeState.pathname = "/"
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => root.render(<Sidebar collapsed={true} />))
      const homeLink = container.querySelector('a[href="/"]') as HTMLAnchorElement
      const wikiLink = container.querySelector('a[href="/wiki"]') as HTMLAnchorElement
      expect(homeLink.getAttribute("title")).toBe("Home")
      expect(wikiLink.getAttribute("title")).toBe("Wiki")
      // Account menu and ThemeToggle are visually hidden when collapsed and must be inert
      expect(container.querySelector('[aria-label="Profile menu"]')!.closest("[inert]")).not.toBeNull()
      expect(container.querySelector('[aria-label^="Switch to"]')!.closest("[inert]")).not.toBeNull()
      expect(container.querySelector("nav")!.hasAttribute("inert")).toBe(false)

      // Expanded rail omits redundant link titles and restores interactive account menu
      await act(async () => root.render(<Sidebar collapsed={false} />))
      expect(container.querySelector('a[href="/"]')!.getAttribute("title")).toBeNull()
      expect(container.querySelector('[aria-label="Profile menu"]')!.closest("[inert]")).toBeNull()

      // Disabled first-run route marks nav and account menu inert
      routeState.pathname = "/setup"
      useUserStore.setState({ onboardingComplete: false })
      await act(async () => root.render(<Sidebar collapsed={false} />))
      expect(container.querySelector("nav")!.hasAttribute("inert")).toBe(true)
      expect(container.querySelector('[aria-label="Profile menu"]')!.closest("[inert]")).not.toBeNull()
    } finally {
      routeState.pathname = "/"
      act(() => root.unmount())
      container.remove()
    }
  })

  it("keeps MobileNav drawer visible and mounted through close transition, then hides cleanly", async () => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    vi.useFakeTimers()
    const media = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }
    vi.stubGlobal("matchMedia", vi.fn(() => media))
    const host = document.createElement("div")
    document.body.append(host)
    const root = createRoot(host)
    try {
      await act(async () => root.render(<MobileNav />))
      const dialog = host.querySelector('[role="dialog"]') as HTMLElement
      expect(dialog.className).toContain("invisible")
      expect(dialog.hasAttribute("inert")).toBe(true)
      expect(dialog.querySelector("aside")).toBeNull()

      // Open drawer
      await act(async () => (host.querySelector('[aria-label="Open menu"]') as HTMLButtonElement).click())
      expect(dialog.className).toContain("visible")
      expect(dialog.className).not.toContain("invisible")
      expect(dialog.hasAttribute("inert")).toBe(false)
      expect(dialog.querySelector("aside")).not.toBeNull()

      // Close drawer: immediately inert + translated out, but stays visible & mounted for animation
      await act(async () => (dialog.querySelector('[aria-label="Close menu"]') as HTMLButtonElement).click())
      expect(useUIStore.getState().sidebarOpen).toBe(false)
      expect(dialog.hasAttribute("inert")).toBe(true)
      expect(dialog.className).toContain("visible")
      expect(dialog.className).toContain("pointer-events-none")
      expect(dialog.querySelector("aside")).not.toBeNull()

      // After transition finishes (fallback timer), drawer becomes invisible and unmounts Sidebar
      await act(async () => { vi.advanceTimersByTime(320) })
      expect(dialog.className).toContain("invisible")
      expect(dialog.querySelector("aside")).toBeNull()
    } finally {
      act(() => root.unmount())
      useUIStore.setState({ sidebarOpen: false })
      host.remove()
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it("closes only the Profile menu first when pressing Escape inside MobileNav", async () => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const media = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }
    vi.stubGlobal("matchMedia", vi.fn(() => media))
    const host = document.createElement("div")
    document.body.append(host)
    const root = createRoot(host)
    try {
      await act(async () => root.render(<MobileNav />))
      await act(async () => (host.querySelector('[aria-label="Open menu"]') as HTMLButtonElement).click())
      const dialog = host.querySelector('[role="dialog"]') as HTMLElement
      const profileTrigger = dialog.querySelector('[aria-label="Profile menu"]') as HTMLButtonElement
      await act(async () => profileTrigger.click())
      expect(profileTrigger.getAttribute("aria-expanded")).toBe("true")

      // First Escape closes Profile menu while keeping MobileNav open
      await act(async () => {
        profileTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
      })
      expect(profileTrigger.getAttribute("aria-expanded")).toBe("false")
      expect(useUIStore.getState().sidebarOpen).toBe(true)

      // Second Escape closes MobileNav
      await act(async () => {
        profileTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
      })
      expect(useUIStore.getState().sidebarOpen).toBe(false)
    } finally {
      act(() => root.unmount())
      useUIStore.setState({ sidebarOpen: false })
      host.remove()
      vi.unstubAllGlobals()
    }
  })

  it("loads inbox count and recent chats from a single /api/sidebar/summary request when available", async () => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    listSessionsMock.mockClear()
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/sidebar/summary") {
        return new Response(
          JSON.stringify({
            inboxCount: 4,
            recentSessions: [
              {
                id: "chat_summary_1",
                title: "Summary Chat",
                createdAt: "2026-09-30T10:00:00Z",
                updatedAt: "2026-09-30T10:00:00Z",
                preview: "Full user question preview",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      return new Response(null, { status: 404 })
    })
    vi.stubGlobal("fetch", fetchSpy)

    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(<Sidebar collapsed={false} />)
      })
      await act(async () => {})

      const summaryCalls = fetchSpy.mock.calls.filter(([url]) => String(url) === "/api/sidebar/summary")
      const vaultCalls = fetchSpy.mock.calls.filter(([url]) => String(url).startsWith("/api/vault/"))
      expect(summaryCalls).toHaveLength(1)
      expect(vaultCalls).toHaveLength(0)
      expect(fetchSpy).toHaveBeenCalledWith("/api/sidebar/summary", { cache: "no-store" })
      expect(listSessionsMock).not.toHaveBeenCalled()
      expect(container.innerHTML).toContain(">4<")
      expect(container.innerHTML).toContain("Summary Chat")
      const link = container.querySelector('a[href="/chat/chat_summary_1"]') as HTMLAnchorElement
      expect(link.getAttribute("title")).toBe("Full user question preview")
    } finally {
      act(() => root.unmount())
      container.remove()
      vi.unstubAllGlobals()
    }
  })
})
