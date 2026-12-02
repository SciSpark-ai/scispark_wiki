"use client"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { ArrowLeft, Loader2 } from "lucide-react"
import { useModalFocus } from "@/components/ui/useModalFocus"
import { Button } from "@/components/ui/Button"
import { confirmToolImportRemote, discoverAgentSkillsRemote, inspectToolImportRemote, previewToolImportRemote } from "@/lib/extensions/client"
import { DiscoveryGrantDtoSchema, DiscoveryStageDtoSchema, type DiscoveredSkill, type DiscoveryRoot, type DiscoveryRootSelection } from "@/lib/extensions/import-contract"
import { z } from "zod"
import type { ToolRef } from "@/lib/extensions/contracts"
import type { ImportState, LibraryTool } from "@/lib/extensions/ui-contract"
import { groupByResearchStage, RESEARCH_PIPELINE_STAGES } from "./research-pipeline"
import { ToolCard } from "./ToolCard"
export const toolInputClass = "mt-1 w-full min-w-0 rounded-xl border border-border-warm bg-card-surface px-3 py-2 text-sm text-espresso focus-visible:outline-2 focus-visible:outline-accent-ink"
export function ToolDialog({ title, onClose, onBack, backDisabled, children }: { title: string; onClose: () => void; onBack?: () => void; backDisabled?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useModalFocus(ref, true, onClose)
  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-espresso/30 p-3" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
    <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} className="max-h-[90dvh] w-full max-w-2xl overflow-y-auto rounded-card border border-border-warm bg-page-bg p-5 text-espresso shadow-xl focus:outline-none sm:p-6">
      <div className="mb-4 flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          {onBack && <Button variant="quiet" size="sm" disabled={backDisabled} onClick={onBack} className="inline-flex shrink-0 items-center gap-1"><ArrowLeft size={14} aria-hidden="true" />Back</Button>}
          <h2 className="font-heading text-2xl">{title}</h2>
        </div>
        <Button variant="quiet" onClick={onClose}>Close</Button>
      </div>{children}
    </div>
  </div>
}

type Preview = z.infer<typeof DiscoveryStageDtoSchema>
type DiscoverySource = { agent: DiscoveryRoot["agent"]; manualRoot: boolean }
const savedDiscoveryKey = "scispark:installed-skill-discovery:v1"
const DiscoveryAgentEnum = z.enum(["codex", "claude", "custom"])
const SavedDiscoverySchema = z.object({
  grantId: z.string().uuid(),
  operationId: z.string().uuid(),
  expiresAt: z.number().int().positive(),
  agent: DiscoveryAgentEnum.optional(),
  manualRoot: z.boolean().optional(),
}).strict()
function clearSavedDiscovery() {
  try { sessionStorage.removeItem(savedDiscoveryKey) } catch {}
}
function readSavedDiscovery() {
  if (typeof window === "undefined") return null
  let value: unknown = null
  try { value = JSON.parse(sessionStorage.getItem(savedDiscoveryKey) ?? "null") }
  catch { clearSavedDiscovery(); return null }
  const parsed = SavedDiscoverySchema.safeParse(value)
  if (!parsed.success || parsed.data.expiresAt <= Date.now()) { clearSavedDiscovery(); return null }
  return parsed.data
}
function saveDiscovery(value: z.infer<typeof SavedDiscoverySchema> | null) {
  if (typeof window === "undefined") return
  if (!value) { clearSavedDiscovery(); return }
  const serialized = JSON.stringify(SavedDiscoverySchema.parse(value))
  try { sessionStorage.setItem(savedDiscoveryKey, serialized) } catch {}
}
function discoverySearchingText(source: DiscoverySource | null): string {
  if (!source) return "Searching for skills…"
  if (source.agent === "codex" && !source.manualRoot) return "Searching your Codex skills…"
  if (source.agent === "codex") return "Searching your Codex folder…"
  if (source.agent === "claude") return "Searching your Claude Code folder…"
  return "Searching the selected folder…"
}
function toolNeedsSetup(saved: ImportState["tools"][number] | undefined): boolean {
  if (!saved) return true
  return saved.readiness.status !== "ready"
    || Boolean(saved.blockedTool)
    || (saved.setup !== undefined && saved.setup.state !== "ready")
    || saved.connectionRequirements.length > 0
}
export function ImportToolDialog({ initial, availableTools, onAddTool, onClose, onChanged, onManage }: { initial: "choose" | "agents" | "opencite"; availableTools: LibraryTool[]; onAddTool: (tool: LibraryTool) => Promise<void>; onClose: () => void; onChanged: () => Promise<void>; onManage: (tool: ToolRef) => void }) {
  const [mode, setMode] = useState<string>(initial), [modeHistory, setModeHistory] = useState<string[]>([])
  const [path, setPath] = useState(""), [url, setUrl] = useState(""), [revision, setRevision] = useState("")
  const [agent, setAgent] = useState<DiscoveryRoot["agent"]>("codex"), [layout, setLayout] = useState<Exclude<DiscoveryRoot["layout"], "permission" | "skill-collection" | "plugin-collection">>("skills"), [consent, setConsent] = useState(false)
  const [manualRoot, setManualRoot] = useState(false)
  const [discoverySource, setDiscoverySource] = useState<DiscoverySource | null>(null)
  const [grantId, setGrantId] = useState<string | null>(null), [candidates, setCandidates] = useState<DiscoveredSkill[] | null>(null), [preview, setPreview] = useState<Preview | null>(null), [state, setState] = useState<ImportState | null>(null)
  const [selected, setSelected] = useState<string[]>([]), [reviewed, setReviewed] = useState(false), [busy, setBusy] = useState(false), [confirming, setConfirming] = useState(false), [error, setError] = useState("")
  const [candidateQuery, setCandidateQuery] = useState(""), [visibleCandidateCount, setVisibleCandidateCount] = useState(30)
  const activeCandidate = useRef<{ id: string; name: string } | null>(null)
  const navVersion = useRef(0), hasLoadedCandidates = useRef(false)
  const [addedCandidateIds, setAddedCandidateIds] = useState<string[]>([]), [addedMessage, setAddedMessage] = useState("")
  useEffect(() => {
    if (mode !== "agents" || hasLoadedCandidates.current) return
    const saved = readSavedDiscovery()
    if (!saved) return
    let active = true
    const source: DiscoverySource | null = saved.agent ? { agent: saved.agent, manualRoot: saved.manualRoot ?? saved.agent !== "codex" } : null
    setGrantId(saved.grantId); setDiscoverySource(source); setBusy(true); setError("")
    if (source) { setAgent(source.agent); setManualRoot(source.manualRoot) }
    void discoverAgentSkillsRemote({ action: "discover", operationId: saved.operationId, grantId: saved.grantId })
      .then(result => { if (!Array.isArray(result)) throw new Error("Invalid discovery response"); if (active) { hasLoadedCandidates.current = true; setCandidates(result); setCandidateQuery(""); setVisibleCandidateCount(30) } })
      .catch(error => { saveDiscovery(null); if (active) { hasLoadedCandidates.current = false; setGrantId(null); setDiscoverySource(null); setCandidates(null); setError(error instanceof Error ? error.message : "Could not reopen the previous skill search.") } })
      .finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [mode])
  function enterMode(next: string) {
    navVersion.current += 1
    setModeHistory(history => [...history, mode])
    setMode(next)
    setError("")
    setAddedMessage("")
    setBusy(false)
  }
  function goBack() {
    if (confirming) return
    navVersion.current += 1
    setError("")
    setBusy(false)
    if (preview) {
      activeCandidate.current = null
      setPreview(null); setState(null); setSelected([]); setReviewed(false)
      return
    }
    const previous = modeHistory.at(-1) ?? "choose"
    setModeHistory(history => history.slice(0, -1))
    setMode(previous)
    setAddedMessage("")
  }
  function showPreview(value: Preview, candidate: { id: string; name: string } | null = null) { activeCandidate.current = candidate; setAddedMessage(""); setPreview(value); setSelected(value.tools.filter(t => t.manifest.ref.packageId !== "neuromechanist.literature-review" || t.manifest.ref.skillId === "host/lit-review/SKILL.md").map(t => t.manifest.ref.skillId)); setReviewed(false) }
  async function run(work: (isCurrent: () => boolean) => Promise<void>, options?: { confirming?: boolean }) {
    const version = navVersion.current
    const isCurrent = () => navVersion.current === version
    setBusy(true); if (options?.confirming) setConfirming(true); setError("")
    try { await work(isCurrent) }
    catch (e) { if (isCurrent()) setError(e instanceof Error ? e.message : "Could not inspect this tool. Check its source and try again.") }
    finally { if (options?.confirming) setConfirming(false); if (isCurrent()) setBusy(false) }
  }
  async function confirmImport() {
    const discoveryCandidate = mode === "agents" && candidates ? activeCandidate.current : null
    const result = await confirmToolImportRemote(preview!.id, { action: "confirm", selected: preview!.tools.filter(t => selected.includes(t.manifest.ref.skillId)).map(t => t.manifest.ref), proposals: preview!.tools.map(t => t.proposal) })
    const needsSetup = result.tools.some(toolNeedsSetup)
    if (!discoveryCandidate || needsSetup) { setState(result); setPreview(result.preview) }
    await onChanged()
    if (discoveryCandidate) {
      setAddedCandidateIds(ids => ids.includes(discoveryCandidate.id) ? ids : [...ids, discoveryCandidate.id])
      if (!needsSetup) {
        setAddedMessage(`${discoveryCandidate.name} added to Tools.`)
        activeCandidate.current = null; setPreview(null); setState(null); setSelected([]); setReviewed(false)
      }
    }
  }
  async function discover(isCurrent: () => boolean) {
    const source: DiscoverySource = { agent, manualRoot }
    const roots: DiscoveryRootSelection[] = !manualRoot && agent === "codex"
      ? [{ agent: "codex", preset: "installed-skills" }]
      : [{ agent, layout, path }]
    const grant = DiscoveryGrantDtoSchema.parse(await discoverAgentSkillsRemote({ action: "grant", operationId: crypto.randomUUID(), roots }))
    if (!isCurrent()) return
    setGrantId(grant.id)
    setDiscoverySource(source)
    const operationId = crypto.randomUUID()
    saveDiscovery({ grantId: grant.id, operationId, expiresAt: grant.expiresAt, agent, manualRoot })
    const result = await discoverAgentSkillsRemote({ action: "discover", operationId, grantId: grant.id })
    if (!isCurrent()) return
    if (!Array.isArray(result)) throw new Error("Invalid discovery response")
    hasLoadedCandidates.current = true
    setCandidates(result); setCandidateQuery(""); setVisibleCandidateCount(30)
  }
  const normalizedCandidateQuery = candidateQuery.trim().toLocaleLowerCase()
  const researchCandidates = candidates?.filter(candidate => candidate.researchScore > 0) ?? []
  const defaultCandidates = researchCandidates.length ? researchCandidates : candidates ?? []
  const matchingCandidates = normalizedCandidateQuery
    ? (candidates ?? []).filter(candidate => `${candidate.name} ${candidate.description} ${candidate.origins.map(origin => origin.label).join(" ")}`.toLocaleLowerCase().includes(normalizedCandidateQuery))
    : defaultCandidates
  const visibleCandidates = matchingCandidates.slice(0, visibleCandidateCount)
  const visibleCandidateGroups = groupByResearchStage(visibleCandidates)
  const canGoBack = Boolean(preview) || mode !== "choose"
  return <ToolDialog title={preview ? `Add ${preview.tools.length === 1 ? preview.tools[0].manifest.name : "tools"}` : "Add tools"} onClose={onClose} onBack={canGoBack ? goBack : undefined} backDisabled={confirming}>
    {error && <p role="alert" className="mb-4 rounded-xl border border-border-warm p-3 text-sm">{error}</p>}
    {addedMessage && <p role="status" className="mb-4 rounded-xl border border-border-warm bg-card-surface p-3 text-sm">{addedMessage}</p>}
    <fieldset disabled={busy} className="min-w-0 space-y-4">
    {!preview && <>
      {mode === "choose" && <div className="space-y-6">
        {!!availableTools.length && <section aria-labelledby="scispark-tools-heading"><h3 id="scispark-tools-heading" className="mb-3 font-heading text-xl">SciSpark tools</h3><div className="grid gap-3 sm:grid-cols-2">{availableTools.map(tool => <ToolCard key={`${tool.ref.packageId}:${tool.ref.skillId}`} tool={tool} busy={busy} onAdd={() => void run(async () => { await onAddTool(tool); setAddedMessage(`${tool.name} added to Tools.`) })} />)}</div></section>}
        <section aria-labelledby="import-tools-heading"><h3 id="import-tools-heading" className="mb-3 font-heading text-xl">Import from</h3><div className="flex flex-wrap gap-2"><Button variant="secondary" onClick={() => enterMode("github")}>GitHub</Button><Button variant="secondary" onClick={() => enterMode("local")}>Local files or folder</Button><Button variant="secondary" onClick={() => enterMode("agents")}>Installed agents</Button></div></section>
        <section aria-labelledby="reviewed-workflows-heading"><h3 id="reviewed-workflows-heading" className="mb-3 font-heading text-xl">Reviewed workflows</h3><div className="flex flex-wrap gap-2"><Button variant="secondary" onClick={() => enterMode("literature-review")}>Literature review</Button><Button variant="secondary" onClick={() => enterMode("opencite")}>OpenCite</Button></div></section>
      </div>}
      {mode === "github" && <><label className="block text-sm">GitHub repository<input className={toolInputClass} placeholder="https://github.com/owner/repository" value={url} onChange={e => setUrl(e.target.value)} /></label><label className="block text-sm">Branch or revision (optional)<input className={toolInputClass} value={revision} onChange={e => setRevision(e.target.value)} /></label><Button disabled={!url} onClick={() => void run(async isCurrent => { const next = await previewToolImportRemote({ source: { kind: "github", url, ...(revision ? { ref: revision } : {}) } }); if (isCurrent()) showPreview(next) })}>Preview import</Button></>}
      {mode === "local" && <><label className="block text-sm">Folder path<input className={toolInputClass} value={path} onChange={e => setPath(e.target.value)} placeholder="Absolute folder on this computer" /></label><p className="text-sm text-muted-text">Only this selected folder will be read by the local runtime.</p><Button disabled={!path.startsWith("/")} onClick={() => void run(async isCurrent => { const next = await previewToolImportRemote({ source: { kind: "local-folder", path } }); if (isCurrent()) showPreview(next) })}>Preview selected folder</Button><label className="block text-sm">Or upload a ZIP file<input className={toolInputClass} type="file" accept=".zip,application/zip" onChange={e => { const file = e.target.files?.[0]; if (file) void run(async isCurrent => { if (file.size > 50 * 1024 * 1024) throw new Error("ZIP exceeds 50 MiB."); const next = await previewToolImportRemote(file); if (isCurrent()) showPreview(next) }) }} /></label><p className="text-xs text-muted-text">Up to 50 MiB compressed, 250 MiB expanded, 10,000 files; 25 MiB per file.</p></>}
      {mode === "literature-review" && <><p className="text-sm">Review literature across two strands with writing, review and prose helpers.</p><p className="text-sm text-muted-text">Requires the pinned OpenCite tool. Source access and local execution need setup.</p><div className="flex flex-wrap gap-2"><Button onClick={() => void run(async isCurrent => { const next = await previewToolImportRemote({ catalogId: "literature-review" }); if (isCurrent()) showPreview(next) })}>Preview literature review</Button><Button variant="secondary" onClick={() => enterMode("opencite")}>Review OpenCite</Button></div></>}
      {mode === "opencite" && <><p className="text-sm">Review the bundled OpenCite adapter for Semantic Scholar search, public PDFs and BibTeX.</p><Button onClick={() => void run(async isCurrent => { const next = await previewToolImportRemote({ catalogId: "opencite" }); if (isCurrent()) showPreview(next) })}>Preview OpenCite</Button></>}
      {mode === "agents" && <>
        {!grantId && <>
          <label className="block text-sm">Agent<select className={toolInputClass} value={agent} onChange={e => { const next = e.target.value as DiscoveryRoot["agent"]; setAgent(next); setManualRoot(next !== "codex"); setPath(""); setLayout("skills"); setConsent(false) }}><option value="codex">Codex</option><option value="claude">Claude Code</option><option value="custom">Other collection</option></select></label>
          {!manualRoot && agent === "codex" ? <div className="rounded-xl border border-border-warm bg-card-surface p-4">
            <p className="font-medium">Codex installed skills</p>
            <p className="mt-1 text-sm text-muted-text">Find academic research skills and plugins Codex already uses on this computer.</p>
            <Button variant="quiet" className="mt-3" onClick={() => { setManualRoot(true); setConsent(false) }}>Choose another folder</Button>
          </div> : <>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-sm">Folder type<select className={toolInputClass} value={layout} onChange={e => { setLayout(e.target.value as Exclude<DiscoveryRoot["layout"], "permission" | "skill-collection" | "plugin-collection">); setConsent(false) }}><option value="skills">Skills folder</option><option value="config">Agent folder</option><option value="plugin-cache">Plugin cache</option><option value="package">Single package</option></select></label>
              <label className="text-sm">Folder path<input className={toolInputClass} value={path} onChange={e => { setPath(e.target.value); setConsent(false) }} placeholder="Absolute folder on this computer" /></label>
            </div>
            {agent === "codex" && <Button variant="quiet" onClick={() => { setManualRoot(false); setPath(""); setLayout("skills"); setConsent(false) }}>Use Codex default</Button>}
          </>}
          <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} className="mt-1" />{!manualRoot && agent === "codex" ? "Allow SciSpark to read your Codex skills for 30 minutes." : "Allow SciSpark to read this folder for 30 minutes."}</label>
          <p className="text-xs text-muted-text">You&apos;ll review every skill before importing it. Discovery does not enable or run anything.</p>
          <Button disabled={!consent || (manualRoot && !path.startsWith("/"))} onClick={() => void run(discover)}>Discover skills</Button>
        </>}
        {grantId && <Button variant="secondary" onClick={() => void run(async () => { await discoverAgentSkillsRemote({ action: "revoke", operationId: crypto.randomUUID(), grantId }); saveDiscovery(null); hasLoadedCandidates.current = false; setGrantId(null); setDiscoverySource(null); setCandidates(null); setConsent(false) })}>Stop skill access</Button>}
        {busy && grantId && !candidates && <div role="status" aria-live="polite" className="rounded-xl border border-border-warm bg-card-surface p-4">
          <div className="flex items-center gap-3"><Loader2 size={18} className="shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" /><div><p className="font-medium">{discoverySearchingText(discoverySource)}</p><p className="mt-1 text-sm text-muted-text">Large collections can take about a minute.</p></div></div>
        </div>}
        {candidates?.length === 0 && <p className="text-sm">No skills found in this location. Try another folder.</p>}
        {!!candidates?.length && <>
          <div className="sticky top-0 z-10 space-y-3 rounded-xl border border-border-warm bg-page-bg p-4 shadow-sm">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1"><p className="font-medium">{researchCandidates.length} research {researchCandidates.length === 1 ? "skill" : "skills"}</p><p className="text-xs text-muted-text">{candidates.length} installed {candidates.length === 1 ? "skill" : "skills"} scanned</p></div>
            <label className="block text-sm"><span className="sr-only">Search installed skills</span><input className={toolInputClass} type="search" placeholder="Search all installed skills" value={candidateQuery} onChange={event => { setCandidateQuery(event.target.value); setVisibleCandidateCount(30) }} /></label>
            {normalizedCandidateQuery && <p role="status" className="text-xs text-muted-text">{matchingCandidates.length} {matchingCandidates.length === 1 ? "match" : "matches"}</p>}
          </div>
          {!matchingCandidates.length && <p className="text-sm">No matching skills.</p>}
          {visibleCandidateGroups.map(({ stage, items }) => {
            const stageNumber = RESEARCH_PIPELINE_STAGES.findIndex(candidate => candidate.id === stage.id) + 1
            return <section key={stage.id} aria-labelledby={`discovered-stage-${stage.id}`} className="space-y-3">
              <div className="flex items-baseline gap-2">
                <span className="text-xs tabular-nums text-muted-text">{String(stageNumber).padStart(2, "0")}</span>
                <h3 id={`discovered-stage-${stage.id}`} className="font-heading text-xl">{stage.label}</h3>
                <span className="text-xs text-muted-text">{items.length}</span>
              </div>
              {items.map(candidate => { const added = candidate.installed || addedCandidateIds.includes(candidate.id); return <div key={candidate.id} className="rounded-xl border border-border-warm p-4"><div className="flex items-start justify-between gap-4"><div className="min-w-0"><h4 className="font-heading text-lg">{candidate.name}</h4><p className="mt-1 line-clamp-3 text-sm text-muted-text">{candidate.description}</p><p className="mt-2 text-xs">Discovered · {[...new Set(candidate.origins.map(origin => origin.agent))].join(", ")}</p></div>{added ? <Button variant="secondary" className="shrink-0" disabled>Added</Button> : <Button variant="secondary" className="shrink-0" onClick={() => void run(async isCurrent => { const staged = DiscoveryStageDtoSchema.parse(await discoverAgentSkillsRemote({ action: "stage", operationId: crypto.randomUUID(), grantId: grantId!, candidateId: candidate.id })); if (isCurrent()) showPreview(staged, { id: candidate.id, name: candidate.name }) })}>Add to SciSpark</Button>}</div></div> })}
            </section>
          })}
          {matchingCandidates.length > visibleCandidateCount && <Button variant="secondary" onClick={() => setVisibleCandidateCount(count => count + 30)}>Show more</Button>}
        </>}
      </>}
    </>}
    {preview && <>
      {preview.warnings.map(warning => <p key={warning} className="text-sm">{warning}</p>)}
      {preview.tools.map(tool => { const supporting = tool.manifest.ref.packageId === "neuromechanist.literature-review" && tool.manifest.ref.skillId !== "host/lit-review/SKILL.md"; const saved = state?.tools.find(t => t.tool.skillId === tool.manifest.ref.skillId); return <article key={tool.manifest.ref.skillId} className="rounded-xl border border-border-warm p-4">
        <label className="flex items-start gap-2 font-heading text-xl"><input className="mt-1.5" type="checkbox" disabled={!!state || supporting} checked={selected.includes(tool.manifest.ref.skillId)} onChange={e => setSelected(e.target.checked ? [...selected, tool.manifest.ref.skillId] : selected.filter(s => s !== tool.manifest.ref.skillId))} />{tool.manifest.name}{supporting && <span className="font-sans text-xs text-muted-text">Supporting skill</span>}</label>
        <p className="mt-1 text-sm text-muted-text">{tool.manifest.description}</p>
        <p className="mt-3 text-sm">Access: {tool.proposal.capabilities.join(", ") || "Provided research context"}. Connections: {tool.proposal.connections.join(", ") || "None"}.</p>
        <p className="mt-2 break-words text-sm"><span className="block text-xs text-muted-text">Supporting tools</span><span className="block text-balance">{tool.proposal.dependencies.map(d => preview.tools.find(t => t.manifest.ref.digest === d.digest)?.manifest.name ?? (saved?.blockedTool?.tool.digest === d.digest ? saved.blockedTool.name : d.packageId === "neuromechanist.opencite" ? "OpenCite" : "Retained supporting tool")).join(", ") || "None"}</span></p>
        <p className="mt-2 text-sm">{{ ready: "Ready", "needs-setup": "Needs setup", "needs-review": "Needs review", unsupported: "Unsupported" }[saved?.readiness.status ?? tool.compatibility.status]}: {(saved?.readiness.reasons ?? tool.compatibility.reasons).join(" ")}</p>
        <details className="mt-3 text-sm"><summary className="cursor-pointer">Resources and setup plan</summary><pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-xl bg-card-surface p-3 text-xs">{JSON.stringify({ identity: tool.manifest.ref, dependencies: tool.proposal.dependencies, resources: tool.proposal.resources, setup: tool.proposal.setup, engines: tool.proposal.engines, hostUnsupported: tool.hostUnsupported }, null, 2)}</pre></details>
        {saved?.blockedTool && <p className="mt-3 text-sm font-medium">
          <span className="block text-xs text-muted-text">{saved.blockedTool.tool.digest === tool.manifest.ref.digest ? "Tool needing setup" : "Supporting tool needing setup"}</span><span className="block text-balance">{saved.blockedTool.name}</span>
        </p>}
        {saved?.setup && <p role="status" className="mt-2 text-sm">{saved.setup.reason}</p>}
        {state && selected.includes(tool.manifest.ref.skillId) && toolNeedsSetup(saved) && <div className="mt-3 space-y-2">
          <p className="text-sm text-muted-text">Continue in Manage to connect services or review environment setup.</p>
          <Button variant="secondary" onClick={() => onManage(tool.manifest.ref)}>Manage setup</Button>
        </div>}
      </article> })}
      {!state ? <><label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={reviewed} onChange={e => setReviewed(e.target.checked)} className="mt-1" />I reviewed {preview.tools.length === 1 ? "this tool" : "these tools"}, including access and setup.</label><Button disabled={!reviewed || !selected.length} onClick={() => void run(() => confirmImport(), { confirming: true })}>Add to SciSpark</Button></> : <><p role="status" className="text-sm">Added to Tools.</p><div className="flex flex-wrap gap-2"><Button onClick={onClose}>Done</Button>{mode === "agents" && candidates && <Button variant="secondary" onClick={goBack}>Back to discovered skills</Button>}<Button variant="secondary" onClick={() => void run(async isCurrent => { const next = await inspectToolImportRemote(preview.id); if (isCurrent()) setState(next) })}>Refresh setup status</Button></div></>}
    </>}
    </fieldset>{busy && !(mode === "agents" && grantId && !candidates) && <p role="status" className="mt-4 text-sm text-muted-text">Working…</p>}
  </ToolDialog>
}
