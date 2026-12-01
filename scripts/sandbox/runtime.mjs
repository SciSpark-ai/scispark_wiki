import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, parse, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { stringify as stringifyYaml } from "yaml"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(SCRIPT_DIR, "..", "..")
const PERSONAS_FILE = join(SCRIPT_DIR, "personas.json")

const VALID_ENGINES = new Set(["claude-code", "codex"])
const VALID_PROVIDERS = new Set(["anthropic", "openai", "openrouter", "google"])

const DEFAULT_ENGINE_MODELS = {
  codex: { fast: "gpt-5.6-luna", strong: "gpt-5.6-sol" },
  "claude-code": { fast: "haiku", strong: "sonnet" },
}

const DEFAULT_PROVIDER_MODELS = {
  anthropic: { strong: "claude-sonnet-4-5", fast: "claude-haiku-4-5" },
  openai: { strong: "gpt-4o", fast: "gpt-4o-mini" },
  google: { strong: "gemini-2.5-pro", fast: "gemini-2.0-flash" },
  openrouter: { strong: "anthropic/claude-sonnet-4-5", fast: "anthropic/claude-haiku-4-5" },
}

const GENERIC_SECRET_PATTERNS = [
  /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-or-v1-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-proj-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /(Bearer\s+)[A-Za-z0-9._-]{16,}/gi,
  /((?:x-api-key|api_key|apiKey)["']?\s*[:=]\s*["']?)[A-Za-z0-9._-]{12,}/gi,
]

/** Redacts explicit secret values and common provider API key formats. */
export function redactSecrets(text, secrets = []) {
  let out = String(text ?? "")
  const uniqueSecrets = [
    ...new Set(secrets.filter((s) => typeof s === "string" && s.trim().length >= 6).map((s) => s.trim())),
  ].sort((a, b) => b.length - a.length)

  for (const secret of uniqueSecrets) {
    out = out.split(secret).join("[REDACTED]")
    const encoded = encodeURIComponent(secret)
    if (encoded !== secret) out = out.split(encoded).join("[REDACTED]")
  }

  out = out.replace(GENERIC_SECRET_PATTERNS[0], "[REDACTED]")
  out = out.replace(GENERIC_SECRET_PATTERNS[1], "[REDACTED]")
  out = out.replace(GENERIC_SECRET_PATTERNS[2], "[REDACTED]")
  out = out.replace(GENERIC_SECRET_PATTERNS[3], "[REDACTED]")
  out = out.replace(GENERIC_SECRET_PATTERNS[4], "[REDACTED]")
  out = out.replace(GENERIC_SECRET_PATTERNS[5], "$1[REDACTED]")
  out = out.replace(GENERIC_SECRET_PATTERNS[6], "$1[REDACTED]")
  return out
}

function canonicalizePath(targetPath) {
  const abs = resolve(targetPath)
  let ancestor = abs
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor)
    if (parent === ancestor) return abs
    ancestor = parent
  }
  try {
    return resolve(realpathSync(ancestor), relative(ancestor, abs))
  } catch {
    return abs
  }
}

function pathsOverlap(a, b) {
  const normA = a.toLowerCase()
  const normB = b.toLowerCase()
  return normA === normB || normA.startsWith(normB + sep) || normB.startsWith(normA + sep)
}

function isInsideDir(candidate, parent) {
  return candidate.toLowerCase().startsWith(parent.toLowerCase() + sep)
}

/**
 * Ensures the sandbox root directory can NEVER point to `/`, `$HOME`,
 * `~/SciSpark*`, `SCISPARK_VAULT`, the repository root, or arbitrary user folders.
 */
export function assertSafeSandboxRoot(candidateDir, opts = {}) {
  if (typeof candidateDir !== "string" || candidateDir.trim().length === 0) {
    throw new Error("Sandbox directory must be a non-empty path.")
  }
  const homeDir = canonicalizePath(opts.homeDir ?? homedir())
  const repoRoot = canonicalizePath(opts.repoRoot ?? REPO_ROOT)
  const tempRoot = canonicalizePath(opts.tempRoot ?? tmpdir())
  const envVault = opts.envVault ?? process.env.SCISPARK_VAULT
  const envProfilesDir = opts.envProfilesDir ?? process.env.SCISPARK_PROFILES_DIR

  const resolved = canonicalizePath(candidateDir.trim())
  const rootPath = parse(resolved).root
  if (resolved === rootPath) {
    throw new Error(`Refusing unsafe sandbox directory (filesystem root): ${resolved}`)
  }
  if (resolved.toLowerCase() === homeDir.toLowerCase()) {
    throw new Error(`Refusing unsafe sandbox directory (home directory): ${resolved}`)
  }

  const homePrefix = homeDir.toLowerCase() + sep
  const lowerResolved = resolved.toLowerCase()
  if (lowerResolved.startsWith(homePrefix)) {
    const firstSegment = lowerResolved.slice(homePrefix.length).split(sep)[0] ?? ""
    if (firstSegment.startsWith("scispark")) {
      throw new Error(`Refusing unsafe sandbox directory overlapping user SciSpark data: ${resolved}`)
    }
  }

  if (envVault && envVault.trim().length > 0) {
    const resolvedEnvVault = canonicalizePath(envVault.trim())
    if (pathsOverlap(resolved, resolvedEnvVault)) {
      throw new Error(`Refusing unsafe sandbox directory overlapping SCISPARK_VAULT: ${resolved}`)
    }
  }

  if (envProfilesDir && envProfilesDir.trim().length > 0) {
    const resolvedProfilesDir = canonicalizePath(envProfilesDir.trim())
    if (pathsOverlap(resolved, resolvedProfilesDir)) {
      throw new Error(`Refusing unsafe sandbox directory overlapping SCISPARK_PROFILES_DIR: ${resolved}`)
    }
  }

  if (pathsOverlap(resolved, repoRoot)) {
    throw new Error(`Refusing unsafe sandbox directory overlapping repository root: ${resolved}`)
  }

  const allowedTempRoots = [...new Set([tempRoot, canonicalizePath("/tmp"), "/tmp", "/private/tmp"])]
  const insideTemp = allowedTempRoots.some((root) => isInsideDir(resolved, root))
  const explicitSandboxName = basename(resolved).toLowerCase().includes("scispark-persona-sandbox")
  if (!insideTemp && !explicitSandboxName) {
    throw new Error(
      `Refusing sandbox directory outside temp root without explicit "scispark-persona-sandbox" name: ${resolved}`,
    )
  }

  return resolved
}

/** Loads the 5 academic personas from scripts/sandbox/personas.json, optionally filtering by IDs. */
export function loadPersonas(filterIds) {
  const raw = JSON.parse(readFileSync(PERSONAS_FILE, "utf-8"))
  if (!raw || raw.version !== 1 || !Array.isArray(raw.personas) || raw.personas.length === 0) {
    throw new Error(`Invalid personas catalog at ${PERSONAS_FILE}`)
  }
  const all = raw.personas
  if (!filterIds || (Array.isArray(filterIds) && filterIds.length === 0)) {
    return all
  }
  const requested = (Array.isArray(filterIds) ? filterIds : String(filterIds).split(","))
    .flatMap((entry) => String(entry).split(","))
    .map((id) => id.trim())
    .filter(Boolean)
  if (requested.length === 0) return all

  const byId = new Map(all.map((p) => [p.id, p]))
  const missing = requested.filter((id) => !byId.has(id))
  if (missing.length > 0) {
    throw new Error(
      `Unknown persona id(s): ${missing.join(", ")}. Valid ids: ${all.map((p) => p.id).join(", ")}`,
    )
  }
  const uniqueIds = [...new Set(requested)]
  return uniqueIds.map((id) => byId.get(id))
}

/** Parses CLI arguments shared by scripts/sandbox/up.mjs and scripts/sandbox/run-live-uat.mjs. */
export function parseSandboxArgs(argv = process.argv.slice(2)) {
  const args = {
    dir: null,
    port: null,
    dev: false,
    keep: false,
    personas: [],
    budget: 1.5,
    engine: null,
    provider: null,
    baseUrl: null,
    strongModel: null,
    fastModel: null,
    copyAiFromVault: false,
    headed: false,
    skipJudge: false,
    out: null,
    help: false,
  }

  const nextValue = (index, flag, inlineValue) => {
    if (inlineValue !== undefined) return { value: inlineValue, nextIndex: index }
    if (index + 1 >= argv.length) {
      throw new Error(`Missing value for ${flag}`)
    }
    return { value: argv[index + 1], nextIndex: index + 1 }
  }

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === "--") break
    const eqIndex = token.indexOf("=")
    const flag = eqIndex >= 0 ? token.slice(0, eqIndex) : token
    const inlineValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined

    switch (flag) {
      case "-h":
      case "--help":
        args.help = true
        break
      case "--dev":
        args.dev = true
        break
      case "--keep":
        args.keep = true
        break
      case "--copy-ai-from-vault":
        args.copyAiFromVault = true
        break
      case "--headed":
        args.headed = true
        break
      case "--skip-judge":
        args.skipJudge = true
        break
      case "--dir": {
        const res = nextValue(i, flag, inlineValue)
        args.dir = res.value
        i = res.nextIndex
        break
      }
      case "--out": {
        const res = nextValue(i, flag, inlineValue)
        args.out = res.value
        i = res.nextIndex
        break
      }
      case "--port": {
        const res = nextValue(i, flag, inlineValue)
        const parsed = Number(res.value)
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
          throw new Error(`Invalid --port value: ${res.value}`)
        }
        args.port = parsed
        i = res.nextIndex
        break
      }
      case "--budget": {
        const res = nextValue(i, flag, inlineValue)
        const parsed = Number(res.value)
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`Invalid --budget value (must be > 0 USD): ${res.value}`)
        }
        args.budget = parsed
        i = res.nextIndex
        break
      }
      case "--persona": {
        const res = nextValue(i, flag, inlineValue)
        for (const item of res.value.split(",").map((s) => s.trim()).filter(Boolean)) {
          args.personas.push(item)
        }
        i = res.nextIndex
        break
      }
      case "--engine": {
        const res = nextValue(i, flag, inlineValue)
        const engine = res.value.trim().toLowerCase()
        if (!VALID_ENGINES.has(engine)) {
          throw new Error(`Invalid --engine "${res.value}". Expected: claude-code or codex`)
        }
        args.engine = engine
        i = res.nextIndex
        break
      }
      case "--provider": {
        const res = nextValue(i, flag, inlineValue)
        const provider = res.value.trim().toLowerCase()
        if (!VALID_PROVIDERS.has(provider)) {
          throw new Error(`Invalid --provider "${res.value}". Expected: anthropic, openai, openrouter, or google`)
        }
        args.provider = provider
        i = res.nextIndex
        break
      }
      case "--base-url": {
        const res = nextValue(i, flag, inlineValue)
        args.baseUrl = res.value.trim()
        i = res.nextIndex
        break
      }
      case "--strong-model": {
        const res = nextValue(i, flag, inlineValue)
        args.strongModel = res.value.trim()
        i = res.nextIndex
        break
      }
      case "--fast-model": {
        const res = nextValue(i, flag, inlineValue)
        args.fastModel = res.value.trim()
        i = res.nextIndex
        break
      }
      default:
        throw new Error(`Unknown option: ${token}. Run with --help for usage.`)
    }
  }

  return args
}

function inferProviderFromKey(apiKey) {
  if (!apiKey) return null
  if (apiKey.startsWith("sk-ant-")) return "anthropic"
  if (apiKey.startsWith("sk-or-")) return "openrouter"
  if (apiKey.startsWith("AIza")) return "google"
  return "openai"
}

function readRealVaultSettingsReadOnly(env) {
  const candidates = []
  const defaultVault = env.SCISPARK_VAULT?.trim()
    ? resolve(env.SCISPARK_VAULT.trim())
    : join(homedir(), "SciSpark", "vault")
  candidates.push(join(defaultVault, ".scispark", "settings.json"))

  // Match src/lib/server/local-profiles.ts exactly:
  // default profiles dir is join(dirname(defaultVault), ".scispark-profiles"),
  // registry file is "profiles.json", and sub-profile vaults live in "vaults/<id>".
  const profilesDir = env.SCISPARK_PROFILES_DIR?.trim()
    ? resolve(env.SCISPARK_PROFILES_DIR.trim())
    : join(dirname(defaultVault), ".scispark-profiles")
  const registryPath = join(profilesDir, "profiles.json")
  if (existsSync(registryPath)) {
    try {
      const reg = JSON.parse(readFileSync(registryPath, "utf-8"))
      if (Array.isArray(reg?.profiles)) {
        for (const p of reg.profiles) {
          if (typeof p?.vaultPath === "string" && p.vaultPath.trim()) {
            candidates.push(join(p.vaultPath, ".scispark", "settings.json"))
          }
        }
      }
    } catch {
      // Ignore corrupt/unreadable registry during read-only scan.
    }
  }
  const vaultsRoot = join(profilesDir, "vaults")
  if (existsSync(vaultsRoot)) {
    try {
      for (const entry of readdirSync(vaultsRoot, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          candidates.push(join(vaultsRoot, entry.name, ".scispark", "settings.json"))
        }
      }
    } catch {
      // Ignore unreadable profile vaults dir.
    }
  }

  const seen = new Set()
  for (const filePath of candidates) {
    const norm = resolve(filePath)
    if (seen.has(norm) || !existsSync(norm)) continue
    seen.add(norm)
    try {
      const parsed = JSON.parse(readFileSync(norm, "utf-8"))
      if (!parsed || typeof parsed !== "object") continue
      const llm = parsed.llm ?? {}
      const engineKind = llm.engines?.kind
      const hasEngine = engineKind === "claude-code" || engineKind === "codex"
      const keys = llm.keys && typeof llm.keys === "object" ? llm.keys : {}
      const strongProvider = llm.tierModels?.strong?.provider
      const hasApiKey =
        (strongProvider && typeof keys[strongProvider] === "string" && keys[strongProvider].trim().length > 0) ||
        Object.values(keys).some((k) => typeof k === "string" && k.trim().length > 0)
      if (hasEngine || hasApiKey) {
        return { parsed, sourcePath: norm }
      }
    } catch {
      // Skip unreadable/corrupt settings file.
    }
  }
  return null
}

function buildApiConfig({ provider, apiKey, args, env, s2ApiKey, sourceLabel = "API provider" }) {
  const defaults = DEFAULT_PROVIDER_MODELS[provider]
  const strongModel = args.strongModel || env.SCISPARK_SANDBOX_STRONG_MODEL?.trim() || defaults.strong
  const fastModel = args.fastModel || env.SCISPARK_SANDBOX_FAST_MODEL?.trim() || defaults.fast
  const baseUrl = args.baseUrl || env.SCISPARK_SANDBOX_BASE_URL?.trim() || null
  return {
    mode: "api",
    engine: null,
    provider,
    apiKey,
    baseUrl,
    fastModel,
    strongModel,
    s2ApiKey,
    summary: `${sourceLabel}: ${provider} (strong=${strongModel}, fast=${fastModel}${baseUrl ? `, baseUrl=${baseUrl}` : ""}, key=present${s2ApiKey ? ", S2 key=present" : ""})`,
  }
}

/**
 * Resolves a REAL AI connection for the sandbox (no mock fallback):
 *   1) `--engine claude-code|codex` (or `SCISPARK_SANDBOX_ENGINE`),
 *   2) Explicit sandbox API env (`SCISPARK_SANDBOX_API_KEY` / `LIVE_LLM_API_KEY`) or explicit `--provider`,
 *   3) Explicit `--copy-ai-from-vault` (read-only copy into memory; takes precedence over ambient shell keys),
 *   4) Ambient provider env vars (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`).
 */
export function resolveRealAiConfig(args = {}, env = process.env) {
  const envS2Key = env.S2_API_KEY?.trim() || null
  const vaultCopy = args.copyAiFromVault ? readRealVaultSettingsReadOnly(env) : null
  const vaultS2Key =
    typeof vaultCopy?.parsed?.paperSources?.s2?.apiKey === "string" &&
    vaultCopy.parsed.paperSources.s2.apiKey.trim().length > 0
      ? vaultCopy.parsed.paperSources.s2.apiKey.trim()
      : null
  const s2ApiKey = envS2Key ?? vaultS2Key ?? null

  // 1. Local subscription CLI engine
  const engine = args.engine ?? (VALID_ENGINES.has(env.SCISPARK_SANDBOX_ENGINE?.trim()?.toLowerCase())
    ? env.SCISPARK_SANDBOX_ENGINE.trim().toLowerCase()
    : null)
  if (engine) {
    const defaults = DEFAULT_ENGINE_MODELS[engine]
    const strongModel = args.strongModel || env.SCISPARK_SANDBOX_STRONG_MODEL?.trim() || defaults.strong
    const fastModel = args.fastModel || env.SCISPARK_SANDBOX_FAST_MODEL?.trim() || defaults.fast
    return {
      mode: "engine",
      engine,
      provider: engine === "codex" ? "openai" : "anthropic",
      apiKey: null,
      baseUrl: null,
      fastModel,
      strongModel,
      s2ApiKey,
      summary: `Local CLI engine: ${engine} (strong=${strongModel}, fast=${fastModel}${s2ApiKey ? ", S2 key=present" : ""})`,
    }
  }

  const explicitProvider =
    args.provider ??
    (VALID_PROVIDERS.has(env.SCISPARK_SANDBOX_PROVIDER?.trim()?.toLowerCase())
      ? env.SCISPARK_SANDBOX_PROVIDER.trim().toLowerCase()
      : VALID_PROVIDERS.has(env.LIVE_LLM_PROVIDER?.trim()?.toLowerCase())
        ? env.LIVE_LLM_PROVIDER.trim().toLowerCase()
        : null)

  const providerKeyPairs = [
    ["anthropic", env.ANTHROPIC_API_KEY?.trim()],
    ["openai", env.OPENAI_API_KEY?.trim()],
    ["openrouter", env.OPENROUTER_API_KEY?.trim()],
    ["google", env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim()],
  ]

  // 2. Explicit sandbox API key env var or explicit --provider
  const explicitSandboxKey = env.SCISPARK_SANDBOX_API_KEY?.trim() || env.LIVE_LLM_API_KEY?.trim() || null
  if (explicitSandboxKey) {
    const provider = explicitProvider ?? inferProviderFromKey(explicitSandboxKey) ?? "openai"
    return buildApiConfig({ provider, apiKey: explicitSandboxKey, args, env, s2ApiKey })
  }
  if (args.provider) {
    const matched = providerKeyPairs.find(([p, k]) => p === args.provider && k)
    if (matched) {
      return buildApiConfig({ provider: matched[0], apiKey: matched[1], args, env, s2ApiKey })
    }
  }

  // 3. Explicit --copy-ai-from-vault (takes precedence over ambient shell provider keys)
  if (args.copyAiFromVault) {
    if (!vaultCopy) {
      throw new Error(
        "Could not find an AI configuration in your local SciSpark vault (.scispark/settings.json). " +
          "Pass --engine claude-code|codex or set SCISPARK_SANDBOX_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY.",
      )
    }
    const llm = vaultCopy.parsed.llm ?? {}
    const kind = llm.engines?.kind
    if (kind === "claude-code" || kind === "codex") {
      const defaults = DEFAULT_ENGINE_MODELS[kind]
      const strongModel = args.strongModel || llm.engines?.models?.[kind]?.strong || defaults.strong
      const fastModel = args.fastModel || llm.engines?.models?.[kind]?.fast || defaults.fast
      return {
        mode: "engine",
        engine: kind,
        provider: kind === "codex" ? "openai" : "anthropic",
        apiKey: null,
        baseUrl: null,
        fastModel,
        strongModel,
        s2ApiKey,
        summary: `Copied local CLI engine from vault (read-only): ${kind} (strong=${strongModel}, fast=${fastModel}${s2ApiKey ? ", S2 key=present" : ""})`,
      }
    }
    const keys = llm.keys && typeof llm.keys === "object" ? llm.keys : {}
    const preferredProvider = llm.tierModels?.strong?.provider
    const copiedProvider =
      (preferredProvider && keys[preferredProvider]?.trim() ? preferredProvider : null) ??
      Object.keys(keys).find((p) => VALID_PROVIDERS.has(p) && typeof keys[p] === "string" && keys[p].trim().length > 0)
    if (copiedProvider && keys[copiedProvider]?.trim()) {
      const defaults = DEFAULT_PROVIDER_MODELS[copiedProvider]
      const strongModel =
        args.strongModel ||
        (llm.tierModels?.strong?.provider === copiedProvider ? llm.tierModels?.strong?.model : null) ||
        defaults.strong
      const fastModel =
        args.fastModel ||
        (llm.tierModels?.fast?.provider === copiedProvider ? llm.tierModels?.fast?.model : null) ||
        defaults.fast
      const baseUrl =
        args.baseUrl ||
        (copiedProvider === "openai" || copiedProvider === "openrouter" ? llm.baseUrls?.[copiedProvider] ?? null : null)
      return {
        mode: "api",
        engine: null,
        provider: copiedProvider,
        apiKey: keys[copiedProvider].trim(),
        baseUrl,
        fastModel,
        strongModel,
        s2ApiKey,
        summary: `Copied API provider from vault (read-only): ${copiedProvider} (strong=${strongModel}, fast=${fastModel}${baseUrl ? `, baseUrl=${baseUrl}` : ""}, key=present${s2ApiKey ? ", S2 key=present" : ""})`,
      }
    }
  }

  // 4. Ambient shell provider env vars
  const ambient = explicitProvider
    ? providerKeyPairs.find(([p, k]) => p === explicitProvider && k)
    : providerKeyPairs.find(([, k]) => Boolean(k))
  if (ambient) {
    return buildApiConfig({ provider: ambient[0], apiKey: ambient[1], args, env, s2ApiKey })
  }

  throw new Error(
    [
      "No real AI connection configured for the 5-Persona Live Sandbox (fake LLM mocks are disabled).",
      "Choose one of these real connection options:",
      "  1. Local subscription CLI:   --engine claude-code   or   --engine codex",
      "  2. Direct API env vars:      SCISPARK_SANDBOX_PROVIDER=anthropic SCISPARK_SANDBOX_API_KEY=sk-ant-... (or ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY / OPENROUTER_API_KEY)",
      "  3. Copy from existing vault: --copy-ai-from-vault (read-only; copies settings into disposable /tmp profiles without touching your real vault)",
    ].join("\n"),
  )
}

function findFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.unref()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (!address || typeof address === "string") {
        server.close()
        reject(new Error("Could not allocate a loopback port on 127.0.0.1"))
        return
      }
      const { port } = address
      server.close((err) => (err ? reject(err) : resolvePort(port)))
    })
  })
}

async function waitForServerReady(baseURL, child, getStderr, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `Sandbox Next.js server exited prematurely with code ${child.exitCode}.\n${redactSecrets(getStderr())}`,
      )
    }
    try {
      const res = await fetch(`${baseURL}/api/local-profiles/session`, {
        signal: AbortSignal.timeout(2_000),
      })
      if (res.ok) return
    } catch {
      // Server still booting.
    }
    await new Promise((r) => setTimeout(r, 350))
  }
  throw new Error(
    `Timed out waiting ${Math.round(timeoutMs / 1000)}s for sandbox server at ${baseURL}.\n${redactSecrets(getStderr())}`,
  )
}

/**
 * Starts an isolated local SciSpark Next.js server pointing exclusively at
 * disposable vault and profile directories under `rootDir`.
 */
export async function startSandboxServer({ rootDir, port, dev = false } = {}) {
  const chosenRoot = rootDir
    ? assertSafeSandboxRoot(rootDir)
    : assertSafeSandboxRoot(mkdtempSync(join(tmpdir(), "scispark-persona-sandbox-")))

  const defaultVault = join(chosenRoot, "default-vault")
  const profilesDir = join(chosenRoot, "profiles")
  mkdirSync(defaultVault, { recursive: true })
  mkdirSync(profilesDir, { recursive: true })

  const chosenPort = port ?? (await findFreePort())
  const baseURL = `http://127.0.0.1:${chosenPort}`
  const hasProdBuild = existsSync(join(REPO_ROOT, ".next", "BUILD_ID"))
  const useProd = !dev && hasProdBuild
  const nextBin = join(REPO_ROOT, "node_modules", "next", "dist", "bin", "next")
  if (!existsSync(nextBin)) {
    throw new Error(`Next.js binary not found at ${nextBin}. Run npm install first.`)
  }

  const nextArgs = [nextBin, useProd ? "start" : "dev", "--hostname", "127.0.0.1", "--port", String(chosenPort)]
  const childEnv = {
    ...process.env,
    SCISPARK_VAULT: defaultVault,
    SCISPARK_PROFILES_DIR: profilesDir,
    SCISPARK_SCHEDULER: "off",
    NEXT_TELEMETRY_DISABLED: "1",
  }
  if (useProd) childEnv.NODE_ENV = "production"
  else delete childEnv.NODE_ENV

  let stderrBuf = ""
  const child = spawn(process.execPath, nextArgs, {
    cwd: REPO_ROOT,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  })

  child.stderr?.on("data", (chunk) => {
    stderrBuf = (stderrBuf + chunk.toString("utf-8")).slice(-8_000)
  })
  child.stdout?.on("data", () => {
    // Drain stdout so the child never blocks on pipe buffers.
  })

  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    if (child.exitCode !== null) return
    await new Promise((resolveStop) => {
      const killTimer = setTimeout(() => {
        if (child.exitCode === null) {
          try { child.kill("SIGKILL") } catch { /* already exited */ }
        }
        resolveStop()
      }, 5_000)
      killTimer.unref()
      child.once("exit", () => {
        clearTimeout(killTimer)
        resolveStop()
      })
      try { child.kill("SIGTERM") } catch { resolveStop() }
    })
  }

  try {
    await waitForServerReady(baseURL, child, () => stderrBuf)
  } catch (err) {
    await stop()
    throw err
  }

  return { baseURL, port: chosenPort, rootDir: chosenRoot, mode: useProd ? "start" : "dev", stop }
}

/** Safely deletes a disposable sandbox directory after re-verifying path safety. */
export function cleanupSandboxDir(rootDir) {
  const safe = assertSafeSandboxRoot(rootDir)
  rmSync(safe, { recursive: true, force: true })
}

function extractSessionCookie(response) {
  const rawList =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : response.headers.get("set-cookie")
        ? [response.headers.get("set-cookie")]
        : []
  for (const header of rawList) {
    const match = /(?:^|,\s*)(scispark-session=[^;]+)/.exec(header)
    if (match) return match[1]
  }
  throw new Error("Server did not return a scispark-session cookie on POST /api/local-profiles/session")
}

function serializeMarkdownPage(frontmatter, body) {
  const yamlSrc = stringifyYaml(frontmatter, { lineWidth: 0 }).trimEnd()
  return `---\n${yamlSrc}\n---\n\n${String(body ?? "").trimEnd()}\n`
}

function slugifySimple(title) {
  return String(title)
    .toLowerCase()
    .replace(/[^a-z0-9\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

/**
 * Seeds each persona into the isolated sandbox server via the real HTTP APIs,
 * then revokes the temporary seeding session so the browser opens on the clean
 * Profile Chooser with all seeded personas ready to click.
 */
export async function seedSandboxPersonas({ baseURL, personas, aiConfig, budgetUsd = 1.5 }) {
  const secrets = [aiConfig?.apiKey, aiConfig?.s2ApiKey]
  const results = []

  const apiCall = async (path, init, session) => {
    const headers = {
      ...(init?.headers ?? {}),
      ...(session ? { cookie: session.cookie, "x-scispark-profile": session.profileId } : {}),
    }
    const res = await fetch(`${baseURL}${path}`, { ...init, headers })
    if (!res.ok) {
      const bodyText = await res.text().catch(() => "")
      throw new Error(
        redactSecrets(
          `Sandbox seed API ${init?.method ?? "GET"} ${path} failed (${res.status}): ${bodyText.slice(0, 400)}`,
          secrets,
        ),
      )
    }
    return res
  }

  for (const persona of personas) {
    // 1. Create local profile
    const createdRes = await apiCall("/api/local-profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: persona.name }),
    })
    const { profile } = await createdRes.json()

    // 2. Open session for this profile
    const sessionRes = await apiCall("/api/local-profiles/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profileId: profile.id }),
    })
    const session = {
      profileId: profile.id,
      cookie: extractSessionCookie(sessionRes),
    }

    try {
      // 3. Configure real AI connection + per-profile daily budget cap + UI theme
      const llmPatch =
        aiConfig.mode === "engine"
          ? {
              engines: {
                kind: aiConfig.engine,
                models: {
                  codex:
                    aiConfig.engine === "codex"
                      ? { fast: aiConfig.fastModel, strong: aiConfig.strongModel }
                      : DEFAULT_ENGINE_MODELS.codex,
                  "claude-code":
                    aiConfig.engine === "claude-code"
                      ? { fast: aiConfig.fastModel, strong: aiConfig.strongModel }
                      : DEFAULT_ENGINE_MODELS["claude-code"],
                },
                timeoutSeconds: 180,
              },
              dailyBudgetUsd: budgetUsd,
            }
          : {
              engines: {
                kind: "api",
                models: DEFAULT_ENGINE_MODELS,
                timeoutSeconds: 180,
              },
              keys: { [aiConfig.provider]: aiConfig.apiKey },
              tierModels: {
                strong: { provider: aiConfig.provider, model: aiConfig.strongModel },
                fast: { provider: aiConfig.provider, model: aiConfig.fastModel },
              },
              dailyBudgetUsd: budgetUsd,
              ...(aiConfig.baseUrl && (aiConfig.provider === "openai" || aiConfig.provider === "openrouter")
                ? { baseUrls: { [aiConfig.provider]: aiConfig.baseUrl } }
                : {}),
            }

      await apiCall(
        "/api/settings",
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ patch: llmPatch, ui: { theme: persona.theme } }),
        },
        session,
      )

      // 4. Configure paper sources (+ optional S2 API key)
      await apiCall(
        "/api/settings/paper-sources",
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabledSources: persona.paperSources,
            ...(aiConfig.s2ApiKey ? { apiKey: aiConfig.s2ApiKey } : {}),
          }),
        },
        session,
      )

      // 5. Save onboarding profile (cold-start persona still keeps 0 KB papers)
      await apiCall(
        "/api/profile",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: persona.name,
            role: persona.role,
            fields: persona.fields,
            topics: persona.topics,
            feedPrefs: persona.feedPrefs,
            recommendations: {
              diversity: persona.diversity,
              learnFromFeedback: persona.learnFromFeedback,
              resetAt: null,
            },
          }),
        },
        session,
      )

      // 6. Create research projects / tracks
      const createdProjects = []
      const projectIdLookup = new Map()
      for (const proj of persona.projects ?? []) {
        const projRes = await apiCall(
          "/api/projects",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              title: proj.title,
              description: proj.description,
              instructions: proj.instructions ?? "",
              overview: proj.overview ?? proj.description,
            }),
          },
          session,
        )
        const projJson = await projRes.json()
        const created = projJson.result
        createdProjects.push({ id: created.id, title: created.title })
        projectIdLookup.set(created.id, created.id)
        projectIdLookup.set(slugifySimple(proj.title), created.id)
        projectIdLookup.set(proj.title.toLowerCase(), created.id)
      }

      // 7. Write realistic seed wiki pages with resolved project memberships
      for (const page of persona.seedPages ?? []) {
        const fm = { ...page.frontmatter }
        if (Array.isArray(fm.projects)) {
          fm.projects = [
            ...new Set(
              fm.projects.map(
                (ref) =>
                  projectIdLookup.get(ref) ??
                  projectIdLookup.get(slugifySimple(ref)) ??
                  projectIdLookup.get(String(ref).toLowerCase()) ??
                  ref,
              ),
            ),
          ]
        }
        const markdown = serializeMarkdownPage(fm, page.body)
        await apiCall(
          `/api/vault/file?path=${encodeURIComponent(page.path)}`,
          {
            method: "PUT",
            headers: { "content-type": "text/plain; charset=utf-8", "x-vault-text": "1" },
            body: markdown,
          },
          session,
        )
      }

      results.push({
        persona,
        profileId: profile.id,
        vaultPath: profile.vaultPath,
        projects: createdProjects,
      })
    } finally {
      // 8. Log out cleanly so the Profile Chooser opens ready for all personas
      await apiCall("/api/local-profiles/session", { method: "DELETE" }, session).catch(() => {})
    }
  }

  return results
}
