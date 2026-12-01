// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { joinPageText } from "@/lib/reader/pdf-text"
import type { SurfaceSelection } from "../HtmlSurface"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

interface MockPageSpec {
  width: number
  height: number
  items: Array<{ str: string }>
  withLineBreaks?: boolean
  deferRender?: boolean
}

interface MockPageRecord {
  renderCalls: number
  cancelCalls: number
  cleanupCalls: number
  scales: number[]
  resolveRender?: () => void
  rejectRender?: (err: Error) => void
}

let mockPages: MockPageSpec[] = []
let pageRecords: MockPageRecord[] = []
let destroyLoadingTaskSpy = vi.fn()

vi.mock("pdfjs-dist", () => {
  class MockTextLayer {
    textDivs: HTMLSpanElement[] = []
    private container: HTMLElement
    private items: Array<{ str: string }>
    private withLineBreaks: boolean

    constructor(opts: {
      textContentSource: { items: Array<{ str: string }>; __withLineBreaks?: boolean }
      container: HTMLElement
    }) {
      this.container = opts.container
      this.items = opts.textContentSource.items
      this.withLineBreaks = Boolean(opts.textContentSource.__withLineBreaks)
    }

    cancel() {}

    async render() {
      this.container.replaceChildren()
      this.textDivs = []
      this.items.forEach((item, idx) => {
        const span = document.createElement("span")
        span.textContent = item.str
        this.container.appendChild(span)
        this.textDivs.push(span)
        if (this.withLineBreaks && idx < this.items.length - 1) {
          this.container.appendChild(document.createElement("br"))
        }
      })
      const endOfContent = document.createElement("div")
      endOfContent.className = "endOfContent"
      this.container.appendChild(endOfContent)
    }
  }

  return {
    GlobalWorkerOptions: { workerSrc: "" },
    TextLayer: MockTextLayer,
    getDocument: () => {
      const promise = Promise.resolve({
        numPages: mockPages.length,
        getPage: async (pageNumber: number) => {
          const spec = mockPages[pageNumber - 1]
          const record = pageRecords[pageNumber - 1]
          return {
            getViewport: ({ scale }: { scale: number }) => ({
              width: spec.width * scale,
              height: spec.height * scale,
              scale,
              rotation: 0,
              rawDims: { pageWidth: spec.width, pageHeight: spec.height, pageX: 0, pageY: 0 },
            }),
            render: ({ viewport }: { viewport: { scale: number } }) => {
              record.renderCalls += 1
              record.scales.push(viewport.scale)
              let rejectFn: ((err: Error) => void) | undefined
              let resolveFn: (() => void) | undefined
              const renderPromise = spec.deferRender
                ? new Promise<void>((resolve, reject) => {
                    resolveFn = resolve
                    rejectFn = reject
                  })
                : Promise.resolve()
              record.resolveRender = resolveFn
              record.rejectRender = rejectFn
              return {
                promise: renderPromise,
                cancel: () => {
                  record.cancelCalls += 1
                  const err = new Error("Rendering cancelled")
                  err.name = "RenderingCancelledException"
                  rejectFn?.(err)
                },
              }
            },
            getTextContent: async () => ({
              items: spec.items,
              __withLineBreaks: spec.withLineBreaks,
            }),
            cleanup: () => {
              record.cleanupCalls += 1
              return true
            },
          }
        },
      })
      return {
        promise,
        destroy: () => {
          destroyLoadingTaskSpy()
          return Promise.resolve()
        },
      }
    },
  }
})

import PdfSurface, { computePageScale, domPointToOffset, type PageLayout } from "../PdfSurface"

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = []
  observed: Element[] = []
  disconnected = false
  constructor(private callback: IntersectionObserverCallback) {
    FakeIntersectionObserver.instances.push(this)
  }
  observe(el: Element) {
    this.observed.push(el)
  }
  unobserve(el: Element) {
    this.observed = this.observed.filter((item) => item !== el)
  }
  disconnect() {
    this.disconnected = true
  }
  takeRecords(): IntersectionObserverEntry[] {
    return []
  }
  trigger(target: Element, isIntersecting: boolean) {
    this.callback(
      [{ target, isIntersecting } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    )
  }
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = []
  observed: Element[] = []
  disconnected = false
  constructor(private callback: ResizeObserverCallback) {
    FakeResizeObserver.instances.push(this)
  }
  observe(el: Element) {
    this.observed.push(el)
  }
  unobserve() {}
  disconnect() {
    this.disconnected = true
  }
  fire() {
    this.callback([], this as unknown as ResizeObserver)
  }
}

let roots: Root[] = []

function mount(el: React.ReactElement) {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => root.render(el))
  roots.push(root)
  return { host, root, rerender: (next: React.ReactElement) => act(() => root.render(next)) }
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function setupPages(specs: MockPageSpec[]) {
  mockPages = specs
  pageRecords = specs.map(() => ({
    renderCalls: 0,
    cancelCalls: 0,
    cleanupCalls: 0,
    scales: [],
  }))
}

beforeEach(() => {
  FakeIntersectionObserver.instances = []
  FakeResizeObserver.instances = []
  destroyLoadingTaskSpy = vi.fn()
  // jsdom doesn't implement Canvas 2D context by default — provide a minimal stub
  // so PdfSurface exercises page.render(), renderTask.cancel(), and canvas sizing.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({} as CanvasRenderingContext2D)
})

afterEach(() => {
  for (const root of roots) act(() => root.unmount())
  roots = []
  document.body.innerHTML = ""
  window.getSelection()?.removeAllRanges()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("computePageScale", () => {
  it("caps at 1.5 on wide desktops and scales down to fit narrow viewports", () => {
    expect(computePageScale(612, 1200)).toBe(1.5)
    // 375px phone minus 16px gutter = 359px / 612pt ≈ 0.5866
    const narrowScale = computePageScale(612, 375)
    expect(narrowScale).toBeCloseTo(359 / 612, 4)
    expect(612 * narrowScale).toBeLessThanOrEqual(375 - 16 + 0.01)
    // Fallback when layout width is unavailable (e.g. jsdom)
    expect(computePageScale(612, 0)).toBe(1.5)
  })
})

describe("domPointToOffset", () => {
  function buildTwoPageDom() {
    const p0Items = [{ str: "First line" }, { str: "Second line" }]
    const p1Items = [{ str: "Page two" }]
    const j0 = joinPageText(p0Items)
    const j1 = joinPageText(p1Items)
    const layouts: PageLayout[] = [
      { text: j0.text, itemOffsets: j0.itemOffsets, startOffset: 0 },
      { text: j1.text, itemOffsets: j1.itemOffsets, startOffset: j0.text.length + 2 },
    ]
    const fullText = `${j0.text}\n\n${j1.text}`

    const container = document.createElement("div")
    const page0 = document.createElement("div")
    page0.dataset.pageIndex = "0"
    const tl0 = document.createElement("div")
    tl0.dataset.pageIndex = "0"
    const s0 = document.createElement("span")
    s0.dataset.itemIndex = "0"
    s0.textContent = "First line"
    const br = document.createElement("br")
    const s1 = document.createElement("span")
    s1.dataset.itemIndex = "1"
    s1.textContent = "Second line"
    const endOfContent = document.createElement("div")
    endOfContent.className = "endOfContent"
    tl0.append(s0, br, s1, endOfContent)
    page0.append(tl0)

    const page1 = document.createElement("div")
    page1.dataset.pageIndex = "1"
    const tl1 = document.createElement("div")
    tl1.dataset.pageIndex = "1"
    const s2 = document.createElement("span")
    s2.dataset.itemIndex = "0"
    s2.textContent = "Page two"
    tl1.append(s2)
    page1.append(tl1)

    container.append(page0, page1)
    document.body.appendChild(container)
    return { container, tl0, s0, br, s1, endOfContent, tl1, s2, layouts, fullText }
  }

  it("maps range endpoints that land on a <br>, textLayer container, or endOfContent element", () => {
    const { container, tl0, s0, br, s1, endOfContent, layouts, fullText } = buildTwoPageDom()

    // End landing on <br> between span 0 and span 1 maps to end of "First line".
    const start0 = domPointToOffset(s0.firstChild!, 0, layouts, "start", container)
    const endAtBr = domPointToOffset(br, 0, layouts, "end", container)
    expect(start0).toBe(0)
    expect(endAtBr).toBe("First line".length)
    expect(fullText.slice(start0!, endAtBr!)).toBe("First line")

    // Start landing on <br> maps to start of "Second line".
    const startAtBr = domPointToOffset(br, 0, layouts, "start", container)
    const end1 = domPointToOffset(s1.firstChild!, "Second line".length, layouts, "end", container)
    expect(fullText.slice(startAtBr!, end1!)).toBe("Second line")

    // Range landing on textLayer element container (e.g. triple-click / select-all).
    const tlStart = domPointToOffset(tl0, 0, layouts, "start", container)
    const tlEnd = domPointToOffset(tl0, tl0.childNodes.length, layouts, "end", container)
    expect(fullText.slice(tlStart!, tlEnd!)).toBe("First line Second line")

    // Range end landing on pdf.js's trailing .endOfContent div.
    const endAtSentinel = domPointToOffset(endOfContent, 0, layouts, "end", container)
    expect(fullText.slice(start0!, endAtSentinel!)).toBe("First line Second line")

    // Cross-page range landing on the outer pages container.
    const allStart = domPointToOffset(container, 0, layouts, "start", container)
    const allEnd = domPointToOffset(container, container.childNodes.length, layouts, "end", container)
    expect(fullText.slice(allStart!, allEnd!)).toBe("First line Second line\n\nPage two")

    // Unrelated element outside the PDF returns null.
    const outside = document.createElement("div")
    document.body.appendChild(outside)
    expect(domPointToOffset(outside, 0, layouts, "start", container)).toBeNull()
  })
})

describe("PdfSurface", () => {
  it("lazily renders pages only when IntersectionObserver reports them intersecting", async () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver)
    setupPages([
      { width: 600, height: 800, items: [{ str: "Alpha" }] },
      { width: 600, height: 800, items: [{ str: "Beta" }] },
      { width: 600, height: 800, items: [{ str: "Gamma" }] },
    ])

    const onPlainText = vi.fn()
    const { host } = mount(
      <PdfSurface
        bytes={new Uint8Array([1, 2, 3])}
        onPlainText={onPlainText}
        renderHighlights={() => null}
      />,
    )
    await flush()

    // Placeholders exist for all 3 pages, but none have rendered yet until intersection.
    const pageEls = Array.from(host.querySelectorAll<HTMLElement>("[data-page-number]"))
    expect(pageEls).toHaveLength(3)
    expect(pageRecords.map((r) => r.renderCalls)).toEqual([0, 0, 0])

    const io = FakeIntersectionObserver.instances[0]
    expect(io.observed).toHaveLength(3)

    // Intersect only page 1 -> renders page 1 and cleans up page 1.
    io.trigger(pageEls[0], true)
    await flush()
    expect(pageRecords.map((r) => r.renderCalls)).toEqual([1, 0, 0])
    expect(pageRecords[0].cleanupCalls).toBe(1)
    expect(onPlainText).toHaveBeenLastCalledWith("Alpha\n\n\n\n")

    // Intersect page 2 -> lazily renders page 2 and updates plain text.
    io.trigger(pageEls[1], true)
    await flush()
    expect(pageRecords.map((r) => r.renderCalls)).toEqual([1, 1, 0])
    expect(onPlainText).toHaveBeenLastCalledWith("Alpha\n\nBeta\n\n")
  })

  it("falls back to rendering all pages when IntersectionObserver is unavailable", async () => {
    vi.stubGlobal("IntersectionObserver", undefined)
    setupPages([
      { width: 600, height: 800, items: [{ str: "Page one" }] },
      { width: 600, height: 800, items: [{ str: "Page two" }] },
    ])

    const onPlainText = vi.fn()
    mount(
      <PdfSurface
        bytes={new Uint8Array([1, 2, 3])}
        onPlainText={onPlainText}
        renderHighlights={() => null}
      />,
    )
    await flush()

    expect(pageRecords.map((r) => r.renderCalls)).toEqual([1, 1])
    expect(onPlainText).toHaveBeenLastCalledWith("Page one\n\nPage two")
  })

  it("emits selection and clears it with null on selectionchange collapse (fixes stuck SelectionBubble)", async () => {
    vi.stubGlobal("IntersectionObserver", undefined)
    setupPages([
      { width: 600, height: 800, items: [{ str: "Attention" }, { str: "mechanism" }], withLineBreaks: true },
    ])

    const selections: Array<SurfaceSelection | null> = []
    const { host } = mount(
      <PdfSurface
        bytes={new Uint8Array([1, 2, 3])}
        onPlainText={() => {}}
        renderHighlights={() => null}
        onSelectionChange={(sel) => selections.push(sel)}
      />,
    )
    await flush()

    const spans = host.querySelectorAll<HTMLSpanElement>("[data-item-index]")
    const br = host.querySelector("br")!
    expect(spans).toHaveLength(2)

    // Select from span 0 text node across to the <br> element.
    const range = document.createRange()
    range.setStart(spans[0].firstChild!, 0)
    range.setEnd(br, 0)
    range.getBoundingClientRect = () =>
      ({ top: 120, left: 40, bottom: 140, right: 120, width: 80, height: 20, x: 40, y: 120, toJSON: () => ({}) }) as DOMRect
    const sel = window.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)

    act(() => {
      document.dispatchEvent(new Event("selectionchange"))
    })
    expect(selections.at(-1)).toMatchObject({
      start: 0,
      end: "Attention".length,
      text: "Attention",
      rectTop: 120,
      rectLeft: 40,
      rectBottom: 140,
    })

    // Collapse selection (as SelectionBubble does on outside click / scroll) -> emits null.
    sel.removeAllRanges()
    act(() => {
      document.dispatchEvent(new Event("selectionchange"))
    })
    expect(selections.at(-1)).toBeNull()
  })

  it("cancels in-flight renderTask, calls page.cleanup(), and zeroes canvases on unmount", async () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver)
    setupPages([{ width: 600, height: 800, items: [{ str: "Slow page" }], deferRender: true }])

    const { host, root } = mount(
      <PdfSurface
        bytes={new Uint8Array([1, 2, 3])}
        onPlainText={() => {}}
        renderHighlights={() => null}
      />,
    )
    await flush()

    const pageEl = host.querySelector<HTMLElement>("[data-page-number]")!
    const canvas = pageEl.querySelector("canvas")!
    FakeIntersectionObserver.instances[0].trigger(pageEl, true)
    await flush()

    // Render is currently in flight and canvas was sized.
    expect(pageRecords[0].renderCalls).toBe(1)
    expect(canvas.width).toBeGreaterThan(0)
    expect(canvas.height).toBeGreaterThan(0)

    // Unmount while in-flight -> cancel, cleanup, zero canvas, destroy loading task.
    act(() => root.unmount())
    await flush()

    expect(pageRecords[0].cancelCalls).toBe(1)
    expect(pageRecords[0].cleanupCalls).toBeGreaterThanOrEqual(1)
    expect(canvas.width).toBe(0)
    expect(canvas.height).toBe(0)
    expect(destroyLoadingTaskSpy).toHaveBeenCalledTimes(1)
    expect(FakeIntersectionObserver.instances[0].disconnected).toBe(true)
  })

  it("re-renders visible pages with responsive fit-to-width scale on ResizeObserver updates", async () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver)
    vi.stubGlobal("ResizeObserver", FakeResizeObserver)
    setupPages([{ width: 600, height: 800, items: [{ str: "Responsive page" }] }])

    let currentWidth = 1000
    const clientWidthSpy = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => currentWidth)
    try {
      const { host } = mount(
        <PdfSurface
          bytes={new Uint8Array([1, 2, 3])}
          onPlainText={() => {}}
          renderHighlights={() => null}
        />,
      )
      await flush()

      const pageEl = host.querySelector<HTMLElement>("[data-page-number]")!
      FakeIntersectionObserver.instances[0].trigger(pageEl, true)
      await flush()
      expect(pageRecords[0].scales).toEqual([1.5])

      // Shrink viewport to narrow mobile width (376px -> available 360px -> scale 0.6).
      currentWidth = 376
      act(() => {
        FakeResizeObserver.instances[0].fire()
      })
      await flush()

      expect(pageRecords[0].scales).toHaveLength(2)
      expect(pageRecords[0].scales[1]).toBeCloseTo(360 / 600, 4)
      expect(pageEl.style.width).toBe("360px")
    } finally {
      clientWidthSpy.mockRestore()
    }
  })

  it("uses semantic CSS variables and no raw hex colors in PdfSurface.module.css", () => {
    const css = readFileSync(join(process.cwd(), "src/components/reader/PdfSurface.module.css"), "utf8")
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,6}\b/)
    expect(css).toContain("var(--accent-ink)")
    expect(css).toContain("var(--text-muted)")
  })
})
