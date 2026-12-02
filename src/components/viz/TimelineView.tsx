"use client"

import { useMemo, useState } from "react"
import { displayTitle } from "@/lib/papers/title"
import type { Timeline, TimelineItem } from "@/lib/viz/timeline"
import { topLanes, OTHER_LANE_ID } from "@/lib/viz/layout"

const MAX_LANES = 12
const ROW_HEIGHT = 44
const AXIS_TOP = 28
const LABEL_WIDTH = 168
const MAX_LANE_LABEL_CHARS = 22
const PX_PER_YEAR_MIN = 48
const PX_PER_YEAR_MAX = 140
const GUTTER_WIDTH = 84
const RIGHT_PADDING = 24
const DOT_RADIUS = 4.5
const COLLISION_DX = DOT_RADIUS * 2.4

const PAPER_COLOR = "var(--accent)" // orange
const FINDING_COLOR = "var(--text-primary)" // espresso (light) / cream (dark)
const PAPER_SELECTED_RING_COLOR = "var(--text-primary)"
const FINDING_SELECTED_RING_COLOR = "var(--accent)"
const SELECTED_RADIUS = DOT_RADIUS + 2

/** Truncates a lane label so long topic titles fit cleanly inside LABEL_WIDTH. */
export function formatTimelineLaneLabel(title: string, itemCount: number): string {
  const suffix = ` (${itemCount})`
  const maxTitle = Math.max(8, MAX_LANE_LABEL_CHARS - suffix.length)
  const trimmed = title.trim()
  const clipped = trimmed.length > maxTitle ? `${trimmed.slice(0, maxTitle - 1).trimEnd()}…` : trimmed
  return `${clipped}${suffix}`
}

/**
 * Computes deterministic vertical stacking/jitter offsets for items in a
 * single timeline lane so same-year / colliding dots never stack on identical
 * pixels and remain individually hoverable and clickable.
 */
export function computeTimelineOffsets(
  items: ReadonlyArray<{ id: string; x: number }>,
  rowHeight = ROW_HEIGHT,
  dotRadius = DOT_RADIUS,
): Map<string, { dx: number; dy: number }> {
  const offsets = new Map<string, { dx: number; dy: number }>()
  if (items.length === 0) return offsets
  const sorted = [...items].sort((a, b) => a.x - b.x || a.id.localeCompare(b.id))
  const maxOffset = Math.max(4, rowHeight / 2 - dotRadius - 3)

  const clusters: Array<Array<{ id: string; x: number }>> = []
  for (const item of sorted) {
    const current = clusters[clusters.length - 1]
    if (!current || item.x - current[current.length - 1].x > COLLISION_DX) {
      clusters.push([item])
    } else {
      current.push(item)
    }
  }

  for (const cluster of clusters) {
    const n = cluster.length
    if (n === 1) {
      offsets.set(cluster[0].id, { dx: 0, dy: 0 })
      continue
    }
    const stepY = Math.min(dotRadius * 2.1, (maxOffset * 2) / (n - 1))
    for (let i = 0; i < n; i++) {
      const dy = (i - (n - 1) / 2) * stepY
      const dx = n > 4 ? (i % 2 === 0 ? -2.5 : 2.5) : 0
      offsets.set(cluster[i].id, { dx, dy })
    }
  }

  return offsets
}

/** Fractional year (e.g. 2024.5) from an ISO-ish date string, falling back
 * to the item's own year when the date fails to parse (should be rare —
 * `deriveTimeline` already produced `date`/`year` in lockstep). */
function decimalYear(item: TimelineItem): number {
  const d = new Date(item.date)
  if (Number.isNaN(d.getTime())) return item.year
  const y = d.getUTCFullYear()
  const startOfYear = Date.UTC(y, 0, 1)
  const startOfNextYear = Date.UTC(y + 1, 0, 1)
  const frac = (d.getTime() - startOfYear) / (startOfNextYear - startOfYear)
  return y + frac
}

/** d3's tick-step rule (1/2/5 × 10ⁿ) without the dependency; years only. */
function tickStep(span: number, count: number): number {
  const raw = span / Math.max(1, count)
  const power = 10 ** Math.floor(Math.log10(raw))
  const ratio = raw / power
  return power * (ratio >= Math.sqrt(50) ? 10 : ratio >= Math.sqrt(10) ? 5 : ratio >= Math.sqrt(2) ? 2 : 1)
}

/** Sensible tick years for the axis: every year when the span is narrow,
 * otherwise "nice" steps that land on decades for wide ranges. */
function tickYears(minYear: number, maxYear: number, pxPerYear: number): number[] {
  const span = maxYear - minYear
  if (span <= 0) return [minYear]
  if (span <= 20) {
    const ticks: number[] = []
    for (let y = minYear; y <= maxYear; y++) ticks.push(y)
    return ticks
  }
  const approxTickCount = Math.max(4, Math.min(10, Math.round((span * pxPerYear) / 90)))
  const step = tickStep(span, approxTickCount)
  const ticks: number[] = []
  for (let y = Math.ceil(minYear / step) * step; y <= maxYear; y += step) ticks.push(y)
  return ticks
}

interface TimelineViewProps {
  timeline: Timeline
  /** The workspace's current selection (a bundle page id), if any — an id
   * that doesn't match any rendered item is silently ignored (renders
   * identically to `null`). Optional for back-compat with any caller/test
   * that doesn't wire selection. */
  selectedId?: string | null
  /** Fires with the clicked item's page id when provided (VizWorkspace,
   * this view's sole production caller, always wires it). Without it, a
   * click is a no-op — there is no other production caller to fall back
   * for. */
  onSelect?: (id: string | null) => void
}

/**
 * Horizontal time axis (arithmetic, React/SVG rendering) with one lane
 * row per topic (top ~12 by itemCount, the rest merged into "Other" via
 * `topLanes`). Items are dots positioned by date, colored by type. Items
 * with an unparseable date (`year === 0`, excluded from `minYear`/`maxYear`
 * per `deriveTimeline`'s contract) render in a small "undated" gutter at
 * the right end of their row instead of on the axis.
 */
export default function TimelineView({ timeline, selectedId = null, onSelect }: TimelineViewProps) {
  const [hoveredLane, setHoveredLane] = useState<string | null>(null)

  const selectedLanes = useMemo(() => topLanes(timeline.lanes, MAX_LANES), [timeline.lanes])

  const hasAxis = timeline.items.length > 0 && (timeline.minYear > 0 || timeline.maxYear > 0)

  const { itemsByRow, undatedByRow } = useMemo(() => {
    const topLaneIds = new Set(selectedLanes.filter((l) => l.id !== OTHER_LANE_ID).map((l) => l.id))
    const hasOtherRow = selectedLanes.some((l) => l.id === OTHER_LANE_ID)

    const dated = new Map<string, TimelineItem[]>()
    const undated = new Map<string, TimelineItem[]>()
    for (const lane of selectedLanes) {
      dated.set(lane.id, [])
      undated.set(lane.id, [])
    }

    for (const item of timeline.items) {
      const rowIds = new Set<string>()
      for (const laneId of item.laneIds) {
        if (topLaneIds.has(laneId)) rowIds.add(laneId)
        else if (hasOtherRow) rowIds.add(OTHER_LANE_ID)
      }
      for (const rowId of rowIds) {
        const bucket = item.year > 0 ? dated : undated
        bucket.get(rowId)?.push(item)
      }
    }

    return { itemsByRow: dated, undatedByRow: undated }
  }, [selectedLanes, timeline.items])

  if (timeline.items.length === 0) {
    return (
      <div className="border border-dashed border-border-warm rounded-card px-5 py-10 text-center bg-light-surface">
        <p className="text-[14px] text-muted-text tracking-body">
          No dated papers or findings yet — the timeline fills in as your wiki grows.
        </p>
      </div>
    )
  }

  if (!hasAxis) {
    // Items exist but every one of them has an unparseable date — nothing
    // to put on an axis, but still worth listing.
    return (
      <div className="border border-dashed border-border-warm rounded-card px-5 py-10 text-center bg-light-surface">
        <p className="text-[14px] text-muted-text tracking-body">
          {timeline.items.length} item{timeline.items.length === 1 ? "" : "s"} without a usable date — nothing to
          plot on a timeline yet.
        </p>
      </div>
    )
  }

  const span = Math.max(timeline.maxYear - timeline.minYear, 1)
  const pxPerYear = Math.max(PX_PER_YEAR_MIN, Math.min(PX_PER_YEAR_MAX, Math.round(1200 / span)))
  const chartWidth = span * pxPerYear
  const domainPad = 0.5
  const domainMin = timeline.minYear - domainPad
  const domainSpan = timeline.maxYear + domainPad - domainMin
  const scale = (year: number) => ((year - domainMin) / domainSpan) * chartWidth

  const ticks = tickYears(timeline.minYear, timeline.maxYear, pxPerYear)
  const gutterX = chartWidth + 16
  const totalWidth = LABEL_WIDTH + chartWidth + GUTTER_WIDTH + RIGHT_PADDING
  const totalHeight = AXIS_TOP + selectedLanes.length * ROW_HEIGHT + 12

  // Selecting drives the workspace's Inspector panel; with no onSelect
  // wired (VizWorkspace is this view's sole production caller and always
  // wires it), a click is simply a no-op.
  const selectItem = (id: string) => onSelect?.(id)

  return (
    <div data-viz-canvas>
      <p className="mb-3 text-[12px] text-muted-text tracking-body">
        {timeline.items.length} item{timeline.items.length === 1 ? "" : "s"} across {timeline.minYear}
        {timeline.minYear !== timeline.maxYear ? `–${timeline.maxYear}` : ""} · {selectedLanes.length} lane
        {selectedLanes.length === 1 ? "" : "s"}
      </p>
      <div className="border border-border-warm rounded-card bg-light-surface overflow-x-auto">
        <svg
          width={totalWidth}
          height={totalHeight}
          role="img"
          aria-label="Field timeline"
          onClick={() => onSelect?.(null)}
        >
          {/* Row backgrounds + lane labels */}
          {selectedLanes.map((lane, i) => {
            const y = AXIS_TOP + i * ROW_HEIGHT
            return (
              <g key={lane.id}>
                <rect
                  x={0}
                  y={y}
                  width={totalWidth}
                  height={ROW_HEIGHT}
                  fill={i % 2 === 0 ? "var(--surface-light)" : "var(--surface-card)"}
                  opacity={hoveredLane && hoveredLane !== lane.id ? 0.5 : 1}
                />
                <svg x={0} y={y} width={LABEL_WIDTH - 8} height={ROW_HEIGHT}>
                  <text
                    x={12}
                    y={ROW_HEIGHT / 2 + 4}
                    className="text-[12px] fill-espresso"
                    onMouseEnter={() => setHoveredLane(lane.id)}
                    onMouseLeave={() => setHoveredLane(null)}
                  >
                    <title>{`${lane.title} (${lane.itemCount})`}</title>
                    {formatTimelineLaneLabel(lane.title, lane.itemCount)}
                  </text>
                </svg>
              </g>
            )
          })}

          {/* Gutter divider */}
          <line
            x1={LABEL_WIDTH + gutterX}
            y1={AXIS_TOP}
            x2={LABEL_WIDTH + gutterX}
            y2={totalHeight}
            stroke="var(--border)"
            strokeDasharray="3,3"
          />
          <text
            x={LABEL_WIDTH + gutterX + 6}
            y={AXIS_TOP - 10}
            className="text-[10px] fill-muted-text"
          >
            undated
          </text>

          {/* Axis */}
          <g transform={`translate(${LABEL_WIDTH}, ${AXIS_TOP})`}>
            <line x1={0} y1={0} x2={chartWidth} y2={0} stroke="var(--border)" />
            {ticks.map((year) => {
              const x = scale(year)
              return (
                <g key={year}>
                  <line x1={x} y1={-4} x2={x} y2={0} stroke="var(--border)" />
                  <text x={x} y={-8} textAnchor="middle" className="text-[10px] fill-muted-text">
                    {year}
                  </text>
                </g>
              )
            })}
          </g>

          {/* Items */}
          {selectedLanes.map((lane, i) => {
            const rowCy = AXIS_TOP + i * ROW_HEIGHT + ROW_HEIGHT / 2
            const datedItems = itemsByRow.get(lane.id) ?? []
            const undatedItems = undatedByRow.get(lane.id) ?? []
            const basePositions = datedItems.map((item) => ({
              id: item.id,
              x: LABEL_WIDTH + scale(decimalYear(item)),
            }))
            const baseXById = new Map(basePositions.map((p) => [p.id, p.x]))
            const offsets = computeTimelineOffsets(basePositions)
            return (
              <g key={lane.id}>
                {datedItems.map((item) => {
                  const baseX = baseXById.get(item.id) ?? LABEL_WIDTH
                  const offset = offsets.get(item.id) ?? { dx: 0, dy: 0 }
                  const isSelected = item.id === selectedId
                  const ringColor = item.type === "paper" ? PAPER_SELECTED_RING_COLOR : FINDING_SELECTED_RING_COLOR
                  return (
                    <circle
                      key={item.id}
                      cx={baseX + offset.dx}
                      cy={rowCy + offset.dy}
                      r={isSelected ? SELECTED_RADIUS : DOT_RADIUS}
                      fill={item.type === "paper" ? PAPER_COLOR : FINDING_COLOR}
                      stroke={isSelected ? ringColor : "none"}
                      strokeWidth={isSelected ? 2.5 : 0}
                      data-selected={isSelected ? "true" : undefined}
                      className="cursor-pointer"
                      onClick={(e) => {
                        e.stopPropagation()
                        selectItem(item.id)
                      }}
                    >
                      <title>{`${displayTitle(String(item.title ?? ""))} (${item.year}) — ${item.type}`}</title>
                    </circle>
                  )
                })}
                {undatedItems.slice(0, 6).map((item, idx) => {
                  const isSelected = item.id === selectedId
                  const ringColor = item.type === "paper" ? PAPER_SELECTED_RING_COLOR : FINDING_SELECTED_RING_COLOR
                  return (
                    <circle
                      key={item.id}
                      cx={LABEL_WIDTH + gutterX + 12 + idx * 11}
                      cy={rowCy}
                      r={isSelected ? SELECTED_RADIUS : DOT_RADIUS}
                      fill={item.type === "paper" ? PAPER_COLOR : FINDING_COLOR}
                      stroke={isSelected ? ringColor : "none"}
                      strokeWidth={isSelected ? 2.5 : 0}
                      data-selected={isSelected ? "true" : undefined}
                      className="cursor-pointer"
                      onClick={(e) => {
                        e.stopPropagation()
                        selectItem(item.id)
                      }}
                    >
                      <title>{`${displayTitle(String(item.title ?? ""))} (undated) — ${item.type}`}</title>
                    </circle>
                  )
                })}
                {undatedItems.length > 6 && (
                  <text
                    x={LABEL_WIDTH + gutterX + 12 + 6 * 11}
                    y={rowCy + 4}
                    className="text-[10px] fill-muted-text"
                  >
                    +{undatedItems.length - 6}
                  </text>
                )}
              </g>
            )
          })}
        </svg>
      </div>
      <p className="mt-2 text-[12px] text-muted-text tracking-body">
        <span className="inline-block w-2 h-2 rounded-full mr-1 align-middle" style={{ background: PAPER_COLOR }} />
        Paper
        <span
          className="inline-block w-2 h-2 rounded-full mr-1 ml-3 align-middle"
          style={{ background: FINDING_COLOR }}
        />
        Finding — hover a dot for details, click to inspect it.
      </p>
    </div>
  )
}
