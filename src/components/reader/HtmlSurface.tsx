"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { sanitizePaperHtml } from "@/lib/reader/sanitize"
import { buildFigureSrcResolver } from "@/lib/reader/figures"
import { plainTextOf, rangeToOffsets } from "@/lib/reader/dom-offsets"

/** A completed, non-collapsed text selection inside a reading surface,
 * expressed in the same flat plain-text offset space the anchor core
 * (`src/lib/highlights/anchor.ts`) and `HighlightLayer` use — the contract
 * shared with `PdfSurface`'s `onSelect`. `rectTop`/`rectLeft` are viewport
 * coordinates (from `getBoundingClientRect`), the same coordinate space
 * `position: fixed` uses, so `SelectionBubble` can place itself directly
 * from them without any extra conversion. */
export interface SurfaceSelection {
  start: number
  end: number
  text: string
  rectTop: number
  rectLeft: number
  rectBottom?: number
}

export interface HtmlSurfaceProps {
  /** Untrusted paper HTML (arXiv/PMC full text) — sanitized here via
   * `sanitizePaperHtml` before render; never passed through as-is. */
  html: string
  /** URL the paper HTML was originally fetched from — enables figure
   * rendering (img srcs resolve against the document's <base> + this URL's
   * origin and rewrite through /api/fetch). Omitted ⇒ every figure stays a
   * `[figure]` placeholder. */
  sourceUrl?: string
  /** Emitted after every render that changes the sanitized content, with
   * the surface's flattened plain text (`plainTextOf(container)`), so
   * highlights anchor against the same text this surface actually
   * displays. */
  onPlainText: (text: string) => void
  /** Called with the current selection whenever the user completes a
   * non-collapsed selection inside the surface, or `null` when the
   * selection is dismissed/collapsed (including an externally-triggered
   * collapse, e.g. `SelectionBubble`'s outside-click/scroll dismissal —
   * see the `selectionchange` listener below). */
  onSelectionChange: (selection: SurfaceSelection | null) => void
  /** Called once the container element mounts (and again with `null` on
   * unmount), so a parent can hand the live node to `HighlightLayer` as
   * its `surfaceRoot` — `offsetsToRange`/highlight painting need the same
   * DOM tree this component renders into, not a copy. */
  onContainerReady?: (container: HTMLDivElement | null) => void
}

/**
 * Renders sanitized paper HTML as the in-app reading surface, and bridges
 * native browser text selection into the anchor-core's offset space via
 * `rangeToOffsets` so `SelectionBubble`/highlighting work identically to
 * `PdfSurface`'s text-layer selection.
 *
 * Highlight painting itself is not this component's job — a parent renders
 * `HighlightLayer` as an absolutely-positioned sibling (same convention
 * `PdfSurface` uses for its own `.highlightOverlay`), using the container
 * handed back via `onContainerReady` as `surfaceRoot`.
 */
export default function HtmlSurface({ html, sourceUrl, onPlainText, onSelectionChange, onContainerReady }: HtmlSurfaceProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)

  // Callback props are read from refs so a new function identity on every
  // parent render doesn't force effects below to re-run unnecessarily.
  const onPlainTextRef = useRef(onPlainText)
  const onSelectionChangeRef = useRef(onSelectionChange)
  useEffect(() => {
    onPlainTextRef.current = onPlainText
  }, [onPlainText])
  useEffect(() => {
    onSelectionChangeRef.current = onSelectionChange
  }, [onSelectionChange])

  // DOMPurify has no real `window` under SSR, where its default export is the
  // uninitialized factory (`.sanitize` is not a function) — so sanitizing in
  // the render body would throw during server render. Defer it to a
  // client-only effect; the surface renders empty until hydration, then fills
  // in. (Callers should also load this via next/dynamic({ssr:false}), same as
  // PdfSurface, but this makes the component self-safe regardless.)
  const [sanitizedHtml, setSanitizedHtml] = useState("")
  useEffect(() => {
    // The resolver reads the RAW html (the <base href> lives in <head>,
    // which sanitization drops), so it's built here from the same input.
    const resolveImageSrc = buildFigureSrcResolver(html, sourceUrl)
    setSanitizedHtml(sanitizePaperHtml(html, { resolveImageSrc }))
  }, [html, sourceUrl])

  // The dangerouslySetInnerHTML wrapper must be REFERENTIALLY stable across
  // re-renders: React 19.2 re-applies innerHTML (destroying and recreating
  // every child node) whenever the wrapper OBJECT identity changes, even
  // when the __html string inside is identical. An inline `{{__html: …}}`
  // literal therefore nuked the surface's DOM on every parent re-render —
  // which fires per selectionchange during a drag — killing the user's
  // in-progress text selection (the browser clamps the anchor to the
  // container when its nodes are destroyed: "selects everything before the
  // cursor, gone on release").
  const innerHtml = useMemo(() => ({ __html: sanitizedHtml }), [sanitizedHtml])

  // Emit the surface's flattened plain text after every render that changes
  // the sanitized content, so callers (highlight anchoring) always work
  // against exactly what's on screen. Also hands the container node up once
  // on mount (and clears it on unmount) so a parent can wire HighlightLayer.
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    onPlainTextRef.current(plainTextOf(container))
    // sanitizedHtml (not html) is the actual DOM content driving this
    // effect; onPlainTextRef is a ref (stable identity, doesn't need to be
    // a dependency).
  }, [sanitizedHtml])

  useEffect(() => {
    onContainerReady?.(containerRef.current)
    return () => onContainerReady?.(null)
    // Runs once on mount/unmount only — the container node's identity never
    // changes across re-renders (React reuses the same DOM element).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const handleSelection = useCallback(() => {
    const container = containerRef.current
    if (!container) return

    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      onSelectionChangeRef.current(null)
      return
    }

    const range = selection.getRangeAt(0)
    if (!container.contains(range.commonAncestorContainer)) {
      // A selection elsewhere on the page (or one that already left this
      // surface) isn't ours to report — but don't clear the caller's state
      // on its behalf either, since it may belong to another surface.
      return
    }

    const offsets = rangeToOffsets(container, range)
    if (!offsets) {
      onSelectionChangeRef.current(null)
      return
    }

    const rect = range.getBoundingClientRect()
    const surfaceText = plainTextOf(container)
    onSelectionChangeRef.current({
      start: offsets.start,
      end: offsets.end,
      text: surfaceText.slice(offsets.start, offsets.end),
      rectTop: rect.top,
      rectLeft: rect.left,
      rectBottom: rect.bottom,
    })
  }, [])

  // selectionchange fires for every selection mutation anywhere in the
  // document, including a programmatic collapse triggered from outside this
  // component (SelectionBubble's outside-click/scroll dismissal calls
  // `window.getSelection()?.removeAllRanges()` rather than owning a
  // dedicated onDismiss prop — see SelectionBubble's doc comment). Listening
  // here is what turns that collapse into onSelectionChange(null) for the
  // parent that owns the selection state.
  useEffect(() => {
    document.addEventListener("selectionchange", handleSelection)
    return () => document.removeEventListener("selectionchange", handleSelection)
  }, [handleSelection])

  // Links in paper HTML are rendered inert: the reader never bounces the user
  // out to a third-party viewer (product identity constraint). The anchor text
  // stays visible; the click just doesn't navigate.
  const handleClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("a")) e.preventDefault()
  }, [])

  return (
    <div
      ref={containerRef}
      className="reader-surface font-body text-[15px]/[26px] text-espresso max-w-[68ch]"
      // Content is sanitized via sanitizePaperHtml immediately above — see
      // that module's doc comment for the allowlist/hook this relies on.
      dangerouslySetInnerHTML={innerHtml}
      onMouseUp={handleSelection}
      onKeyUp={handleSelection}
      onClick={handleClick}
    />
  )
}
