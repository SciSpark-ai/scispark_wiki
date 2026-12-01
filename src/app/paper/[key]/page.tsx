"use client"

import { Suspense, useCallback, useEffect, useRef, useState } from "react"
import { useParams, useRouter } from "next/navigation"
import Link from "next/link"
import { getOpenVault } from "@/lib/vault/get-vault"
import { loadBundle, type Bundle } from "@/lib/vault/bundle"
import { resolvePaperBySlug, extractAbstractFromBody } from "@/lib/papers/resolve"
import { findPaperPage, pageStateFromPage, type PaperPageState } from "@/lib/papers/page-state"
import { paperKey, type PaperRecord } from "@/lib/papers/types"
import { savePaper } from "@/lib/papers/save-client"
import { generateDigestRemote, ingestRemote, loadCachedDigestRemote, undoIngestRemote } from "@/lib/skills/ingest-client"
import type { DigestRemoteResult, IngestRemoteResult, IngestPhase } from "@/lib/skills/ingest-client"
import { observeSkillJob } from "@/lib/skills/job-client"
import { enrichRemote } from "@/lib/skills/enrich-client"
import { loadFeed, type FeedItem } from "@/lib/skills/feed-cache"
import { logEvent } from "@/lib/events/log"
import type { VaultStorage } from "@/lib/vault/storage"
import { rangeToOffsets, plainTextOf } from "@/lib/reader/dom-offsets"
import type { SurfaceSelection } from "@/components/reader/HtmlSurface"
import AskableSurface from "@/components/reader/AskableSurface"
import { PaperHeader } from "@/components/paper/PaperHeader"
import { PaperActions, type DigestState, type EnrichState, type IngestState, type SaveState } from "@/components/paper/PaperActions"
import { PaperDigestNavigation, PaperDigestView } from "@/components/paper/PaperDigestView"
import paperStyles from "@/components/paper/PaperLayout.module.css"
import { PaperFeedContext } from "@/components/paper/PaperFeedContext"
import { RecommendationDetails } from "@/components/feed/RecommendationDetails"
import { PaperFeedback } from "@/components/paper/PaperFeedback"
import { PaperMeta } from "@/components/paper/PaperMeta"
import { PaperSynthesis } from "@/components/paper/PaperSynthesis"
import { RelatedInWiki, resolveRelatedPages, type RelatedPageLink } from "@/components/paper/RelatedInWiki"
import { requestCompanionCheck as reevaluateCompanion } from "@/components/companion/useCompanion"
import { COMPANION_CLEARANCE } from "@/components/layout/companion-clearance"
import { BackLink } from "@/components/ui/BackLink"
import { Button } from "@/components/ui/Button"
import { EmptyState } from "@/components/ui/EmptyState"
import { LoadingState } from "@/components/ui/LoadingState"
import { ProjectMembershipControl } from "@/components/projects/ProjectMembershipControl"

type LoadState =
  | { status: "loading" }
  | { status: "not-found" }
  | { status: "error"; message: string }
  | {
      status: "ready"
      storage: VaultStorage
      paper: PaperRecord
      pageState: PaperPageState
      /** The loaded wiki bundle — kept on load state (rather than reloaded)
       * so the ingested-state synthesis/backlinks render against the exact
       * same snapshot `pageState`/`tldr`/`relatedPages` were derived from. */
      bundle: Bundle
      /** Tier-2 Enrich Skill output off the paper page's own frontmatter
       * (`tldr`/`tags`) — absent until the paper's been enriched. */
      tldr?: string
      tags?: string[]
      /** `frontmatter.related` resolved to real titles via the bundle. */
      relatedPages: RelatedPageLink[]
      /** The matched personalized-feed item (by `paperKey`), if this paper is
       * still in the cached feed — carries the full why-this/you/now. The
       * feed card will stop showing these once the SP2 feed-card redesign
       * (Task 12) lands; until then they render in both places. */
      feedItem?: FeedItem
    }

/**
 * Resolves the full "ready" load state for a slug: paper record, page state,
 * and everything the saved-state view needs off the paper page's own
 * frontmatter (tldr/tags/related, resolved to titles) plus the matched feed
 * item's why-lines. Shared by the initial load and by the post-Save/
 * post-Enrich reloads so all three stay in lockstep with the same logic.
 */
async function loadReadyState(storage: VaultStorage, slug: string): Promise<LoadState> {
  const [paper, bundle, feed] = await Promise.all([resolvePaperBySlug(storage, slug), loadBundle(storage), loadFeed(storage)])
  if (!paper) return { status: "not-found" }

  // I2: routing-tolerant lookup (findPaperPage scans for type:"paper" by id
  // suffix) rather than a hardcoded "wiki/papers/<slug>" path, so a
  // schema.md-routed vault's paper page still resolves past "discovery".
  const page = findPaperPage(bundle, slug)
  const pageState = pageStateFromPage(page)
  // A paper resolved from a wiki page's frontmatter (rather than the feed
  // cache) never carries an abstract — paperRecordFromFrontmatter only
  // reads frontmatter, and the abstract lives in the page BODY under "##
  // Abstract" (see buildPaperPage). Backfill it here the same way
  // /api/skills/enrich does, so a saved/ingested paper's page still shows
  // its abstract instead of silently dropping the section.
  const paperWithAbstract = !paper.abstract && page ? { ...paper, abstract: extractAbstractFromBody(page.body) } : paper

  const tldr = page && typeof page.frontmatter.tldr === "string" ? page.frontmatter.tldr : undefined
  const tags = page?.frontmatter.tags
  const relatedPages = resolveRelatedPages(bundle, page?.frontmatter.related)
  const feedItem = feed?.items.find((it) => paperKey(it.paper) === paperKey(paperWithAbstract))

  return {
    status: "ready",
    storage,
    paper: paperWithAbstract,
    pageState,
    bundle,
    tldr,
    tags,
    relatedPages,
    feedItem,
  }
}

function PaperPageContent() {
  const params = useParams()
  const router = useRouter()
  const rawKey = params?.key
  const slug = Array.isArray(rawKey) ? (rawKey[0] ?? "") : (rawKey ?? "")

  const [load, setLoad] = useState<LoadState>({ status: "loading" })
  const [reloadTick, setReloadTick] = useState(0)
  const [digestState, setDigestState] = useState<DigestState>({ status: "idle" })
  const [abstractOpen, setAbstractOpen] = useState(false)
  const abstractInteractedRef = useRef(false)
  const [ingestState, setIngestState] = useState<IngestState>({ phase: "idle" })
  const [saveState, setSaveState] = useState<SaveState>({ status: "idle" })
  const [enrichState, setEnrichState] = useState<EnrichState>({ status: "idle" })
  const lifetime = useRef<AbortController | null>(null)
  const startedHere = useRef({ digest: false, ingest: false })

  // Ask-anywhere (Task 11): unlike the reader, this page has no dedicated
  // HtmlSurface/PdfSurface — its content is plain rendered React, not a
  // dangerouslySetInnerHTML region. So selection tracking is reimplemented
  // here at the same level HtmlSurface does it (rangeToOffsets/plainTextOf
  // over a ref'd container), instead of via that component. `contentRef`
  // wraps the ENTIRE content region (header/actions/meta/synthesis/digest —
  // "select anywhere on the page" per the brief), and doubles as the text
  // AskableSurface's `surfaceText` is measured against, so selection offsets
  // and ask "surrounding text" offsets always agree.
  const contentRef = useRef<HTMLDivElement | null>(null)
  const [surfaceText, setSurfaceText] = useState("")
  // AskableSurface only hands back its (stable) onHtmlSelectionChange inside
  // a render-prop callback invoked during render, not as a normal prop — so
  // it's captured into a ref (assigned each render, read only from the
  // selection handler below) rather than a state/effect-synced value.
  const onSelectionChangeRef = useRef<(selection: SurfaceSelection | null) => void>(() => {})

  const handleSelection = useCallback(() => {
    const container = contentRef.current
    if (!container) return
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      onSelectionChangeRef.current(null)
      return
    }
    const range = selection.getRangeAt(0)
    if (!container.contains(range.commonAncestorContainer)) return
    const offsets = rangeToOffsets(container, range)
    if (!offsets) {
      onSelectionChangeRef.current(null)
      return
    }
    const rect = range.getBoundingClientRect()
    const text = plainTextOf(container)
    // Refreshed on every completed selection (rather than via a separate
    // content-watching effect — this page's content is driven by several
    // independent state slices with no single dependency to key an effect
    // off, unlike HtmlSurface's own `[sanitizedHtml]`-keyed one) — sufficient
    // because AskableSurface only ever reads `surfaceText` to compute
    // "surrounding text" around a selection's own offsets, and a selection
    // must exist (this same branch) before any ask can fire.
    setSurfaceText(text)
    onSelectionChangeRef.current({
      start: offsets.start,
      end: offsets.end,
      text: text.slice(offsets.start, offsets.end),
      rectTop: rect.top,
      rectBottom: rect.bottom,
      rectLeft: rect.left,
    })
  }, [])

  // Mirrors HtmlSurface's own listener: a selection collapsed from outside
  // this page's mouseup/keyup handlers (e.g. SelectionBubble's outside-click
  // dismissal) still needs to clear pendingSelection.
  useEffect(() => {
    document.addEventListener("selectionchange", handleSelection)
    return () => document.removeEventListener("selectionchange", handleSelection)
  }, [handleSelection])


  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    lifetime.current = controller
    startedHere.current = { digest: false, ingest: false }
    abstractInteractedRef.current = false
    ;(async () => {
      if (!slug) {
        if (!cancelled) setLoad({ status: "not-found" })
        return
      }
      setLoad({ status: "loading" })
      setDigestState({ status: "idle" })
      setAbstractOpen(false)
      setIngestState({ phase: "idle" })
      setSaveState({ status: "idle" })
      setEnrichState({ status: "idle" })
      // A navigation between two /paper/[key] routes reuses this same
      // component instance (no remount) — without this, an open Ask drawer
      // (and the selection/answer it's showing) would keep displaying the
      // PREVIOUS paper's content after switching papers.
      setSurfaceText("")
      window.getSelection()?.removeAllRanges()
      let storage: VaultStorage
      let next: LoadState
      try {
        storage = await getOpenVault()
        next = await loadReadyState(storage, slug)
      } catch (err) {
        if (!cancelled) {
          setLoad({ status: "error", message: err instanceof Error ? err.message : String(err) })
        }
        return
      }
      if (cancelled) return
      setLoad(next)
      if (next.status === "ready") {
        void logEvent(storage, { type: "paper_view", paperKey: paperKey(next.paper), title: next.paper.title })
        void observeSkillJob(`ingest:${slug}`, async job => {
          if (cancelled || startedHere.current.ingest) return
          if (job.status === "running") {
            setIngestState({ phase: (job.progress?.phase as IngestPhase) ?? "acquiring" })
          } else if (job.status === "completed") {
            const result = job.result as IngestRemoteResult
            const ready = await loadReadyState(storage, slug)
            if (cancelled || startedHere.current.ingest) return
            setLoad(ready)
            // A later Undo in History must not resurrect an obsolete success.
            if (result.output.status === "draft" || (ready.status === "ready" && ready.pageState.state === "ingested")) {
              setIngestState({ phase: "done", ...result })
            }
          } else setIngestState({ phase: "error", message: job.error ?? "Could not add this paper." })
        }, controller.signal).catch(error => {
          if (!cancelled && !startedHere.current.ingest) setIngestState({ phase: "error", message: error instanceof Error ? error.message : String(error) })
        })

        // Restore a durable digest on every page visit. This is a GET-only
        // cache lookup; unlike the Generate action it cannot acquire full
        // text or invoke a paid provider. Functional state updates prevent
        // a slow lookup from overwriting a generation the user started in
        // the meantime.
        let hasCachedDigest = false
        try {
          const cachedDigest = await loadCachedDigestRemote(next.paper)
          if (cancelled) return
          if (cachedDigest !== null) {
            hasCachedDigest = true
            setDigestState((current) =>
              current.status === "idle"
                ? { status: "done", digest: cachedDigest, fromCache: true, source: cachedDigest.source }
                : current,
            )
          }
        } catch (error) {
          if (cancelled) return
          const message = error instanceof Error ? error.message : String(error)
          setDigestState((current) =>
            current.status === "idle"
              ? { status: "error", message: `Saved digest could not be loaded: ${message}` }
              : current,
          )
        }
        // Wait for cached-digest status before auto-opening Original abstract so
        // it never flashes open and slams shut mid-read when a cached digest
        // resolves. If the user already interacted with it, preserve their state.
        if (!cancelled && !abstractInteractedRef.current && !hasCachedDigest && next.pageState.state !== "ingested") {
          setAbstractOpen(true)
        }
        if (!cancelled) void observeSkillJob(`digest:${slug}`, job => {
          if (cancelled || startedHere.current.digest) return
          if (job.status === "running") setDigestState(current => current.status === "done" ? { ...current, refreshing: true } : { status: "loading" })
          else if (job.status === "completed") setDigestState({ status: "done", ...job.result as DigestRemoteResult })
          else setDigestState(current => current.status === "done"
            ? { ...current, refreshing: false, refreshError: job.error }
            : { status: "error", message: job.error ?? "Digest generation did not complete." })
        }, controller.signal).catch(error => {
          if (!cancelled && !startedHere.current.digest) setDigestState(current => current.status === "done"
            ? { ...current, refreshing: false, refreshError: String(error) }
            : { status: "error", message: String(error) })
        })
      }
    })()
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [slug, reloadTick])

  async function handleGenerateDigest() {
    if (load.status !== "ready") return
    const observer = lifetime.current
    startedHere.current.digest = true
    const { paper } = load
    const previous = digestState
    setDigestState(previous.status === "done" ? { ...previous, refreshing: true, refreshError: undefined } : { status: "loading" })
    try {
      const { digest, fromCache, costUsd, source } = await generateDigestRemote(paper)
      if (!observer?.signal.aborted) setDigestState({ status: "done", digest, fromCache, costUsd, source })
    } catch (err) {
      if (observer?.signal.aborted) return
      const message = err instanceof Error ? err.message : String(err)
      setDigestState(previous.status === "done" ? { ...previous, refreshing: false, refreshError: message } : { status: "error", message })
    }
  }

  async function handleIngest() {
    if (load.status !== "ready") return
    const observer = lifetime.current
    startedHere.current.ingest = true
    const { paper, storage } = load
    setIngestState({ phase: "acquiring" })
    try {
      const { output, costUsd } = await ingestRemote(paper, (phase) => { if (!observer?.signal.aborted) setIngestState({ phase }) })
      if (observer?.signal.aborted) return
      setIngestState({ phase: "done", output, costUsd })
      if (output.status === "ok") {
        const ready = await loadReadyState(storage, slug)
        if (observer?.signal.aborted) return
        setLoad(ready)
        reevaluateCompanion()
      }
    } catch (err) {
      if (observer?.signal.aborted) return
      setIngestState({ phase: "error", message: err instanceof Error ? err.message : String(err) })
    }
  }

  async function handleUndo() {
    if (ingestState.phase !== "done" || ingestState.output.status !== "ok") return
    const observer = lifetime.current
    const changesetId = ingestState.output.changesetId
    setIngestState({ ...ingestState, undoing: true })
    try {
      await undoIngestRemote(changesetId)
      if (observer?.signal.aborted) return
      if (load.status === "ready") {
        const ready = await loadReadyState(load.storage, slug)
        if (observer?.signal.aborted) return
        setLoad(ready)
      }
      setIngestState((prev) => (prev.phase === "done" ? { ...prev, undoing: false, undone: true } : prev))
    } catch (err) {
      if (observer?.signal.aborted) return
      const message = err instanceof Error ? err.message : String(err)
      setIngestState((prev) => (prev.phase === "done" ? { ...prev, undoing: false, undoError: message } : prev))
    }
  }

  async function handleSave() {
    if (load.status !== "ready") return
    const observer = lifetime.current
    const { paper, storage } = load
    setSaveState({ status: "saving" })
    try {
      // The page's own auto-enrich effect below owns the tier-2 pass here
      // (deterministic, with a visible "Summarizing…" state and a reload
      // when it lands) — so suppress savePaper's fire-and-forget enrich via
      // its injection seam, or the post-save reload would trigger the effect
      // ON TOP of that background run and double-charge the skill.
      const { saved } = await savePaper(storage, paper, { enrichFn: async () => ({ applied: false }) })
      if (observer?.signal.aborted) return
      setSaveState({ status: "done", alreadySaved: !saved })
      // Reload so pageState flips discovery -> saved immediately; the
      // auto-enrich effect fires off this reloaded state.
      const ready = await loadReadyState(storage, slug)
      if (observer?.signal.aborted) return
      setLoad(ready)
    } catch (err) {
      if (observer?.signal.aborted) return
      setSaveState({ status: "error", message: err instanceof Error ? err.message : String(err) })
    }
  }

  async function runEnrich(storage: VaultStorage) {
    const observer = lifetime.current
    setEnrichState({ status: "loading" })
    // enrichRemote itself never throws (see enrich-client.ts), but the reload
    // below can (RemoteVaultStorage.list()/read() throw on a transient
    // non-ok /api/vault response) — wrapped so a failed reload surfaces a
    // message instead of leaving the "Summarizing…" line stuck forever.
    try {
      const result = await enrichRemote(slug)
      // Re-fetch the bundle so the freshly-merged tldr/tags/related render
      // before dropping the "Summarizing…" state, regardless of whether this
      // run applied anything.
      const ready = await loadReadyState(storage, slug)
      if (observer?.signal.aborted) return
      setLoad(ready)
      setEnrichState({ status: "done", applied: result.applied })
    } catch (err) {
      if (observer?.signal.aborted) return
      setEnrichState({ status: "error", message: err instanceof Error ? err.message : String(err) })
    }
  }

  // Automatic-only enrich (Tong, 2026-07-19 — the Enrich button is gone):
  // whenever the page shows a saved paper with no TL;DR yet, run the tier-2
  // skill once. Covers every path uniformly — a fresh Save on this page
  // (handleSave's reload lands here), a feed-card save visited later, and a
  // previously-failed enrich (one retry per visit). The ref guards one
  // attempt per slug per mount; the server route's in-flight dedup guards
  // the cross-surface race (e.g. a feed-card save's background enrich still
  // running when this page mounts).
  const autoEnrichedSlugRef = useRef<string | null>(null)
  useEffect(() => {
    if (load.status !== "ready") return
    if (load.pageState.state !== "saved" || load.tldr !== undefined) return
    if (autoEnrichedSlugRef.current === slug) return
    autoEnrichedSlugRef.current = slug
    void runEnrich(load.storage)
    // runEnrich is re-created each render but only reads setState fns + slug;
    // keying this effect on `load`/`slug` alone is deliberate.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, slug])

  function handleReadFullText() {
    if (load.status !== "ready") return
    router.push(`/reader?paperKey=${encodeURIComponent(paperKey(load.paper))}`)
  }

  if (load.status === "loading") {
    return (
      <div className="p-7">
        <LoadingState />
      </div>
    )
  }

  if (load.status === "error") {
    return (
      <div className="p-7">
        <BackLink className="mb-6" />
        <EmptyState
          title="Could not load this paper"
          hint={load.message}
          action={
            <Button onClick={() => setReloadTick((n) => n + 1)}>
              Retry
            </Button>
          }
        />
      </div>
    )
  }

  if (load.status === "not-found") {
    return (
      <div className="p-7">
        <EmptyState
          title="Paper not found"
          hint="It isn't in your feed cache or knowledge base yet — search for it on the Papers page."
          action={
            // A forward action, not a back one — the hint tells the user to
            // go search for this paper, so it must not wear a "← Back" label.
            <Link href="/papers" className="text-[13px] text-accent-ink hover:text-accent-ink-hover">
              Search papers →
            </Link>
          }
        />
      </div>
    )
  }

  // The paper's own wiki page id (undefined during discovery, before any
  // page exists) — threaded into AskableSurface as `sourcePageId` for
  // capture-idea's `related[]` link, and used to look up the ingested body
  // below. Uses the same routing-tolerant `findPaperPage` lookup (I2)
  // `resolvePaperPageState`/`loadReadyState` use above, rather than a
  // hardcoded "wiki/papers/<slug>" path — so a schema.md-routed vault's
  // paper page still resolves here too.
  const page = findPaperPage(load.bundle, slug)
  const sourcePageId = page?.id
  // Preserve the existing saved-state product rule: personalized feed
  // rationale appears after the paper has been saved, not while it is still a
  // discovery-only result. The redesign changes layout, not that behavior.
  const feedContext = load.pageState.state === "saved" ? load.feedItem : undefined

  return (
    // key={slug}: forces a fresh AskableSurface (and its internal
    // askState/askTarget/captureState) on every paper-to-paper navigation —
    // this page reuses one component instance across route param changes
    // (see the mount effect's manual resets above for this page's OWN
    // state), so without a key change a stale answer/capture card from the
    // previous paper could otherwise still be showing.
    <AskableSurface key={slug} storage={load.storage} paper={load.paper} sourcePageId={sourcePageId} surfaceText={surfaceText} enableSaveToNote>
      {({ onHtmlSelectionChange }) => {
        // See the contentRef/handleSelection setup above: this render-prop
        // is the only place AskableSurface's (stable) selection callback is
        // available, so the latest reference is captured into a ref here
        // rather than threaded through as a prop.
        onSelectionChangeRef.current = onHtmlSelectionChange
        return (
          <>
            <div
              ref={contentRef}
              data-note-source="paper"
              data-selection-actions="paper"
              data-note-source-id={sourcePageId}
              data-note-source-label={load.paper.title}
              onMouseUp={handleSelection}
              onKeyUp={handleSelection}
              className={`${paperStyles.page} mx-auto w-full max-w-[1080px] px-5 py-6 sm:px-8 lg:px-10 ${COMPANION_CLEARANCE}`}
            >
              <div className="border-b border-border-warm pb-6">
                <BackLink className="mb-6" />

                <PaperHeader paper={load.paper} />

                <PaperActions
                  pageState={load.pageState}
                  saveState={saveState}
                  onSave={handleSave}
                  enrichState={enrichState}
                  digestState={digestState}
                  onGenerateDigest={handleGenerateDigest}
                  ingestState={ingestState}
                  onIngest={handleIngest}
                  onUndo={handleUndo}
                  onReadFullText={handleReadFullText}
                  feedback={<PaperFeedback paperKey={paperKey(load.paper)} title={load.paper.title} />}
                />
              </div>

              <div className={paperStyles.layout}>
                <article aria-label="Paper reading" className={paperStyles.reading}>
                  {digestState.status === "done" && (
                    <>
                      <PaperDigestNavigation digest={digestState.digest} compact />
                      <PaperDigestView digest={digestState.digest} fromCache={digestState.fromCache} source={digestState.source} />
                    </>
                  )}

                  {feedContext && (
                    <div className={digestState.status === "done" ? "mt-10" : undefined}>
                      {feedContext.ranking ? (
                        <RecommendationDetails ranking={feedContext.ranking} />
                      ) : (
                        <PaperFeedContext
                          whyThis={feedContext.whyThis}
                          whyYou={feedContext.whyYou}
                          whyNow={feedContext.whyNow}
                        />
                      )}
                    </div>
                  )}

                  {load.pageState.state === "ingested" && page && (
                    <PaperSynthesis bundle={load.bundle} page={page} hideDigest={digestState.status === "done"} />
                  )}

                  {load.paper.abstract && (
                    <details
                      className={paperStyles.abstract}
                      open={abstractOpen}
                      onToggle={(event) => setAbstractOpen(event.currentTarget.open)}
                    >
                      <summary
                        onClick={() => { abstractInteractedRef.current = true }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") abstractInteractedRef.current = true
                        }}
                      >
                        Original abstract
                      </summary>
                      <p className={`${paperStyles.prose} mt-4`}>{load.paper.abstract}</p>
                    </details>
                  )}
                </article>

                {(page || digestState.status === "done") && (
                  <aside
                    aria-label="Paper context"
                    className={`${paperStyles.rail} ${!page ? paperStyles.navigationOnly : ""} flex flex-col gap-6`}
                  >
                    {digestState.status === "done" && <PaperDigestNavigation digest={digestState.digest} />}
                    {page && (
                      <div className="flex flex-col gap-4 [&>*]:mt-0">
                        <ProjectMembershipControl pageId={page.id} />
                        {load.pageState.state === "saved" && (
                          <>
                            <PaperMeta tldr={load.tldr} tags={load.tags} />
                            <RelatedInWiki related={load.relatedPages} />
                          </>
                        )}
                      </div>
                    )}
                  </aside>
                )}
              </div>
            </div>


          </>
        )
      }}
    </AskableSurface>
  )
}

export default function PaperPage() {
  return (
    <Suspense
      fallback={
        <div className="p-7">
          <LoadingState />
        </div>
      }
    >
      <PaperPageContent />
    </Suspense>
  )
}
