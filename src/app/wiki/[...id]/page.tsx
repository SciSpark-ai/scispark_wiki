"use client"

import { type MouseEvent, useCallback, useEffect, useRef, useState } from "react"
import { useParams, useRouter } from "next/navigation"
import Link from "next/link"
import { getOpenVault } from "@/lib/vault/get-vault"
import { loadBundle, type Bundle } from "@/lib/vault/bundle"
import { serializeDocument } from "@/lib/vault/frontmatter"
import { displayTitle } from "@/lib/papers/title"
import { wikiHref, resolveWikiRouteId } from "@/lib/wiki/href"
import { isDeletablePage, backlinkCount, deletePage } from "@/lib/wiki/delete"
import type { VaultStorage } from "@/lib/vault/storage"
import type { WikiPage } from "@/lib/vault/types"
import { Card } from "@/components/ui/Card"
import { PageEditor } from "@/components/wiki/PageEditor"
import { Backlinks } from "@/components/wiki/Backlinks"
import DeleteConfirmCard from "@/components/wiki/DeleteConfirmCard"

type UnsavedConfirm = { kind: "navigate"; href: string } | { kind: "discard" } | null

export default function WikiPageDetail() {
  const params = useParams()
  const router = useRouter()
  // Next 16 catch-all ([...id]): params.id is always string[] for a
  // required catch-all segment. Joined back into URL segments, then resolved
  // to the vault-relative bundle id (e.g. "wiki/concepts/foo") via the
  // shared helper — this accepts BOTH the canonical URL ("concepts/foo")
  // and legacy doubled links ("wiki/concepts/foo"), per C5.
  const rawId = params?.id
  const joined = Array.isArray(rawId) ? rawId.join("/") : (rawId ?? "")
  const id = resolveWikiRouteId(joined)

  const [storage, setStorage] = useState<VaultStorage | null>(null)
  const [bundle, setBundle] = useState<Bundle | null>(null)
  // undefined = still loading, null = loaded but not found
  const [page, setPage] = useState<WikiPage | null | undefined>(undefined)
  const [title, setTitle] = useState("")
  const [body, setBody] = useState("")
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [unsavedConfirm, setUnsavedConfirm] = useState<UnsavedConfirm>(null)

  const loadSeqRef = useRef(0)
  const activeIdRef = useRef(id)
  const savingRef = useRef(false)
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Reset stale page state immediately during render when switching wiki ids so
  // the previous page's content/buttons never flash or get saved under the new id.
  const [prevId, setPrevId] = useState(id)
  if (id !== prevId) {
    setPrevId(id)
    setPage(undefined)
    setTitle("")
    setBody("")
    setSaving(false)
    setStatus(null)
    setError(null)
    setConfirmingDelete(false)
    setDeleteError(null)
    setUnsavedConfirm(null)
  }

  const load = useCallback(
    async (isCancelled?: () => boolean) => {
      const seq = ++loadSeqRef.current
      const stale = () => Boolean(isCancelled?.()) || seq !== loadSeqRef.current
      const vault = await getOpenVault()
      if (stale()) return
      setStorage(vault)
      const b = await loadBundle(vault)
      if (stale()) return
      setBundle(b)
      const p = b.pages.get(id) ?? null
      setPage(p)
      setTitle(String(p?.frontmatter.title ?? ""))
      setBody(p?.body ?? "")
    },
    [id],
  )

  useEffect(() => {
    let cancelled = false
    async function run() {
      try {
        await load(() => cancelled)
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      }
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [load])

  useEffect(() => {
    activeIdRef.current = id
    return () => {
      if (statusTimerRef.current !== null) clearTimeout(statusTimerRef.current)
    }
  }, [id])

  // Legacy doubled links (/wiki/wiki/...) — settle on the canonical URL.
  useEffect(() => {
    if (joined.startsWith("wiki/")) router.replace(wikiHref(id))
  }, [joined, id, router])

  const canDelete = page != null && isDeletablePage(page)
  const canEditTitle = page != null && page.frontmatter.type !== "paper" && canDelete
  const savedTitle = String(page?.frontmatter.title ?? "")
  const savedBody = page?.body ?? ""
  const isDirty = page != null && (body !== savedBody || (canEditTitle && title !== savedTitle))

  useEffect(() => {
    if (!isDirty) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
    }
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [isDirty])

  useEffect(() => {
    if (!unsavedConfirm) return
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setUnsavedConfirm(null)
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [unsavedConfirm])

  const handleSave = async () => {
    if (!storage || !page || savingRef.current) return
    const nextTitle = canEditTitle ? title.trim() : savedTitle
    if (canEditTitle && nextTitle.length === 0) {
      setError("Title cannot be empty.")
      return
    }
    savingRef.current = true
    setSaving(true)
    setError(null)
    setStatus(null)
    if (statusTimerRef.current !== null) {
      clearTimeout(statusTimerRef.current)
      statusTimerRef.current = null
    }
    const saveId = id
    try {
      const updatedFrontmatter = {
        ...page.frontmatter,
        ...(canEditTitle ? { title: nextTitle } : {}),
        updated: new Date().toISOString().slice(0, 10),
      }
      const content = serializeDocument(updatedFrontmatter, body)
      await storage.write(page.path, content)
      if (activeIdRef.current !== saveId) return
      setUnsavedConfirm(null)
      setStatus("Saved")
      await load(() => activeIdRef.current !== saveId)
      if (activeIdRef.current !== saveId) return
      statusTimerRef.current = setTimeout(() => {
        setStatus(null)
        statusTimerRef.current = null
      }, 2000)
    } catch (e) {
      if (activeIdRef.current === saveId) {
        setError(e instanceof Error ? e.message : String(e))
      }
    } finally {
      savingRef.current = false
      if (activeIdRef.current === saveId) {
        setSaving(false)
      }
    }
  }

  const handleGuardedNavigate = useCallback(
    (href: string, event: MouseEvent<HTMLAnchorElement>) => {
      if (!isDirty) return
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
      event.preventDefault()
      setUnsavedConfirm({ kind: "navigate", href })
    },
    [isDirty],
  )

  const handleConfirmUnsaved = () => {
    if (!unsavedConfirm) return
    if (unsavedConfirm.kind === "navigate") {
      const targetHref = unsavedConfirm.href
      setUnsavedConfirm(null)
      router.push(targetHref)
      return
    }
    setTitle(savedTitle)
    setBody(savedBody)
    setError(null)
    setUnsavedConfirm(null)
  }

  // Memoized so DeleteConfirmCard's Esc-keydown effect (which depends on
  // onCancel) doesn't tear down and re-add its window listener on every
  // keystroke of the body editor re-rendering this component.
  const handleCancelDelete = useCallback(() => setConfirmingDelete(false), [])

  const handleConfirmDelete = async () => {
    if (!storage || !page) return
    setDeleteBusy(true)
    setDeleteError(null)
    try {
      await deletePage(storage, page)
      router.push("/wiki")
    } catch (e) {
      setDeleteError(e instanceof Error ? e.message : String(e))
    } finally {
      setDeleteBusy(false)
    }
  }

  if (page === undefined) {
    return (
      <div className="p-7">
        <p className="text-[14px] text-muted-text">Loading…</p>
        {error && (
          <p role="alert" className="mt-2 text-[13px] text-accent-ink">
            Error: {error}
          </p>
        )}
      </div>
    )
  }

  if (page === null) {
    return (
      <div className="p-7">
        <p className="text-[14px] text-espresso">Page not found: {id}</p>
        {error && (
          <p role="alert" className="mt-2 text-[13px] text-accent-ink">
            Error: {error}
          </p>
        )}
        <Link href="/wiki" className="mt-3 inline-block text-[14px] text-accent-ink hover:underline">
          ← Back to wiki
        </Link>
      </div>
    )
  }

  const fm = page.frontmatter
  const slug = page.id.split("/").pop() ?? page.id

  return (
    <div className="p-7 flex flex-col lg:flex-row gap-6">
      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-3 mb-3">
          <Link
            href="/wiki"
            onClick={(event) => handleGuardedNavigate("/wiki", event)}
            className="text-[13px] text-muted-text hover:text-espresso"
          >
            ← Wiki
          </Link>
          <div className="flex items-center gap-3">
            {status && <span className="text-[13px] text-accent-ink">{status}</span>}
            {error && (
              <span role="alert" className="text-[13px] text-accent-ink">
                {error}
              </span>
            )}
            {fm.type === "paper" && (
              <Link
                href={`/paper/${slug}`}
                onClick={(event) => handleGuardedNavigate(`/paper/${slug}`, event)}
                className="text-[13px] text-accent-ink hover:underline"
              >
                Open paper page →
              </Link>
            )}
            {isDirty && (
              <button
                type="button"
                disabled={saving}
                onClick={() => setUnsavedConfirm({ kind: "discard" })}
                className="text-[13px] text-muted-text hover:text-espresso rounded-pill border border-border-warm px-3 py-1.5 transition-colors disabled:opacity-50"
              >
                Discard
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={saving || !storage}
              className="text-[13px] text-on-accent bg-orange hover:bg-orange/90 rounded-pill px-4 py-1.5 font-medium transition-colors disabled:opacity-50"
            >
              {saving ? "Saving…" : "Save"}
            </button>
            {canDelete && (
              <button
                type="button"
                disabled={saving}
                onClick={() => {
                  setDeleteError(null)
                  setConfirmingDelete(true)
                }}
                className="text-[13px] text-espresso hover:text-accent-ink rounded-pill border border-border-warm px-4 py-1.5 transition-colors disabled:opacity-50"
              >
                Delete
              </button>
            )}
          </div>
        </div>

        {unsavedConfirm && (
          <Card role="dialog" aria-label="Unsaved changes" className="mb-3 px-4 py-3">
            <p className="text-[13px] text-espresso">
              {unsavedConfirm.kind === "navigate"
                ? "You have unsaved changes. Leave this page without saving?"
                : "Discard your unsaved changes to this page?"}
            </p>
            <div className="mt-3 flex items-center gap-2">
              <button
                type="button"
                onClick={handleConfirmUnsaved}
                className="text-[13px] text-accent-ink hover:text-accent-ink-hover rounded-pill border border-border-warm px-4 py-1.5 font-medium transition-colors"
              >
                {unsavedConfirm.kind === "navigate" ? "Leave without saving" : "Discard changes"}
              </button>
              <button
                type="button"
                onClick={() => setUnsavedConfirm(null)}
                className="text-[13px] text-muted-text hover:text-espresso rounded-pill px-3 py-1.5 transition-colors"
              >
                Keep editing
              </button>
            </div>
          </Card>
        )}

        {confirmingDelete && (
          <DeleteConfirmCard
            title={displayTitle(canEditTitle ? title : String(fm.title ?? ""))}
            backlinks={bundle ? backlinkCount(bundle, page.id) : 0}
            busy={deleteBusy}
            error={deleteError}
            onConfirm={handleConfirmDelete}
            onCancel={handleCancelDelete}
          />
        )}

        {canEditTitle ? (
          <h1>
            <input
              type="text"
              aria-label="Page title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Page title"
              className="w-full bg-transparent font-heading text-[24px] text-espresso tracking-heading border-b border-transparent hover:border-border-warm focus:border-orange focus:outline-none pb-0.5 transition-colors"
            />
          </h1>
        ) : (
          <h1 className="font-heading text-[24px] text-espresso tracking-heading">
            {displayTitle(String(fm.title ?? ""))}
          </h1>
        )}

        <div className="flex flex-wrap items-center gap-2 mt-3 mb-5">
          <span className="text-[12px] uppercase tracking-wide px-2 py-0.5 rounded-badge bg-card-surface text-espresso">
            {fm.type}
          </span>
          {fm.type === "idea" && typeof fm.status === "string" && (
            <span className="text-[12px] uppercase tracking-wide px-2 py-0.5 rounded-badge bg-card-surface text-espresso">
              {fm.status}
            </span>
          )}
          {fm.type === "idea" && typeof fm.depth === "string" && (
            <span className="text-[12px] uppercase tracking-wide px-2 py-0.5 rounded-badge bg-light-surface border border-border-warm text-muted-text">
              {fm.depth}
            </span>
          )}
          {fm.tags.map((tag) => (
            <span
              key={tag}
              className="text-[12px] px-2 py-0.5 rounded-badge bg-light-surface border border-border-warm text-muted-text"
            >
              #{tag}
            </span>
          ))}
          <span className="text-[12px] text-muted-text">updated {fm.updated}</span>
          <span className="text-[12px] text-muted-text">
            {fm.sources.length} source{fm.sources.length === 1 ? "" : "s"}
          </span>
        </div>

        {bundle && <PageEditor value={body} onChange={setBody} bundle={bundle} />}
      </div>

      <aside className="w-full lg:w-64 flex-shrink-0">
        <h2 className="text-[13px] font-medium text-espresso tracking-body mb-2">Backlinks</h2>
        {bundle && <Backlinks bundle={bundle} id={id} onNavigate={handleGuardedNavigate} />}
      </aside>
    </div>
  )
}
