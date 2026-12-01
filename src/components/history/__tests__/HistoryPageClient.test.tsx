// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ChangesetHistoryPreview, ChangesetHistoryRecord } from "@/lib/vault/history"
import { ToolRunDtoSchema } from "@/lib/workflows/contracts"
import { workflowFixture } from "@/lib/workflows/__tests__/fixtures"
import { COMPANION_CLEARANCE } from "@/components/layout/companion-clearance"

const mocks = vi.hoisted(() => ({
  tab: "changes",
  listSessions: vi.fn(),
  getOpenVault: vi.fn(),
  listChanges: vi.fn(),
  getPreview: vi.fn(),
  undoChange: vi.fn(),
  listRuns: vi.fn(),
}))

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(`tab=${mocks.tab}`),
}))
vi.mock("@/components/layout/ProfileGate", () => ({
  useLocalProfile: () => ({ id: "11111111-1111-4111-8111-111111111111" }),
}))
vi.mock("@/lib/vault/get-vault", () => ({
  getOpenVault: mocks.getOpenVault,
}))
vi.mock("@/lib/chat/session", () => ({
  listSessions: mocks.listSessions,
}))
vi.mock("@/lib/history/client", () => ({
  listChangesRemote: mocks.listChanges,
  getChangePreviewRemote: mocks.getPreview,
  undoChangeRemote: mocks.undoChange,
}))
vi.mock("@/lib/workflows/client", () => ({
  listToolRunsRemote: mocks.listRuns,
}))

import { HistoryPageClient } from "../HistoryPageClient"

const changeA: ChangesetHistoryRecord = {
  changesetId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  timestamp: "2026-10-10T10:00:00.000Z",
  skill: "First change",
  model: "gpt-5.4-mini",
  status: "applied",
  files: [{ path: "wiki/first.md", operation: "update" }],
  divergedPaths: [],
}
const changeB: ChangesetHistoryRecord = {
  changesetId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  timestamp: "2026-10-10T11:00:00.000Z",
  skill: "Second change",
  model: "gpt-5.4-mini",
  status: "applied",
  files: [{ path: "wiki/second.md", operation: "update" }],
  divergedPaths: [],
}
const previewA: ChangesetHistoryPreview = {
  ...changeA,
  changes: [{ path: "wiki/first.md", before: "old A", after: "new A" }],
}
const previewB: ChangesetHistoryPreview = {
  ...changeB,
  changes: [{ path: "wiki/second.md", before: "old B", after: "new B" }],
}

let root: Root
let node: HTMLDivElement

beforeEach(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks()
  mocks.tab = "changes"
  mocks.getOpenVault.mockResolvedValue({})
  mocks.listSessions.mockResolvedValue([])
  mocks.listChanges.mockResolvedValue([changeA, changeB])
  mocks.listRuns.mockResolvedValue([])
  node = document.createElement("div")
  document.body.append(node)
  root = createRoot(node)
})

afterEach(async () => {
  await act(async () => root.unmount())
  node.remove()
})

async function renderHistory() {
  await act(async () => root.render(<HistoryPageClient />))
}

function findButton(label: string) {
  return [...node.querySelectorAll("button")].find(button => button.textContent?.includes(label))
}

describe("HistoryPageClient", () => {
  it("guards against slow earlier preview responses overwriting a newly selected change", async () => {
    let resolveA!: (value: ChangesetHistoryPreview) => void
    let resolveB!: (value: ChangesetHistoryPreview) => void
    mocks.getPreview
      .mockImplementationOnce(() => new Promise<ChangesetHistoryPreview>(resolve => { resolveA = resolve }))
      .mockImplementationOnce(() => new Promise<ChangesetHistoryPreview>(resolve => { resolveB = resolve }))

    await renderHistory()
    await act(async () => findButton("First change")!.click())
    await act(async () => findButton("Second change")!.click())

    await act(async () => resolveB(previewB))
    expect(node.textContent).toContain("new B")
    expect(node.textContent).not.toContain("new A")

    await act(async () => resolveA(previewA))
    expect(node.textContent).toContain("new B")
    expect(node.textContent).not.toContain("new A")
  })

  it("ignores errors from superseded preview requests", async () => {
    let rejectA!: (reason?: unknown) => void
    let resolveB!: (value: ChangesetHistoryPreview) => void
    mocks.getPreview
      .mockImplementationOnce(() => new Promise<ChangesetHistoryPreview>((_, reject) => { rejectA = reject }))
      .mockImplementationOnce(() => new Promise<ChangesetHistoryPreview>(resolve => { resolveB = resolve }))

    await renderHistory()
    await act(async () => findButton("First change")!.click())
    await act(async () => findButton("Second change")!.click())

    await act(async () => resolveB(previewB))
    await act(async () => rejectA(new Error("Stale preview failure")))

    expect(node.querySelector('[role="alert"]')).toBeNull()
    expect(node.textContent).toContain("new B")
  })

  it("clears runError when retrying the runs list or reloading on tab return", async () => {
    mocks.tab = "runs"
    const run = ToolRunDtoSchema.strip().parse({ ...workflowFixture().run, toolName: "Evidence synth", status: "completed" })
    mocks.listRuns
      .mockRejectedValueOnce(new Error("Runs backend offline"))
      .mockResolvedValueOnce([run])

    await renderHistory()
    expect(node.querySelector('[role="alert"]')?.textContent).toContain("Runs backend offline")

    await act(async () => findButton("Retry")!.click())
    expect(node.querySelector('[role="alert"]')).toBeNull()
    expect(node.textContent).toContain("Evidence synth")
  })

  it("applies COMPANION_CLEARANCE and uses semantic alert tokens instead of raw red utilities", async () => {
    mocks.tab = "conversations"
    mocks.listSessions.mockRejectedValueOnce(new Error("Vault busy"))
    mocks.listChanges.mockRejectedValueOnce(new Error("Index busy"))

    await renderHistory()
    const wrapper = node.firstElementChild as HTMLElement
    expect(wrapper.className).toContain(COMPANION_CLEARANCE)

    const alert = node.querySelector('[role="alert"]')!
    expect(alert.className).toContain("text-accent-ink")
    expect(alert.className).not.toMatch(/text-red-/)

    mocks.tab = "changes"
    await renderHistory()
    const changeAlert = node.querySelector('[role="alert"]')!
    expect(changeAlert.className).toContain("text-accent-ink")
    expect(changeAlert.className).not.toMatch(/text-red-/)
  })
})
