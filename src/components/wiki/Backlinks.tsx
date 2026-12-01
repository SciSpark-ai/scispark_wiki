"use client"

import type { MouseEvent } from "react"
import Link from "next/link"
import { backlinks, type Bundle } from "@/lib/vault/bundle"
import { displayTitle } from "@/lib/papers/title"
import { slugOf, wikiHref } from "@/lib/wiki/href"

interface BacklinksProps {
  bundle: Bundle
  id: string
  onNavigate?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void
}

/** Deduplicated, sorted backlink source ids for `id`. */
export function uniqueBacklinks(bundle: Bundle, id: string): string[] {
  return Array.from(new Set(backlinks(bundle, id)))
}

export function Backlinks({ bundle, id, onNavigate }: BacklinksProps) {
  const sources = uniqueBacklinks(bundle, id)

  if (sources.length === 0) {
    return <p className="text-[13px] text-muted-text">No backlinks yet.</p>
  }

  return (
    <ul className="space-y-1.5">
      {sources.map((sourceId) => {
        const page = bundle.pages.get(sourceId)
        const href = page?.frontmatter.type === "paper" ? `/paper/${slugOf(sourceId)}` : wikiHref(sourceId)
        const label = page ? displayTitle(String(page.frontmatter.title ?? "")) || sourceId : sourceId
        return (
          <li key={sourceId}>
            <Link
              href={href}
              onClick={onNavigate ? (event) => onNavigate(href, event) : undefined}
              className="text-[13px] text-accent-ink hover:underline"
            >
              {label}
            </Link>
          </li>
        )
      })}
    </ul>
  )
}
