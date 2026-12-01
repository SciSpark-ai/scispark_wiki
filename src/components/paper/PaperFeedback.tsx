"use client"

import { useEffect, useId, useState, useSyncExternalStore } from "react"
import { ThumbsDown, ThumbsUp } from "lucide-react"
import { usePaperFeedbackStore } from "@/stores/paper-feedback-store"
import { useCompanionStore } from "@/stores/companion-store"
import { clearRecommendationFeedbackRemote, FEEDBACK_CHANGED_EVENT, sendRecommendationFeedback } from "@/lib/recommendation/client"
import type { FeedbackReason } from "@/lib/recommendation/contract"

// Track mounted instances so a single global window listener reloads the store
// and only one banner surfaces a global store load error when many feed cards
// mount together.
const mountedOwners: string[] = []
const ownerListeners = new Set<() => void>()
let windowListenerBound = false

function handleGlobalReload() {
  void usePaperFeedbackStore.getState().reload()
}

function notifyOwnerChange() {
  for (const listener of ownerListeners) listener()
}

function subscribeOwner(listener: () => void): () => void {
  ownerListeners.add(listener)
  return () => { ownerListeners.delete(listener) }
}

function getCurrentOwner(): string | null {
  return mountedOwners[0] ?? null
}

function registerInstance(id: string): () => void {
  mountedOwners.push(id)
  if (!windowListenerBound && typeof window !== "undefined") {
    windowListenerBound = true
    window.addEventListener(FEEDBACK_CHANGED_EVENT, handleGlobalReload)
    window.addEventListener("focus", handleGlobalReload)
  }
  notifyOwnerChange()
  return () => {
    const idx = mountedOwners.indexOf(id)
    if (idx !== -1) mountedOwners.splice(idx, 1)
    if (mountedOwners.length === 0 && windowListenerBound && typeof window !== "undefined") {
      windowListenerBound = false
      window.removeEventListener(FEEDBACK_CHANGED_EVENT, handleGlobalReload)
      window.removeEventListener("focus", handleGlobalReload)
    }
    notifyOwnerChange()
  }
}

export function PaperFeedback({ paperKey, title }: { paperKey: string; title: string }) {
  const instanceId = useId()
  const entry = usePaperFeedbackStore((s) => s.entries[paperKey])
  const ready = usePaperFeedbackStore((s) => s.ready)
  const storeError = usePaperFeedbackStore((s) => s.error)
  const pending = usePaperFeedbackStore((s) => Boolean(s.pending[paperKey]))
  const ownerId = useSyncExternalStore(subscribeOwner, getCurrentOwner, () => null)
  const [error, setError] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState("")
  const selected = entry?.reason === "more_like_this" ? "up" : entry && entry.reason !== "dismiss" ? "down" : null

  useEffect(() => {
    const unregister = registerInstance(instanceId)
    void usePaperFeedbackStore.getState().reload()
    return unregister
  }, [instanceId])

  async function vote(direction: "up" | "down") {
    const current = usePaperFeedbackStore.getState()
    if (current.pending[paperKey] || !current.ready || current.error) return
    current.setPending(paperKey, true)
    setError(null)
    try {
      if (selected === direction && entry?.revision) {
        const result = await clearRecommendationFeedbackRemote(paperKey, entry.revision)
        current.setEntry(paperKey, null)
        useCompanionStore.getState().closeFeedback(paperKey)
        setAnnouncement("Vote cleared.")
        if (result.warnings.length) setError("Vote cleared. History refresh reported a warning; do not submit again.")
      } else {
        const reason: FeedbackReason = direction === "up" ? "more_like_this" : "less_like_this"
        const result = await sendRecommendationFeedback(paperKey, reason, { expectedRevision: entry?.revision ?? null })
        current.setEntry(paperKey, { ...result.result, revision: result.revision })
        useCompanionStore.getState().closeFeedback(paperKey)
        if (direction === "down") useCompanionStore.getState().askFeedback({ paperKey, title, revision: result.revision })
        setAnnouncement(direction === "up" ? "More like this saved." : "Less like this saved.")
        if (result.warnings.length) setError("Vote saved. History refresh reported a warning; do not submit again.")
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Your vote could not be saved.")
      await current.reload()
    } finally { current.setPending(paperKey, false) }
  }

  const visibleStoreError = ownerId === instanceId ? storeError : null
  const alertMessage = error ?? visibleStoreError

  return <div onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
    <div className="flex items-center gap-1">
      {(["up", "down"] as const).map((direction) => {
        const Icon = direction === "up" ? ThumbsUp : ThumbsDown
        const active = selected === direction
        const label = direction === "up" ? "More like this" : "Less like this"
        return <button key={direction} type="button" aria-label={label} title={storeError ?? (active ? `Clear ${label.toLowerCase()} vote` : label)} aria-pressed={active}
          disabled={!ready || Boolean(storeError) || pending} onClick={() => void vote(direction)}
          className={`flex h-9 w-9 items-center justify-center rounded-full transition-colors focus-visible:ring-2 focus-visible:ring-orange disabled:opacity-40 ${active ? "bg-orange/15 text-accent-ink" : "text-muted-text hover:bg-card-surface hover:text-espresso"}`}>
          <Icon size={17} fill={active ? "currentColor" : "none"} aria-hidden="true" />
        </button>
      })}
    </div>
    <span role="status" className="sr-only">{announcement}</span>
    {alertMessage && (
      <p role="alert" className="mt-2 max-w-xs text-[12px] text-espresso">
        {alertMessage}
        {visibleStoreError && (
          <button type="button" className="ml-2 text-accent-ink underline" onClick={() => void usePaperFeedbackStore.getState().reload()}>
            Retry
          </button>
        )}
      </p>
    )}
  </div>
}
