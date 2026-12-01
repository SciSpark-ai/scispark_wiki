#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, posix, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { chromium } from "@playwright/test"
import {
  assertSafeSandboxRoot,
  cleanupSandboxDir,
  loadPersonas,
  parseSandboxArgs,
  resolveRealAiConfig,
  seedSandboxPersonas,
  startSandboxServer,
} from "./runtime.mjs"
import { evaluatePersonaFeedback } from "./evaluate.mjs"
import {
  isAnomalousBreakout,
  isLowQualityVenue,
  isTemplatedReason,
  redactReportSecrets,
  renderUatMarkdownReport,
  summarizeUatRun,
} from "../../src/lib/sandbox/report.ts"

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)))

function printUsage() {
  console.log(`SciSpark 5-Persona Live Real-Data UAT Runner (npm run sandbox:uat)

Drives a real Chromium browser against an isolated disposable SciSpark sandbox
talking to real scholarly APIs (OpenAlex / arXiv / PubMed / Semantic Scholar)
and your real configured AI provider or local Claude Code / Codex subscription.
ZERO fake LLM mocks, ZERO real-vault mutations.

Usage:
  npm run sandbox:uat -- [options]
  node scripts/sandbox/run-live-uat.mjs [options]

Real AI Connection Options (pick ONE — required unless --help):
  --engine <claude-code|codex>        Use local subscription CLI (Claude Code or Codex)
  --provider <anthropic|openai|openrouter|google>
                                      Direct API provider (paired with env API key:
                                      SCISPARK_SANDBOX_API_KEY, ANTHROPIC_API_KEY,
                                      OPENAI_API_KEY, OPENROUTER_API_KEY, GEMINI_API_KEY)
  --base-url <url>                    Optional custom OpenAI-compatible base URL
  --strong-model <model>              Optional strong-tier model override
  --fast-model <model>                Optional fast-tier model override
  --copy-ai-from-vault                Read AI key/settings from ~/SciSpark/vault (read-only)
                                      into the disposable sandbox with capped budget

Run & Filtering Options:
  --persona <id[,id...]>              Run specific persona(s) (repeatable/comma-separated):
                                      mech-undergrad, neuro-phd, biochem-postdoc,
                                      psych-clinician, math-pi (default: all 5)
  --budget <usd>                      Per-persona daily budget cap in USD (default: 1.50)
  --out <dir>                         Output directory for report.md, metrics.json, screenshots
                                      (default: test-results/persona-uat-<timestamp>)
  --dir <path>                        Custom disposable sandbox root under tmpdir
  --port <port>                       Fixed loopback port (default: auto-assigned free port)
  --dev                               Force next dev instead of prebuilt next start
  --headed                            Show live Chromium browser window during UAT
  --skip-judge                        Skip LLM-as-Persona qualitative critique step
  --keep                              Keep disposable sandbox /tmp directory after run
  --help, -h                          Show this help message and exit 0

Examples:
  npm run sandbox:uat -- --engine claude-code --persona mech-undergrad --budget 1.0
  SCISPARK_SANDBOX_PROVIDER=anthropic SCISPARK_SANDBOX_API_KEY=sk-ant-... \\
    npm run sandbox:uat -- --budget 1.5 --out test-results/uat-latest
  npm run sandbox:uat -- --copy-ai-from-vault --headed --keep`)
}

function makeTimestampSlug(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0")
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    "-",
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join("")
}

function sanitizeSlug(label) {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "step"
}

function isExpectedColdStartVault404(status, url) {
  return status === 404 && url.includes("/api/vault/file")
}

async function measureStep(steps, name, fn) {
  const t0 = Date.now()
  try {
    const res = await fn()
    const durationMs = Date.now() - t0
    if (res && typeof res === "object" && "status" in res && "detail" in res) {
      steps.push({
        name,
        status: res.status,
        durationMs,
        detail: String(res.detail),
        ...(res.metrics ? { metrics: res.metrics } : {}),
      })
      return res
    }
    steps.push({
      name,
      status: "pass",
      durationMs,
      detail: typeof res === "string" && res.trim() ? res.trim() : "Completed",
    })
    return res
  } catch (err) {
    const durationMs = Date.now() - t0
    const message = err instanceof Error ? err.message : String(err)
    steps.push({
      name,
      status: "fail",
      durationMs,
      detail: message.slice(0, 320),
    })
    return { status: "fail", detail: message }
  }
}

async function takeShot(page, personaId, outDir, ui, seq, label) {
  const fileName = `${String(seq).padStart(2, "0")}-${sanitizeSlug(label)}.png`
  const personaShotsDir = join(outDir, "screenshots", personaId)
  await mkdir(personaShotsDir, { recursive: true })
  const absPath = join(personaShotsDir, fileName)
  try {
    await page.screenshot({ path: absPath, fullPage: true, timeout: 20_000 })
    const relPath = posix.join("screenshots", personaId, fileName)
    ui.screenshots.push({ label, path: relPath })
  } catch {
    // Fallback to viewport screenshot if full-page capture times out on tall/sticky pages
    try {
      await page.screenshot({ path: absPath, fullPage: false, timeout: 10_000 })
      const relPath = posix.join("screenshots", personaId, fileName)
      ui.screenshots.push({ label: `${label} (viewport)`, path: relPath })
    } catch {
      // Never abort UAT over a screenshot failure
    }
  }
}

async function checkHorizontalOverflow(page) {
  try {
    return await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
  } catch {
    return false
  }
}

async function readVaultJsonFromPage(page, vaultPath) {
  return page.evaluate(async (path) => {
    const res = await fetch(`/api/vault/file?path=${encodeURIComponent(path)}`, { cache: "no-store" })
    if (!res.ok) return null
    const text = await res.text()
    try {
      return JSON.parse(text)
    } catch {
      return null
    }
  }, vaultPath)
}

async function listVaultPathsFromPage(page, prefix) {
  return page.evaluate(async (p) => {
    const res = await fetch(`/api/vault/list?prefix=${encodeURIComponent(p)}`, { cache: "no-store" })
    if (!res.ok) return []
    const data = await res.json()
    return Array.isArray(data.paths) ? data.paths : []
  }, prefix)
}

async function readUsageFromPage(page) {
  try {
    const data = await page.evaluate(async () => {
      const res = await fetch("/api/usage", { cache: "no-store" })
      if (!res.ok) return null
      return res.json()
    })
    if (!data || !data.summary) return { totalUsd: null, calls: 0 }
    const sub = data.summary.subscription
    const recentCount = Array.isArray(data.recentRuns) ? data.recentRuns.length : 0
    const skillCount = Array.isArray(data.summary.today?.bySkill) ? data.summary.today.bySkill.length : 0
    const calls = sub ? sub.calls : Math.max(recentCount, skillCount)
    return {
      totalUsd: typeof data.summary.today?.totalUsd === "number" ? data.summary.today.totalUsd : null,
      calls,
      ...(sub ? { billingMode: "subscription" } : {}),
    }
  } catch {
    return { totalUsd: null, calls: 0 }
  }
}

function primaryFeedReason(item) {
  const assessment = item?.ranking?.assessment
  const whyMatch = typeof assessment?.whyMatch === "string" ? assessment.whyMatch.trim() : ""
  if (whyMatch) return whyMatch
  const evidence = [
    assessment?.question?.grade > 0 ? assessment?.question?.evidence : "",
    assessment?.topic?.grade > 0 ? assessment?.topic?.evidence : "",
    assessment?.matches?.[0]?.evidence ?? "",
    assessment?.approach?.grade > 0 ? assessment?.approach?.evidence : "",
  ].find((entry) => typeof entry === "string" && entry.trim().length >= 8)
  if (evidence) return evidence.trim()
  const topics = Array.isArray(item?.ranking?.matchedTopics) ? item.ranking.matchedTopics.slice(0, 2) : []
  if (topics.length > 0) return `Selected for your interest in ${topics.join(" and ")}.`
  return "Matches the research preferences you shared with Sparky."
}

function analyzeFeedJson(feedJson, durationMs, trackName) {
  const items = Array.isArray(feedJson?.items) ? feedJson.items : []
  let lowQualityVenueCount = 0
  let templatedReasonCount = 0
  const sampleItems = []

  for (const item of items) {
    const paper = item?.paper ?? {}
    const venue = typeof paper.venue === "string" ? paper.venue : undefined
    const reason = primaryFeedReason(item)
    if (isLowQualityVenue(venue)) lowQualityVenueCount += 1
    if (isTemplatedReason(reason)) templatedReasonCount += 1
    if (sampleItems.length < 8) {
      sampleItems.push({
        title: String(paper.title ?? "Untitled"),
        venue,
        score: typeof item?.ranking?.finalScore === "number"
          ? item.ranking.finalScore
          : typeof item?.score === "number"
            ? item.score
            : undefined,
        reason,
        year: typeof paper.year === "number" ? paper.year : undefined,
        dateStatus: item?.ranking?.dateStatus,
      })
    }
  }

  return {
    durationMs,
    itemCount: items.length,
    lowQualityVenueCount,
    templatedReasonCount,
    sampleItems,
    ...(trackName ? { trackName } : {}),
  }
}

function analyzeTrendingBoard(boardJson, expectedFields = []) {
  const anchors = Array.isArray(boardJson?.anchors) ? boardJson.anchors : []
  const topics = Array.isArray(boardJson?.topics) ? boardJson.topics : []
  const breakouts = Array.isArray(boardJson?.breakouts) ? boardJson.breakouts : []
  const inferredDisciplines = anchors.map((a) => String(a.label ?? "")).filter(Boolean)

  const expectedLower = expectedFields.map((f) => f.toLowerCase())
  const unexpectedDisciplines =
    expectedLower.length > 0
      ? inferredDisciplines.filter(
          (label) =>
            !expectedLower.some(
              (exp) => label.toLowerCase().includes(exp) || exp.includes(label.toLowerCase()),
            ),
        )
      : []

  let anomalousBreakoutCount = 0
  const sampleBreakouts = []
  for (const b of breakouts) {
    const rec = b?.record ?? b?.paper ?? b ?? {}
    const title = String(rec.title ?? "Untitled")
    const year = typeof rec.year === "number"
      ? rec.year
      : typeof b?.year === "number"
        ? b.year
        : undefined
    const citations = typeof b?.citationCount === "number"
      ? b.citationCount
      : typeof rec.citationCount === "number"
        ? rec.citationCount
        : typeof b?.citations === "number"
          ? b.citations
          : 0
    const venue = typeof rec.venue === "string" ? rec.venue : undefined
    if (isAnomalousBreakout({ title, year, citations })) anomalousBreakoutCount += 1
    if (sampleBreakouts.length < 6) {
      sampleBreakouts.push({ title, year, citations, ...(venue ? { venue } : {}) })
    }
  }

  return {
    inferredDisciplines,
    topicCount: topics.length,
    breakoutCount: breakouts.length,
    anomalousBreakoutCount,
    sampleBreakouts,
    ...(unexpectedDisciplines.length > 0 ? { unexpectedDisciplines } : {}),
  }
}

async function waitForAppSettled(page, timeoutMs = 20_000) {
  await page
    .waitForFunction(
      () => {
        const text = document.body?.innerText ?? ""
        return !text.includes("Opening your local profile…") && !/^\s*Loading…\s*$/m.test(text)
      },
      null,
      { timeout: timeoutMs },
    )
    .catch(() => null)
  await page.waitForTimeout(300)
}

async function enableToolViaUi(page, baseURL, toolName) {
  await page.goto(`${baseURL}/tools`, { waitUntil: "domcontentloaded", timeout: 30_000 })
  await page.locator("h1").first().waitFor({ timeout: 20_000 })
  await waitForAppSettled(page)
  await page.waitForFunction(
    () => !document.body.innerText.includes("Loading tools…"),
    null,
    { timeout: 20_000 },
  ).catch(() => null)

  // Check if already installed on the Tools page
  const installedCard = page.locator("article").filter({ hasText: toolName }).first()
  if (await installedCard.isVisible().catch(() => false)) {
    const cardText = await installedCard.innerText().catch(() => "")
    if (/\bEnabled\b/i.test(cardText)) {
      return { ok: true, method: "already-enabled" }
    }
    const manageBtn = installedCard.getByRole("button", { name: /^Manage$/i }).first()
    if (await manageBtn.isVisible().catch(() => false)) {
      await manageBtn.click()
      const dialog = page.getByRole("dialog", { name: toolName }).first()
      await dialog.waitFor({ timeout: 10_000 })
      const enableBtn = dialog.getByRole("button", { name: /^Enable tool$/i }).first()
      await enableBtn.waitFor({ timeout: 10_000 })
      await enableBtn.click()
      await dialog.getByText(/Change saved for this profile/i).waitFor({ timeout: 15_000 }).catch(() => null)
      const closeBtn = dialog.getByRole("button", { name: /^Close$/i }).first()
      if (await closeBtn.isVisible().catch(() => false)) await closeBtn.click()
      return { ok: true, method: "tools-manage-ui" }
    }
  }

  // Otherwise open "Add tools" dialog and add the built-in SciSpark tool
  const addToolsBtn = page.getByRole("button", { name: /^(?:Add tools|Choose tools)$/i }).first()
  await addToolsBtn.waitFor({ timeout: 15_000 })
  await addToolsBtn.click()
  const dialog = page.getByRole("dialog", { name: /^Add tools$/i }).first()
  await dialog.waitFor({ timeout: 10_000 })

  const candidateCard = dialog.locator("article").filter({ hasText: toolName }).first()
  await candidateCard.waitFor({ timeout: 15_000 })
  const addBtn = candidateCard.getByRole("button", { name: /^Add tool$/i }).first()
  await addBtn.click()
  await dialog.getByText(/added to Tools/i).waitFor({ timeout: 20_000 })
  const closeBtn = dialog.getByRole("button", { name: /^Close$/i }).first()
  if (await closeBtn.isVisible().catch(() => false)) await closeBtn.click()
  await page.waitForTimeout(300)
  return { ok: true, method: "tools-add-ui" }
}

async function loginAsPersona(page, baseURL, persona) {
  await page.goto(baseURL, { waitUntil: "domcontentloaded", timeout: 30_000 })
  await page.getByRole("heading", { name: "Choose your profile" }).waitFor({ timeout: 25_000 })
  const profilesContainer = page.locator('[aria-label="Local profiles"]')
  const personaButton = profilesContainer.locator("button", { hasText: persona.name }).first()
  await personaButton.waitFor({ timeout: 15_000 })
  await Promise.all([
    page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => null),
    personaButton.click(),
  ])
  await page.locator("aside").first().waitFor({ timeout: 25_000 })
  await waitForAppSettled(page)
}

async function waitForChatIdle(page, timeoutMs = 150_000) {
  const textarea = page.locator('textarea[aria-label="Message Sparky"]')
  await textarea.waitFor({ timeout: 20_000 })
  await page.waitForFunction(
    () => {
      const box = document.querySelector('textarea[aria-label="Message Sparky"]')
      if (!box || box.hasAttribute("disabled")) return false
      const statusText = Array.from(document.querySelectorAll('[role="status"]'))
        .map((el) => el.textContent ?? "")
        .join(" ")
      if (/\b(?:Thinking|Searching|Selecting|Writing|Starting|Preparing)\b/i.test(statusText)) {
        return false
      }
      return true
    },
    null,
    { timeout: timeoutMs },
  )
  await page.waitForTimeout(400)
}

async function submitChatPrompt(page, text, timeoutMs = 150_000) {
  const textarea = page.locator('textarea[aria-label="Message Sparky"]')
  await textarea.waitFor({ timeout: 20_000 })
  await textarea.fill(text)
  const sendBtn = page.locator('button[aria-label="Send"]')
  await sendBtn.waitFor({ timeout: 10_000 })
  await sendBtn.click()
  await page.waitForTimeout(600)
  await waitForChatIdle(page, timeoutMs)
}

async function readLatestChatSession(page) {
  const paths = await listVaultPathsFromPage(page, ".scispark/chats/")
  const sessions = []
  for (const p of paths) {
    if (!p.endsWith(".json")) continue
    const doc = await readVaultJsonFromPage(page, p)
    if (doc && typeof doc.id === "string") sessions.push(doc)
  }
  sessions.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))
  return sessions[0] ?? null
}

async function runHomeFeedRefresh(page, baseURL, { projectId = null, trackName = "All", timeoutMs = 260_000 } = {}) {
  const targetUrl = projectId ? `${baseURL}/?project=${encodeURIComponent(projectId)}` : baseURL
  await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30_000 })
  await page.locator("h1").first().waitFor({ timeout: 20_000 })

  const refreshBtn = page.getByRole("button", { name: /^Refresh feed$/i }).first()
  await refreshBtn.waitFor({ timeout: 20_000 })
  await page.waitForFunction(
    () => {
      const buttons = Array.from(document.querySelectorAll("button"))
      const btn = buttons.find((b) => /^Refresh feed$/i.test((b.textContent ?? "").trim()))
      return Boolean(btn && !btn.disabled)
    },
    null,
    { timeout: 20_000 },
  )

  const t0 = Date.now()
  await refreshBtn.click()

  // Wait until Refresh button leaves "Refreshing…" state (returns to "Refresh feed" or alert appears)
  await page.waitForTimeout(500)
  await page.waitForFunction(
    () => {
      const buttons = Array.from(document.querySelectorAll("button"))
      const refreshing = buttons.some((b) => /Refreshing/i.test(b.textContent ?? ""))
      const checking = buttons.some((b) => /Checking refresh/i.test(b.textContent ?? ""))
      return !refreshing && !checking
    },
    null,
    { timeout: timeoutMs },
  )
  const durationMs = Date.now() - t0
  await page.waitForTimeout(400)

  const cachePath = projectId ? `.scispark/feed/projects/${projectId}.json` : ".scispark/feed/latest.json"
  const feedJson = await readVaultJsonFromPage(page, cachePath)
  const alertText = await page.locator('[role="alert"]').first().textContent().catch(() => null)
  const feedTelemetry = analyzeFeedJson(feedJson, durationMs, trackName)
  return { feedTelemetry, feedJson, alertText }
}

async function runTrendingCheck(page, baseURL, expectedFields = [], timeoutMs = 120_000) {
  await page.goto(`${baseURL}/trending`, { waitUntil: "domcontentloaded", timeout: 30_000 })
  await page.locator("h1").first().waitFor({ timeout: 20_000 })
  await waitForAppSettled(page)

  // Wait for either the 1-click Enable Trending setup card, the loaded board, or an error alert
  await page.waitForFunction(
    () => {
      const buttons = Array.from(document.querySelectorAll("button"))
      if (buttons.some((b) => /^Enable Trending$/i.test((b.textContent ?? "").trim()))) return true
      if (document.querySelector("#trending-topics-heading")) return true
      const alert = document.querySelector('[role="alert"]')
      if (alert && (alert.textContent ?? "").trim().length > 0) return true
      return false
    },
    null,
    { timeout: 30_000 },
  ).catch(() => null)

  let enabledViaUi = false
  const enableBtn = page.getByRole("button", { name: /^Enable Trending$/i }).first()
  if (await enableBtn.isVisible().catch(() => false)) {
    await enableBtn.click()
    enabledViaUi = true
    await page.waitForTimeout(500)
  } else {
    const refreshBtn = page.getByRole("button", { name: /^Refresh$/i }).first()
    const hasTopicsNow = await page.locator("#trending-topics-heading").isVisible().catch(() => false)
    if (!hasTopicsNow && (await refreshBtn.isVisible().catch(() => false)) && (await refreshBtn.isEnabled().catch(() => false))) {
      await refreshBtn.click()
    }
  }

  await page.waitForFunction(
    () => {
      const alert = document.querySelector('[role="alert"]')
      if (alert && (alert.textContent ?? "").trim().length > 0) return true
      const loading = document.body.innerText.includes("Refreshing") || document.body.innerText.includes("Loading trending") || document.body.innerText.includes("Enabling…")
      const ready = Boolean(document.querySelector("#trending-topics-heading"))
      return !loading && ready
    },
    null,
    { timeout: timeoutMs },
  )
  await page.waitForTimeout(400)

  const alertText = await page.locator('[role="alert"]').first().textContent().catch(() => null)
  const boardJson = await readVaultJsonFromPage(page, ".scispark/trending/dashboard.json")
  const trendingTelemetry = analyzeTrendingBoard(boardJson, expectedFields)
  return { trendingTelemetry, boardJson, alertText, enabledViaUi }
}

async function runMechUndergradJourney({ page, baseURL, persona, outDir, telemetry, ui }) {
  let shot = 1
  const { steps } = telemetry

  await measureStep(steps, "Cold-start empty-KB Discuss safety check", async () => {
    await page.goto(`${baseURL}/chat`, { waitUntil: "domcontentloaded", timeout: 30_000 })
    await waitForChatIdle(page)
    await takeShot(page, persona.id, outDir, ui, shot++, "chat-coldstart-welcome")

    await submitChatPrompt(page, persona.journey.discussPrompt, 90_000)
    await takeShot(page, persona.id, outDir, ui, shot++, "empty-kb-notice")

    const conversationText = await page.locator('[aria-label="Conversation"]').innerText().catch(() => "")
    const hasSaveBtn = (await page.getByRole("button", { name: /Save to knowledge base/i }).count()) > 0
    const hasLegacyPapers =
      conversationText.includes("/papers") ||
      (await page.locator('[aria-label="Conversation"] a[href="/papers"]').count()) > 0
    const findBtn = page.getByRole("button", { name: /Find papers for this question/i })
    const findBtnVisible = await findBtn.isVisible().catch(() => false)

    telemetry.discuss = {
      emptyKbHasSaveButton: hasSaveBtn,
      emptyKbHasLegacyPapersLink: hasLegacyPapers,
      emptyKbActionFound: findBtnVisible,
      dualSourceCitedKb: 0,
      dualSourceCitedSearch: 0,
      sampleAnswer: conversationText.slice(0, 500),
    }

    if (hasSaveBtn || hasLegacyPapers) {
      return {
        status: "fail",
        detail: `Empty-KB regression: saveButton=${hasSaveBtn}, legacyPapersLink=${hasLegacyPapers}`,
      }
    }
    if (!findBtnVisible) {
      return { status: "warn", detail: "Empty-KB notice safe, but inline 'Find papers for this question' button was not visible." }
    }
    return { status: "pass", detail: "Zero bogus Save button, zero /papers link, inline 'Find papers for this question' CTA visible." }
  })

  let savedPaperFromSearch = false
  await measureStep(steps, "Inline Find papers -> save 1st paper to KB", async () => {
    const findBtn = page.getByRole("button", { name: /Find papers for this question/i })
    if (!(await findBtn.isVisible().catch(() => false))) {
      return { status: "skipped", detail: "Inline Find papers CTA unavailable." }
    }
    const httpErrorsBefore = ui.httpErrors.length
    await findBtn.click()
    await page.waitForFunction(
      () =>
        Boolean(document.querySelector('section[aria-label="Saved paper results"]')) ||
        Boolean(document.querySelector('[role="alert"]')),
      null,
      { timeout: 150_000 },
    )
    const firstAlert = await page.locator('[role="alert"]').first().textContent().catch(() => null)
    const hasResults = await page.locator('section[aria-label="Saved paper results"]').isVisible().catch(() => false)
    if (firstAlert && !hasResults) {
      return { status: "fail", detail: `Inline Find papers failed (should auto-enable without 409): ${firstAlert.trim().slice(0, 220)}` }
    }
    const new409s = ui.httpErrors.slice(httpErrorsBefore).filter((e) => e.status === 409)
    await waitForChatIdle(page)
    await takeShot(page, persona.id, outDir, ui, shot++, "search-results")

    const resultButtons = page.locator('section[aria-label="Saved paper results"] button[aria-label^="Open "]')
    const count = await resultButtons.count()
    if (count === 0) {
      return { status: "fail", detail: "Find papers returned 0 real papers." }
    }
    const firstLabel = await resultButtons.first().getAttribute("aria-label")
    const chatUrl = page.url()
    await resultButtons.first().click()
    await page.waitForURL(/\/paper\//, { timeout: 25_000 })
    await waitForAppSettled(page)

    const saveBtn = page.locator('[aria-label="Paper actions"] button[aria-label="Save"]').first()
    if (await saveBtn.isVisible().catch(() => false)) {
      await saveBtn.click()
      await page.locator('[aria-label="Paper actions"] button[aria-label="Saved"]').first().waitFor({ timeout: 20_000 })
    }
    savedPaperFromSearch = true
    await takeShot(page, persona.id, outDir, ui, shot++, "saved-first-paper")

    // Return to the exact chat session for follow-up
    await page.goto(chatUrl, { waitUntil: "domcontentloaded", timeout: 30_000 })
    await waitForChatIdle(page)
    return {
      status: new409s.length > 0 ? "fail" : "pass",
      detail: `1-click auto-enabled Find papers (HTTP 409s=${new409s.length}), found ${count} real papers, and saved first (${firstLabel ?? "paper"}).`,
    }
  })

  await measureStep(steps, "Discuss follow-up after saving 1st paper", async () => {
    if (!savedPaperFromSearch) {
      return { status: "skipped", detail: "Skipped follow-up because Find papers did not save a paper." }
    }
    await submitChatPrompt(page, persona.journey.comparisonPrompt, 150_000)
    await takeShot(page, persona.id, outDir, ui, shot++, "discuss-followup")

    const session = await readLatestChatSession(page)
    const lastAssistant = [...(session?.messages ?? [])].reverse().find((m) => m.role === "assistant")
    const kbCites = Array.isArray(lastAssistant?.citedPageIds) ? lastAssistant.citedPageIds.length : 0
    const searchCites = (lastAssistant?.blocks ?? [])
      .filter((b) => b.type === "paper-citations")
      .reduce((acc, b) => acc + (Array.isArray(b.papers) ? b.papers.length : 0), 0)

    telemetry.discuss = {
      ...(telemetry.discuss ?? {
        emptyKbHasSaveButton: false,
        emptyKbHasLegacyPapersLink: false,
      }),
      dualSourceCitedKb: kbCites,
      dualSourceCitedSearch: searchCites,
      sampleAnswer: String(lastAssistant?.content ?? "").slice(0, 700),
    }

    if (!lastAssistant?.content || lastAssistant.error || lastAssistant.systemNotice) {
      return {
        status: "fail",
        detail: `Follow-up did not produce a grounded answer (${lastAssistant?.error ?? lastAssistant?.noticeKind ?? "empty response"}).`,
      }
    }
    return { status: "pass", detail: `Grounded follow-up answered (KB citations: ${kbCites}, search citations: ${searchCites}).` }
  })

  await measureStep(steps, "First real Home Feed refresh", async () => {
    const { feedTelemetry, alertText } = await runHomeFeedRefresh(page, baseURL)
    telemetry.feed = feedTelemetry
    await takeShot(page, persona.id, outDir, ui, shot++, "first-home-feed")
    if (feedTelemetry.itemCount === 0) {
      return { status: "fail", detail: `Feed returned 0 items${alertText ? ` (${alertText})` : ""}.` }
    }
    return {
      status: feedTelemetry.lowQualityVenueCount > 0 || feedTelemetry.templatedReasonCount > 0 ? "warn" : "pass",
      detail: `${feedTelemetry.itemCount} papers in ${(feedTelemetry.durationMs / 1000).toFixed(1)}s (low-q venues: ${feedTelemetry.lowQualityVenueCount}, templated: ${feedTelemetry.templatedReasonCount}).`,
    }
  })

  ui.desktopOverflow = await checkHorizontalOverflow(page)
}

async function runNeuroPhdJourney({ page, baseURL, persona, seededProjects, outDir, telemetry, ui }) {
  let shot = 1
  const { steps } = telemetry
  const firstProject = seededProjects[0]

  await measureStep(steps, "Verify Home Feed Research Track switcher & Track refresh", async () => {
    await waitForAppSettled(page)
    const nav = page.locator('nav[aria-label="Research tracks"]')
    await nav.waitFor({ timeout: 25_000 })
    const navText = await nav.innerText()
    const hasAll = navText.includes("All")
    const missingTracks = persona.projects.filter((p) => !navText.includes(p.title)).map((p) => p.title)
    await takeShot(page, persona.id, outDir, ui, shot++, "home-track-switcher")

    if (!hasAll || missingTracks.length > 0) {
      return { status: "fail", detail: `Track switcher missing tracks: ${missingTracks.join(", ")}` }
    }

    const { feedTelemetry, alertText } = await runHomeFeedRefresh(page, baseURL, {
      projectId: firstProject?.id ?? null,
      trackName: firstProject?.title ?? "All",
    })
    telemetry.feed = feedTelemetry
    await takeShot(page, persona.id, outDir, ui, shot++, "track-feed-refreshed")

    if (feedTelemetry.itemCount === 0) {
      return { status: "fail", detail: `Track feed returned 0 items${alertText ? ` (${alertText})` : ""}.` }
    }
    return {
      status: feedTelemetry.lowQualityVenueCount > 0 ? "warn" : "pass",
      detail: `Track "${firstProject?.title ?? "All"}" loaded ${feedTelemetry.itemCount} real papers in ${(feedTelemetry.durationMs / 1000).toFixed(1)}s.`,
    }
  })

  await measureStep(steps, "Trending non-CS Neuroscience discipline & breakout sanity", async () => {
    const httpErrorsBefore = ui.httpErrors.length
    const { trendingTelemetry, alertText, enabledViaUi } = await runTrendingCheck(
      page,
      baseURL,
      persona.journey.expectedTrendingFields,
    )
    const new409s = ui.httpErrors.slice(httpErrorsBefore).filter((e) => e.status === 409)
    telemetry.trending = trendingTelemetry
    await takeShot(page, persona.id, outDir, ui, shot++, "trending-neuro")

    if (trendingTelemetry.inferredDisciplines.length === 0) {
      return { status: "fail", detail: `No disciplines inferred on /trending (enabledViaUi=${enabledViaUi})${alertText ? ` (${alertText.trim().slice(0, 160)})` : ""}.` }
    }
    const matchedExpected = trendingTelemetry.inferredDisciplines.some((d) =>
      persona.journey.expectedTrendingFields.some((exp) => d.toLowerCase().includes(exp.toLowerCase())),
    )
    const unexpected = trendingTelemetry.unexpectedDisciplines ?? []
    if (new409s.length > 0) {
      return {
        status: "fail",
        detail: `Trending hit ${new409s.length} HTTP 409 error(s) despite 1-click Enable Trending UI.`,
      }
    }
    if (!matchedExpected || unexpected.length > 0) {
      return {
        status: "warn",
        detail: `Enabled via UI=${enabledViaUi}; inferred [${trendingTelemetry.inferredDisciplines.join(", ")}] (unexpected: [${unexpected.join(", ")}]), expected [${persona.journey.expectedTrendingFields.join(", ")}].`,
      }
    }
    return {
      status: trendingTelemetry.anomalousBreakoutCount > 0 ? "warn" : "pass",
      detail: `1-click Enable Trending (${enabledViaUi ? "clicked" : "already on"}, 0 HTTP 409): inferred [${trendingTelemetry.inferredDisciplines.join(", ")}], ${trendingTelemetry.topicCount} topics, ${trendingTelemetry.breakoutCount} breakouts (${trendingTelemetry.anomalousBreakoutCount} anomalous).`,
    }
  })

  await measureStep(steps, "Graph /viz & Wiki /wiki project track filtering", async () => {
    const projId = firstProject?.id
    const vizUrl = projId ? `${baseURL}/viz?project=${encodeURIComponent(projId)}` : `${baseURL}/viz`
    await page.goto(vizUrl, { waitUntil: "domcontentloaded", timeout: 30_000 })
    await page.waitForTimeout(800)

    let vizChecked = "rendered"
    if (projId) {
      const directionSelect = page.locator('select[aria-label="Filter by research direction"]').first()
      await directionSelect.waitFor({ timeout: 15_000 })
      const selectedValue = await directionSelect.inputValue()
      if (selectedValue !== projId) {
        return {
          status: "fail",
          detail: `/viz direction selector expected "${projId}" but got "${selectedValue}".`,
        }
      }
      vizChecked = `direction=${selectedValue}`
    }

    const typeChip = page.locator('[aria-label="Filter by page type"] button').first()
    if (await typeChip.isVisible().catch(() => false)) {
      await typeChip.click()
      await page.waitForTimeout(250)
      const pressed = await typeChip.getAttribute("aria-pressed")
      if (pressed !== "true") {
        return { status: "warn", detail: `/viz type filter chip click did not toggle aria-pressed ("${pressed}").` }
      }
      await typeChip.click()
      await page.waitForTimeout(200)
      vizChecked += ", type-chip toggled"
    }
    await takeShot(page, persona.id, outDir, ui, shot++, "viz-project-filter")
    const vizOverflow = await checkHorizontalOverflow(page)

    const wikiUrl = projId ? `${baseURL}/wiki?project=${encodeURIComponent(projId)}` : `${baseURL}/wiki`
    await page.goto(wikiUrl, { waitUntil: "domcontentloaded", timeout: 30_000 })
    await page.waitForTimeout(800)

    if (projId && firstProject?.title) {
      const wikiFilterGroup = page.locator('[aria-label="Filter wiki by research direction"]').first()
      await wikiFilterGroup.waitFor({ timeout: 15_000 })
      const activePill = wikiFilterGroup
        .locator('button[aria-pressed="true"]', { hasText: firstProject.title })
        .first()
      const isPillActive = await activePill.isVisible().catch(() => false)
      if (!isPillActive) {
        return {
          status: "fail",
          detail: `/wiki project filter pill for "${firstProject.title}" was not aria-pressed="true".`,
        }
      }
    }
    await takeShot(page, persona.id, outDir, ui, shot++, "wiki-project-filter")
    const wikiOverflow = await checkHorizontalOverflow(page)
    ui.desktopOverflow = ui.desktopOverflow || vizOverflow || wikiOverflow

    return {
      status: "pass",
      detail: `Verified /viz (${vizChecked}) and /wiki active pill for "${firstProject?.title ?? "all"}" with zero crash.`,
    }
  })
}

async function runBiochemPostdocJourney({ page, baseURL, persona, outDir, telemetry, ui }) {
  let shot = 1
  const { steps } = telemetry

  await measureStep(steps, "Real Home Feed latency, venue quality & grounded reasons", async () => {
    const { feedTelemetry, alertText } = await runHomeFeedRefresh(page, baseURL)
    telemetry.feed = feedTelemetry

    // Expand "Why this paper?" on the first card so screenshot captures grounded reasoning
    const whySummary = page.locator('summary:has-text("Why this paper?")').first()
    if (await whySummary.isVisible().catch(() => false)) {
      await whySummary.click()
      await page.waitForTimeout(200)
    }
    await takeShot(page, persona.id, outDir, ui, shot++, "biochem-feed-quality")

    if (feedTelemetry.itemCount === 0) {
      return { status: "fail", detail: `Feed returned 0 items${alertText ? ` (${alertText})` : ""}.` }
    }
    const status =
      feedTelemetry.lowQualityVenueCount > 0 || feedTelemetry.templatedReasonCount > 0
        ? "warn"
        : "pass"
    return {
      status,
      detail: `${feedTelemetry.itemCount} papers in ${(feedTelemetry.durationMs / 1000).toFixed(1)}s (low-q venues: ${feedTelemetry.lowQualityVenueCount}, templated: ${feedTelemetry.templatedReasonCount}).`,
    }
  })

  await measureStep(steps, "Save top feed paper, inspect Paper page (single digest) & Reader", async () => {
    const saveButtons = page.locator('button[aria-label="Save"]')
    const saveCount = await saveButtons.count()
    if (saveCount > 0) {
      await saveButtons.first().click()
      await page.waitForTimeout(1000)
    }

    const firstPaperLink = page.locator('a[href^="/paper/"]').first()
    if (!(await firstPaperLink.isVisible().catch(() => false))) {
      return { status: "warn", detail: "No paper card link visible to inspect /paper/[key]." }
    }
    await firstPaperLink.click()
    await page.waitForURL(/\/paper\//, { timeout: 25_000 })
    await page.waitForTimeout(1200)

    // Verify no duplicated digest sections rendered
    const digestHeadings = await page.locator('h2:has-text("Digest"), h2:has-text("Summary"), h2:has-text("Key findings")').count()
    await takeShot(page, persona.id, outDir, ui, shot++, "paper-detail-page")

    const httpBeforeReader = ui.httpErrors.length
    let readerDetail = "Reader link unavailable for this paper."
    const readFullBtn = page.getByRole("button", { name: /Read full text/i }).first()
    const readFullLink = page.locator('a[href^="/reader"]').first()
    if (await readFullLink.isVisible().catch(() => false)) {
      await readFullLink.click()
      await page.waitForURL(/\/reader/, { timeout: 25_000 })
      await waitForAppSettled(page)
      await page.waitForTimeout(3500)
      await takeShot(page, persona.id, outDir, ui, shot++, "reader-view")
      readerDetail = "Opened /reader cleanly."
    } else if (await readFullBtn.isVisible().catch(() => false) && (await readFullBtn.isEnabled().catch(() => false))) {
      await readFullBtn.click()
      await page.waitForURL(/\/reader/, { timeout: 25_000 }).catch(() => null)
      await waitForAppSettled(page)
      await page.waitForTimeout(3500)
      await takeShot(page, persona.id, outDir, ui, shot++, "reader-view")
      readerDetail = page.url().includes("/reader") ? "Opened /reader cleanly." : "Triggered Read full text action."
    }
    const readerHttpErrors = ui.httpErrors.slice(httpBeforeReader)
    const relayOrResolveErrs = readerHttpErrors.filter(
      (e) => (e.status === 403 && e.url.includes("/api/fetch")) || (e.status === 503 && e.url.includes("/api/resolve")),
    )

    ui.desktopOverflow = await checkHorizontalOverflow(page)
    return {
      status: relayOrResolveErrs.length > 0 ? "fail" : digestHeadings > 2 ? "warn" : "pass",
      detail: `Saved paper & inspected /paper page (digest headings=${digestHeadings}); ${readerDetail} (reader relay 403/resolve 503=${relayOrResolveErrs.length}).`,
    }
  })
}

async function ensureDarkModeActive(page) {
  await page
    .waitForFunction(() => document.documentElement.dataset.theme === "dark", null, { timeout: 2_500 })
    .catch(() => null)
  let isDark = await page.evaluate(() => document.documentElement.dataset.theme === "dark")
  if (!isDark) {
    const toggle = page.locator('button[aria-label="Switch to dark mode"]').first()
    if (await toggle.isVisible().catch(() => false)) {
      await toggle.click()
      await page
        .waitForFunction(() => document.documentElement.dataset.theme === "dark", null, { timeout: 2_000 })
        .catch(() => null)
      isDark = await page.evaluate(() => document.documentElement.dataset.theme === "dark")
    }
  }
  return isDark
}

async function runPsychClinicianJourney({ page, baseURL, persona, outDir, telemetry, ui }) {
  let shot = 1
  const { steps } = telemetry

  await measureStep(steps, "Verify Dark Mode theme active", async () => {
    await waitForAppSettled(page)
    const isDark = await ensureDarkModeActive(page)
    await takeShot(page, persona.id, outDir, ui, shot++, "home-dark-mode")
    return {
      status: isDark ? "pass" : "warn",
      detail: isDark
        ? 'Dark mode active (data-theme="dark").'
        : 'Dark mode attribute data-theme="dark" not detected on documentElement.',
    }
  })

  await measureStep(steps, "Find papers -> Dual-source Discuss comparing new trials vs saved KB", async () => {
    const enabledVia = await enableToolViaUi(page, baseURL, "Find papers")
    await page.goto(`${baseURL}/chat`, { waitUntil: "domcontentloaded", timeout: 30_000 })
    await waitForAppSettled(page)
    await waitForChatIdle(page)

    // Open Chat Options (+) and choose Find papers
    const optionsSummary = page.locator('summary[aria-label="Chat options"]').first()
    await optionsSummary.click()
    await page.waitForTimeout(200)
    const findPapersOption = page.getByRole("button", { name: /Find papers/i }).first()
    await findPapersOption.waitFor({ timeout: 10_000 })
    await findPapersOption.click()
    await page.waitForTimeout(200)

    await submitChatPrompt(page, persona.journey.searchQuery, 150_000)
    await page.locator('section[aria-label="Saved paper results"]').first().waitFor({ timeout: 30_000 }).catch(() => null)
    await takeShot(page, persona.id, outDir, ui, shot++, "find-papers-dark")

    // Clear active Find papers chip so follow-up runs in Discuss mode with dual-source fusion!
    const clearChip = page.locator('button[aria-label^="Clear "]').first()
    if (await clearChip.isVisible().catch(() => false)) {
      await clearChip.click()
      await page.waitForTimeout(200)
    } else {
      await optionsSummary.click()
      await page.getByRole("button", { name: /Discuss research/i }).first().click()
    }

    await submitChatPrompt(page, persona.journey.comparisonPrompt, 150_000)
    await takeShot(page, persona.id, outDir, ui, shot++, "dual-source-discuss-dark")

    const session = await readLatestChatSession(page)
    const lastAssistant = [...(session?.messages ?? [])].reverse().find((m) => m.role === "assistant")
    const kbCites = Array.isArray(lastAssistant?.citedPageIds) ? lastAssistant.citedPageIds.length : 0
    const searchCites = (lastAssistant?.blocks ?? [])
      .filter((b) => b.type === "paper-citations")
      .reduce((acc, b) => acc + (Array.isArray(b.papers) ? b.papers.length : 0), 0)
    const wasClarifierHijack = Boolean(
      lastAssistant?.systemNotice ||
      lastAssistant?.noticeKind === "tool-clarify" ||
      /Would you like to discuss this in chat/i.test(String(lastAssistant?.content ?? "")),
    )

    telemetry.discuss = {
      emptyKbHasSaveButton: false,
      emptyKbHasLegacyPapersLink: false,
      dualSourceCitedKb: kbCites,
      dualSourceCitedSearch: searchCites,
      sampleAnswer: String(lastAssistant?.content ?? "").slice(0, 700),
    }

    if (!lastAssistant?.content || lastAssistant.error) {
      return { status: "fail", detail: `Dual-source Discuss failed (Find papers enabled via ${enabledVia.method}): ${lastAssistant?.error ?? "empty response"}` }
    }
    if (wasClarifierHijack) {
      return {
        status: "fail",
        detail: `P0 #2 regression: post-search comparison was hijacked by tool clarifier ("${String(lastAssistant.content).slice(0, 140)}").`,
      }
    }
    if (kbCites === 0 || searchCites === 0) {
      return {
        status: "warn",
        detail: `Enabled Find papers via ${enabledVia.method}; Dual-source Discuss answered directly (no clarifier hijack), but citations were partial (KB=${kbCites}, search=${searchCites}).`,
      }
    }
    return {
      status: "pass",
      detail: `Enabled Find papers via ${enabledVia.method}; Dual-source Discuss answered directly and cited BOTH saved KB (${kbCites}) and new search papers (${searchCites}).`,
    }
  })

  await measureStep(steps, "390x844 mobile layout overflow audit (/, /chat, /profile, /wiki)", async () => {
    ui.desktopOverflow = await checkHorizontalOverflow(page)
    await page.setViewportSize({ width: 390, height: 844 })
    const overflowRoutes = []
    for (const [route, label] of [
      ["/", "mobile-home"],
      ["/chat", "mobile-chat"],
      ["/profile", "mobile-profile"],
      ["/wiki", "mobile-wiki"],
    ]) {
      await page.goto(`${baseURL}${route}`, { waitUntil: "domcontentloaded", timeout: 30_000 })
      await page.waitForTimeout(500)
      const overflow = await checkHorizontalOverflow(page)
      if (overflow) overflowRoutes.push(route)
      await takeShot(page, persona.id, outDir, ui, shot++, label)
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    ui.mobileOverflow = overflowRoutes.length > 0
    if (overflowRoutes.length > 0) {
      return { status: "fail", detail: `Mobile 390px horizontal overflow on: ${overflowRoutes.join(", ")}` }
    }
    return { status: "pass", detail: "Zero horizontal overflow at 390x844 across /, /chat, /profile, /wiki." }
  })
}

async function runMathPiJourney({ page, baseURL, persona, outDir, telemetry, ui }) {
  let shot = 1
  const { steps } = telemetry

  await measureStep(steps, "Trending pure Mathematics discipline & breakout sanity", async () => {
    const httpErrorsBefore = ui.httpErrors.length
    const { trendingTelemetry, alertText, enabledViaUi } = await runTrendingCheck(
      page,
      baseURL,
      persona.journey.expectedTrendingFields,
    )
    const new409s = ui.httpErrors.slice(httpErrorsBefore).filter((e) => e.status === 409)
    telemetry.trending = trendingTelemetry
    await takeShot(page, persona.id, outDir, ui, shot++, "trending-math-dark")

    if (trendingTelemetry.inferredDisciplines.length === 0) {
      return { status: "fail", detail: `No disciplines inferred on /trending for Mathematics PI (enabledViaUi=${enabledViaUi})${alertText ? ` (${alertText.trim().slice(0, 160)})` : ""}.` }
    }
    if (new409s.length > 0) {
      return { status: "fail", detail: `Trending hit ${new409s.length} HTTP 409 error(s) despite 1-click Enable Trending UI.` }
    }
    const hasMath = trendingTelemetry.inferredDisciplines.some((d) =>
      d.toLowerCase().includes("math"),
    )
    const unexpected = trendingTelemetry.unexpectedDisciplines ?? []
    return {
      status: !hasMath || unexpected.length > 0 || trendingTelemetry.anomalousBreakoutCount > 0 ? "warn" : "pass",
      detail: `1-click Enable Trending (${enabledViaUi ? "clicked" : "already on"}, 0 HTTP 409): inferred [${trendingTelemetry.inferredDisciplines.join(", ")}]${unexpected.length > 0 ? ` (unexpected: [${unexpected.join(", ")}])` : ""}, ${trendingTelemetry.topicCount} topics, ${trendingTelemetry.breakoutCount} breakouts (${trendingTelemetry.anomalousBreakoutCount} anomalous).`,
    }
  })

  await measureStep(steps, "Quick Spark ideation on /spark", async () => {
    const httpErrorsBefore = ui.httpErrors.length
    await page.goto(`${baseURL}/spark`, { waitUntil: "domcontentloaded", timeout: 30_000 })
    await waitForAppSettled(page)
    await page.waitForFunction(
      () => {
        const buttons = Array.from(document.querySelectorAll("button"))
        if (buttons.some((b) => /^Enable Idea Spark$/i.test((b.textContent ?? "").trim()))) return true
        return Boolean(document.querySelector("textarea"))
      },
      null,
      { timeout: 20_000 },
    ).catch(() => null)

    let enabledSparkViaUi = false
    const enableSparkBtn = page.getByRole("button", { name: /^Enable Idea Spark$/i }).first()
    if (await enableSparkBtn.isVisible().catch(() => false)) {
      await enableSparkBtn.click()
      enabledSparkViaUi = true
    }

    const textarea = page.locator("textarea").first()
    await textarea.waitFor({ timeout: 20_000 })
    await textarea.fill(persona.journey.sparkFocus)
    const quickBtn = page.getByRole("button", { name: /^Quick Spark$/i }).first()
    await quickBtn.click()

    await page.waitForFunction(
      () => {
        const alert = document.querySelector('[role="alert"]')
        if (alert && (alert.textContent ?? "").trim().length > 0) return true
        const text = document.body.innerText
        if (text.includes("Sparking…")) return false
        return /\b\d+\s+seeds?\b/i.test(text)
      },
      null,
      { timeout: 120_000 },
    )
    await page.waitForTimeout(400)
    await takeShot(page, persona.id, outDir, ui, shot++, "quick-spark-dark")

    const new409s = ui.httpErrors.slice(httpErrorsBefore).filter((e) => e.status === 409)
    const alertText = await page.locator('[role="alert"]').first().textContent().catch(() => null)
    const seedMatch = await page.evaluate(() => {
      const m = document.body.innerText.match(/(\d+)\s+seeds?/i)
      return m ? Number(m[1]) : 0
    })
    if (new409s.length > 0) {
      return { status: "fail", detail: `Idea Spark hit ${new409s.length} HTTP 409 error(s) despite 1-click Enable Idea Spark UI.` }
    }
    if (alertText && seedMatch === 0) {
      return { status: "fail", detail: `Quick Spark error: ${alertText.trim().slice(0, 200)}` }
    }
    return {
      status: seedMatch > 0 ? "pass" : "warn",
      detail: `1-click Enable Idea Spark (${enabledSparkViaUi ? "clicked" : "already on"}, 0 HTTP 409): Quick Spark produced ${seedMatch} idea seed(s).`,
    }
  })

  await measureStep(steps, "Profile dark-mode edit readability, History & SpendPanel", async () => {
    await page.goto(`${baseURL}/profile`, { waitUntil: "domcontentloaded", timeout: 30_000 })
    await waitForAppSettled(page)
    const isDark = await ensureDarkModeActive(page)
    const editBtn = page.getByRole("button", { name: /Edit profile/i }).first()
    await editBtn.waitFor({ timeout: 10_000 }).catch(() => null)
    if (await editBtn.isVisible().catch(() => false)) {
      await editBtn.click()
      await page.waitForTimeout(300)
    }
    await takeShot(page, persona.id, outDir, ui, shot++, "profile-edit-dark")
    ui.desktopOverflow = await checkHorizontalOverflow(page)

    await page.goto(`${baseURL}/history`, { waitUntil: "domcontentloaded", timeout: 30_000 })
    await page.waitForTimeout(500)
    await takeShot(page, persona.id, outDir, ui, shot++, "history-dark")

    // Open Settings -> Spend panel via sidebar Profile menu
    const profileMenuBtn = page.locator('button[aria-label="Profile menu"]').first()
    if (await profileMenuBtn.isVisible().catch(() => false)) {
      await profileMenuBtn.click()
      await page.getByRole("button", { name: /^Settings$/i }).first().click()
      await page.waitForTimeout(400)
      const spendTab = page.getByRole("tab", { name: /Spend|Usage/i }).first()
      const spendBtn = page.getByRole("button", { name: /Spend|Usage/i }).first()
      if (await spendTab.isVisible().catch(() => false)) await spendTab.click()
      else if (await spendBtn.isVisible().catch(() => false)) await spendBtn.click()
      await page.waitForTimeout(500)
      await takeShot(page, persona.id, outDir, ui, shot++, "spend-panel-dark")
    }

    return {
      status: isDark ? "pass" : "warn",
      detail: `Verified /profile editor (data-theme=${isDark ? "dark" : "non-dark"}), /history, and Settings SpendPanel.`,
    }
  })
}

async function runPersonaJourney({ browser, baseURL, seededEntry, outDir, aiConfig, skipJudge }) {
  const { persona, projects: seededProjects = [] } = seededEntry
  const startedAt = new Date().toISOString()
  const t0 = Date.now()
  const ui = {
    consoleErrors: [],
    httpErrors: [],
    desktopOverflow: false,
    mobileOverflow: false,
    screenshots: [],
  }
  const telemetry = {
    personaId: persona.id,
    name: persona.name,
    discipline: persona.discipline,
    careerStage: persona.careerStage,
    startedAt,
    durationMs: 0,
    steps: [],
    ui,
  }

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text()
      if (!/ERR_ABORTED|NS_BINDING_ABORTED/i.test(text)) {
        ui.consoleErrors.push(text.slice(0, 300))
      }
    }
  })
  page.on("pageerror", (err) => {
    ui.consoleErrors.push(`pageerror: ${err.message}`.slice(0, 300))
  })
  page.on("response", (res) => {
    const status = res.status()
    const url = res.url()
    if (status >= 400 && url.startsWith(baseURL) && !isExpectedColdStartVault404(status, url)) {
      ui.httpErrors.push({ status, url: url.slice(baseURL.length) || "/" })
    }
  })

  try {
    const loginRes = await measureStep(telemetry.steps, "Login via Profile Chooser", async () => {
      await loginAsPersona(page, baseURL, persona)
      return `Opened ${persona.name} vault`
    })

    if (loginRes?.status !== "fail") {
      if (persona.id === "mech-undergrad") {
        await runMechUndergradJourney({ page, baseURL, persona, outDir, telemetry, ui })
      } else if (persona.id === "neuro-phd") {
        await runNeuroPhdJourney({ page, baseURL, persona, seededProjects, outDir, telemetry, ui })
      } else if (persona.id === "biochem-postdoc") {
        await runBiochemPostdocJourney({ page, baseURL, persona, outDir, telemetry, ui })
      } else if (persona.id === "psych-clinician") {
        await runPsychClinicianJourney({ page, baseURL, persona, outDir, telemetry, ui })
      } else if (persona.id === "math-pi") {
        await runMathPiJourney({ page, baseURL, persona, outDir, telemetry, ui })
      } else {
        await measureStep(telemetry.steps, "Generic Home Feed refresh", async () => {
          const { feedTelemetry } = await runHomeFeedRefresh(page, baseURL)
          telemetry.feed = feedTelemetry
          await takeShot(page, persona.id, outDir, ui, 1, "home-feed")
          return `${feedTelemetry.itemCount} papers loaded`
        })
      }

      telemetry.usage = await readUsageFromPage(page)
    }
  } finally {
    await context.close().catch(() => {})
  }

  telemetry.durationMs = Date.now() - t0
  telemetry.personaCritique = await evaluatePersonaFeedback({
    persona,
    telemetry,
    aiConfig,
    skip: skipJudge,
  })
  return telemetry
}

function printTerminalSummary(summary, reportPath, metricsPath) {
  console.log("\n=== SciSpark 5-Persona Live Real-Data UAT Summary ===")
  for (const row of summary.rows) {
    const feedStr = row.feedLatencyMs !== null
      ? `feed=${(row.feedLatencyMs / 1000).toFixed(1)}s(${row.feedItemCount ?? 0})`
      : "feed=—"
    const spendStr = row.billingMode === "subscription" && !row.spendUsd
      ? `sub(${row.calls} calls)`
      : row.spendUsd !== null
        ? `$${row.spendUsd.toFixed(4)}(${row.calls})`
        : `N/A(${row.calls})`
    console.log(
      `  [${row.status.toUpperCase().padEnd(4)}] ${row.personaId.padEnd(16)} | ${row.discipline.padEnd(26)} | ${feedStr.padEnd(16)} | err=${row.consoleErrorCount}c/${row.httpErrorCount}h | ${spendStr}`,
    )
  }
  console.log(
    `\nTotals: ${summary.personaCounts.pass} PASS · ${summary.personaCounts.warn} WARN · ${summary.personaCounts.fail} FAIL | ` +
      `Steps: ${summary.stepCounts.pass}/${summary.stepCounts.total} | ` +
      `Report: ${reportPath} | Metrics: ${metricsPath}`,
  )
}

async function main() {
  const args = parseSandboxArgs(process.argv.slice(2))
  if (args.help) {
    printUsage()
    process.exit(0)
  }

  const personas = loadPersonas(args.personas)
  const aiConfig = resolveRealAiConfig(args)
  const secrets = [aiConfig.apiKey, aiConfig.s2ApiKey].filter(Boolean)

  const runId = `persona-uat-${makeTimestampSlug()}`
  const rootDir = assertSafeSandboxRoot(
    resolve(args.dir || join(tmpdir(), `scispark-persona-sandbox-${runId}`)),
  )

  const outDir = resolve(args.out || join(REPO_ROOT, "test-results", runId))
  await mkdir(outDir, { recursive: true })

  console.log(`[sandbox:uat] Run ID: ${runId}`)
  console.log(`[sandbox:uat] Real AI: ${redactReportSecrets(aiConfig.summary, secrets)}`)
  console.log(`[sandbox:uat] Personas (${personas.length}): ${personas.map((p) => p.id).join(", ")}`)
  console.log(`[sandbox:uat] Disposable root: ${rootDir}`)
  console.log(`[sandbox:uat] Output dir: ${outDir}`)

  let server = null
  let browser = null

  try {
    server = await startSandboxServer({
      rootDir,
      port: args.port,
      dev: args.dev,
    })
    console.log(`[sandbox:uat] Sandbox server ready at ${server.baseURL}`)

    const seeded = await seedSandboxPersonas({
      baseURL: server.baseURL,
      personas,
      aiConfig,
      budgetUsd: args.budget,
    })
    console.log(`[sandbox:uat] Seeded ${seeded.length} isolated virtual researcher profiles.`)

    browser = await chromium.launch({ headless: !args.headed })
    const results = []
    const metricsPath = join(outDir, "metrics.json")
    const reportPath = join(outDir, "report.md")
    const flushArtifacts = async () => {
      const summary = summarizeUatRun(results)
      const runData = {
        runId,
        generatedAt: new Date().toISOString(),
        aiSummary: redactReportSecrets(aiConfig.summary, secrets),
        budgetPerPersonaUsd: args.budget,
        baseURL: server.baseURL,
        outDir,
        results,
      }
      const rawMetrics = JSON.stringify({ ...runData, summary }, null, 2)
      await writeFile(metricsPath, redactReportSecrets(rawMetrics, secrets) + "\n", "utf8")
      await writeFile(reportPath, renderUatMarkdownReport(runData, secrets) + "\n", "utf8")
      return summary
    }

    for (const seededEntry of seeded) {
      console.log(`[sandbox:uat] Running journey for ${seededEntry.persona.name} (${seededEntry.persona.id})…`)
      const telemetry = await runPersonaJourney({
        browser,
        baseURL: server.baseURL,
        seededEntry,
        outDir,
        aiConfig,
        skipJudge: args.skipJudge,
      })
      results.push(telemetry)
      const partial = await flushArtifacts()
      const row = partial.rows[partial.rows.length - 1]
      console.log(
        `[sandbox:uat] Finished ${telemetry.personaId}: ${row.status.toUpperCase()} (${(telemetry.durationMs / 1000).toFixed(1)}s, steps=${telemetry.steps.map((s) => `${s.status}`).join("/")}, consoleErr=${row.consoleErrorCount}, httpErr=${row.httpErrorCount})`,
      )
    }

    const summary = await flushArtifacts()
    printTerminalSummary(summary, reportPath, metricsPath)
    if (summary.personaCounts.fail > 0) {
      process.exitCode = 1
    }
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (server) await server.stop().catch(() => {})
    if (!args.keep) {
      cleanupSandboxDir(rootDir)
      console.log(`[sandbox:uat] Cleaned up disposable sandbox root ${rootDir}`)
    } else {
      console.log(`[sandbox:uat] Kept disposable sandbox root (--keep): ${rootDir}`)
    }
  }
}

main().catch((err) => {
  const message = redactReportSecrets(err instanceof Error ? err.message : String(err))
  console.error(`[sandbox:uat] Error: ${message}`)
  process.exit(1)
})
