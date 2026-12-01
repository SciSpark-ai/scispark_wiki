import { describe, it, expect, vi } from "vitest"
import {
  deriveAnchorDisciplines,
  interestsFingerprint,
  matchCatalogFields,
  MAX_ANCHORS,
  shouldRederiveAnchors,
} from "../anchors"

const WINDOW = { fromDate: "2026-07-06", toDate: "2026-07-19" }

describe("deriveAnchorDisciplines", () => {
  it("rolls a narrow label up to its modal field", async () => {
    const fieldGroupFn = vi.fn(async () => [
      { key: "https://openalex.org/fields/28", label: "Neuroscience", count: 120 },
      { key: "https://openalex.org/fields/17", label: "Computer Science", count: 30 },
    ])
    expect(await deriveAnchorDisciplines(["auditory attention decoding (EEG)"], fieldGroupFn, WINDOW)).toEqual([
      { id: "https://openalex.org/fields/28", label: "Neuroscience" },
    ])
  })

  it("dedupes across labels and orders by summed count", async () => {
    const fieldGroupFn = vi.fn(async (q: { query: string }) =>
      q.query === "a"
        ? [{ key: "https://openalex.org/fields/17", label: "Computer Science", count: 10 }]
        : q.query === "b"
          ? [{ key: "https://openalex.org/fields/28", label: "Neuroscience", count: 100 }]
          : [{ key: "https://openalex.org/fields/17", label: "Computer Science", count: 50 }],
    )
    const out = await deriveAnchorDisciplines(["a", "b", "c"], fieldGroupFn, WINDOW)
    expect(out).toEqual([
      { id: "https://openalex.org/fields/28", label: "Neuroscience" },    // 100
      { id: "https://openalex.org/fields/17", label: "Computer Science" },   // 10 + 50 = 60
    ])
  })

  it("sums counts across labels rather than taking the max", async () => {
    // https://openalex.org/fields/17: 40 + 40 = 80 (sum) vs 40 (max). https://openalex.org/fields/28: 60 (sum) = 60 (max).
    // True summing ranks cs (80) above neuro (60); a max-based bug would rank
    // neuro (60) above cs (40).
    const fieldGroupFn = vi.fn(async (q: { query: string }) =>
      q.query === "x" || q.query === "y"
        ? [{ key: "https://openalex.org/fields/17", label: "Computer Science", count: 40 }]
        : [{ key: "https://openalex.org/fields/28", label: "Neuroscience", count: 60 }],
    )
    const out = await deriveAnchorDisciplines(["x", "y", "z"], fieldGroupFn, WINDOW)
    expect(out).toEqual([
      { id: "https://openalex.org/fields/17", label: "Computer Science" },   // 40 + 40 = 80
      { id: "https://openalex.org/fields/28", label: "Neuroscience" },    // 60
    ])
  })

  it("caps at MAX_ANCHORS", async () => {
    let n = 0
    const fieldGroupFn = vi.fn(async () => {
      n += 1
      return [{ key: `https://openalex.org/fields/${10 + n}`, label: `Field ${n}`, count: 100 - n }]
    })
    const out = await deriveAnchorDisciplines(["a", "b", "c", "d", "e"], fieldGroupFn, WINDOW)
    expect(out).toHaveLength(MAX_ANCHORS)
  })

  it("ignores a label whose lookup throws and keeps the rest", async () => {
    const fieldGroupFn = vi.fn(async (q: { query: string }) => {
      if (q.query === "bad") throw new Error("network")
      return [{ key: "https://openalex.org/fields/28", label: "Neuroscience", count: 5 }]
    })
    expect(await deriveAnchorDisciplines(["bad", "good"], fieldGroupFn, WINDOW)).toEqual([
      { id: "https://openalex.org/fields/28", label: "Neuroscience" },
    ])
  })

  it("returns [] when every lookup fails", async () => {
    const fieldGroupFn = vi.fn(async () => {
      throw new Error("down")
    })
    expect(await deriveAnchorDisciplines(["a", "b"], fieldGroupFn, WINDOW)).toEqual([])
  })

  it("returns [] for no labels without calling out", async () => {
    const fieldGroupFn = vi.fn(async () => [])
    expect(await deriveAnchorDisciplines([], fieldGroupFn, WINDOW)).toEqual([])
    expect(fieldGroupFn).not.toHaveBeenCalled()
  })

  it("directly matches explicit non-CS OpenAlex fields, subfields, and CJK discipline names without defaulting to CS", async () => {
    const fieldGroupFn = vi.fn(async () => [{ key: "https://openalex.org/fields/17", label: "Computer Science", count: 99999 }])

    const out = await deriveAnchorDisciplines(["Neuroscience", "Economics", "Physics"], fieldGroupFn, WINDOW)
    expect(fieldGroupFn).not.toHaveBeenCalled()
    expect(out.map((a) => a.label)).toEqual([
      "Economics, Econometrics and Finance",
      "Neuroscience",
      "Physics and Astronomy",
    ])

    const cjk = await deriveAnchorDisciplines(["神经科学", "临床医学"], fieldGroupFn, WINDOW)
    expect(fieldGroupFn).not.toHaveBeenCalled()
    expect(cjk.map((a) => a.label)).toEqual(["Medicine", "Neuroscience"])
  })

  it("recognizes compound non-CS phrases (e.g. AI in Medicine, Molecular Biology) without CS swallowing them", async () => {
    const fieldGroupFn = vi.fn(async () => [{ key: "https://openalex.org/fields/17", label: "Computer Science", count: 99999 }])
    const out = await deriveAnchorDisciplines(["AI for Medicine", "Molecular Biology"], fieldGroupFn, WINDOW)
    expect(fieldGroupFn).not.toHaveBeenCalled()
    expect(out.map((a) => a.label)).toEqual([
      "Biochemistry, Genetics and Molecular Biology",
      "Medicine",
    ])
  })

  it("promotes strong secondary fields (>= 40% of top count) when multiple free-text labels with no catalog match collapse into Computer Science", async () => {
    const fieldGroupFn = vi.fn(async (q: { query: string }) => {
      if (q.query === "AI diagnostics") {
        return [
          { key: "https://openalex.org/fields/17", label: "Computer Science", count: 1000 },
          { key: "https://openalex.org/fields/27", label: "Medicine", count: 420 }, // 42% >= 40%
          { key: "https://openalex.org/fields/22", label: "Engineering", count: 350 }, // 35% < 40%
        ]
      }
      return [
        { key: "https://openalex.org/fields/17", label: "Computer Science", count: 800 },
        { key: "https://openalex.org/fields/30", label: "Pharmacology, Toxicology and Pharmaceutics", count: 320 }, // 40% >= 40%
      ]
    })

    const out = await deriveAnchorDisciplines(["AI diagnostics", "AI drug screening"], fieldGroupFn, WINDOW)
    expect(out.map((a) => a.label)).toEqual([
      "Computer Science",
      "Medicine",
      "Pharmacology, Toxicology and Pharmaceutics",
    ])
  })

  it("does not promote weak secondary fields (< 40%) or secondary fields when primary is already non-CS", async () => {
    const csWeakFn = vi.fn(async () => [
      { key: "https://openalex.org/fields/17", label: "Computer Science", count: 1000 },
      { key: "https://openalex.org/fields/22", label: "Engineering", count: 350 }, // 35% < 40%
    ])
    const csOut = await deriveAnchorDisciplines(["compilers", "type systems"], csWeakFn, WINDOW)
    expect(csOut.map((a) => a.label)).toEqual(["Computer Science"])

    const nonCsFn = vi.fn(async () => [
      { key: "https://openalex.org/fields/28", label: "Neuroscience", count: 1000 },
      { key: "https://openalex.org/fields/27", label: "Medicine", count: 550 }, // 55%, but primary is Neuroscience not CS
    ])
    const neuroOut = await deriveAnchorDisciplines(["auditory attention decoding", "EEG speech tracking"], nonCsFn, WINDOW)
    expect(neuroOut.map((a) => a.label)).toEqual(["Neuroscience"])
  })

  it("REGRESSION (live UAT): neuro-phd maps cleanly to Neuroscience without Computer Science bleed from narrow SNN topics", async () => {
    const fieldGroupFn = vi.fn(async (q: { query: string }) => {
      if (q.query.includes("spiking")) {
        return [
          { key: "https://openalex.org/fields/17", label: "Computer Science", count: 9000 },
          { key: "https://openalex.org/fields/28", label: "Neuroscience", count: 2000 },
        ]
      }
      return [{ key: "https://openalex.org/fields/28", label: "Neuroscience", count: 500 }]
    })

    const out = await deriveAnchorDisciplines(
      [
        "computational neuroscience",
        "auditory neuroscience",
        "神经科学",
        "auditory attention decoding",
        "EEG speech tracking",
        "spiking neural networks",
      ],
      fieldGroupFn,
      WINDOW,
    )
    expect(fieldGroupFn).not.toHaveBeenCalled()
    expect(out.map((a) => a.label)).toEqual(["Neuroscience"])
  })

  it("REGRESSION (live UAT): math-pi maps cleanly to Mathematics without Physics and Astronomy bleed", async () => {
    const fieldGroupFn = vi.fn(async () => [
      { key: "https://openalex.org/fields/31", label: "Physics and Astronomy", count: 12000 },
      { key: "https://openalex.org/fields/26", label: "Mathematics", count: 3000 },
    ])

    const withProfile = await deriveAnchorDisciplines(
      [
        "mathematics",
        "geometric analysis",
        "stochastic partial differential equations",
        "singular stochastic PDEs",
        "regularity structures",
        "Ricci flow singularity formation",
      ],
      fieldGroupFn,
      WINDOW,
    )
    expect(fieldGroupFn).not.toHaveBeenCalled()
    expect(withProfile.map((a) => a.label)).toEqual(["Mathematics"])

    // Even narrow math topics alone match Mathematics without letting regularity structures bleed Physics.
    const narrowOnly = await deriveAnchorDisciplines(
      ["singular stochastic PDEs", "regularity structures", "Ricci flow singularity formation"],
      fieldGroupFn,
      WINDOW,
    )
    expect(fieldGroupFn).not.toHaveBeenCalled()
    expect(narrowOnly.map((a) => a.label)).toEqual(["Mathematics"])
  })
})

describe("matchCatalogFields", () => {
  it("matches explicit disciplines and subfields without misclassifying narrow free-text interests", () => {
    expect(matchCatalogFields("Biology").map((f) => f.label)).toEqual(["Agricultural and Biological Sciences"])
    expect(matchCatalogFields("Psychology").map((f) => f.label)).toEqual(["Psychology"])
    expect(matchCatalogFields("Cognitive Neuroscience").map((f) => f.label)).toEqual(["Neuroscience"])
    expect(matchCatalogFields("Computational Neuroscience").map((f) => f.label)).toEqual(["Neuroscience"])
    expect(matchCatalogFields("计算神经科学").map((f) => f.label)).toEqual(["Neuroscience"])
    expect(matchCatalogFields("Mathematical Physics").map((f) => f.label)).toEqual(["Mathematics"])
    expect(matchCatalogFields("Geometric Analysis").map((f) => f.label)).toEqual(["Mathematics"])
    expect(matchCatalogFields("Stochastic PDEs").map((f) => f.label)).toEqual(["Mathematics"])
    expect(matchCatalogFields("Psychiatry").map((f) => f.label)).toEqual(["Medicine"])
    expect(matchCatalogFields("auditory attention decoding")).toEqual([])
    expect(matchCatalogFields("hearing")).toEqual([])
  })
})

describe("interestsFingerprint & shouldRederiveAnchors", () => {
  const CS = { id: "https://openalex.org/fields/17", label: "Computer Science" }

  it("normalizes order, case, and whitespace in interestsFingerprint", () => {
    expect(interestsFingerprint(["  Neuroscience ", "biology"])).toBe(interestsFingerprint(["Biology", "neuroscience"]))
    expect(interestsFingerprint(["神经科学", "医学"])).toBe(interestsFingerprint(["医学", "神经科学"]))
  })

  it("re-derives when non-overridden interests change, but never when anchorsOverridden is true", () => {
    const autoSettings = {
      anchors: [CS],
      anchorsOverridden: false,
      derivedFromFingerprint: interestsFingerprint(["Machine Learning"]),
    }
    expect(shouldRederiveAnchors(autoSettings, ["Machine Learning"])).toBe(false)
    expect(shouldRederiveAnchors(autoSettings, ["Neuroscience", "Psychology"])).toBe(true)
    expect(shouldRederiveAnchors({ ...autoSettings, anchorsOverridden: true }, ["Neuroscience"])).toBe(false)
  })
})
