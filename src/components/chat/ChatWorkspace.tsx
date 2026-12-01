"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { BookOpen, Check, Clock, Wrench, X } from "lucide-react"
import Link from "next/link"
import { getOpenVault } from "@/lib/vault/get-vault"
import { listSessions, loadSession, type ChatMessage, type ChatSession } from "@/lib/chat/session"
import { askChatRemote, CHAT_STAGE_LABELS as STAGE_LABELS, type ChatStage } from "@/lib/chat/client"
import { observeSkillJob } from "@/lib/skills/job-client"
import { saveAnswerAsQueryRemote } from "@/lib/chat/save-query-client"
import { loadBundle } from "@/lib/vault/bundle"
import { getProjectRemote } from "@/lib/projects/client"
import { wikiHref } from "@/lib/wiki/href"
import { enabledSourcesSchema } from "@/lib/papers/source-preferences"
import type { SourceId } from "@/lib/papers/types"
import { useUIStore } from "@/stores/ui-store"
import { Composer } from "./Composer"
import { ChatOptionsMenu } from "./ChatOptionsMenu"
import { MessageList } from "./MessageList"
import { SourcesToggle } from "./SourcesToggle"
import { StreamingReply } from "./StreamingReply"
import { LoadingState } from "@/components/ui/LoadingState"
import { LlmErrorMessage } from "@/components/papers/LlmErrorMessage"
import { prepareReview } from "@/lib/review/client"
import { ReviewReport } from "./ReviewReport"

import { listToolsRemote, parseToolIntent, updateToolVersionRemote } from "@/lib/extensions/client"
import type { LibraryTool } from "@/lib/extensions/ui-contract"
import { toolKey, type ToolRef } from "@/lib/extensions/contracts"

const SOURCE_LABELS: Record<SourceId, string> = { arxiv: "arXiv", openalex: "OpenAlex", s2: "Semantic Scholar", pubmed: "PubMed" }
// Per-tab navigation only; ProfileGate clears this with drafts on profile changes.
const ACTIVE_CHAT_KEY = "scispark:active-chat"

function routedTool(message: ChatMessage): ToolRef | undefined {
  return message.blocks?.find((block) => block.type === "tool-run")?.tool
}

export function ChatWorkspace({ sessionId, fresh = false, resume = false, initialMode = "chat", initialTool }: {
  sessionId?: string; fresh?: boolean; resume?: boolean; initialMode?: "chat" | "search"; initialTool?: string
}) {
  const router = useRouter()
  const draftKey = `scispark:chat-draft:${sessionId ?? "new"}`
  const openSettings = useUIStore((s) => s.openSettingsModal)
  const [session, setSession] = useState<ChatSession | null>(null)
  const [recent, setRecent] = useState<ChatSession[]>([])
  const [hasSavedPapers, setHasSavedPapers] = useState<boolean | null>(null)
  const [titles, setTitles] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [question, setQuestion] = useState("")
  const [mode, setMode] = useState<"chat" | "search" | "review">(initialMode)
  const [tools, setTools] = useState<LibraryTool[]>([])
  const [selectedTool, setSelectedTool] = useState<ToolRef | undefined>()
  const [toolSelectionSource, setToolSelectionSource] = useState<"manual" | "auto" | null>(null)
  const [toolError, setToolError] = useState<string | null>(null)
  const [toolPending, setToolPending] = useState(initialTool !== undefined)
  const [reportId, setReportId] = useState<string | null>(null)
  const [reportVersion, setReportVersion] = useState<string | undefined>()
  const [readSourcesOnly, setReadSourcesOnly] = useState(false)
  const [busy, setBusy] = useState(false)
  const [stage, setStage] = useState<ChatStage | null>(null)
  const [draft, setDraft] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [scopeError, setScopeError] = useState<string | null>(null)
  const [sources, setSources] = useState<SourceId[]>([])
  const [enabledSources, setEnabledSources] = useState<SourceId[]>([])
  const [sourcesLoaded, setSourcesLoaded] = useState(false)
  const [sourcesError, setSourcesError] = useState<string | null>(null)
  const [savingIndex, setSavingIndex] = useState<number | null>(null)
  const [savedPage, setSavedPage] = useState<string | null>(null)
  const sending = useRef(false)
  const mounted = useRef(true)
  const scroll = useRef<HTMLDivElement>(null)
  const stickToEnd = useRef(true)
  // An explicit composer replacement supersedes the URL for later refreshes too.
  const selectionOverride = useRef<{ tool?: ToolRef } | null>(null)
  const draftOptions = useRef<{ mode: "chat" | "search" | "review"; readSourcesOnly: boolean; sources?: SourceId[]; tool?: ToolRef; toolSelection?: "manual" | "auto" }>({ mode: initialMode, readSourcesOnly: false })

  // Restore draft and saved options BEFORE loading/validating tools or sources
  // so `draftOptions.current` is always hydrated before tool readiness checks run.
  useEffect(() => {
    if (!sessionId && fresh) {
      try { sessionStorage.removeItem(`${draftKey}:options`) } catch {}
      draftOptions.current = { mode: initialMode, readSourcesOnly: false }
      setSelectedTool(undefined)
      setToolSelectionSource(null)
      setMode(initialMode)
      setReadSourcesOnly(false)
      try { setQuestion(sessionStorage.getItem(draftKey) ?? "") } catch {}
      return
    }
    try {
      setQuestion(sessionStorage.getItem(draftKey) ?? "")
      const options: unknown = JSON.parse(sessionStorage.getItem(`${draftKey}:options`) ?? "null")
      if (options && typeof options === "object" && "mode" in options && (options.mode === "chat" || options.mode === "search" || options.mode === "review")) {
        const saved = options as { mode: "chat" | "search" | "review"; readSourcesOnly?: unknown; sources?: unknown; tool?: unknown; toolSelection?: unknown }
        const selected = Array.isArray(saved.sources) && saved.sources.every((s) => typeof s === "string" && Object.hasOwn(SOURCE_LABELS, s))
          ? saved.sources as SourceId[] : undefined
        draftOptions.current = { ...(saved.tool ? { tool: parseToolIntent(JSON.stringify(saved.tool)), toolSelection: saved.toolSelection === "auto" ? "auto" : "manual" } : {}), mode: saved.mode, readSourcesOnly: saved.readSourcesOnly === true, ...(selected ? { sources: selected } : {}) }
        setSelectedTool(draftOptions.current.tool)
        setToolSelectionSource(draftOptions.current.tool ? draftOptions.current.toolSelection ?? "manual" : null)
        setMode(draftOptions.current.mode)
        setReadSourcesOnly(draftOptions.current.readSourcesOnly)
      } else {
        draftOptions.current = { mode: initialMode, readSourcesOnly: false }
        setSelectedTool(undefined)
        setToolSelectionSource(null)
        setMode(initialMode)
        setReadSourcesOnly(false)
      }
    } catch { /* A corrupt local draft cannot prevent reading server History. */ }
  }, [draftKey, fresh, initialMode, sessionId])

  useEffect(() => {
    let alive = true
    selectionOverride.current = null
    function requestedTool() {
      if (selectionOverride.current) return selectionOverride.current.tool ? JSON.stringify(selectionOverride.current.tool) : undefined
      return initialTool ?? (draftOptions.current.tool ? JSON.stringify(draftOptions.current.tool) : undefined)
    }
    setToolPending(requestedTool() !== undefined)
    async function load() {
      try {
        const library = await listToolsRemote(), enabled = library.tools.filter(t => t.enabled)
        if (!alive) return
        setTools(enabled)
        const requested = requestedTool()
        if (requested !== undefined) {
          const ref = parseToolIntent(requested)
          const source = selectionOverride.current === null && initialTool !== undefined ? "manual" : draftOptions.current.toolSelection ?? "manual"
          if (!enabled.some(t => JSON.stringify(t.ref) === JSON.stringify(ref) && t.readiness.status === "ready")) {
            if (source === "manual") throw new Error("This tool is unavailable. Open Tools to enable it or finish setup.")
            // A previous automatic match is display state, not a constraint on
            // the next request. Only manual selections can block submission.
            setSelectedTool(undefined); setToolSelectionSource(null); setToolError(null)
            selectionOverride.current = {}
            draftOptions.current = { ...draftOptions.current, tool: undefined, toolSelection: undefined }
          } else {
            setSelectedTool(ref); setMode("chat"); setToolError(null)
            setToolSelectionSource(source)
            draftOptions.current = { ...draftOptions.current, mode: "chat", tool: ref, toolSelection: source }
          }
          try { sessionStorage.setItem(`${draftKey}:options`, JSON.stringify(draftOptions.current)) } catch {}
        } else setToolError(null)
      } catch { if (alive && requestedTool() !== undefined) setToolError("This tool link is unavailable. Open Tools to choose an enabled tool.") }
      finally { if (alive) setToolPending(false) }
    }
    void load(); window.addEventListener("scispark-tools-changed", load)
    return () => { alive = false; window.removeEventListener("scispark-tools-changed", load) }
  }, [initialTool, draftKey, fresh, initialMode, sessionId])

  const explicitSelectedTool = toolSelectionSource === "manual" ? selectedTool : undefined
  const usesSourceScope = explicitSelectedTool
    ? explicitSelectedTool.packageId === "scispark.builtin" && ["find-papers", "deep-review"].includes(explicitSelectedTool.skillId)
    : mode !== "chat"
  const toolSelected = (tool: ToolRef) => selectedTool ? JSON.stringify(selectedTool) === JSON.stringify(tool) : tool.packageId === "scispark.builtin" && ((mode === "search" && tool.skillId === "find-papers") || (mode === "review" && tool.skillId === "deep-review"))
  const activeToolLabel = selectedTool
    ? tools.find((t) => JSON.stringify(t.ref) === JSON.stringify(selectedTool))?.name
      ?? (selectedTool.packageId === "scispark.builtin" && selectedTool.skillId === "find-papers"
        ? "Find papers"
        : selectedTool.packageId === "scispark.builtin" && selectedTool.skillId === "deep-review"
        ? "Deep literature review"
        : selectedTool.skillId)
    : mode === "search"
    ? "Find papers"
    : mode === "review"
    ? "Deep literature review"
    : null

  useEffect(() => {
    const open = (event: Event) => {
      const data = (event as CustomEvent<unknown>).detail
      const id = typeof data === "string" ? data : data && typeof data === "object" && "runId" in data ? data.runId : null
      if (typeof id !== "string" || !/^[A-Za-z0-9_-]+$/.test(id)) return
      const version = data && typeof data === "object" && "versionId" in data && typeof data.versionId === "string" ? data.versionId : undefined
      setReportId(id); setReportVersion(version)
    }
    window.addEventListener("open-review-report", open)
    return () => window.removeEventListener("open-review-report", open)
  }, [])

  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => { stickToEnd.current = true }, [sessionId])
  function saveDraftOptions(next: Partial<typeof draftOptions.current>) {
    draftOptions.current = { ...draftOptions.current, ...next }
    try { sessionStorage.setItem(`${draftKey}:options`, JSON.stringify(draftOptions.current)) } catch {}
  }
  function changeQuestion(value: string) {
    setQuestion(value)
    saveDraftOptions({ mode, readSourcesOnly })
    try { sessionStorage.setItem(draftKey, value) } catch { /* Submitted history is server-owned. */ }
  }
  const reload = useCallback(async () => {
    const vault = await getOpenVault()
    const loaded = sessionId ? await loadSession(vault, sessionId) : null
    if (sessionId && !loaded) throw new Error("Conversation not found. It may have been removed or could not be read.")
    if (!mounted.current) return
    setSession(loaded)
    if (loaded) { try { sessionStorage.setItem(ACTIVE_CHAT_KEY, loaded.id) } catch {} }
    if (loaded?.projectId) {
      try { await getProjectRemote(loaded.projectId); setScopeError(null) }
      catch { setScopeError("This project's scope is unavailable. The transcript is preserved, but cannot continue.") }
    } else setScopeError(null)
    const bundle = await loadBundle(vault)
    if (mounted.current) setTitles(Object.fromEntries([...bundle.pages.values()].map((p) => [p.id, p.frontmatter.title])))
  }, [sessionId])
  useEffect(() => {
    let alive = true
    let resuming = false
    setLoading(true); setError(null)
    ;(async () => {
      try {
        if (sessionId) await reload()
        else {
          let activeId: string | null = null
          try {
            if (fresh) sessionStorage.removeItem(ACTIVE_CHAT_KEY)
            else if (resume) activeId = sessionStorage.getItem(ACTIVE_CHAT_KEY)
          } catch { /* Browser storage is optional; History remains available. */ }
          const vault = await getOpenVault()
          const sessions = await listSessions(vault)
          if (!alive) return
          if (activeId && sessions.some((saved) => saved.id === activeId)) {
            resuming = true
            router.replace(`/chat/${activeId}`)
            return
          }
          if (activeId) { try { sessionStorage.removeItem(ACTIVE_CHAT_KEY) } catch {} }
          setRecent(sessions.slice(0, 8)); setSession(null)
          try {
            const bundle = await loadBundle(vault)
            if (alive) setHasSavedPapers([...bundle.pages.values()].some((p) => p.frontmatter.type === "paper"))
          } catch {
            if (alive) setHasSavedPapers(null)
          }
        }
      } catch (e) { if (alive) { setError(sessionId ? "Conversation not found. It may have been removed or could not be read." : e instanceof Error ? e.message : String(e)); if (sessionId) setScopeError("Open a saved conversation from History or start a new chat.") } }
      finally { if (alive && !resuming) setLoading(false) }
    })()
    return () => { alive = false }
  }, [sessionId, fresh, resume, reload, router])

  useEffect(() => {
    let alive = true
    async function loadSources() {
      try {
        const response = await fetch("/api/settings/paper-sources", { cache: "no-store", signal: AbortSignal.timeout(15_000) })
        if (!response.ok) throw new Error("Could not load your paper sources.")
        const selected = enabledSourcesSchema.parse((await response.json()).enabledSources)
        if (alive) {
          setSources(draftOptions.current.sources?.filter((s) => selected.includes(s)) ?? selected)
          setEnabledSources(selected); setSourcesError(null)
        }
      } catch { if (alive) setSourcesError("Could not load your paper sources. Open Manage sources to check them.") }
      finally { if (alive) setSourcesLoaded(true) }
    }
    void loadSources()
    window.addEventListener("paper-sources-changed", loadSources)
    return () => { alive = false; window.removeEventListener("paper-sources-changed", loadSources) }
  }, [draftKey, fresh])

  // Reading a pending snapshot never repeats its model/search request.
  useEffect(() => {
    if (!sessionId) return
    const controller = new AbortController()
    void observeSkillJob(`chat:${sessionId}`, async job => {
      if (sending.current || controller.signal.aborted) return
      if (job.status === "running") {
        setBusy(true)
        if (typeof job.progress?.text === "string") setDraft(job.progress.text)
        const value = job.progress?.stage
        setStage(typeof value === "string" && value in STAGE_LABELS ? value as ChatStage : null)
      } else {
        setBusy(false); setStage(null); setDraft("")
        if (job.status === "completed") await reload()
        else setError(job.error ?? "The response did not complete.")
      }
    }, controller.signal).catch(error => {
      if (!controller.signal.aborted && !sending.current) { setBusy(false); setError(String(error)) }
    })
    return () => controller.abort()
  }, [sessionId, reload])

  useEffect(() => {
    if (!sessionId || busy || session?.messages.at(-1)?.role !== "user") return
    const timer = window.setInterval(() => { void reload().catch(() => undefined) }, 2000)
    return () => window.clearInterval(timer)
  }, [sessionId, busy, session, reload])
  function handleScroll() {
    const el = scroll.current
    if (!el) return
    stickToEnd.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 48
  }

  useEffect(() => {
    if (!loading && stickToEnd.current && scroll.current) {
      scroll.current.scrollTop = scroll.current.scrollHeight
    }
  }, [loading, session?.messages.length, draft, busy])

  async function submit() {
    const q = question.trim()
    if (!q || busy || sending.current || scopeError || toolError || toolPending || (usesSourceScope && (!sources.length || sourcesError))) return
    stickToEnd.current = true
    sending.current = true; setBusy(true); setError(null); setStage(null); setDraft("")
    const id = sessionId ?? `chat_${crypto.randomUUID()}`
    // Remember the submitted conversation before waiting for its result, so
    // leaving during a response can reopen the server's saved pending turn.
    try { sessionStorage.setItem(ACTIVE_CHAT_KEY, id) } catch {}
    try { sessionStorage.setItem(`scispark:chat-draft:${id}:options`, JSON.stringify(draftOptions.current)) } catch {}
    try {
      if (mode === "review") {
        const run = await prepareReview({ sessionId: id, operationId: crypto.randomUUID(), question: q, sources })
        try {
          sessionStorage.removeItem(draftKey)
          if (!sessionId) sessionStorage.removeItem(`${draftKey}:options`)
        } catch {}
        if (mounted.current) { setQuestion(""); if (sessionId) await reload(); else router.push(`/chat/${run.sessionId}`) }
        return
      }
      const result = await askChatRemote({ sessionId: id, question: q, readSourcesOnly: explicitSelectedTool ? false : readSourcesOnly, mode,
        ...(explicitSelectedTool ? { explicitTool: explicitSelectedTool } : {}),
        ...(usesSourceScope ? { sources } : {}), operationId: crypto.randomUUID(),
        ...(session?.projectId ? { projectId: session.projectId } : {}),
      }, (s) => { if (mounted.current) setStage(s) }, undefined, (text) => { if (mounted.current) setDraft(text) })
      try {
        sessionStorage.removeItem(draftKey)
        if (!sessionId) sessionStorage.removeItem(`${draftKey}:options`)
      } catch {}
      if (!mounted.current) return
      const matchedTool = routedTool(result.message)
      if (sessionId) {
        if (matchedTool && !explicitSelectedTool) {
          adoptMatchedTool(matchedTool)
          try { sessionStorage.setItem(`scispark:chat-draft:${result.sessionId}:options`, JSON.stringify(draftOptions.current)) } catch {}
        } else if (!matchedTool && toolSelectionSource === "auto") selectMode("chat")
      } else {
        if (matchedTool && !explicitSelectedTool) {
          const next = { ...draftOptions.current, mode: "chat" as const, readSourcesOnly: false, tool: matchedTool, toolSelection: "auto" as const }
          try { sessionStorage.setItem(`scispark:chat-draft:${result.sessionId}:options`, JSON.stringify(next)) } catch {}
        } else if (result.sessionId !== id) {
          try { sessionStorage.setItem(`scispark:chat-draft:${result.sessionId}:options`, JSON.stringify(draftOptions.current)) } catch {}
        }
        try { sessionStorage.removeItem(`${draftKey}:options`) } catch {}
      }
      setQuestion("")
      if (sessionId) await reload()
      else router.push(`/chat/${result.sessionId}`)
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : String(e)) }
    finally { sending.current = false; if (mounted.current) { setBusy(false); setStage(null) } }
  }

  async function ensureFindPapersEnabled(): Promise<void> {
    if (tools.some((t) => t.enabled && t.ref.packageId === "scispark.builtin" && t.ref.skillId === "find-papers")) {
      return
    }
    const library = await listToolsRemote().catch(() => null)
    const entry = library?.tools.find(
      (t) => t.ref.packageId === "scispark.builtin" && t.ref.skillId === "find-papers",
    )
    if (!entry || entry.enabled) return
    await updateToolVersionRemote(toolKey({ packageId: "scispark.builtin", skillId: "find-papers" }), {
      action: "enable",
      operationId: crypto.randomUUID(),
      enabled: true,
    })
    const refreshed = await listToolsRemote().catch(() => null)
    if (mounted.current && refreshed) {
      setTools(refreshed.tools.filter((t) => t.enabled))
    }
  }

  async function findPapersForQuestion(rawQuery: string) {
    const q = rawQuery.trim().slice(0, 512)
    if (!q || busy || sending.current || scopeError) return
    const activeSources = sources.length > 0 ? sources : enabledSources
    if (sourcesError || !activeSources.length) {
      setError(sourcesError ?? "Enable at least one paper source in Settings to search papers.")
      return
    }
    stickToEnd.current = true
    sending.current = true; setBusy(true); setError(null); setStage(null); setDraft("")
    const id = sessionId ?? `chat_${crypto.randomUUID()}`
    try { sessionStorage.setItem(ACTIVE_CHAT_KEY, id) } catch {}
    try {
      await ensureFindPapersEnabled()
      const runSearch = () => askChatRemote({
        sessionId: id,
        question: q,
        readSourcesOnly: false,
        mode: "search",
        sources: activeSources,
        operationId: crypto.randomUUID(),
        ...(session?.projectId ? { projectId: session.projectId } : {}),
      }, (s) => { if (mounted.current) setStage(s) }, undefined, (text) => { if (mounted.current) setDraft(text) })

      let result
      try {
        result = await runSearch()
      } catch (firstErr) {
        const msg = firstErr instanceof Error ? firstErr.message : String(firstErr)
        if (/\bnot enabled\b|Add it from Tools/i.test(msg)) {
          await updateToolVersionRemote(toolKey({ packageId: "scispark.builtin", skillId: "find-papers" }), {
            action: "enable",
            operationId: crypto.randomUUID(),
            enabled: true,
          })
          result = await runSearch()
        } else {
          throw firstErr
        }
      }
      if (!mounted.current) return
      if (sessionId) await reload()
      else router.push(`/chat/${result.sessionId}`)
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : String(e)) }
    finally { sending.current = false; if (mounted.current) { setBusy(false); setStage(null) } }
  }

  async function discussQuestionDirect(rawQuery: string) {
    const q = rawQuery.trim()
    if (!q || busy || sending.current || scopeError) return
    stickToEnd.current = true
    sending.current = true; setBusy(true); setError(null); setStage(null); setDraft("")
    const id = sessionId ?? `chat_${crypto.randomUUID()}`
    try { sessionStorage.setItem(ACTIVE_CHAT_KEY, id) } catch {}
    try {
      const result = await askChatRemote({
        sessionId: id,
        question: q,
        readSourcesOnly: false,
        mode: "chat",
        skipToolRouting: true,
        operationId: crypto.randomUUID(),
        ...(session?.projectId ? { projectId: session.projectId } : {}),
      }, (s) => { if (mounted.current) setStage(s) }, undefined, (text) => { if (mounted.current) setDraft(text) })
      if (!mounted.current) return
      if (sessionId) await reload()
      else router.push(`/chat/${result.sessionId}`)
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : String(e)) }
    finally { sending.current = false; if (mounted.current) { setBusy(false); setStage(null) } }
  }

  const discussDirectHandlerRef = useRef<(detail: { operationId?: string; content?: string }) => void>(() => {})
  useEffect(() => {
    discussDirectHandlerRef.current = (detail) => {
      if (!session) return
      let idx = -1
      if (detail.operationId) {
        idx = session.messages.findIndex(
          (m) => m.role === "assistant" && m.operationId === detail.operationId,
        )
      }
      if (idx < 0 && detail.content) {
        for (let i = session.messages.length - 1; i >= 0; i -= 1) {
          if (session.messages[i]?.role === "assistant" && session.messages[i]?.content === detail.content) {
            idx = i
            break
          }
        }
      }
      const searchFrom = idx > 0 ? idx - 1 : session.messages.length - 1
      for (let i = searchFrom; i >= 0; i -= 1) {
        const candidate = session.messages[i]
        if (candidate?.role === "user" && candidate.content.trim() !== "") {
          void discussQuestionDirect(candidate.content)
          return
        }
      }
    }
  })

  useEffect(() => {
    const onDiscussClarify = (event: Event) => {
      const detail = (event as CustomEvent<{ operationId?: string; content?: string } | undefined>).detail ?? {}
      discussDirectHandlerRef.current(detail)
    }
    window.addEventListener("scispark-discuss-clarify", onDiscussClarify)
    return () => window.removeEventListener("scispark-discuss-clarify", onDiscussClarify)
  }, [])
  async function save(index: number) {
    if (!session) return
    const message = session.messages[index]
    setSavingIndex(index); setError(null)
    try {
      const result = await saveAnswerAsQueryRemote({ question: session.messages[index - 1]?.content ?? session.title, answer: message.content, sessionId: session.id, citedPageIds: message.citedPageIds ?? [] })
      setSavedPage(result.pageId)
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setSavingIndex(null) }
  }

  function selectMode(next: "chat" | "search" | "review") {
    selectionOverride.current = {}
    setToolError(null); setToolPending(false)
    setSelectedTool(undefined); setToolSelectionSource(null); setMode(next); setReadSourcesOnly(false)
    saveDraftOptions({ mode: next, readSourcesOnly: false, tool: undefined, toolSelection: undefined })
  }

  function selectTool(tool: ToolRef) {
    selectionOverride.current = { tool }
    setToolError(null); setToolPending(false)
    setSelectedTool(tool); setToolSelectionSource("manual"); setMode("chat"); setReadSourcesOnly(false)
    saveDraftOptions({ mode: "chat", readSourcesOnly: false, tool, toolSelection: "manual" })
  }

  function adoptMatchedTool(tool: ToolRef) {
    selectionOverride.current = { tool }
    setToolError(null); setToolPending(false)
    setSelectedTool(tool); setToolSelectionSource("auto"); setMode("chat"); setReadSourcesOnly(false)
    saveDraftOptions({ mode: "chat", readSourcesOnly: false, tool, toolSelection: "auto" })
  }

  function composerPlaceholder(isWelcome: boolean): string {
    if (mode === "review" || (selectedTool?.packageId === "scispark.builtin" && selectedTool.skillId === "deep-review")) {
      return "What question should this literature review investigate?"
    }
    if (mode === "search" || (selectedTool?.packageId === "scispark.builtin" && selectedTool.skillId === "find-papers")) {
      return "Ask a research question to find papers…"
    }
    if (activeToolLabel) return `Ask ${activeToolLabel}…`
    if (readSourcesOnly) return "Ask about your saved papers…"
    return isWelcome ? "Ask Sparky about your research…" : "Ask about your research or the papers above…"
  }

  function composerOptions(placement: "up" | "down" = "up") {
    return <>
      <ChatOptionsMenu placement={placement}>
        <div aria-label="Research mode" className="space-y-1">
          <button type="button" data-close-options aria-pressed={mode === "chat" && !selectedTool} disabled={busy} onClick={() => selectMode("chat")} className="flex w-full items-center gap-3 rounded-[12px] px-3 py-2.5 text-left text-[14px] text-espresso hover:bg-card-surface disabled:opacity-50">
            <BookOpen size={18} aria-hidden="true" className="shrink-0 text-muted-text" />
            <span className="min-w-0 flex-1">Discuss research</span>
            {mode === "chat" && !selectedTool && <Check size={16} aria-hidden="true" className="shrink-0 text-accent-ink" />}
          </button>
          {tools.map(tool => <button key={JSON.stringify(tool.ref)} type="button" data-close-options aria-pressed={toolSelected(tool.ref)} disabled={busy || tool.readiness.status !== "ready"} onClick={() => selectTool(tool.ref)} className="flex w-full items-center gap-3 rounded-[12px] px-3 py-2.5 text-left text-[14px] text-espresso hover:bg-card-surface disabled:opacity-50">
            <Wrench size={18} aria-hidden="true" className="shrink-0 text-muted-text" />
            <span className="min-w-0 flex-1">{tool.name}</span>
            {toolSelected(tool.ref) && <Check size={16} aria-hidden="true" className="shrink-0 text-accent-ink" />}
          </button>)}
          <Link href="/tools" data-close-options className="flex items-center gap-3 rounded-[12px] px-3 py-2.5 text-[14px] text-espresso hover:bg-card-surface">
            <Wrench size={18} aria-hidden="true" className="shrink-0 text-muted-text" />
            <span>Manage tools</span>
          </Link>
        </div>
        {(usesSourceScope || !explicitSelectedTool) && <>
        <div className="mx-3 my-2 border-t border-border-warm" />
        <div className="px-3 pb-2">
          {usesSourceScope ? <>
            <p className="text-[13px] text-muted-text">Search sources</p>
            <div className="mt-2 flex flex-wrap gap-x-3 gap-y-2">{enabledSources.map((source) => <label key={source} className="flex items-center gap-1.5 text-[13px] text-espresso"><input type="checkbox" disabled={busy} checked={sources.includes(source)} onChange={() => { const next = sources.includes(source) ? sources.filter((item) => item !== source) : [...sources, source]; setSources(next); saveDraftOptions({ sources: next }) }} />{SOURCE_LABELS[source]}</label>)}</div>
            <button type="button" data-close-options onClick={() => openSettings("sources")} className="mt-3 text-[13px] text-accent-ink hover:underline">Manage sources</button>
          </> : <div data-close-options><SourcesToggle compact value={readSourcesOnly} onChange={(value) => { selectMode("chat"); setReadSourcesOnly(value); saveDraftOptions({ readSourcesOnly: value }) }} /></div>}
        </div>
        </>}
      </ChatOptionsMenu>
      {activeToolLabel && (
        <span data-active-option="tool" className="inline-flex max-w-full items-center gap-1.5 rounded-[8px] border border-border-warm bg-card-surface px-2.5 py-1 text-[13px] text-espresso">
          <Wrench size={14} aria-hidden="true" className="shrink-0 text-accent-ink" />
          <span className="truncate">{activeToolLabel}</span>
          <button
            type="button"
            disabled={busy}
            aria-label={`Clear ${activeToolLabel}`}
            title={`Clear ${activeToolLabel}`}
            onClick={() => selectMode("chat")}
            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-text transition-colors hover:bg-page-warm hover:text-espresso focus-visible:outline-2 focus-visible:outline-accent-ink disabled:opacity-50"
          >
            <X size={13} aria-hidden="true" />
          </button>
        </span>
      )}
      {!activeToolLabel && readSourcesOnly && (
        <span data-active-option="saved-papers" className="inline-flex max-w-full items-center gap-1.5 rounded-[8px] border border-border-warm bg-card-surface px-2.5 py-1 text-[13px] text-espresso">
          <BookOpen size={14} aria-hidden="true" className="shrink-0 text-accent-ink" />
          <span className="truncate">Saved papers only</span>
          <button
            type="button"
            disabled={busy}
            aria-label="Clear Saved papers only"
            title="Clear Saved papers only"
            onClick={() => { setReadSourcesOnly(false); saveDraftOptions({ readSourcesOnly: false }) }}
            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-text transition-colors hover:bg-page-warm hover:text-espresso focus-visible:outline-2 focus-visible:outline-accent-ink disabled:opacity-50"
          >
            <X size={13} aria-hidden="true" />
          </button>
        </span>
      )}
    </>
  }

  const missingSourcesAlert = usesSourceScope && !sourcesError && sourcesLoaded && !sources.length
  const submitBlocked = toolPending || (usesSourceScope && (!sources.length || Boolean(sourcesError)))

  if (!sessionId && !loading) return (
    <div data-chat-start className="flex min-h-full w-full flex-col px-4 py-4 sm:px-8 sm:py-6">
      <header className="mx-auto flex w-full max-w-[1180px] items-center justify-between gap-4">
        <p className="font-heading text-[24px] text-espresso">Sparky</p>
        <Link href="/history?tab=conversations" className="inline-flex items-center gap-2 text-sm text-accent-ink"><Clock size={16} aria-hidden="true" />History</Link>
      </header>
      <section aria-label="Start a conversation" className="mx-auto my-auto w-full max-w-[760px] py-12 sm:py-16">
        <h1 className="mb-7 text-center font-heading text-[24px] leading-tight text-espresso sm:text-[38px]">What would you like to explore?</h1>
        {toolError && <p role="alert" className="mb-3 text-sm text-espresso">{toolError}</p>}
        {error && <div className="mb-3"><LlmErrorMessage message={error} /></div>}
        <Composer welcome leading={composerOptions("down")} value={question} onChange={changeQuestion} onSubmit={submit}
          busy={busy} submitDisabled={submitBlocked}
          placeholder={composerPlaceholder(true)} />
        {usesSourceScope && sourcesError && <p role="alert" className="mt-3 text-sm text-espresso">{sourcesError} <button type="button" onClick={() => openSettings("sources")} className="text-accent-ink underline">Manage sources</button></p>}
        {missingSourcesAlert && <p role="alert" className="mt-3 text-sm text-espresso">{enabledSources.length > 0 ? "Select at least one search source in Chat options (+) to search." : "No paper search sources are enabled."} <button type="button" onClick={() => openSettings("sources")} className="text-accent-ink underline">Manage sources</button></p>}
        <p className="mt-4 text-center text-xs text-muted-text">Enter to send. Shift+Enter for a new line.</p>
        {hasSavedPapers === false && (
          <p className="mt-4 rounded-[12px] border border-border-warm bg-light-surface px-4 py-2.5 text-center text-[13px] leading-relaxed text-muted-text">
            No saved papers yet. Save papers from{" "}
            <Link href="/" className="text-accent-ink hover:underline">Home Feed</Link>{" "}
            to build your knowledge base, or choose <span className="font-medium text-espresso">Find papers</span> in{" "}
            <span className="font-medium text-espresso">+</span> to search and discuss right here.
          </p>
        )}
        {busy && <div className="mt-6"><StreamingReply text={draft} label={stage ? STAGE_LABELS[stage] : "Thinking…"} /></div>}
        {recent.length > 0 && <details className="mt-8 border-t border-border-warm pt-4 text-sm text-muted-text">
          <summary className="w-fit cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-accent-ink">Recent conversations</summary>
          <ul className="mt-2 divide-y divide-border-warm">{recent.slice(0, 4).map((s) => <li key={s.id}><Link className="block py-3 text-espresso hover:text-accent-ink" href={`/chat/${s.id}`}>{s.title}</Link></li>)}</ul>
        </details>}
      </section>
    </div>
  )

  return <div className="flex h-full min-h-0 w-full">
    <div className={`${reportId ? "hidden max-w-[520px] lg:flex" : "flex max-w-[1180px]"} mx-auto h-full min-h-0 min-w-0 w-full flex-1 flex-col px-4 py-4 sm:px-6 sm:py-6`}>
    <header className="mb-4 flex shrink-0 flex-col items-start justify-between gap-3 border-b border-border-warm pb-4 sm:flex-row sm:gap-4">
      <div className="min-w-0"><h1 className="font-heading text-[28px] leading-tight text-espresso sm:text-[34px]">{reportId ? "Review conversation" : session?.title ?? "Sparky"}</h1>
        {!reportId && (session?.projectId || session?.paperContext) && (
          <p className="mt-1 text-sm text-muted-text">
            {session.projectId ? `Project · ${session.projectTitle}` : session.paperContext && <>
              Paper · <Link className="text-accent-ink hover:underline" href={`/paper/${session.paperContext.slug}`}>{session.paperContext.paper.title}</Link>
              {session.paperContext.source && <> · {session.paperContext.source.access === "full-text" ? session.paperContext.source.truncated ? "Full-text excerpt" : "Full text" : "Abstract only"}</>}
            </>}
          </p>
        )}</div>
      <nav className="flex shrink-0 flex-wrap gap-3 text-sm text-accent-ink">
        <Link href="/history?tab=conversations" className="inline-flex items-center gap-2"><Clock size={16} aria-hidden="true" />History</Link>
        <Link href="/chat?new=1" onClick={() => { try { sessionStorage.removeItem("scispark:chat-draft:new:options") } catch {} }}>New chat</Link>
      </nav>
    </header>
    <div ref={scroll} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto overscroll-contain pr-1" aria-label="Conversation">
      {loading ? <LoadingState label="Loading conversation…" /> : session ? <MessageList messages={session.messages} pageTitleById={titles} onSaveMessage={save} savingIndex={savingIndex} onToolSelected={adoptMatchedTool} onFindPapers={findPapersForQuestion} findPapersDisabled={busy || loading || Boolean(scopeError)} /> : <div className="flex min-h-full flex-col justify-center py-6">
        <h2 className="font-heading text-[28px] text-espresso">What would you like to explore?</h2>
        {recent.length > 0 && <section className="mt-8"><h3 className="text-sm text-muted-text">Recent conversations</h3><ul className="mt-2 divide-y divide-border-warm">{recent.map((s) => <li key={s.id}><Link className="block py-3 text-sm text-espresso hover:text-accent-ink" href={`/chat/${s.id}`}>{s.title}</Link></li>)}</ul></section>}
      </div>}
      {busy && <div className="mt-4"><StreamingReply text={draft} label={stage ? STAGE_LABELS[stage] : "Thinking…"} /></div>}
    </div>
    <footer className="mt-4 shrink-0 border-t border-border-warm pt-3">
      {toolError && <p role="alert" className="mb-2 text-sm text-espresso">{toolError}</p>}
      {scopeError && <p role="alert" className="mb-2 text-sm text-espresso">{scopeError}</p>}
      {error && <LlmErrorMessage message={error} />}
      {savedPage && <p className="mb-2 text-sm text-muted-text">Added to your knowledge base. <Link className="text-accent-ink" href={wikiHref(savedPage)}>View page</Link></p>}
      {usesSourceScope && sourcesError && <p role="alert" className="mb-2 text-sm text-espresso">{sourcesError} <button type="button" onClick={() => openSettings("sources")} className="text-accent-ink underline">Manage sources</button></p>}
      {missingSourcesAlert && <p role="alert" className="mb-2 text-sm text-espresso">{enabledSources.length > 0 ? "Select at least one search source in Chat options (+) to search." : "No paper search sources are enabled."} <button type="button" onClick={() => openSettings("sources")} className="text-accent-ink underline">Manage sources</button></p>}
      <Composer leading={composerOptions()} value={question} onChange={changeQuestion} onSubmit={submit} busy={busy || loading || Boolean(scopeError)} submitDisabled={submitBlocked} placeholder={composerPlaceholder(false)} />
      <p className="mt-2 text-xs text-muted-text">Enter to send. Shift+Enter for a new line.</p>
    </footer>
    </div>
    {reportId && <ReviewReport key={`${reportId}:${reportVersion ?? "latest"}`} id={reportId} initialVersion={reportVersion} onClose={() => setReportId(null)} />}
  </div>
}
