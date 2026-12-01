import { NextRequest } from "next/server"
import { handleFetchRelay } from "@/lib/server/fetch-relay"

export async function GET(req: NextRequest) {
  const url = req.nextUrl.searchParams.get("url")
  // Loopback-only server: ignore client-spoofable X-Forwarded-For so callers
  // cannot rotate headers to bypass the local relay rate limit.
  return handleFetchRelay(url, "local")
}
