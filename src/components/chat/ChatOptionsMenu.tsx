"use client"

import { useEffect, useRef, type ReactNode } from "react"
import { Plus } from "lucide-react"

export interface ChatOptionsMenuProps {
  children: ReactNode
  placement?: "up" | "down"
}

export function ChatOptionsMenu({ children, placement = "up" }: ChatOptionsMenuProps) {
  const detailsRef = useRef<HTMLDetailsElement>(null)
  const summaryRef = useRef<HTMLElement>(null)

  useEffect(() => {
    function handleOutside(event: MouseEvent) {
      const details = detailsRef.current
      if (!details?.open) return
      if (event.target instanceof Node && (!event.target.isConnected || details.contains(event.target))) return
      details.open = false
    }

    function handleKeyDown(event: KeyboardEvent) {
      const details = detailsRef.current
      if (!details?.open || event.key !== "Escape") return
      event.preventDefault()
      details.open = false
      summaryRef.current?.focus()
    }

    document.addEventListener("mousedown", handleOutside)
    document.addEventListener("click", handleOutside)
    document.addEventListener("keydown", handleKeyDown)
    return () => {
      document.removeEventListener("mousedown", handleOutside)
      document.removeEventListener("click", handleOutside)
      document.removeEventListener("keydown", handleKeyDown)
    }
  }, [])

  function closeIfSelected(target: EventTarget | null) {
    if (target instanceof Element && target.closest("[data-close-options]") && detailsRef.current) {
      detailsRef.current.open = false
    }
  }

  return (
    <details ref={detailsRef} className="group relative shrink-0">
      <summary
        ref={summaryRef}
        aria-label="Chat options"
        title="Chat options"
        className="flex h-10 w-10 cursor-pointer list-none items-center justify-center rounded-full bg-card-surface text-espresso transition-colors hover:bg-page-warm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-ink [&::-webkit-details-marker]:hidden"
      >
        <Plus size={20} aria-hidden="true" className="transition-transform group-open:rotate-45 motion-reduce:transition-none" />
      </summary>
      <div
        onClick={(event) => closeIfSelected(event.target)}
        onChange={(event) => closeIfSelected(event.target)}
        className={`absolute left-0 z-40 w-[min(340px,calc(100vw-2rem))] overflow-y-auto rounded-[20px] border border-border-warm bg-page-bg p-2 shadow-lg ${placement === "up" ? "bottom-[calc(100%+0.75rem)] max-h-[min(560px,70vh)]" : "top-[calc(100%+0.75rem)] max-h-[min(320px,34vh)]"}`}
      >
        <p className="px-3 pb-1 pt-2 text-[13px] text-muted-text">Add</p>
        {children}
      </div>
    </details>
  )
}
