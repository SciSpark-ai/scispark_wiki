"use client"

import { Suspense, useEffect, useState } from "react"
import { useSearchParams } from "next/navigation"
import { BackLink } from "@/components/ui/BackLink"
import { getOpenVault } from "@/lib/vault/get-vault"
import { loadReaderContent, type ReaderContent } from "@/lib/reader/load"
import { resolvePaperByKey } from "@/lib/papers/resolve"
import type { PaperRecord } from "@/lib/papers/types"
import type { VaultStorage } from "@/lib/vault/storage"
import ReaderView from "@/components/reader/ReaderView"

type PageState =
  | { status: "loading" }
  | { status: "not-found" }
  | { status: "error"; message: string }
  | { status: "ready"; storage: VaultStorage; paper: PaperRecord; content: ReaderContent }

function ReaderPageContent() {
  const searchParams = useSearchParams()
  const key = searchParams.get("paperKey")
  const [state, setState] = useState<PageState>({ status: "loading" })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      if (!key) {
        if (!cancelled) setState({ status: "not-found" })
        return
      }
      setState({ status: "loading" })
      try {
        const storage = await getOpenVault()
        const paper = await resolvePaperByKey(storage, key)
        if (cancelled) return
        if (!paper) {
          setState({ status: "not-found" })
          return
        }
        const content = await loadReaderContent(storage, paper)
        if (cancelled) return
        setState({ status: "ready", storage, paper, content })
      } catch (err) {
        if (cancelled) return
        const message = err instanceof Error && err.message ? err.message : "Could not load paper."
        setState({ status: "error", message })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [key, attempt])

  if (state.status === "loading") {
    return <div className="p-7 text-[14px] text-muted-text">Loading…</div>
  }

  if (state.status === "error") {
    return (
      <div className="p-7">
        <div
          role="alert"
          className="border border-border-warm rounded-card px-5 py-4 bg-light-surface max-w-2xl"
        >
          <div className="text-[14px] font-medium text-espresso">Could not open reader</div>
          <p className="mt-1 text-[13px] text-accent-ink">{state.message}</p>
          <div className="mt-4 flex flex-wrap items-center gap-4">
            <button
              type="button"
              onClick={() => setAttempt((n) => n + 1)}
              className="rounded-pill bg-orange px-4 py-1.5 text-[13px] font-medium text-on-accent transition-colors hover:bg-orange/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange focus-visible:ring-offset-2"
            >
              Retry
            </button>
            <BackLink />
          </div>
        </div>
      </div>
    )
  }

  if (state.status === "not-found") {
    return (
      <div className="p-7">
        <div className="border border-border-warm rounded-card px-4 py-3 bg-light-surface max-w-2xl">
          <div className="text-[14px] text-espresso">Paper not found.</div>
          <BackLink className="mt-2" />
        </div>
      </div>
    )
  }

  return <ReaderView paper={state.paper} content={state.content} storage={state.storage} />
}

export default function ReaderPage() {
  return (
    <Suspense fallback={<div className="p-7 text-[14px] text-muted-text">Loading…</div>}>
      <ReaderPageContent />
    </Suspense>
  )
}
