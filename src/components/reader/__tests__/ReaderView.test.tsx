// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryVaultStorage } from "@/lib/vault/memory-storage"
import { createAnchor } from "@/lib/highlights/anchor"
import { addHighlight, listHighlights } from "@/lib/highlights/store"
import { paperKey, type PaperRecord } from "@/lib/papers/types"
import { COMPANION_CLEARANCE } from "@/components/layout/companion-clearance"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("next/navigation", () => ({
  useRouter: () => ({ back: vi.fn(), push: vi.fn() }),
}))

// Render HtmlSurface synchronously in jsdom instead of going through next/dynamic's async loader.
vi.mock("next/dynamic", async () => {
  const { default: HtmlSurface } = await import("../HtmlSurface")
  return {
    default: () => HtmlSurface,
  }
})

import ReaderView from "../ReaderView"

const PASSAGE = "Selective auditory attention lets listeners follow one speaker"
const PAPER_HTML = `<h2>Introduction</h2><p>${PASSAGE} in a crowded room.</p>`
const PAPER: PaperRecord = {
  ids: { arxiv: "2402.00001" },
  title: "Selective Attention in Speech",
  authors: [{ name: "Grace Hopper" }],
  fields: [],
  source: "arxiv",
}

const RANGE_RECT = { left: 40, top: 100, width: 220, height: 20, right: 260, bottom: 120, x: 40, y: 100 }

let roots: Root[] = []

function mount(el: React.ReactElement) {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => root.render(el))
  roots.push(root)
  return { host, root }
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function findButton(container: Element, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll("button")).find((b) => b.textContent === text)
}

beforeEach(() => {
  Range.prototype.getClientRects = function getClientRects() {
    const rects = [RANGE_RECT]
    return Object.assign(rects, { item: (i: number) => rects[i] ?? null }) as unknown as DOMRectList
  }
  Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
    return { left: 10, top: 20, width: 600, height: 800, right: 610, bottom: 820, x: 10, y: 20, toJSON: () => ({}) } as DOMRect
  }
})

afterEach(() => {
  for (const root of roots) act(() => root.unmount())
  roots = []
  document.body.innerHTML = ""
  window.getSelection()?.removeAllRanges()
  vi.restoreAllMocks()
})

async function seedReaderWithHighlight() {
  const storage = new MemoryVaultStorage()
  const surfaceText = `Introduction${PASSAGE} in a crowded room.`
  const start = surfaceText.indexOf(PASSAGE)
  await addHighlight(storage, paperKey(PAPER), {
    id: "h_existing",
    anchor: createAnchor(surfaceText, start, start + PASSAGE.length),
    color: "yellow",
    note: "",
    createdTs: "2026-10-01T00:00:00.000Z",
  })

  const { host } = mount(
    <ReaderView
      paper={PAPER}
      content={{ kind: "html", html: PAPER_HTML, snapshotPath: "sources/arxiv-2402-00001.html" }}
      storage={storage}
    />,
  )
  await flush()
  await flush()
  return { host, storage }
}

describe("ReaderView active HTML reading", () => {
  it("renders BackLink and applies COMPANION_CLEARANCE on the active reader pane", async () => {
    const { host } = await seedReaderWithHighlight()

    const backLink = host.querySelector<HTMLAnchorElement>('a[href="/paper/2402-00001"]')
    expect(backLink).not.toBeNull()
    expect(backLink?.textContent).toContain("Back")

    const scrollContainer = host.querySelector(`.${COMPANION_CLEARANCE}`)
    expect(scrollContainer).not.toBeNull()
  })

  it("does not permanently delete a highlight on single click; requires explicit confirmation and supports Cancel, Escape, and outside-click dismiss", async () => {
    const { host, storage } = await seedReaderWithHighlight()
    const key = paperKey(PAPER)

    const surface = host.querySelector<HTMLElement>(".reader-surface")!
    expect(host.querySelectorAll('span[role="button"]')).toHaveLength(1)

    // 1. Single click over the highlight opens the confirmation popover WITHOUT deleting.
    act(() => {
      surface.dispatchEvent(new MouseEvent("click", { clientX: 100, clientY: 110, bubbles: true }))
    })
    const dialog = host.querySelector('[role="dialog"][aria-label="Remove highlight"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.textContent).toContain("Remove highlight?")
    expect(await listHighlights(storage, key)).toHaveLength(1)

    // 2. Clicking Cancel dismisses without deleting.
    act(() => {
      findButton(dialog!, "Cancel")!.click()
    })
    expect(host.querySelector('[role="dialog"][aria-label="Remove highlight"]')).toBeNull()
    expect(await listHighlights(storage, key)).toHaveLength(1)

    // 3. Re-open and press Escape -> dismisses without deleting.
    act(() => {
      surface.dispatchEvent(new MouseEvent("click", { clientX: 100, clientY: 110, bubbles: true }))
    })
    expect(host.querySelector('[role="dialog"][aria-label="Remove highlight"]')).not.toBeNull()
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    })
    expect(host.querySelector('[role="dialog"][aria-label="Remove highlight"]')).toBeNull()
    expect(await listHighlights(storage, key)).toHaveLength(1)

    // 4. Re-open and click outside -> dismisses without deleting.
    act(() => {
      surface.dispatchEvent(new MouseEvent("click", { clientX: 100, clientY: 110, bubbles: true }))
    })
    expect(host.querySelector('[role="dialog"][aria-label="Remove highlight"]')).not.toBeNull()
    act(() => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
    })
    expect(host.querySelector('[role="dialog"][aria-label="Remove highlight"]')).toBeNull()
    expect(await listHighlights(storage, key)).toHaveLength(1)

    // 5. Re-open and click Remove -> deletes the highlight from storage and DOM.
    act(() => {
      surface.dispatchEvent(new MouseEvent("click", { clientX: 100, clientY: 110, bubbles: true }))
    })
    const confirmDialog = host.querySelector('[role="dialog"][aria-label="Remove highlight"]')!
    act(() => {
      findButton(confirmDialog, "Remove")!.click()
    })
    await flush()

    expect(host.querySelector('[role="dialog"][aria-label="Remove highlight"]')).toBeNull()
    expect(await listHighlights(storage, key)).toHaveLength(0)
    expect(host.querySelectorAll('span[role="button"]')).toHaveLength(0)
  })
})
