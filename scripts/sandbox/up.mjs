#!/usr/bin/env node

import {
  cleanupSandboxDir,
  loadPersonas,
  parseSandboxArgs,
  redactSecrets,
  resolveRealAiConfig,
  seedSandboxPersonas,
  startSandboxServer,
} from "./runtime.mjs"

function printHelp() {
  const personas = loadPersonas()
  console.log(`SciSpark 5-Persona Live Interactive Sandbox (npm run sandbox:up)

Starts an isolated local SciSpark server backed by a disposable /tmp vault &
profile registry seeded with up to 5 realistic academic researcher personas.
Uses 100% REAL scholarly APIs and your REAL AI connection (no mock LLMs), and
never touches ~/SciSpark or your real vault.

Usage:
  npm run sandbox:up -- [options]

Real AI Connection Options (choose one):
  --engine <claude-code|codex>     Use local Claude Code or Codex CLI subscription
  --copy-ai-from-vault             Read-only copy of AI & optional S2 key from your local vault
  --provider <anthropic|openai|openrouter|google>
                                   Override API provider (with env key below)
  --base-url <url>                 Optional OpenAI-compatible / OpenRouter base URL
  --strong-model <model>           Override strong-tier model id
  --fast-model <model>             Override fast-tier model id

  API env vars: SCISPARK_SANDBOX_API_KEY (+ SCISPARK_SANDBOX_PROVIDER),
  LIVE_LLM_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY,
  or GEMINI_API_KEY. Optional: S2_API_KEY.

Sandbox Options:
  --persona <id[,id...]>           Seed specific persona(s) only (repeatable)
  --budget <usd>                   Per-profile daily budget cap in USD (default: 1.5)
  --port <port>                    Loopback port (default: random free port)
  --dir <path>                     Custom disposable sandbox dir (must be safe)
  --dev                            Force 'next dev' instead of built '.next'
  --keep                           Keep disposable sandbox directory on exit
  -h, --help                       Show this help message and exit

Available Personas:
${personas.map((p) => `  - ${p.id.padEnd(16)} ${p.name} — ${p.discipline} (${p.careerStage})`).join("\n")}

Examples:
  npm run sandbox:up -- --engine claude-code
  npm run sandbox:up -- --engine codex --persona neuro-phd,math-pi
  SCISPARK_SANDBOX_PROVIDER=anthropic SCISPARK_SANDBOX_API_KEY=sk-ant-... npm run sandbox:up
  npm run sandbox:up -- --copy-ai-from-vault --budget 2.0 --keep
`)
}

function manualChecklistFor(persona) {
  switch (persona.id) {
    case "mech-undergrad":
      return "Cold start (0 papers): Chat Discuss -> inline Find papers -> save 1st paper -> follow-up Discuss -> Home Feed"
    case "neuro-phd":
      return "Multi-track EN/ZH: Home Track Switcher (2 projects) -> Graph/Wiki ?project= -> Trending Neuroscience"
    case "biochem-postdoc":
      return "Quality & speed: Home Feed latency/venues/'Why this paper?' -> /paper digest -> /reader highlight confirm"
    case "psych-clinician":
      return "Dual-source + Dark + Mobile: Chat Find papers -> Discuss vs saved KB notes -> Dark contrast -> 390px mobile"
    case "math-pi":
      return "PI Math + Dark: Trending Mathematics -> Quick Spark -> Profile dark edit -> Settings SpendPanel"
    default:
      return persona.journey.discussPrompt
  }
}

async function main() {
  let args
  try {
    args = parseSandboxArgs(process.argv.slice(2))
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }

  if (args.help) {
    printHelp()
    return
  }

  let aiConfig
  let personas
  try {
    aiConfig = resolveRealAiConfig(args)
    personas = loadPersonas(args.personas)
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }

  const secrets = [aiConfig.apiKey, aiConfig.s2ApiKey]
  let server = null
  let shuttingDown = false

  const shutdown = async (signalName) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`\nReceived ${signalName}. Stopping sandbox server...`)
    if (server) {
      await server.stop()
      if (args.keep) {
        console.log(`Kept disposable sandbox data at: ${server.rootDir}`)
      } else {
        cleanupSandboxDir(server.rootDir)
        console.log(`Cleaned up disposable sandbox directory: ${server.rootDir}`)
      }
    }
    process.exit(0)
  }

  process.on("SIGINT", () => void shutdown("SIGINT"))
  process.on("SIGTERM", () => void shutdown("SIGTERM"))

  try {
    console.log(`Starting isolated SciSpark sandbox server...`)
    server = await startSandboxServer({
      rootDir: args.dir ?? undefined,
      port: args.port ?? undefined,
      dev: args.dev,
    })

    console.log(`Seeding ${personas.length} virtual researcher profile(s)...`)
    const seeded = await seedSandboxPersonas({
      baseURL: server.baseURL,
      personas,
      aiConfig,
      budgetUsd: args.budget,
    })

    console.log("")
    console.log("========================================================================")
    console.log(`SciSpark Live Persona Sandbox is READY (${server.mode} mode)`)
    console.log(`Open in browser:  ${server.baseURL}`)
    console.log(`AI connection:    ${aiConfig.summary}`)
    console.log(`Budget cap:       $${args.budget.toFixed(2)} USD / profile / day`)
    console.log(`Isolated dir:     ${server.rootDir}`)
    console.log(`Real user vault:  UNTOUCHED`)
    console.log("========================================================================")
    console.log("")
    console.log("Seeded Virtual Researcher Profiles (select any profile in the chooser):")
    for (const item of seeded) {
      const p = item.persona
      const kbInfo = `${p.seedPages.length} pages, ${item.projects.length} projects, ${p.theme} theme`
      console.log(`  • ${p.name} [${p.id}] — ${p.discipline} (${p.careerStage})`)
      console.log(`    Setup:    ${kbInfo}`)
      console.log(`    Try next: ${manualChecklistFor(p)}`)
    }
    console.log("")
    console.log(
      args.keep
        ? "Press Ctrl+C to stop (sandbox directory will be preserved via --keep)."
        : "Press Ctrl+C to stop and automatically delete the temporary sandbox directory.",
    )

    // Keep alive until SIGINT / SIGTERM
    await new Promise(() => {})
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), secrets)
    console.error(`Sandbox startup failed: ${msg}`)
    if (server) {
      await server.stop()
      if (!args.keep) {
        try { cleanupSandboxDir(server.rootDir) } catch { /* ignore */ }
      }
    }
    process.exit(1)
  }
}

void main()
