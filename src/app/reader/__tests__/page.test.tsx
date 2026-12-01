// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryVaultStorage } from "@/lib/vault/memory-storage"
import type { PaperRecord } from "@/lib/papers/types"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let mockPaperKey: string | null = "arxiv:2401.00001"

vi.mock("next/navigation", () => ({
  useSearchParams: () => ({
    get: (name: string) => (name === "paperKey" ? mockPaperKey : null),
  }),
  useRouter: () => ({ back: vi.fn(), push: vi.fn() }),
}))

vi.mock("@/lib/vault/get-vault", () => ({
  getOpenVault: vi.fn(),
}))

vi.mock("@/lib/papers/resolve", () => ({
  resolvePaperByKey: vi.fn(),
}))

vi.mock("@/lib/reader/load", () => ({
  loadReaderContent: vi.fn(),
}))

vi.mock("@/components/reader/ReaderView", () => ({
  default: ({ paper }: { paper: PaperRecord }) => (
    <div data-testid="reader-view-stub">{paper.title}</div>
  ),
}))

import { getOpenVault } from "@/lib/vault/get-vault"
import { resolvePaperByKey } from "@/lib/papers/resolve"
import { loadReaderContent } from "@/lib/reader/load"
import ReaderPage from "../page"

const getOpenVaultMock = vi.mocked(getOpenVault)
const resolvePaperByKeyMock = vi.mocked(resolvePaperByKey)
const loadReaderContentMock = vi.mocked(loadReaderContent)

const PAPER: PaperRecord = {
  ids: { arxiv: "2401.00001" },
  title: "Sparse Attention Transformers",
  authors: [{ name: "Ada Lovelace" }],
  fields: [],
  source: "arxiv",
}

let roots: Root[] = []

function mount(el: React.ReactElement) {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => root.render(el))
  roots.push(root)
  return { host }
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

afterEach(() => {
  for (const root of roots) act(() => root.unmount())
  roots = []
  document.body.innerHTML = ""
  mockPaperKey = "arxiv:2401.00001"
  vi.clearAllMocks()
})

describe("ReaderPage", () => {
  it("renders an explicit error state with Retry and Back when loading rejects instead of hanging on Loading", async () => {
    getOpenVaultMock.mockRejectedValueOnce(new Error("Vault daemon unreachable"))

    const { host } = mount(<ReaderPage />)
    await flush()

    expect(host.textContent).not.toContain("Loading…")
    const alert = host.querySelector('[role="alert"]')
    expect(alert).not.toBeNull()
    expect(alert?.textContent).toContain("Vault daemon unreachable")
    expect(host.querySelector('a[href="/"]')?.textContent).toContain("Back")

    // Clicking Retry recovers when the subsequent load succeeds.
    const storage = new MemoryVaultStorage()
    getOpenVaultMock.mockResolvedValueOnce(storage)
    resolvePaperByKeyMock.mockResolvedValueOnce(PAPER)
    loadReaderContentMock.mockResolvedValueOnce({
      kind: "html",
      html: "<p>Loaded text</p>",
      snapshotPath: "sources/arxiv-2401-00001.html",
    })

    const retryBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Retry")
    expect(retryBtn).toBeDefined()
    act(() => {
      retryBtn!.click()
    })
    await flush()

    expect(host.querySelector('[data-testid="reader-view-stub"]')?.textContent).toBe("Sparse Attention Transformers")
  })

  it("recovers cleanly when loadReaderContent throws", async () => {
    const storage = new MemoryVaultStorage()
    getOpenVaultMock.mockResolvedValueOnce(storage)
    resolvePaperByKeyMock.mockResolvedValueOnce(PAPER)
    loadReaderContentMock.mockRejectedValueOnce(new Error("Disk I/O timeout"))

    const { host } = mount(<ReaderPage />)
    await flush()

    const alert = host.querySelector('[role="alert"]')
    expect(alert).not.toBeNull()
    expect(alert?.textContent).toContain("Disk I/O timeout")
  })

  it("renders Paper not found when paperKey query param is absent", async () => {
    mockPaperKey = null
    const { host } = mount(<ReaderPage />)
    await flush()

    expect(host.textContent).toContain("Paper not found.")
    expect(host.querySelector('a[href="/"]')).not.toBeNull()
  })
})
