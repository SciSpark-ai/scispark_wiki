// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest"
import { createRoot } from "react-dom/client"
import { act } from "react"
import type { TrendingBoard } from "@/lib/trending/types"
import type { TrendingSettings } from "@/lib/trending/settings"
import type { PaperRecord } from "@/lib/papers/types"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const observeSkillJobMock = vi.fn()
const getOpenVaultMock = vi.fn()
const readUserModelMock = vi.fn()
const loadTrendingSettingsRemoteMock = vi.fn()
const loadBoardMock = vi.fn()
const isStaleMock = vi.fn()
const anchorsMatchBoardMock = vi.fn()
const refreshTrendingDashboardMock = vi.fn()
const openSettingsModalMock = vi.fn()
const listToolsRemoteMock = vi.fn()
const updateToolVersionRemoteMock = vi.fn()

vi.mock("@/lib/extensions/client", () => ({
  listToolsRemote: (...args: unknown[]) => listToolsRemoteMock(...args),
  updateToolVersionRemote: (...args: unknown[]) => updateToolVersionRemoteMock(...args),
}))

vi.mock("@/lib/skills/job-client", () => ({
  observeSkillJob: (...args: unknown[]) => observeSkillJobMock(...args),
}))
vi.mock("@/lib/vault/get-vault", () => ({
  getOpenVault: (...args: unknown[]) => getOpenVaultMock(...args),
}))
vi.mock("@/lib/usermodel/pages", () => ({
  readUserModel: (...args: unknown[]) => readUserModelMock(...args),
}))
vi.mock("@/lib/trending/settings-client", () => ({
  loadTrendingSettingsRemote: (...args: unknown[]) => loadTrendingSettingsRemoteMock(...args),
}))
// Control freshness and scope without importing server orchestration.
vi.mock("@/lib/trending/cache", () => ({
  loadBoard: (...args: unknown[]) => loadBoardMock(...args),
  isStale: (...args: unknown[]) => isStaleMock(...args),
  anchorsMatchBoard: (...args: unknown[]) => anchorsMatchBoardMock(...args),
}))
vi.mock("@/lib/trending/client", () => ({
  refreshTrendingDashboard: (...args: unknown[]) => refreshTrendingDashboardMock(...args),
}))
vi.mock("@/stores/ui-store", () => ({
  useUIStore: (selector: (s: { openSettingsModal: typeof openSettingsModalMock }) => unknown) =>
    selector({ openSettingsModal: openSettingsModalMock }),
}))

import TrendingPage from "../page"

function paper(overrides: Partial<PaperRecord> = {}): PaperRecord {
  return {
    ids: { arxiv: "2409.08710" },
    title: "Sparse Attention for Long Sequences",
    authors: [{ name: "A. Researcher" }],
    fields: [],
    source: "arxiv",
    ...overrides,
  }
}

function board(overrides: Partial<TrendingBoard> = {}): TrendingBoard {
  return {
    version: 4, // literal: the dashboard module is mocked above
    anchors: [{ id: "machine-learning", label: "Machine Learning" }],
    overview: {
      totalRecent: 128,
      topTopicLabel: "Sparse Attention",
      topTopicGrowth: 1,
      relevantCount: 1,
    },
    topics: [
      {
        key: "sparse-attention",
        label: "Sparse Attention",
        discipline: "Machine Learning",
        growth: 1,
        recentCount: 42,
        priorCount: 21,
        recentShare: 42 / 1000,
        priorShare: 21 / 1000,
        papers: [{ record: paper(), wikiPageId: null }],
        why: "Several groups converged on sub-quadratic attention this quarter.",
        relevant: true,
      },
      {
        key: "diffusion-priors",
        label: "Diffusion Priors",
        discipline: "Machine Learning",
        growth: 0.5,
        recentCount: 20,
        priorCount: 13,
        recentShare: 20 / 1000,
        priorShare: 13 / 1000,
        papers: [{ record: paper({ title: "Diffusion Priors for Inverse Problems" }), wikiPageId: null }],
        why: "A second cluster of work on learned priors.",
        relevant: false,
      },
    ],
    breakouts: [],
    crossDisciplineNote: null,
    generatedAt: "2026-07-20T00:00:00.000Z",
    ...overrides,
  }
}

function trendingSettings(overrides: Partial<TrendingSettings> = {}): TrendingSettings {
  return {
    fields: [{ slug: "machine-learning", label: "Machine Learning" }],
    cadence: "weekly",
    anchors: [{ id: "machine-learning", label: "Machine Learning" }],
    anchorsOverridden: false,
    ...overrides,
  }
}

async function renderPage(): Promise<{ container: HTMLElement; cleanup: () => void }> {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(<TrendingPage />)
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

function clickByText(container: HTMLElement, text: string) {
  const el = Array.from(container.querySelectorAll("button, a")).find((e) => e.textContent?.trim() === text)
  if (!el) throw new Error(`no clickable element found containing: ${text}`)
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
  })
}

/** Clicks the leaderboard row's toggle button (its full text is rank + badge + label + discipline, not just the label). */
function clickTopicRow(container: HTMLElement, label: string) {
  const el = Array.from(container.querySelectorAll('button[aria-expanded]')).find((e) =>
    e.textContent?.includes(label),
  )
  if (!el) throw new Error(`no topic row found for: ${label}`)
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  observeSkillJobMock.mockReset().mockResolvedValue(undefined)
  listToolsRemoteMock.mockReset().mockResolvedValue({
    tools: [
      {
        ref: { packageId: "scispark.builtin", skillId: "trending", version: "1", digest: "a".repeat(64) },
        name: "Trending",
        enabled: true,
        readiness: { status: "ready", reasons: [] },
      },
    ],
  })
  updateToolVersionRemoteMock.mockReset().mockResolvedValue({ updated: true })
  getOpenVaultMock.mockResolvedValue({})
  readUserModelMock.mockResolvedValue({ profile: null, interests: null, feedback: null })
  loadTrendingSettingsRemoteMock.mockResolvedValue(trendingSettings())
  isStaleMock.mockReturnValue(false)
  anchorsMatchBoardMock.mockReturnValue(true)
  loadBoardMock.mockResolvedValue(null)
  refreshTrendingDashboardMock.mockResolvedValue(board())
})

describe("TrendingPage — ready board (SP4 Task 9)", () => {
  it("renders the overview strip and leaderboard from a fresh cached board, without refreshing", async () => {
    loadBoardMock.mockResolvedValue(board())
    isStaleMock.mockReturnValue(false)
    anchorsMatchBoardMock.mockReturnValue(true)

    const { container, cleanup } = await renderPage()

    // OverviewStrip figures
    expect(container.textContent).toContain("128")
    expect(container.textContent).toContain("Sparse Attention")
    expect(container.textContent).toContain("1 topic matches your interests")
    expect(container.textContent).toContain("Jul 6–19, 2026")
    expect(container.textContent).not.toContain("this window")

    // Leaderboard rows
    expect(container.textContent).toContain("Diffusion Priors")
    expect(container.textContent).toContain("+100%")

    // Fresh board: no background refresh fired
    expect(refreshTrendingDashboardMock).not.toHaveBeenCalled()

    cleanup()
  })

  it("separates local field filtering from the Edit fields settings action", async () => {
    loadBoardMock.mockResolvedValue(board())

    const { container, cleanup } = await renderPage()

    expect(container.textContent).toContain("Machine Learning")
    clickByText(container, "Machine Learning")
    expect(openSettingsModalMock).not.toHaveBeenCalled()
    expect(container.querySelector('button[aria-pressed="true"]')?.textContent).toBe("Machine Learning")
    expect(refreshTrendingDashboardMock).not.toHaveBeenCalled()
    clickByText(container, "Edit fields")
    expect(openSettingsModalMock).toHaveBeenCalledWith("trending")

    cleanup()
  })

  it("expands only one leaderboard row at a time", async () => {
    loadBoardMock.mockResolvedValue(board())

    const { container, cleanup } = await renderPage()

    expect(container.textContent).not.toContain("Several groups converged on sub-quadratic attention")
    expect(container.textContent).not.toContain("A second cluster of work on learned priors")

    clickTopicRow(container, "Sparse Attention")
    expect(container.textContent).toContain("Several groups converged on sub-quadratic attention")
    expect(container.textContent).not.toContain("A second cluster of work on learned priors")

    clickTopicRow(container, "Diffusion Priors")
    expect(container.textContent).not.toContain("Several groups converged on sub-quadratic attention")
    expect(container.textContent).toContain("A second cluster of work on learned priors")

    cleanup()
  })

  it("shows a smaller field's own top ten even when All fields contains only the larger field", async () => {
    const current = board({ topicCoverage: "per-field" })
    current.anchors.push({ id: "neuroscience", label: "Neuroscience" })
    current.topics = ["Machine Learning", "Neuroscience"].flatMap(discipline => Array.from({ length: 10 }, (_, i) => ({
      ...current.topics[0], key: `${discipline}-${i}`, label: `${discipline} topic ${i}`, discipline,
    })))
    loadBoardMock.mockResolvedValue(current)
    const { container, cleanup } = await renderPage()
    expect(container.textContent).toContain("10 topics in this selection")
    expect(container.textContent).not.toContain("Neuroscience topic 0")
    clickByText(container, "Neuroscience")
    expect(container.textContent).toContain("10 topics in this selection")
    expect(container.textContent).toContain("Neuroscience topic 0")
    expect(container.textContent).toContain("Neuroscience topic 9")
    expect(container.textContent).not.toContain("Machine Learning topic 0")
    expect(refreshTrendingDashboardMock).not.toHaveBeenCalled()
    cleanup()
  })

  it("explains that an older combined-only cache needs refreshing without spending on navigation", async () => {
    const current = board()
    current.anchors.push({ id: "neuroscience", label: "Neuroscience" })
    loadBoardMock.mockResolvedValue(current)
    const { container, cleanup } = await renderPage()
    clickByText(container, "Neuroscience")
    expect(container.textContent).not.toContain("Sparse Attention")
    expect(container.textContent).toContain("Refresh to load Neuroscience topics")
    expect(container.textContent).toContain("128 papers across all selected fields")
    clickByText(container, "Show all topics")
    expect(container.textContent).toContain("Sparse Attention")
    expect(refreshTrendingDashboardMock).not.toHaveBeenCalled()
    expect(openSettingsModalMock).not.toHaveBeenCalled()
    cleanup()
  })

  it("closes an expanded topic when changing the field filter", async () => {
    loadBoardMock.mockResolvedValue(board())
    const { container, cleanup } = await renderPage()
    clickTopicRow(container, "Sparse Attention")
    expect(container.textContent).toContain("Several groups converged")
    clickByText(container, "Machine Learning")
    expect(container.textContent).not.toContain("Several groups converged")
    expect(container.querySelector('button[aria-expanded="true"]')).toBeNull()
    cleanup()
  })
})

describe("TrendingPage — empty state (SP4 Task 9)", () => {
  it("opens the Trending settings modal from the empty state instead of linking to /settings", async () => {
    loadTrendingSettingsRemoteMock.mockResolvedValue(trendingSettings({ fields: [], anchors: [] }))
    readUserModelMock.mockResolvedValue({ profile: null, interests: null, feedback: null })
    loadBoardMock.mockResolvedValue(null)

    const { container, cleanup } = await renderPage()

    expect(container.textContent).toContain("Choose your Trending topics")
    expect(container.querySelector('a[href="/settings?section=trending"]')).toBeNull()
    clickByText(container, "Choose topics →")
    expect(openSettingsModalMock).toHaveBeenCalledWith("trending")

    cleanup()
  })

  it("loads and refreshes manual general topics without narrow interests", async () => {
    loadTrendingSettingsRemoteMock.mockResolvedValue(trendingSettings({ fields: [], anchorsOverridden: true }))
    loadBoardMock.mockResolvedValue(board())
    const { container, cleanup } = await renderPage()
    expect(container.textContent).toContain("Sparse Attention")
    expect(refreshTrendingDashboardMock).not.toHaveBeenCalled()
    await act(async () => { clickByText(container, "Refresh") })
    expect(refreshTrendingDashboardMock).toHaveBeenCalledWith([], expect.any(Function))
    cleanup()
  })
})

describe("TrendingPage — anchors-changed scope mismatch (SP4 Task 9)", () => {
  it("goes through the loading path instead of rendering a board built for different anchors", async () => {
    // A cached board for one set of anchors, current settings scoped to a
    // different (non-empty) anchor set: anchorsMatchBoard says false, so the
    // mismatched cached board must never render — the page should await a
    // fresh refresh instead of showing content built for the wrong anchors.
    const staleAnchorBoard = board({ anchors: [{ id: "old-field", label: "Old Field" }] })
    loadBoardMock.mockResolvedValue(staleAnchorBoard)
    anchorsMatchBoardMock.mockReturnValue(false)
    loadTrendingSettingsRemoteMock.mockResolvedValue(
      trendingSettings({ anchors: [{ id: "machine-learning", label: "Machine Learning" }] }),
    )
    // Never resolves — keeps the page in the loading path for the assertion.
    refreshTrendingDashboardMock.mockReturnValue(new Promise(() => {}))

    const { container, cleanup } = await renderPage()

    expect(container.textContent).not.toContain("Old Field")
    expect(container.textContent).not.toContain("Sparse Attention")
    expect(container.textContent).toMatch(/Loading|Gathering/)
    expect(refreshTrendingDashboardMock).toHaveBeenCalled()

    cleanup()
  })
})

describe("TrendingPage — surveyError (SP4 Task 9)", () => {
  it("explains a prior summary failure without leaking a stale provider requirement", async () => {
    loadBoardMock.mockResolvedValue(
      board({ surveyError: 'Machine Learning: Missing API key for provider "anthropic"' }),
    )
    isStaleMock.mockReturnValue(false)
    anchorsMatchBoardMock.mockReturnValue(true)

    const { container, cleanup } = await renderPage()

    expect(container.textContent).toContain("previous refresh")
    expect(container.textContent).toContain("current AI settings")
    expect(container.textContent?.toLowerCase()).not.toContain("anthropic")
    expect(container.textContent).not.toContain("Missing API key")
    // ranking still visible
    expect(container.textContent).toContain("Sparse Attention")
    expect(container.textContent).toContain("Diffusion Priors")

    cleanup()
  })
})

describe("TrendingPage — dataError", () => {
  it("surfaces a deterministic-layer failure the same way, and still shows whatever ranked", async () => {
    loadBoardMock.mockResolvedValue(
      board({ dataError: "Machine Learning: earlier-window count failed (openalex 429)" }),
    )
    isStaleMock.mockReturnValue(false)
    anchorsMatchBoardMock.mockReturnValue(true)

    const { container, cleanup } = await renderPage()

    expect(container.textContent).toContain("openalex 429")
    expect(container.textContent).toContain("Sparse Attention")

    cleanup()
  })

  it("says nothing about data failures when there were none", async () => {
    loadBoardMock.mockResolvedValue(board())
    isStaleMock.mockReturnValue(false)
    anchorsMatchBoardMock.mockReturnValue(true)

    const { container, cleanup } = await renderPage()

    expect(container.textContent).not.toMatch(/couldn’t be measured/i)

    cleanup()
  })
})

describe("TrendingPage — reconnecting to background work", () => {
  it("keeps the cached board while restoring a running refresh and its completion without another POST", async () => {
    loadBoardMock.mockResolvedValue(board())
    let finish!: () => void
    observeSkillJobMock.mockImplementation(async (_key, update) => {
      update({ status: "running", progress: { field: "Neuroscience" } })
      await new Promise<void>(resolve => { finish = resolve })
      update({ status: "completed", result: board({ overview: { ...board().overview, totalRecent: 999 } }) })
    })
    const { container, cleanup } = await renderPage()
    expect(container.textContent).toContain("Sparse Attention")
    expect(container.textContent).toContain("Gathering trends… (Neuroscience)")
    expect(container.querySelector("button:disabled")?.textContent).toBe("Refreshing…")
    await act(async () => { finish() })
    expect(container.textContent).toContain("999")
    expect(container.textContent).not.toContain("Refreshing…")
    expect(refreshTrendingDashboardMock).not.toHaveBeenCalled()
    cleanup()
  })

  it("shows a saved failure without automatically spending on another refresh", async () => {
    observeSkillJobMock.mockImplementation(async (_key, update) => {
      update({ status: "interrupted", error: "Server restarted", updatedAt: "2026-10-04" })
    })
    const { container, cleanup } = await renderPage()
    expect(container.textContent).toContain("Server restarted")
    expect(refreshTrendingDashboardMock).not.toHaveBeenCalled()
    cleanup()
  })

  it("preserves cached topics if reconnecting fails", async () => {
    loadBoardMock.mockResolvedValue(board())
    observeSkillJobMock.mockRejectedValue(new Error("Could not reconnect"))
    const { container, cleanup } = await renderPage()
    expect(container.textContent).toContain("Sparse Attention")
    expect(container.textContent).toContain("Could not reconnect")
    expect(refreshTrendingDashboardMock).not.toHaveBeenCalled()
    cleanup()
  })

  it("ignores a stale failed job when scopeStale is true and refreshes for the new fields", async () => {
    const oldBoard = board({ anchors: [{ id: "https://openalex.org/fields/17", label: "Computer Science" }] })
    const newBoard = board({ anchors: [{ id: "https://openalex.org/fields/28", label: "Neuroscience" }] })
    loadBoardMock.mockResolvedValue(oldBoard)
    anchorsMatchBoardMock.mockReturnValue(false)
    loadTrendingSettingsRemoteMock.mockResolvedValue(
      trendingSettings({
        anchors: [{ id: "https://openalex.org/fields/28", label: "Neuroscience" }],
        anchorsOverridden: true,
      }),
    )
    observeSkillJobMock.mockImplementation(async (_key, update) => {
      update({ status: "failed", error: "Old failure from previous scope", updatedAt: "2026-10-04" })
    })
    refreshTrendingDashboardMock.mockResolvedValue(newBoard)

    const { container, cleanup } = await renderPage()

    expect(refreshTrendingDashboardMock).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain("Neuroscience")
    expect(container.textContent).not.toContain("Old failure from previous scope")
    cleanup()
  })
})

describe("TrendingPage — auto-selected badge & live settings updates", () => {
  it("shows an Auto-selected from your profile badge with Change fields button when anchorsOverridden is false, and hides it when overridden", async () => {
    loadBoardMock.mockResolvedValue(board())
    loadTrendingSettingsRemoteMock.mockResolvedValue(trendingSettings({ anchorsOverridden: false }))

    const first = await renderPage()
    expect(first.container.textContent).toContain("Auto-selected from your profile")
    clickByText(first.container, "Change fields")
    expect(openSettingsModalMock).toHaveBeenCalledWith("trending")
    first.cleanup()

    openSettingsModalMock.mockClear()
    loadTrendingSettingsRemoteMock.mockResolvedValue(trendingSettings({ anchorsOverridden: true }))
    const second = await renderPage()
    expect(second.container.textContent).not.toContain("Auto-selected from your profile")
    second.cleanup()
  })

  it("reacts immediately to scispark-trending-settings-changed by clearing stale fields and refreshing", async () => {
    const csBoard = board({ anchors: [{ id: "https://openalex.org/fields/17", label: "Computer Science" }] })
    const neuroBoard = board({
      anchors: [{ id: "https://openalex.org/fields/28", label: "Neuroscience" }],
      overview: { ...board().overview, totalRecent: 777 },
    })
    loadBoardMock.mockResolvedValue(csBoard)
    loadTrendingSettingsRemoteMock.mockResolvedValue(
      trendingSettings({
        anchors: [{ id: "https://openalex.org/fields/17", label: "Computer Science" }],
        anchorsOverridden: false,
      }),
    )
    anchorsMatchBoardMock.mockReturnValue(true)

    const { container, cleanup } = await renderPage()
    expect(container.textContent).toContain("Auto-selected from your profile")
    expect(refreshTrendingDashboardMock).not.toHaveBeenCalled()

    // User saves Neuroscience in Settings modal -> dispatches custom event.
    const nextSettings = trendingSettings({
      anchors: [{ id: "https://openalex.org/fields/28", label: "Neuroscience" }],
      anchorsOverridden: true,
    })
    anchorsMatchBoardMock.mockReturnValue(false)
    refreshTrendingDashboardMock.mockResolvedValue(neuroBoard)

    await act(async () => {
      window.dispatchEvent(new CustomEvent("scispark-trending-settings-changed", { detail: nextSettings }))
      await new Promise((r) => setTimeout(r, 0))
    })

    expect(refreshTrendingDashboardMock).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain("Neuroscience")
    expect(container.textContent).toContain("777")
    expect(container.textContent).not.toContain("Auto-selected from your profile")
    cleanup()
  })

  it("queues a new refresh and ignores stale completion when settings change while a refresh is already in flight", async () => {
    const csBoard = board({
      anchors: [{ id: "https://openalex.org/fields/17", label: "Computer Science" }],
      overview: { ...board().overview, totalRecent: 111 },
    })
    const neuroBoard = board({
      anchors: [{ id: "https://openalex.org/fields/28", label: "Neuroscience" }],
      overview: { ...board().overview, totalRecent: 888 },
    })
    let resolveFirst!: (value: TrendingBoard) => void
    let resolveSecond!: (value: TrendingBoard) => void
    refreshTrendingDashboardMock
      .mockImplementationOnce(() => new Promise<TrendingBoard>((resolve) => { resolveFirst = resolve }))
      .mockImplementationOnce(() => new Promise<TrendingBoard>((resolve) => { resolveSecond = resolve }))

    loadBoardMock.mockResolvedValue(null)
    loadTrendingSettingsRemoteMock.mockResolvedValue(
      trendingSettings({
        anchors: [{ id: "https://openalex.org/fields/17", label: "Computer Science" }],
        anchorsOverridden: false,
      }),
    )

    const { container, cleanup } = await renderPage()
    // First refresh is now in flight.
    expect(refreshTrendingDashboardMock).toHaveBeenCalledTimes(1)

    // User saves Neuroscience while the first refresh is still running.
    const nextSettings = trendingSettings({
      fields: [{ slug: "neuroscience", label: "Neuroscience" }],
      anchors: [{ id: "https://openalex.org/fields/28", label: "Neuroscience" }],
      anchorsOverridden: true,
    })
    await act(async () => {
      window.dispatchEvent(new CustomEvent("scispark-trending-settings-changed", { detail: nextSettings }))
      await new Promise((r) => setTimeout(r, 0))
    })

    // First (stale) refresh resolves — must NOT render Computer Science / 111,
    // and must immediately start the queued refresh for Neuroscience.
    await act(async () => {
      resolveFirst(csBoard)
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(container.textContent).not.toContain("111")
    expect(refreshTrendingDashboardMock).toHaveBeenCalledTimes(2)
    expect(refreshTrendingDashboardMock).toHaveBeenLastCalledWith(
      [{ slug: "neuroscience", label: "Neuroscience" }],
      expect.any(Function),
    )

    // Queued second refresh completes and renders Neuroscience / 888.
    await act(async () => {
      resolveSecond(neuroBoard)
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(container.textContent).toContain("Neuroscience")
    expect(container.textContent).toContain("888")
    expect(container.textContent).not.toContain("111")
    cleanup()
  })

  it("renders a 1-click Enable Trending card without calling refresh when Trending tool is disabled on a new profile", async () => {
    listToolsRemoteMock.mockResolvedValue({
      tools: [
        {
          ref: { packageId: "scispark.builtin", skillId: "trending", version: "1", digest: "a".repeat(64) },
          name: "Trending",
          enabled: false,
          readiness: { status: "ready", reasons: [] },
        },
      ],
    })
    refreshTrendingDashboardMock.mockResolvedValue(board())

    const { container, cleanup } = await renderPage()

    expect(container.textContent).toContain("Trending is currently off for this profile")
    expect(refreshTrendingDashboardMock).not.toHaveBeenCalled()

    await act(async () => {
      clickByText(container, "Enable Trending")
      await new Promise((r) => setTimeout(r, 0))
    })

    expect(updateToolVersionRemoteMock).toHaveBeenCalledWith(
      JSON.stringify(["scispark.builtin", "trending"]),
      expect.objectContaining({ action: "enable", enabled: true }),
    )
    expect(refreshTrendingDashboardMock).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain("Sparse Attention")
    cleanup()
  })

  it("still displays a cached Trending board with a quiet Enable Trending banner when Trending is disabled", async () => {
    listToolsRemoteMock.mockResolvedValue({
      tools: [
        {
          ref: { packageId: "scispark.builtin", skillId: "trending", version: "1", digest: "a".repeat(64) },
          name: "Trending",
          enabled: false,
          readiness: { status: "ready", reasons: [] },
        },
      ],
    })
    loadBoardMock.mockResolvedValue(board())
    isStaleMock.mockReturnValue(true) // even stale cache must not fire background 409 refresh while disabled

    const { container, cleanup } = await renderPage()

    expect(container.textContent).toContain("Sparse Attention")
    expect(container.textContent).toContain("Showing your saved Trending board")
    expect(container.textContent).not.toContain("Trending is currently off for this profile")
    expect(refreshTrendingDashboardMock).not.toHaveBeenCalled()

    await act(async () => {
      clickByText(container, "Enable Trending")
      await new Promise((r) => setTimeout(r, 0))
    })

    expect(updateToolVersionRemoteMock).toHaveBeenCalledWith(
      JSON.stringify(["scispark.builtin", "trending"]),
      expect.objectContaining({ action: "enable", enabled: true }),
    )
    expect(refreshTrendingDashboardMock).toHaveBeenCalledTimes(1)
    expect(container.textContent).not.toContain("Showing your saved Trending board")
    cleanup()
  })

  it("keeps a visible cached board intact when manual Refresh returns a disabled-tool error", async () => {
    loadBoardMock.mockResolvedValue(board())
    refreshTrendingDashboardMock.mockRejectedValueOnce(new Error("This tool is not enabled. Add it from Tools to continue."))

    const { container, cleanup } = await renderPage()
    expect(container.textContent).toContain("Sparse Attention")

    await act(async () => {
      clickByText(container, "Refresh")
      await new Promise((r) => setTimeout(r, 0))
    })

    expect(container.textContent).toContain("Sparse Attention")
    expect(container.textContent).toContain("Enable Trending")
    cleanup()
  })
})
