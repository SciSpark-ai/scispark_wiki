import { readLedger, recordOrchestratorRun } from "@/lib/runs/ledger"
import { ndjsonSkillRoute, getSkillTestOverrides } from "@/lib/server/skill-route"
import { buildProvider, loadSettings, resolveTier, usesLocalEngine } from "@/lib/llm/settings"
import { nodeFeedSearchFn } from "@/lib/papers/node-search"
import { runFeed, type FeedStage } from "@/lib/skills/feed"
import { feedCachePath, loadFeed } from "@/lib/skills/feed-cache"
import type { VaultStorage } from "@/lib/vault/storage"
import {
  skillSingleFlightFor,
  type ActiveFeedRefresh,
} from "@/lib/server/skill-singleflight-state"

const assessmentFailure = "AI relevance assessment did not complete. Your previous feed is still shown. Check your AI connection in Settings before retrying."

/** Per-project active refreshes anchored to the vault's single-flight state object
 * so `resetFeedRefreshForTests()` automatically resets project tracks alongside the global track. */
const projectFeedsByState = new WeakMap<
  ReturnType<typeof skillSingleFlightFor>,
  Map<string, ActiveFeedRefresh>
>()

function normalizeProjectId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "string") throw new Error("projectId must be a string")
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  // Strict slug validation prevents path traversal before touching vault storage.
  feedCachePath(trimmed)
  return trimmed
}

function getActiveFeed(vault: VaultStorage, projectId?: string): ActiveFeedRefresh | null {
  const state = skillSingleFlightFor(vault)
  if (!projectId) return state.feed
  return projectFeedsByState.get(state)?.get(projectId) ?? null
}

function setActiveFeed(vault: VaultStorage, projectId: string | undefined, active: ActiveFeedRefresh | null): void {
  const state = skillSingleFlightFor(vault)
  if (!projectId) {
    state.feed = active
    return
  }
  let map = projectFeedsByState.get(state)
  if (!map) {
    map = new Map()
    projectFeedsByState.set(state, map)
  }
  if (active) map.set(projectId, active)
  else map.delete(projectId)
}

async function parseGetInput(request: Request): Promise<{ cachedAt: string | null; projectId?: string }> {
  const url = new URL(request.url)
  return {
    cachedAt: request.headers.get("x-feed-generated-at"),
    projectId: normalizeProjectId(url.searchParams.get("projectId")),
  }
}

async function parsePostInput(request: Request): Promise<{ projectId?: string }> {
  const raw = await request.text()
  if (!raw.trim()) return {}
  const parsed = JSON.parse(raw) as unknown
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid feed refresh request body")
  }
  return { projectId: normalizeProjectId((parsed as { projectId?: unknown }).projectId) }
}

/** Older route versions recorded degraded replacements as ok. Read only the
 * bounded skill records newer than the retained cache; never rewrite history or
 * expose their raw errors. New records carry cacheUpdated and skip this path. */
async function legacyAssessmentFailed(vault: VaultStorage, after: number, before: number) {
  const paths = (await vault.list(".scispark/runs/")).filter(path => {
    const time = Number(path.match(/\/run-(\d+)-[^/]+\.json$/)?.[1])
    return time > after && time <= before
  }).sort().reverse().slice(0, 40)
  for (const path of paths) {
    try {
      const record = JSON.parse((await vault.read(path)) ?? "null")
      if (record?.skill === "recommendation-assessment" && ["error", "budget_exceeded"].includes(record.status)) return true
    } catch { /* Ignore corrupt diagnostics; leave the saved feed intact. */ }
  }
  return false
}

async function checkModels(settings: Awaited<ReturnType<typeof loadSettings>>) {
  if (!usesLocalEngine(settings)) return
  const overrides = getSkillTestOverrides().providerOverride
  for (const tier of ["strong", "fast"] as const) {
    const provider = overrides?.[tier] ?? buildProvider(settings, tier)
    await provider.preflight?.(resolveTier(settings, tier).model)
  }
}

function broadcast(state: ActiveFeedRefresh, stage: FeedStage): void {
  state.stage = stage
  for (const listener of state.listeners) {
    try {
      listener({ type: "progress", stage, startedAt: state.startedAt })
    } catch {
      // A disconnected stream must not interrupt the shared provider run.
      state.listeners.delete(listener)
    }
  }
}

async function observe(state: ActiveFeedRefresh, emit: (event: object) => void) {
  state.listeners.add(emit)
  emit({ type: "progress", stage: state.stage, startedAt: state.startedAt })
  try {
    return await state.promise
  } finally {
    state.listeners.delete(emit)
  }
}

/** Reconnect to this profile's active run (global or project track) without ever starting provider work.
 * A null result means there is no active run; Home loads the persisted feed.
 * The shared stream helper disconnects only this observer on navigation. */
export const GET = ndjsonSkillRoute<{ cachedAt: string | null; projectId?: string }>(async ({ cachedAt, projectId }, vault, emit) => {
  const existing = getActiveFeed(vault, projectId)
  if (existing) return observe(existing, emit)
  // Read-only readiness also explains an unavailable saved model on old runs
  // whose historical ledger predates explicit degraded-outcome recording.
  await checkModels(await loadSettings(vault))
  const cached = await loadFeed(vault, projectId)
  const matchesTrack = (run: { meta?: Record<string, unknown> }) => {
    const recordedProjectId = typeof run.meta?.projectId === "string" ? run.meta.projectId : undefined
    return recordedProjectId === projectId
  }
  const [latest, previous] = (await readLedger(vault, { limit: 200 })).filter(
    (run) => run.orchestrator === "feed-refresh" && matchesTrack(run),
  )
  if (latest && (!cached || latest.ts >= cached.generatedAt)
    && (latest.status === "failed" || (latest.status === "degraded" && latest.meta?.cacheUpdated === false))) {
    throw new Error(latest.reason ?? "The last refresh did not update your feed. Your previous papers remain available.")
  }
  if (!projectId && cached && latest?.status === "ok" && latest.meta?.cacheUpdated === undefined
    && await legacyAssessmentFailed(vault, Math.max(Date.parse(cached.generatedAt), previous ? Date.parse(previous.ts) : 0), Date.parse(latest.ts))) {
    throw new Error(assessmentFailure)
  }
  // Completion can fall between Home reading its cache and attaching here.
  // Only return a changed cache, so a normal visit does not overwrite locally
  // filtered (dismissed) cards or replay an old completion notice.
  if (cachedAt !== null) {
    if (cached && cached.generatedAt !== cachedAt) return cached
  }
  return null
}, parseGetInput)

/**
 * POST /api/skills/feed/refresh — body `{ projectId? }`, streaming NDJSON progress.
 *
 * The provider pipeline is single-flight per vault AND per track (`global` vs
 * `projectId`): reloading or switching tabs joins that track's active promise,
 * while refreshing Track A never clobbers Track B's job or cache.
 */
export const POST = ndjsonSkillRoute<{ projectId?: string }>(async ({ projectId }, vault, emit) => {
  const existing = getActiveFeed(vault, projectId)
  if (existing) return observe(existing, emit)

  // Start on the next microtask so the active state is visible before any async
  // dependency lookup can yield to a second request.
  const state: ActiveFeedRefresh = {
    startedAt: Date.now(),
    stage: null,
    listeners: new Set([emit]),
    promise: Promise.resolve().then(async () => {
      const overrides = getSkillTestOverrides()
      const trackMeta = projectId ? { projectId } : {}
      let outcome: { feed: Awaited<ReturnType<typeof runFeed>>; reason?: string }
      try {
        const settings = await loadSettings(vault)
        await checkModels(settings)
        const feed = await runFeed(vault, {
          searchFn: overrides.searchFn ?? nodeFeedSearchFn(vault),
          settings,
          providerOverride: overrides.providerOverride,
          onStage: (stage) => broadcast(state, stage),
          projectId,
        })
        const cached = await loadFeed(vault, projectId)
        const cacheUpdated = cached?.generatedAt === feed.generatedAt
        const unranked = feed.recommendation?.status === "unranked"
        const reason = !cacheUpdated
          ? unranked
            ? assessmentFailure
            : "No new recommendations met the relevance threshold. Your previous feed is still shown."
          : undefined
        const degraded = !cacheUpdated || unranked
          || feed.recommendation?.warnings.some(warning => warning.startsWith("AI search planning") || warning.startsWith("AI relevance assessment"))
          || feed.recommendation?.retrieval.some(trace => trace.error)
        await recordOrchestratorRun(vault, {
          orchestrator: "feed-refresh",
          trigger: "user",
          status: degraded ? "degraded" : "ok",
          reason,
          costUsd: feed.costUsd,
          meta: { ...trackMeta, itemCount: feed.items.length, generatedAt: feed.generatedAt, cacheUpdated },
        })
        outcome = { feed, reason }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        await recordOrchestratorRun(vault, {
          orchestrator: "feed-refresh",
          trigger: "user",
          status: "failed",
          reason,
          ...(projectId ? { meta: trackMeta } : {}),
        })
        throw err
      }
      // A rejected replacement must not briefly replace the page with results
      // that disappear on navigation. Report the durable outcome instead.
      if (outcome.reason) throw new Error(outcome.reason)
      return outcome.feed
    }),
  }
  setActiveFeed(vault, projectId, state)

  try {
    return await state.promise
  } finally {
    state.listeners.delete(emit)
    if (getActiveFeed(vault, projectId) === state) setActiveFeed(vault, projectId, null)
  }
}, parsePostInput)
