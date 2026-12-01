import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { parseDocument, serializeDocument } from "@/lib/vault/frontmatter"
import {
  SandboxPersonasFileSchema,
  assertSafeSandboxRoot,
  redactSecrets,
} from "../personas"

const PERSONAS_PATH = resolve(process.cwd(), "scripts/sandbox/personas.json")
const RUNTIME_URL = new URL("../../../../scripts/sandbox/runtime.mjs", import.meta.url).href

interface RuntimeModule {
  loadPersonas: (filterIds?: string[] | string) => Array<{ id: string; name: string }>
  parseSandboxArgs: (argv?: string[]) => {
    dir: string | null
    port: number | null
    dev: boolean
    keep: boolean
    personas: string[]
    budget: number
    engine: string | null
    provider: string | null
    baseUrl: string | null
    strongModel: string | null
    fastModel: string | null
    copyAiFromVault: boolean
    headed: boolean
    skipJudge: boolean
    out: string | null
    help: boolean
  }
  assertSafeSandboxRoot: (dir: string, opts?: Record<string, string>) => string
  resolveRealAiConfig: (
    args?: Record<string, unknown>,
    env?: Record<string, string | undefined>,
  ) => {
    mode: "engine" | "api"
    engine: string | null
    provider: string
    apiKey: string | null
    baseUrl: string | null
    fastModel: string
    strongModel: string
    s2ApiKey: string | null
    summary: string
  }
}

describe("5-persona sandbox catalog & safety helpers", () => {
  it("validates all 5 personas in scripts/sandbox/personas.json against the strict schema", () => {
    const raw = JSON.parse(readFileSync(PERSONAS_PATH, "utf-8")) as unknown
    const parsed = SandboxPersonasFileSchema.parse(raw)

    expect(parsed.version).toBe(1)
    expect(parsed.personas).toHaveLength(5)
    expect(parsed.personas.map((p) => p.id)).toEqual([
      "mech-undergrad",
      "neuro-phd",
      "biochem-postdoc",
      "psych-clinician",
      "math-pi",
    ])

    // All 5 distinct requested disciplines and career stages are covered.
    expect(new Set(parsed.personas.map((p) => p.discipline)).size).toBe(5)
    expect(new Set(parsed.personas.map((p) => p.careerStage)).size).toBe(5)

    // Cold-start persona genuinely starts with zero papers and zero projects.
    const coldStart = parsed.personas.find((p) => p.id === "mech-undergrad")!
    expect(coldStart.seedPages).toEqual([])
    expect(coldStart.projects).toEqual([])

    // Psychiatry clinician seeds the concept page with existing clinical notes and checks dark+mobile.
    const psych = parsed.personas.find((p) => p.id === "psych-clinician")!
    expect(psych.theme).toBe("dark")
    expect(psych.journey.checkDark).toBe(true)
    expect(psych.journey.checkMobile).toBe(true)
    expect(psych.seedPages.some((p) => p.path === "wiki/concepts/tms-depression-efficacy.md")).toBe(true)

    // Every seedPage serializes and round-trips cleanly through SciSpark's strict frontmatter parser.
    for (const persona of parsed.personas) {
      for (const page of persona.seedPages) {
        const serialized = serializeDocument(page.frontmatter, page.body)
        const reparsed = parseDocument(serialized)
        expect(reparsed.frontmatter.type).toBe(page.frontmatter.type)
        expect(reparsed.frontmatter.title).toBe(page.frontmatter.title)
        expect(reparsed.body.trim().length).toBeGreaterThan(0)
      }
    }
  })

  it("assertSafeSandboxRoot rejects filesystem root, home, ~/SciSpark*, SCISPARK_VAULT, SCISPARK_PROFILES_DIR, repo root, and arbitrary folders", () => {
    const home = "/Users/tester"
    const repo = "/Users/tester/Documents/SciSpark_paper_manager"
    const tmp = "/tmp"
    const envVault = "/Users/tester/custom-vault"
    const envProfiles = "/Users/tester/.custom-profiles"

    for (const unsafe of [
      "",
      "/",
      home,
      `${home}/SciSpark`,
      `${home}/SciSpark/vault`,
      `${home}/SciSpark-backup/sandbox`,
      repo,
      `${repo}/.next-sandbox`,
      `${repo}/scripts/sandbox`,
      envVault,
      `${envVault}/sub`,
      envProfiles,
      `${envProfiles}/vaults/p1`,
      `${home}/Documents/random-folder`,
    ]) {
      expect(
        () => assertSafeSandboxRoot(unsafe, home, repo, tmp, envVault, envProfiles),
        `should reject ${unsafe}`,
      ).toThrow()
    }

    // Allows disposable temp dirs and explicitly named scispark-persona-sandbox dirs outside home/repo.
    expect(assertSafeSandboxRoot("/tmp/scispark-persona-sandbox-abc123", home, repo, tmp, envVault)).toBe(
      "/tmp/scispark-persona-sandbox-abc123",
    )
    expect(
      assertSafeSandboxRoot("/var/folders/xx/scispark-persona-sandbox-run1", home, repo, "/var/folders/xx", envVault),
    ).toBe("/var/folders/xx/scispark-persona-sandbox-run1")
    expect(
      assertSafeSandboxRoot(`${home}/Desktop/scispark-persona-sandbox-demo`, home, repo, tmp, envVault),
    ).toBe(`${home}/Desktop/scispark-persona-sandbox-demo`)
  })

  it("redactSecrets strips explicit secrets, URL-encoded secrets, and standard provider key patterns", () => {
    const raw = [
      "Authorization: Bearer tok_super_secret_bearer_token_999",
      "Anthropic key sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456",
      "OpenRouter key sk-or-v1-1234567890abcdef1234567890abcdef",
      "Gemini key AIzaSyD1234567890abcdefghijkLMNOPQRS",
      "Custom secret my-custom+key/value=42 and encoded my-custom%2Bkey%2Fvalue%3D42",
      "x-api-key: s2_custom_secret_header_value",
    ].join("\n")

    const redacted = redactSecrets(raw, ["my-custom+key/value=42", "s2_custom_secret_header_value"])
    expect(redacted).not.toContain("tok_super_secret_bearer_token_999")
    expect(redacted).not.toContain("sk-ant-api03")
    expect(redacted).not.toContain("sk-or-v1-")
    expect(redacted).not.toContain("AIzaSyD")
    expect(redacted).not.toContain("my-custom+key/value=42")
    expect(redacted).not.toContain("my-custom%2Bkey%2Fvalue%3D42")
    expect(redacted).not.toContain("s2_custom_secret_header_value")
    expect(redacted).toContain("[REDACTED]")
  })

  it("runtime.mjs parses args, filters personas, enforces real AI connections, and keeps summaries secret-free", async () => {
    const runtime = (await import(/* @vite-ignore */ RUNTIME_URL)) as RuntimeModule

    expect(runtime.loadPersonas().map((p) => p.id)).toHaveLength(5)
    expect(runtime.loadPersonas(["neuro-phd,math-pi"]).map((p) => p.id)).toEqual(["neuro-phd", "math-pi"])
    expect(() => runtime.loadPersonas(["nonexistent"])).toThrow(/Unknown persona id/i)

    const parsed = runtime.parseSandboxArgs([
      "--engine",
      "claude-code",
      "--persona",
      "mech-undergrad,psych-clinician",
      "--budget",
      "2.5",
      "--keep",
      "--headed",
      "--skip-judge",
      "--out",
      "/tmp/out",
    ])
    expect(parsed).toMatchObject({
      engine: "claude-code",
      personas: ["mech-undergrad", "psych-clinician"],
      budget: 2.5,
      keep: true,
      headed: true,
      skipJudge: true,
      out: "/tmp/out",
      help: false,
    })

    // Refuses to start with zero real AI config (no mock fallback).
    expect(() => runtime.resolveRealAiConfig({}, {})).toThrow(/No real AI connection configured/i)

    // Resolves local engine config cleanly.
    const engineCfg = runtime.resolveRealAiConfig({ engine: "codex" }, {})
    expect(engineCfg.mode).toBe("engine")
    expect(engineCfg.engine).toBe("codex")
    expect(engineCfg.summary).toContain("codex")

    // Resolves explicit API env var without leaking secret in summary.
    const secretKey = "sk-ant-api03-testsecretvalue1234567890"
    const apiCfg = runtime.resolveRealAiConfig({}, { SCISPARK_SANDBOX_API_KEY: secretKey })
    expect(apiCfg.mode).toBe("api")
    expect(apiCfg.provider).toBe("anthropic")
    expect(apiCfg.apiKey).toBe(secretKey)
    expect(apiCfg.summary).not.toContain(secretKey)

    // Copies read-only from multi-profile .scispark-profiles layout (profiles.json & vaults/<id>)
    // AND honors explicit --copy-ai-from-vault ahead of ambient shell provider keys!
    const fakeRoot = mkdtempSync(join(tmpdir(), "scispark-fake-multi-"))
    try {
      const emptyDefaultVault = join(fakeRoot, "vault")
      const profilesDir = join(fakeRoot, ".scispark-profiles")
      const subVault = join(profilesDir, "vaults", "prof-1")
      mkdirSync(emptyDefaultVault, { recursive: true })
      mkdirSync(join(subVault, ".scispark"), { recursive: true })
      const fakeVaultKey = "sk-proj-vaultcopiedkey9876543210abcdef"
      const fakeS2Key = "s2-secret-key-987654321"
      writeFileSync(
        join(profilesDir, "profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: [{ id: "prof-1", name: "Main Profile", vaultPath: subVault }],
        }),
      )
      writeFileSync(
        join(subVault, ".scispark", "settings.json"),
        JSON.stringify({
          llm: {
            keys: { openai: fakeVaultKey },
            tierModels: {
              strong: { provider: "openai", model: "gpt-4o" },
              fast: { provider: "openai", model: "gpt-4o-mini" },
            },
          },
          paperSources: { s2: { apiKey: fakeS2Key } },
        }),
      )
      const copied = runtime.resolveRealAiConfig(
        { copyAiFromVault: true },
        {
          SCISPARK_VAULT: emptyDefaultVault,
          // Ambient shell key must NOT shadow explicit --copy-ai-from-vault!
          ANTHROPIC_API_KEY: "sk-ant-api03-ambientkeyshouldnotwin9999",
        },
      )
      expect(copied.mode).toBe("api")
      expect(copied.provider).toBe("openai")
      expect(copied.apiKey).toBe(fakeVaultKey)
      expect(copied.s2ApiKey).toBe(fakeS2Key)
      expect(copied.summary).not.toContain(fakeVaultKey)
      expect(copied.summary).not.toContain(fakeS2Key)

      // Runtime assertSafeSandboxRoot also blocks SCISPARK_PROFILES_DIR overlap.
      expect(() =>
        runtime.assertSafeSandboxRoot(profilesDir, { envProfilesDir: profilesDir }),
      ).toThrow(/SCISPARK_PROFILES_DIR/)
    } finally {
      rmSync(fakeRoot, { recursive: true, force: true })
    }
  })
})
