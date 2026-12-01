// @vitest-environment jsdom
import { act, useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ProfileGate } from "../ProfileGate"

vi.mock("@/components/brand/BrandLogo", () => ({ BrandLogo: () => <span>SciSpark</span> }))
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const originalLocation = window.location

function mockLocation() {
  const replace = vi.fn()
  const reload = vi.fn()
  Object.defineProperty(window, "location", {
    configurable: true,
    value: {
      ...originalLocation,
      origin: originalLocation.origin,
      href: "http://localhost:3000/paper/abc",
      pathname: "/paper/abc",
      replace,
      reload,
    },
  })
  return { replace, reload }
}

afterEach(() => {
  vi.unstubAllGlobals()
  sessionStorage.clear()
  Object.defineProperty(window, "location", { configurable: true, value: originalLocation })
})

describe("local profile gate", () => {
  it("never mounts research content while logged out", async () => {
    const mounted = vi.fn()
    function PrivatePage() { useEffect(mounted, []); return <p>Private research</p> }
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url) => Response.json(String(url).endsWith("/session") ? { profile: null } : { profiles: [{ id: "ada", name: "Ada", vaultPath: "/local/ada" }] })))
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      await act(async () => root.render(<ProfileGate><PrivatePage /></ProfileGate>))
      expect(container.textContent).toContain("Choose your profile")
      expect(container.textContent).toContain("Ada")
      expect(container.textContent).not.toContain("Private research")
      expect(mounted).not.toHaveBeenCalled()
    } finally { await act(async () => root.unmount()) }
  })

  it("binds child effects before mounting and clears drafts from the previous profile", async () => {
    sessionStorage.setItem("scispark:active-profile", "ada")
    sessionStorage.setItem("scispark:chat-draft:new", "Ada private draft")
    sessionStorage.setItem("scispark:active-chat", "chat_ada")
    sessionStorage.setItem("review-edit:old", "Ada private review")
    const transport = vi.fn().mockImplementation(async (url) => Response.json(String(url).endsWith("/session") ? { profile: { id: "grace", name: "Grace", vaultPath: "/local/grace" } } : {}))
    vi.stubGlobal("fetch", transport)
    function PrivatePage() { useEffect(() => { void fetch("/api/vault/list") }, []); return <p>Grace research</p> }
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      await act(async () => root.render(<ProfileGate><PrivatePage /></ProfileGate>))
      expect(container.textContent).toBe("Grace research")
      const call = transport.mock.calls.find(([url]) => url === "/api/vault/list")!
      expect(new Headers(call[1].headers).get("x-scispark-profile")).toBe("grace")
      expect(sessionStorage.getItem("scispark:chat-draft:new")).toBeNull()
      expect(sessionStorage.getItem("scispark:active-chat")).toBeNull()
      expect(sessionStorage.getItem("review-edit:old")).toBeNull()
    } finally { await act(async () => root.unmount()) }
  })

  it("preserves mounted shell and in-flight work on transient window.focus errors", async () => {
    const { replace, reload } = mockLocation()
    let calls = 0
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => {
      calls += 1
      if (calls === 1) return Response.json({ profile: { id: "ada", name: "Ada", vaultPath: "/local/ada" } })
      if (calls === 2) throw new TypeError("Failed to fetch")
      return new Response(JSON.stringify({ error: "Service unavailable" }), { status: 503 })
    }))

    function Editor() {
      const [draft, setDraft] = useState("clean")
      return <button type="button" onClick={() => setDraft("unsaved work")}>{draft}</button>
    }
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      await act(async () => root.render(<ProfileGate><Editor /></ProfileGate>))
      await act(async () => container.querySelector("button")!.click())
      expect(container.textContent).toBe("unsaved work")

      await act(async () => { window.dispatchEvent(new Event("focus")) })
      expect(container.textContent).toBe("unsaved work")

      await act(async () => { window.dispatchEvent(new Event("focus")) })
      expect(container.textContent).toBe("unsaved work")
      expect(replace).not.toHaveBeenCalled()
      expect(reload).not.toHaveBeenCalled()
    } finally { await act(async () => root.unmount()) }
  })

  it("redirects on definitive profile close/switch on window.focus", async () => {
    const { replace } = mockLocation()
    let calls = 0
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => {
      calls += 1
      if (calls === 1) return Response.json({ profile: { id: "ada", name: "Ada", vaultPath: "/local/ada" } })
      return Response.json({ profile: null })
    }))

    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      await act(async () => root.render(<ProfileGate><p>Ada work</p></ProfileGate>))
      expect(container.textContent).toBe("Ada work")
      await act(async () => { window.dispatchEvent(new Event("focus")) })
      expect(replace).toHaveBeenCalledWith("/")
    } finally { await act(async () => root.unmount()) }
  })

  it("does not redirect on window.focus while no profile is open (current === null)", async () => {
    const { replace } = mockLocation()
    const transport = vi.fn().mockImplementation(async (url) =>
      Response.json(String(url).endsWith("/session") ? { profile: null } : { profiles: [] }),
    )
    vi.stubGlobal("fetch", transport)

    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      await act(async () => root.render(<ProfileGate><p>Private</p></ProfileGate>))
      expect(container.textContent).toContain("Choose your profile")
      const sessionCallsBefore = transport.mock.calls.filter(([url]) => String(url).endsWith("/session")).length
      await act(async () => { window.dispatchEvent(new Event("focus")) })
      expect(replace).not.toHaveBeenCalled()
      const sessionCallsAfter = transport.mock.calls.filter(([url]) => String(url).endsWith("/session")).length
      expect(sessionCallsAfter).toBe(sessionCallsBefore)
    } finally { await act(async () => root.unmount()) }
  })

  it("reloads the current URL on bfcache pageshow instead of forcing navigation to /", async () => {
    const { replace, reload } = mockLocation()
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ profile: { id: "ada", name: "Ada", vaultPath: "/local/ada" } })))
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      await act(async () => root.render(<ProfileGate><p>Paper detail</p></ProfileGate>))
      const nonPersisted = new Event("pageshow")
      Object.defineProperty(nonPersisted, "persisted", { value: false })
      await act(async () => { window.dispatchEvent(nonPersisted) })
      expect(reload).not.toHaveBeenCalled()
      expect(replace).not.toHaveBeenCalled()

      const persisted = new Event("pageshow")
      Object.defineProperty(persisted, "persisted", { value: true })
      await act(async () => { window.dispatchEvent(persisted) })
      expect(reload).toHaveBeenCalledTimes(1)
      expect(replace).not.toHaveBeenCalled()
    } finally { await act(async () => root.unmount()) }
  })
})
