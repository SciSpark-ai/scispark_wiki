import { describe, expect, it } from "vitest"
import type { PaperRecord } from "../../papers/types"
import { VenueSignalSchema } from "../contract"
import { deriveVenueSignal, isCampusOrStudentBulletin, isDissertationOrThesis } from "../venue-quality"

const NOW = new Date("2026-07-12T10:00:00.000Z")

function makePaper(overrides: Partial<PaperRecord> = {}): PaperRecord {
  return {
    ids: {},
    title: "Auditory Attention Decoding",
    authors: [{ name: "A. Researcher" }],
    fields: ["neuroscience"],
    source: "openalex",
    ...overrides,
  }
}

describe("deriveVenueSignal", () => {
  it("scores OpenAlex core high-citedness journals strongly with honest provenance (never claiming JIF)", () => {
    const signal = deriveVenueSignal(
      makePaper({
        venue: "Nature Neuroscience",
        sourceQuality: {
          isCore: true,
          twoYrMeanCitedness: 14.2,
          hIndex: 340,
          isInDoaj: false,
          sourceType: "journal",
        },
      }),
      NOW,
    )
    expect(signal).toBeDefined()
    expect(VenueSignalSchema.parse(signal)).toEqual(signal)
    expect(signal!.score).toBeGreaterThanOrEqual(85)
    expect(signal!.source).toBe("OpenAlex")
    expect(signal!.metric).toContain("OpenAlex core")
    expect(signal!.metric).not.toMatch(/\bJIF\b|Impact Factor/i)
  })

  it("penalizes non-core low-citation journals and campus/student bulletins below neutral", () => {
    const lowImpact = deriveVenueSignal(
      makePaper({
        venue: "Regional Applied Science Digest",
        sourceQuality: {
          isCore: false,
          twoYrMeanCitedness: 0.2,
          hIndex: 6,
          isInDoaj: false,
          sourceType: "journal",
        },
      }),
      NOW,
    )
    expect(lowImpact!.score).toBeLessThanOrEqual(25)

    const chineseCampus = deriveVenueSignal(
      makePaper({
        venue: "某职业技术学院学报",
        sourceQuality: { isCore: false, twoYrMeanCitedness: 0.1, hIndex: 3, sourceType: "journal" },
      }),
      NOW,
    )
    expect(chineseCampus!.score).toBeLessThanOrEqual(20)
    expect(isCampusOrStudentBulletin("某大学学报")).toBe(true)

    const englishStudent = deriveVenueSignal(
      makePaper({ source: "s2", venue: "University Undergraduate Research Bulletin" }),
      NOW,
    )
    expect(englishStudent!.score).toBeLessThanOrEqual(20)
    expect(isCampusOrStudentBulletin("University Undergraduate Research Bulletin")).toBe(true)
  })

  it("does not falsely penalize a genuine OpenAlex core university journal with strong metrics", () => {
    const strongCore = deriveVenueSignal(
      makePaper({
        venue: "清华大学学报",
        sourceQuality: { isCore: true, twoYrMeanCitedness: 3.1, hIndex: 62, sourceType: "journal" },
      }),
      NOW,
    )
    expect(strongCore!.score).toBeGreaterThanOrEqual(75)
  })

  it("gives solid baselines to PubMed-indexed journals and major open preprint servers", () => {
    const pubmed = deriveVenueSignal(
      makePaper({ source: "pubmed", ids: { pmid: "12345678" }, venue: "Journal of Neuroscience" }),
      NOW,
    )
    expect(pubmed!.score).toBe(75)
    expect(pubmed!.source).toContain("PubMed")

    const arxiv = deriveVenueSignal(makePaper({ source: "arxiv", ids: { arxiv: "2607.01234" } }), NOW)
    expect(arxiv!.score).toBe(65)
    expect(arxiv!.cohort).toBe("preprint")

    const biorxiv = deriveVenueSignal(makePaper({ source: "openalex", venue: "bioRxiv" }), NOW)
    expect(biorxiv!.score).toBe(65)
  })

  it("ranks dissertations, theses, and institutional thesis repositories below preprints and journals", () => {
    const escholarship = makePaper({
      venue: "eScholarship (University of California)",
      publicationTypes: ["dissertation"],
      sourceQuality: { isCore: false, hIndex: 120, sourceType: "repository" },
    })
    const escholarshipSignal = deriveVenueSignal(escholarship, NOW)
    expect(isDissertationOrThesis(escholarship)).toBe(true)
    expect(escholarshipSignal).toBeDefined()
    expect(VenueSignalSchema.parse(escholarshipSignal)).toEqual(escholarshipSignal)
    expect(escholarshipSignal!.score).toBe(28)
    expect(escholarshipSignal!.cohort).toBe("dissertation")

    const repoOnly = makePaper({
      venue: "eScholarship",
      sourceQuality: { isCore: false, hIndex: 80, sourceType: "repository" },
    })
    expect(isDissertationOrThesis(repoOnly)).toBe(true)
    expect(deriveVenueSignal(repoOnly, NOW)?.score).toBe(28)

    const proquest = makePaper({ source: "s2", venue: "ProQuest Dissertations & Theses" })
    expect(isDissertationOrThesis(proquest)).toBe(true)
    expect(deriveVenueSignal(proquest, NOW)?.score).toBe(28)

    const dspace = makePaper({ source: "openalex", venue: "DSpace@MIT" })
    expect(isDissertationOrThesis(dspace)).toBe(true)
    expect(deriveVenueSignal(dspace, NOW)?.score).toBe(28)

    const thesisTypeOnly = makePaper({
      source: "openalex",
      venue: "University of California, Berkeley",
      publicationTypes: ["Doctoral Thesis"],
    })
    expect(isDissertationOrThesis(thesisTypeOnly)).toBe(true)
    expect(deriveVenueSignal(thesisTypeOnly, NOW)?.score).toBe(28)

    // Preprints and peer-reviewed journals stay unaffected and score strictly higher.
    const biorxiv = makePaper({ source: "openalex", venue: "bioRxiv" })
    const pubmed = makePaper({ source: "pubmed", ids: { pmid: "12345678" }, venue: "Biochemistry" })
    expect(isDissertationOrThesis(biorxiv)).toBe(false)
    expect(isDissertationOrThesis(pubmed)).toBe(false)
    expect(deriveVenueSignal(biorxiv, NOW)!.score).toBeGreaterThan(escholarshipSignal!.score)
    expect(deriveVenueSignal(pubmed, NOW)!.score).toBeGreaterThan(escholarshipSignal!.score)
  })

  it("returns undefined when no verifiable venue standing signal exists", () => {
    const unknown = deriveVenueSignal(
      makePaper({ source: "s2", venue: "Workshop on Emerging Signal Processing" }),
      NOW,
    )
    expect(unknown).toBeUndefined()
  })
})
