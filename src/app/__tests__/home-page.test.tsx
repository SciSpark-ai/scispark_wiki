// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { MemoryVaultStorage } from "@/lib/vault/memory-storage"
import { FEED_CACHE_PATH, feedCachePath, type FeedResult } from "@/lib/skills/feed-cache"
import type { ProjectSummary } from "@/lib/projects/types"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({
  vault: null as MemoryVaultStorage | null,
  replace: vi.fn(),
  push: vi.fn(),
  searchParams: new URLSearchParams(),
  listProjects: vi.fn<() => Promise<ProjectSummary[]>>(async () => []),
  refreshFeed: vi.fn(),
  resumeFeedRefresh: vi.fn(async () => null),
}))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mocks.replace, push: mocks.push }),
  useSearchParams: () => mocks.searchParams,
}))

vi.mock("@/lib/vault/get-vault", () => ({
  getOpenVault: async () => mocks.vault!,
}))

vi.mock("@/lib/projects/client", () => ({
  listProjectsRemote: () => mocks.listProjects(),
}))

vi.mock("@/lib/recommendation/client", () => ({
  FEEDBACK_CHANGED_EVENT: "scispark:feedback-changed",
  loadRecommendationFeedback: vi.fn(async () => ({ entries: [], warning: null })),
  clearRecommendationFeedbackRemote: vi.fn(async () => ({ result: null, changesetId: "cs", warnings: [] })),
  sendRecommendationFeedback: vi.fn(async () => ({ result: null, changesetId: "cs", revision: "a".repeat(64), warnings: [] })),
}))

vi.mock("@/lib/skills/feed-client", () => ({
  refreshFeed: mocks.refreshFeed,
  resumeFeedRefresh: mocks.resumeFeedRefresh,
}))

import HomePage from "../page"

function makeFeed(title: string, extra: Partial<FeedResult> = {}): FeedResult {
  return {
    generatedAt: "2026-09-04T12:00:00.000Z",
    items: [
      {
        paper: {
          ids: { arxiv: title.toLowerCase().replace(/\s+/g, "-") },
          title,
          abstract: `${title} abstract.`,
          authors: [{ name: "A. Researcher" }],
          year: 2026,
          date: "2026-09-04",
          venue: "Nature",
          fields: ["neuroscience"],
          source: "arxiv",
        },
        score: 90,
        whyThis: "",
        whyYou: "",
        whyNow: "",
      },
    ],
    costUsd: 0.01,
    strategy: { queries: [{ source: "arxiv", query: "test", rationale: "test" }] },
    stats: { retrieved: 1, ranked: 1 },
    ...extra,
  }
}

function makeProject(id: string, title: string): ProjectSummary {
  return {
    id,
    title,
    description: `${title} description`,
    instructions: "",
    revision: "a".repeat(64),
    createdAt: "2026-09-01",
    updatedAt: "2026-09-04",
    members: [],
    conversations: [],
    counts: { members: 0, papers: 0, notes: 0, conversations: 0 },
  }
}

function mount(): { host: HTMLDivElement; root: Root } {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const root = createRoot(host)
  return { host, root }
}

async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

describe("HomePage research track switcher (Pack 3A)", () => {
  beforeEach(async () => {
    mocks.vault = new MemoryVaultStorage()
    await mocks.vault.write("profile.md", "# Profile\n\n## Research fields\n\n- auditory neuroscience, protein folding\n")
    await mocks.vault.write("interests.md", "# Interests\n\n## Active topics\n\n- ear-EEG\n- diffusion models\n")
    mocks.replace.mockReset()
    mocks.push.mockReset()
    mocks.searchParams = new URLSearchParams()
    mocks.listProjects.mockReset().mockResolvedValue([])
    mocks.refreshFeed.mockReset()
    mocks.resumeFeedRefresh.mockReset().mockResolvedValue(null)
  })

  it("renders the Track Switcher strip, switches per-track caches, and forwards projectId to FeedRefreshBar", async () => {
    await mocks.vault!.write(FEED_CACHE_PATH, JSON.stringify(makeFeed("Global Feed Paper")))
    await mocks.vault!.write(
      feedCachePath("auditory-eeg"),
      JSON.stringify(makeFeed("Auditory Track Paper", { projectId: "auditory-eeg", projectTitle: "Auditory EEG" })),
    )
    mocks.listProjects.mockResolvedValue([
      makeProject("auditory-eeg", "Auditory EEG"),
      makeProject("protein-folding", "Protein Folding"),
    ])

    const { host, root } = mount()
    await act(async () => root.render(<HomePage />))
    await flush()

    const nav = host.querySelector('nav[aria-label="Research tracks"]')
    expect(nav).not.toBeNull()
    expect(nav!.textContent).toContain("All")
    expect(nav!.textContent).toContain("Auditory EEG")
    expect(nav!.textContent).toContain("Protein Folding")
    expect(nav!.querySelector('a[href="/projects"]')?.textContent).toContain("+ Manage tracks")
    expect(host.textContent).toContain("Global Feed Paper")
    expect(host.textContent).not.toContain("Auditory Track Paper")

    // Switch to Auditory EEG track -> loads separate cache & updates URL & re-subscribes FeedRefreshBar with projectId.
    const trackBtn = [...nav!.querySelectorAll("button")].find((b) => b.textContent === "Auditory EEG")!
    await act(async () => { trackBtn.click() })
    await flush()

    expect(mocks.replace).toHaveBeenCalledWith("/?project=auditory-eeg", { scroll: false })
    expect(host.textContent).toContain("Auditory Track Paper")
    expect(host.textContent).not.toContain("Global Feed Paper")
    expect(mocks.resumeFeedRefresh).toHaveBeenCalledWith(
      expect.any(Function),
      fetch,
      expect.any(AbortSignal),
      "2026-09-04T12:00:00.000Z",
      "auditory-eeg",
    )

    // Switch to Protein Folding (no cached feed yet) -> shows track-specific empty state.
    const emptyTrackBtn = [...nav!.querySelectorAll("button")].find((b) => b.textContent === "Protein Folding")!
    await act(async () => { emptyTrackBtn.click() })
    await flush()
    expect(host.textContent).toContain("No feed papers for Protein Folding yet")

    act(() => root.unmount())
    host.remove()
  })

  it("opens directly on the track specified by ?project=<id>", async () => {
    mocks.searchParams = new URLSearchParams("project=auditory-eeg")
    await mocks.vault!.write(FEED_CACHE_PATH, JSON.stringify(makeFeed("Global Feed Paper")))
    await mocks.vault!.write(
      feedCachePath("auditory-eeg"),
      JSON.stringify(makeFeed("Deep-Linked Track Paper", { projectId: "auditory-eeg", projectTitle: "Auditory EEG" })),
    )
    mocks.listProjects.mockResolvedValue([makeProject("auditory-eeg", "Auditory EEG")])

    const { host, root } = mount()
    await act(async () => root.render(<HomePage />))
    await flush()

    expect(host.textContent).toContain("Deep-Linked Track Paper")
    expect(host.textContent).not.toContain("Global Feed Paper")

    act(() => root.unmount())
    host.remove()
  })

  it("shows a quiet dismissible multi-direction prompt when user has 0 projects and multiple interests, and degrades gracefully if listProjects fails", async () => {
    mocks.listProjects.mockRejectedValue(new Error("projects offline"))
    await mocks.vault!.write(FEED_CACHE_PATH, JSON.stringify(makeFeed("Global Feed Paper")))

    const { host, root } = mount()
    await act(async () => root.render(<HomePage />))
    await flush()

    expect(host.textContent).toContain("Global Feed Paper")
    expect(host.textContent).toContain("Tracking multiple directions? Create a Project to keep feeds and graphs separate")

    const dismissBtn = host.querySelector('button[aria-label="Dismiss tip"]') as HTMLButtonElement
    expect(dismissBtn).not.toBeNull()
    await act(async () => { dismissBtn.click() })
    expect(host.textContent).not.toContain("Tracking multiple directions?")

    act(() => root.unmount())
    host.remove()
  })
})
