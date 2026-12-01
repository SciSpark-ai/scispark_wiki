import { NextResponse } from "next/server"
import { getServerVault } from "@/lib/server/vault"
import { reviewCount } from "@/lib/wiki/review-queue"
import { listSessions } from "@/lib/chat/session"

const DEFAULT_RECENT_LIMIT = 5
const MAX_RECENT_LIMIT = 20
const MAX_PREVIEW_CHARS = 240

export interface SidebarSessionSummary {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  preview?: string
}

export interface SidebarSummaryResponse {
  inboxCount: number
  recentSessions: SidebarSessionSummary[]
}

function parseLimit(raw: string | null): number {
  if (!raw) return DEFAULT_RECENT_LIMIT
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_RECENT_LIMIT
  return Math.min(parsed, MAX_RECENT_LIMIT)
}

export async function GET(req: Request): Promise<Response> {
  try {
    const limit = parseLimit(new URL(req.url).searchParams.get("limit"))
    const storage = await getServerVault()
    const [inboxCount, sessions] = await Promise.all([
      reviewCount(storage),
      listSessions(storage),
    ])

    const recentSessions: SidebarSessionSummary[] = sessions.slice(0, limit).map((session) => {
      const firstUser = session.messages.find((m) => m.role === "user")?.content?.trim()
      const preview =
        firstUser && firstUser.length > MAX_PREVIEW_CHARS
          ? `${firstUser.slice(0, MAX_PREVIEW_CHARS)}…`
          : firstUser || undefined
      return {
        id: session.id,
        title: session.title,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        ...(preview ? { preview } : {}),
      }
    })

    const payload: SidebarSummaryResponse = { inboxCount, recentSessions }
    return NextResponse.json(payload, { headers: { "Cache-Control": "no-store" } })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return Response.json({ error: message }, { status: 500 })
  }
}
