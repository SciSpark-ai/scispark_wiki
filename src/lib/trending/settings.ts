import type { VaultStorage } from "../vault/storage"
import { withSettingsWrite, readSettingsFile } from "../vault/settings-write"
import type { TrackedField } from "./fields"
import { MAX_TRACKED_FIELDS } from "./fields"
import type { AnchorDiscipline } from "./anchors"
import { MAX_ANCHORS, manualAnchorError } from "./anchors"
import { canonicalAnchor } from "./openalex-fields"
import { openAlexSubfield } from "./openalex-subfields"

/**
 * Trending settings — stored under a top-level "trending" key in
 * `.scispark/settings.json`, a sibling of the "llm"/"companion" keys. Mirrors
 * src/lib/companion/settings.ts: reading tolerates a missing file/section,
 * saving never clobbers sibling keys, and writes are serialized per storage.
 */

export type Cadence = "daily" | "weekly"

export interface TrendingSettings {
  fields: TrackedField[]
  cadence: Cadence
  /** Derived (or user-set) broad anchor disciplines the leaderboard scopes
   * to. `[]` means not yet derived. */
  anchors: AnchorDiscipline[]
  /** Manual fields are authoritative. An empty manual list must be repaired,
   * never silently auto-derived. */
  anchorsOverridden: boolean
  /**
   * Normalized fingerprint of the interest labels used to auto-derive `anchors`
   * when `anchorsOverridden` is false. Allows automatic re-derivation when the
   * user's Profile interests later change. Omitted for manual selections.
   */
  derivedFromFingerprint?: string
}

export const DEFAULT_TRENDING_SETTINGS: TrendingSettings = {
  fields: [],
  cadence: "weekly",
  anchors: [],
  anchorsOverridden: false,
}

const CADENCE_VALUES: readonly Cadence[] = ["daily", "weekly"]

function isCadence(v: unknown): v is Cadence {
  return typeof v === "string" && (CADENCE_VALUES as readonly string[]).includes(v)
}

function isTrackedField(v: unknown): v is TrackedField {
  return (
    v !== null &&
    typeof v === "object" &&
    typeof (v as TrackedField).slug === "string" &&
    typeof (v as TrackedField).label === "string" &&
    (v as TrackedField).slug.length > 0 &&
    (v as TrackedField).label.length > 0
  )
}

function isAnchor(v: unknown): v is AnchorDiscipline {
  return (
    v !== null &&
    typeof v === "object" &&
    typeof (v as AnchorDiscipline).id === "string" &&
    typeof (v as AnchorDiscipline).label === "string" &&
    (v as AnchorDiscipline).id.length > 0 &&
    (v as AnchorDiscipline).label.length > 0
  )
}

/**
 * Dedupes fields by slug, keeping the first occurrence. Two labels that
 * slugify identically (e.g. "NLP" and "nlp") would otherwise both persist,
 * doubling strong-tier LLM spend per refresh and producing duplicate React
 * keys in the dashboard. Applied centrally (save + load) so no caller —
 * present or future — can reintroduce the bug.
 */
function dedupeFieldsBySlug(fields: TrackedField[]): TrackedField[] {
  const seen = new Set<string>()
  const out: TrackedField[] = []
  for (const f of fields) {
    if (seen.has(f.slug)) continue
    seen.add(f.slug)
    out.push(f)
  }
  return out
}

/**
 * Validates a raw `trending` section (from the settings file or an API
 * payload) into a full TrendingSettings, falling back to defaults for any
 * missing/invalid field. Pure — no storage — so it's shared by the
 * storage-backed loader below and the `/api/settings` route (which validates
 * client-supplied trending patches with the exact same rules, including the
 * dedupe-by-slug guard).
 */
export function normalizeTrendingSettings(raw: unknown): TrendingSettings {
  const t = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const fields = Array.isArray(t.fields)
    ? dedupeFieldsBySlug(t.fields.filter(isTrackedField) as TrackedField[]).slice(0, MAX_TRACKED_FIELDS)
    : DEFAULT_TRENDING_SETTINGS.fields
  const anchors = Array.isArray(t.anchors)
    ? t.anchors.flatMap((anchor: unknown) => {
      if (anchor && typeof anchor === "object" && "id" in anchor && typeof anchor.id === "string") {
        const canonical = canonicalAnchor(anchor.id)
        if (canonical) {
          if (!("subfieldIds" in anchor) || anchor.subfieldIds === undefined) return [canonical]
          // Preserve invalid stored selections for validation/user repair. Dropping
          // them would silently broaden a restricted field to its entire corpus.
          const subfieldIds = Array.isArray(anchor.subfieldIds)
            ? anchor.subfieldIds.map((id: unknown) => typeof id === "string" ? openAlexSubfield(id)?.id ?? id : id)
            : anchor.subfieldIds
          return [{ ...canonical, subfieldIds: subfieldIds as string[] }]
        }
      }
      return isAnchor(anchor) ? [anchor as AnchorDiscipline] : []
    }).slice(0, MAX_ANCHORS)
    : DEFAULT_TRENDING_SETTINGS.anchors
  const anchorsOverridden = typeof t.anchorsOverridden === "boolean" ? t.anchorsOverridden : DEFAULT_TRENDING_SETTINGS.anchorsOverridden
  const derivedFromFingerprint =
    !anchorsOverridden && typeof t.derivedFromFingerprint === "string" && t.derivedFromFingerprint.trim().length > 0
      ? t.derivedFromFingerprint
      : undefined
  return {
    fields,
    cadence: isCadence(t.cadence) ? t.cadence : DEFAULT_TRENDING_SETTINGS.cadence,
    anchors,
    anchorsOverridden,
    ...(derivedFromFingerprint ? { derivedFromFingerprint } : {}),
  }
}

export async function loadTrendingSettings(storage: VaultStorage): Promise<TrendingSettings> {
  const file = await readSettingsFile(storage)
  return normalizeTrendingSettings(file.trending)
}

export async function saveTrendingSettings(storage: VaultStorage, settings: TrendingSettings): Promise<void> {
  const error = manualAnchorError(settings)
  if (error) throw new Error(error)
  await withSettingsWrite(storage, (file) => ({
    ...file,
    trending: normalizeTrendingSettings(settings),
  }))
}

/**
 * Patches ONLY the `anchors` (and `derivedFromFingerprint`) keys, re-reading
 * the current trending section INSIDE the settings write-lock. The board
 * orchestrator derives anchors from network calls that take seconds; a
 * snapshot-then-write would silently revert a cadence/fields edit the user made
 * in that window (the same lost-update class M12 closed for the `llm` section).
 * A manual edit always wins over a late derivation, while a newer fingerprint
 * is allowed to update previously auto-derived anchors. Returns the
 * authoritative scope.
 */
export async function saveDerivedAnchors(
  storage: VaultStorage,
  anchors: AnchorDiscipline[],
  derivedFromFingerprint?: string,
): Promise<AnchorDiscipline[]> {
  let result: AnchorDiscipline[] = []
  await withSettingsWrite(storage, (file) => {
    const current = normalizeTrendingSettings(file.trending)
    if (current.anchorsOverridden) {
      const error = manualAnchorError(current)
      if (error) throw new Error(error)
      result = current.anchors
      return file
    }
    const alreadyDerivedForSameInput =
      current.anchors.length > 0 &&
      (derivedFromFingerprint === undefined || current.derivedFromFingerprint === derivedFromFingerprint)
    if (alreadyDerivedForSameInput) {
      const error = manualAnchorError(current)
      if (error) throw new Error(error)
      result = current.anchors
      return file
    }
    result = anchors.slice(0, MAX_ANCHORS)
    const next: TrendingSettings = { ...current, anchors: result }
    if (derivedFromFingerprint) {
      next.derivedFromFingerprint = derivedFromFingerprint
    } else {
      delete next.derivedFromFingerprint
    }
    return { ...file, trending: next }
  })
  return result
}
