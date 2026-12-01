import { describe, it, expect } from "vitest"
import {
  isAnomalousBreakout,
  isLowQualityVenue,
  isTemplatedReason,
  redactReportSecrets,
  renderUatMarkdownReport,
  summarizeUatRun,
  type PersonaTelemetry,
  type UatRunData,
} from "../report"
import { buildPersonaJudgePrompt, evaluatePersonaFeedback, parsePersonaCritiqueJson } from "../../../../scripts/sandbox/evaluate.mjs"

function makePersona(overrides: Partial<PersonaTelemetry> = {}): PersonaTelemetry {
  return {
    personaId: "biochem-postdoc",
    name: "Dr. Priya Nair",
    discipline: "Biochemistry",
    careerStage: "Postdoctoral Fellow",
    startedAt: "2026-11-30T17:00:00.000Z",
    durationMs: 18_500,
    steps: [
      { name: "Login via Profile Chooser", status: "pass", durationMs: 800, detail: "Opened vault" },
      { name: "Refresh Home Feed", status: "pass", durationMs: 12_400, detail: "12 real papers" },
    ],
    feed: {
      durationMs: 12_400,
      itemCount: 12,
      lowQualityVenueCount: 0,
      templatedReasonCount: 0,
      sampleItems: [
        {
          title: "Cryo-EM snapshots of allosteric regulation in human kinase",
          venue: "Nature Structural & Molecular Biology",
          score: 0.91,
          reason: "Directly resolves cryo-EM conformational intermediates of kinase catalysis.",
        },
      ],
    },
    ui: {
      consoleErrors: [],
      httpErrors: [],
      desktopOverflow: false,
      mobileOverflow: false,
      screenshots: [{ label: "Home Feed", path: "screenshots/biochem-postdoc/01-feed.png" }],
    },
    usage: { totalUsd: 0.042, calls: 4 },
    personaCritique: {
      verdict: "Fast and well-grounded for structural enzymology.",
      strengths: ["Retrieved Nature SMB and eLife papers with specific cryo-EM reasons."],
      painPoints: ["Would like PDB IDs surfaced on the card."],
      topFixes: ["Show PDB/DOI badges directly on Feed cards."],
    },
    ...overrides,
  }
}

describe("sandbox UAT report heuristics", () => {
  it("detects low-quality campus and student bulletins while allowing established journals", () => {
    expect(isLowQualityVenue("某职业技术学院学报")).toBe(true)
    expect(isLowQualityVenue("XX大学学报")).toBe(true)
    expect(isLowQualityVenue("Journal of Undergraduate Research")).toBe(true)
    expect(isLowQualityVenue("Campus Student Journal of Physics")).toBe(true)

    expect(isLowQualityVenue("Nature Structural & Molecular Biology")).toBe(false)
    expect(isLowQualityVenue("Journal of Neuroscience")).toBe(false)
    expect(isLowQualityVenue("arXiv")).toBe(false)
    expect(isLowQualityVenue(undefined)).toBe(false)
  })

  it("detects empty or templated 'Why this paper?' reasons while allowing grounded explanations", () => {
    expect(isTemplatedReason("")).toBe(true)
    expect(isTemplatedReason(undefined)).toBe(true)
    expect(isTemplatedReason("Matches the research preferences you shared with Sparky.")).toBe(true)
    expect(isTemplatedReason("Selected for your interest in cryo-EM and enzymology.")).toBe(true)
    expect(isTemplatedReason("Found in your search. Sparky hasn't checked its fit yet.")).toBe(true)
    expect(isTemplatedReason("Relevant to your research.")).toBe(true)

    expect(
      isTemplatedReason(
        "Introduces time-resolved cryo-EM trapping of catalytic intermediates at 2.4 Å resolution.",
      ),
    ).toBe(false)
  })

  it("flags anomalous breakout citations and out-of-window years", () => {
    expect(isAnomalousBreakout({ title: "Zero cites", year: 2026, citations: 0 }, 2026)).toBe(true)
    expect(isAnomalousBreakout({ title: "Ancient classic", year: 2015, citations: 900 }, 2026)).toBe(true)
    expect(isAnomalousBreakout({ title: "Corrupt 2026 record", year: 2026, citations: 9000 }, 2026)).toBe(true)
    expect(isAnomalousBreakout({ title: "Corrupt 2025 record", year: 2025, citations: 25000 }, 2026)).toBe(true)

    expect(isAnomalousBreakout({ title: "Genuine 2025 breakout", year: 2025, citations: 420 }, 2026)).toBe(false)
    expect(isAnomalousBreakout({ title: "Hot 2026 preprint", year: 2026, citations: 140 }, 2026)).toBe(false)
  })
})

describe("redactReportSecrets", () => {
  it("redacts explicit secrets and provider API key patterns without damaging academic IDs", () => {
    const input = [
      "Explicit secret: my-custom-sandbox-token-999",
      "Anthropic: sk-ant-api03-abcdefghijklmnopqrstuv",
      "OpenAI: sk-proj-abcdefghijklmnopqrstuvwxyz1234",
      "OpenRouter: sk-or-v1-1234567890abcdef1234",
      "Google: AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz12345",
      "Header: Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "Safe DOI: 10.1038/s41594-025-01234-5 and arXiv:2503.01234",
    ].join("\n")

    const redacted = redactReportSecrets(input, ["my-custom-sandbox-token-999"])
    expect(redacted).not.toContain("my-custom-sandbox-token-999")
    expect(redacted).not.toContain("sk-ant-api03")
    expect(redacted).not.toContain("sk-proj-abcd")
    expect(redacted).not.toContain("sk-or-v1-1234")
    expect(redacted).not.toContain("AIzaSyAbCdEf")
    expect(redacted).not.toContain("eyJhbGciOiJIUzI1Ni")
    expect(redacted).toContain("10.1038/s41594-025-01234-5")
    expect(redacted).toContain("arXiv:2503.01234")
  })
})

describe("summarizeUatRun and renderUatMarkdownReport", () => {
  it("computes cross-persona scorecard, feed latency p50/max, total spend, and recurring issues", () => {
    const results: PersonaTelemetry[] = [
      makePersona({
        personaId: "mech-undergrad",
        name: "Alex Chen",
        discipline: "Mechanical Physics",
        careerStage: "Senior Undergraduate",
        feed: {
          durationMs: 10_000,
          itemCount: 8,
          lowQualityVenueCount: 0,
          templatedReasonCount: 0,
          sampleItems: [],
        },
        discuss: {
          emptyKbHasSaveButton: false,
          emptyKbHasLegacyPapersLink: false,
          dualSourceCitedKb: 1,
          dualSourceCitedSearch: 2,
          sampleAnswer: "Soft robotic actuators rely on pneumatic chambers.",
        },
        usage: { totalUsd: 0.03, calls: 3 },
      }),
      makePersona({
        personaId: "neuro-phd",
        name: "Lin Wei",
        discipline: "Computational Neuroscience",
        careerStage: "2nd-Year PhD",
        feed: {
          durationMs: 36_000,
          itemCount: 10,
          lowQualityVenueCount: 1,
          templatedReasonCount: 2,
          sampleItems: [
            {
              title: "Auditory attention decoding",
              venue: "XX大学学报",
              score: 0.7,
              reason: "Matches the research preferences you shared with Sparky.",
            },
          ],
        },
        trending: {
          inferredDisciplines: ["Neuroscience"],
          topicCount: 14,
          breakoutCount: 4,
          anomalousBreakoutCount: 1,
          sampleBreakouts: [{ title: "Outlier paper", year: 2026, citations: 9999 }],
        },
        usage: { totalUsd: 0.05, calls: 5 },
      }),
      makePersona({
        personaId: "psych-clinician",
        name: "Dr. Sofia Morales",
        discipline: "Psychiatry",
        careerStage: "MD-PhD Clinical Researcher",
        feed: {
          durationMs: 20_000,
          itemCount: 9,
          lowQualityVenueCount: 0,
          templatedReasonCount: 0,
          sampleItems: [],
        },
        ui: {
          consoleErrors: ["TypeError: test error"],
          httpErrors: [{ status: 500, url: "/api/skills/chat" }],
          desktopOverflow: false,
          mobileOverflow: true,
          screenshots: [],
        },
        usage: { totalUsd: null, calls: 2, billingMode: "subscription" },
      }),
    ]

    const summary = summarizeUatRun(results)
    expect(summary.personaCounts).toEqual({ total: 3, pass: 1, warn: 1, fail: 1 })
    expect(summary.feedLatencyMs).toEqual({ count: 3, p50: 20_000, max: 36_000 })
    expect(summary.totalSpendUsd).toBeCloseTo(0.08, 6)
    expect(summary.subscriptionPersonas).toBe(1)
    expect(summary.totalCalls).toBe(10)
    expect(summary.totalLowQualityVenues).toBe(1)
    expect(summary.totalTemplatedReasons).toBe(2)
    expect(summary.totalAnomalousBreakouts).toBe(1)
    expect(summary.totalConsoleErrors).toBe(1)
    expect(summary.totalHttpErrors).toBe(1)

    const categories = summary.recurringIssues.map((issue) => issue.category)
    expect(categories).toContain("Server Errors (5xx)")
    expect(categories).toContain("Responsive Layout")
    expect(categories).toContain("Feed Latency")
    expect(categories).toContain("Feed Venue Quality")
    expect(categories).toContain("Feed Explanations")
    expect(categories).toContain("Trending Breakouts")

    const run: UatRunData = {
      runId: "uat-2026-11-30",
      generatedAt: "2026-11-30T17:15:00.000Z",
      aiSummary: "anthropic (claude-sonnet-4-5) [key redacted]",
      budgetPerPersonaUsd: 1.5,
      results,
    }

    const md = renderUatMarkdownReport(run, ["sk-secret-key-should-never-appear"])
    expect(md).toContain("# SciSpark 5-Persona Live Real-Data UAT Report")
    expect(md).toContain("## Executive Scorecard")
    expect(md).toContain("## Prioritized Cross-Persona Findings")
    expect(md).toContain("## Per-Persona Deep Dives")
    expect(md).toContain("Alex Chen")
    expect(md).toContain("Lin Wei")
    expect(md).toContain("Dr. Sofia Morales")
    expect(md).toContain("Virtual Researcher Feedback (First-Person)")
    expect(md).toContain("1 PASS · 1 WARN · 1 FAIL")
  })

  it("redacts secrets accidentally present in error strings or critique text", () => {
    const leakedSecret = "sk-ant-api03-verysecretvalue1234567890"
    const run: UatRunData = {
      runId: "uat-redact",
      generatedAt: "2026-11-30T17:20:00.000Z",
      aiSummary: "anthropic",
      budgetPerPersonaUsd: 1.5,
      results: [
        makePersona({
          ui: {
            consoleErrors: [`Auth failed with token ${leakedSecret}`],
            httpErrors: [],
            desktopOverflow: false,
            mobileOverflow: false,
            screenshots: [],
          },
        }),
      ],
    }

    const md = renderUatMarkdownReport(run, [leakedSecret])
    expect(md).not.toContain(leakedSecret)
    expect(md).toContain("[REDACTED]")
  })
})

describe("evaluate.mjs helpers", () => {
  it("builds a persona-grounded prompt supporting newline-delimited topics", () => {
    const prompt = buildPersonaJudgePrompt({
      persona: {
        name: "Dr. Priya Nair",
        careerStage: "Postdoctoral Fellow",
        discipline: "Biochemistry",
        role: "Structural enzymology postdoc",
        topics: "Cryo-EM allostery\nMillisecond loop dynamics",
        rubric: ["Penalize campus bulletins", "Require specific methodological reasons"],
      },
      telemetry: makePersona(),
    })
    expect(prompt).toContain("Dr. Priya Nair")
    expect(prompt).toContain("Cryo-EM allostery; Millisecond loop dynamics")
    expect(prompt).toContain("Penalize campus bulletins")
    expect(prompt).toContain("Nature Structural & Molecular Biology")
  })

  it("parses JSON critique from fenced markdown and degrades cleanly when skipped or missing provider", async () => {
    const parsed = parsePersonaCritiqueJson(
      'Here is my review:\n```json\n{"verdict":"Strong feed quality.","strengths":["Fast"],"painPoints":["None"],"topFixes":["Keep it up"]}\n```',
    )
    expect(parsed.verdict).toBe("Strong feed quality.")
    expect(parsed.strengths).toEqual(["Fast"])
    expect(parsed.topFixes).toEqual(["Keep it up"])

    const skipped = await evaluatePersonaFeedback({
      persona: { name: "Alex", careerStage: "Undergrad", discipline: "Physics", rubric: [] },
      telemetry: makePersona(),
      aiConfig: null,
      skip: true,
    })
    expect(skipped.verdict).toContain("Skipped")
    expect(skipped.warning).toContain("--skip-judge")

    const degraded = await evaluatePersonaFeedback({
      persona: { name: "Alex", careerStage: "Undergrad", discipline: "Physics", rubric: [] },
      telemetry: makePersona(),
      aiConfig: { mode: "api", provider: "openai", apiKey: "sk-proj-secretvaluethatmustnotleak123456" },
      skip: false,
      timeoutMs: 50,
    })
    expect(degraded.verdict).toBe("Evaluator unavailable")
    expect(degraded.warning).not.toContain("sk-proj-secretvalue")
  })
})
