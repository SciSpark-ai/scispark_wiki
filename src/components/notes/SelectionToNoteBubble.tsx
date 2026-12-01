"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { Check, FolderOpen, Plus, X } from "lucide-react"
import { createProjectNoteRemote, listProjectsRemote } from "@/lib/projects/client"
import type { ProjectSummary } from "@/lib/projects/types"
import { SELECTION_NOTE_REQUEST, type SelectionNoteRequest } from "./selection-note-request"

type NoteSourceKind = "paper" | "chat" | "manual"

type BubbleState = SelectionNoteRequest

export function SelectionToNoteBubble() {
  const [state, setState] = useState<BubbleState | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [showConfirm, setShowConfirm] = useState(false)
  const [projects, setProjects] = useState<ProjectSummary[]>([])
  const [chosenProject, setChosenProject] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const mouseUpTimerRef = useRef<number | null>(null)
  const mouseDownTimerRef = useRef<number | null>(null)
  const confirmTimerRef = useRef<number | null>(null)

  const isOpen = state !== null
  const isOpenRef = useRef(isOpen)
  useEffect(() => {
    isOpenRef.current = isOpen
  }, [isOpen])

  useEffect(() => {
    if (!isOpen) return
    let cancelled = false
    void listProjectsRemote()
      .then((items) => {
        if (cancelled) return
        setProjects(items)
        setChosenProject((current) =>
          items.some((project) => project.id === current) ? current : (items[0]?.id ?? ""),
        )
      })
      .catch((cause) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause))
      })
    return () => {
      cancelled = true
    }
  }, [isOpen])

  useEffect(() => {
    const clearConfirmTimer = () => {
      if (confirmTimerRef.current !== null) {
        window.clearTimeout(confirmTimerRef.current)
        confirmTimerRef.current = null
      }
    }
    const dismiss = () => {
      clearConfirmTimer()
      setState(null)
      setExpanded(false)
      setShowConfirm(false)
    }
    const openFromToolbar = (event: Event) => {
      clearConfirmTimer()
      setState((event as CustomEvent<SelectionNoteRequest>).detail)
      setExpanded(true)
      setShowConfirm(false)
      setError(null)
    }
    const onMouseUp = () => {
      if (mouseUpTimerRef.current !== null) window.clearTimeout(mouseUpTimerRef.current)
      mouseUpTimerRef.current = window.setTimeout(() => {
        mouseUpTimerRef.current = null
        const selection = window.getSelection()
        if (!selection || selection.isCollapsed || selection.rangeCount === 0) return
        const text = selection.toString().trim()
        if (text.length < 2) return
        const range = selection.getRangeAt(0)
        const node = range.commonAncestorContainer
        const element = node instanceof Element ? node : node.parentElement
        const source = element?.closest("[data-note-source]")
        if (!source) return
        // Paper/reader surfaces own a single combined selection toolbar.
        if (element?.closest("[data-selection-actions]")) { setState(null); return }
        const rect = range.getBoundingClientRect()
        clearConfirmTimer()
        setState({
          text,
          top: rect.top - 44,
          left: rect.left + rect.width / 2,
          kind: (source.getAttribute("data-note-source") as NoteSourceKind) || "manual",
          refId: source.getAttribute("data-note-source-id") ?? undefined,
          refLabel: source.getAttribute("data-note-source-label") ?? undefined,
        })
        setExpanded(false)
        setShowConfirm(false)
        setError(null)
      }, 0)
    }
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Element
      if (target.closest?.("[data-selection-bubble]")) return
      if (mouseDownTimerRef.current !== null) window.clearTimeout(mouseDownTimerRef.current)
      mouseDownTimerRef.current = window.setTimeout(() => {
        mouseDownTimerRef.current = null
        const selection = window.getSelection()
        if (!selection || selection.isCollapsed) {
          dismiss()
        }
      }, 0)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !isOpenRef.current) return
      dismiss()
      window.getSelection()?.removeAllRanges()
    }
    const onScroll = () => {
      dismiss()
    }
    document.addEventListener("mouseup", onMouseUp)
    document.addEventListener(SELECTION_NOTE_REQUEST, openFromToolbar)
    document.addEventListener("mousedown", onMouseDown)
    document.addEventListener("keydown", onKeyDown)
    document.addEventListener("scispark-dismiss-selection", dismiss)
    window.addEventListener("scroll", onScroll, true)
    return () => {
      if (mouseUpTimerRef.current !== null) window.clearTimeout(mouseUpTimerRef.current)
      if (mouseDownTimerRef.current !== null) window.clearTimeout(mouseDownTimerRef.current)
      clearConfirmTimer()
      document.removeEventListener("mouseup", onMouseUp)
      document.removeEventListener(SELECTION_NOTE_REQUEST, openFromToolbar)
      document.removeEventListener("mousedown", onMouseDown)
      document.removeEventListener("keydown", onKeyDown)
      document.removeEventListener("scispark-dismiss-selection", dismiss)
      window.removeEventListener("scroll", onScroll, true)
    }
  }, [])

  const chosenTitle = useMemo(
    () => projects.find((project) => project.id === chosenProject)?.title ?? "project",
    [chosenProject, projects],
  )

  async function save() {
    if (!state || !chosenProject) return
    const firstLine = state.text.split("\n")[0].trim()
    const title = firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine
    const provenance = state.refId
      ? [`${state.kind}:${state.refId}`]
      : state.refLabel ? [`${state.kind}:${state.refLabel}`] : []
    setSaving(true)
    setError(null)
    try {
      await createProjectNoteRemote(chosenProject, {
        title: title || "Untitled note",
        content: state.text,
        sources: provenance,
      })
      setShowConfirm(true)
      window.getSelection()?.removeAllRanges()
      if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current)
      confirmTimerRef.current = window.setTimeout(() => {
        confirmTimerRef.current = null
        setState(null)
        setExpanded(false)
        setShowConfirm(false)
      }, 1100)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSaving(false)
    }
  }

  if (!state) return null

  return (
    <div
      data-selection-bubble
      style={{ position: "fixed", top: Math.max(8, Math.min(state.top, window.innerHeight - 100)), left: Math.max(8, Math.min(state.left, window.innerWidth - 368)) }}
      className="z-40 max-w-[calc(100vw-16px)] rounded-faq border border-border-warm/40 bg-light-surface shadow-md transition-opacity duration-150 ease-out starting:opacity-0"
      onMouseDown={(event) => event.stopPropagation()}
    >
      {showConfirm ? (
        <div role="status" className="flex items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[13px] font-medium text-espresso">
          <Check size={14} className="text-accent-ink" aria-hidden="true" />
          Saved to {chosenTitle}
        </div>
      ) : !expanded ? (
        <button type="button" onClick={() => setExpanded(true)} className="flex items-center gap-1.5 whitespace-nowrap rounded-pill px-3 py-1.5 text-[13px] font-medium text-espresso hover:bg-page-warm"><Plus size={14} className="text-accent-ink" />Save to note</button>
      ) : (
        <div className="flex w-[360px] max-w-full flex-wrap items-center gap-2 px-2 py-1.5">
          <FolderOpen size={14} className="ml-1.5 shrink-0 text-accent-ink" />
          {projects.length > 0 ? <select value={chosenProject} onChange={(event) => setChosenProject(event.target.value)} className="max-w-[180px] truncate bg-transparent text-[13px] text-espresso focus:outline-none">{projects.map((project) => <option key={project.id} value={project.id}>{project.title}</option>)}</select> : <span className="text-[12px] text-muted-text">Create a project first</span>}
          <button type="button" disabled={!chosenProject || saving} onClick={() => void save()} className="rounded-pill bg-orange px-3 py-1 text-[12px] font-medium text-on-accent disabled:opacity-50">{saving ? "Saving…" : "Save"}</button>
          <button type="button" aria-label="Cancel" onClick={() => { setState(null); setExpanded(false); window.getSelection()?.removeAllRanges() }} className="p-0.5 text-muted-text hover:text-espresso"><X size={13} /></button>
          {error && <span role="alert" className="max-w-[180px] truncate text-[11px] text-accent-ink" title={error}>{error}</span>}
        </div>
      )}
    </div>
  )
}
