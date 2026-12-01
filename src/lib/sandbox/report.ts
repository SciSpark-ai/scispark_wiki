export type StepStatus = "pass" | "warn" | "fail" | "skipped"

export interface PersonaStepResult {
  name: string
  status: StepStatus
  durationMs: number
  detail: string
  metrics?: Record<string, unknown>
}

export interface FeedSampleItem {
  title: string
  venue?: string
  score?: number
  reason?: string
  year?: number
  dateStatus?: string
}

export interface PersonaFeedTelemetry {
  durationMs: number
  itemCount: number
  lowQualityVenueCount: number
  templatedReasonCount: number
  sampleItems: FeedSampleItem[]
  trackName?: string
}

export interface PersonaDiscussTelemetry {
  emptyKbHasSaveButton: boolean
  emptyKbHasLegacyPapersLink: boolean
  dualSourceCitedKb: number
  dualSourceCitedSearch: number
  sampleAnswer: string
  emptyKbActionFound?: boolean
}

export interface BreakoutSample {
  title: string
  year?: number
  citations: number
  venue?: string
}

export interface PersonaTrendingTelemetry {
  inferredDisciplines: string[]
  topicCount: number
  breakoutCount: number
  anomalousBreakoutCount: number
  sampleBreakouts: BreakoutSample[]
  unexpectedDisciplines?: string[]
}

export interface PersonaUiTelemetry {
  consoleErrors: string[]
  httpErrors: Array<{ status: number; url: string }>
  desktopOverflow: boolean
  mobileOverflow: boolean
  screenshots: Array<{ label: string; path: string }>
}

export interface PersonaUsageTelemetry {
  totalUsd: number | null
  calls: number
  billingMode?: string
}

export interface PersonaCritique {
  verdict: string
  strengths: string[]
  painPoints: string[]
  topFixes: string[]
  rawMarkdown?: string
  warning?: string
}

export interface PersonaTelemetry {
  personaId: string
  name: string
  discipline: string
  careerStage: string
  startedAt: string
  durationMs: number
  steps: PersonaStepResult[]
  feed?: PersonaFeedTelemetry
  discuss?: PersonaDiscussTelemetry
  trending?: PersonaTrendingTelemetry
  ui?: PersonaUiTelemetry
  usage?: PersonaUsageTelemetry
  personaCritique?: PersonaCritique
}

export interface UatRunData {
  runId: string
  generatedAt: string
  aiSummary: string
  budgetPerPersonaUsd: number
  baseURL?: string
  outDir?: string
  results: PersonaTelemetry[]
}

export interface PersonaScorecardRow {
  personaId: string
  name: string
  discipline: string
  careerStage: string
  status: "pass" | "warn" | "fail"
  durationMs: number
  feedLatencyMs: number | null
  feedItemCount: number | null
  lowQualityVenueCount: number
  templatedReasonCount: number
  anomalousBreakoutCount: number
  consoleErrorCount: number
  httpErrorCount: number
  spendUsd: number | null
  calls: number
  billingMode?: string
}

export interface RecurringIssue {
  severity: "high" | "medium"
  category: string
  description: string
  affectedPersonas: string[]
}

export interface UatSummary {
  personaCounts: { total: number; pass: number; warn: number; fail: number }
  stepCounts: { total: number; pass: number; warn: number; fail: number; skipped: number }
  totalDurationMs: number
  feedLatencyMs: { count: number; p50: number | null; max: number | null }
  totalSpendUsd: number | null
  unpricedPersonas: number
  subscriptionPersonas: number
  totalCalls: number
  totalConsoleErrors: number
  totalHttpErrors: number
  totalLowQualityVenues: number
  totalTemplatedReasons: number
  totalAnomalousBreakouts: number
  rows: PersonaScorecardRow[]
  recurringIssues: RecurringIssue[]
}

const CHINESE_CAMPUS_BULLETIN_RE =
  /(?:大学学报|学院学报|职业技术学院学报|师范学院学报|师专学报|高专学报|党校学报|教育学院学报)/

const ENGLISH_CAMPUS_OR_STUDENT_RE =
  /\b(?:(?:student|undergraduate|campus|collegiate|high\s+school|youth)\s+(?:journal|review|research|proceedings|bulletin|magazine|digest)|journal\s+of\s+(?:student|undergraduate)\b|(?:university|college)\s+(?:bulletin|student\s+journal|campus\s+journal|working\s+papers?)|proceedings\s+of\s+the\s+(?:student|undergraduate|campus))\b/i

const TEMPLATED_REASON_PATTERNS: RegExp[] = [
  /^matches the research preferences you shared with sparky\.?$/i,
  /^selected for your interest in\b/i,
  /^found in your search\.\s*sparky hasn['’]t checked its fit yet\.?$/i,
  /^matched your research interests(?: in this paper)?:?$/i,
  /^matches your (?:research )?interests\.?$/i,
  /^relevant to your (?:research|work|interests|topics?)\.?$/i,
  /^aligns with your (?:research|interests|profile)\.?$/i,
  /^recommended based on your profile\.?$/i,
]

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-or-v1-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{25,}\b/g,
  /(Bearer\s+)[A-Za-z0-9._-]{20,}/gi,
  /("api[_-]?key"\s*:\s*")[^"]{8,}(")/gi,
  /((?:x-api-key|x-goog-api-key|anthropic-api-key)\s*[:=]\s*)\S{8,}/gi,
]

/** True when a venue display name looks like a local campus/student bulletin. */
export function isLowQualityVenue(venue?: string | null): boolean {
  if (!venue) return false
  const trimmed = venue.trim()
  if (!trimmed) return false
  return CHINESE_CAMPUS_BULLETIN_RE.test(trimmed) || ENGLISH_CAMPUS_OR_STUDENT_RE.test(trimmed)
}

/** True when a Feed "Why this paper?" explanation is empty or generic boilerplate. */
export function isTemplatedReason(reason?: string | null): boolean {
  if (!reason) return true
  const trimmed = reason.trim()
  if (trimmed.length < 16) return true
  return TEMPLATED_REASON_PATTERNS.some((pattern) => pattern.test(trimmed))
}

/** True when a Trending breakout paper has an implausible year or citation count. */
export function isAnomalousBreakout(
  breakout: { title?: string; year?: number; citations?: number },
  currentYear: number = new Date().getUTCFullYear(),
): boolean {
  const citations = breakout.citations
  if (typeof citations !== "number" || !Number.isFinite(citations) || citations <= 0) return true
  if (typeof breakout.year === "number" && Number.isFinite(breakout.year)) {
    if (breakout.year > currentYear + 1 || breakout.year < currentYear - 4) return true
    const age = Math.max(0, currentYear - breakout.year)
    // OpenAlex misattributions occasionally attach textbook/dataset citations to brand-new papers.
    if (age === 0 && citations > 2500) return true
    if (age === 1 && citations > 15000) return true
  }
  return false
}

/** Redacts explicit secret values and common provider API-key shapes from text. */
export function redactReportSecrets(text: string, secrets: string[] = []): string {
  let out = text
  const uniqueSecrets = [...new Set(secrets.filter((s) => typeof s === "string" && s.trim().length >= 6))]
    .sort((a, b) => b.length - a.length)
  for (const secret of uniqueSecrets) {
    out = out.split(secret).join("[REDACTED]")
  }
  out = out.replace(SECRET_PATTERNS[0], "[REDACTED]")
  out = out.replace(SECRET_PATTERNS[1], "[REDACTED]")
  out = out.replace(SECRET_PATTERNS[2], "[REDACTED]")
  out = out.replace(SECRET_PATTERNS[3], "[REDACTED]")
  out = out.replace(SECRET_PATTERNS[4], "$1[REDACTED]")
  out = out.replace(SECRET_PATTERNS[5], "$1[REDACTED]$2")
  out = out.replace(SECRET_PATTERNS[6], "$1[REDACTED]")
  return out
}

function classifyPersonaStatus(persona: PersonaTelemetry): "pass" | "warn" | "fail" {
  const hasFailedStep = persona.steps.some((step) => step.status === "fail")
  const hasServerHttpError = (persona.ui?.httpErrors ?? []).some((e) => e.status >= 500)
  const hasEmptyKbBug =
    persona.discuss?.emptyKbHasSaveButton === true ||
    persona.discuss?.emptyKbHasLegacyPapersLink === true
  const hasOverflow =
    persona.ui?.desktopOverflow === true || persona.ui?.mobileOverflow === true

  if (hasFailedStep || hasServerHttpError || hasEmptyKbBug || hasOverflow) return "fail"

  const hasWarnStep = persona.steps.some((step) => step.status === "warn")
  const hasFeedIssues =
    (persona.feed?.lowQualityVenueCount ?? 0) > 0 ||
    (persona.feed?.templatedReasonCount ?? 0) > 0
  const hasTrendingIssues =
    (persona.trending?.anomalousBreakoutCount ?? 0) > 0 ||
    (persona.trending?.unexpectedDisciplines?.length ?? 0) > 0
  const hasUiWarnings =
    (persona.ui?.consoleErrors.length ?? 0) > 0 ||
    (persona.ui?.httpErrors.length ?? 0) > 0

  if (hasWarnStep || hasFeedIssues || hasTrendingIssues || hasUiWarnings) return "warn"
  return "pass"
}

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid]
  return Math.round((sorted[mid - 1] + sorted[mid]) / 2)
}

export function summarizeUatRun(results: PersonaTelemetry[]): UatSummary {
  const personaCounts = { total: results.length, pass: 0, warn: 0, fail: 0 }
  const stepCounts = { total: 0, pass: 0, warn: 0, fail: 0, skipped: 0 }
  let totalDurationMs = 0
  const feedLatencies: number[] = []
  let spendSum = 0
  let hasPricedSpend = false
  let unpricedPersonas = 0
  let subscriptionPersonas = 0
  let totalCalls = 0
  let totalConsoleErrors = 0
  let totalHttpErrors = 0
  let totalLowQualityVenues = 0
  let totalTemplatedReasons = 0
  let totalAnomalousBreakouts = 0

  const rows: PersonaScorecardRow[] = []

  const emptyKbBugPersonas: string[] = []
  const server5xxPersonas: string[] = []
  const client4xxPersonas: string[] = []
  const consoleErrorPersonas: string[] = []
  const overflowPersonas: string[] = []
  const slowFeedPersonas: string[] = []
  const lowQualityVenuePersonas: string[] = []
  const templatedReasonPersonas: string[] = []
  const anomalousBreakoutPersonas: string[] = []
  const failedStepPersonas: string[] = []

  for (const persona of results) {
    const status = classifyPersonaStatus(persona)
    personaCounts[status] += 1
    totalDurationMs += persona.durationMs

    for (const step of persona.steps) {
      stepCounts.total += 1
      stepCounts[step.status] += 1
    }
    if (persona.steps.some((step) => step.status === "fail")) {
      failedStepPersonas.push(persona.personaId)
    }

    const feedLatencyMs = persona.feed ? persona.feed.durationMs : null
    if (feedLatencyMs !== null) {
      feedLatencies.push(feedLatencyMs)
      if (feedLatencyMs > 30_000) slowFeedPersonas.push(persona.personaId)
    }

    const lowQuality = persona.feed?.lowQualityVenueCount ?? 0
    const templated = persona.feed?.templatedReasonCount ?? 0
    const anomalous = persona.trending?.anomalousBreakoutCount ?? 0
    const consoleCount = persona.ui?.consoleErrors.length ?? 0
    const httpErrors = persona.ui?.httpErrors ?? []
    const httpCount = httpErrors.length

    totalLowQualityVenues += lowQuality
    totalTemplatedReasons += templated
    totalAnomalousBreakouts += anomalous
    totalConsoleErrors += consoleCount
    totalHttpErrors += httpCount

    if (lowQuality > 0) lowQualityVenuePersonas.push(persona.personaId)
    if (templated > 0) templatedReasonPersonas.push(persona.personaId)
    if (anomalous > 0) anomalousBreakoutPersonas.push(persona.personaId)
    if (consoleCount > 0) consoleErrorPersonas.push(persona.personaId)
    if (httpErrors.some((e) => e.status >= 500)) server5xxPersonas.push(persona.personaId)
    else if (httpErrors.length > 0) client4xxPersonas.push(persona.personaId)

    if (persona.discuss?.emptyKbHasSaveButton || persona.discuss?.emptyKbHasLegacyPapersLink) {
      emptyKbBugPersonas.push(persona.personaId)
    }
    if (persona.ui?.desktopOverflow || persona.ui?.mobileOverflow) {
      overflowPersonas.push(persona.personaId)
    }

    const usage = persona.usage
    if (usage) {
      totalCalls += usage.calls
      if (usage.billingMode === "subscription") {
        subscriptionPersonas += 1
      }
      if (typeof usage.totalUsd === "number" && Number.isFinite(usage.totalUsd)) {
        spendSum += usage.totalUsd
        hasPricedSpend = true
      } else {
        unpricedPersonas += 1
      }
    }

    rows.push({
      personaId: persona.personaId,
      name: persona.name,
      discipline: persona.discipline,
      careerStage: persona.careerStage,
      status,
      durationMs: persona.durationMs,
      feedLatencyMs,
      feedItemCount: persona.feed ? persona.feed.itemCount : null,
      lowQualityVenueCount: lowQuality,
      templatedReasonCount: templated,
      anomalousBreakoutCount: anomalous,
      consoleErrorCount: consoleCount,
      httpErrorCount: httpCount,
      spendUsd: usage ? usage.totalUsd : null,
      calls: usage ? usage.calls : 0,
      billingMode: usage?.billingMode,
    })
  }

  const recurringIssues: RecurringIssue[] = []
  if (emptyKbBugPersonas.length > 0) {
    recurringIssues.push({
      severity: "high",
      category: "Cold-Start Discuss",
      description:
        "Empty-KB Discuss notice rendered a bogus 'Save to knowledge base' button or legacy /papers URL.",
      affectedPersonas: emptyKbBugPersonas,
    })
  }
  if (server5xxPersonas.length > 0) {
    recurringIssues.push({
      severity: "high",
      category: "Server Errors (5xx)",
      description: "One or more HTTP 5xx responses occurred during real user journeys.",
      affectedPersonas: server5xxPersonas,
    })
  }
  if (failedStepPersonas.length > 0) {
    recurringIssues.push({
      severity: "high",
      category: "Journey Failures",
      description: "One or more core workflow steps failed during execution.",
      affectedPersonas: failedStepPersonas,
    })
  }
  if (overflowPersonas.length > 0) {
    recurringIssues.push({
      severity: "high",
      category: "Responsive Layout",
      description: "Horizontal viewport overflow detected (scrollWidth > innerWidth).",
      affectedPersonas: overflowPersonas,
    })
  }
  if (slowFeedPersonas.length > 0) {
    recurringIssues.push({
      severity: "medium",
      category: "Feed Latency",
      description: "Real Home Feed refresh exceeded 30s wall-clock latency.",
      affectedPersonas: slowFeedPersonas,
    })
  }
  if (lowQualityVenuePersonas.length > 0) {
    recurringIssues.push({
      severity: "medium",
      category: "Feed Venue Quality",
      description: "Campus/student bulletins appeared in real Feed recommendations.",
      affectedPersonas: lowQualityVenuePersonas,
    })
  }
  if (templatedReasonPersonas.length > 0) {
    recurringIssues.push({
      severity: "medium",
      category: "Feed Explanations",
      description: "Generic or templated 'Why this paper?' explanations were shown instead of grounded rationales.",
      affectedPersonas: templatedReasonPersonas,
    })
  }
  if (anomalousBreakoutPersonas.length > 0) {
    recurringIssues.push({
      severity: "medium",
      category: "Trending Breakouts",
      description: "Anomalous citation counts or out-of-window years appeared in Trending breakout papers.",
      affectedPersonas: anomalousBreakoutPersonas,
    })
  }
  if (consoleErrorPersonas.length > 0) {
    recurringIssues.push({
      severity: "medium",
      category: "Browser Console",
      description: "Unhandled console/page errors fired in Chromium during user flows.",
      affectedPersonas: consoleErrorPersonas,
    })
  }
  if (client4xxPersonas.length > 0) {
    recurringIssues.push({
      severity: "medium",
      category: "HTTP 4xx Responses",
      description: "Client-visible HTTP 4xx responses occurred during user navigation.",
      affectedPersonas: client4xxPersonas,
    })
  }

  return {
    personaCounts,
    stepCounts,
    totalDurationMs,
    feedLatencyMs: {
      count: feedLatencies.length,
      p50: median(feedLatencies),
      max: feedLatencies.length > 0 ? Math.max(...feedLatencies) : null,
    },
    totalSpendUsd: hasPricedSpend ? Number(spendSum.toFixed(6)) : null,
    unpricedPersonas,
    subscriptionPersonas,
    totalCalls,
    totalConsoleErrors,
    totalHttpErrors,
    totalLowQualityVenues,
    totalTemplatedReasons,
    totalAnomalousBreakouts,
    rows,
    recurringIssues,
  }
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim()
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "—"
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function formatUsd(usd: number | null, billingMode?: string): string {
  if (billingMode === "subscription" && (usd === null || usd === 0)) return "Sub plan"
  if (usd === null || !Number.isFinite(usd)) return "N/A"
  if (usd === 0) return "$0.00"
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  return `$${usd.toFixed(3)}`
}

function statusBadge(status: "pass" | "warn" | "fail" | "skipped"): string {
  if (status === "pass") return "PASS"
  if (status === "warn") return "WARN"
  if (status === "fail") return "FAIL"
  return "SKIP"
}

export function renderUatMarkdownReport(run: UatRunData, secrets: string[] = []): string {
  const summary = summarizeUatRun(run.results)
  const lines: string[] = []

  lines.push("# SciSpark 5-Persona Live Real-Data UAT Report")
  lines.push("")
  lines.push(`- **Run ID**: \`${run.runId}\``)
  lines.push(`- **Generated**: ${run.generatedAt}`)
  lines.push(`- **Real AI Connection**: ${run.aiSummary}`)
  lines.push(`- **Per-Persona Budget Cap**: $${run.budgetPerPersonaUsd.toFixed(2)}`)
  lines.push(
    `- **Scorecard**: ${summary.personaCounts.pass} PASS · ${summary.personaCounts.warn} WARN · ${summary.personaCounts.fail} FAIL (${summary.personaCounts.total} personas, ${summary.stepCounts.pass}/${summary.stepCounts.total} steps passed)`,
  )
  lines.push(
    `- **Feed Latency (p50 / max)**: ${formatDuration(summary.feedLatencyMs.p50)} / ${formatDuration(summary.feedLatencyMs.max)} (${summary.feedLatencyMs.count} measured)`,
  )
  const spendNote =
    summary.totalSpendUsd !== null
      ? `${formatUsd(summary.totalSpendUsd)} across ${summary.totalCalls} calls${summary.subscriptionPersonas > 0 ? ` (+ ${summary.subscriptionPersonas} subscription-plan persona(s))` : ""}`
      : summary.subscriptionPersonas > 0
        ? `Subscription plan (${summary.totalCalls} calls)`
        : `Unavailable (${summary.totalCalls} calls)`
  lines.push(`- **Observed AI Usage**: ${spendNote}`)
  lines.push(
    `- **Runtime Signals**: ${summary.totalConsoleErrors} console errors · ${summary.totalHttpErrors} HTTP >= 400 · ${summary.totalLowQualityVenues} low-quality venues · ${summary.totalTemplatedReasons} templated reasons · ${summary.totalAnomalousBreakouts} anomalous breakouts`,
  )
  lines.push("")

  // Executive Scorecard
  lines.push("## Executive Scorecard")
  lines.push("")
  lines.push(
    "| Persona | Discipline & Stage | Status | Feed Latency & Quality | Discuss | Trending | UI / Responsive | Spend & Calls |",
  )
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |")

  for (let i = 0; i < run.results.length; i++) {
    const p = run.results[i]
    const row = summary.rows[i]
    const feedCell = p.feed
      ? `${formatDuration(p.feed.durationMs)} · ${p.feed.itemCount} papers (${p.feed.lowQualityVenueCount} low-q, ${p.feed.templatedReasonCount} templated)`
      : "—"
    const discussCell = p.discuss
      ? [
          p.discuss.emptyKbHasSaveButton ? "BAD empty-KB save btn" : null,
          p.discuss.emptyKbHasLegacyPapersLink ? "BAD /papers link" : null,
          p.discuss.dualSourceCitedKb > 0 || p.discuss.dualSourceCitedSearch > 0
            ? `KB:${p.discuss.dualSourceCitedKb} / Search:${p.discuss.dualSourceCitedSearch}`
            : null,
        ]
          .filter(Boolean)
          .join("; ") || "OK"
      : "—"
    const trendingCell = p.trending
      ? `${p.trending.inferredDisciplines.join(", ") || "None"} · ${p.trending.topicCount} topics · ${p.trending.breakoutCount} breakouts${p.trending.anomalousBreakoutCount > 0 ? ` (${p.trending.anomalousBreakoutCount} anomalous)` : ""}`
      : "—"
    const uiFlags: string[] = []
    if (p.ui) {
      uiFlags.push(`${p.ui.consoleErrors.length} console`)
      uiFlags.push(`${p.ui.httpErrors.length} http`)
      if (p.ui.desktopOverflow) uiFlags.push("desktop-overflow")
      if (p.ui.mobileOverflow) uiFlags.push("mobile-overflow")
    }
    const uiCell = uiFlags.length > 0 ? uiFlags.join(", ") : "—"
    const spendCell = `${formatUsd(row.spendUsd, row.billingMode)} (${row.calls})`

    lines.push(
      `| **${escapeCell(p.name)}** (\`${p.personaId}\`) | ${escapeCell(p.discipline)} · ${escapeCell(p.careerStage)} | **${statusBadge(row.status)}** | ${escapeCell(feedCell)} | ${escapeCell(discussCell)} | ${escapeCell(trendingCell)} | ${escapeCell(uiCell)} | ${escapeCell(spendCell)} |`,
    )
  }
  lines.push("")

  // Cross-Persona Action List
  lines.push("## Prioritized Cross-Persona Findings")
  lines.push("")
  if (summary.recurringIssues.length === 0) {
    lines.push("No automated cross-persona regressions detected across the executed journeys.")
  } else {
    for (const issue of summary.recurringIssues) {
      const sev = issue.severity === "high" ? "HIGH" : "MEDIUM"
      lines.push(
        `- **[${sev}] ${issue.category}** (${issue.affectedPersonas.join(", ")}): ${issue.description}`,
      )
    }
  }
  lines.push("")

  // Per-Persona Deep Dives
  lines.push("## Per-Persona Deep Dives")
  lines.push("")

  for (let i = 0; i < run.results.length; i++) {
    const p = run.results[i]
    const row = summary.rows[i]
    lines.push(`### ${p.name} (\`${p.personaId}\`) — ${p.discipline} · ${p.careerStage} [${statusBadge(row.status)}]`)
    lines.push("")
    lines.push(
      `Duration: ${formatDuration(p.durationMs)} · Spend: ${formatUsd(row.spendUsd, row.billingMode)} (${row.calls} calls)`,
    )
    lines.push("")

    if (p.steps.length > 0) {
      lines.push("#### Journey Steps")
      lines.push("")
      lines.push("| Step | Status | Duration | Detail |")
      lines.push("| --- | --- | --- | --- |")
      for (const step of p.steps) {
        lines.push(
          `| ${escapeCell(step.name)} | ${statusBadge(step.status)} | ${formatDuration(step.durationMs)} | ${escapeCell(step.detail)} |`,
        )
      }
      lines.push("")
    }

    if (p.feed) {
      lines.push("#### Feed Evidence")
      lines.push("")
      lines.push(
        `- Track: ${p.feed.trackName ?? "All"} · Latency: ${formatDuration(p.feed.durationMs)} · Items: ${p.feed.itemCount} · Low-quality venues: ${p.feed.lowQualityVenueCount} · Templated reasons: ${p.feed.templatedReasonCount}`,
      )
      if (p.feed.sampleItems.length > 0) {
        lines.push("")
        lines.push("| Paper | Venue | Score | Why this paper? |")
        lines.push("| --- | --- | --- | --- |")
        for (const item of p.feed.sampleItems.slice(0, 6)) {
          const scoreStr = typeof item.score === "number" ? item.score.toFixed(2) : "—"
          lines.push(
            `| ${escapeCell(item.title)} | ${escapeCell(item.venue ?? "Unknown")} | ${scoreStr} | ${escapeCell(item.reason ?? "—")} |`,
          )
        }
      }
      lines.push("")
    }

    if (p.discuss) {
      lines.push("#### Discuss & Citation Evidence")
      lines.push("")
      lines.push(
        `- Empty-KB save button leaked: ${p.discuss.emptyKbHasSaveButton ? "YES (BUG)" : "No"} · Legacy /papers link: ${p.discuss.emptyKbHasLegacyPapersLink ? "YES (BUG)" : "No"} · Dual-source citations: ${p.discuss.dualSourceCitedKb} KB + ${p.discuss.dualSourceCitedSearch} search`,
      )
      if (p.discuss.sampleAnswer.trim()) {
        const excerpt = p.discuss.sampleAnswer.trim().slice(0, 600)
        lines.push("")
        lines.push("> " + excerpt.replace(/\r?\n/g, "\n> "))
      }
      lines.push("")
    }

    if (p.trending) {
      lines.push("#### Trending Evidence")
      lines.push("")
      lines.push(
        `- Inferred disciplines: ${p.trending.inferredDisciplines.join(", ") || "None"} · Topics: ${p.trending.topicCount} · Breakouts: ${p.trending.breakoutCount} (${p.trending.anomalousBreakoutCount} anomalous)`,
      )
      if (p.trending.sampleBreakouts.length > 0) {
        lines.push("")
        lines.push("| Breakout Paper | Year | Citations |")
        lines.push("| --- | --- | --- |")
        for (const b of p.trending.sampleBreakouts.slice(0, 5)) {
          lines.push(`| ${escapeCell(b.title)} | ${b.year ?? "—"} | ${b.citations} |`)
        }
      }
      lines.push("")
    }

    if (p.ui) {
      lines.push("#### UI, Dark Mode, Mobile & Errors")
      lines.push("")
      lines.push(
        `- Console errors: ${p.ui.consoleErrors.length} · HTTP >= 400: ${p.ui.httpErrors.length} · Desktop overflow: ${p.ui.desktopOverflow ? "YES" : "No"} · Mobile (390px) overflow: ${p.ui.mobileOverflow ? "YES" : "No"}`,
      )
      for (const err of p.ui.consoleErrors.slice(0, 5)) {
        lines.push(`  - Console: \`${escapeCell(err.slice(0, 200))}\``)
      }
      for (const err of p.ui.httpErrors.slice(0, 5)) {
        lines.push(`  - HTTP ${err.status}: \`${escapeCell(err.url)}\``)
      }
      if (p.ui.screenshots.length > 0) {
        lines.push("")
        lines.push("**Screenshots**:")
        for (const shot of p.ui.screenshots) {
          lines.push(`- [${escapeCell(shot.label)}](${shot.path})`)
        }
      }
      lines.push("")
    }

    if (p.personaCritique) {
      lines.push("#### Virtual Researcher Feedback (First-Person)")
      lines.push("")
      lines.push(`- **Verdict**: ${p.personaCritique.verdict}`)
      if (p.personaCritique.warning) {
        lines.push(`- **Note**: ${p.personaCritique.warning}`)
      }
      if (p.personaCritique.strengths.length > 0) {
        lines.push("- **Strengths**:")
        for (const item of p.personaCritique.strengths) lines.push(`  - ${item}`)
      }
      if (p.personaCritique.painPoints.length > 0) {
        lines.push("- **Pain Points**:")
        for (const item of p.personaCritique.painPoints) lines.push(`  - ${item}`)
      }
      if (p.personaCritique.topFixes.length > 0) {
        lines.push("- **Top Requested Fixes**:")
        for (const item of p.personaCritique.topFixes) lines.push(`  - ${item}`)
      }
      lines.push("")
    }
  }

  return redactReportSecrets(lines.join("\n"), secrets)
}
