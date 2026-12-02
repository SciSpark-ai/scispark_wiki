"use client"
import Link from "next/link"
import { ToolChoiceBlock } from "./ToolChoiceBlock"
import { ToolRunBlock } from "./ToolRunBlock"

import { SparkyBadge } from "@/components/brand/SparkyBadge"
import { Button } from "@/components/ui/Button"
import { cn } from "@/components/ui/cn"
import { LlmErrorMessage } from "@/components/papers/LlmErrorMessage"
import { displayTitle } from "@/lib/papers/title"
import type { ChatMessage } from "@/lib/chat/session"
import type { ToolRef } from "@/lib/extensions/contracts"
import { REVIEW_INTRO, LEGACY_REVIEW_INTRO } from "@/lib/chat/blocks"
import { CitationChips } from "./CitationChips"
import { PaperResultsBlock } from "./PaperResultsBlock"
import { ReviewBlock } from "./ReviewBlock"
import { ChatMarkdown } from "./ChatMarkdown"

export interface MessageBubbleProps {
  message: ChatMessage
  standaloneReviewIds?: string[]
  pageTitleById: Record<string, string>
  /** Save-this-answer-as-a-query-page control (SP5 Task 7). Presentational —
   * the caller owns what "save" actually does. */
  onSave: () => void
  saving: boolean
  onToolSelected?: (tool: ToolRef) => void
  /** Triggered from an empty-KB or clarifier notice to run Find papers for the preceding user question. */
  onFindPapers?: () => void
  /** Triggered from a tool-clarify notice to answer directly in Discuss mode without tool routing. */
  onDiscussInChat?: () => void
  findPapersDisabled?: boolean
}

type NoticeKind = "empty-kb" | "empty-project" | "tool-clarify" | "tool-unavailable"

function detectNoticeKind(message: ChatMessage): NoticeKind | null {
  if (message.role !== "assistant") return null
  if (message.noticeKind) return message.noticeKind
  const text = message.content.trim()
  if (
    /^Your knowledge base is empty\b/i.test(text) ||
    /^You have no saved papers yet\b/i.test(text)
  ) {
    return "empty-kb"
  }
  if (
    /has no (?:paper )?members yet, so there (?:are no project sources|is no project context) to (?:read|answer) from\./i.test(text)
  ) {
    return "empty-project"
  }
  if (
    /^Would you like to discuss this, find papers, or run a research tool\?$/i.test(text) ||
    /^Several enabled tools share that name\./i.test(text)
  ) {
    return "tool-clarify"
  }
  if (
    /^(?:Add a tool from Tools for this research task\.|No enabled tool matches this task\.|This tool (?:is unavailable|changed)\. Open Tools)/i.test(text) ||
    /\bis unavailable\. Open Tools to enable it\b/i.test(text)
  ) {
    return "tool-unavailable"
  }
  return null
}

function lastSegment(id: string): string {
  const segments = id.split("/")
  return segments[segments.length - 1]
}

function labelFor(id: string, pageTitleById: Record<string, string>): string {
  const title = pageTitleById[id]
  return title ? displayTitle(title) : lastSegment(id)
}

/**
 * One turn in the KB-chat stream. A degraded turn (SP5 Task 6's orchestrator)
 * is a normal successful response, not a transport failure — `error`,
 * `selectionFallback`, and `skippedPageIds` all live on the message itself
 * and are rendered from it here, never inferred from a request having failed.
 * All assistant-only affordances (citations, the skipped/fallback notes, the
 * Save control) are gated on `isAssistant`, so an odd caller-supplied shape
 * (e.g. a `role: "user"` message that somehow carries `citedPageIds`) can't
 * make them render.
 *
 * `error` never yields an empty bubble: when there's no real `content` to
 * show (the answer step itself failed), the error text becomes the body;
 * when content IS present (e.g. a page failed to read but the rest of the
 * answer still came back), the error rides along as a quiet "Reason:" line
 * underneath it — same pattern as the trending dashboard's `surveyError`.
 */
export function MessageBubble({ message, pageTitleById, onSave, saving, standaloneReviewIds, onToolSelected, onFindPapers, onDiscussInChat, findPapersDisabled = false }: MessageBubbleProps) {
  const isAssistant = message.role === "assistant"
  // Render old brief messages neutrally without rewriting saved transcripts.
  const content = isAssistant && message.blocks?.some((block) => block.type === "review") && message.content === LEGACY_REVIEW_INTRO
    ? REVIEW_INTRO : message.content
  const hasContent = message.content.trim() !== ""
  const citedPageIds = message.citedPageIds ?? []
  const skippedPageIds = message.skippedPageIds ?? []
  const truncatedPageIds = message.truncatedPageIds ?? []
  const noticeKind = isAssistant ? detectNoticeKind(message) : null
  const isSystemNotice = isAssistant && (message.systemNotice === true || noticeKind !== null)
  // A degraded-but-answered turn (selectionFallback/skippedPageIds set, but
  // real content present) is still a legitimate answer worth saving — only
  // an error-only turn or deterministic system notice (such as an empty-KB
  // prompt) is not saveable, so writing it as a `query` page would not put
  // a failed/empty notice into the knowledge base permanently.
  const canSave = isAssistant && hasContent && !message.error && !isSystemNotice && (!message.blocks?.length || message.blocks.every(block => block.type === "paper-citations"))

  return (
    <div className={isAssistant ? "flex items-start gap-2.5" : undefined}>
      {isAssistant && <SparkyBadge />}
      <div
        className={cn(
          "min-w-0 flex-1 rounded-faq border border-border-warm px-4 py-3",
          isAssistant ? "bg-light-surface" : "bg-card-surface",
        )}
      >
        <div className="text-[11px] uppercase tracking-wide text-muted-text">{isAssistant ? "Sparky" : "You"}</div>

        {!isAssistant && message.selection && <blockquote aria-label="Selected passage" className="mt-2 max-h-32 overflow-y-auto whitespace-pre-wrap break-words border-l-2 border-border-warm pl-3 text-[13px] leading-relaxed text-muted-text">{message.selection.text}</blockquote>}
        {hasContent && (isAssistant ? <ChatMarkdown text={content} /> : (
          <p className="mt-1 whitespace-pre-wrap text-[14px] leading-[1.5] text-espresso tracking-body">
            {content}
          </p>
        ))}
        {isAssistant && message.blocks?.map((block, index) => block.type === "review-citations" ? <button key={index} className="mt-3 text-sm text-accent-ink" onClick={() => window.dispatchEvent(new CustomEvent("open-review-report", { detail: { runId: block.runId, versionId: block.versionId } }))}>View saved review sources{block.sourceIds.length ? ` · ${block.sourceIds.join(", ")}` : ""}</button> : block.type === "review" ? <ReviewBlock key={index} id={block.runId} /> : block.type === "tool-choice" ? <ToolChoiceBlock key={index} choice={block.choice} onSelected={onToolSelected} /> : block.type === "tool-run" ? <ToolRunBlock key={index} runId={block.runId} standaloneReviewIds={standaloneReviewIds} /> : block.type === "paper-results"
          ? <PaperResultsBlock key={index} result={block.result} />
          : <PaperResultsBlock key={index} result={{ query: "", plan: { interpretation: "Cited papers", sort: "relevance", fromDate: null, queries: [] }, items: block.papers.map((paper) => ({ paper, score: 0, whyMatch: "", foundBy: [] })), stats: { retrieved: 0, deduplicated: 0 }, costUsd: 0, warnings: [] }} citationsOnly />)}

        {isAssistant && message.error && (
          <div className="mt-2">
            <LlmErrorMessage message={hasContent ? `Reason: ${message.error}` : message.error} />
          </div>
        )}

        {isAssistant && message.selectionFallback && (
          <p className="mt-2 text-[12px] text-muted-text tracking-body">
            Context was chosen by keyword match, not the AI page selector.
          </p>
        )}

        {isAssistant && skippedPageIds.length > 0 && (
          <p className="mt-2 text-[12px] text-muted-text tracking-body">
            Couldn&apos;t read: {skippedPageIds.map((id) => labelFor(id, pageTitleById)).join(", ")}
          </p>
        )}

        {isAssistant && truncatedPageIds.length > 0 && (
          <p className="mt-2 text-[12px] text-muted-text tracking-body">
            Context limit reached for: {truncatedPageIds.map((id) => labelFor(id, pageTitleById)).join(", ")}
          </p>
        )}

        {isAssistant && citedPageIds.length > 0 && (
          <CitationChips pageIds={citedPageIds} pageTitleById={pageTitleById} />
        )}

        {isAssistant && noticeKind === "empty-kb" && (
          <div className="mt-3 flex flex-wrap items-center gap-3">
            {onFindPapers && (
              <Button variant="primary" size="sm" onClick={onFindPapers} disabled={findPapersDisabled}>
                Find papers for this question
              </Button>
            )}
            <Link
              href="/"
              className="rounded-pill border border-border-warm px-3 py-1 text-[13px] text-espresso transition-colors hover:bg-card-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-ink"
            >
              Open Home Feed
            </Link>
          </div>
        )}

        {isAssistant && noticeKind === "tool-clarify" && (
          <div className="mt-3 flex flex-wrap items-center gap-2.5">
            <Button
              variant="primary"
              size="sm"
              disabled={findPapersDisabled}
              onClick={() => {
                if (onDiscussInChat) {
                  onDiscussInChat()
                } else if (typeof window !== "undefined") {
                  window.dispatchEvent(
                    new CustomEvent("scispark-discuss-clarify", {
                      detail: { operationId: message.operationId, content: message.content },
                    }),
                  )
                }
              }}
            >
              Discuss in chat
            </Button>
            {onFindPapers && (
              <Button variant="secondary" size="sm" onClick={onFindPapers} disabled={findPapersDisabled}>
                Find papers
              </Button>
            )}
            <Link
              href="/tools"
              className="rounded-pill border border-border-warm px-3 py-1 text-[13px] text-espresso transition-colors hover:bg-card-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-ink"
            >
              Open Tools
            </Link>
          </div>
        )}

        {isAssistant && noticeKind === "tool-unavailable" && (
          <div className="mt-3 flex flex-wrap items-center gap-2.5">
            <Link
              href="/tools"
              className="rounded-pill border border-border-warm px-3 py-1 text-[13px] text-espresso transition-colors hover:bg-card-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-ink"
            >
              Open Tools
            </Link>
          </div>
        )}

        {canSave && (
          <div className="mt-3">
            <Button variant="secondary" size="sm" onClick={onSave} disabled={saving}>
              {saving ? "Saving…" : "Save to knowledge base"}
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}
