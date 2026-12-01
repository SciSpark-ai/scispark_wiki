import { tmpdir } from "node:os"
import type { EngineStatus, LocalEngine } from "./contracts"
import { engineLabel } from "./contracts"
import { engineExecutable, runEngineProcess, type ProcessResult } from "./process"

const STATUS_CACHE_TTL_MS = 30_000
const MAX_DIAGNOSTIC_CHARS = 300

const SUBSCRIPTION_AUTH_METHODS = new Set([
  "claude.ai",
  "claude_ai",
  "claude-ai",
  "oauth",
  "firstparty",
  "first_party",
  "first-party",
  "subscription",
])

const statusCache = new Map<string, { expires: number; pending: Promise<EngineStatus> }>()

function gteVersion(actual: [number, number, number], min: [number, number, number]): boolean {
  if (actual[0] !== min[0]) return actual[0] > min[0]
  if (actual[1] !== min[1]) return actual[1] > min[1]
  return actual[2] >= min[2]
}

export function supportedVersion(engine: LocalEngine, version: string): boolean {
  const match = version.match(/(\d+)\.(\d+)\.(\d+)/)
  if (!match) return false
  const parsed = match.slice(1).map(Number) as [number, number, number]
  return engine === "codex" ? gteVersion(parsed, [0, 146, 0]) : gteVersion(parsed, [2, 1, 210])
}

/** Redact credentials, tokens, emails and org identifiers before surfacing CLI
 * diagnostics to the UI. Never returns raw secrets or account PII. */
export function sanitizeDiagnostic(raw: string): string {
  const redacted = raw
    .replace(/"(email|token|access_?token|refresh_?token|api_?key|secret|password|org_?name|org_?id|account_?uuid|cookie|authorization)"\s*:\s*"[^"]*"/gi, '"$1":"[redacted]"')
    .replace(/\b(token|secret|password|passwd|credential|api[-_]?key|access[-_]?token|refresh[-_]?token|session[-_]?key|cookie|auth[-_]?token|private[-_]?key)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1$2[redacted]")
    .replace(/(?:authorization\s*[:=]\s*|bearer\s+)[^\s"',;]+/gi, "[redacted]")
    .replace(/\b(?:sk-[a-zA-Z0-9_-]{8,}|ghp_[a-zA-Z0-9]{8,}|AIza[a-zA-Z0-9_-]{12,}|eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}(?:\.[a-zA-Z0-9_-]*)?)\b/g, "[redacted]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[redacted-email]")
    .replace(/\s+/g, " ")
    .trim()
  if (redacted.length <= MAX_DIAGNOSTIC_CHARS) return redacted
  return `${redacted.slice(0, MAX_DIAGNOSTIC_CHARS - 1)}…`
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Extract a JSON object from CLI stdout even when update notices or warnings
 * appear before or after the JSON payload. */
export function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  try {
    const direct = JSON.parse(trimmed)
    if (isPlainObject(direct)) return direct
  } catch { /* fall through */ }

  for (const line of trimmed.split(/\r?\n/)) {
    const candidate = line.trim()
    if (!candidate.startsWith("{") || !candidate.endsWith("}")) continue
    try {
      const parsed = JSON.parse(candidate)
      if (isPlainObject(parsed)) return parsed
    } catch { /* try next line */ }
  }

  for (let start = trimmed.indexOf("{"); start >= 0; start = trimmed.indexOf("{", start + 1)) {
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < trimmed.length; i++) {
      const ch = trimmed[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === "\\") escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') inString = true
      else if (ch === "{") depth++
      else if (ch === "}") {
        depth--
        if (depth === 0) {
          try {
            const parsed = JSON.parse(trimmed.slice(start, i + 1))
            if (isPlainObject(parsed)) return parsed
          } catch { /* try next brace */ }
          break
        }
      }
    }
  }
  return null
}

function isSubscriptionAuthMethod(method: unknown): boolean {
  if (typeof method !== "string") return false
  return SUBSCRIPTION_AUTH_METHODS.has(method.trim().toLowerCase())
}

function formatProcessDetail(result: ProcessResult, summary?: string): string {
  const parts: string[] = [`exit ${result.code ?? "null"}`]
  if (summary) parts.push(summary)
  const stderr = sanitizeDiagnostic(result.stderr)
  if (stderr) parts.push(`stderr: ${stderr}`)
  if (!summary) {
    const stdout = sanitizeDiagnostic(result.stdout)
    if (stdout) parts.push(`stdout: ${stdout}`)
  }
  return sanitizeDiagnostic(parts.join("; "))
}

function cacheKey(engine: LocalEngine): string {
  const override = process.env[engine === "codex" ? "SCISPARK_CODEX_PATH" : "SCISPARK_CLAUDE_PATH"] ?? ""
  return [engine, override, process.env.CLAUDE_CONFIG_DIR ?? "", process.env.XDG_CONFIG_HOME ?? "", process.env.PATH ?? ""].join("\0")
}

export function clearLocalEngineStatusCache(): void {
  statusCache.clear()
}

async function inspectLocalEngineStatus(engine: LocalEngine): Promise<EngineStatus> {
  let executable: string
  try { executable = await engineExecutable(engine) } catch {
    const name = engine === "codex" ? "codex" : "claude"
    const override = process.env[engine === "codex" ? "SCISPARK_CODEX_PATH" : "SCISPARK_CLAUDE_PATH"]
    return {
      engine,
      state: "missing",
      message: `Install ${engineLabel(engine)} CLI, then sign in using ${engine === "codex" ? "codex login" : "claude auth login"}.`,
      detail: override
        ? `Configured ${name} executable path was not found or is not executable.`
        : `Executable "${name}" was not found in PATH or common CLI directories.`,
    }
  }
  try {
    const versionResult = await runEngineProcess({ executable, args: ["--version"], cwd: tmpdir(), timeoutMs: 10_000 })
    const version = (versionResult.stdout + "\n" + versionResult.stderr).match(/\d+\.\d+\.\d+/)?.[0]
    if (versionResult.code !== 0 || !version || !supportedVersion(engine, version)) {
      return {
        engine,
        version,
        state: "unsupported",
        message: engine === "codex"
          ? "This integration requires Codex CLI 0.146.0 or later. Check your installed CLI version."
          : "This integration requires Claude Code 2.1.210 or later. Check your installed CLI version.",
        detail: formatProcessDetail(versionResult, version ? `version ${version}` : "no version detected"),
      }
    }
    const auth = await runEngineProcess({ executable, args: engine === "codex" ? ["login", "status"] : ["auth", "status", "--json"], cwd: tmpdir(), timeoutMs: 10_000 })
    if (engine === "codex") {
      const loggedIn = auth.code === 0 && /logged in using chatgpt/i.test(auth.stdout + auth.stderr)
      return {
        engine,
        version,
        state: loggedIn ? "ready" : "signed-out",
        message: loggedIn
          ? `${engineLabel(engine)} is signed in. Uses your plan's limits; selected context is sent to the provider.`
          : "Sign in with your subscription using codex login, then check again. API-key sessions are not used by this connection.",
        ...(loggedIn ? {} : { detail: formatProcessDetail(auth) }),
      }
    }
    const parsed = extractJsonObject(auth.stdout)
    const loggedIn = auth.code === 0 && parsed !== null && parsed.loggedIn === true && isSubscriptionAuthMethod(parsed.authMethod)
    if (loggedIn) {
      return {
        engine,
        version,
        state: "ready",
        message: `${engineLabel(engine)} is signed in. Uses your plan's limits; selected context is sent to the provider.`,
      }
    }
    const authSummary = parsed
      ? `loggedIn=${String(parsed.loggedIn)}, authMethod=${typeof parsed.authMethod === "string" && parsed.authMethod.trim() ? sanitizeDiagnostic(parsed.authMethod) : "none"}`
      : "could not parse JSON from claude auth status --json"
    return {
      engine,
      version,
      state: "signed-out",
      message: "Sign in with your subscription using claude auth login, then check again. API-key sessions are not used by this connection.",
      detail: formatProcessDetail(auth, authSummary),
    }
  } catch (error) {
    const rawDetail = error instanceof Error ? error.message : String(error)
    return {
      engine,
      state: "unavailable",
      message: `Could not check ${engineLabel(engine)}. Check the local installation and try again.`,
      detail: sanitizeDiagnostic(rawDetail) || "Status check failed.",
    }
  }
}

export async function localEngineStatus(engine: LocalEngine, options?: { fresh?: boolean }): Promise<EngineStatus> {
  const key = cacheKey(engine)
  const now = Date.now()
  if (!options?.fresh) {
    const cached = statusCache.get(key)
    if (cached && cached.expires > now) return { ...(await cached.pending) }
  }
  const pending = inspectLocalEngineStatus(engine).catch((error) => {
    if (statusCache.get(key)?.pending === pending) statusCache.delete(key)
    throw error
  })
  statusCache.set(key, { expires: now + STATUS_CACHE_TTL_MS, pending })
  return { ...(await pending) }
}
