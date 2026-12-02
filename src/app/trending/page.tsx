"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { getOpenVault } from "@/lib/vault/get-vault"
import { readUserModel } from "@/lib/usermodel/pages"
import { effectiveTrackedFields, TRENDING_SETTINGS_CHANGED_EVENT } from "@/lib/trending/fields"
import { shouldRederiveAnchors } from "@/lib/trending/anchors"
import type { TrendingSettings } from "@/lib/trending/settings"
import { loadTrendingSettingsRemote } from "@/lib/trending/settings-client"
import {
  loadBoard,
  isStale,
  anchorsMatchBoard,
} from "@/lib/trending/cache"
import type { TrendingBoard } from "@/lib/trending/types"
import { refreshTrendingDashboard } from "@/lib/trending/client"
import { observeSkillJob } from "@/lib/skills/job-client"
import { useUIStore } from "@/stores/ui-store"
import { LlmErrorMessage } from "@/components/papers/LlmErrorMessage"
import { Button } from "@/components/ui/Button"
import { LoadingState } from "@/components/ui/LoadingState"
import { OverviewStrip } from "@/components/trending/OverviewStrip"
import { TrendingWorkspace } from "@/components/trending/TrendingWorkspace"
import { StickyPageTop } from "@/components/ui/StickyPageTop"
import { listToolsRemote, updateToolVersionRemote } from "@/lib/extensions/client"
import { toolKey } from "@/lib/extensions/contracts"

type State =
  | { status: "loading" }
  | { status: "disabled" } // scispark.builtin:trending is off on this profile
  | { status: "empty" } // no tracked fields
  | { status: "ready"; dashboard: TrendingBoard }
  | { status: "error"; message: string }

const TRENDING_TOOL_KEY = toolKey({ packageId: "scispark.builtin", skillId: "trending" })

function isDisabledToolMessage(message: string): boolean {
  return /\bnot enabled\b|Add it from Tools/i.test(message)
}

function formatUpdated(iso: string): string {
  try {
    return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
  } catch {
    return iso
  }
}

export default function TrendingPage() {
  const [state, setState] = useState<State>({ status: "loading" })
  const [refreshing, setRefreshing] = useState(false)
  const [toolDisabled, setToolDisabled] = useState(false)
  const [enablingTool, setEnablingTool] = useState(false)
  const [enableError, setEnableError] = useState<string | null>(null)
  // Refresh outcome is tracked separately from `state` so a failed refresh
  // never wipes an already-displayed dashboard (see FeedRefreshBar/page.tsx
  // precedent: refresh errors stay local, old content remains visible with a
  // retry affordance).
  const [refreshError, setRefreshError] = useState<string | null>(null)
  // Fires with each anchor DISCIPLINE's label (not the user's narrow
  // interest fields — SP4 scopes retrieval to broad anchor disciplines).
  const [refreshingDiscipline, setRefreshingDiscipline] = useState<string | null>(null)
  const [anchorsOverridden, setAnchorsOverridden] = useState<boolean | null>(null)
  const started = useRef(false)
  const startedHere = useRef(false)
  const refreshingRef = useRef(false)
  const toolDisabledRef = useRef(false)
  const refreshGenRef = useRef(0)
  const queuedSettingsRef = useRef<TrendingSettings | null | undefined>(undefined)
  const mountedRef = useRef(true)
  const openSettingsModal = useUIStore((s) => s.openSettingsModal)

  const updateToolDisabled = useCallback((disabled: boolean) => {
    toolDisabledRef.current = disabled
    setToolDisabled(disabled)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      queuedSettingsRef.current = undefined
    }
  }, [])

  const runRefresh = useCallback(async (settingsOverride?: TrendingSettings) => {
    if (refreshingRef.current) {
      // A refresh is already in flight: invalidate its stale completion and
      // queue the latest settings to run immediately once it settles.
      refreshGenRef.current += 1
      queuedSettingsRef.current = settingsOverride ?? null
      return
    }
    startedHere.current = true
    refreshingRef.current = true
    setRefreshing(true)
    let nextOverride: TrendingSettings | undefined = settingsOverride
    try {
      while (mountedRef.current) {
        const gen = ++refreshGenRef.current
        setRefreshError(null)
        try {
          const vault = await getOpenVault()
          const [tSettings, userModel] = await Promise.all([
            nextOverride ? Promise.resolve(nextOverride) : loadTrendingSettingsRemote(),
            readUserModel(vault),
          ])
          if (mountedRef.current && refreshGenRef.current === gen) {
            setAnchorsOverridden(tSettings.anchorsOverridden)
            const fields = effectiveTrackedFields(tSettings.fields, userModel.interests)
            if (fields.length === 0 && tSettings.anchors.length === 0) {
              setState({ status: "empty" })
            } else {
              const dashboard = await refreshTrendingDashboard(fields, (discipline) => {
                if (mountedRef.current && refreshGenRef.current === gen) {
                  setRefreshingDiscipline(discipline)
                }
              })
              if (mountedRef.current && refreshGenRef.current === gen) {
                updateToolDisabled(false)
                const isTotalOutage =
                  dashboard.topics.length === 0 && dashboard.breakouts.length === 0 && Boolean(dashboard.dataError)
                if (isTotalOutage) {
                  setState((prev) => (prev.status === "ready" ? prev : { status: "ready", dashboard }))
                  setRefreshError(dashboard.dataError ?? null)
                } else {
                  setState({ status: "ready", dashboard })
                }
              }
            }
          }
        } catch (err) {
          if (mountedRef.current && refreshGenRef.current === gen) {
            const message = err instanceof Error ? err.message : String(err)
            if (isDisabledToolMessage(message)) {
              updateToolDisabled(true)
              setState((prev) => (prev.status === "ready" ? prev : { status: "disabled" }))
              setRefreshError(null)
              break
            }
            // If a dashboard is already on screen, keep it visible and surface the
            // failure inline near the Refresh button instead of clobbering the
            // ready state. Only fall back to the full-page error state when there
            // was nothing to show in the first place (first load, no cache).
            setState((prev) => (prev.status === "ready" ? prev : { status: "error", message }))
            setRefreshError(message)
          }
        }
        if (mountedRef.current && queuedSettingsRef.current !== undefined) {
          nextOverride = queuedSettingsRef.current ?? undefined
          queuedSettingsRef.current = undefined
          continue
        }
        break
      }
    } finally {
      refreshingRef.current = false
      if (mountedRef.current) {
        setRefreshing(false)
        setRefreshingDiscipline(null)
      }
    }
  }, [updateToolDisabled])

  const refresh = useCallback(() => runRefresh(), [runRefresh])

  const enableTrending = useCallback(async () => {
    setEnablingTool(true)
    setEnableError(null)
    try {
      await updateToolVersionRemote(TRENDING_TOOL_KEY, {
        action: "enable",
        operationId: crypto.randomUUID(),
        enabled: true,
      })
      if (!mountedRef.current) return
      updateToolDisabled(false)
      window.dispatchEvent(new Event("scispark-tools-changed"))
      setState((prev) => (prev.status === "ready" ? prev : { status: "loading" }))
      await runRefresh()
    } catch (err) {
      if (mountedRef.current) {
        setEnableError(err instanceof Error ? err.message : "Could not enable Trending.")
      }
    } finally {
      if (mountedRef.current) setEnablingTool(false)
    }
  }, [runRefresh, updateToolDisabled])

  useEffect(() => {
    if (started.current) return
    started.current = true
    const controller = new AbortController()
    ;(async () => {
      try {
        const [library, vault] = await Promise.all([
          listToolsRemote().catch(() => null),
          getOpenVault(),
        ])
        if (controller.signal.aborted) return
        const trendingTool = library?.tools.find(
          (t) => t.ref.packageId === "scispark.builtin" && t.ref.skillId === "trending",
        )
        const isDisabled = Boolean(trendingTool && !trendingTool.enabled)
        updateToolDisabled(isDisabled)
        const [tSettings, userModel, cached] = await Promise.all([
          loadTrendingSettingsRemote(),
          readUserModel(vault),
          loadBoard(vault),
        ])
        const fields = effectiveTrackedFields(tSettings.fields, userModel.interests)
        if (controller.signal.aborted) return
        setAnchorsOverridden(tSettings.anchorsOverridden)
        if (fields.length === 0 && tSettings.anchors.length === 0) {
          setState({ status: isDisabled ? "disabled" : "empty" })
          return
        }
        // An EMPTY stored anchor list means "not derived yet" — there is
        // nothing to compare against, so scope-staleness doesn't apply.
        const needsRederivation = tSettings.anchors.length > 0 && shouldRederiveAnchors(tSettings, fields.map((f) => f.label))
        const scopeStale =
          needsRederivation || (cached !== null && tSettings.anchors.length > 0 && !anchorsMatchBoard(cached, tSettings.anchors))
        // Always preserve and display a valid cached board even if the Trending
        // tool is currently disabled (per README: disabling a tool never hides
        // saved views). Only show the full-page Enable card upfront when no
        // cached board exists to display.
        if (!cached && isDisabled) {
          setState({ status: "disabled" })
          return
        }
        if (cached && !scopeStale) setState({ status: "ready", dashboard: cached })
        let restored = false
        await observeSkillJob("trending", job => {
          if (controller.signal.aborted || startedHere.current) return
          if (job.status === "running") {
            restored = true; setRefreshing(true)
            setRefreshingDiscipline(typeof job.progress?.field === "string" ? job.progress.field : null)
          } else {
            setRefreshing(false); setRefreshingDiscipline(null)
            if (job.status === "completed") {
              const dashboard = job.result as TrendingBoard
              restored = !isStale(dashboard, tSettings.cadence, new Date())
                && !needsRederivation
                && (!tSettings.anchors.length || anchorsMatchBoard(dashboard, tSettings.anchors))
              if (restored) setState({ status: "ready", dashboard })
            } else if (!scopeStale && (!cached || job.updatedAt >= cached.generatedAt)) {
              restored = true
              const message = job.error ?? "Refresh did not complete."
              setRefreshError(message)
              if (!cached) setState({ status: "error", message })
            }
          }
        }, controller.signal)
        if (controller.signal.aborted || restored || startedHere.current) return
        if (cached && !scopeStale) {
          // Stale-while-revalidate: show the cached board immediately —
          // fresh or stale — so the leaderboard never disappears. A stale
          // cache then triggers a background refresh (unless Trending is off);
          // the Refresh button's own `refreshing` spinner is the in-progress indicator.
          setState({ status: "ready", dashboard: cached })
          if (!isDisabled && isStale(cached, tSettings.cadence, new Date())) {
            await runRefresh(tSettings)
          }
        } else {
          // No cache at all (including an old-shaped one, which loadBoard
          // reports as a cold start), OR the cached board was built for a
          // different set of anchor disciplines. Unlike time-staleness, a
          // scope mismatch means the cached rows are for the WRONG scope —
          // showing them first would be actively misleading, so go through the
          // loading path instead of stale-while-revalidate.
          await runRefresh(tSettings)
        }
      } catch (err) {
        if (controller.signal.aborted) return
        const message = err instanceof Error ? err.message : String(err)
        setState(prev => prev.status === "ready" ? prev : { status: "error", message })
        setRefreshing(false)
        setRefreshError(message)
      }
    })()
    return () => { controller.abort(); started.current = false }
  }, [runRefresh, updateToolDisabled])

  useEffect(() => {
    let active = true
    const handleSettingsChanged = async (event: Event) => {
      try {
        const detail = (event as CustomEvent<TrendingSettings | undefined>).detail
        const vault = await getOpenVault()
        const [tSettings, userModel, cached] = await Promise.all([
          detail ? Promise.resolve(detail) : loadTrendingSettingsRemote(),
          readUserModel(vault),
          loadBoard(vault),
        ])
        if (!active) return
        setAnchorsOverridden(tSettings.anchorsOverridden)
        setRefreshError(null)
        const fields = effectiveTrackedFields(tSettings.fields, userModel.interests)
        if (fields.length === 0 && tSettings.anchors.length === 0) {
          refreshGenRef.current += 1
          queuedSettingsRef.current = undefined
          setRefreshing(false)
          setRefreshingDiscipline(null)
          setState({ status: toolDisabledRef.current ? "disabled" : "empty" })
          return
        }
        const needsRederivation = tSettings.anchors.length > 0 && shouldRederiveAnchors(tSettings, fields.map((f) => f.label))
        const scopeStale =
          needsRederivation || (cached !== null && tSettings.anchors.length > 0 && !anchorsMatchBoard(cached, tSettings.anchors))
        if (cached && !scopeStale) {
          setState({ status: "ready", dashboard: cached })
          if (!toolDisabledRef.current && isStale(cached, tSettings.cadence, new Date())) {
            await runRefresh(tSettings)
          } else {
            refreshGenRef.current += 1
            queuedSettingsRef.current = undefined
            setRefreshing(false)
            setRefreshingDiscipline(null)
          }
        } else if (!cached && toolDisabledRef.current) {
          setState({ status: "disabled" })
        } else {
          setState({ status: "loading" })
          await runRefresh(tSettings)
        }
      } catch (err) {
        if (!active) return
        const message = err instanceof Error ? err.message : String(err)
        setRefreshError(message)
      }
    }
    const listener = (event: Event) => { void handleSettingsChanged(event) }
    window.addEventListener(TRENDING_SETTINGS_CHANGED_EVENT, listener)
    return () => {
      active = false
      window.removeEventListener(TRENDING_SETTINGS_CHANGED_EVENT, listener)
    }
  }, [runRefresh])

  return (
    <div className="px-4 py-6 pb-24 sm:p-7 sm:pb-24 lg:px-9">
      <StickyPageTop className="mb-6 flex flex-col justify-between gap-4 sm:mb-8 sm:flex-row sm:items-start">
        <div>
          <h1 className="font-heading text-[32px] leading-tight text-espresso tracking-heading">Trending in your fields</h1>
          <p className="mt-2 text-[14px] text-secondary-dark">Research activity across the fields you follow.</p>
        </div>
        {state.status === "ready" && (
          <div className="flex shrink-0 flex-col gap-2 sm:items-end">
            <div className="flex items-center gap-2">
              <Button variant="secondary" onClick={() => openSettingsModal("trending")}>Edit fields</Button>
              <Button onClick={refresh} disabled={refreshing}>
                {refreshing ? "Refreshing…" : "Refresh"}
              </Button>
            </div>
            <span className="text-[12px] text-muted-text">Updated {formatUpdated(state.dashboard.generatedAt)}</span>
            {refreshing && refreshingDiscipline && <span role="status" className="text-[12px] text-secondary-dark">Gathering trends… ({refreshingDiscipline})</span>}
          </div>
        )}
      </StickyPageTop>

      {state.status === "loading" && (
        <LoadingState
          label={
            refreshing
              ? refreshingDiscipline
                ? `Gathering your disciplines’ trends… (${refreshingDiscipline})`
                : "Gathering your disciplines’ trends…"
              : "Loading…"
          }
        />
      )}
      {state.status === "disabled" && (
        <div className="mt-8 border border-border-warm rounded-card px-5 py-6 bg-light-surface max-w-lg">
          <h2 className="font-heading text-[18px] text-espresso tracking-heading-card">
            Trending is currently off for this profile
          </h2>
          <p className="mt-2 text-[13px] text-muted-text tracking-body">
            Enable Trending to track rising topics and highly cited papers in your research fields.
          </p>
          {enableError && (
            <p role="alert" className="mt-3 text-[13px] text-accent-ink">
              {enableError}
            </p>
          )}
          <Button onClick={() => void enableTrending()} disabled={enablingTool} className="mt-4">
            {enablingTool ? "Enabling…" : "Enable Trending"}
          </Button>
        </div>
      )}
      {state.status === "empty" && (
        <div className="mt-8 border border-border-warm rounded-card px-5 py-6 bg-light-surface max-w-lg">
          <h2 className="font-heading text-[18px] text-espresso tracking-heading-card">Choose your Trending topics</h2>
          <p className="mt-2 text-[13px] text-muted-text tracking-body">
            Add broad topics to see what’s trending in them.
          </p>
          <Button onClick={() => openSettingsModal("trending")} className="mt-4">
            Choose topics →
          </Button>
        </div>
      )}
      {state.status === "error" && (
        <div className="mt-6">
          <LlmErrorMessage message={state.message} />
          <Button onClick={refresh} disabled={refreshing} className="mt-3">
            {refreshing ? "Retrying…" : "Retry"}
          </Button>
          <Button variant="quiet" onClick={() => openSettingsModal("trending")} className="mt-3">Choose fields</Button>
        </div>
      )}
      {state.status === "ready" && (
        <>
          {toolDisabled && (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-card border border-border-warm bg-light-surface px-4 py-2.5 text-[13px] text-secondary-dark">
              <span className="min-w-0">
                Showing your saved Trending board. Trending refreshes are currently off for this profile.
              </span>
              <div className="flex items-center gap-2">
                {enableError && (
                  <span role="alert" className="text-[12px] text-accent-ink">
                    {enableError}
                  </span>
                )}
                <Button variant="secondary" size="sm" onClick={() => void enableTrending()} disabled={enablingTool}>
                  {enablingTool ? "Enabling…" : "Enable Trending"}
                </Button>
              </div>
            </div>
          )}
          {refreshError && (
            <div className="mb-4">
              <LlmErrorMessage message={refreshError} />
            </div>
          )}
          {state.dashboard.surveyError && (
            <p className="mb-4 text-[12px] text-muted-text tracking-body">
              AI-written summaries weren’t available from the previous refresh. Topic counts and papers are still
              available. Refresh to retry with your current AI settings.
            </p>
          )}
          {state.dashboard.dataError && (
            <p className="mb-4 text-[12px] text-muted-text tracking-body">
              Some activity data couldn’t be measured, so those topics are left off rather than guessed at. Reason:{" "}
              {state.dashboard.dataError}
            </p>
          )}
          <OverviewStrip overview={state.dashboard.overview} generatedAt={state.dashboard.generatedAt} />
          <TrendingWorkspace
            board={state.dashboard}
            autoSelected={anchorsOverridden === false}
            onChangeFields={() => openSettingsModal("trending")}
          />
        </>
      )}
    </div>
  )
}
