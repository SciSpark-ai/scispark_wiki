// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from "vitest"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { loadCompanionMock, saveCompanionMock } = vi.hoisted(() => ({
  loadCompanionMock: vi.fn(),
  saveCompanionMock: vi.fn(),
}))

vi.mock("@/lib/companion/settings-client", () => ({
  loadCompanionSettingsRemote: loadCompanionMock,
  saveCompanionSettingsRemote: saveCompanionMock,
}))

import { CompanionCard } from "../CompanionCard"

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.innerHTML = ""
  loadCompanionMock.mockReset()
  saveCompanionMock.mockReset()
})

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event("input", { bubbles: true }))
}

describe("CompanionCard", () => {
  it("catches load failures, renders a readable error, and retries on Try again", async () => {
    loadCompanionMock
      .mockRejectedValueOnce(new Error("Vault offline"))
      .mockResolvedValueOnce({ companionName: "Sparky", chattiness: "medium" })

    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)

    await act(async () => root.render(<CompanionCard />))

    const alert = host.querySelector('[role="alert"]')
    expect(alert).not.toBeNull()
    expect(alert?.textContent).toContain("Vault offline")
    expect(host.innerHTML).not.toContain("text-red-")

    const retry = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Try again")!
    await act(async () => retry.click())

    const input = host.querySelector('input[aria-label="Companion name"]') as HTMLInputElement
    expect(input).not.toBeNull()
    expect(input.value).toBe("Sparky")
    expect(loadCompanionMock).toHaveBeenCalledTimes(2)
  })

  it("skips unchanged onBlur PUTs and saves only when name changed", async () => {
    loadCompanionMock.mockResolvedValue({ companionName: "Sparky", chattiness: "low" })
    saveCompanionMock.mockImplementation(async (next) => next)

    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)

    await act(async () => root.render(<CompanionCard />))

    const input = host.querySelector('input[aria-label="Companion name"]') as HTMLInputElement

    // Blur without editing -> must NOT PUT.
    await act(async () => {
      input.focus()
      input.blur()
      input.dispatchEvent(new FocusEvent("blur", { bubbles: true }))
    })
    expect(saveCompanionMock).not.toHaveBeenCalled()

    // Edit and blur -> saves once.
    await act(async () => setInputValue(input, "Nova"))
    await act(async () => {
      input.focus()
      input.blur()
      input.dispatchEvent(new FocusEvent("blur", { bubbles: true }))
    })
    expect(saveCompanionMock).toHaveBeenCalledTimes(1)
    expect(saveCompanionMock).toHaveBeenCalledWith({ companionName: "Nova", chattiness: "low" })

    // Second blur with no further change -> must NOT PUT again.
    await act(async () => {
      input.focus()
      input.blur()
      input.dispatchEvent(new FocusEvent("blur", { bubbles: true }))
    })
    expect(saveCompanionMock).toHaveBeenCalledTimes(1)
  })
})
