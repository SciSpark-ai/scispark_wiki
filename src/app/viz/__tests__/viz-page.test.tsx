// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import type { Bundle } from "@/lib/vault/bundle"
import type { Frontmatter, WikiPage } from "@/lib/vault/types"
import type { ProjectSummary } from "@/lib/projects/types"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const {
  replaceMock,
  loadBundleMock,
  loadCitationRefsMock,
  listProjectsMock,
} = vi.hoisted(() => ({
  replaceMock: vi.fn(),
  loadBundleMock: vi.fn(),
  loadCitationRefsMock: vi.fn(),
  listProjectsMock: vi.fn(),
}))

let searchParamsValue = new URLSearchParams()

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: replaceMock }),
  useSearchParams: () => searchParamsValue,
}))

vi.mock("next/dynamic", () => ({
  default: () =>
    function MockGraphView({ graph }: { graph: { nodes: Array<{ id: string; title: string }> } }) {
      return (
        <div data-testid="mock-graph">
          {graph.nodes.map((node) => (
            <span key={node.id}>{node.title}</span>
          ))}
        </div>
      )
    },
}))

vi.mock("@/lib/vault/get-vault", () => ({ getOpenVault: async () => ({}) }))
vi.mock("@/lib/vault/bundle", () => ({
  loadBundle: (...args: unknown[]) => loadBundleMock(...args),
}))
vi.mock("@/lib/viz/citations", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/viz/citations")>()
  return {
    ...actual,
    loadCitationRefs: (...args: unknown[]) => loadCitationRefsMock(...args),
  }
})
vi.mock("@/lib/projects/client", () => ({
  listProjectsRemote: () => listProjectsMock(),
}))

import VizPage from "../page"

const fm = (type: string, title: string, extra: Partial<Frontmatter> = {}): Frontmatter => ({
  type,
  title,
  created: "2024-06-01",
  updated: "2024-06-01",
  tags: [],
  related: [],
  sources: [],
  ...extra,
})

function bundleOf(pages: WikiPage[]): Bundle {
  return { pages: new Map(pages.map((p) => [p.id, p])), links: [], errors: [] }
}

const SAMPLE_PROJECTS: ProjectSummary[] = [
  {
    id: "proj-sparse",
    title: "Sparse Attention",
    description: "",
    instructions: "",
    revision: "r1",
    createdAt: "2026-07-01",
    updatedAt: "2026-07-01",
    members: [],
    conversations: [],
    counts: { members: 1, papers: 1, notes: 0, conversations: 0 },
  },
  {
    id: "proj-audio",
    title: "Auditory Biomarkers",
    description: "",
    instructions: "",
    revision: "r2",
    createdAt: "2026-07-01",
    updatedAt: "2026-07-01",
    members: [],
    conversations: [],
    counts: { members: 1, papers: 1, notes: 0, conversations: 0 },
  },
]

const SAMPLE_BUNDLE = bundleOf([
  {
    id: "wiki/papers/p-sparse",
    path: "wiki/papers/p-sparse.md",
    frontmatter: fm("paper", "Sparse Paper", { year: 2024, projects: ["proj-sparse"] }),
    body: "",
  },
  {
    id: "wiki/papers/p-audio",
    path: "wiki/papers/p-audio.md",
    frontmatter: fm("paper", "Audio Paper", { year: 2023, projects: ["proj-audio"] }),
    body: "",
  },
])

const roots: Root[] = []

beforeEach(() => {
  vi.clearAllMocks()
  searchParamsValue = new URLSearchParams()
  loadBundleMock.mockResolvedValue(SAMPLE_BUNDLE)
  loadCitationRefsMock.mockResolvedValue(new Map())
  listProjectsMock.mockResolvedValue(SAMPLE_PROJECTS)
})

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.innerHTML = ""
})

async function renderVizPage() {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const root = createRoot(host)
  roots.push(root)
  await act(async () => {
    root.render(<VizPage />)
  })
  await act(async () => {})
  return { host, root }
}

describe("VizPage project / direction filter", () => {
  it("applies initial ?project= URL param, persists across lens switches, and resets on Clear filters", async () => {
    searchParamsValue = new URLSearchParams("project=proj-sparse")
    const { host } = await renderVizPage()

    const select = host.querySelector('select[aria-label="Filter by research direction"]') as HTMLSelectElement
    expect(select).not.toBeNull()
    expect(select.value).toBe("proj-sparse")
    expect(host.textContent).toContain("Sparse Paper")
    expect(host.textContent).not.toContain("Audio Paper")

    // Switch lens to Timeline — project scope must persist.
    const timelineBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Timeline")!
    await act(async () => {
      timelineBtn.click()
    })
    expect(select.value).toBe("proj-sparse")
    expect(host.textContent).toContain("Sparse Paper")
    expect(host.textContent).not.toContain("Audio Paper")

    // Switch back to Graph and clear filters.
    const graphBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Graph")!
    await act(async () => {
      graphBtn.click()
    })
    const clearBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Clear filters")!
    await act(async () => {
      clearBtn.click()
    })
    expect(replaceMock).toHaveBeenCalledWith("/viz")
    expect(host.textContent).toContain("Sparse Paper")
    expect(host.textContent).toContain("Audio Paper")
  })

  it("updates URL and visible nodes when selecting a project from the dropdown", async () => {
    const { host } = await renderVizPage()

    expect(host.textContent).toContain("Sparse Paper")
    expect(host.textContent).toContain("Audio Paper")

    const select = host.querySelector('select[aria-label="Filter by research direction"]') as HTMLSelectElement
    await act(async () => {
      select.value = "proj-audio"
      select.dispatchEvent(new Event("change", { bubbles: true }))
    })

    expect(replaceMock).toHaveBeenCalledWith("/viz?project=proj-audio")
    expect(host.textContent).toContain("Audio Paper")
    expect(host.textContent).not.toContain("Sparse Paper")
  })

  it("fails soft when listProjectsRemote rejects without surfacing an error banner", async () => {
    listProjectsMock.mockRejectedValue(new Error("projects offline"))
    const { host } = await renderVizPage()

    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(host.querySelector('select[aria-label="Filter by research direction"]')).toBeNull()
    expect(host.textContent).toContain("Sparse Paper")
    expect(host.textContent).toContain("Audio Paper")
  })
})
