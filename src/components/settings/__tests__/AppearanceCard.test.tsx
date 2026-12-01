// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from "vitest"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { applyThemeMock, loadUiMock, saveUiMock } = vi.hoisted(() => ({
  applyThemeMock: vi.fn(),
  loadUiMock: vi.fn(),
  saveUiMock: vi.fn(),
}))

vi.mock("@/lib/ui/settings-client", () => ({
  applyTheme: applyThemeMock,
  loadUiSettingsRemote: loadUiMock,
  saveUiSettingsRemote: saveUiMock,
}))

import { AppearanceCard } from "../AppearanceCard"

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.innerHTML = ""
  delete document.documentElement.dataset.theme
  localStorage.clear()
  applyThemeMock.mockReset()
  loadUiMock.mockReset()
  saveUiMock.mockReset()
})

describe("AppearanceCard", () => {
  it("initializes immediately from the applied theme before remote settings resolve", () => {
    document.documentElement.dataset.theme = "dark"
    // Keep remote promise pending to assert initial synchronous state.
    loadUiMock.mockReturnValue(new Promise(() => {}))

    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)

    act(() => root.render(<AppearanceCard />))

    const darkBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Dark")!
    const systemBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "System")!
    expect(darkBtn.getAttribute("aria-pressed")).toBe("true")
    expect(systemBtn.getAttribute("aria-pressed")).toBe("false")
  })

  it("initializes from localStorage scispark-theme when set to light", () => {
    localStorage.setItem("scispark-theme", "light")
    loadUiMock.mockReturnValue(new Promise(() => {}))

    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)

    act(() => root.render(<AppearanceCard />))

    const lightBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Light")!
    expect(lightBtn.getAttribute("aria-pressed")).toBe("true")
  })

  it("surfaces save errors cleanly while keeping the chosen theme applied locally", async () => {
    loadUiMock.mockResolvedValue({ theme: "system" })
    saveUiMock.mockRejectedValueOnce(new Error("Disk full"))

    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)

    await act(async () => root.render(<AppearanceCard />))

    const darkBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Dark")!
    await act(async () => darkBtn.click())

    expect(applyThemeMock).toHaveBeenCalledWith("dark")
    expect(darkBtn.getAttribute("aria-pressed")).toBe("true")
    const alert = host.querySelector('[role="alert"]')
    expect(alert).not.toBeNull()
    expect(alert?.textContent).toContain("Disk full")
    expect(host.innerHTML).not.toContain("text-red-")
  })
})
