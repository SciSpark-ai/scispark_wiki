import { EngineSettingsSchema, type EngineSettings } from "@/lib/engines/contracts"
import { getServerVault } from "@/lib/server/vault"
import type { VaultStorage } from "@/lib/vault/storage"
import { loadSettings, DEFAULT_SETTINGS, type LLMSettings } from "@/lib/llm/settings"
import {
  loadCompanionSettings,
  normalizeCompanionSettings,
  type CompanionSettings,
} from "@/lib/companion/settings"
import {
  loadTrendingSettings,
  normalizeTrendingSettings,
  type TrendingSettings,
} from "@/lib/trending/settings"
import { normalizeUiSettings, type UiSettings } from "@/lib/ui/settings"
import { withSettingsWrite } from "@/lib/vault/settings-write"
import type { ProviderId, Tier } from "@/lib/llm/types"
import { manualAnchorError } from "@/lib/trending/anchors"

const SETTINGS_PATH = ".scispark/settings.json"

type BaseUrlProvider = "openai" | "openrouter"

const VALID_PROVIDERS = new Set<string>(["anthropic", "openai", "google", "openrouter"])
const VALID_TIERS = new Set<string>(["fast", "strong"])
const VALID_BASE_URL_PROVIDERS = new Set<string>(["openai", "openrouter"])
const VALID_PATCH_FIELDS = new Set<string>(["engines", "keys", "tierModels", "dailyBudgetUsd", "baseUrls"])

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])
const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "metadata",
])
const DEFAULT_PROVIDER_ORIGINS: Record<BaseUrlProvider, string> = {
  openai: "https://api.openai.com",
  openrouter: "https://openrouter.ai",
}

class SettingsValidationError extends Error {}

interface ValidatedLlmPatch {
  engines?: EngineSettings
  keys?: Partial<Record<ProviderId, string>>
  tierModels?: Partial<Record<Tier, Partial<{ provider: ProviderId; model: string }>>>
  dailyBudgetUsd?: number
  baseUrls?: Partial<Record<BaseUrlProvider, string>>
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!match) return null
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] as [
    number,
    number,
    number,
    number,
  ]
  if (octets.some((n) => n > 255)) return null
  return octets
}

function isBlockedIpv4(a: number, b: number): boolean {
  if (a === 0) return true // 0.0.0.0/8 unspecified
  if (a === 10) return true // 10.0.0.0/8 RFC1918 private
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT / cloud metadata
  if (a === 127) return true // non-127.0.0.1 loopback or IPv4-mapped loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local / cloud IMDS
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 RFC1918 private
  if (a === 192 && b === 168) return true // 192.168.0.0/16 RFC1918 private
  if (a >= 224) return true // multicast & reserved
  return false
}

function isBlockedBaseUrlHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, "")
  // Allow explicit loopback for local OpenAI-compatible servers (Ollama, vLLM, E2E mock).
  if (LOOPBACK_HOSTS.has(lower)) return false
  if (BLOCKED_METADATA_HOSTS.has(lower)) return true

  const ipv4 = parseIpv4(lower)
  if (ipv4) return isBlockedIpv4(ipv4[0], ipv4[1])

  if (lower.startsWith("[") && lower.endsWith("]")) {
    const inner = lower.slice(1, -1)
    if (inner === "::" || /^[0:]+$/.test(inner)) return true
    const mappedHex = /^::ffff:(?:0:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(inner)
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16)
      return isBlockedIpv4((hi >> 8) & 0xff, hi & 0xff)
    }
    const mappedDot = /^::ffff:(?:0:)?(\d+\.\d+\.\d+\.\d+)$/.exec(inner)
    if (mappedDot) {
      const mapped = parseIpv4(mappedDot[1])
      return mapped ? isBlockedIpv4(mapped[0], mapped[1]) : true
    }
    if (inner.startsWith("64:ff9b:")) return true
    const firstGroup = inner.split(":")[0] ?? ""
    if (/^(?:fc|fd)[0-9a-f]{2}$/.test(firstGroup)) return true // unique local fc00::/7
    if (/^fe[89ab][0-9a-f]$/.test(firstGroup)) return true // link-local fe80::/10
    if (/^ff[0-9a-f]{2}$/.test(firstGroup)) return true // multicast ff00::/8
  }

  return false
}

function validateBaseUrl(raw: string): string | null {
  if (raw !== raw.trim()) return "baseUrls entries must not have leading or trailing whitespace"
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return "baseUrls entries must be valid http or https URLs"
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "baseUrls entries must use http or https"
  }
  if (parsed.username || parsed.password) {
    return "baseUrls entries must not contain credentials"
  }
  if (!parsed.hostname || isBlockedBaseUrlHost(parsed.hostname)) {
    return "baseUrls host is not allowed"
  }
  return null
}

function originOf(raw: string | undefined, fallbackOrigin: string): string | null {
  if (!raw) return fallbackOrigin
  try {
    return new URL(raw).origin
  } catch {
    return null
  }
}

function validateLlmPatch(raw: Record<string, unknown>): { ok: true; patch: ValidatedLlmPatch } | { ok: false; error: string } {
  for (const key of Object.keys(raw)) {
    if (!VALID_PATCH_FIELDS.has(key)) {
      return { ok: false, error: `Unknown field in patch: ${key}` }
    }
  }

  const patch: ValidatedLlmPatch = {}

  if (raw.engines !== undefined) {
    const parsed = EngineSettingsSchema.safeParse(raw.engines)
    if (!parsed.success) return { ok: false, error: "Invalid engine settings" }
    patch.engines = parsed.data
  }

  if (raw.dailyBudgetUsd !== undefined) {
    if (typeof raw.dailyBudgetUsd !== "number" || !Number.isFinite(raw.dailyBudgetUsd) || raw.dailyBudgetUsd < 0) {
      return { ok: false, error: "dailyBudgetUsd must be a finite nonnegative number" }
    }
    patch.dailyBudgetUsd = raw.dailyBudgetUsd
  }

  if (raw.keys !== undefined) {
    if (!isPlainObject(raw.keys)) {
      return { ok: false, error: "patch.keys must be an object" }
    }
    const keys: Partial<Record<ProviderId, string>> = {}
    for (const [provider, value] of Object.entries(raw.keys)) {
      if (!VALID_PROVIDERS.has(provider)) {
        return { ok: false, error: `Invalid provider in patch.keys: ${provider}` }
      }
      if (value === undefined) continue
      if (typeof value !== "string") {
        return { ok: false, error: `patch.keys.${provider} must be a string` }
      }
      keys[provider as ProviderId] = value
    }
    patch.keys = keys
  }

  if (raw.tierModels !== undefined) {
    if (!isPlainObject(raw.tierModels)) {
      return { ok: false, error: "patch.tierModels must be an object" }
    }
    const tierModels: Partial<Record<Tier, Partial<{ provider: ProviderId; model: string }>>> = {}
    for (const [tier, entry] of Object.entries(raw.tierModels)) {
      if (!VALID_TIERS.has(tier)) {
        return { ok: false, error: `Invalid tier in patch.tierModels: ${tier}` }
      }
      if (entry === undefined) continue
      if (!isPlainObject(entry)) {
        return { ok: false, error: `patch.tierModels.${tier} must be an object` }
      }
      const cleanEntry: Partial<{ provider: ProviderId; model: string }> = {}
      for (const [field, value] of Object.entries(entry)) {
        if (field === "provider") {
          if (value === undefined) continue
          if (typeof value !== "string" || !VALID_PROVIDERS.has(value)) {
            return { ok: false, error: `Invalid provider in patch.tierModels.${tier}` }
          }
          cleanEntry.provider = value as ProviderId
        } else if (field === "model") {
          if (value === undefined) continue
          if (typeof value !== "string" || value.trim().length === 0) {
            return { ok: false, error: `patch.tierModels.${tier}.model must be a non-empty string` }
          }
          cleanEntry.model = value
        } else {
          return { ok: false, error: `Unknown field in patch.tierModels.${tier}: ${field}` }
        }
      }
      tierModels[tier as Tier] = cleanEntry
    }
    patch.tierModels = tierModels
  }

  if (raw.baseUrls !== undefined) {
    if (!isPlainObject(raw.baseUrls)) {
      return { ok: false, error: "patch.baseUrls must be an object" }
    }
    const baseUrls: Partial<Record<BaseUrlProvider, string>> = {}
    for (const [provider, value] of Object.entries(raw.baseUrls)) {
      if (!VALID_BASE_URL_PROVIDERS.has(provider)) {
        return { ok: false, error: `Invalid provider in patch.baseUrls: ${provider}` }
      }
      if (value === undefined) continue
      if (typeof value !== "string") {
        return { ok: false, error: `patch.baseUrls.${provider} must be a string` }
      }
      if (value !== "") {
        const urlError = validateBaseUrl(value)
        if (urlError) return { ok: false, error: urlError }
      }
      baseUrls[provider as BaseUrlProvider] = value
    }
    patch.baseUrls = baseUrls
  }

  return { ok: true, patch }
}

/**
 * `.scispark/settings.json` is server-only (M11 Task 4): the generic
 * `/api/vault/file` route 403s that path, so this route is the ONE surface a
 * browser has for every settings sub-object living in that file.
 *
 * - `llm` keys are secret — GET returns a redacted view (`{present: true}` per
 *   configured provider instead of the key string); PUT accepts a *patch* —
 *   a value replaces the stored key, `""` deletes it, an omitted provider is
 *   left untouched (the browser never needs to resend a key it never saw).
 * - `companion` (name + chattiness) and `trending` (tracked fields + cadence)
 *   are NOT secret — GET returns them in full and PUT replaces the whole
 *   sub-object (matching `saveCompanionSettings`/`saveTrendingSettings`
 *   semantics). They ride on this route because the vault-file route can't
 *   reach the file (M12 follow-up: the 403 lockdown had orphaned every non-LLM
 *   settings surface that used to read/write settings.json via the browser's
 *   RemoteVaultStorage).
 */

export type RedactedKeys = Partial<Record<ProviderId, { present: true }>>

export interface RedactedSettings {
  engines?: LLMSettings["engines"]
  keys: RedactedKeys
  tierModels: LLMSettings["tierModels"]
  dailyBudgetUsd: number
  baseUrls?: LLMSettings["baseUrls"]
}

/** Shared shape returned by both GET and PUT: the redacted LLM view plus the
 * (non-secret) companion, trending, and ui sub-objects in full. */
export interface SettingsResponse {
  settings: RedactedSettings
  companion: CompanionSettings
  trending: TrendingSettings
  ui: UiSettings
}

/**
 * Reads the raw `ui` sub-object directly. Unlike llm/companion/trending, `ui`
 * has no dedicated storage-backed loader — src/lib/ui/settings.ts is kept
 * deliberately pure (normalize only) so the whole module stays safe to import
 * from client code with no browser-purity ban needed. This route is the only
 * server-side consumer, so it does its own single-key raw read.
 */
async function readRawUi(storage: VaultStorage): Promise<unknown> {
  const raw = await storage.read(SETTINGS_PATH)
  if (raw == null) return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>).ui : undefined
  } catch {
    return undefined
  }
}

function redact(settings: LLMSettings): RedactedSettings {
  const keys: RedactedKeys = {}
  for (const [provider, key] of Object.entries(settings.keys)) {
    if (key) keys[provider as ProviderId] = { present: true }
  }
  return {
    keys,
    ...(settings.engines ? { engines: settings.engines } : {}),
    tierModels: settings.tierModels,
    dailyBudgetUsd: settings.dailyBudgetUsd,
    ...(settings.baseUrls ? { baseUrls: settings.baseUrls } : {}),
  }
}

/** Merges a patch of string values into a current record, where `""` deletes
 * the entry and an omitted key leaves the current entry untouched. */
function mergeDeletable<K extends string>(
  current: Partial<Record<K, string>>,
  patch: Partial<Record<K, string>>,
): Partial<Record<K, string>> {
  const next = { ...current }
  for (const [k, value] of Object.entries(patch) as [K, string | undefined][]) {
    if (value === "") delete next[k]
    else if (typeof value === "string") next[k] = value
  }
  return next
}

export async function GET(): Promise<Response> {
  try {
    const storage = await getServerVault()
    const [settings, companion, trending, uiRaw] = await Promise.all([
      loadSettings(storage),
      loadCompanionSettings(storage),
      loadTrendingSettings(storage),
      readRawUi(storage),
    ])
    const body: SettingsResponse = {
      settings: redact(settings),
      companion,
      trending,
      ui: normalizeUiSettings(uiRaw),
    }
    return Response.json(body, { status: 200 })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return Response.json({ error: message }, { status: 500 })
  }
}

export async function PUT(req: Request): Promise<Response> {
  let payload: unknown
  try {
    payload = await req.json()
  } catch {
    return Response.json({ error: "invalid JSON body" }, { status: 400 })
  }

  if (!isPlainObject(payload)) {
    return Response.json({ error: "body must be an object" }, { status: 400 })
  }
  const body = payload as { patch?: unknown; companion?: unknown; trending?: unknown; ui?: unknown }

  const hasPatch = "patch" in body
  const hasCompanion = "companion" in body
  const hasTrending = "trending" in body
  const hasUi = "ui" in body
  // A PUT must touch at least one sub-object. `patch` is the LLM partial
  // (kept for back-compat with the debug page's combined save); `companion`,
  // `trending`, and `ui` are full-object replacements.
  if (!hasPatch && !hasCompanion && !hasTrending && !hasUi) {
    return Response.json({ error: "at least one of patch, companion, trending, ui is required" }, { status: 400 })
  }

  let p: ValidatedLlmPatch = {}
  if (hasPatch) {
    if (!isPlainObject(body.patch)) {
      return Response.json({ error: "patch must be an object" }, { status: 400 })
    }
    const validated = validateLlmPatch(body.patch)
    if (!validated.ok) return Response.json({ error: validated.error }, { status: 400 })
    p = validated.patch
  }
  if (hasCompanion && !isPlainObject(body.companion)) {
    return Response.json({ error: "companion must be an object" }, { status: 400 })
  }
  if (hasTrending && !isPlainObject(body.trending)) {
    return Response.json({ error: "trending must be an object" }, { status: 400 })
  }
  const topicError = hasTrending ? manualAnchorError(body.trending) : null
  if (topicError) return Response.json({ error: topicError }, { status: 400 })
  if (hasUi && !isPlainObject(body.ui)) {
    return Response.json({ error: "ui must be an object" }, { status: 400 })
  }

  try {
    const storage = await getServerVault()

    // Read, merge, and write for ALL sub-objects happen inside a single
    // withSettingsWrite critical section — reading first and saving separately
    // (M11) left a gap where a concurrent settings save could interleave
    // between this route's read and write, losing an update. Each sub-object is
    // touched only when present in the body, so an llm-only save leaves
    // companion/trending verbatim (and vice versa).
    let nextLlm: LLMSettings = DEFAULT_SETTINGS
    let nextCompanion: CompanionSettings = normalizeCompanionSettings(undefined)
    let nextTrending: TrendingSettings = normalizeTrendingSettings(undefined)
    let nextUi: UiSettings = normalizeUiSettings(undefined)
    await withSettingsWrite(storage, (file) => {
      const llmRaw = (isPlainObject(file.llm) ? file.llm : {}) as Partial<LLMSettings>
      const current: LLMSettings = {
        ...(llmRaw.engines ? { engines: EngineSettingsSchema.parse(llmRaw.engines) } : {}),
        keys: { ...DEFAULT_SETTINGS.keys, ...(llmRaw.keys ?? {}) },
        tierModels: {
          fast: { ...DEFAULT_SETTINGS.tierModels.fast, ...(llmRaw.tierModels?.fast ?? {}) },
          strong: { ...DEFAULT_SETTINGS.tierModels.strong, ...(llmRaw.tierModels?.strong ?? {}) },
        },
        dailyBudgetUsd: llmRaw.dailyBudgetUsd ?? DEFAULT_SETTINGS.dailyBudgetUsd,
        ...(llmRaw.baseUrls ? { baseUrls: { ...llmRaw.baseUrls } } : {}),
      }

      // Never allow silently redirecting an already-stored redacted API key to a
      // different custom base URL origin without supplying/clearing the key in the
      // same patch; otherwise a caller could exfiltrate a stored key to an attacker host.
      if (hasPatch && p.baseUrls) {
        for (const provider of ["openai", "openrouter"] as const) {
          const nextUrl = p.baseUrls[provider]
          if (!nextUrl) continue
          const hasStoredKey = Boolean(current.keys[provider])
          const keySuppliedInPatch =
            p.keys !== undefined &&
            Object.prototype.hasOwnProperty.call(p.keys, provider) &&
            p.keys[provider] !== undefined
          if (!hasStoredKey || keySuppliedInPatch) continue
          const currentOrigin = originOf(current.baseUrls?.[provider], DEFAULT_PROVIDER_ORIGINS[provider])
          const nextOrigin = new URL(nextUrl).origin
          if (currentOrigin !== nextOrigin) {
            throw new SettingsValidationError(
              `Cannot redirect a stored ${provider} API key to a different base URL without supplying keys.${provider} in the same request`,
            )
          }
        }
      }

      const merged: LLMSettings = {
        ...(p.engines ?? current.engines ? { engines: p.engines ?? current.engines } : {}),
        keys: p.keys ? mergeDeletable(current.keys, p.keys) : current.keys,
        tierModels: {
          fast: { ...current.tierModels.fast, ...(p.tierModels?.fast ?? {}) },
          strong: { ...current.tierModels.strong, ...(p.tierModels?.strong ?? {}) },
        },
        dailyBudgetUsd: p.dailyBudgetUsd ?? current.dailyBudgetUsd,
      }

      const mergedBaseUrls = p.baseUrls
        ? mergeDeletable(current.baseUrls ?? {}, p.baseUrls)
        : current.baseUrls
      if (mergedBaseUrls && Object.keys(mergedBaseUrls).length > 0) {
        merged.baseUrls = mergedBaseUrls
      }

      // Response reflects the resulting full state: a patched sub-object's new
      // value, or the (validated) existing value when this PUT didn't touch it.
      nextLlm = hasPatch ? merged : current
      nextCompanion = hasCompanion
        ? normalizeCompanionSettings(body.companion)
        : normalizeCompanionSettings(file.companion)
      nextTrending = hasTrending
        ? normalizeTrendingSettings(body.trending)
        : normalizeTrendingSettings(file.trending)
      nextUi = hasUi ? normalizeUiSettings(body.ui) : normalizeUiSettings(file.ui)

      const out = { ...file }
      if (hasPatch) out.llm = merged
      if (hasCompanion) out.companion = nextCompanion
      if (hasTrending) out.trending = nextTrending
      if (hasUi) out.ui = nextUi
      return out
    })

    const res: SettingsResponse = {
      settings: redact(nextLlm),
      companion: nextCompanion,
      trending: nextTrending,
      ui: nextUi,
    }
    return Response.json(res, { status: 200 })
  } catch (err) {
    if (err instanceof SettingsValidationError) {
      return Response.json({ error: err.message }, { status: 400 })
    }
    const message = err instanceof Error ? err.message : String(err)
    return Response.json({ error: message }, { status: 500 })
  }
}
