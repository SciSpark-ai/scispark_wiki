import type { TopicGroupFn } from "../papers/node-search"
import { OPENALEX_FIELDS, canonicalAnchor } from "./openalex-fields"
import { OPENALEX_SUBFIELDS, openAlexSubfield } from "./openalex-subfields"

/**
 * A broad OpenAlex discipline (e.g. "Neuroscience") that a user's narrow,
 * hand-written interest label rolls up to. SP4 scopes the trending
 * leaderboard to these anchors instead of the literal interest labels, which
 * Tong found "too narrow / badly chosen" as direct search queries.
 */
export interface AnchorDiscipline {
  id: string
  label: string
  /** Optional subset of this field. Empty/omitted means the entire field. */
  subfieldIds?: string[]
}

/** Upper bound on how many anchor disciplines the leaderboard scopes to. */
export const MAX_ANCHORS = 3

/** Secondary-field ratio threshold when multiple free-text labels collapse into a single field. */
const SECONDARY_FIELD_MIN_RATIO = 0.3

/** Legacy identity helper for compatibility fixtures; no longer a valid scope. */
export function customAnchor(label: string): AnchorDiscipline {
  const cleaned = label.trim().replace(/\s+/g, " ")
  return { id: `custom:${encodeURIComponent(cleaned.normalize("NFKC").toLowerCase())}`, label: cleaned }
}

/** Validate all selections, including automatic ones, against the catalog. */
export function manualAnchorError(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null
  const anchors = "anchors" in raw ? raw.anchors : undefined
  const manual = "anchorsOverridden" in raw && raw.anchorsOverridden === true
  if (anchors === undefined && !manual) return null
  if (!Array.isArray(anchors) || (manual && !anchors.length) || anchors.length > MAX_ANCHORS) return `Choose 1–${MAX_ANCHORS} general fields from OpenAlex.`
  const ids = new Set<string>()
  for (const anchor of anchors) {
    const field = anchor && typeof anchor === "object" && typeof anchor.id === "string" ? canonicalAnchor(anchor.id) : undefined
    if (!field) return "Replace custom topics with official OpenAlex fields in Settings → Trending fields."
    if (ids.has(field.id)) return "Each general field must be different."
    ids.add(field.id)
    if (anchor.subfieldIds !== undefined) {
      if (!Array.isArray(anchor.subfieldIds)) return "Choose valid subfields within each general field."
      const children = new Set<string>()
      for (const id of anchor.subfieldIds) {
        const subfield = typeof id === "string" ? openAlexSubfield(id) : undefined
        if (!subfield || subfield.fieldId !== field.id) return "Choose subfields that belong to their selected general field."
        if (children.has(subfield.id)) return "Each subfield must be different."
        children.add(subfield.id)
      }
    }
  }
  return null
}

/**
 * The anchor's id as an OpenAlex `primary_topic.field.id` value, or undefined
 * when it isn't one.
 *
 * Both selected and derived anchors must resolve to the bundled catalog.
 * Unknown legacy IDs require user review, never fallback text scoping.
 */
export function openAlexFieldId(anchor: AnchorDiscipline): string | undefined {
  return canonicalAnchor(anchor.id)?.id
}

/**
 * Order-independent, normalized fingerprint of the interest labels used to
 * auto-derive anchors. Stored on non-overridden TrendingSettings so later
 * edits to Profile interests automatically trigger re-derivation instead of
 * staying permanently locked onto the first run's fields.
 */
export function interestsFingerprint(labels: readonly string[]): string {
  return [
    ...new Set(
      labels
        .map((label) => label.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " "))
        .filter(Boolean),
    ),
  ]
    .sort()
    .join("\u001f")
}

/**
 * True when stored auto-derived anchors no longer match the user's current
 * interest labels and should be re-derived. Never returns true for manual
 * (`anchorsOverridden: true`) selections.
 */
export function shouldRederiveAnchors(
  settings: {
    anchors: readonly AnchorDiscipline[]
    anchorsOverridden: boolean
    fields?: ReadonlyArray<{ label: string }>
    derivedFromFingerprint?: string
  } | null | undefined,
  currentLabels: readonly string[],
): boolean {
  if (!settings || settings.anchorsOverridden) return false
  const currentFp = interestsFingerprint(currentLabels)
  if (!currentFp) return false
  if (settings.anchors.length === 0) return true
  if (settings.derivedFromFingerprint !== undefined) {
    return settings.derivedFromFingerprint !== currentFp
  }
  // Legacy on-disk settings saved before `derivedFromFingerprint` existed:
  // if explicit `settings.fields` were stored alongside the anchors, treat
  // their fingerprint as the baseline so unchanged settings don't re-derive;
  // otherwise (e.g. legacy auto-derived anchors with empty `settings.fields`
  // coming from interests.md) allow one clean re-derivation to record a
  // fingerprint and unstick stale defaults.
  if (settings.fields && settings.fields.length > 0) {
    return interestsFingerprint(settings.fields.map((f) => f.label)) !== currentFp
  }
  return true
}

function normalizeCatalogText(raw: string): string {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
}

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

const DISCIPLINE_ALIASES: ReadonlyArray<readonly [string, string]> = [
  // English discipline names & high-signal domain aliases
  ["biology", "11"],
  ["biological sciences", "11"],
  ["life sciences", "11"],
  ["agriculture", "11"],
  ["molecular biology", "13"],
  ["cell biology", "13"],
  ["biochemistry", "13"],
  ["genetics", "13"],
  ["biophysics", "13"],
  ["biotechnology", "13"],
  ["medicine", "27"],
  ["clinical medicine", "27"],
  ["biomedicine", "27"],
  ["biomedical", "27"],
  ["oncology", "27"],
  ["cardiology", "27"],
  ["epidemiology", "27"],
  ["public health", "27"],
  ["psychiatry", "27"],
  ["neuroscience", "28"],
  ["neurobiology", "28"],
  ["psychology", "32"],
  ["cognitive psychology", "32"],
  ["clinical psychology", "32"],
  ["social psychology", "32"],
  ["economics", "20"],
  ["econometrics", "20"],
  ["macroeconomics", "20"],
  ["microeconomics", "20"],
  ["physics", "31"],
  ["astronomy", "31"],
  ["astrophysics", "31"],
  ["chemistry", "16"],
  ["mathematics", "26"],
  ["math", "26"],
  ["maths", "26"],
  ["statistics", "26"],
  ["computer science", "17"],
  ["engineering", "22"],
  ["chemical engineering", "15"],
  ["materials science", "25"],
  ["environmental science", "23"],
  ["ecology", "23"],
  ["climate science", "23"],
  ["earth sciences", "19"],
  ["geology", "19"],
  ["geophysics", "19"],
  ["oceanography", "19"],
  ["paleontology", "19"],
  ["immunology", "24"],
  ["microbiology", "24"],
  ["virology", "24"],
  ["parasitology", "24"],
  ["pharmacology", "30"],
  ["toxicology", "30"],
  ["pharmaceutics", "30"],
  ["social sciences", "33"],
  ["sociology", "33"],
  ["political science", "33"],
  ["anthropology", "33"],
  ["linguistics", "33"],
  ["humanities", "12"],
  ["philosophy", "12"],
  ["nursing", "29"],
  ["dentistry", "35"],
  ["veterinary", "34"],
  ["health professions", "36"],
  ["decision sciences", "18"],
  ["operations research", "18"],
  ["renewable energy", "21"],
  ["accounting", "14"],
  // Common CJK discipline names
  ["神经科学", "28"],
  ["脑科学", "28"],
  ["认知神经科学", "28"],
  ["生物学", "11"],
  ["生命科学", "11"],
  ["农业科学", "11"],
  ["植物学", "11"],
  ["动物学", "11"],
  ["分子生物学", "13"],
  ["细胞生物学", "13"],
  ["生物化学", "13"],
  ["遗传学", "13"],
  ["生物物理学", "13"],
  ["生物技术", "13"],
  ["医学", "27"],
  ["临床医学", "27"],
  ["生物医学", "27"],
  ["肿瘤学", "27"],
  ["流行病学", "27"],
  ["公共卫生", "27"],
  ["心理学", "32"],
  ["认知心理学", "32"],
  ["临床心理学", "32"],
  ["社会心理学", "32"],
  ["经济学", "20"],
  ["计量经济学", "20"],
  ["金融学", "20"],
  ["物理学", "31"],
  ["天文学", "31"],
  ["天体物理", "31"],
  ["凝聚态物理", "31"],
  ["化学", "16"],
  ["有机化学", "16"],
  ["无机化学", "16"],
  ["分析化学", "16"],
  ["物理化学", "16"],
  ["数学", "26"],
  ["应用数学", "26"],
  ["统计学", "26"],
  ["计算机科学", "17"],
  ["计算机", "17"],
  ["工程学", "22"],
  ["电子工程", "22"],
  ["机械工程", "22"],
  ["生物医学工程", "22"],
  ["化学工程", "15"],
  ["材料科学", "25"],
  ["材料学", "25"],
  ["环境科学", "23"],
  ["生态学", "23"],
  ["地球科学", "19"],
  ["地质学", "19"],
  ["地球物理", "19"],
  ["海洋学", "19"],
  ["大气科学", "19"],
  ["免疫学", "24"],
  ["微生物学", "24"],
  ["病毒学", "24"],
  ["药理学", "30"],
  ["毒理学", "30"],
  ["药学", "30"],
  ["社会科学", "33"],
  ["社会学", "33"],
  ["政治学", "33"],
  ["人类学", "33"],
  ["语言学", "33"],
  ["教育学", "33"],
  ["法学", "33"],
  ["人文学科", "12"],
  ["哲学", "12"],
  ["历史学", "12"],
  ["文学", "12"],
  ["商学", "14"],
  ["管理学", "14"],
  ["会计学", "14"],
  ["市场营销", "14"],
  ["护理学", "29"],
  ["口腔医学", "35"],
  ["牙科学", "35"],
  ["兽医学", "34"],
  ["能源", "21"],
  ["可再生能源", "21"],
  ["决策科学", "18"],
  ["运筹学", "18"],
]

const SKIP_CONTAINMENT_SUBFIELDS = new Set([
  "research and theory",
  "issues ethics and legal aspects",
  "life span and life course studies",
  "speech and hearing",
  "small animals",
  "family practice",
  "building and construction",
  "leadership and management",
  "safety research",
])

interface CatalogIndex {
  exactMap: Map<string, string>
  containmentEntries: Array<{ term: string; fieldId: string; isCjk: boolean }>
}

const CATALOG_INDEX: CatalogIndex = (() => {
  const exactMap = new Map<string, string>()
  const containmentMap = new Map<string, string>()

  const addExact = (raw: string, fieldId: string) => {
    const key = normalizeCatalogText(raw)
    if (key && !exactMap.has(key)) exactMap.set(key, fieldId)
  }
  const addContainment = (raw: string, fieldId: string) => {
    const key = normalizeCatalogText(raw)
    if (key && !containmentMap.has(key)) containmentMap.set(key, fieldId)
  }

  // 1. Official 26 OpenAlex field labels + comma/`and`-separated segments
  for (const field of OPENALEX_FIELDS) {
    addExact(field.label, field.id)
    addContainment(field.label, field.id)
    for (const part of field.label.split(/,|\band\b/i)) {
      const normalized = normalizeCatalogText(part)
      if (!normalized || normalized.length < 4) continue
      addExact(normalized, field.id)
    }
  }

  // 2. Explicit domain & CJK aliases
  for (const [alias, numericId] of DISCIPLINE_ALIASES) {
    const field = canonicalAnchor(numericId)
    if (!field) continue
    addExact(alias, field.id)
    addContainment(alias, field.id)
  }

  // 3. Official 252 OpenAlex subfields (skipping ambiguous cross-field labels)
  const subfieldParents = new Map<string, Set<string>>()
  for (const sf of OPENALEX_SUBFIELDS) {
    const key = normalizeCatalogText(sf.label)
    if (!key) continue
    const parents = subfieldParents.get(key) ?? new Set<string>()
    parents.add(sf.fieldId)
    subfieldParents.set(key, parents)
  }
  for (const sf of OPENALEX_SUBFIELDS) {
    const key = normalizeCatalogText(sf.label)
    if (!key) continue
    const parents = subfieldParents.get(key)
    if (!parents || parents.size !== 1) continue
    addExact(key, sf.fieldId)
    // Only allow multi-word, specific subfields for phrase containment so
    // generic single words ("aging", "history", "software", "health") don't
    // hijack unrelated free-text interests.
    if (key.includes(" ") && !key.startsWith("general ") && !SKIP_CONTAINMENT_SUBFIELDS.has(key)) {
      addContainment(key, sf.fieldId)
    }
  }

  // Sort containment terms longest-first so specific terms ("molecular biology",
  // "chemical engineering") match and consume their span before broader terms
  // ("biology", "engineering").
  const containmentEntries = [...containmentMap.entries()]
    .map(([term, fieldId]) => ({ term, fieldId, isCjk: CJK_RE.test(term) }))
    .sort((a, b) => b.term.length - a.term.length)

  return { exactMap, containmentEntries }
})()

/**
 * Matches a user interest label directly against the bundled 26 OpenAlex
 * fields, 252 subfields, and common discipline names (including CJK). Returns
 * canonical `AnchorDiscipline` matches without hitting the network, or `[]`
 * when the label is too narrow/free-text and needs OpenAlex `fieldGroupFn`.
 */
export function matchCatalogFields(label: string): AnchorDiscipline[] {
  const normalized = normalizeCatalogText(label)
  if (!normalized) return []

  const exactId = CATALOG_INDEX.exactMap.get(normalized)
  if (exactId) {
    const field = canonicalAnchor(exactId)
    return field ? [field] : []
  }

  // Containment pass: scan longest terms first and mask matched spans so a
  // compound discipline ("molecular biology", "chemical engineering") isn't
  // also double-counted as its shorter suffix ("biology", "engineering").
  let remaining = ` ${normalized} `
  const matchedIds: string[] = []
  const seen = new Set<string>()

  for (const { term, fieldId, isCjk } of CATALOG_INDEX.containmentEntries) {
    const needle = isCjk ? term : ` ${term} `
    if (!remaining.includes(needle)) continue
    remaining = remaining.split(needle).join(isCjk ? " " : "  ")
    if (!seen.has(fieldId)) {
      seen.add(fieldId)
      matchedIds.push(fieldId)
    }
  }

  return matchedIds.flatMap((id) => {
    const field = canonicalAnchor(id)
    return field ? [field] : []
  })
}

/**
 * Rolls a user's narrow interest labels up to their broad parent disciplines:
 *
 * 1. Labels matching the bundled OpenAlex field/subfield catalog (or common
 *    discipline names, including CJK) resolve directly without risking a broad
 *    Computer Science corpus swallowing them.
 * 2. Remaining free-text labels query `fieldGroupFn` and take each label's
 *    modal (highest-count) canonical field, summing counts per field id across
 *    labels so distinct fields are preserved up to `MAX_ANCHORS`.
 * 3. If the user listed multiple distinct labels yet every label collapsed
 *    into a single broad field (e.g. CS swallowing interdisciplinary "AI + X"
 *    topics), strong secondary fields (>= 30% of that label's top count) are
 *    also surfaced up to `MAX_ANCHORS`.
 *
 * A label whose lookup throws or returns no entries contributes nothing and
 * never fails the whole derivation — only every label failing yields `[]`,
 * which is the caller's cue to ask the user to choose official fields.
 */
export async function deriveAnchorDisciplines(
  labels: string[],
  fieldGroupFn: TopicGroupFn,
  window: { fromDate: string; toDate: string },
): Promise<AnchorDiscipline[]> {
  const uniqueLabels: string[] = []
  const seenLabels = new Set<string>()
  for (const raw of labels) {
    const trimmed = raw.trim()
    const key = trimmed.normalize("NFKC").toLowerCase()
    if (!trimmed || seenLabels.has(key)) continue
    seenLabels.add(key)
    uniqueLabels.push(trimmed)
  }
  if (uniqueLabels.length === 0) return []

  const totals = new Map<string, { label: string; directHits: number; count: number }>()
  const addField = (field: AnchorDiscipline, delta: { directHits?: number; count?: number }) => {
    const existing = totals.get(field.id)
    if (existing) {
      existing.directHits += delta.directHits ?? 0
      existing.count += delta.count ?? 0
    } else {
      totals.set(field.id, {
        label: field.label,
        directHits: delta.directHits ?? 0,
        count: delta.count ?? 0,
      })
    }
  }

  const networkLabels: string[] = []
  for (const label of uniqueLabels) {
    const direct = matchCatalogFields(label)
    if (direct.length > 0) {
      for (const field of direct) {
        addField(field, { directHits: 1 })
      }
    } else {
      networkLabels.push(label)
    }
  }

  const groupResults = await Promise.all(
    networkLabels.map(async (label) => {
      try {
        const entries = (await fieldGroupFn({ query: label, fromDate: window.fromDate, toDate: window.toDate }))
          .flatMap((entry) => {
            const field = canonicalAnchor(entry.key)
            return field ? [{ key: field.id, label: field.label, count: entry.count }] : []
          })
          .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
        return entries
      } catch {
        return []
      }
    }),
  )

  for (const entries of groupResults) {
    if (entries.length === 0) continue
    const top = entries[0]
    addField({ id: top.key, label: top.label }, { count: top.count })
  }

  // Multi-topic collapse guard: when the user explicitly provided multiple
  // distinct labels but all of them collapsed into a single field (commonly
  // Computer Science absorbing interdisciplinary "AI + X" queries), promote
  // strong secondary fields (>= 30% of that label's top count).
  if (uniqueLabels.length > 1 && totals.size === 1) {
    const [onlyId] = totals.keys()
    const secondary = new Map<string, { label: string; count: number }>()
    for (const entries of groupResults) {
      if (entries.length < 2) continue
      const topCount = entries[0].count
      if (topCount <= 0) continue
      for (const entry of entries.slice(1)) {
        if (entry.key === onlyId) continue
        if (entry.count < topCount * SECONDARY_FIELD_MIN_RATIO) continue
        const existing = secondary.get(entry.key)
        if (existing) {
          existing.count += entry.count
        } else {
          secondary.set(entry.key, { label: entry.label, count: entry.count })
        }
      }
    }
    const promoted = [...secondary.entries()]
      .sort(([, a], [, b]) => b.count - a.count || a.label.localeCompare(b.label))
      .slice(0, MAX_ANCHORS - 1)
    for (const [id, info] of promoted) {
      addField({ id, label: info.label }, { count: info.count })
    }
  }

  return [...totals.entries()]
    .sort(([, a], [, b]) => b.directHits - a.directHits || b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, MAX_ANCHORS)
    .flatMap(([id]) => {
      const field = canonicalAnchor(id)
      return field ? [field] : []
    })
}
