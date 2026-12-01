// Milkdown deviation (see PageEditor.tsx doc comment): this is the "light
// markdown renderer" the M4 task-9 brief allows as a fallback preview. It is
// intentionally minimal — headings, paragraphs, lists, code fences, and the
// four inline forms (code/link/bold/italic) — not a full CommonMark engine.
"use client"

import Link from "next/link"
import type { ReactNode } from "react"
import { resolveLink, type Bundle } from "@/lib/vault/bundle"
import { wikiHref } from "@/lib/wiki/href"

// Mirrors the shape of vault/wikilinks.ts's WIKILINK_RE (slug + optional
// |label), but as a *replace* pattern rather than an *extract* pattern —
// this needs the full match text back so unresolved links can be left as
// literal `[[slug]]` text per the brief's "simplest" guidance.
const WIKILINK_RE = /\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g
// Same fence/inline-code shapes as wikilinks.ts, used here to build skip
// ranges so a `[[...]]`-looking string inside a code span isn't rewritten.
const CODE_REGION_RE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g

/**
 * Rewrites `[[slug]]` / `[[slug|label]]` wikilinks in `body` into standard
 * markdown links `[label](/wiki/<resolved id>)`, resolved against `bundle`.
 * Unresolved slugs are left as literal `[[slug]]` text (brief's minimum
 * viable behavior). Wikilinks inside fenced or inline code are left alone.
 * This only affects the *preview* — the raw textarea value (and what gets
 * saved) keeps the original wikilink syntax untouched.
 */
export function preprocessWikilinks(body: string, bundle: Bundle): string {
  const skipRanges: Array<[number, number]> = []
  for (const m of body.matchAll(CODE_REGION_RE)) {
    skipRanges.push([m.index, m.index + m[0].length])
  }
  const inSkipRange = (idx: number) => skipRanges.some(([s, e]) => idx >= s && idx < e)

  return body.replace(WIKILINK_RE, (match, rawSlug: string, rawLabel: string | undefined, offset: number) => {
    if (inSkipRange(offset)) return match
    const slug = rawSlug.trim()
    const target = resolveLink(bundle, slug)
    if (!target) return match
    const label = (rawLabel ?? slug).trim() || slug
    return `[${label}](${wikiHref(target.id)})`
  })
}

const ASCII_ALNUM_RE = /[A-Za-z0-9]/
const WHITESPACE_RE = /\s/

function isSpace(ch: string | undefined): boolean {
  return ch !== undefined && WHITESPACE_RE.test(ch)
}

function isAsciiAlnum(ch: string | undefined): boolean {
  return ch !== undefined && ASCII_ALNUM_RE.test(ch)
}

function parseCodeSpan(text: string, start: number): { content: string; end: number } | null {
  if (text[start] !== "`") return null
  const close = text.indexOf("`", start + 1)
  if (close === -1 || close === start + 1) return null
  return { content: text.slice(start + 1, close), end: close + 1 }
}

function parseMarkdownLink(text: string, start: number): { label: string; href: string; end: number } | null {
  if (text[start] !== "[") return null
  const closeBracket = text.indexOf("]", start + 1)
  if (closeBracket === -1 || closeBracket === start + 1) return null
  if (text[closeBracket + 1] !== "(") return null
  const nestedOpen = text.indexOf("[", start + 1)
  if (nestedOpen !== -1 && nestedOpen < closeBracket) return null

  let depth = 1
  let j = closeBracket + 2
  while (j < text.length && depth > 0) {
    const ch = text[j]
    if (WHITESPACE_RE.test(ch)) return null
    if (ch === "\\" && j + 1 < text.length && (text[j + 1] === "(" || text[j + 1] === ")")) {
      j += 2
      continue
    }
    if (ch === "(") depth++
    else if (ch === ")") depth--
    j++
  }
  if (depth !== 0) return null
  const rawHref = text.slice(closeBracket + 2, j - 1)
  if (!rawHref) return null
  const href = rawHref.replace(/\\([()])/g, "$1")
  return { label: text.slice(start + 1, closeBracket), href, end: j }
}

function parseBold(text: string, start: number): { content: string; end: number } | null {
  if (text[start] !== "*" || text[start + 1] !== "*") return null
  const firstInner = text[start + 2]
  if (!firstInner || isSpace(firstInner) || firstInner === "*") return null
  let searchFrom = start + 2
  while (searchFrom < text.length) {
    const close = text.indexOf("**", searchFrom)
    if (close === -1) return null
    const lastInner = text[close - 1]
    if (close > start + 2 && !isSpace(lastInner) && lastInner !== "*") {
      return { content: text.slice(start + 2, close), end: close + 2 }
    }
    searchFrom = close + 2
  }
  return null
}

function parseItalic(text: string, start: number): { content: string; end: number } | null {
  if (text[start] !== "*" || text[start + 1] === "*") return null
  const prev = text[start - 1]
  const next = text[start + 1]
  // Require left-flanking non-whitespace opener and reject ASCII-alphanumeric
  // adjacency so math/multiplication (`2 * 3 * 4`, `a * b`, `2*(x+1)+3*(y+1)`)
  // never becomes an accidental <em> span.
  if (!next || isSpace(next) || next === "*" || isAsciiAlnum(prev)) return null
  let searchFrom = start + 1
  while (searchFrom < text.length) {
    const close = text.indexOf("*", searchFrom)
    if (close === -1) return null
    if (text[close + 1] === "*") {
      searchFrom = close + 2
      continue
    }
    const beforeClose = text[close - 1]
    const afterClose = text[close + 1]
    if (close > start + 1 && !isSpace(beforeClose) && beforeClose !== "*" && !isAsciiAlnum(afterClose)) {
      return { content: text.slice(start + 1, close), end: close + 1 }
    }
    searchFrom = close + 1
  }
  return null
}

function renderInline(text: string, keyPrefix: string, links: boolean): ReactNode[] {
  const nodes: ReactNode[] = []
  let plainStart = 0
  let pos = 0
  let i = 0
  const flushPlain = (end: number) => {
    if (end > plainStart) nodes.push(text.slice(plainStart, end))
  }

  while (pos < text.length) {
    const ch = text[pos]
    if (ch === "`") {
      const code = parseCodeSpan(text, pos)
      if (code) {
        flushPlain(pos)
        const key = `${keyPrefix}-${i++}`
        nodes.push(
          <code key={key} className="px-1 py-0.5 bg-card-surface rounded-[4px] text-[13px] font-mono">
            {code.content}
          </code>,
        )
        pos = code.end
        plainStart = pos
        continue
      }
    } else if (ch === "[") {
      const link = parseMarkdownLink(text, pos)
      if (link) {
        flushPlain(pos)
        const key = `${keyPrefix}-${i++}`
        if (!links || !/^(?:https?:\/\/|\/(?!\/)|#)/i.test(link.href)) {
          nodes.push(link.label)
        } else {
          nodes.push(
            link.href.startsWith("/") ? (
              <Link key={key} href={link.href} className="text-accent-ink hover:underline">
                {link.label}
              </Link>
            ) : (
              <a
                key={key}
                href={link.href}
                target={link.href.startsWith("#") ? undefined : "_blank"}
                rel="noreferrer"
                className="text-accent-ink hover:underline"
              >
                {link.label}
              </a>
            ),
          )
        }
        pos = link.end
        plainStart = pos
        continue
      }
    } else if (ch === "*") {
      const bold = parseBold(text, pos)
      if (bold) {
        flushPlain(pos)
        const key = `${keyPrefix}-${i++}`
        nodes.push(<strong key={key}>{bold.content}</strong>)
        pos = bold.end
        plainStart = pos
        continue
      }
      const italic = parseItalic(text, pos)
      if (italic) {
        flushPlain(pos)
        const key = `${keyPrefix}-${i++}`
        nodes.push(<em key={key}>{italic.content}</em>)
        pos = italic.end
        plainStart = pos
        continue
      }
    }
    pos++
  }

  flushPlain(text.length)
  return nodes
}

const HEADING_SIZES = ["text-[22px]", "text-[19px]", "text-[17px]", "text-[15px]", "text-[14px]", "text-[13px]"]

function Heading({ level, children }: { level: number; children: ReactNode }) {
  const className = `font-heading text-espresso tracking-heading mt-4 mb-2 ${HEADING_SIZES[level - 1] ?? HEADING_SIZES[5]}`
  switch (level) {
    case 1: return <h1 className={className}>{children}</h1>
    case 2: return <h2 className={className}>{children}</h2>
    case 3: return <h3 className={className}>{children}</h3>
    case 4: return <h4 className={className}>{children}</h4>
    case 5: return <h5 className={className}>{children}</h5>
    default: return <h6 className={className}>{children}</h6>
  }
}

const HEADING_LINE_RE = /^(#{1,6})\s+(.+)$/
const LIST_LINE_RE = /^([-*]|\d+\.)\s+(.+)$/
const TABLE_SEPARATOR_RE = /^\|(?:\s*:?-+:?\s*\|)+\s*$/

function isTableStart(lines: string[], index: number): boolean {
  const header = lines[index]?.trim() ?? ""
  const separator = lines[index + 1]?.trim() ?? ""
  return header.startsWith("|") && TABLE_SEPARATOR_RE.test(separator)
}

/** Renders `markdown` as React nodes. See module doc comment for scope. */
export function renderMarkdown(markdown: string, { links = true, preserveLineBreaks = false }: { links?: boolean; preserveLineBreaks?: boolean } = {}): ReactNode {
  const inline = (text: string, key: string) => renderInline(text, key, links)
  const lines = markdown.split("\n")
  const blocks: ReactNode[] = []
  let i = 0
  let key = 0

  while (i < lines.length) {
    const line = lines[i]

    if (line.trim() === "") {
      i++
      continue
    }

    if (isTableStart(lines, i)) {
      const cells = (s: string) => s.trim().slice(1, -1).split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"))
      const headings = cells(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].trim().startsWith("|")) rows.push(cells(lines[i++]))
      const k = key++
      blocks.push(<div key={`b-${k}`} className="my-4 max-w-full overflow-x-auto"><table className="w-full min-w-[480px] border-collapse text-left text-xs leading-relaxed text-espresso"><thead><tr>{headings.map((h, j) => <th key={j} className="border-b border-border-warm px-3 py-2 font-medium">{inline(h, `th-${k}-${j}`)}</th>)}</tr></thead><tbody>{rows.map((row, j) => <tr key={j}>{row.map((c, n) => <td key={n} className="max-w-[280px] border-b border-border-warm px-3 py-3 align-top">{inline(c, `td-${k}-${j}-${n}`)}</td>)}</tr>)}</tbody></table></div>)
      continue
    }

    if (line.startsWith("```")) {
      const codeLines: string[] = []
      i++
      while (i < lines.length && !lines[i].startsWith("```")) {
        codeLines.push(lines[i])
        i++
      }
      i++ // consume closing fence (or end of input if unterminated)
      // Block keys are computed BEFORE building any JSX. Never fold `key++`
      // into a JSX expression here: under the automatic JSX runtime the
      // element's `key` attribute is jsx()'s third ARGUMENT, evaluated
      // after props/children — an increment inside children runs first and
      // the element's key collides with the next block's (the "two
      // children with the same key, b-4" bug, 2026-07-18).
      const k = key++
      blocks.push(
        <pre key={`b-${k}`} className="bg-card-surface rounded-[6px] p-3 overflow-x-auto text-[13px] font-mono my-2">
          <code>{codeLines.join("\n")}</code>
        </pre>,
      )
      continue
    }

    const heading = HEADING_LINE_RE.exec(line)
    if (heading) {
      const level = heading[1].length
      const k = key++
      blocks.push(
        <Heading key={`b-${k}`} level={level}>
          {inline(heading[2], `h-${k}`)}
        </Heading>,
      )
      i++
      continue
    }

    const firstList = LIST_LINE_RE.exec(line)
    if (firstList) {
      const ordered = /^\d+\./.test(firstList[1])
      const items: string[] = []
      while (i < lines.length) {
        const m2 = LIST_LINE_RE.exec(lines[i])
        if (!m2 || /^\d+\./.test(m2[1]) !== ordered) break
        items.push(m2[2])
        i++
      }
      const listClass = `${ordered ? "list-decimal" : "list-disc"} pl-5 my-2 text-[14px] text-espresso tracking-body space-y-1`
      const k = key++
      blocks.push(
        ordered ? (
          <ol key={`b-${k}`} start={parseInt(firstList[1], 10)} className={listClass}>
            {items.map((it, idx) => <li key={idx}>{inline(it, `li-${k}-${idx}`)}</li>)}
          </ol>
        ) : (
          <ul key={`b-${k}`} className={listClass}>
            {items.map((it, idx) => <li key={idx}>{inline(it, `li-${k}-${idx}`)}</li>)}
          </ul>
        ),
      )
      continue
    }

    const paraLines: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].startsWith("```") &&
      !HEADING_LINE_RE.test(lines[i]) &&
      !LIST_LINE_RE.test(lines[i]) &&
      !isTableStart(lines, i)
    ) {
      paraLines.push(lines[i])
      i++
    }
    const k = key++
    blocks.push(
      <p key={`b-${k}`} className="text-[14px] text-espresso tracking-body leading-[1.6] my-2">
        {inline(paraLines.join(preserveLineBreaks ? "\n" : " "), `p-${k}`)}
      </p>,
    )
  }

  return <>{blocks}</>
}
