/**
 * Isomorphic NDJSON stream consumer, split into its own file (M11 Task 5)
 * because Turbopack does not tree-shake unused exports out of a client
 * bundle when the *module* also exports server-only code — `skill-route.ts`
 * imports `getServerVault` (→ `NodeFsVaultStorage` → `node:fs/promises`) at
 * module scope for `jsonSkillRoute`/`ndjsonSkillRoute`, and a client
 * component importing even just `readNdjson` from that module drags the
 * whole `node:fs/promises` chain into the browser bundle, which Turbopack
 * refuses to build ("the chunking context does not support external
 * modules"). This file has zero server-only dependencies — pure
 * `Response`/`ReadableStream`/`TextDecoder` — so browser code (e.g.
 * `src/lib/trending/client.ts`) must import `readNdjson` from HERE, not from
 * `skill-route.ts`. `skill-route.ts` re-exports it for server-side
 * convenience so "the same file" still has all three names for anyone
 * importing from server-only contexts.
 */

interface NdjsonEvent {
  type?: string
  message?: string
  payload?: unknown
  [key: string]: unknown
}

/**
 * Line-buffers across chunk boundaries so a line split across two
 * `reader.read()` chunks, or multiple lines delivered in one chunk, are both
 * handled correctly. Calls `onEvent` for every non-terminal (`progress`)
 * line as it arrives; resolves with the terminal `result` event's `payload`
 * field once the stream ends, or rejects with an `Error` built from the
 * terminal `error` event's `message`. The payload is nested (not spread
 * alongside `type`) so a handler result that itself has a `type` property
 * round-trips intact instead of clobbering the terminal tag. A stream that
 * ends without ever seeing a `result` or `error` event is itself treated as
 * a failure.
 */
export async function readNdjson(res: Response, onEvent: (event: NdjsonEvent) => void): Promise<unknown> {
  if (!res.ok) {
    const fallback = res.statusText
      ? `Request failed (${res.status} ${res.statusText})`
      : `Request failed (${res.status})`
    let message: string | null = null
    const text = await res.text().catch(() => "")
    if (text) {
      try {
        const parsed = JSON.parse(text) as { error?: unknown; message?: unknown }
        if (parsed && typeof parsed === "object") {
          if (typeof parsed.error === "string" && parsed.error.trim()) {
            message = parsed.error
          } else if (typeof parsed.message === "string" && parsed.message.trim()) {
            message = parsed.message
          }
        }
      } catch {
        // Non-JSON error body; fall back to HTTP status text below.
      }
    }
    throw new Error(message ?? fallback)
  }

  if (!res.body) throw new Error("readNdjson: response has no body")
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let result: unknown
  let hasResult = false
  let errorMessage: string | null = null

  function handleLine(line: string): void {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    const event = JSON.parse(trimmed) as NdjsonEvent
    if (event.type === "result") {
      result = event.payload
      hasResult = true
    } else if (event.type === "error") {
      errorMessage = event.message ?? "skill error"
    } else {
      onEvent(event)
    }
  }

  function drainLines(): void {
    let newlineIdx = buffer.indexOf("\n")
    while (newlineIdx >= 0) {
      handleLine(buffer.slice(0, newlineIdx))
      buffer = buffer.slice(newlineIdx + 1)
      newlineIdx = buffer.indexOf("\n")
    }
  }

  for (;;) {
    const { done, value } = await reader.read()
    if (value) {
      buffer += decoder.decode(value, { stream: true })
      drainLines()
    }
    if (done) break
  }
  // Flush any buffered trailing UTF-8 bytes before processing the final line.
  buffer += decoder.decode()
  drainLines()
  if (buffer.length > 0) handleLine(buffer)

  if (errorMessage != null) throw new Error(errorMessage)
  if (!hasResult) throw new Error("readNdjson: stream ended without a result or error event")
  return result
}
