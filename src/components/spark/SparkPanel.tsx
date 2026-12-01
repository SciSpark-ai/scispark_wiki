"use client"

import { formatCost } from "@/lib/llm/pricing"

import { useCallback, useEffect, useRef, useState } from "react"
import { observeSkillJob } from "@/lib/skills/job-client"
import type { QuickSparkResult } from "@/lib/spark/quick"
import type { DeepSparkResult } from "@/lib/spark/deep"
import Link from "next/link"
import type { Seed } from "@/lib/spark/quick"
import type { DeepSparkOutcome } from "@/lib/spark/deep"
import { quickSparkRemote, saveSeedRemote, deepSparkRemote, estimateRemote } from "@/lib/spark/client"
import { formatDeepSparkConfirm, describeDeepOutcome, isDevelopButtonDisabled } from "@/lib/spark/ui-format"
import { LlmErrorMessage } from "@/components/papers/LlmErrorMessage"
import { SeedCard, type SeedSaveState } from "./SeedCard"
import { DeepProgress } from "./DeepProgress"
import { wikiHref } from "@/lib/wiki/href"

type QuickState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "done"; seeds: Seed[]; costUsd: number | null }
  | { status: "error"; message: string }

interface PendingDeepRun {
  direction: string
  clusterPageIds?: string[]
  seed?: Seed
  seedIndex?: number
}

type DeepRunState =
  | { status: "idle" }
  | { status: "estimating"; seedIndex?: number }
  | { status: "confirming"; costUsd: number | null; request: PendingDeepRun; seedIndex?: number }
  | { status: "running"; phase: string | null; seedIndex?: number }
  | { status: "done"; outcome: DeepSparkOutcome; costUsd: number | null; seedIndex?: number }
  | { status: "error"; message: string; seedIndex?: number }

interface SparkPanelProps {
  /** Pre-filled cluster page ids, e.g. from the companion's "Spark an idea"
   * action (`?cluster=` query param on /spark) — warm-starts the top-level
   * Quick/Deep Spark actions. Per-seed "Develop fully" always warm-starts
   * from that seed's own groundingPageIds instead. */
  clusterPageIds?: string[]
  /** Called after any changeset that adds/updates an idea page, so the host
   * page can refresh its IdeaGallery. */
  onIdeaSaved?: () => void
}

/**
 * The Spark UI: a direction textarea plus Quick Spark / Deep Spark actions.
 * Quick Spark renders 2-3 SeedCards inline; each seed can be Saved (a stub
 * idea page) or Developed fully (upgraded into a full Deep Spark idea page in
 * place). The top-level Deep Spark button runs the full pipeline directly off
 * the typed direction. Follows the settings/provider/search idiom from
 * src/app/papers/page.tsx and src/components/feed/FeedRefreshBar.tsx.
 */
export function SparkPanel({ clusterPageIds, onIdeaSaved }: SparkPanelProps) {
  const [direction, setDirection] = useState("")
  const [quickState, setQuickState] = useState<QuickState>({ status: "idle" })
  const [seedUi, setSeedUi] = useState<Record<number, SeedSaveState>>({})
  const [deepState, setDeepState] = useState<DeepRunState>({ status: "idle" })
  const startedHere = useRef(false)
  const deepLockRef = useRef(false)
  const confirmRunningRef = useRef(false)
  const onSaved = useRef(onIdeaSaved)
  useEffect(() => {
    onSaved.current = onIdeaSaved
  }, [onIdeaSaved])

  useEffect(() => {
    const controller = new AbortController()
    void observeSkillJob("spark-quick", job => {
      if (startedHere.current) return
      if (job.status === "running") setQuickState({ status: "loading" })
      else if (job.status === "completed") {
        const result = job.result as QuickSparkResult
        setQuickState({ status: "done", seeds: result.seeds, costUsd: result.costUsd })
      } else setQuickState({ status: "error", message: job.error ?? "Spark did not complete." })
    }, controller.signal).catch(error => { if (!controller.signal.aborted && !startedHere.current) setQuickState({ status: "error", message: String(error) }) })
    void observeSkillJob("spark-deep", job => {
      if (startedHere.current) return
      if (job.status === "running") setDeepState({ status: "running", phase: typeof job.progress?.phase === "string" ? job.progress.phase : null })
      else if (job.status === "completed") {
        const result = job.result as DeepSparkResult
        setDeepState({ status: "done", outcome: result.outcome, costUsd: result.costUsd })
        onSaved.current?.()
      } else setDeepState({ status: "error", message: job.error ?? "Deep Spark did not complete." })
    }, controller.signal).catch(error => { if (!controller.signal.aborted && !startedHere.current) setDeepState({ status: "error", message: String(error) }) })
    return () => controller.abort()
  }, [])

  const quickBusy = quickState.status === "loading"
  const deepBusy =
    deepState.status === "estimating" ||
    deepState.status === "confirming" ||
    deepState.status === "running"
  const canRun = direction.trim().length > 0 && !quickBusy && !deepBusy

  const cancelDeep = useCallback(() => {
    deepLockRef.current = false
    confirmRunningRef.current = false
    setDeepState({ status: "idle" })
  }, [])

  useEffect(() => {
    if (deepState.status !== "confirming") return
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") cancelDeep()
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [deepState.status, cancelDeep])

  /** Ensures `seed` has a saved idea page, reusing an already-saved one for
   * this index — returns its bare wiki id (no ".md"). Shared by the explicit
   * Save button and "Develop fully" (which saves only after the user confirms
   * the Deep Spark cost estimate). */
  async function persistSeed(seed: Seed, index: number): Promise<string> {
    const existing = seedUi[index]
    if (existing?.status === "saved") return existing.pageId
    setSeedUi((prev) => ({ ...prev, [index]: { status: "saving" } }))
    try {
      const result = await saveSeedRemote(seed)
      const pageId = result.path.replace(/\.md$/, "")
      setSeedUi((prev) => ({ ...prev, [index]: { status: "saved", pageId } }))
      onIdeaSaved?.()
      return pageId
    } catch (err) {
      setSeedUi((prev) => ({
        ...prev,
        [index]: { status: "error", message: err instanceof Error ? err.message : String(err) },
      }))
      throw err
    }
  }

  async function handleQuickSpark() {
    startedHere.current = true
    setQuickState({ status: "loading" })
    setSeedUi({})
    deepLockRef.current = false
    confirmRunningRef.current = false
    setDeepState({ status: "idle" })
    try {
      const result = await quickSparkRemote({ direction, clusterPageIds })
      setQuickState({ status: "done", seeds: result.seeds, costUsd: result.costUsd })
    } catch (err) {
      setQuickState({ status: "error", message: err instanceof Error ? err.message : String(err) })
    }
  }

  async function handleSaveSeed(seed: Seed, index: number) {
    try {
      await persistSeed(seed, index)
    } catch {
      // persistSeed already records the error state on seedUi[index]
    }
  }

  async function beginDeep(request: PendingDeepRun) {
    if (deepLockRef.current) return
    deepLockRef.current = true
    setDeepState({ status: "estimating", seedIndex: request.seedIndex })
    try {
      const costUsd = await estimateRemote()
      setDeepState({ status: "confirming", costUsd, request, seedIndex: request.seedIndex })
    } catch (err) {
      deepLockRef.current = false
      setDeepState({
        status: "error",
        message: err instanceof Error ? err.message : String(err),
        seedIndex: request.seedIndex,
      })
    }
  }

  async function confirmDeep(request: PendingDeepRun) {
    if (confirmRunningRef.current) return
    confirmRunningRef.current = true
    startedHere.current = true
    setDeepState({ status: "running", phase: null, seedIndex: request.seedIndex })
    try {
      const seedPageId =
        request.seed !== undefined && request.seedIndex !== undefined
          ? await persistSeed(request.seed, request.seedIndex)
          : undefined
      const result = await deepSparkRemote(
        {
          direction: request.direction,
          clusterPageIds: request.clusterPageIds,
          seedPageId,
        },
        (phase) => setDeepState((prev) => (prev.status === "running" ? { ...prev, phase } : prev)),
      )
      setDeepState({ status: "done", outcome: result.outcome, costUsd: result.costUsd, seedIndex: request.seedIndex })
      if (result.outcome.kind === "idea") onIdeaSaved?.()
    } catch (err) {
      setDeepState({
        status: "error",
        message: err instanceof Error ? err.message : String(err),
        seedIndex: request.seedIndex,
      })
    } finally {
      confirmRunningRef.current = false
      deepLockRef.current = false
    }
  }

  async function handleDeepSpark() {
    await beginDeep({ direction, clusterPageIds })
  }

  async function handleDevelopSeed(seed: Seed, index: number) {
    await beginDeep({
      direction: `${seed.title}: ${seed.hook}`,
      clusterPageIds: seed.groundingPageIds,
      seed,
      seedIndex: index,
    })
  }

  const deepRunStatusForSeeds = deepBusy ? "running" : deepState.status

  return (
    <div>
      <textarea
        value={direction}
        onChange={(e) => setDirection(e.target.value)}
        placeholder="What direction should Spark explore? e.g. 'sparse attention for long-context retrieval'"
        rows={3}
        className="w-full text-[13px] text-espresso border border-border-warm rounded-card px-3 py-2 bg-light-surface"
      />

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void handleQuickSpark()}
          disabled={!canRun}
          className="text-[13px] text-on-accent bg-orange hover:bg-orange/90 rounded-pill px-4 py-1.5 font-medium disabled:opacity-50"
        >
          {quickBusy ? "Sparking…" : "Quick Spark"}
        </button>
        <button
          type="button"
          onClick={() => void handleDeepSpark()}
          disabled={!canRun}
          className="text-[13px] text-espresso rounded-pill border border-border-warm px-4 py-1.5 disabled:opacity-50"
        >
          {deepState.status === "estimating" && deepState.seedIndex === undefined ? "Estimating…" : "Deep Spark"}
        </button>
        {clusterPageIds && clusterPageIds.length > 0 && (
          <span className="text-[12px] text-muted-text tracking-body">
            Pre-filled from {clusterPageIds.length} recently-added paper{clusterPageIds.length === 1 ? "" : "s"}
          </span>
        )}
      </div>

      {quickState.status === "error" && <LlmErrorMessage message={quickState.message} />}

      {quickState.status === "done" && (
        <div className="mt-4 flex flex-col gap-3">
          <div className="text-[12px] text-muted-text tracking-body">
            {quickState.seeds.length} seed{quickState.seeds.length === 1 ? "" : "s"} · {formatCost(quickState.costUsd, 4)}
          </div>
          {quickState.seeds.map((seed, i) => (
            <SeedCard
              key={i}
              seed={seed}
              saveState={seedUi[i] ?? { status: "idle" }}
              onSave={() => void handleSaveSeed(seed, i)}
              onDevelop={() => void handleDevelopSeed(seed, i)}
              developBusy={deepState.status === "running" && deepState.seedIndex === i}
              developDisabled={isDevelopButtonDisabled(deepRunStatusForSeeds, seedUi[i]?.status ?? "idle")}
            />
          ))}
        </div>
      )}

      {deepState.status === "estimating" && deepState.seedIndex !== undefined && (
        <div className="mt-4 border border-border-warm rounded-card px-4 py-3 bg-light-surface text-[13px] text-muted-text">
          Estimating Deep Spark cost…
        </div>
      )}

      {deepState.status === "confirming" && (
        <div
          role="dialog"
          aria-label="Confirm Deep Spark"
          className="mt-4 border border-border-warm rounded-card px-4 py-3 bg-light-surface"
        >
          <p className="text-[13px] text-espresso">{formatDeepSparkConfirm(deepState.costUsd)}</p>
          <div className="mt-3 flex items-center gap-2">
            <button
              type="button"
              onClick={() => void confirmDeep(deepState.request)}
              className="text-[13px] text-on-accent bg-orange hover:bg-orange/90 rounded-pill px-4 py-1.5 font-medium transition-colors"
            >
              Proceed
            </button>
            <button
              type="button"
              onClick={cancelDeep}
              className="text-[13px] text-muted-text hover:text-espresso rounded-pill border border-border-warm px-3 py-1.5 transition-colors"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {deepState.status === "running" && (
        <div className="mt-4 border border-border-warm rounded-card px-4 py-3 bg-light-surface">
          <div className="text-[13px] text-espresso font-medium">
            {deepState.seedIndex !== undefined ? "Developing idea fully…" : "Running Deep Spark…"}
          </div>
          <DeepProgress phase={deepState.phase} />
        </div>
      )}

      {deepState.status === "error" && <LlmErrorMessage message={deepState.message} />}

      {deepState.status === "done" && <DeepOutcomeCard outcome={deepState.outcome} costUsd={deepState.costUsd} onSaved={onIdeaSaved} />}
    </div>
  )
}

export function DeepOutcomeCard({ outcome, costUsd, onSaved }: { outcome: DeepSparkOutcome; costUsd: number | null; onSaved?: () => void }) {
  const display = describeDeepOutcome(outcome)
  const [saved, setSaved] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const saveOperation = useRef<string | null>(null)
  async function saveProposal() {
    if (outcome.kind !== "proposal") return
    setSaving(true); setError(null)
    saveOperation.current ??= crypto.randomUUID()
    try {
      const response = await fetch(`/api/tools/runs/${outcome.workflowId}/save`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ artifactIds: [outcome.artifactId], operationId: saveOperation.current }) })
      if (!response.ok) throw new Error("Could not save this proposal. Your saved output is still available.")
      setSaved(true); onSaved?.()
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Could not save proposal") }
    finally { setSaving(false) }
  }
  return (
    <div className="mt-4 border border-border-warm rounded-card px-4 py-3 bg-light-surface">
      <div className="text-[13px] text-espresso font-medium">{display.heading}</div>
      <div className="mt-1 text-[13px]/[18px] text-espresso">{display.message}</div>
      {(outcome.kind === "idea" || (outcome.kind === "proposal" && saved)) && (
        <Link
          href={wikiHref(outcome.ideaPageId)}
          className="mt-2 inline-block text-[13px] text-accent-ink hover:text-accent-ink-hover font-medium"
        >
          View idea page →
        </Link>
      )}
      {outcome.kind === "proposal" && !saved && (
        <div className="mt-2 flex gap-3 text-[13px] text-accent-ink">
          <a href={`/api/tools/runs/${outcome.workflowId}/artifacts/${outcome.artifactId}`}>View proposal</a>
          <button disabled={saving} onClick={saveProposal}>{saving ? "Saving…" : "Save to wiki"}</button>
        </div>
      )}
      {error && <p role="alert" className="mt-2 text-[13px] text-espresso">{error}</p>}
      <div className="mt-2 text-[12px] text-muted-text tracking-body">{formatCost(costUsd)}</div>
    </div>
  )
}
