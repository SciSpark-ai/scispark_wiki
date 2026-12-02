import { randomUUID } from "node:crypto"
import { currentRunAttemptScope } from "../workflows/attempt-scope"
import { nativeAttempt, nativeSettings } from "../workflows/native-attempt"
import { LLMLocalEngineError } from "../llm/types"
import type { z } from "zod"
import type { VaultStorage } from "../vault/storage"
import type { LLMProvider, LLMUsage, ProviderId, Tier } from "../llm/types"
import { loadSettings, resolveTier, buildProvider, usesLocalEngine, type LLMSettings } from "../llm/settings"
import { Meter, checkBudget, BudgetExceededError } from "../llm/metering"
import { withRetry } from "../llm/retry"
import { completeStructured, StructuredOutputError } from "../llm/structured"
import { estimateCostUsd, addCosts, estimateNextCallUsd } from "../llm/pricing"
import type { SkillContext, SkillDefinition, SkillRunResult } from "./types"
import { withVaultExclusive } from "../vault/exclusive"

function makeRunId(now: () => Date): string {
  const hex = Math.floor(Math.random() * 0x10000)
    .toString(16)
    .padStart(4, "0")
  return `run-${now().getTime()}-${hex}`
}

// Track in-flight projected API spend per vault so concurrent API skills cannot
// race past dailyBudgetUsd while keeping the cross-process "ai-spend" lock out
// of external HTTP provider calls.
const inFlightProjectedUsd = new WeakMap<VaultStorage, Map<string, number>>()

function vaultHolds(storage: VaultStorage): Map<string, number> {
  let holds = inFlightProjectedUsd.get(storage)
  if (!holds) {
    holds = new Map()
    inFlightProjectedUsd.set(storage, holds)
  }
  return holds
}

function totalInFlightUsd(storage: VaultStorage): number {
  const holds = inFlightProjectedUsd.get(storage)
  if (!holds) return 0
  let sum = 0
  for (const amount of holds.values()) sum += amount
  return sum
}

/**
 * Runs a skill through the harness: every LLM call the skill makes via `ctx.llm`/
 * `ctx.llmStructured` is budget-checked, retried on transient failure, metered, and
 * accumulated into a total the run record persists regardless of outcome.
 */
export async function runSkill<I, O>(opts: {
  skill: SkillDefinition<I, O>
  input: I
  storage: VaultStorage
  settings?: LLMSettings
  providerOverride?: Partial<Record<Tier, LLMProvider>>
  now?: () => Date
  /** Provisional answer snapshots; only skills opting into a streamField emit. */
  onText?: (text: string) => void
  /** Passed through to every `withRetry` call (both `ctx.llm` and `ctx.llmStructured`). Tests use this to shrink backoff delays. */
  retryOpts?: { retries?: number; baseDelayMs?: number; sleep?: (ms: number) => Promise<void> }
}): Promise<SkillRunResult<O>> {
  const settings = await nativeSettings(opts.storage, opts.settings)
  if (usesLocalEngine(settings)) {
    return withVaultExclusive(opts.storage, "local-engine", () => runSkillLocked({ ...opts, settings }, false))
  }
  if (currentRunAttemptScope()) {
    // Native workflow attempts expect the caller to hold "ai-spend" across nativeAttempt().
    return withVaultExclusive(opts.storage, "ai-spend", () => runSkillLocked({ ...opts, settings }, true))
  }
  // Ordinary API skills acquire "ai-spend" only around budget reservation and
  // metering settlement, never across external HTTP provider calls, so Feed
  // assessment batches and Chat/Ask/Enrich do not deadlock behind each other.
  return runSkillLocked({ ...opts, settings }, false)
}

async function runSkillLocked<I, O>(
  opts: Parameters<typeof runSkill<I, O>>[0],
  holdsAiSpendLock: boolean,
): Promise<SkillRunResult<O>> {
  const now = opts.now ?? (() => new Date())
  const settings = opts.settings ?? (await loadSettings(opts.storage))
  const meter = new Meter(opts.storage, now)
  const runId = makeRunId(now)

  const totals: LLMUsage = { inputTokens: 0, outputTokens: 0 }
  let costUsd: number | null = 0
  const logs: string[] = []

  function accumulate(model: string, usage: LLMUsage): void {
    if (usage.billingMode) { totals.billingMode = usage.billingMode; totals.engine = usage.engine }
    if (usage.reported === false) totals.reported = false
    totals.inputTokens += usage.inputTokens
    totals.outputTokens += usage.outputTokens
    costUsd = addCosts(costUsd, estimateCostUsd(model, usage))
  }

  async function resolveProvider(tier: Tier): Promise<LLMProvider> {
    return opts.providerOverride?.[tier] ?? buildProvider(await nativeSettings(opts.storage, settings, tier), tier)
  }

  function releaseHold(holdId: string | null): void {
    if (!holdId) return
    inFlightProjectedUsd.get(opts.storage)?.delete(holdId)
  }

  async function reserveCallBudget(projectedUsd: number): Promise<string | null> {
    if (usesLocalEngine(settings)) return null
    const reserve = async (): Promise<string> => {
      await checkBudget(meter, settings, totalInFlightUsd(opts.storage) + projectedUsd, (message) => {
        if (!logs.includes(message)) logs.push(message)
      })
      const holdId = randomUUID()
      vaultHolds(opts.storage).set(holdId, projectedUsd)
      return holdId
    }
    return holdsAiSpendLock ? reserve() : withVaultExclusive(opts.storage, "ai-spend", reserve)
  }

  async function meterAndContinue(
    entry: {
      provider: ProviderId
      model: string
      usage: LLMUsage
    },
    holdId: string | null = null,
  ): Promise<void> {
    // Accumulate BEFORE awaiting meter.record: a metering (storage) failure must
    // not drop already-spent usage/cost from the run's totals, since the provider
    // call already happened and already cost real money.
    accumulate(entry.model, entry.usage)
    const writeAndRelease = async () => {
      try {
        await meter.record({
          skill: opts.skill.name,
          runId,
          provider: entry.provider,
          model: entry.model,
          usage: entry.usage,
        })
      } finally {
        releaseHold(holdId)
      }
    }
    try {
      if (holdsAiSpendLock && entry.usage.billingMode !== "subscription") await writeAndRelease()
      else await withVaultExclusive(opts.storage, "ai-spend", writeAndRelease)
    } catch (e) {
      releaseHold(holdId)
      logs.push(`metering failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  async function callProvider(provider: LLMProvider, model: string, request: Parameters<LLMProvider["complete"]>[1], tier: Tier) {
    if (currentRunAttemptScope()) {
      const attemptId = randomUUID()
      return nativeAttempt(provider, model, request, "meter", attemptId, async (bounded, price, day, enterDispatch) => {
        await enterDispatch()
        const result = await provider.complete(model, bounded)
        accumulate(model, result.usage)
        const record = () => new Meter(opts.storage, () => new Date(`${day}T12:00:00.000Z`)).record({ skill: opts.skill.name, runId: attemptId, provider: provider.id, model, usage: result.usage }, price(result))
        if (provider.billingMode === "subscription") await withVaultExclusive(opts.storage, "ai-spend", record)
        else await record()
        return result
      }, tier)
    }
    try { return await withRetry(() => provider.complete(model, request), opts.retryOpts) }
    catch (error) {
      if (error instanceof LLMLocalEngineError) {
        await meterAndContinue({ provider: provider.id, model, usage: error.usage })
        logs.push("The local engine attempt may have consumed plan usage. SciSpark did not retry it.")
      }
      throw error
    }
  }

  const ctx: SkillContext = {
    async llm(tier, req) {
      // Resolve just the model id (a pure settings lookup) before the budget check
      // so the projection can be priced; provider construction (which can throw
      // MissingKeyError) stays AFTER the check, preserving today's precedence —
      // an over-budget run still fails with BudgetExceededError first.
      const model = resolveTier(settings, tier).model
      const holdId = await reserveCallBudget(estimateNextCallUsd(model, req) ?? 0)
      let settled = false
      try {
        const provider = await resolveProvider(tier)
        const result = await callProvider(provider, model, req, tier)
        // Meter/price on the REQUESTED model (`model`), not the provider-echoed
        // `result.model`: pricing.ts's PRICES table is keyed by requested ids, but
        // providers commonly echo back dated/versioned snapshot ids (e.g. OpenAI's
        // "gpt-...-2026-xx-xx", Anthropic/Gemini alias resolution) that don't match
        // any PRICES key — an unmatched model silently prices as null/$0 and defeats
        // the daily budget check. Matches ctx.llmStructured below. `result.model` is
        // left untouched in the returned LLMResult for display purposes.
        if (!currentRunAttemptScope()) {
          settled = true
          await meterAndContinue({ provider: provider.id, model, usage: result.usage }, holdId)
        }
        return result
      } finally {
        if (!settled) releaseHold(holdId)
      }
    },
    async llmStructured<T>(
      tier: Tier,
      req: Parameters<SkillContext["llm"]>[1],
      schema: z.ZodType<T>,
      structuredOpts?: Parameters<SkillContext["llmStructured"]>[3],
    ) {
      // Same resolve-model-before-check, resolve-provider-after ordering as ctx.llm
      // above (see its comment): keeps BudgetExceededError taking precedence over
      // a MissingKeyError from provider construction.
      const model = resolveTier(settings, tier).model
      const holdId = await reserveCallBudget(estimateNextCallUsd(model, req) ?? 0)
      let settled = false
      try {
        const provider = await resolveProvider(tier)
        // NOTE: the projection above covers the FIRST attempt only — it is checked
        // once here, not inside completeStructured's internal validation-retry loop.
        // If that first attempt returns schema-invalid JSON, completeStructured makes
        // one more provider call to retry before giving up, and that second call is
        // never itself budget-checked. So a structured call can still spend up to
        // ~2x the projected estimate before the NEXT budget check (on the following
        // skill call) catches it. Accepted soft-overrun per the "summed usage
        // recorded once" contract — projecting here just shrinks the window from
        // "a whole call's cost" (today) to "one retry's worth" on top of a covered
        // first attempt.
        // Wrap the provider in a retry-facade so transient/rate-limit errors during a
        // structured call are retried with backoff, same as ctx.llm — completeStructured's
        // own 2-attempt loop is for schema-validation retries only, not transient failures.
        const retryingProvider: LLMProvider = {
          id: provider.id,
          billingMode: provider.billingMode,
          jsonSchemaTarget: provider.jsonSchemaTarget,
          complete: (m, r) => callProvider(provider, m, r, tier),
        }
        try {
          const { value, usage } = await completeStructured(retryingProvider, model, req, schema, {
            ...structuredOpts, onText: opts.onText,
          })
          if (!currentRunAttemptScope()) {
            settled = true
            await meterAndContinue({ provider: provider.id, model, usage }, holdId)
          }
          return value
        } catch (e) {
          // A structured-output call that FAILS validation still called the model
          // (usually twice) and still spent provider tokens. Meter that spend before
          // the error propagates so failures are never silently billed — the run
          // still rejects (the skill sees the error), but the cost lands in the
          // usage log / budget just like a successful call's would.
          if (!currentRunAttemptScope() && e instanceof StructuredOutputError && (e.usage.inputTokens > 0 || e.usage.outputTokens > 0)) {
            settled = true
            await meterAndContinue({ provider: provider.id, model, usage: e.usage }, holdId)
          }
          throw e
        }
      } finally {
        if (!settled) releaseHold(holdId)
      }
    },
    log(msg) {
      logs.push(msg)
    },
  }

  let status: SkillRunResult<O>["status"] = "ok"
  let output: O | undefined
  let error: string | undefined

  try {
    output = await opts.skill.run(ctx, opts.input)
  } catch (e) {
    opts.onText?.("")
    status = e instanceof BudgetExceededError ? "budget_exceeded" : "error"
    error = e instanceof Error ? e.message : String(e)
  }

  const run: SkillRunResult<O> = {
    runId,
    skill: opts.skill.name,
    status,
    output,
    error,
    usage: totals,
    costUsd,
    logs,
  }

  try {
    await opts.storage.write(`.scispark/runs/${runId}.json`, JSON.stringify(run, null, 2))
  } catch (e) {
    // A storage failure here must not turn a completed run into a rejected
    // promise: the caller still gets a coherent SkillRunResult (with whatever
    // output/usage/cost was already computed), just noted as unpersisted.
    logs.push(`run record persist failed: ${e instanceof Error ? e.message : String(e)}`)
  }

  return run
}
