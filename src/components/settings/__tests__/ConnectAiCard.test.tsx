// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { beforeEach, describe, expect, it, vi } from "vitest"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { loadSettingsMock, patchSettingsMock } = vi.hoisted(() => ({
  loadSettingsMock: vi.fn(),
  patchSettingsMock: vi.fn(),
}))

vi.mock("@/lib/llm/settings-client", () => ({
  loadRedactedSettings: loadSettingsMock,
  patchSettings: patchSettingsMock,
}))

import { ConnectAiCard } from "../ConnectAiCard"

function mount(element: React.ReactNode): { host: HTMLDivElement; root: Root } {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => root.render(element))
  return { host, root }
}

function enter(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
  act(() => {
    setter?.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

describe("ConnectAiCard first-run handoff", () => {
  beforeEach(() => {
    loadSettingsMock.mockReset().mockResolvedValue({
      keys: {},
      tierModels: {
        fast: { provider: "anthropic", model: "claude-haiku-4-5" },
        strong: { provider: "anthropic", model: "claude-sonnet-5" },
      },
      dailyBudgetUsd: 5,
      baseUrls: {},
    })
    patchSettingsMock.mockReset().mockResolvedValue({})
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      result: { status: "ok", costUsd: 0.001 },
    }), { status: 200, headers: { "content-type": "application/json" } })))
  })

  it("continues to onboarding only after the saved models pass the connection test", async () => {
    const onConnected = vi.fn()
    const { host, root } = mount(<ConnectAiCard firstRun onConnected={onConnected} />)
    await act(async () => { await Promise.resolve() })

    const openAi = Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "OpenAI")
    act(() => openAi?.click())
    const apiKey = host.querySelector('input[type="password"]') as HTMLInputElement
    enter(apiKey, "sk-test-only")

    const save = Array.from(host.querySelectorAll("button")).find((button) => button.textContent?.includes("Connect & continue"))
    await act(async () => save?.click())

    expect(patchSettingsMock).toHaveBeenCalledWith(expect.objectContaining({
      keys: { openai: "sk-test-only" },
      tierModels: {
        fast: { provider: "openai", model: "gpt-4o-mini" },
        strong: { provider: "openai", model: "gpt-4o" },
      },
    }))
    expect(onConnected).toHaveBeenCalledWith({ provider: "openai", providerLabel: "OpenAI", model: "gpt-4o" })
    expect(fetch).toHaveBeenCalledWith("/api/settings/test-connection", expect.objectContaining({ method: "POST", body: "{}" }))

    act(() => root.unmount())
    host.remove()
  })
  it("does not label a stored key as a verified connection or reuse another provider's saved-key state", async () => {
    loadSettingsMock.mockResolvedValue({
      keys: { anthropic: { present: true } }, tierModels: {
        fast: { provider: "anthropic", model: "claude-haiku-4-5" },
        strong: { provider: "anthropic", model: "claude-sonnet-5" },
      }, baseUrls: {},
    })
    const { host, root } = mount(<ConnectAiCard firstRun />)
    await act(async () => { await Promise.resolve() })
    expect(host.textContent).toContain("Key saved — test connection")
    expect(host.textContent).not.toContain("Connected —")
    act(() => Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "OpenAI")?.click())
    expect(host.querySelector('input[type="password"]')?.getAttribute("placeholder")).toBe("Paste your API key")
    const save = Array.from(host.querySelectorAll("button")).find((button) => button.textContent?.includes("Connect & continue"))!
    expect(save.disabled).toBe(true)
    act(() => root.unmount()); host.remove()
  })
  it("keeps the user on connection setup when a configured model fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ result: { status: "error", error: "Analysis model unavailable", costUsd: null } })))
    const onConnected = vi.fn()
    const { host, root } = mount(<ConnectAiCard firstRun onConnected={onConnected} />)
    await act(async () => { await Promise.resolve() })
    enter(host.querySelector('input[type="password"]') as HTMLInputElement, "fixture-key")
    await act(async () => Array.from(host.querySelectorAll("button")).find((button) => button.textContent?.includes("Connect & continue"))?.click())
    expect(onConnected).not.toHaveBeenCalled()
    expect(host.textContent).toContain("Analysis model unavailable")
    expect(host.textContent).not.toContain("Connected —")
    act(() => root.unmount()); host.remove()
  })

  it("does not wipe baseUrls.openrouter when saving a non-OpenRouter provider", async () => {
    const { host, root } = mount(<ConnectAiCard />)
    await act(async () => { await Promise.resolve() })
    enter(host.querySelector('input[type="password"]') as HTMLInputElement, "sk-ant-test")
    await act(async () => Array.from(host.querySelectorAll("button")).find((button) => button.textContent?.includes("Save & test connection"))?.click())
    const sent = patchSettingsMock.mock.calls[0][0]
    expect(sent.baseUrls).toBeUndefined()

    act(() => Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "OpenAI")?.click())
    enter(host.querySelector('input[type="password"]') as HTMLInputElement, "sk-openai-test")
    await act(async () => Array.from(host.querySelectorAll("button")).find((button) => button.textContent?.includes("Save & test connection"))?.click())
    const openAiSent = patchSettingsMock.mock.calls[1][0]
    expect(openAiSent.baseUrls).toEqual({ openai: "" })
    expect(openAiSent.baseUrls).not.toHaveProperty("openrouter")
    act(() => root.unmount()); host.remove()
  })

  it("requires non-empty strong and fast models on named providers", async () => {
    loadSettingsMock.mockResolvedValue({
      keys: { anthropic: { present: true } },
      tierModels: {
        fast: { provider: "anthropic", model: "claude-haiku-4-5" },
        strong: { provider: "anthropic", model: "claude-sonnet-5" },
      },
      baseUrls: {},
    })
    const { host, root } = mount(<ConnectAiCard />)
    await act(async () => { await Promise.resolve() })
    const saveBtn = () => Array.from(host.querySelectorAll("button")).find((button) => button.textContent?.includes("Save & test connection"))!
    expect(saveBtn().disabled).toBe(false)
    act(() => Array.from(host.querySelectorAll("button")).find((button) => button.textContent?.includes("Advanced — models"))?.click())
    const inputs = Array.from(host.querySelectorAll('input:not([type="password"])')) as HTMLInputElement[]
    expect(inputs).toHaveLength(2)
    enter(inputs[1], "   ")
    expect(saveBtn().disabled).toBe(true)
    expect(host.textContent).toContain("Enter both a strong model and a fast model")
    enter(inputs[1], "claude-haiku-4-5")
    expect(saveBtn().disabled).toBe(false)
    act(() => root.unmount()); host.remove()
  })

  it("clarifies when Other custom URL would reuse an existing saved OpenAI key", async () => {
    loadSettingsMock.mockResolvedValue({
      keys: { openai: { present: true } },
      tierModels: {
        fast: { provider: "openai", model: "gpt-4o-mini" },
        strong: { provider: "openai", model: "gpt-4o" },
      },
      baseUrls: {},
    })
    const { host, root } = mount(<ConnectAiCard />)
    await act(async () => { await Promise.resolve() })
    act(() => Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "Other")?.click())
    expect(host.textContent).toContain("Custom endpoints share the OpenAI API key slot")
    enter(host.querySelector('input[type="password"]') as HTMLInputElement, "sk-custom-key")
    expect(host.textContent).not.toContain("Custom endpoints share the OpenAI API key slot")
    act(() => root.unmount()); host.remove()
  })
})
