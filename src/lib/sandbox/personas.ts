import { homedir, tmpdir } from "node:os"
import { basename, parse, resolve, sep } from "node:path"
import { z } from "zod"

export const VALID_PAPER_SOURCES = ["arxiv", "openalex", "s2", "pubmed"] as const

export const PersonaProjectSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    description: z.string().trim().min(1).max(2000),
    instructions: z.string().trim().max(10000),
    overview: z.string().trim().max(20000).optional(),
  })
  .strict()

export type PersonaProject = z.infer<typeof PersonaProjectSchema>

export const PersonaSeedFrontmatterSchema = z
  .object({
    type: z.string().trim().min(1),
    title: z.string().trim().min(1),
    created: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    updated: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    tags: z.array(z.string()),
    related: z.array(z.string()),
    sources: z.array(z.string()),
  })
  .passthrough()

export const PersonaSeedPageSchema = z
  .object({
    path: z
      .string()
      .trim()
      .min(1)
      .refine(
        (p) =>
          p.startsWith("wiki/") &&
          p.endsWith(".md") &&
          !p.includes("..") &&
          !p.includes("\\") &&
          !p.includes(":"),
        "seedPage path must be a safe wiki/*.md relative path",
      ),
    frontmatter: PersonaSeedFrontmatterSchema,
    body: z.string().trim().min(1),
  })
  .strict()

export type PersonaSeedPage = z.infer<typeof PersonaSeedPageSchema>

export const PersonaJourneySchema = z
  .object({
    discussPrompt: z.string().trim().min(1),
    searchQuery: z.string().trim().min(1),
    comparisonPrompt: z.string().trim().min(1),
    expectedTrendingFields: z.array(z.string().trim().min(1)).min(1),
    sparkFocus: z.string().trim().min(1),
    checkMobile: z.boolean(),
    checkDark: z.boolean(),
  })
  .strict()

export type PersonaJourney = z.infer<typeof PersonaJourneySchema>

export const SandboxPersonaSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,48})$/),
    name: z.string().trim().min(1).max(80),
    discipline: z.string().trim().min(1).max(120),
    careerStage: z.string().trim().min(1).max(120),
    role: z.string().trim().min(1).max(500),
    fields: z.string().trim().min(1).max(500),
    topics: z.string().trim().min(1).max(1000),
    feedPrefs: z.string().trim().min(1).max(1000),
    diversity: z.enum(["focused", "balanced", "exploratory"]),
    learnFromFeedback: z.boolean(),
    paperSources: z.array(z.enum(VALID_PAPER_SOURCES)).min(1),
    theme: z.enum(["light", "dark"]),
    viewport: z.enum(["desktop", "mobile-and-desktop"]).optional(),
    projects: z.array(PersonaProjectSchema),
    seedPages: z.array(PersonaSeedPageSchema),
    journey: PersonaJourneySchema,
    rubric: z.array(z.string().trim().min(10)).min(2),
  })
  .strict()

export type SandboxPersona = z.infer<typeof SandboxPersonaSchema>

export const SandboxPersonasFileSchema = z
  .object({
    version: z.literal(1),
    personas: z.array(SandboxPersonaSchema).min(1),
  })
  .strict()
  .refine(
    (doc) => new Set(doc.personas.map((p) => p.id)).size === doc.personas.length,
    "persona ids must be unique",
  )

export type SandboxPersonasFile = z.infer<typeof SandboxPersonasFileSchema>

function pathsOverlap(a: string, b: string): boolean {
  const normA = a.toLowerCase()
  const normB = b.toLowerCase()
  return (
    normA === normB ||
    normA.startsWith(normB + sep) ||
    normB.startsWith(normA + sep)
  )
}

function isInsideDir(candidate: string, parent: string): boolean {
  const normC = candidate.toLowerCase()
  const normP = parent.toLowerCase()
  return normC.startsWith(normP + sep)
}

/**
 * Pure path-safety guard ensuring the disposable persona sandbox can NEVER
 * target or delete `/`, `$HOME`, `~/SciSpark*`, `SCISPARK_VAULT`, the git repo
 * root, or arbitrary user directories outside `tmpdir()`.
 */
export function assertSafeSandboxRoot(
  candidateDir: string,
  homeDir: string = homedir(),
  repoRoot: string = process.cwd(),
  tempRoot: string = tmpdir(),
  envVault?: string,
  envProfilesDir?: string,
): string {
  if (typeof candidateDir !== "string" || candidateDir.trim().length === 0) {
    throw new Error("Sandbox directory must be a non-empty path.")
  }
  const resolved = resolve(candidateDir.trim())
  const rootPath = parse(resolved).root
  if (resolved === rootPath) {
    throw new Error(`Refusing unsafe sandbox directory (filesystem root): ${resolved}`)
  }

  const resolvedHome = resolve(homeDir)
  if (resolved.toLowerCase() === resolvedHome.toLowerCase()) {
    throw new Error(`Refusing unsafe sandbox directory (home directory): ${resolved}`)
  }

  // Block ~/SciSpark and any ~/SciSpark* directory (real user vaults/profiles).
  const homePrefix = resolvedHome.toLowerCase() + sep
  const lowerResolved = resolved.toLowerCase()
  if (lowerResolved.startsWith(homePrefix)) {
    const firstSegment = lowerResolved.slice(homePrefix.length).split(sep)[0] ?? ""
    if (firstSegment.startsWith("scispark")) {
      throw new Error(`Refusing unsafe sandbox directory overlapping user SciSpark data: ${resolved}`)
    }
  }

  if (envVault && envVault.trim().length > 0) {
    const resolvedEnvVault = resolve(envVault.trim())
    if (pathsOverlap(resolved, resolvedEnvVault)) {
      throw new Error(`Refusing unsafe sandbox directory overlapping SCISPARK_VAULT: ${resolved}`)
    }
  }

  if (envProfilesDir && envProfilesDir.trim().length > 0) {
    const resolvedProfiles = resolve(envProfilesDir.trim())
    if (pathsOverlap(resolved, resolvedProfiles)) {
      throw new Error(`Refusing unsafe sandbox directory overlapping SCISPARK_PROFILES_DIR: ${resolved}`)
    }
  }

  const resolvedRepo = resolve(repoRoot)
  if (pathsOverlap(resolved, resolvedRepo)) {
    throw new Error(`Refusing unsafe sandbox directory overlapping repository root: ${resolved}`)
  }

  const allowedTempRoots = [resolve(tempRoot), "/tmp", "/private/tmp"]
  const insideTemp = allowedTempRoots.some((root) => isInsideDir(resolved, root))
  const explicitSandboxName = basename(resolved).toLowerCase().includes("scispark-persona-sandbox")
  if (!insideTemp && !explicitSandboxName) {
    throw new Error(
      `Refusing sandbox directory outside temp root without explicit "scispark-persona-sandbox" folder name: ${resolved}`,
    )
  }

  return resolved
}

const GENERIC_SECRET_PATTERNS: RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-or-v1-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-proj-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /(Bearer\s+)[A-Za-z0-9._-]{16,}/gi,
  /((?:x-api-key|api_key|apiKey)["']?\s*[:=]\s*["']?)[A-Za-z0-9._-]{12,}/gi,
]

/**
 * Redacts explicit secret values and common LLM/source API key patterns from
 * console logs, telemetry JSON, and Markdown UAT reports.
 */
export function redactSecrets(text: string, secrets: readonly (string | null | undefined)[] = []): string {
  let out = text
  const uniqueSecrets = [...new Set(secrets.filter((s): s is string => typeof s === "string" && s.trim().length >= 6))]
    .map((s) => s.trim())
    .sort((a, b) => b.length - a.length)

  for (const secret of uniqueSecrets) {
    out = out.split(secret).join("[REDACTED]")
    const encoded = encodeURIComponent(secret)
    if (encoded !== secret) {
      out = out.split(encoded).join("[REDACTED]")
    }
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
