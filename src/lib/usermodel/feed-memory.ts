import type { FeedbackEntry, PreferenceFacet, RecommendationPreferences } from "../recommendation/contract"

export interface FeedbackPreference {
  facet: PreferenceFacet
  effect: "boost" | "reduce" | "freshness" | "interpret_note"
  scope: "related_papers"
  horizon: "current"
}

/** Structured policy derived from the user's reason, never from a model guess.
 * The paper snapshot and verbatim note remain the evidence for its actual value.
 * No duplicate preference file: Undo/reset takes effect on the next read. */
export function feedbackPreference(reason: FeedbackEntry["reason"]): FeedbackPreference | null {
  const policy = {
    more_like_this: { facet: "example", effect: "boost" },
    less_like_this: { facet: "example", effect: "reduce" },
    not_my_topic: { facet: "topic", effect: "reduce" },
    wrong_method: { facet: "approach", effect: "reduce" },
    too_old: { facet: "recency", effect: "freshness" },
    other: { facet: "custom", effect: "interpret_note" },
  } as const
  if (reason === "dismiss" || reason === "already_know") return null
  return { ...policy[reason], scope: "related_papers", horizon: "current" }
}

export interface FeedPreferenceMemory {
  paperKey: string; title: string; abstract: string; topics: string[]
  reason: FeedbackEntry["reason"]; note: string; guidance: string; at: string
  preference: FeedbackPreference
  /** Origin of this memory: explicit Sparky vote/note or implicit saved/read library signal. */
  source?: "feedback" | "library"
}

export interface SavedLibraryPaper {
  paperKey: string
  title: string
  abstract?: string
  venue?: string
  topics: string[]
  /** ISO timestamp of the latest save/ingest/reading signal for this paper. */
  at: string
  engagement: "saved" | "ingested" | "highlighted" | "asked"
  aliases?: string[]
}

export interface LibraryTasteSummary {
  topVenues: string[]
  topTopics: string[]
  recentPapers: Array<{
    title: string
    venue?: string
    topics: string[]
    engagement: SavedLibraryPaper["engagement"]
  }>
}

const GUIDANCE: Record<FeedbackEntry["reason"], string> = {
  more_like_this: "Seek similar research questions, methods or applications. This positive example can establish interests not named at onboarding.",
  less_like_this: "Recommend fewer close matches. No reason was given: do not infer dislike of the whole discipline, venue or all methods.",
  not_my_topic: "Reduce close topical matches, not the entire declared research field.",
  wrong_method: "Reduce matches using the same evidenced method in this context, not the topic itself. Do not guess an unknown method.",
  too_old: "Favor more recent work on this subject. This is not negative topic evidence.",
  already_know: "Suppress this exact paper only. Knowing it does not imply dislike of similar research.",
  other: "Use only the preference explicitly described in the note. Do not invent a reason or generalize unrelated attributes.",
  dismiss: "Suppress this exact paper only; there is no preference inference.",
}
// Keep research abbreviations such as EEG, MRI and AI. Stop words must not crowd
// specific research terms out of the small memory context.
const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "study", "paper", "of", "in", "on", "to", "an", "is", "are", "a"])
const terms = (text: string) => new Set((text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter((word) => !STOP.has(word)))

/** Feed-specific user memory reconstructed from canonical, undoable feedback.
 * No duplicate summary file, clicks or generated explanations. One vote is usable
 * immediately. This is lexical retrieval, not an embedding index. */
export function selectFeedPreferenceMemory(entries: FeedbackEntry[], preferences: RecommendationPreferences, now: Date, context = ""): FeedPreferenceMemory[] {
  if (!preferences.learnFromFeedback) return []
  const latest = new Map<string, FeedbackEntry>()
  for (const entry of entries) {
    const at = Date.parse(entry.at)
    if (!Number.isFinite(at) || at > now.getTime() || (preferences.resetAt && at <= Date.parse(preferences.resetAt))) continue
    if (now.getTime() - at > 180 * 86_400_000) continue
    if (!latest.has(entry.paperKey) || Date.parse(latest.get(entry.paperKey)!.at) <= at) latest.set(entry.paperKey, entry)
  }
  const query = terms(context)
  const candidates = [...latest.values()].filter((entry) => entry.reason !== "dismiss" && entry.reason !== "already_know")
  const relevance = (entry: FeedbackEntry) => {
    const overlap = [...terms(`${entry.title} ${entry.abstract ?? ""} ${entry.topics.join(" ")} ${entry.fields?.join(" ") ?? ""} ${entry.note ?? ""}`)].filter((word) => query.has(word)).length
    return Math.min(overlap, 8) + 2 ** (-(now.getTime() - Date.parse(entry.at)) / 86_400_000 / 30)
  }
  candidates.sort((a, b) => relevance(b) - relevance(a) || b.at.localeCompare(a.at) || a.paperKey.localeCompare(b.paperKey))
  const positive = candidates.filter((entry) => entry.reason === "more_like_this")
  const negative = candidates.filter((entry) => entry.reason !== "more_like_this")
  const selected: FeedPreferenceMemory[] = []
  let size = 2 // JSON array brackets, plus one comma between records below.
  // Alternate signs so a burst of dislikes cannot crowd out a separate interest.
  for (let row = 0; row < Math.max(positive.length, negative.length) && selected.length < 24; row++) {
    for (const entry of [positive[row], negative[row]]) {
      if (!entry || selected.length >= 24) continue
      const preference = feedbackPreference(entry.reason)
      if (!preference) continue
      const memory: FeedPreferenceMemory = { paperKey: entry.paperKey, title: entry.title, abstract: entry.abstract?.slice(0, 1000) ?? "",
        topics: [...new Set([...entry.topics, ...(entry.fields ?? [])])].slice(0, 20), reason: entry.reason,
        note: entry.note ?? "", guidance: GUIDANCE[entry.reason], at: entry.at, preference }
      const length = JSON.stringify(memory).length + (selected.length ? 1 : 0)
      if (size + length > 18_000) continue
      selected.push(memory)
      size += length
    }
  }
  return selected
}

const ENGAGEMENT_WEIGHT: Record<SavedLibraryPaper["engagement"], number> = {
  highlighted: 3,
  asked: 2.5,
  ingested: 2,
  saved: 1,
}

const LIBRARY_GUIDANCE =
  "Implicit positive example from the researcher's saved library and reading activity. Favor similar research questions, methods, and scholarly rigor without overriding explicit feedback or profile constraints."

const GENERIC_PREPRINT_VENUES = new Set(["arxiv", "biorxiv", "medrxiv", "preprint"])

/**
 * Derives bounded positive taste signals from saved/ingested wiki papers and
 * reader engagement (highlights, reading asks, saves) when `learnFromFeedback`
 * is enabled. Strictly respects `resetAt`, the 180-day decay horizon, and
 * explicit-feedback precedence (any paper with active explicit feedback is
 * handled by explicit feedback alone).
 */
export function derivePositiveLibrarySignals(
  papers: SavedLibraryPaper[],
  explicitEntries: FeedbackEntry[],
  preferences: RecommendationPreferences,
  now: Date,
  context = "",
): { memories: FeedPreferenceMemory[]; summary: LibraryTasteSummary | null } {
  if (!preferences.learnFromFeedback) return { memories: [], summary: null }

  const resetCutoff = preferences.resetAt ? Date.parse(preferences.resetAt) : null
  const activeExplicitKeys = new Set<string>()
  for (const entry of explicitEntries) {
    const at = Date.parse(entry.at)
    if (!Number.isFinite(at) || at > now.getTime()) continue
    if (resetCutoff !== null && at <= resetCutoff) continue
    if (now.getTime() - at > 180 * 86_400_000) continue
    activeExplicitKeys.add(entry.paperKey.toLowerCase())
  }

  const deduped = new Map<string, SavedLibraryPaper>()
  for (const paper of papers) {
    const key = paper.paperKey.trim()
    const title = paper.title.trim()
    if (!key || !title) continue
    const at = Date.parse(paper.at)
    if (!Number.isFinite(at) || at > now.getTime()) continue
    if (resetCutoff !== null && at <= resetCutoff) continue
    if (now.getTime() - at > 180 * 86_400_000) continue

    const allKeys = [key, ...(paper.aliases ?? [])].map((k) => k.trim().toLowerCase()).filter(Boolean)
    if (allKeys.some((k) => activeExplicitKeys.has(k))) continue

    const existing = deduped.get(key)
    if (
      !existing ||
      ENGAGEMENT_WEIGHT[paper.engagement] > ENGAGEMENT_WEIGHT[existing.engagement] ||
      (ENGAGEMENT_WEIGHT[paper.engagement] === ENGAGEMENT_WEIGHT[existing.engagement] && Date.parse(existing.at) < at)
    ) {
      deduped.set(key, paper)
    }
  }

  const eligible = [...deduped.values()]
  if (!eligible.length) return { memories: [], summary: null }

  const query = terms(context)
  const score = (paper: SavedLibraryPaper) => {
    const overlap = [...terms(`${paper.title} ${paper.abstract ?? ""} ${paper.venue ?? ""} ${paper.topics.join(" ")}`)].filter((word) => query.has(word)).length
    const recency = 2 ** (-(now.getTime() - Date.parse(paper.at)) / 86_400_000 / 45)
    return ENGAGEMENT_WEIGHT[paper.engagement] + Math.min(overlap, 6) + recency
  }
  eligible.sort((a, b) => score(b) - score(a) || b.at.localeCompare(a.at) || a.paperKey.localeCompare(b.paperKey))

  const venueCounts = new Map<string, number>()
  const topicCounts = new Map<string, number>()
  for (const paper of eligible) {
    const venue = paper.venue?.trim()
    if (venue && !GENERIC_PREPRINT_VENUES.has(venue.toLowerCase())) {
      venueCounts.set(venue, (venueCounts.get(venue) ?? 0) + 1)
    }
    for (const rawTopic of paper.topics) {
      const topic = rawTopic.trim().toLowerCase()
      if (!topic) continue
      topicCounts.set(topic, (topicCounts.get(topic) ?? 0) + 1)
    }
  }

  const topVenues = [...venueCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([venue]) => venue.slice(0, 120))

  const topTopics = [...topicCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([topic]) => topic.slice(0, 100))

  const recentPapers = eligible.slice(0, 8).map((paper) => ({
    title: paper.title.trim().slice(0, 240),
    ...(paper.venue?.trim() ? { venue: paper.venue.trim().slice(0, 120) } : {}),
    topics: [...new Set(paper.topics.map((t) => t.trim()).filter(Boolean))].slice(0, 5),
    engagement: paper.engagement,
  }))

  const memories: FeedPreferenceMemory[] = []
  let bytes = 2
  const positivePolicy = feedbackPreference("more_like_this")!
  for (const paper of eligible) {
    if (memories.length >= 8) break
    const engagementLabel =
      paper.engagement === "highlighted" ? "Highlighted and saved in library"
      : paper.engagement === "asked" ? "Read and asked questions about in library"
      : paper.engagement === "ingested" ? "Ingested into research wiki"
      : "Saved in library"
    const venue = paper.venue?.trim()
    const note = venue ? `${engagementLabel} (${venue.slice(0, 120)})` : engagementLabel
    const memory: FeedPreferenceMemory = {
      paperKey: paper.paperKey,
      title: paper.title.trim().slice(0, 300),
      abstract: paper.abstract?.trim().slice(0, 600) ?? "",
      topics: [...new Set(paper.topics.map((t) => t.trim()).filter(Boolean))].slice(0, 10),
      reason: "more_like_this",
      note,
      guidance: LIBRARY_GUIDANCE,
      at: paper.at,
      preference: positivePolicy,
      source: "library",
    }
    const length = JSON.stringify(memory).length + (memories.length ? 1 : 0)
    if (bytes + length > 6_000) continue
    memories.push(memory)
    bytes += length
  }

  return {
    memories,
    summary: { topVenues, topTopics, recentPapers },
  }
}

/**
 * Merges explicit feedback memories (always prioritized) with bounded implicit
 * library memories under the shared item and byte caps.
 */
export function mergePreferenceMemories(
  explicitMemories: FeedPreferenceMemory[],
  libraryMemories: FeedPreferenceMemory[],
  maxItems = 24,
  maxBytes = 18_000,
): FeedPreferenceMemory[] {
  const merged: FeedPreferenceMemory[] = []
  const seen = new Set<string>()
  let size = 2
  for (const memory of [...explicitMemories, ...libraryMemories]) {
    if (merged.length >= maxItems) break
    const key = memory.paperKey.toLowerCase()
    if (seen.has(key)) continue
    const length = JSON.stringify(memory).length + (merged.length ? 1 : 0)
    if (size + length > maxBytes) continue
    seen.add(key)
    merged.push(memory)
    size += length
  }
  return merged
}
