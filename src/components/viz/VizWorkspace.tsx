"use client"

import { useCallback, useMemo, useState } from "react"
import dynamic from "next/dynamic"
import Link from "next/link"
import { deriveKnowledgeGraph, type KnowledgeGraph } from "@/lib/viz/graph"
import { deriveTimeline, type Timeline } from "@/lib/viz/timeline"
import { EMPTY_FILTERS, filterBundle, filterOptions, pageYear, type VizFilters } from "@/lib/viz/filter"
import { deriveCitationFlow, type CitationFlow } from "@/lib/viz/citations"
import { deriveAuthorNetwork, type AuthorNetwork } from "@/lib/viz/authors"
import type { CitationRef } from "@/lib/papers/citations-core"
import type { Bundle } from "@/lib/vault/bundle"
import { VizTabs, type VizTab } from "./VizTabs"
import { FilterBar, type VizProjectOption } from "./FilterBar"
import TimelineView from "./TimelineView"
import CitationFlowView, { type CitationPaper } from "./CitationFlowView"
import AuthorNetworkView from "./AuthorNetworkView"
import Inspector from "./Inspector"
import { LoadingState } from "@/components/ui/LoadingState"

// Sigma.js touches WebGL/canvas at import time — loaded client-only, same
// discipline as PdfSurface (src/components/reader/ReaderView.tsx). This
// dynamic-import boundary moved here (from src/app/viz/page.tsx) along with
// the rest of the derived-view rendering.
const GraphView = dynamic(() => import("./GraphView"), { ssr: false })

interface VizWorkspaceProps {
  bundle: Bundle | null
  refsByPageId: Map<string, CitationRef[]> | null
  citationFetchState: "idle" | "fetching" | "done"
  onFetchCitations: () => void
  onRecompute: () => void
  busy: boolean
  /** Optional list of user projects for scoping the workspace to a research direction. */
  projects?: VizProjectOption[]
  /** Initial / URL-synced project filter (e.g. from `/viz?project=<id>`). */
  initialProjectId?: string | null
  /** Notified whenever the selected project filter changes via FilterBar or Clear filters. */
  onProjectChange?: (projectId: string | null) => void
  /** Test-only seed for the initial filters state (defaults to
   * `EMPTY_FILTERS`); production callers never pass this. */
  initialFilters?: VizFilters
  /** Test-only seed for the initial selection (defaults to `null`);
   * production callers never pass this — real selection only ever comes
   * from clicking an item in whichever lens is active. */
  initialSelectedId?: string | null
}

/**
 * The `/viz` workspace shell: a lens switcher (VizTabs, reused verbatim) +
 * FilterBar toolbar over a full-height canvas that renders whichever of the
 * four derived views is active. Owns `{lens, filters, selectedId}` as a
 * single component state so switching lenses never resets the user's
 * filters or (once Tasks 8–10 wire it up) their current selection.
 */
export default function VizWorkspace({
  bundle,
  refsByPageId,
  citationFetchState,
  onFetchCitations,
  onRecompute,
  busy,
  projects,
  initialProjectId,
  onProjectChange,
  initialFilters,
  initialSelectedId,
}: VizWorkspaceProps) {
  const normalizedUrlProjectId =
    typeof initialProjectId === "string" && initialProjectId.trim().length > 0
      ? initialProjectId.trim()
      : null
  const [lens, setLens] = useState<VizTab>("graph")
  const [filters, setFilters] = useState<VizFilters>(() => {
    const base = initialFilters ?? EMPTY_FILTERS
    if (normalizedUrlProjectId !== null && !(typeof base.projectId === "string" && base.projectId.trim().length > 0)) {
      return { ...base, projectId: normalizedUrlProjectId }
    }
    return base
  })
  const [prevUrlProjectId, setPrevUrlProjectId] = useState(normalizedUrlProjectId)
  if (normalizedUrlProjectId !== prevUrlProjectId) {
    setPrevUrlProjectId(normalizedUrlProjectId)
    setFilters((current) => ({ ...current, projectId: normalizedUrlProjectId }))
  }

  const handleFiltersChange = useCallback(
    (next: VizFilters) => {
      const prevPid =
        typeof filters.projectId === "string" && filters.projectId.trim().length > 0
          ? filters.projectId.trim()
          : null
      const nextPid =
        typeof next.projectId === "string" && next.projectId.trim().length > 0
          ? next.projectId.trim()
          : null
      setFilters(next)
      if (prevPid !== nextPid) {
        onProjectChange?.(nextPid)
      }
    },
    [filters.projectId, onProjectChange],
  )
  // One selection shared across all four lenses (Task 8 wired the graph
  // lens via GraphView's onSelectNode; Task 10 wired Timeline/CitationFlow/
  // AuthorNetwork the same way) so switching lenses never drops the current
  // selection outright — it just hides the Inspector if the selected id
  // isn't a node in the newly-active lens. The Inspector panel below only
  // renders once `selectedId` resolves to a page in the filtered bundle.
  const [selectedId, setSelectedId] = useState<string | null>(initialSelectedId ?? null)
  // Stable identity across renders — Inspector's click-away effect
  // re-subscribes its document listeners whenever `onClose` changes
  // reference, so an inline `() => setSelectedId(null)` here would have
  // torn down and re-added those listeners on every VizWorkspace render.
  const closeInspector = useCallback(() => setSelectedId(null), [])

  const options = useMemo(() => (bundle ? filterOptions(bundle) : { types: [], tags: [], yearBounds: null }), [bundle])

  // Derived, never stored: recomputed from the bundle on every load, memoized
  // per bundle+filters reference so switching lenses doesn't re-derive.
  // filterBundle is identity on empty filters, so this is a no-op re-derive
  // (not a re-filter) whenever `filters` is EMPTY_FILTERS.
  const filtered = useMemo(() => (bundle ? filterBundle(bundle, filters) : null), [bundle, filters])

  // Inspector only ever renders once `selectedId` resolves to a page in the
  // FILTERED bundle — a node hidden by the current filters (or a stale
  // selection left over from before a filter change) simply hides the panel
  // rather than showing stale/out-of-scope data.
  const selectedPage = selectedId && filtered ? (filtered.pages.get(selectedId) ?? null) : null

  // Lazily derive ONLY the active lens on every bundle/filter change instead
  // of running all four derivations eagerly. `graph` also computes when the
  // Inspector is open on another lens so its Connected list stays populated.
  const needsGraph = filtered !== null && (lens === "graph" || selectedPage !== null)
  const graph = useMemo<KnowledgeGraph | null>(
    () => (needsGraph && filtered ? deriveKnowledgeGraph(filtered) : null),
    [needsGraph, filtered],
  )
  const timeline = useMemo<Timeline | null>(
    () => (lens === "timeline" && filtered ? deriveTimeline(filtered) : null),
    [lens, filtered],
  )
  const citationFlow = useMemo<CitationFlow | null>(
    () => (lens === "citations" && filtered && refsByPageId ? deriveCitationFlow(filtered, refsByPageId) : null),
    [lens, filtered, refsByPageId],
  )
  const authorNetwork = useMemo<AuthorNetwork | null>(
    () => (lens === "authors" && filtered ? deriveAuthorNetwork(filtered) : null),
    [lens, filtered],
  )
  const citationPapers = useMemo<CitationPaper[]>(() => {
    if (lens !== "citations" || !filtered) return []
    return [...filtered.pages.values()]
      .filter((p) => p.frontmatter.type === "paper")
      .map((p) => ({
        id: p.id,
        title: p.frontmatter.title,
        year: pageYear(p) ?? 0,
      }))
  }, [lens, filtered])

  const isEmptyVault = bundle !== null && bundle.pages.size === 0
  const isFilteredEmpty = !isEmptyVault && filtered !== null && filtered.pages.size === 0

  const neighbors = useMemo(() => {
    if (!graph || !selectedId) return []
    const ids = new Set<string>()
    for (const edge of graph.edges) {
      if (edge.source === selectedId) ids.add(edge.target)
      else if (edge.target === selectedId) ids.add(edge.source)
    }
    return [...ids]
  }, [graph, selectedId])

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* `data-viz-canvas` here too (Inspector's click-away ignores anything
          inside it, see Inspector.tsx) — without it, clicking a VizTabs lens
          button is itself a "click outside the panel" mousedown that closes
          Inspector before the tab's own onClick can switch `lens`, so a
          selection could never actually survive a lens switch. Filter/
          Recompute controls sit in the same row and get the same exemption
          for the same reason: none of these are a "click away to deselect"
          gesture — a selection hidden by a filter or a lens change without a
          matching node already degrades gracefully via `selectedPage`
          resolving to null, with no explicit `onClose` needed. */}
      <div
        data-viz-canvas
        className="flex flex-wrap items-center justify-between gap-3 border-b border-border-warm px-6 py-3 shrink-0"
      >
        <VizTabs active={lens} onChange={setLens} />
        <div className="flex flex-wrap items-center gap-3">
          <FilterBar options={options} filters={filters} onChange={handleFiltersChange} projects={projects} />
          <button
            type="button"
            onClick={onRecompute}
            disabled={busy || !bundle}
            className="text-[13px] text-espresso hover:text-accent-ink disabled:opacity-50 rounded-pill border border-border-warm px-3 py-1.5 transition-colors shrink-0"
          >
            {busy ? "Recomputing…" : "Recompute"}
          </button>
        </div>
      </div>

      <div className="flex-1 min-h-0 flex overflow-hidden">
        <div className="flex-1 min-h-0 overflow-y-auto p-6">
          {!bundle ? (
            <LoadingState label="Loading vault…" />
          ) : isEmptyVault ? (
            <div className="border border-border-warm rounded-card px-5 py-6 bg-light-surface max-w-xl">
              <h2 className="font-heading text-[18px] text-espresso tracking-heading-card">Nothing to visualize yet</h2>
              <p className="mt-2 text-[13px] text-muted-text tracking-body">
                Ingest a few papers to grow your graph — the dashboard fills in as your wiki does.
              </p>
              <Link
                href="/papers"
                className="mt-3 inline-block text-[13px] text-accent-ink hover:text-accent-ink-hover font-medium"
              >
                Go to Papers
              </Link>
            </div>
          ) : isFilteredEmpty ? (
            <div className="border border-border-warm rounded-card px-5 py-6 bg-light-surface max-w-xl">
              <h2 className="font-heading text-[18px] text-espresso tracking-heading-card">No pages match these filters</h2>
              <p className="mt-2 text-[13px] text-muted-text tracking-body">
                Try widening your direction, type, tag, or year selection.
              </p>
              <button
                type="button"
                onClick={() => handleFiltersChange(EMPTY_FILTERS)}
                className="mt-3 text-[13px] text-accent-ink hover:text-accent-ink-hover font-medium"
              >
                Clear filters
              </button>
            </div>
          ) : (
            <>
              {lens === "graph" && graph && (
                <GraphView graph={graph} selectedId={selectedId} onSelectNode={setSelectedId} />
              )}
              {lens === "timeline" &&
                (timeline ? (
                  <TimelineView timeline={timeline} selectedId={selectedId} onSelect={setSelectedId} />
                ) : (
                  <LoadingState label="Loading…" />
                ))}
              {lens === "citations" &&
                (citationFlow ? (
                  <CitationFlowView
                    papers={citationPapers}
                    flow={citationFlow}
                    fetchState={citationFetchState}
                    onFetch={onFetchCitations}
                    selectedId={selectedId}
                    onSelect={setSelectedId}
                  />
                ) : (
                  // citationFlow is null only while the on-load citation-ref cache
                  // read is still in flight (or failed) — a loading state, not an
                  // unfinished lens.
                  <LoadingState label="Loading citations…" />
                ))}
              {lens === "authors" &&
                (authorNetwork ? (
                  <AuthorNetworkView network={authorNetwork} selectedId={selectedId} onSelect={setSelectedId} />
                ) : (
                  <LoadingState label="Loading…" />
                ))}
            </>
          )}
        </div>

        {selectedPage && filtered && selectedId && (
          <Inspector
            bundle={filtered}
            id={selectedId}
            neighbors={neighbors}
            onSelect={setSelectedId}
            onClose={closeInspector}
          />
        )}
      </div>
    </div>
  )
}
