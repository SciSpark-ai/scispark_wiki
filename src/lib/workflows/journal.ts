import { AsyncLocalStorage } from "node:async_hooks"
import { createHash, randomUUID } from "node:crypto"
import { z } from "zod"
import { DigestSchema, UuidSchema } from "../extensions/contracts"
import { withVaultExclusive } from "../vault/exclusive"
import { processIsAlive } from "../vault/node-fs-storage"
import type { WorkflowContext } from "./context"
import { RunEventInputSchema, RunEventSchema, RunStatusSchema, StepIntentSchema, UsageJournalSchema, WorkflowJournalSchema,
  type RunEventInput, type RunStatus, type StepIntent, type ToolRun, type WorkflowJournal, type WorkflowLease } from "./contracts"
import { readRunEventTail, readRun } from "./store"
import { WorkflowLimitError } from "./usage"

const runtime = globalThis as typeof globalThis & { __scisparkWorkflowProcessId?: string }
const processId = runtime.__scisparkWorkflowProcessId ??= randomUUID()
export const LEASE_MILLISECONDS = 30_000
export type { WorkflowJournal, WorkflowLease } from "./contracts"
const StepSchema = z.object({
  schemaVersion: z.literal(1), runId: UuidSchema, intent: StepIntentSchema, leaseId: UuidSchema,
  state: z.enum(["not_started", "pending", "completed"]), retryOperation: UuidSchema.optional(), response: z.string().optional(), responseHash: DigestSchema.optional(),
}).strict()
const root = (id: string) => `.scispark/tool-runs/${UuidSchema.parse(id)}`
export const workflowHash = (value: string) => createHash("sha256").update(value).digest("hex")
/** Stable JSON is also the durable operation/intent conflict boundary. */
export function canonicalJson(value: unknown): string {
  const normalize = (v: unknown): unknown => Array.isArray(v) ? v.map(normalize)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, normalize(x)])) : v
  return JSON.stringify(normalize(value))
}
async function state(ctx: WorkflowContext, id: string): Promise<{ run: ToolRun; journal: WorkflowJournal }> {
  const run = await readRun(ctx, id)
  if (!run) throw new Error("Workflow run not found")
  const raw = await ctx.storage.read(`${root(id)}/journal.json`)
  const journal = raw === null ? WorkflowJournalSchema.parse({ schemaVersion: 1, runId: id, profileId: ctx.profileId, vaultId: ctx.vaultId,
    status: run.status, lease: null, actions: [] }) : WorkflowJournalSchema.parse(JSON.parse(raw))
  if (journal.runId !== id || journal.profileId !== ctx.profileId || journal.vaultId !== ctx.vaultId) throw new Error("Workflow journal owner mismatch")
  return { run, journal }
}
async function eventUnderLock(ctx: WorkflowContext, run: ToolRun, input: RunEventInput): Promise<ToolRun> {
  const tail = await readRunEventTail(ctx, run.id)
  const seq = Math.max(run.eventCursor, tail?.seq ?? 0) + 1
  const event = RunEventSchema.parse({ ...RunEventInputSchema.parse(input), runId: run.id, seq })
  await ctx.storage.write(`${root(run.id)}/events/${String(seq).padStart(16, "0")}.json`, JSON.stringify(event))
  return { ...run, eventCursor: seq, updatedAt: new Date().toISOString() }
}
/** Lifecycle journal commits before its run mirror and public status event. Readers
 * repair either interrupted write, including an event already committed on disk. */
async function persist(ctx: WorkflowContext, run: ToolRun, journal: WorkflowJournal): Promise<ToolRun> {
  const serialized = JSON.stringify(WorkflowJournalSchema.parse(journal))
  if (await ctx.storage.read(`${root(run.id)}/journal.json`) !== serialized) await ctx.storage.write(`${root(run.id)}/journal.json`, serialized)
  const tail = await readRunEventTail(ctx, run.id)
  if (!tail || (run.status !== journal.status && !(tail.type === "status" && tail.status === journal.status))) run = await eventUnderLock(ctx, run, { type: "status", status: journal.status })
  const changed = run.status !== journal.status || run.eventCursor < (tail?.seq ?? 0)
  const updated = { ...run, status: journal.status, eventCursor: Math.max(run.eventCursor, tail?.seq ?? 0), updatedAt: changed ? new Date().toISOString() : run.updatedAt }
  const runJson = JSON.stringify(updated, null, 2)
  if (await ctx.storage.read(`${root(run.id)}/run.json`) !== runJson) await ctx.storage.write(`${root(run.id)}/run.json`, runJson)
  return updated
}
function assertLease(journal: WorkflowJournal, lease: WorkflowLease): void {
  if (!journal.lease || journal.lease.id !== lease.id || journal.lease.processId !== lease.processId || journal.lease.pid !== lease.pid) throw new Error("Workflow lease no longer owned")
}
export function leaseOwnerAlive(lease: WorkflowLease | null, now = Date.now()): boolean {
  if (lease === null) return false
  // Expired leases must not deadlock recovery forever (e.g. after a crash followed by OS PID reuse).
  if (!Number.isFinite(lease.expiresAt) || lease.expiresAt <= now) return false
  // Same OS PID with a different processId proves a prior process exited and this process reused its PID.
  if (lease.pid === process.pid && lease.processId !== processId) return false
  return processIsAlive(lease.pid)
}
export async function readWorkflowJournal(ctx: WorkflowContext, id: string): Promise<WorkflowJournal> {
  return withVaultExclusive(ctx.storage, `workflow-${UuidSchema.parse(id)}`, async () => {
    const { run, journal } = await state(ctx, id)
    await persist(ctx, run, journal)
    return journal
  })
}
export async function claimRunLease(ctx: WorkflowContext, id: string): Promise<WorkflowLease | null> {
  return withVaultExclusive(ctx.storage, `workflow-${UuidSchema.parse(id)}`, async () => {
    const { run, journal } = await state(ctx, id)
    if (journal.cancelRequested || leaseOwnerAlive(journal.lease) || !["queued", "running", "interrupted"].includes(journal.status)) return null
    const lease = { id: randomUUID(), processId, pid: process.pid, expiresAt: Date.now() + LEASE_MILLISECONDS }
    journal.lease = lease; journal.status = "running"
    await persist(ctx, run, journal)
    return lease
  })
}
export async function renewRunLease(ctx: WorkflowContext, id: string, lease: WorkflowLease): Promise<RunStatus> {
  return withVaultExclusive(ctx.storage, `workflow-${UuidSchema.parse(id)}`, async () => {
    const { run, journal } = await state(ctx, id)
    assertLease(journal, lease)
    journal.lease!.expiresAt = Date.now() + LEASE_MILLISECONDS
    await persist(ctx, run, journal)
    return journal.status
  })
}
export async function releaseRunLease(ctx: WorkflowContext, id: string, lease: WorkflowLease): Promise<void> {
  await withVaultExclusive(ctx.storage, `workflow-${UuidSchema.parse(id)}`, async () => {
    const { run, journal } = await state(ctx, id)
    if (journal.lease?.id !== lease.id) return
    assertLease(journal, lease); journal.lease = null
    await persist(ctx, run, journal)
  })
}
export async function transitionRun(ctx: WorkflowContext, id: string, status: RunStatus, lease?: WorkflowLease): Promise<ToolRun> {
  RunStatusSchema.parse(status)
  return withVaultExclusive(ctx.storage, `workflow-${UuidSchema.parse(id)}`, async () => {
    const { run, journal } = await state(ctx, id)
    if (journal.cancelRequested) throw new Error("Workflow cancellation is pending")
    if (lease) {
      assertLease(journal, lease)
      if (journal.status !== "running") throw new Error("Workflow is not running")
    }
    if (["completed", "failed", "cancelled"].includes(journal.status) && status !== journal.status) throw new Error("Workflow run is terminal")
    journal.status = status
    return persist(ctx, run, journal)
  })
}
export async function actionOnRun(ctx: WorkflowContext, id: string, operationId: string, type: "cancel" | "resume"): Promise<ToolRun> {
  UuidSchema.parse(operationId)
  return withVaultExclusive(ctx.storage, `workflow-${UuidSchema.parse(id)}`, async () => {
    const { run, journal } = await state(ctx, id)
    const usageRaw = await ctx.storage.read(`${root(id)}/usage.json`)
    if (usageRaw !== null) {
      const usage = UsageJournalSchema.parse(JSON.parse(usageRaw))
      if (usage.runId !== id || usage.profileId !== ctx.profileId || usage.vaultId !== ctx.vaultId) throw new Error("Workflow usage owner mismatch")
      if (usage.extensions.some(e => e.operationId === operationId)) throw new Error("Workflow action operation conflict")
    }
    const previous = journal.actions.find(a => a.operationId === operationId)
    if (previous) {
      if (previous.type !== type) throw new Error("Workflow action operation conflict")
      if (type === "cancel" && journal.cancelRequested && !leaseOwnerAlive(journal.lease)) {
        delete journal.cancelRequested; journal.lease = null; journal.status = "cancelled"
      }
      return persist(ctx, run, journal)
    }
    if (type === "cancel") {
      if (["completed", "failed"].includes(journal.status)) throw new Error("Workflow run is terminal")
      if (journal.status !== "cancelled" && leaseOwnerAlive(journal.lease)) journal.cancelRequested ??= operationId
      else {
        delete journal.cancelRequested
        if (!leaseOwnerAlive(journal.lease)) journal.lease = null
        journal.status = "cancelled"
      }
    } else {
      if (journal.cancelRequested) throw new Error("Workflow cancellation is pending")
      if (journal.status === "needs_attention") throw new Error("Reconcile the uncertain outcome before resuming")
      if (journal.status === "waiting_for_choice") throw new Error("Resolve the required choice before resuming")
      if (!["paused_limit", "interrupted", "waiting_for_setup"].includes(journal.status)) throw new Error("Workflow cannot resume in its current state")
      if (leaseOwnerAlive(journal.lease)) throw new Error("Workflow owner is still stopping")
      journal.lease = null
      journal.status = "queued"
    }
    journal.actions.push({ operationId, type })
    return persist(ctx, run, journal)
  })
}
export async function emitRunEvent(ctx: WorkflowContext, id: string, lease: WorkflowLease, event: RunEventInput): Promise<void> {
  const input = RunEventInputSchema.parse(event)
  if (input.type === "status") {
    if (!["waiting_for_choice", "waiting_for_setup", "paused_limit", "needs_attention"].includes(input.status)) throw new Error("Adapter cannot set a coordinator lifecycle status")
    await transitionRun(ctx, id, input.status, lease)
    return
  }
  await withVaultExclusive(ctx.storage, `workflow-${UuidSchema.parse(id)}`, async () => {
    const { run, journal } = await state(ctx, id)
    assertLease(journal, lease)
    if (journal.status !== "running") throw new Error("Workflow is not running")
    const updated = await eventUnderLock(ctx, run, input)
    await persist(ctx, updated, journal)
  })
}
function replaySafe(intent: StepIntent): boolean {
  return (intent.kind === "read" && intent.replay === "read_only") || (intent.kind === "wiki_write" && intent.replay === "idempotent")
}
export class UncertainWorkflowError extends Error {}
// Acknowledgement scope affects only the chosen checkpoint and its unfinished
// descendants. Completed siblings outside this call keep their cached identities.
const retryScope = new AsyncLocalStorage<{ operationId: string; stepId: string; mapped: Map<string, string> }>()
export const currentWorkflowRetry = () => retryScope.getStore()
export function workflowRetryIdentity(id: string): string {
  const scope = retryScope.getStore()
  if (!scope || [...scope.mapped.values()].includes(id)) return id
  let mapped = scope.mapped.get(id)
  if (!mapped) {
    const h = workflowHash(`${scope.operationId}:${id}`)
    mapped = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
    scope.mapped.set(id, mapped)
  }
  return mapped
}
export async function journalStep<T>(ctx: WorkflowContext, id: string, lease: WorkflowLease, input: StepIntent, work: () => Promise<T>): Promise<T> {
  const intent = StepIntentSchema.parse(input)
  const path = `${root(id)}/steps/${intent.id}.json`
  const prepared = await withVaultExclusive(ctx.storage, `workflow-${UuidSchema.parse(id)}`, async () => {
    const { journal } = await state(ctx, id)
    assertLease(journal, lease)
    if (journal.cancelRequested) throw new Error("Workflow cancellation is pending")
    if (journal.status !== "running") throw new Error("Workflow is not running")
    const raw = await ctx.storage.read(path)
    let retryOperation: string | undefined
    if (raw !== null) {
      const previous = StepSchema.parse(JSON.parse(raw))
      retryOperation = previous.retryOperation
      if (previous.runId !== id || canonicalJson(previous.intent) !== canonicalJson(intent)) throw new Error("Workflow step identity conflict")
      if (previous.state === "completed") {
        if (previous.response === undefined || workflowHash(previous.response) !== previous.responseHash) throw new UncertainWorkflowError("Checkpoint response hash mismatch")
        return { cached: true as const, value: (JSON.parse(previous.response) as { value: T }).value }
      }
      if (previous.state === "pending" && !replaySafe(intent)) throw new UncertainWorkflowError("Pending step requires reconciliation")
      // A repeated step in the same live adapter is not a second dispatch.
      if (previous.state === "pending" && previous.leaseId === lease.id) throw new Error("Workflow step is already pending in this owner")
    }
    await ctx.storage.write(path, JSON.stringify(StepSchema.parse({ schemaVersion: 1, runId: id, intent, leaseId: lease.id, state: "pending", retryOperation })))
    return { cached: false as const, retryOperation }
  })
  if (prepared.cached) return prepared.value
  let value: T
  try { value = prepared.retryOperation ? await retryScope.run({ operationId: prepared.retryOperation, stepId: intent.id, mapped: new Map() }, work) : await work() } // Never hold state exclusivity across external work.
  catch (error) {
    if (error instanceof WorkflowLimitError && error.runId === id && (error.stepId === intent.id || error.stepId === (prepared.retryOperation ? retryScope.run({ operationId: prepared.retryOperation, stepId: intent.id, mapped: new Map() }, () => workflowRetryIdentity(intent.id)) : workflowRetryIdentity(intent.id)))) {
      await withVaultExclusive(ctx.storage, `workflow-${id}`, async () => {
        const { journal } = await state(ctx, id)
        assertLease(journal, lease)
        await ctx.storage.write(path, JSON.stringify(StepSchema.parse({ schemaVersion: 1, runId: id, intent, leaseId: lease.id, state: "not_started", retryOperation: prepared.retryOperation })))
      })
    }
    throw error
  }
  const response = canonicalJson({ value })
  await withVaultExclusive(ctx.storage, `workflow-${id}`, async () => {
    const { journal } = await state(ctx, id)
    assertLease(journal, lease)
    await ctx.storage.write(path, JSON.stringify(StepSchema.parse({ schemaVersion: 1, runId: id, intent, leaseId: lease.id,
      state: "completed", retryOperation: prepared.retryOperation, response, responseHash: workflowHash(response) })))
  })
  return value
}
/** Dispatched attempts without settlement are uncertain even when the adapter
 * crashed before writing its step record or explicitly marking unknown usage. */
export async function hasUncertainWork(ctx: WorkflowContext, id: string): Promise<boolean> {
  const run = await readRun(ctx, id)
  if (!run) throw new Error("Workflow run not found")
  const rawUsage = await ctx.storage.read(`${root(id)}/usage.json`)
  if (rawUsage !== null) {
    const usage = UsageJournalSchema.parse(JSON.parse(rawUsage))
    if (usage.runId !== id || usage.profileId !== ctx.profileId || usage.vaultId !== ctx.vaultId) throw new Error("Workflow usage owner mismatch")
    if (usage.attempts.some(a => a.state === "unknown" || (a.dispatchedAt && !["known", "not_dispatched"].includes(a.state)))) return true
  }
  for (const path of await ctx.storage.list(`${root(id)}/steps/`)) {
    if (!/\/[0-9a-f-]{36}\.json$/.test(path)) continue
    const raw = await ctx.storage.read(path)
    if (raw === null) throw new Error("Workflow checkpoint disappeared")
    const record = StepSchema.parse(JSON.parse(raw))
    if (record.runId !== id || path !== `${root(id)}/steps/${record.intent.id}.json`) throw new Error("Workflow checkpoint identity mismatch")
    if (record.state === "pending" && !replaySafe(record.intent)) return true
    if (record.state === "completed" && (record.response === undefined || workflowHash(record.response) !== record.responseHash)) return true
  }
  return false
}

/** Observation projects committed lifecycle authority without creating or repairing records. */
export async function projectWorkflowRun(ctx: WorkflowContext, id: string): Promise<ToolRun & { cancelRequested: boolean }> {
  const { run, journal } = await state(ctx, id)
  const tail = await readRunEventTail(ctx, id)
  return { ...run, status: journal.status, eventCursor: Math.max(run.eventCursor, tail?.seq ?? 0), cancelRequested: journal.cancelRequested !== undefined }
}

/** The owning lease can flush while cancellation fences dispatch. Only that
 * owner may acknowledge a live intent; dead owners are finalized by actionOnRun. */
export async function runCancellationRequested(ctx: WorkflowContext, id: string, lease: WorkflowLease): Promise<boolean> {
  const { journal } = await state(ctx, id)
  assertLease(journal, lease)
  return journal.cancelRequested !== undefined
}
export async function acknowledgeRunCancellation(ctx: WorkflowContext, id: string, lease: WorkflowLease): Promise<void> {
  await withVaultExclusive(ctx.storage, `workflow-${UuidSchema.parse(id)}`, async () => {
    const { run, journal } = await state(ctx, id)
    assertLease(journal, lease)
    if (!journal.cancelRequested) return
    delete journal.cancelRequested
    journal.status = "cancelled"
    await persist(ctx, run, journal)
  })
}

/** R39: called under coordinator exclusion; this journal owns the one winner
 * and stopped-owner fence. No opaque step is cleared or replay-authorized. */
export async function commitHelperChoice(ctx: WorkflowContext, id: string, choiceId: string, tool: import("../extensions/contracts").ToolRef, operationId: string): Promise<ToolRun> {
  const { ToolRefSchema } = await import("../extensions/contracts")
  const { HostContinuationSchema, prepareHostHelperChoice, readHostContinuation, writeHostContinuation } = await import("./host-tools")
  const selection = z.object({ choiceId: UuidSchema, tool: ToolRefSchema, operationId: UuidSchema }).strict().parse({ choiceId, tool, operationId })
  const Receipt = z.object({ selection: z.object({ choiceId: UuidSchema, tool: ToolRefSchema, operationId: UuidSchema }).strict(), next: HostContinuationSchema, complete: z.boolean() }).strict()
  return withVaultExclusive(ctx.storage, `workflow-${UuidSchema.parse(id)}`, async () => {
    const { run, journal } = await state(ctx, id)
    const path = `${root(id)}/helper-choices/${choiceId}.json`, raw = await ctx.storage.read(path)
    let receipt = raw ? Receipt.parse(JSON.parse(raw)) : null
    if (receipt && canonicalJson(receipt.selection) !== canonicalJson(selection)) throw new Error("Supporting choice operation conflict")
    if (receipt?.complete) return persist(ctx, run, journal)
    // The journal action proves queue publication even if the final receipt
    // response was lost and the worker has since progressed or completed.
    if (receipt && journal.actions.some(a => a.operationId === operationId && a.type === "choose-helper")) {
      receipt.complete = true; await ctx.storage.write(path, JSON.stringify(receipt))
      return persist(ctx, run, journal)
    }
    if (journal.cancelRequested || leaseOwnerAlive(journal.lease)) throw new Error("Workflow owner is still stopping")
    if (await hasUncertainWork(ctx, id)) throw new Error("Reconcile uncertain work before choosing a helper")
    const priorAction = journal.actions.find(a => a.operationId === operationId)
    if (priorAction && (!receipt || priorAction.type !== "choose-helper")) throw new Error("Workflow action operation conflict")
    const usageRaw = await ctx.storage.read(`${root(id)}/usage.json`)
    if (usageRaw && UsageJournalSchema.parse(JSON.parse(usageRaw)).extensions.some(e => e.operationId === operationId)) throw new Error("Workflow allowance operation conflict")
    if (!receipt) {
      if (journal.status !== "waiting_for_choice") throw new Error("Workflow is not waiting for this choice")
      const next = await prepareHostHelperChoice(ctx, run, choiceId, tool)
      const { validateCapturedPreparation } = await import("../extensions/setup")
      await validateCapturedPreparation(ctx, run)
      receipt = { selection, next, complete: false }
      await ctx.storage.write(path, JSON.stringify(receipt))
    }
    const current = await readHostContinuation(ctx, id)
    if (journal.status === "queued" && canonicalJson(current) === canonicalJson(receipt.next)) {
      receipt.complete = true; await ctx.storage.write(path, JSON.stringify(receipt))
      return persist(ctx, run, journal)
    }
    if (journal.status !== "waiting_for_choice") throw new Error("Supporting choice publication requires its stopped parent")
    // Revalidate after a failed receipt/continuation write, before any mutation.
    const next = await prepareHostHelperChoice(ctx, run, choiceId, tool)
    if (canonicalJson(next) !== canonicalJson(receipt.next)) throw new Error("Supporting choice parent changed")
    await writeHostContinuation(ctx, receipt.next)
    journal.actions.push({ operationId, type: "choose-helper" })
    journal.status = "queued"
    const result = await persist(ctx, run, journal)
    receipt.complete = true; await ctx.storage.write(path, JSON.stringify(receipt))
    return result
  })
}

/** Read-only redaction: callers cannot infer a retry from a financial settlement. */
export async function uncertainCheckpoints(ctx: WorkflowContext, id: string) {
  const records = []
  for (const path of await ctx.storage.list(`${root(id)}/steps/`)) {
    if (!/\/[0-9a-f-]{36}\.json$/.test(path)) continue
    const record = StepSchema.parse(JSON.parse((await ctx.storage.read(path))!))
    if (record.runId !== id || path !== `${root(id)}/steps/${record.intent.id}.json`) throw new Error("Workflow checkpoint identity mismatch")
    if (record.state === "pending" && !replaySafe(record.intent)) records.push(record)
  }
  return records
}

/** Wording revision has a dispatch receipt, but no resumable native stage.
 * Match the retained frame/generation; ordinary report publication is separate. */
export async function checkpointRetryable(ctx: WorkflowContext, id: string, intent: StepIntent): Promise<boolean> {
  return (await checkpointRecovery(ctx, id, intent)).retryable
}
export async function checkpointRecovery(ctx: WorkflowContext, id: string, intent: StepIntent) {
  if (intent.kind === "wiki_write") return { retryable: false, recovery: { kind: "wiki_changeset" as const } }
  const { NativeReviewContinuationSchema, nativeStepId } = await import("../extensions/native-adapters")
  const prefix = `${root(id)}/native-review-`
  for (const path of await ctx.storage.list(prefix)) {
    const frame = path.slice(prefix.length).match(/^([0-9a-f-]{36})\.json$/)?.[1]
    if (!frame) continue
    const continuation = NativeReviewContinuationSchema.parse(JSON.parse((await ctx.storage.read(path))!))
    if (continuation.action.action === "revise" && intent.id === nativeStepId(frame, `revision-${continuation.generation}`)) return { retryable: false, recovery: { kind: "native_revision" as const, reviewId: continuation.reviewId } }
  }
  return { retryable: true }
}

/** Coordinator exclusion precedes ai-spend then workflow-<id>. A receipt saves
 * the old checkpoint/charge before acknowledgement, and repairs publication loss.
 * Native ledgers must be reconciled separately; this never invents native usage. */
export async function commitUncertainResolution(ctx: WorkflowContext, id: string, operationId: string, stepId: string, resolution: "retry" | "stop"): Promise<ToolRun> {
  const { UncertainResolutionSchema } = await import("./contracts")
  const request = UncertainResolutionSchema.parse({ action: "resolve-uncertain", operationId, stepId, resolution })
  const Receipt = z.object({ request: UncertainResolutionSchema, checkpoint: StepSchema, usage: UsageJournalSchema.nullable(), complete: z.boolean() }).strict()
  return withVaultExclusive(ctx.storage, "ai-spend", () => withVaultExclusive(ctx.storage, `workflow-${UuidSchema.parse(id)}`, async () => {
    const { run, journal } = await state(ctx, id)
    const path = `${root(id)}/uncertain-resolutions/${operationId}.json`, raw = await ctx.storage.read(path)
    let receipt = raw ? Receipt.parse(JSON.parse(raw)) : null
    if (receipt && canonicalJson(receipt.request) !== canonicalJson(request)) throw new Error("Uncertain resolution already selected")
    if (receipt?.complete || (receipt && journal.actions.some(a => a.operationId === operationId && a.type === "resolve-uncertain"))) return persist(ctx, run, journal)
    if (leaseOwnerAlive(journal.lease) || journal.cancelRequested) throw new Error("Workflow owner is still stopping")
    if (journal.status !== "needs_attention") throw new Error("Workflow is not awaiting uncertainty resolution")
    const usagePath = `${root(id)}/usage.json`, usageRaw = await ctx.storage.read(usagePath)
    const usage = usageRaw ? UsageJournalSchema.parse(JSON.parse(usageRaw)) : null
    if (usage && (usage.runId !== id || usage.profileId !== ctx.profileId || usage.vaultId !== ctx.vaultId)) throw new Error("Workflow usage owner mismatch")
    if (usage?.extensions.some(e => e.operationId === operationId) || journal.actions.some(a => a.operationId === operationId)) throw new Error("Workflow action operation conflict")
    if (!receipt) {
      for (const winnerPath of await ctx.storage.list(`${root(id)}/uncertain-winners/`)) {
        const winner = UncertainResolutionSchema.parse(JSON.parse((await ctx.storage.read(winnerPath))!))
        if (winner.operationId === operationId && canonicalJson(winner) !== canonicalJson(request)) throw new Error("Workflow action operation conflict")
      }
      const checkpoints = await uncertainCheckpoints(ctx, id)
      const checkpoint = checkpoints.find(s => s.intent.id === stepId)
      if (!checkpoint) throw new Error("Unknown uncertain checkpoint")
      const winnerPath = `${root(id)}/uncertain-winners/${stepId}-${checkpoint.retryOperation ?? stepId}.json`
      const winner = await ctx.storage.read(winnerPath)
      if (winner && canonicalJson(UncertainResolutionSchema.parse(JSON.parse(winner))) !== canonicalJson(request)) throw new Error("Uncertain resolution already selected")
      if (resolution === "retry") {
        if (checkpoint.intent.kind === "wiki_write") throw new Error("Reconcile the saved changeset instead of retrying a wiki write")
        if (!await checkpointRetryable(ctx, id, checkpoint.intent)) throw new Error("Use a new explicit native revision")
        // Other exactly associated workflow checkpoints keep their own hold and
        // decision. Native or legacy/unmatched attempts still need their owner.
        if (usage?.attempts.some(a =>
          (a.state === "unknown" || (a.dispatchedAt && !["known", "not_dispatched"].includes(a.state))) &&
          (a.ticket.estimate.accountingOwner !== "workflow" || !checkpoints.some(step => step.intent.id === (a.ticket.checkpointId ?? a.ticket.step.id))))) throw new Error("Reconcile other uncertain usage before retrying this checkpoint")
      }
      receipt = { request, checkpoint, usage, complete: false }
      await ctx.storage.write(winnerPath, JSON.stringify(request))
      await ctx.storage.write(path, JSON.stringify(receipt))
    }
    if (resolution === "retry") {
      if (usage) {
        for (const row of usage.attempts) {
          if ((row.ticket.checkpointId ?? row.ticket.step.id) !== stepId || row.ticket.estimate.accountingOwner !== "workflow" || row.state === "known") continue
          const estimate = row.ticket.estimate
          row.result = { modelCalls: Math.max(estimate.modelCalls, row.result?.modelCalls ?? 0), commandCalls: Math.max(estimate.commandCalls, row.result?.commandCalls ?? 0),
            activeSeconds: Math.max(estimate.activeSeconds, row.result?.activeSeconds ?? 0), costUsd: run.model.engine === "api" ? Math.max(estimate.costUsd ?? 0, row.result?.costUsd ?? 0) : null, outcome: "known" }
          row.state = "known"; row.acknowledgedBy = operationId
        }
        await ctx.storage.write(usagePath, JSON.stringify(UsageJournalSchema.parse(usage)))
      }
      // The receipt retains the original pending record and attempt results.
      await ctx.storage.write(`${root(id)}/steps/${stepId}.json`, JSON.stringify({ ...receipt.checkpoint, state: "not_started", retryOperation: operationId }))
      journal.status = await hasUncertainWork(ctx, id) ? "needs_attention" : "queued"
    } else journal.status = "cancelled"
    journal.actions.push({ operationId, type: "resolve-uncertain" })
    const updated = await persist(ctx, run, journal)
    receipt.complete = true; await ctx.storage.write(path, JSON.stringify(receipt))
    return updated
  }))
}
