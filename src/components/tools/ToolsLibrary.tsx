"use client"
import { useCallback, useEffect, useState } from "react"
import { PageHeader } from "@/components/ui/PageHeader"
import { Button } from "@/components/ui/Button"
import { StickyPageTop } from "@/components/ui/StickyPageTop"
import { toolKey } from "@/lib/extensions/contracts"
import type { LibraryTool, ToolLibrary } from "@/lib/extensions/ui-contract"
import { listToolsRemote, checkToolMetadataRemote, updateToolVersionRemote, updateToolsProfileRemote } from "@/lib/extensions/client"
import { ToolCard } from "./ToolCard"
import { ImportToolDialog } from "./ImportToolDialog"
import { ToolSettings } from "./ToolSettings"
import { groupByResearchStage, RESEARCH_PIPELINE_STAGES } from "./research-pipeline"
export function ToolsLibrary() {
  const [library, setLibrary] = useState<ToolLibrary | null>(null), [error, setError] = useState(""), [busy, setBusy] = useState(false)
  const [add, setAdd] = useState<"choose" | "agents" | "opencite" | null>(null), [managed, setManaged] = useState<LibraryTool | null>(null)
  const closeImport = useCallback(() => setAdd(null), [])
  const closeManagement = useCallback(() => setManaged(null), [])
  const refresh = useCallback(async () => { try { const next = await listToolsRemote(); setLibrary(next); setManaged(current => current ? next.tools.find(t => toolKey(t.ref) === toolKey(current.ref)) ?? null : null) } catch { setError("Could not load Tools. Reopen your profile or try again.") } }, [])
  useEffect(() => { let alive = true; void listToolsRemote().then(value => { if (alive) setLibrary(value) }, () => { if (alive) setError("Could not load Tools. Reopen your profile or try again.") }); void checkToolMetadataRemote().catch(() => {}); return () => { alive = false } }, [])
  async function act(work: () => Promise<unknown>) { setBusy(true); setError(""); try { await work(); await refresh() } catch (e) { setError(e instanceof Error ? e.message : "Could not update Tools.") } finally { setBusy(false) } }
  const tools = library?.tools.filter(tool => tool.installed) ?? []
  const availableTools = library?.tools.filter(tool => !tool.installed) ?? []
  const pipelineGroups = groupByResearchStage(tools.map(tool => ({ id: toolKey(tool.ref), name: tool.name, description: tool.description, capabilities: tool.capabilities, tool })))
  const scrollToStage = (stageId: string) => {
    document.getElementById(`tool-stage-${stageId}`)?.scrollIntoView({ behavior: "smooth", block: "start" })
  }
  return <div className="mx-auto w-full max-w-6xl p-4 sm:p-6">
    <StickyPageTop className={pipelineGroups.length > 1 ? "mb-7" : undefined}>
      <PageHeader sticky={false} title="Tools" actions={<Button onClick={() => setAdd("choose")}>Add tools</Button>} />
      {pipelineGroups.length > 1 && <nav aria-label="Jump to research stage">
        <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
          <div className="flex w-max gap-2 pb-1 sm:w-auto sm:flex-wrap sm:pb-0">
            {pipelineGroups.map(({ stage }) => <Button key={stage.id} size="sm" variant="secondary" onClick={() => scrollToStage(stage.id)}>{stage.label}</Button>)}
          </div>
        </div>
      </nav>}
    </StickyPageTop>
    {error && <div role="alert" className="mb-4 rounded-xl border border-border-warm p-4 text-sm text-espresso">{error} <Button variant="secondary" onClick={() => void refresh()}>Try again</Button></div>}
    {!library && !error && <p role="status" className="text-sm text-muted-text">Loading tools…</p>}
    {library && !tools.length && <div className="mb-5 rounded-card border border-border-warm bg-light-surface p-6"><h2 className="font-heading text-xl text-espresso">No tools installed</h2><p className="mt-1 text-sm text-muted-text">Add a SciSpark tool or import your own.</p><Button className="mt-4" variant="secondary" onClick={() => setAdd("choose")}>Choose tools</Button></div>}
    <div className="space-y-9">{pipelineGroups.map(({ stage, items }) => {
      const stageNumber = RESEARCH_PIPELINE_STAGES.findIndex(candidate => candidate.id === stage.id) + 1
      return <section key={stage.id} className="scroll-mt-36" aria-labelledby={`tool-stage-${stage.id}`}>
        <div className="mb-3 flex items-baseline gap-3">
          <span className="text-xs tabular-nums text-muted-text">{String(stageNumber).padStart(2, "0")}</span>
          <h2 id={`tool-stage-${stage.id}`} className="scroll-mt-36 font-heading text-2xl text-espresso">{stage.label}</h2>
          <span className="text-xs text-muted-text">{items.length}</span>
        </div>
        <div className="grid gap-4 md:grid-cols-2">{items.map(item => <ToolCard key={item.id} tool={item.tool} busy={busy} onPin={() => void act(() => updateToolsProfileRemote({ action: "pin", operationId: crypto.randomUUID(), key: toolKey(item.tool.ref), pinned: !item.tool.pinned }))} onManage={() => setManaged(item.tool)} />)}</div>
      </section>
    })}</div>
    {add && <ImportToolDialog initial={add} availableTools={availableTools} onAddTool={async tool => {
      await updateToolVersionRemote(toolKey(tool.ref), { action: "enable", operationId: crypto.randomUUID(), enabled: true })
      await refresh()
    }} onClose={closeImport} onChanged={refresh} onManage={ref => {
      const tool = library?.tools.find(t => toolKey(t.ref) === toolKey(ref) && t.ref.digest === ref.digest && t.ref.version === ref.version)
      if (tool) { setAdd(null); setManaged(tool) }
      else setError("This imported version is no longer installed. Reopen Tools to manage the current version.")
    }} />}
    {managed && <ToolSettings tool={managed} onClose={closeManagement} onChanged={refresh} />}
  </div>
}
