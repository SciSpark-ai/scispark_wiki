import type { PaperRecord } from "../papers/types"
import type { VenueSignal } from "./contract"

const CHINESE_CAMPUS_JOURNAL_RE =
  /(?:大学学报|学院学报|职业技术学院学报|师范学院学报|师专学报|高专学报|党校学报|教育学院学报)/

const ENGLISH_CAMPUS_OR_STUDENT_RE =
  /\b(?:(?:student|undergraduate|campus|collegiate|high\s+school|youth)\s+(?:journal|review|research|proceedings|bulletin|magazine|digest)|journal\s+of\s+(?:student|undergraduate)\b|(?:university|college)\s+(?:bulletin|student\s+journal|campus\s+journal|working\s+papers?)|proceedings\s+of\s+the\s+(?:student|undergraduate|campus))\b/i

const DISSERTATION_TYPE_RE =
  /\b(?:dissertation|thesis|theses|doctoral\s+dissertation|master'?s?\s+thesis|phd\s+thesis)\b/i

const DISSERTATION_REPO_RE =
  /\b(?:escholarship|proquest\s+dissertations?|pqdt|dspace|digital\s+commons|institutional\s+repository|university\s+repository|dissertations?\s+(?:and|&)\s+theses|thesis\s+repository|theses\.fr|ethos|dart-europe|oatd)\b/i

const MAJOR_PREPRINT_SERVERS: Array<{ pattern: RegExp; label: string; url: string }> = [
  { pattern: /\barxiv\b/i, label: "arXiv", url: "https://arxiv.org" },
  { pattern: /\bbiorxiv\b/i, label: "bioRxiv", url: "https://www.biorxiv.org" },
  { pattern: /\bmedrxiv\b/i, label: "medRxiv", url: "https://www.medrxiv.org" },
  { pattern: /\bchemrxiv\b/i, label: "ChemRxiv", url: "https://chemrxiv.org" },
  { pattern: /\bpsyarxiv\b/i, label: "PsyArXiv", url: "https://osf.io/preprints/psyarxiv" },
  { pattern: /\bsocarxiv\b/i, label: "SocArXiv", url: "https://osf.io/preprints/socarxiv" },
  { pattern: /\beartharxiv\b/i, label: "EarthArXiv", url: "https://eartharxiv.org" },
]

/** True when a venue display name looks like a local campus/student bulletin rather than an indexed peer-reviewed venue. */
export function isCampusOrStudentBulletin(venue: string | undefined): boolean {
  if (!venue) return false
  const trimmed = venue.trim()
  if (!trimmed) return false
  return CHINESE_CAMPUS_JOURNAL_RE.test(trimmed) || ENGLISH_CAMPUS_OR_STUDENT_RE.test(trimmed)
}

function matchMajorPreprint(paper: PaperRecord): { label: string; url: string } | null {
  if (paper.venue) {
    for (const server of MAJOR_PREPRINT_SERVERS) {
      if (server.pattern.test(paper.venue)) return { label: server.label, url: server.url }
    }
  }
  if (paper.source === "arxiv" || (paper.ids.arxiv && !paper.venue)) {
    return { label: "arXiv", url: "https://arxiv.org" }
  }
  return null
}

/**
 * True when a record is a dissertation/thesis (via upstream `publicationTypes`
 * or `sourceType`) or comes from an institutional thesis/repository archive
 * (e.g., eScholarship, ProQuest Dissertations, DSpace) without peer-reviewed
 * journal standing or major preprint-server provenance.
 */
export function isDissertationOrThesis(paper: PaperRecord): boolean {
  if (paper.publicationTypes?.some((t) => DISSERTATION_TYPE_RE.test(t))) return true
  if (paper.sourceQuality?.sourceType && DISSERTATION_TYPE_RE.test(paper.sourceQuality.sourceType)) return true

  const venue = paper.venue?.trim()
  if (!venue || !DISSERTATION_REPO_RE.test(venue)) return false
  if (matchMajorPreprint(paper)) return false

  const isPeerReviewedJournal =
    (paper.sourceQuality?.sourceType === "journal" && paper.sourceQuality?.isCore === true) ||
    ((paper.source === "pubmed" || Boolean(paper.ids.pmid)) &&
      !(paper.publicationTypes?.some((t) => /preprint/i.test(t)) ?? false))
  return !isPeerReviewedJournal
}

function formatOpenAlexMetricSummary(parts: string[]): string {
  return parts.length > 0 ? parts.join(", ") : "OpenAlex source metadata"
}

/**
 * Pure, deterministic venue/source standing signal derived strictly from free
 * upstream metadata (OpenAlex source quality fields, PubMed/MEDLINE indexing,
 * major open preprint servers, and campus/student bulletin detection).
 *
 * Returns `undefined` when no verifiable standing signal exists so scoring
 * stays neutral rather than guessing. Never claims Journal Impact Factor (JIF).
 */
export function deriveVenueSignal(paper: PaperRecord, now: Date): VenueSignal | undefined {
  const year = now.getUTCFullYear()
  const sq = paper.sourceQuality
  const campusBulletin = isCampusOrStudentBulletin(paper.venue)
  const preprint = matchMajorPreprint(paper)

  // 0. Dissertations, theses, and institutional thesis archives without peer-reviewed journal standing.
  // Ranked below peer-reviewed journals (75–95) and recognized open preprint servers (65).
  if (isDissertationOrThesis(paper)) {
    const hasExplicitType =
      (paper.publicationTypes?.some((t) => DISSERTATION_TYPE_RE.test(t)) ?? false) ||
      Boolean(sq?.sourceType && DISSERTATION_TYPE_RE.test(sq.sourceType))
    return {
      score: 28,
      source: sq ? "OpenAlex" : "Venue standing check",
      metric: hasExplicitType
        ? "Dissertation or thesis (not a peer-reviewed journal)"
        : "Institutional repository archive (not a peer-reviewed journal)",
      year,
      cohort: "dissertation",
      url: "https://openalex.org/sources",
    }
  }

  // 1. OpenAlex quantitative source standing (takes precedence when present on a journal/conference).
  if (sq) {
    const citedness = sq.twoYrMeanCitedness
    const hIndex = sq.hIndex
    const isRepo = sq.sourceType === "repository"
    const metricDetails: string[] = []
    if (citedness !== undefined) metricDetails.push(`2-yr mean citedness ${citedness.toFixed(1)}`)
    if (hIndex !== undefined) metricDetails.push(`h-index ${Math.round(hIndex)}`)
    if (sq.isInDoaj === true) metricDetails.push("DOAJ")

    // Strong OpenAlex core venue (overrides campus-name heuristic if quantitative standing is genuinely strong).
    if (sq.isCore === true && (!campusBulletin || (citedness ?? 0) >= 2 || (hIndex ?? 0) >= 40)) {
      let score = 75
      if (citedness !== undefined) {
        if (citedness >= 10) score += 15
        else if (citedness >= 5) score += 12
        else if (citedness >= 2) score += 8
        else if (citedness >= 1) score += 4
      }
      if (hIndex !== undefined) {
        if (hIndex >= 150) score += 5
        else if (hIndex >= 80) score += 3
        else if (hIndex >= 40) score += 2
      }
      score = Math.min(95, Math.max(70, score))
      return {
        score,
        source: "OpenAlex",
        metric: `OpenAlex core source (${formatOpenAlexMetricSummary(metricDetails)})`,
        year,
        cohort: sq.sourceType ?? "journal",
        url: "https://openalex.org/sources",
      }
    }

    // Major preprint repository reported through OpenAlex.
    if (isRepo && preprint) {
      return {
        score: 65,
        source: "Preprint repository",
        metric: `${preprint.label} open preprint baseline (not peer-reviewed)`,
        year,
        cohort: "preprint",
        url: preprint.url,
      }
    }

    // Explicitly non-core OpenAlex venue.
    if (sq.isCore === false) {
      if (!campusBulletin && ((citedness ?? 0) >= 3 || (hIndex ?? 0) >= 50)) {
        const score = (citedness ?? 0) >= 5 || (hIndex ?? 0) >= 100 ? 68 : 58
        return {
          score,
          source: "OpenAlex",
          metric: `OpenAlex established source (${formatOpenAlexMetricSummary(metricDetails)})`,
          year,
          cohort: sq.sourceType ?? "journal",
          url: "https://openalex.org/sources",
        }
      }
      if (campusBulletin) {
        return {
          score: 15,
          source: "OpenAlex",
          metric: `Non-core institutional or campus bulletin (${formatOpenAlexMetricSummary(metricDetails)})`,
          year,
          cohort: sq.sourceType ?? "institutional-bulletin",
          url: "https://openalex.org/sources",
        }
      }
      const lowCitedness = citedness !== undefined && citedness < 0.8
      const lowHIndex = hIndex !== undefined && hIndex < 20
      if ((lowCitedness && (hIndex === undefined || lowHIndex)) || (lowHIndex && citedness === undefined)) {
        return {
          score: 18,
          source: "OpenAlex",
          metric: `Non-core low-citation source (${formatOpenAlexMetricSummary(metricDetails)})`,
          year,
          cohort: sq.sourceType ?? "journal",
          url: "https://openalex.org/sources",
        }
      }
      if (sq.isInDoaj === true) {
        return {
          score: (citedness ?? 0) >= 1 ? 55 : 45,
          source: "OpenAlex",
          metric: `DOAJ-listed non-core source (${formatOpenAlexMetricSummary(metricDetails)})`,
          year,
          cohort: sq.sourceType ?? "journal",
          url: "https://openalex.org/sources",
        }
      }
      return {
        score: 25,
        source: "OpenAlex",
        metric: `Non-core unranked source (${formatOpenAlexMetricSummary(metricDetails)})`,
        year,
        cohort: sq.sourceType ?? "journal",
        url: "https://openalex.org/sources",
      }
    }

    // Partial OpenAlex metrics without `is_core`.
    if (citedness !== undefined || hIndex !== undefined) {
      if (campusBulletin && (citedness ?? 0) < 2 && (hIndex ?? 0) < 40) {
        return {
          score: 18,
          source: "OpenAlex",
          metric: `Institutional or campus bulletin (${formatOpenAlexMetricSummary(metricDetails)})`,
          year,
          cohort: sq.sourceType ?? "institutional-bulletin",
          url: "https://openalex.org/sources",
        }
      }
      let score = 45
      if ((citedness ?? 0) >= 5 || (hIndex ?? 0) >= 100) score = 85
      else if ((citedness ?? 0) >= 2 || (hIndex ?? 0) >= 40) score = 72
      else if ((citedness ?? 0) >= 1 || (hIndex ?? 0) >= 20) score = 55
      else if ((citedness ?? 0) < 0.5 && (hIndex ?? 0) < 15) score = 22
      return {
        score,
        source: "OpenAlex",
        metric: `OpenAlex source metrics (${formatOpenAlexMetricSummary(metricDetails)})`,
        year,
        cohort: sq.sourceType ?? "journal",
        url: "https://openalex.org/sources",
      }
    }

    if (sq.sourceType === "journal" && sq.isInDoaj !== undefined) {
      return {
        score: campusBulletin ? 18 : sq.isInDoaj ? 50 : 25,
        source: "OpenAlex",
        metric: sq.isInDoaj ? "DOAJ-listed journal (citation metrics unavailable)" : "Unindexed journal (citation metrics unavailable)",
        year,
        cohort: "journal",
        url: "https://openalex.org/sources",
      }
    }
  }

  // 2. Campus / student bulletin name pattern even when OpenAlex sourceQuality is absent.
  if (campusBulletin) {
    return {
      score: 18,
      source: "Venue standing check",
      metric: "Institutional or campus bulletin name pattern (unindexed venue tier)",
      year,
      cohort: "institutional-bulletin",
      url: "https://openalex.org/sources",
    }
  }

  // 3. PubMed / MEDLINE indexed journal (unless flagged as a preprint).
  const isPubmedPreprint = paper.publicationTypes?.some((t) => /preprint/i.test(t)) ?? false
  if ((paper.source === "pubmed" || Boolean(paper.ids.pmid)) && !isPubmedPreprint && paper.venue?.trim()) {
    return {
      score: 75,
      source: "PubMed / NLM",
      metric: "PubMed-indexed biomedical journal",
      year,
      cohort: "biomedical-journal",
      url: "https://pubmed.ncbi.nlm.nih.gov",
    }
  }

  // 4. Major open preprint server baseline (arXiv / bioRxiv / medRxiv / etc.).
  if (preprint) {
    return {
      score: 65,
      source: "Preprint repository",
      metric: `${preprint.label} open preprint baseline (not peer-reviewed)`,
      year,
      cohort: "preprint",
      url: preprint.url,
    }
  }

  return undefined
}
