import { EmptyState } from "@/components/ui/EmptyState"
import type { ChatMessage } from "@/lib/chat/session"
import type { ToolRef } from "@/lib/extensions/contracts"
import { MessageBubble } from "./MessageBubble"

export interface MessageListProps {
  messages: ChatMessage[]
  pageTitleById: Record<string, string>
  /** Fired with the message's index when its Save control is clicked — the
   * caller (Task 9) tracks which turn is mid-save and what "save" does. */
  onSaveMessage: (index: number) => void
  /** Index of the message currently being saved, or null when none is. */
  savingIndex: number | null
  onToolSelected?: (tool: ToolRef) => void
  /** Fired from an empty-KB notice with the preceding user question. */
  onFindPapers?: (question: string) => void
  findPapersDisabled?: boolean
}

function precedingUserQuestion(messages: ChatMessage[], index: number): string | null {
  for (let i = index - 1; i >= 0; i -= 1) {
    const candidate = messages[i]
    if (candidate?.role === "user" && candidate.content.trim() !== "") return candidate.content.trim()
  }
  return null
}

/**
 * The ordered chat stream — purely presentational. Loading the session,
 * streaming a new turn in, and wiring `onSaveMessage` to the actual
 * save-as-query call are all Task 9's job.
 */
export function MessageList({ messages, pageTitleById, onSaveMessage, savingIndex, onToolSelected, onFindPapers, findPapersDisabled = false }: MessageListProps) {
  if (messages.length === 0) {
    return <EmptyState title="No messages yet" hint="Ask a question about your knowledge base to get started." />
  }

  const standaloneReviewIds = messages.filter(message => message.role === "assistant").flatMap(message => message.blocks?.flatMap(block => block.type === "review" ? [block.runId] : []) ?? [])
  return (
    <div className="flex flex-col gap-3">
      {messages.map((message, index) => {
        const priorQuestion = onFindPapers ? precedingUserQuestion(messages, index) : null
        return (
          <MessageBubble
            key={index}
            message={message}
            standaloneReviewIds={standaloneReviewIds}
            pageTitleById={pageTitleById}
            onSave={() => onSaveMessage(index)}
            saving={savingIndex === index}
            onToolSelected={onToolSelected}
            onFindPapers={onFindPapers && priorQuestion ? () => onFindPapers(priorQuestion) : undefined}
            findPapersDisabled={findPapersDisabled}
          />
        )
      })}
    </div>
  )
}
