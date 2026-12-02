// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest"
import { createRoot } from "react-dom/client"
import { act } from "react"
import { toolKey } from "@/lib/extensions/contracts"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const listToolsRemoteMock = vi.fn()
const updateToolVersionRemoteMock = vi.fn()
const getOpenVaultMock = vi.fn()
const loadBundleMock = vi.fn()

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock("@/lib/extensions/client", () => ({
  listToolsRemote: (...args: unknown[]) => listToolsRemoteMock(...args),
  updateToolVersionRemote: (...args: unknown[]) => updateToolVersionRemoteMock(...args),
}))
vi.mock("@/lib/vault/get-vault", () => ({
  getOpenVault: (...args: unknown[]) => getOpenVaultMock(...args),
}))
vi.mock("@/lib/vault/bundle", () => ({
  loadBundle: (...args: unknown[]) => loadBundleMock(...args),
}))
vi.mock("@/components/spark/SparkPanel", () => ({
  SparkPanel: () => <div data-spark-panel>Spark Panel Ready</div>,
}))
vi.mock("@/components/spark/IdeaGallery", () => ({
  IdeaGallery: () => <div data-idea-gallery>Idea Gallery</div>,
}))

import SparkPage from "../page"

async function renderSpark() {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(<SparkPage />)
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
  return {
    container,
    cleanup: () => {
      act(() => root.unmount())
      container.remove()
    },
  }
}

describe("SparkPage — disabled Idea Spark 1-click enable UX", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getOpenVaultMock.mockResolvedValue({})
    loadBundleMock.mockResolvedValue({ pages: new Map(), links: [], errors: [] })
    updateToolVersionRemoteMock.mockResolvedValue({ updated: true })
  })

  it("shows a 1-click Enable Idea Spark card when scispark.builtin:idea-spark is disabled and enables cleanly", async () => {
    listToolsRemoteMock.mockResolvedValue({
      tools: [
        {
          ref: { packageId: "scispark.builtin", skillId: "idea-spark", version: "1", digest: "a".repeat(64) },
          name: "Idea Spark",
          enabled: false,
          installed: false,
          pinned: false,
          readiness: { status: "ready", reasons: [] },
        },
      ],
    })

    const { container, cleanup } = await renderSpark()

    expect(container.textContent).toContain("Idea Spark is currently off for this profile")
    expect(container.querySelector("[data-spark-panel]")).toBeNull()

    const enableBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Enable Idea Spark",
    )
    expect(enableBtn).toBeDefined()

    await act(async () => {
      enableBtn!.click()
      await new Promise((r) => setTimeout(r, 0))
    })

    expect(updateToolVersionRemoteMock).toHaveBeenCalledWith(
      toolKey({ packageId: "scispark.builtin", skillId: "idea-spark" }),
      expect.objectContaining({ action: "enable", enabled: true }),
    )
    expect(container.querySelector("[data-spark-panel]")).not.toBeNull()
    expect(container.textContent).not.toContain("Idea Spark is currently off")

    cleanup()
  })
})
