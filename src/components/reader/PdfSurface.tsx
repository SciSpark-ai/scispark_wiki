"use client";

import { useEffect, useRef, useState, useCallback, type ReactNode } from "react";
import { joinPageText } from "@/lib/reader/pdf-text";
import type { SurfaceSelection } from "./HtmlSurface";
import styles from "./PdfSurface.module.css";

export interface PdfSurfaceProps {
  bytes: Uint8Array;
  /** Concatenated selectable text for the rendered document pages, emitted as
   * pages finish rendering — the anchor core (DOM-agnostic) works identically
   * against this string as it does for the HTML surface. */
  onPlainText: (text: string) => void;
  /** Overlay hook: called with the same surface text passed to
   * `onPlainText` once it is known; its return value is rendered above the
   * pages. */
  renderHighlights: (surfaceText: string) => ReactNode;
  /** Legacy callback invoked on non-empty selections. Prefer `onSelectionChange`
   * so collapsed selections and outside clicks also clear the selection bubble. */
  onSelect?: (start: number, end: number, selectedText: string) => void;
  /** Called with the current selection whenever the user completes a
   * non-collapsed selection inside the surface, or `null` when the selection
   * is collapsed or cleared (mirrors `HtmlSurface.onSelectionChange`). */
  onSelectionChange?: (selection: SurfaceSelection | null) => void;
}

/** Separator inserted between pages' text in the concatenated surface
 * string. Chosen to be visually distinct in a plain-text dump without
 * perturbing single-page offset math (joinPageText itself never emits
 * anything but a single space). */
const PAGE_SEPARATOR = "\n\n";

/** Default render scale (CSS px per PDF unit) when container width is unknown. */
const DEFAULT_RENDER_SCALE = 1.5;
/** Maximum fit-to-width scale so pages stay crisp without oversizing on ultrawide monitors. */
const MAX_RENDER_SCALE = 1.5;
/** Minimum fit-to-width scale so pages stay readable on narrow viewports. */
const MIN_RENDER_SCALE = 0.25;
/** Horizontal padding subtracted from container width when fitting a page. */
const HORIZONTAL_GUTTER = 16;
/** Ignore minor width fluctuations (e.g. scrollbar show/hide). */
const RESIZE_THRESHOLD_PX = 8;

type LoadState = { status: "loading" } | { status: "ready" } | { status: "error"; message: string };

export interface PageLayout {
  /** This page's text as produced by joinPageText. */
  text: string;
  /** itemOffsets from joinPageText, one per getTextContent() item. */
  itemOffsets: number[];
  /** Offset of this page's text within the full concatenated surface
   * string (i.e. where `text` begins after all earlier pages + separators). */
  startOffset: number;
}

/** Minimal shape of the pdf.js namespace this component actually uses,
 * kept local so nothing here needs a value-level `import "pdfjs-dist"` at
 * module scope (pdf.js touches DOMMatrix/canvas and must never load outside
 * the browser — see the M6 plan's SSR constraint for this task). */
type PdfjsModule = typeof import("pdfjs-dist");
type PdfLoadingTask = ReturnType<PdfjsModule["getDocument"]>;
type PdfDocumentProxy = Awaited<PdfLoadingTask["promise"]>;
type PdfPageProxy = Awaited<ReturnType<PdfDocumentProxy["getPage"]>>;
type PdfRenderTask = ReturnType<PdfPageProxy["render"]>;

interface PageSlot {
  pageNumber: number;
  pageIndex: number;
  pageEl: HTMLDivElement;
  canvas: HTMLCanvasElement;
  textLayerDiv: HTMLDivElement;
  baseWidth: number;
  baseHeight: number;
  renderedScale: number | null;
  rendering: boolean;
  renderingScale: number | null;
  renderingGen: number;
  renderToken: number;
  visible: boolean;
  activeRenderTask: PdfRenderTask | null;
  activeTextLayer: { cancel?: () => void } | null;
  activePage: PdfPageProxy | null;
}

/** Computes a responsive fit-to-width render scale for a PDF page, capped at
 * `MAX_RENDER_SCALE` on wide viewports and falling back to `DEFAULT_RENDER_SCALE`
 * when layout width is unavailable (e.g. jsdom). */
export function computePageScale(baseWidth: number, containerWidth: number): number {
  if (baseWidth <= 0 || containerWidth <= 0) return DEFAULT_RENDER_SCALE;
  const available = Math.max(1, containerWidth - HORIZONTAL_GUTTER);
  const fit = available / baseWidth;
  return Math.min(MAX_RENDER_SCALE, Math.max(MIN_RENDER_SCALE, fit));
}

function isRenderingCancelledError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "RenderingCancelledException" || err.name === "AbortException")
  );
}

function itemBounds(itemEl: HTMLElement, layouts: PageLayout[]): { start: number; end: number } | null {
  const pageEl = itemEl.closest<HTMLElement>("[data-page-index]");
  if (!pageEl) return null;

  const pageIndex = Number(pageEl.dataset.pageIndex);
  const itemIndex = Number(itemEl.dataset.itemIndex);
  const layout = layouts[pageIndex];
  if (!layout || Number.isNaN(itemIndex)) return null;

  const itemStart = layout.itemOffsets[itemIndex];
  if (itemStart == null) return null;

  const start = layout.startOffset + itemStart;
  const length = itemEl.textContent?.length ?? 0;
  return { start, end: start + length };
}

function textOffsetWithin(root: HTMLElement, target: Node, offset: number): number {
  if (target.nodeType === Node.TEXT_NODE) {
    let total = 0;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let current = walker.nextNode();
    while (current) {
      if (current === target) {
        const len = current.textContent?.length ?? 0;
        return total + Math.max(0, Math.min(offset, len));
      }
      total += current.textContent?.length ?? 0;
      current = walker.nextNode();
    }
    return total;
  }

  let total = 0;
  if (target !== root) {
    let cur: Node | null = target;
    while (cur && cur !== root) {
      let prev = cur.previousSibling;
      while (prev) {
        total += prev.textContent?.length ?? 0;
        prev = prev.previousSibling;
      }
      cur = cur.parentNode;
    }
  }

  const maxChild = Math.max(0, Math.min(offset, target.childNodes.length));
  for (let i = 0; i < maxChild; i += 1) {
    total += target.childNodes[i].textContent?.length ?? 0;
  }
  return total;
}

function findFirstItemIn(root: Node): HTMLElement | null {
  if (root.nodeType !== Node.ELEMENT_NODE) return null;
  const el = root as HTMLElement;
  if (el.hasAttribute("data-item-index")) return el;
  return el.querySelector<HTMLElement>("[data-item-index]");
}

function findLastItemIn(root: Node): HTMLElement | null {
  if (root.nodeType !== Node.ELEMENT_NODE) return null;
  const el = root as HTMLElement;
  if (el.hasAttribute("data-item-index")) return el;
  const all = el.querySelectorAll<HTMLElement>("[data-item-index]");
  return all.length > 0 ? all[all.length - 1] : null;
}

function findAdjacentItem(
  node: Node,
  offset: number,
  direction: "forward" | "backward",
  boundaryRoot: Node,
): HTMLElement | null {
  if (node.nodeType === Node.ELEMENT_NODE) {
    if (direction === "forward") {
      for (let i = Math.max(0, offset); i < node.childNodes.length; i += 1) {
        const found = findFirstItemIn(node.childNodes[i]);
        if (found) return found;
      }
    } else {
      for (let i = Math.min(offset, node.childNodes.length) - 1; i >= 0; i -= 1) {
        const found = findLastItemIn(node.childNodes[i]);
        if (found) return found;
      }
    }
  }

  let cur: Node | null = node;
  while (cur && cur !== boundaryRoot && cur.parentNode) {
    let sib = direction === "forward" ? cur.nextSibling : cur.previousSibling;
    while (sib) {
      const found = direction === "forward" ? findFirstItemIn(sib) : findLastItemIn(sib);
      if (found) return found;
      sib = direction === "forward" ? sib.nextSibling : sib.previousSibling;
    }
    cur = cur.parentNode;
  }

  return null;
}

/**
 * Maps a DOM selection endpoint (a Range's start/end container + offset)
 * back to an index into the full concatenated surface string.
 *
 * Handles text nodes inside `[data-item-index]` spans as well as element
 * boundary points that land on pdf.js `<br>` line-break elements,
 * `.endOfContent`, `.textLayer` containers, or page wrappers.
 *
 * Returns null when the point isn't inside a tracked PDF page/container
 * rather than guessing.
 */
export function domPointToOffset(
  node: Node,
  offset: number,
  layouts: PageLayout[],
  bias: "start" | "end" = "start",
  container?: HTMLElement | null,
): number | null {
  const element =
    node.nodeType === Node.TEXT_NODE
      ? node.parentElement
      : node.nodeType === Node.ELEMENT_NODE
        ? (node as HTMLElement)
        : null;
  if (!element) return null;

  const itemEl = element.closest<HTMLElement>("[data-item-index]");
  if (itemEl) {
    const bounds = itemBounds(itemEl, layouts);
    if (!bounds) return null;
    const within = Math.min(textOffsetWithin(itemEl, node, offset), bounds.end - bounds.start);
    return bounds.start + within;
  }

  // Range endpoint landed on a non-item node (e.g. a `<br>` between lines,
  // `.endOfContent`, `.textLayer` container, or `.pages` wrapper). Resolve to
  // the nearest tracked item inside the PDF surface.
  let boundaryRoot: Node | null = null;
  if (container && container.contains(node)) {
    boundaryRoot = container;
  } else {
    const pageEl = element.closest<HTMLElement>("[data-page-index]");
    if (pageEl) {
      boundaryRoot = pageEl;
    } else if (element.querySelector("[data-page-index]")) {
      boundaryRoot = element;
    }
  }
  if (!boundaryRoot) return null;

  const primaryDir = bias === "start" ? "forward" : "backward";
  const fallbackDir = bias === "start" ? "backward" : "forward";

  const primaryItem = findAdjacentItem(node, offset, primaryDir, boundaryRoot);
  if (primaryItem) {
    const bounds = itemBounds(primaryItem, layouts);
    if (bounds) return primaryDir === "forward" ? bounds.start : bounds.end;
  }

  const fallbackItem = findAdjacentItem(node, offset, fallbackDir, boundaryRoot);
  if (fallbackItem) {
    const bounds = itemBounds(fallbackItem, layouts);
    if (bounds) return fallbackDir === "forward" ? bounds.start : bounds.end;
  }

  return null;
}

/**
 * Renders a PDF's pages lazily via `IntersectionObserver` to canvas + a
 * positioned, selectable text layer (pdf.js's `TextLayer`), scales pages to
 * fit the available width, and maps DOM text selections (and collapses via
 * `selectionchange`) back to `[start, end)` offsets in the concatenated text.
 *
 * Must only ever run in the browser: pdf.js touches `DOMMatrix`/canvas, so
 * the pdfjs-dist import happens inside this effect (never at module scope),
 * and callers MUST load this component via
 * `next/dynamic(() => import("./PdfSurface"), { ssr: false })`.
 */
export default function PdfSurface({
  bytes,
  onPlainText,
  renderHighlights,
  onSelect,
  onSelectionChange,
}: PdfSurfaceProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const layoutsRef = useRef<PageLayout[]>([]);
  const fullTextRef = useRef<string>("");
  const hadSelectionRef = useRef(false);

  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [plainText, setPlainText] = useState<string | null>(null);

  // Callback props are read from refs inside effects/handlers so identity churn
  // on parent renders never reloads the PDF or re-subscribes listeners.
  const onPlainTextRef = useRef(onPlainText);
  const onSelectRef = useRef(onSelect);
  const onSelectionChangeRef = useRef(onSelectionChange);
  useEffect(() => {
    onPlainTextRef.current = onPlainText;
  }, [onPlainText]);
  useEffect(() => {
    onSelectRef.current = onSelect;
  }, [onSelect]);
  useEffect(() => {
    onSelectionChangeRef.current = onSelectionChange;
  }, [onSelectionChange]);

  useEffect(() => {
    let cancelled = false;
    let loadingTask: PdfLoadingTask | null = null;
    let cachedFirstPage: PdfPageProxy | null = null;
    let intersectionObserver: IntersectionObserver | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let renderGeneration = 0;
    let publishedOnce = false;
    const slots: PageSlot[] = [];
    const slotByEl = new Map<Element, PageSlot>();
    const containerNode = containerRef.current;

    function releaseSlotResources(slot: PageSlot) {
      slot.renderToken += 1;
      try {
        slot.activeRenderTask?.cancel();
      } catch {
        // Ignore cancellation errors on already-settled tasks.
      }
      slot.activeRenderTask = null;
      try {
        slot.activeTextLayer?.cancel?.();
      } catch {
        // Ignore cancellation errors.
      }
      slot.activeTextLayer = null;
      try {
        slot.activePage?.cleanup?.();
      } catch {
        // Ignore cleanup errors.
      }
      slot.activePage = null;
      slot.canvas.width = 0;
      slot.canvas.height = 0;
      slot.renderedScale = null;
      slot.rendering = false;
      slot.renderingScale = null;
    }

    async function run() {
      setState({ status: "loading" });
      setPlainText(null);
      fullTextRef.current = "";
      layoutsRef.current = [];
      if (hadSelectionRef.current) {
        hadSelectionRef.current = false;
        onSelectionChangeRef.current?.(null);
      }

      const container = containerRef.current;
      const rootEl = rootRef.current;
      if (!container || !rootEl) return;
      container.replaceChildren();

      let measuredWidth = rootEl.clientWidth || container.clientWidth || 0;

      try {
        const pdfjsLib = await import("pdfjs-dist");
        // The dynamic import yields at least one microtask, during which the
        // effect may already have been torn down (e.g. React Strict Mode).
        if (cancelled) return;
        pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
          "pdfjs-dist/build/pdf.worker.min.mjs",
          import.meta.url,
        ).toString();

        // getDocument({data}) transfers ownership of the TypedArray to the
        // worker thread — copy so the caller's `bytes` prop stays intact.
        const data = bytes.slice();
        loadingTask = pdfjsLib.getDocument({ data });
        const doc = await loadingTask.promise;
        if (cancelled) return;

        if (doc.numPages === 0) {
          layoutsRef.current = [];
          fullTextRef.current = "";
          setPlainText("");
          onPlainTextRef.current("");
          setState({ status: "ready" });
          return;
        }

        // Measure page 1 once so placeholders for every page start with realistic
        // aspect ratios before individual pages scroll into view.
        const firstPage = await doc.getPage(1);
        if (cancelled) {
          firstPage.cleanup?.();
          return;
        }
        cachedFirstPage = firstPage;
        const firstBaseViewport = firstPage.getViewport({ scale: 1 });
        const defaultBaseWidth = firstBaseViewport.width || 612;
        const defaultBaseHeight = firstBaseViewport.height || 792;

        const layouts: PageLayout[] = Array.from({ length: doc.numPages }, () => ({
          text: "",
          itemOffsets: [],
          startOffset: 0,
        }));
        layoutsRef.current = layouts;

        const publishPlainText = () => {
          let runningOffset = 0;
          for (const layout of layouts) {
            layout.startOffset = runningOffset;
            runningOffset += layout.text.length + PAGE_SEPARATOR.length;
          }
          const fullText = layouts.map((layout) => layout.text).join(PAGE_SEPARATOR);
          if (!publishedOnce || fullText !== fullTextRef.current) {
            publishedOnce = true;
            fullTextRef.current = fullText;
            setPlainText(fullText);
            onPlainTextRef.current(fullText);
          }
        };

        const renderPageSlot = async (slot: PageSlot, expectedGen: number) => {
          if (cancelled || expectedGen !== renderGeneration) return;
          const targetScale = computePageScale(slot.baseWidth, measuredWidth);
          if (slot.renderedScale === targetScale && !slot.rendering) return;
          if (slot.rendering && slot.renderingScale === targetScale && slot.renderingGen === expectedGen) return;

          releaseSlotResources(slot);
          const token = slot.renderToken;
          slot.textLayerDiv.replaceChildren();
          slot.rendering = true;
          slot.renderingScale = targetScale;
          slot.renderingGen = expectedGen;

          let page: PdfPageProxy | null = null;
          try {
            if (slot.pageNumber === 1 && cachedFirstPage) {
              page = cachedFirstPage;
              cachedFirstPage = null;
            } else {
              page = await doc.getPage(slot.pageNumber);
            }
            if (cancelled || expectedGen !== renderGeneration || slot.renderToken !== token) {
              page.cleanup?.();
              return;
            }
            slot.activePage = page;

            const baseViewport = page.getViewport({ scale: 1 });
            slot.baseWidth = baseViewport.width || slot.baseWidth;
            slot.baseHeight = baseViewport.height || slot.baseHeight;

            const scale = computePageScale(slot.baseWidth, measuredWidth);
            const viewport = page.getViewport({ scale });
            const outputScale = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;

            slot.pageEl.style.width = `${viewport.width}px`;
            slot.pageEl.style.height = `${viewport.height}px`;
            slot.canvas.width = Math.floor(viewport.width * outputScale);
            slot.canvas.height = Math.floor(viewport.height * outputScale);
            slot.canvas.style.width = `${viewport.width}px`;
            slot.canvas.style.height = `${viewport.height}px`;
            slot.textLayerDiv.style.width = `${viewport.width}px`;
            slot.textLayerDiv.style.height = `${viewport.height}px`;
            slot.textLayerDiv.style.setProperty("--total-scale-factor", String(scale));

            const ctx = slot.canvas.getContext("2d");
            if (ctx) {
              const transform = outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined;
              const renderTask = page.render({ canvas: slot.canvas, canvasContext: ctx, viewport, transform });
              slot.activeRenderTask = renderTask;
              await renderTask.promise;
              if (slot.renderToken === token) {
                slot.activeRenderTask = null;
              }
            }
            if (cancelled || expectedGen !== renderGeneration || slot.renderToken !== token) return;

            const textContent = await page.getTextContent();
            if (cancelled || expectedGen !== renderGeneration || slot.renderToken !== token) return;

            const items = textContent.items.filter(
              (item): item is Extract<(typeof textContent.items)[number], { str: string }> =>
                typeof (item as { str?: unknown }).str === "string",
            );

            const textLayer = new pdfjsLib.TextLayer({
              textContentSource: textContent,
              container: slot.textLayerDiv,
              viewport,
            });
            slot.activeTextLayer = textLayer;
            await textLayer.render();
            if (slot.renderToken === token) {
              slot.activeTextLayer = null;
            }
            if (cancelled || expectedGen !== renderGeneration || slot.renderToken !== token) return;

            textLayer.textDivs.forEach((div, idx) => {
              div.dataset.itemIndex = String(idx);
            });

            const { text: pageText, itemOffsets } = joinPageText(items);
            layouts[slot.pageIndex] = {
              text: pageText,
              itemOffsets,
              startOffset: layouts[slot.pageIndex].startOffset,
            };
            slot.renderedScale = scale;
            publishPlainText();
          } catch (err) {
            if (
              cancelled ||
              expectedGen !== renderGeneration ||
              slot.renderToken !== token ||
              isRenderingCancelledError(err)
            ) {
              if (slot.renderToken === token) {
                slot.canvas.width = 0;
                slot.canvas.height = 0;
                slot.renderedScale = null;
              }
              return;
            }
            setState({
              status: "error",
              message: err instanceof Error ? err.message : "Failed to render PDF page.",
            });
          } finally {
            if (page) {
              try {
                page.cleanup?.();
              } catch {
                // Ignore cleanup errors.
              }
            }
            if (slot.renderToken === token) {
              slot.rendering = false;
              slot.renderingScale = null;
              slot.activeRenderTask = null;
              slot.activeTextLayer = null;
              if (slot.activePage === page) {
                slot.activePage = null;
              }
            }
          }
        };

        const initialScale = computePageScale(defaultBaseWidth, measuredWidth);
        for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
          const pageIndex = pageNumber - 1;
          const pageEl = document.createElement("div");
          pageEl.className = styles.page;
          pageEl.style.width = `${defaultBaseWidth * initialScale}px`;
          pageEl.style.height = `${defaultBaseHeight * initialScale}px`;
          pageEl.dataset.pageNumber = String(pageNumber);
          pageEl.dataset.pageIndex = String(pageIndex);

          const canvas = document.createElement("canvas");
          canvas.className = styles.canvas;
          canvas.width = 0;
          canvas.height = 0;
          pageEl.appendChild(canvas);

          const textLayerDiv = document.createElement("div");
          textLayerDiv.className = styles.textLayer;
          textLayerDiv.dataset.pageIndex = String(pageIndex);
          pageEl.appendChild(textLayerDiv);

          container.appendChild(pageEl);

          const slot: PageSlot = {
            pageNumber,
            pageIndex,
            pageEl,
            canvas,
            textLayerDiv,
            baseWidth: defaultBaseWidth,
            baseHeight: defaultBaseHeight,
            renderedScale: null,
            rendering: false,
            renderingScale: null,
            renderingGen: 0,
            renderToken: 0,
            visible: false,
            activeRenderTask: null,
            activeTextLayer: null,
            activePage: null,
          };
          slots.push(slot);
          slotByEl.set(pageEl, slot);
        }

        setState({ status: "ready" });

        // Observe container width changes so pages responsively refit across
        // desktop resize and narrow viewports.
        if (typeof ResizeObserver !== "undefined") {
          resizeObserver = new ResizeObserver(() => {
            if (cancelled) return;
            const nextWidth = rootEl.clientWidth || container.clientWidth || 0;
            if (nextWidth <= 0 || Math.abs(nextWidth - measuredWidth) < RESIZE_THRESHOLD_PX) return;
            measuredWidth = nextWidth;
            renderGeneration += 1;
            const gen = renderGeneration;

            for (const slot of slots) {
              const nextScale = computePageScale(slot.baseWidth, measuredWidth);
              slot.pageEl.style.width = `${slot.baseWidth * nextScale}px`;
              slot.pageEl.style.height = `${slot.baseHeight * nextScale}px`;
              if (slot.renderedScale !== nextScale || slot.rendering) {
                releaseSlotResources(slot);
                slot.textLayerDiv.replaceChildren();
                if (slot.visible) {
                  void renderPageSlot(slot, gen);
                }
              }
            }
          });
          resizeObserver.observe(rootEl);
        }

        if (typeof IntersectionObserver !== "undefined") {
          intersectionObserver = new IntersectionObserver(
            (entries) => {
              if (cancelled) return;
              for (const entry of entries) {
                const slot = slotByEl.get(entry.target);
                if (!slot) continue;
                slot.visible = entry.isIntersecting;
                if (entry.isIntersecting) {
                  void renderPageSlot(slot, renderGeneration);
                }
              }
            },
            { root: null, rootMargin: "600px 0px" },
          );
          for (const slot of slots) {
            intersectionObserver.observe(slot.pageEl);
          }
        } else {
          // Graceful fallback when IntersectionObserver is unavailable (e.g. jsdom).
          const gen = renderGeneration;
          for (const slot of slots) {
            if (cancelled || gen !== renderGeneration) break;
            slot.visible = true;
            await renderPageSlot(slot, gen);
          }
        }
      } catch (err) {
        if (!cancelled && !isRenderingCancelledError(err)) {
          setState({
            status: "error",
            message: err instanceof Error ? err.message : "Failed to load PDF.",
          });
        }
      }
    }

    void run();

    return () => {
      cancelled = true;
      renderGeneration += 1;
      intersectionObserver?.disconnect();
      resizeObserver?.disconnect();
      for (const slot of slots) {
        releaseSlotResources(slot);
      }
      if (cachedFirstPage) {
        try {
          cachedFirstPage.cleanup?.();
        } catch {
          // Ignore cleanup errors.
        }
        cachedFirstPage = null;
      }
      containerNode?.replaceChildren();
      void Promise.resolve(loadingTask?.destroy()).catch(() => {});
    };
    // onPlainText/onSelect/onSelectionChange are read via refs, so identity churn must not reload the PDF.
  }, [bytes]);

  const handleSelection = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;

    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      hadSelectionRef.current = false;
      onSelectionChangeRef.current?.(null);
      return;
    }

    const range = selection.getRangeAt(0);
    if (!container.contains(range.commonAncestorContainer)) {
      if (hadSelectionRef.current) {
        hadSelectionRef.current = false;
        onSelectionChangeRef.current?.(null);
      }
      return;
    }

    const layouts = layoutsRef.current;
    const startOffset = domPointToOffset(range.startContainer, range.startOffset, layouts, "start", container);
    const endOffset = domPointToOffset(range.endContainer, range.endOffset, layouts, "end", container);
    if (startOffset == null || endOffset == null || startOffset >= endOffset) {
      if (hadSelectionRef.current) {
        hadSelectionRef.current = false;
        onSelectionChangeRef.current?.(null);
      }
      return;
    }

    const rect = range.getBoundingClientRect();
    const selectedText = fullTextRef.current.slice(startOffset, endOffset);
    hadSelectionRef.current = true;
    onSelectionChangeRef.current?.({
      start: startOffset,
      end: endOffset,
      text: selectedText,
      rectTop: rect.top,
      rectLeft: rect.left,
      rectBottom: rect.bottom,
    });
    onSelectRef.current?.(startOffset, endOffset, selectedText);
  }, []);

  // Listen to document selectionchange so collapsing the selection (e.g.
  // SelectionBubble outside-click/scroll dismissal or clicking elsewhere)
  // emits null and dismisses the bubble — matching HtmlSurface.
  useEffect(() => {
    document.addEventListener("selectionchange", handleSelection);
    return () => document.removeEventListener("selectionchange", handleSelection);
  }, [handleSelection]);

  return (
    <div ref={rootRef} className={styles.root}>
      {state.status === "loading" && <div className={styles.status}>Loading PDF…</div>}
      {state.status === "error" && (
        <div className={styles.error} role="alert">
          Could not load PDF: {state.message}
        </div>
      )}
      <div
        ref={containerRef}
        className={styles.pages}
        onMouseUp={handleSelection}
        onKeyUp={handleSelection}
      />
      <div className={styles.highlightOverlay} aria-hidden={plainText == null}>
        {plainText != null ? renderHighlights(plainText) : null}
      </div>
    </div>
  );
}
