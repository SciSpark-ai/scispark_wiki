import { randomUUID } from "node:crypto"
import { posix, join } from "node:path"
import { rm } from "node:fs/promises"
import { z } from "zod"
import { NodeFsVaultStorage } from "../vault/node-fs-storage"
import type { WorkflowContext } from "../workflows/context"
import { ToolRefSchema, UuidSchema, toolKey } from "./contracts"
import { DiscoveryActionSchema, DiscoveryGrantSchema, DiscoveredSkillSchema, ImportPreviewSchema, type DiscoveryAction, type DiscoveryGrant, type DiscoveryRootSelection, type DiscoveredSkill, type ImportPreview } from "./import-contract"
import { canonicalDiscoveryRoots, collectAgentPackages, scoreResearchText } from "./agent-locations"
import { acquireAgentSnapshot, saveUpdateSource, sha256 } from "./acquire"
import { inspectPackage, readImportPreview, selectDiscoveredPreview } from "./inspect"
import { canonicalJSON, importStorage, profileRuntimePath, readProfileTools, requireDiscoveryGrant, withDiscoveryGrant } from "./store"

const CandidateSchema = z.object({ public: DiscoveredSkillSchema, previewId: UuidSchema, skillId: z.string().min(1).max(1000), tool: ToolRefSchema.optional() }).strict()
const RecordSchema = z.object({ grant: DiscoveryGrantSchema, scanned: z.boolean(), candidates: z.array(CandidateSchema).max(1000), stageIds: z.array(UuidSchema).max(1000), previewIds: z.array(UuidSchema).max(1000).optional() }).strict()
type Record = z.infer<typeof RecordSchema>
const recordPath = (id: string) => `discovery/grants/${UuidSchema.parse(id)}.json`
async function readRecord(ctx: WorkflowContext, id: string): Promise<Record> {
  await requireDiscoveryGrant(ctx, id)
  const storage = new NodeFsVaultStorage(profileRuntimePath(ctx))
  const record = RecordSchema.parse(JSON.parse((await storage.read(recordPath(id)))!))
  return record
}
async function save(ctx: WorkflowContext, record: Record) {
  const parsed = RecordSchema.parse(record), storage = await importStorage(ctx)
  if (await storage.hasSymlinkTraversal(recordPath(parsed.grant.id))) throw new Error("Discovery permission denied")
  if (JSON.stringify(parsed).length > 16 * 1024 * 1024) throw new Error("Discovery result limit exceeded")
  await storage.write(recordPath(parsed.grant.id), JSON.stringify(parsed))
}
export async function grantDiscovery(ctx: WorkflowContext, roots: DiscoveryRootSelection[]): Promise<DiscoveryGrant> {
  const canonical = await canonicalDiscoveryRoots(roots), now = Date.now()
  const grant = DiscoveryGrantSchema.parse({ id: randomUUID(), profileId: ctx.profileId, vaultId: ctx.vaultId, roots: canonical, createdAt: now, expiresAt: now + 30 * 60 * 1000, revoked: false })
  await save(ctx, { grant, scanned: false, candidates: [], stageIds: [] }); return grant
}
/** GET uses this saved projection exclusively; it never touches agent sources. */
export async function readDiscoveryResults(ctx: WorkflowContext, grantId: string): Promise<DiscoveredSkill[]> {
  return projectDiscoveryCandidates(ctx, (await readRecord(ctx, grantId)).candidates)
}
async function projectDiscoveryCandidates(ctx: WorkflowContext, candidates: Record["candidates"]): Promise<DiscoveredSkill[]> {
  const state = await readProfileTools(ctx), installed = new Set((state?.enabled ?? []).map(binding => toolKey(binding.tool)))
  const previews = new Map<string, Promise<ImportPreview>>()
  return Promise.all(candidates.map(async candidate => {
    let ref = candidate.tool
    if (!ref) {
      let pending = previews.get(candidate.previewId)
      if (!pending) { pending = readImportPreview(ctx, candidate.previewId); previews.set(candidate.previewId, pending) }
      ref = (await pending).tools.find(tool => tool.proposal.skillId === candidate.skillId)?.manifest.ref
    }
    return DiscoveredSkillSchema.parse({ ...candidate.public, installed: !!ref && installed.has(toolKey(ref)) })
  }))
}
function identity(tool: ImportPreview["tools"][number]) {
  const directory = posix.dirname(tool.proposal.entrypoint)
  const relative = (path: string) => posix.relative(directory, path)
  // Exclude source/version/entry aliases, include all resolved resource bytes,
  // runtime requirements and exact dependency refs. Names alone never merge.
  const proposal = { ...tool.proposal, skillId: "SKILL.md", entrypoint: "SKILL.md", resources: tool.proposal.resources.map(relative), executionCommands: tool.proposal.executionCommands?.map(command => ({ ...command, entrypoint: relative(command.entrypoint) })) }
  const files = tool.files.map(file => ({ ...file, path: relative(file.path) })).sort((a, b) => a.path.localeCompare(b.path))
  return sha256(canonicalJSON({ proposal, files, hostUnsupported: tool.hostUnsupported }))
}
export async function discoverAgentSkills(ctx: WorkflowContext, grantId: string): Promise<DiscoveredSkill[]> {
  await requireDiscoveryGrant(ctx, grantId)
  return withDiscoveryGrant(ctx, grantId, async () => {
    const record = await readRecord(ctx, grantId)
    if (record.scanned) return projectDiscoveryCandidates(ctx, record.candidates)
    const check = () => { if (Date.now() >= record.grant.expiresAt) throw new Error("Discovery permission expired") }
    const packages = await collectAgentPackages(record.grant.roots, check)
    const stageIds: string[] = [], previews: string[] = []
    try {
      const candidates = new Map<string, z.infer<typeof CandidateSchema>>()
      for (const pkg of packages) {
        check()
        // Inspection snapshots are private session state; no installed binding,
        // source path, execution permission or human review is created here.
        let stage
        try { stage = await acquireAgentSnapshot(ctx, pkg.files, `agent-package:${pkg.sourceKey}`, grantId) }
        catch (error) { check(); if (pkg.optional) continue; throw error }
        stageIds.push(stage.id)
        await saveUpdateSource(ctx, stage.id, { source: { kind: "agent", path: pkg.path }, locator: stage.provenance.locator })
        let preview
        try { preview = await inspectPackage(ctx, stage, pkg.entries) }
        catch (error) {
          check()
          if (!pkg.optional) throw error
          await rm(join(profileRuntimePath(ctx), "imports", stage.id), { recursive: true, force: true })
          stageIds.pop()
          continue
        }
        previews.push(preview.id)
        for (const tool of preview.tools) {
          const digest = identity(tool), origin = { rootIndex: pkg.rootIndex, agent: record.grant.roots[pkg.rootIndex].agent, label: `${pkg.label}: ${tool.proposal.skillId}` }
          const existing = candidates.get(digest)
          if (existing) existing.public.origins.push(origin)
          else {
            const entryBuffer = pkg.files.get(tool.proposal.entrypoint)
            const entryText = entryBuffer ? entryBuffer.toString("utf8") : ""
            const researchScore = scoreResearchText(`${tool.manifest.name}\n${tool.manifest.description}\n${entryText}`)
            candidates.set(digest, { previewId: preview.id, skillId: tool.proposal.skillId, tool: tool.manifest.ref, public: { id: randomUUID(), name: tool.manifest.name, description: tool.manifest.description, identity: digest, researchScore, installed: false, origins: [origin], compatibility: tool.compatibility } })
          }
        }
      }
      check()
      record.candidates = [...candidates.values()].sort((a, b) => b.public.researchScore - a.public.researchScore || a.public.name.localeCompare(b.public.name))
      record.stageIds = stageIds; record.previewIds = previews; record.scanned = true; await save(ctx, record)
      return projectDiscoveryCandidates(ctx, record.candidates)
    } catch (error) {
      for (const id of stageIds) await rm(join(profileRuntimePath(ctx), "imports", id), { recursive: true, force: true })
      for (const id of previews) {
        await rm(join(profileRuntimePath(ctx), "imports", "previews", id + ".json"), { force: true })
        await rm(join(profileRuntimePath(ctx), "imports", "proposal-baselines", id + ".json"), { force: true })
      }
      throw error
    }
  })
}
export async function stageDiscoveredSkill(ctx: WorkflowContext, grantId: string, candidateId: string): Promise<ImportPreview> {
  await requireDiscoveryGrant(ctx, grantId); UuidSchema.parse(candidateId)
  return withDiscoveryGrant(ctx, grantId, async () => {
    const record = await readRecord(ctx, grantId), candidate = record.candidates.find(candidate => candidate.public.id === candidateId)
    if (!candidate) throw new Error("Discovery permission: candidate is not in this session")
    const preview = await selectDiscoveredPreview(ctx, candidate.previewId, candidate.skillId)
    const previewIds = new Set(record.previewIds ?? [])
    previewIds.add(preview.id)
    record.previewIds = [...previewIds]
    await save(ctx, record)
    return preview
  })
}
export async function revokeDiscovery(ctx: WorkflowContext, grantId: string): Promise<void> {
  await requireDiscoveryGrant(ctx, grantId)
  await withDiscoveryGrant(ctx, grantId, async () => {
    const record = await readRecord(ctx, grantId)
    const stageIdSet = new Set(record.stageIds)
    const previewIds = new Set<string>([
      ...(record.previewIds ?? []),
      ...record.candidates.map(candidate => candidate.previewId),
    ])
    // Also collect any derived previews (e.g. from selectDiscoveredPreview or
    // reviewImport) whose stageId belongs to this revoked discovery session.
    const storage = await importStorage(ctx)
    const previewFiles = await storage.list("imports/previews/").catch(() => [] as string[])
    for (const file of previewFiles) {
      if (!file.endsWith(".json")) continue
      try {
        const raw = await storage.read(file)
        if (!raw) continue
        const parsed = JSON.parse(raw) as { id?: unknown; stageId?: unknown }
        if (typeof parsed.id === "string" && typeof parsed.stageId === "string" && stageIdSet.has(parsed.stageId)) {
          previewIds.add(parsed.id)
        }
      } catch {
        // Ignore unreadable unrelated preview entries during session cleanup.
      }
    }
    record.grant.revoked = true; record.candidates = []; record.previewIds = []; await save(ctx, record)
    // Immutable committed objects are independent of this temporary session.
    for (const id of record.stageIds) await rm(join(profileRuntimePath(ctx), "imports", id), { recursive: true, force: true })
    for (const id of previewIds) {
      await rm(join(profileRuntimePath(ctx), "imports", "previews", id + ".json"), { force: true })
      await rm(join(profileRuntimePath(ctx), "imports", "proposal-baselines", id + ".json"), { force: true })
    }
  })
}
/** Serialized durable operation IDs cover all POST actions. Replaying an old
 * success never renews or bypasses a revoked/expired permission. */
export async function applyDiscoveryAction(ctx: WorkflowContext, input: DiscoveryAction): Promise<DiscoveryGrant | DiscoveredSkill[] | ImportPreview | { revoked: true }> {
  const action = DiscoveryActionSchema.parse(input), storage = await importStorage(ctx)
  return storage.exclusive("discovery-operations", async () => {
    const path = `discovery/operations/${action.operationId}.json`
    if (await storage.hasSymlinkTraversal(path)) throw new Error("Discovery permission denied")
    const hash = sha256(canonicalJSON(action)), raw = await storage.read(path)
    if (raw) {
      const previous = z.object({ hash: z.string(), grantId: UuidSchema, result: z.unknown(), vaultId: z.string() }).strict().parse(JSON.parse(raw))
      if (previous.hash !== hash || previous.vaultId !== ctx.vaultId) throw new Error("Discovery operation conflict")
      if (action.action !== "revoke") await requireDiscoveryGrant(ctx, previous.grantId)
      switch (action.action) {
        case "grant": return DiscoveryGrantSchema.parse(previous.result)
        case "discover": return readDiscoveryResults(ctx, previous.grantId)
        case "stage": return ImportPreviewSchema.parse(previous.result)
        case "revoke": return z.object({ revoked: z.literal(true) }).strict().parse(previous.result)
      }
    }
    let result: DiscoveryGrant | DiscoveredSkill[] | ImportPreview | { revoked: true }
    switch (action.action) {
      case "grant": result = await grantDiscovery(ctx, action.roots); break
      case "discover": result = await discoverAgentSkills(ctx, action.grantId); break
      case "stage": result = await stageDiscoveredSkill(ctx, action.grantId, action.candidateId); break
      case "revoke": await revokeDiscovery(ctx, action.grantId); result = { revoked: true }; break
    }
    await storage.write(path, JSON.stringify({ hash, grantId: action.action === "grant" ? (result as DiscoveryGrant).id : action.grantId, result, vaultId: ctx.vaultId }))
    return result
  })
}
