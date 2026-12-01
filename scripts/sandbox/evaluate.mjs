import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { redactReportSecrets } from "../../src/lib/sandbox/report.ts"

const DEFAULT_TIMEOUT_MS = 90_000

const DEFAULT_API_MODELS = {
  anthropic: "claude-sonnet-4-5",
  openai: "gpt-4.1-mini",
  openrouter: "openai/gpt-4.1-mini",
  google: "gemini-2.5-flash",
}

function compactTelemetryForJudge(telemetry) {
  return {
    personaId: telemetry.personaId,
    durationMs: telemetry.durationMs,
    steps: (telemetry.steps ?? []).map((s) => ({
      name: s.name,
      status: s.status,
      durationMs: s.durationMs,
      detail: typeof s.detail === "string" ? s.detail.slice(0, 240) : "",
    })),
    feed: telemetry.feed
      ? {
          trackName: telemetry.feed.trackName,
          durationMs: telemetry.feed.durationMs,
          itemCount: telemetry.feed.itemCount,
          lowQualityVenueCount: telemetry.feed.lowQualityVenueCount,
          templatedReasonCount: telemetry.feed.templatedReasonCount,
          sampleItems: (telemetry.feed.sampleItems ?? []).slice(0, 6).map((item) => ({
            title: item.title,
            venue: item.venue,
            score: item.score,
            reason: typeof item.reason === "string" ? item.reason.slice(0, 220) : "",
          })),
        }
      : undefined,
    discuss: telemetry.discuss
      ? {
          emptyKbHasSaveButton: telemetry.discuss.emptyKbHasSaveButton,
          emptyKbHasLegacyPapersLink: telemetry.discuss.emptyKbHasLegacyPapersLink,
          emptyKbActionFound: telemetry.discuss.emptyKbActionFound,
          dualSourceCitedKb: telemetry.discuss.dualSourceCitedKb,
          dualSourceCitedSearch: telemetry.discuss.dualSourceCitedSearch,
          sampleAnswer: (telemetry.discuss.sampleAnswer ?? "").slice(0, 900),
        }
      : undefined,
    trending: telemetry.trending
      ? {
          inferredDisciplines: telemetry.trending.inferredDisciplines,
          unexpectedDisciplines: telemetry.trending.unexpectedDisciplines,
          topicCount: telemetry.trending.topicCount,
          breakoutCount: telemetry.trending.breakoutCount,
          anomalousBreakoutCount: telemetry.trending.anomalousBreakoutCount,
          sampleBreakouts: (telemetry.trending.sampleBreakouts ?? []).slice(0, 5),
        }
      : undefined,
    ui: telemetry.ui
      ? {
          consoleErrorCount: telemetry.ui.consoleErrors.length,
          consoleErrors: telemetry.ui.consoleErrors.slice(0, 5),
          httpErrorCount: telemetry.ui.httpErrors.length,
          httpErrors: telemetry.ui.httpErrors.slice(0, 5),
          desktopOverflow: telemetry.ui.desktopOverflow,
          mobileOverflow: telemetry.ui.mobileOverflow,
        }
      : undefined,
    usage: telemetry.usage,
  }
}

export function buildPersonaJudgePrompt({ persona, telemetry }) {
  const rubricLines = Array.isArray(persona.rubric) && persona.rubric.length > 0
    ? persona.rubric.map((r, idx) => `${idx + 1}. ${r}`).join("\n")
    : "1. Relevance to my discipline and career stage\n2. Speed, clarity, and grounding of AI responses"

  const topicsText = Array.isArray(persona.topics)
    ? persona.topics.join("; ")
    : String(persona.topics ?? "").replace(/\r?\n+/g, "; ").trim()

  return [
    `You are roleplaying honestly and critically as ${persona.name}, a ${persona.careerStage} in ${persona.discipline}.`,
    `Research profile: ${persona.role || persona.discipline}. Topics: ${topicsText || persona.fields || persona.discipline}.`,
    "",
    "You just completed a real live session using SciSpark Paper Manager (real scholarly APIs, real AI responses).",
    "Evaluate the experience strictly against your evaluation rubric and ONLY the observed telemetry below.",
    "",
    "RULES:",
    "- Write in first person as this exact researcher — be candid, specific, and domain-critical.",
    "- Cite concrete paper titles, venues, latencies, answers, citations, disciplines, or errors from the telemetry.",
    "- NEVER invent bugs, papers, UI glitches, or praise for anything not present in the telemetry.",
    "- Respond with ONLY valid JSON matching this exact shape (no markdown fences, no commentary):",
    '  {"verdict": "1-2 sentence overall judgment", "strengths": ["..."], "painPoints": ["..."], "topFixes": ["..."]}',
    "- Keep each array to 1-4 concrete, concise bullet strings.",
    "",
    "MY RUBRIC:",
    rubricLines,
    "",
    "OBSERVED SESSION TELEMETRY (JSON):",
    JSON.stringify(compactTelemetryForJudge(telemetry), null, 2),
  ].join("\n")
}

function asStringList(value) {
  if (!Array.isArray(value)) return []
  return value
    .filter((item) => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim())
    .slice(0, 6)
}

export function parsePersonaCritiqueJson(rawText) {
  const trimmed = String(rawText ?? "").trim()
  if (!trimmed) {
    return {
      verdict: "Empty evaluator response",
      strengths: [],
      painPoints: [],
      topFixes: [],
      warning: "Persona judge returned empty output.",
    }
  }

  const candidates = [trimmed]
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced?.[1]) candidates.unshift(fenced[1].trim())
  const firstBrace = trimmed.indexOf("{")
  const lastBrace = trimmed.lastIndexOf("}")
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1))
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const verdict =
          typeof parsed.verdict === "string" && parsed.verdict.trim()
            ? parsed.verdict.trim()
            : "Critique captured (see details below)."
        return {
          verdict,
          strengths: asStringList(parsed.strengths),
          painPoints: asStringList(parsed.painPoints),
          topFixes: asStringList(parsed.topFixes),
        }
      }
    } catch {
      // Try next candidate
    }
  }

  return {
    verdict: "Evaluator returned non-JSON prose (captured verbatim).",
    strengths: [],
    painPoints: [],
    topFixes: [],
    rawMarkdown: trimmed.slice(0, 2000),
    warning: "Could not parse structured JSON from persona judge output.",
  }
}

function runCliWithStdin({ command, args, prompt, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: tmpdir(),
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    })

    let stdout = ""
    let stderr = ""
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill("SIGTERM")
      setTimeout(() => child.kill("SIGKILL"), 2000).unref?.()
      reject(new Error(`${command} persona evaluator timed out after ${Math.round(timeoutMs / 1000)}s`))
    }, timeoutMs)
    timer.unref?.()

    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk) => { stdout += chunk })
    child.stderr.on("data", (chunk) => { stderr += chunk })

    child.on("error", (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })

    child.on("close", (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0) {
        resolve({ stdout, stderr })
      } else {
        reject(new Error(`${command} exited with status ${code}: ${(stderr || stdout).trim().slice(0, 300)}`))
      }
    })

    child.stdin.end(prompt, "utf8")
  })
}

async function callEngineEvaluator({ aiConfig, prompt, timeoutMs }) {
  const model = aiConfig.strongModel || aiConfig.fastModel || undefined
  if (aiConfig.engine === "claude-code") {
    const command = process.env.SCISPARK_CLAUDE_PATH || "claude"
    const args = [
      "--print",
      "--setting-sources", "",
      "--tools", "",
      "--strict-mcp-config",
      "--mcp-config", '{"mcpServers":{}}',
      "--permission-mode", "dontAsk",
      "--no-session-persistence",
      "--output-format", "text",
      ...(model ? ["--model", model] : []),
    ]
    const { stdout } = await runCliWithStdin({ command, args, prompt, timeoutMs })
    return stdout
  }

  if (aiConfig.engine === "codex") {
    const command = process.env.SCISPARK_CODEX_PATH || "codex"
    const scratchDir = await mkdtemp(join(tmpdir(), "scispark-uat-judge-"))
    const outFile = join(scratchDir, "last-message.txt")
    try {
      const args = [
        "exec",
        "--ephemeral",
        "--skip-git-repo-check",
        "--sandbox", "read-only",
        "--color", "never",
        "-c", 'approval_policy="never"',
        "-c", 'web_search="disabled"',
        "--output-last-message", outFile,
        ...(model ? ["--model", model] : []),
        "-",
      ]
      const { stdout } = await runCliWithStdin({ command, args, prompt, timeoutMs })
      const fileContent = await readFile(outFile, "utf8").catch(() => "")
      return fileContent.trim() || stdout
    } finally {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  throw new Error(`Unsupported sandbox engine for evaluator: ${aiConfig.engine}`)
}

async function callApiEvaluator({ aiConfig, prompt, timeoutMs }) {
  const provider = aiConfig.provider
  const apiKey = aiConfig.apiKey
  if (!provider || !apiKey) {
    throw new Error("Missing API provider or key in sandbox AI configuration.")
  }
  const model = aiConfig.strongModel || aiConfig.fastModel || DEFAULT_API_MODELS[provider]
  const signal = AbortSignal.timeout(timeoutMs)

  if (provider === "anthropic") {
    const base = (aiConfig.baseUrl || "https://api.anthropic.com").replace(/\/$/, "")
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 1200,
        temperature: 0.2,
        messages: [{ role: "user", content: prompt }],
      }),
      signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => "")
      throw new Error(`Anthropic API HTTP ${res.status}: ${text.slice(0, 240)}`)
    }
    const json = await res.json()
    return (json.content ?? [])
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n")
  }

  if (provider === "openai" || provider === "openrouter") {
    const defaultBase =
      provider === "openrouter" ? "https://openrouter.ai/api/v1" : "https://api.openai.com/v1"
    const base = (aiConfig.baseUrl || defaultBase).replace(/\/$/, "")
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    }
    if (provider === "openrouter") {
      headers["http-referer"] = "http://127.0.0.1"
      headers["x-title"] = "SciSpark Sandbox UAT"
    }
    const body = {
      model,
      temperature: 0.2,
      max_tokens: 1200,
      messages: [{ role: "user", content: prompt }],
      ...(provider === "openai" ? { response_format: { type: "json_object" } } : {}),
    }
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => "")
      throw new Error(`${provider} API HTTP ${res.status}: ${text.slice(0, 240)}`)
    }
    const json = await res.json()
    return json.choices?.[0]?.message?.content ?? ""
  }

  if (provider === "google") {
    const base = (aiConfig.baseUrl || "https://generativelanguage.googleapis.com/v1beta").replace(/\/$/, "")
    const res = await fetch(`${base}/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 1200,
          responseMimeType: "application/json",
        },
      }),
      signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => "")
      throw new Error(`Google Gemini API HTTP ${res.status}: ${text.slice(0, 240)}`)
    }
    const json = await res.json()
    return (json.candidates?.[0]?.content?.parts ?? [])
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join("\n")
  }

  throw new Error(`Unsupported API provider for evaluator: ${provider}`)
}

/**
 * Runs a real LLM-as-Persona qualitative evaluation grounded strictly in the
 * real telemetry captured during the persona's live browser session. Never
 * throws — degrades gracefully with a redacted warning if unavailable.
 */
export async function evaluatePersonaFeedback({
  persona,
  telemetry,
  aiConfig,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  skip = false,
}) {
  if (skip) {
    return {
      verdict: "Skipped (--skip-judge)",
      strengths: [],
      painPoints: [],
      topFixes: [],
      warning: "Qualitative LLM-as-Persona judge skipped via --skip-judge.",
    }
  }

  const secrets = [aiConfig?.apiKey, aiConfig?.s2ApiKey].filter(Boolean)
  try {
    const prompt = buildPersonaJudgePrompt({ persona, telemetry })
    const raw =
      aiConfig?.mode === "engine"
        ? await callEngineEvaluator({ aiConfig, prompt, timeoutMs })
        : await callApiEvaluator({ aiConfig, prompt, timeoutMs })

    const parsed = parsePersonaCritiqueJson(redactReportSecrets(raw, secrets))
    return {
      ...parsed,
      verdict: redactReportSecrets(parsed.verdict, secrets),
      strengths: parsed.strengths.map((s) => redactReportSecrets(s, secrets)),
      painPoints: parsed.painPoints.map((s) => redactReportSecrets(s, secrets)),
      topFixes: parsed.topFixes.map((s) => redactReportSecrets(s, secrets)),
      ...(parsed.rawMarkdown ? { rawMarkdown: redactReportSecrets(parsed.rawMarkdown, secrets) } : {}),
      ...(parsed.warning ? { warning: redactReportSecrets(parsed.warning, secrets) } : {}),
    }
  } catch (err) {
    const message = redactReportSecrets(err instanceof Error ? err.message : String(err), secrets)
    return {
      verdict: "Evaluator unavailable",
      strengths: [],
      painPoints: [],
      topFixes: [],
      warning: `Persona evaluator degraded cleanly: ${message}`,
    }
  }
}
