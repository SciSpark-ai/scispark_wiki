// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from "vitest"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import type { ProjectDetail, ProjectSummary } from "@/lib/projects/types"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const {
  pushMock,
  listProjectsMock,
  getProjectMock,
  listProjectNotesMock,
  previewDeleteProjectMock,
} = vi.hoisted(() => ({
  pushMock: vi.fn(),
  listProjectsMock: vi.fn(),
  getProjectMock: vi.fn(),
  listProjectNotesMock: vi.fn(),
  previewDeleteProjectMock: vi.fn(),
}))

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "proj-1" }),
  useRouter: () => ({ push: pushMock }),
}))

vi.mock("@/lib/projects/client", () => ({
  ProjectApiError: class extends Error {
    status: number
    constructor(message: string, status: number) {
      super(message)
      this.status = status
    }
  },
  listProjectsRemote: listProjectsMock,
  createProjectRemote: vi.fn(),
  getProjectRemote: getProjectMock,
  listProjectNotesRemote: listProjectNotesMock,
  updateProjectRemote: vi.fn(),
  createProjectNoteRemote: vi.fn(),
  updateProjectNoteRemote: vi.fn(),
  deleteProjectNoteRemote: vi.fn(),
  previewDeleteProjectRemote: previewDeleteProjectMock,
  deleteProjectRemote: vi.fn(),
}))

import ProjectsPage from "../page"
import ProjectDetailPage from "../[id]/page"

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.innerHTML = ""
  pushMock.mockReset()
  listProjectsMock.mockReset()
  getProjectMock.mockReset()
  listProjectNotesMock.mockReset()
  previewDeleteProjectMock.mockReset()
})

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!
  setter.call(el, value)
  el.dispatchEvent(new Event("input", { bubbles: true }))
}

const SAMPLE_PROJECT: ProjectDetail = {
  id: "proj-1",
  title: "Sparse Attention",
  description: "Testing paper links and modal accessibility.",
  instructions: "",
  overview: "",
  revision: "rev-1",
  createdAt: "2026-07-11",
  updatedAt: "2026-07-11",
  members: [
    {
      id: "wiki/papers/arxiv-2409-08710",
      path: "wiki/papers/arxiv-2409-08710.md",
      title: "<i>Sparse</i> Transformers &amp; Memory",
      type: "paper",
      revision: "r1",
    },
  ],
  conversations: [],
  counts: { members: 1, papers: 1, notes: 0, conversations: 0 },
}

describe("ProjectsPage modal accessibility", () => {
  it("opens Create project modal with dialog semantics, scrollable container, focus containment, and Escape close", async () => {
    listProjectsMock.mockResolvedValue([] as ProjectSummary[])

    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)

    await act(async () => root.render(<ProjectsPage />))

    const newBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("New project"),
    )!
    await act(async () => newBtn.click())

    const dialog = host.querySelector('[role="dialog"][aria-label="Create project"]') as HTMLElement
    expect(dialog).not.toBeNull()
    expect(dialog.getAttribute("aria-modal")).toBe("true")
    expect(dialog.className).toContain("max-h-[90vh]")
    expect(dialog.className).toContain("overflow-y-auto")

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    })
    expect(host.querySelector('[role="dialog"][aria-label="Create project"]')).toBeNull()
  })
})

describe("ProjectDetailPage paper links and modals", () => {
  it("links paper members to /paper/[slug] with displayTitle()", async () => {
    getProjectMock.mockResolvedValue(SAMPLE_PROJECT)
    listProjectNotesMock.mockResolvedValue([])

    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)

    await act(async () => root.render(<ProjectDetailPage />))

    const paperLink = Array.from(host.querySelectorAll("a")).find((a) =>
      a.getAttribute("href")?.startsWith("/paper/"),
    )
    expect(paperLink).toBeDefined()
    expect(paperLink?.getAttribute("href")).toBe("/paper/arxiv-2409-08710")
    expect(paperLink?.textContent).toContain("Sparse Transformers & Memory")

    // Hub deep-links to Track feed, Graph, and Wiki
    const anchors = Array.from(host.querySelectorAll("a"))
    expect(anchors.find((a) => a.textContent?.includes("Track feed"))?.getAttribute("href")).toBe("/?project=proj-1")
    expect(anchors.find((a) => a.textContent?.includes("View in Graph"))?.getAttribute("href")).toBe("/viz?project=proj-1")
    expect(anchors.find((a) => a.textContent?.includes("View in Wiki"))?.getAttribute("href")).toBe("/wiki?project=proj-1")
  })

  it("gives Edit project, New note, and Delete project modals dialog semantics, scroll, stable focus, and Escape close", async () => {
    getProjectMock.mockResolvedValue(SAMPLE_PROJECT)
    listProjectNotesMock.mockResolvedValue([])
    previewDeleteProjectMock.mockResolvedValue({
      id: "proj-1",
      revision: "rev-1",
      previewRevision: "prev-1",
      files: [{ path: "wiki/projects/proj-1.md", operation: "delete" }],
    })

    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)

    await act(async () => root.render(<ProjectDetailPage />))

    // 1. Edit project modal
    const editBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Edit")!
    await act(async () => editBtn.click())
    const editDialog = host.querySelector('[role="dialog"][aria-label="Edit project"]') as HTMLElement
    expect(editDialog).not.toBeNull()
    expect(editDialog.getAttribute("aria-modal")).toBe("true")
    expect(editDialog.className).toContain("max-h-[90vh]")
    expect(editDialog.className).toContain("overflow-y-auto")

    // Typing in title keeps focus on the input (close callback is stable).
    const titleInput = editDialog.querySelector("input") as HTMLInputElement
    titleInput.focus()
    await act(async () => setInputValue(titleInput, "Sparse Attention v2"))
    expect(document.activeElement).toBe(titleInput)

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    })
    expect(host.querySelector('[role="dialog"][aria-label="Edit project"]')).toBeNull()

    // 2. New note modal
    const notesTab = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Notes"),
    )!
    await act(async () => notesTab.click())
    const newNoteBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("New note"),
    )!
    await act(async () => newNoteBtn.click())
    const noteDialog = host.querySelector('[role="dialog"][aria-label="New note"]') as HTMLElement
    expect(noteDialog).not.toBeNull()
    expect(noteDialog.className).toContain("max-h-[90vh]")
    expect(noteDialog.className).toContain("overflow-y-auto")

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    })
    expect(host.querySelector('[role="dialog"][aria-label="New note"]')).toBeNull()

    // 3. Delete project modal
    const deleteBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Delete")!
    await act(async () => deleteBtn.click())
    const deleteDialog = host.querySelector('[role="dialog"][aria-label="Delete project"]') as HTMLElement
    expect(deleteDialog).not.toBeNull()
    expect(deleteDialog.className).toContain("max-h-[90vh]")
    expect(deleteDialog.className).toContain("overflow-y-auto")

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    })
    expect(host.querySelector('[role="dialog"][aria-label="Delete project"]')).toBeNull()
  })
})
