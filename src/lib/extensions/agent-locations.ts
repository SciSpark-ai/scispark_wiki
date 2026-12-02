import { constants } from "node:fs"
import { createHash } from "node:crypto"
import { lstat, open, opendir, realpath } from "node:fs/promises"
import { basename, join, resolve, sep } from "node:path"
import { homedir } from "node:os"
import { z } from "zod"
import { DiscoveryRootSelectionSchema, IMPORT_LIMITS, PackagePathSchema, type DiscoveryRoot, type DiscoveryRootSelection } from "./import-contract"

// Never use agent settings, authentication, sessions or executable hooks as
// discovery input, even if a skill links to them or a folder alias hides them.
const PROTECTED = /^(?:\.git|node_modules|\.venv|__pycache__|\.ssh|\.aws|\.credentials(?:\..*)?|\.claude\.json|\.netrc|\.env(?:\..*)?|auth(?:\..*)?|credentials?(?:\..*)?|secrets?(?:\..*)?|sessions?|session[-_].*|history(?:\..*)?|settings(?:\.local)?\.json|config\.toml|\.mcp\.json|\.lsp\.json)$/i
function protectedPath(path: string) { return path.split(/[\\/]/).some(part => PROTECTED.test(part)) }

/**
 * Canonical research-skill vocabulary shared by package filtering
 * (`agent-locations.ts`) and candidate ranking (`discovery.ts`) so any skill
 * accepted by research discovery always receives a positive `researchScore`.
 */
export const RESEARCH_TERM_PATTERNS: readonly RegExp[] = [
  /\bacademic\b/i,
  /\barxiv\b/i,
  /\bbibliograph\w*\b/i,
  /\bcitation\w*\b/i,
  /\bdataset\w*\b/i,
  /\bexperiment\w*\b/i,
  /\bformula\w*\b/i,
  /\bgrant\w*\b/i,
  /\bhypothes\w*\b/i,
  /\bjournal\w*\b/i,
  /\bliterature\b/i,
  /\bmanuscript\w*\b/i,
  /\bpaper\w*\b/i,
  /\bpatent\w*\b/i,
  /\bproof\w*\b/i,
  /\brebuttal\w*\b/i,
  /\bresearch\w*\b/i,
  /\breviewer\w*\b/i,
  /\bscholar\w*\b/i,
  /\bscien\w*\b/i,
]

export function hasResearchTerms(text: string): boolean {
  return RESEARCH_TERM_PATTERNS.some((pattern) => pattern.test(text))
}

export function scoreResearchText(text: string): number {
  let matches = 0
  for (const pattern of RESEARCH_TERM_PATTERNS) {
    if (pattern.test(text)) matches++
  }
  return Math.min(100, matches * 10)
}

async function installedCodexRoots(userHome: string): Promise<DiscoveryRoot[]> {
  const canonicalHome = await realpath(/* turbopackIgnore: true */ userHome).catch(() => userHome)
  const candidates: DiscoveryRoot[] = [
    { agent: "codex", layout: "skill-collection", path: join(userHome, ".codex", "skills") },
    { agent: "codex", layout: "skill-collection", path: join(userHome, ".agents", "skills") },
    { agent: "codex", layout: "plugin-collection", path: join(userHome, ".codex", "plugins", "cache") },
  ]
  const roots: DiscoveryRoot[] = []
  for (const candidate of candidates) {
    let path: string
    try { path = await realpath(/* turbopackIgnore: true */ candidate.path) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error }
    roots.push({ ...candidate, path })
    if (candidate.layout !== "skill-collection") continue
    const directory = await opendir(path)
    for await (const entry of directory) {
      if (PROTECTED.test(entry.name)) continue
      const source = join(/* turbopackIgnore: true */ path, entry.name)
      let entryStat
      try { entryStat = await lstat(source) } catch { continue }
      if (!entryStat.isSymbolicLink()) continue
      let target: string
      try { target = await realpath(/* turbopackIgnore: true */ source) } catch { continue }
      if (target === sep || target === userHome || target === canonicalHome || protectedPath(target)) continue
      let targetStat
      try { targetStat = await lstat(target) } catch { continue }
      if (targetStat.isDirectory()) roots.push({ agent: "codex", layout: "permission", path: target })
    }
  }
  const unique = [...new Map(roots.map(root => [`${root.layout}:${root.path}`, root])).values()]
  if (unique.length > 64) throw new Error("Codex uses more skill locations than one discovery session can review. Choose a specific folder.")
  return unique
}
export async function canonicalDiscoveryRoots(input: DiscoveryRootSelection[], userHome = homedir()): Promise<DiscoveryRoot[]> {
  const canonicalHome = await realpath(/* turbopackIgnore: true */ userHome).catch(() => userHome)
  const selections = z.array(DiscoveryRootSelectionSchema).min(1).max(16).parse(input), output: DiscoveryRoot[] = []
  for (const selection of selections) {
    const preset = "preset" in selection
    const chosen: DiscoveryRoot[] = preset ? await installedCodexRoots(userHome) : [selection]
    for (const root of chosen) {
      let path: string
      try { path = await realpath(/* turbopackIgnore: true */ root.path) }
      catch (error) {
        if (preset && (error as NodeJS.ErrnoException).code === "ENOENT") continue
        throw error
      }
      if (path === sep || path === userHome || path === canonicalHome || protectedPath(path) || !(await lstat(path)).isDirectory()) throw new Error("Discovery permission requires a specific skills or agent folder")
      output.push({ ...root, path })
    }
  }
  if (!output.length) throw new Error("No Codex skills installation was found. Choose another folder.")
  return output
}
export type AgentPackage = { rootIndex: number; label: string; sourceKey: string; path: string; files: Map<string, Buffer>; entries: string[]; optional?: boolean }
class PackageEntryLimitError extends Error {}
/** A single bounded scan; only narrowly recognized locations below consented
 * canonical roots are enumerated. Agent credentials and settings stay excluded. */
export async function collectAgentPackages(roots: DiscoveryRoot[], assertPermission: () => void): Promise<AgentPackage[]> {
  let visitedEntries = 0, totalBytes = 0
  const packages: AgentPackage[] = []
  const allowed = (path: string) => roots.some(root => path === root.path || path.startsWith(root.path + sep))
  async function canonical(path: string): Promise<string> {
    assertPermission()
    if (protectedPath(path)) throw new Error("Discovery permission excludes protected files")
    const target = await realpath(/* turbopackIgnore: true */ path)
    if (!allowed(target) || protectedPath(target)) throw new Error("Discovery permission: path escapes consented roots")
    return target
  }
  async function exists(path: string) {
    try { await lstat(path); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error }
  }
  async function children(path: string, packageCounter?: { entries: number }) {
    const target = await canonical(path), names: string[] = []
    const directory = await opendir(target)
    for await (const entry of directory) {
      if (packageCounter) {
        if (++packageCounter.entries > IMPORT_LIMITS.entries) throw new PackageEntryLimitError("Discovery package entry limit exceeded")
      } else if (++visitedEntries > IMPORT_LIMITS.entries) throw new Error("Discovery entry limit exceeded")
      if (!PROTECTED.test(entry.name)) names.push(entry.name)
    }
    return names.sort()
  }
  async function bytes(path: string, limit = IMPORT_LIMITS.fileBytes): Promise<Buffer> {
    const target = await canonical(path)
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      if (!info.isFile() || info.size > limit) throw new Error("Discovery file type or size limit")
      const chunks: Buffer[] = []; let size = 0
      for await (const chunk of file.createReadStream({ autoClose: false })) {
        assertPermission(); size += chunk.length; totalBytes += chunk.length
        if (size > limit || totalBytes > IMPORT_LIMITS.expandedBytes) throw new Error("Discovery byte limit exceeded")
        chunks.push(Buffer.from(chunk))
      }
      if (await canonical(path) !== target) throw new Error("Discovery permission: source changed")
      return Buffer.concat(chunks)
    } finally { await file.close() }
  }
  async function isResearchSkill(path: string): Promise<boolean> {
    if (!await exists(path)) return false
    let target: string
    try { target = await canonical(path) }
    catch (error) {
      assertPermission()
      const stat = await lstat(path).catch(() => null)
      if (stat?.isSymbolicLink()) return false
      throw error
    }
    const info = await lstat(target)
    if (!info.isFile() || info.size > 1024 * 1024) return false
    return hasResearchTerms((await bytes(path, 1024 * 1024)).toString("utf8"))
  }
  async function snapshot(path: string, rootIndex: number, label: string, skillDirectories?: string[], optional = false) {
    const contentRoot = await canonical(path)
    if (contentRoot !== path && !roots.some(root => root.layout !== "config" && (contentRoot === root.path || contentRoot.startsWith(root.path + sep)))) throw new Error("Discovery permission: content root alias needs explicit selection")
    const inContent = async (source: string) => {
      const resolved = await canonical(source)
      if (resolved !== contentRoot && !resolved.startsWith(contentRoot + sep)) throw new Error("Discovery permission: resource escapes content root")
      return resolved
    }
    const files = new Map<string, Buffer>(), packageCounter = { entries: 0 }
    async function walk(directory: string, prefix: string, ancestors: Set<string>) {
      const target = await inContent(directory)
      if (ancestors.has(target) || ancestors.size >= 64) throw new Error("Discovery directory cycle or depth limit")
      const next = new Set([...ancestors, target])
      for (const name of await children(directory, packageCounter)) {
        const local = prefix + name
        if (!PackagePathSchema.safeParse(local).success) continue
        const source = join(/* turbopackIgnore: true */ directory, name), resolved = await inContent(source), info = await lstat(resolved)
        if (info.isDirectory()) await walk(source, local + "/", next)
        else if (info.isFile() && info.size <= IMPORT_LIMITS.fileBytes) files.set(local, await bytes(source))
        else if (info.isFile()) continue
        else throw new Error("Discovery unsupported source type")
      }
    }
    await walk(path, "", new Set())
    const entries = [...files.keys()].filter(file => basename(file) === "SKILL.md" && (!skillDirectories || skillDirectories.some(dir => dir === "." || file.startsWith(dir + "/"))))
    if (entries.length) packages.push({ rootIndex, label, path: contentRoot, sourceKey: createHash("sha256").update(contentRoot).digest("hex"), files, entries, ...(optional ? { optional: true } : {}) })
    if (packages.length > 1000) throw new Error("Discovery package limit exceeded")
  }
  async function resolveOptionalCollectionEntry(source: string): Promise<string | null> {
    try {
      return await canonical(source)
    } catch (error) {
      assertPermission()
      const stat = await lstat(source).catch(() => null)
      if (stat?.isSymbolicLink()) return null
      throw error
    }
  }
  async function skillCollection(path: string, rootIndex: number, label: string, depth = 0): Promise<void> {
    if (depth > 3) return
    for (const name of await children(path)) {
      const source = join(/* turbopackIgnore: true */ path, name)
      const resolved = await resolveOptionalCollectionEntry(source)
      if (!resolved) continue
      if (!(await lstat(resolved)).isDirectory()) continue
      if (await exists(join(/* turbopackIgnore: true */ source, "SKILL.md"))) {
        if (!await isResearchSkill(join(/* turbopackIgnore: true */ source, "SKILL.md"))) continue
        try { await snapshot(source, rootIndex, `${label}: ${name}`, undefined, true) }
        catch (error) { if (!(error instanceof PackageEntryLimitError)) throw error }
      } else await skillCollection(source, rootIndex, label, depth + 1)
    }
  }
  async function researchSkillRoots(path: string, directories: string[]): Promise<string[]> {
    const visited = new Set<string>()
    const found: string[] = []
    async function walk(directory: string, depth: number): Promise<void> {
      if (depth > 4 || !await exists(directory)) return
      const target = await resolveOptionalCollectionEntry(directory)
      if (!target || visited.has(target)) return
      visited.add(target)
      if (await isResearchSkill(join(/* turbopackIgnore: true */ directory, "SKILL.md"))) { found.push(directory); return }
      for (const name of await children(directory)) {
        const source = join(/* turbopackIgnore: true */ directory, name)
        const resolved = await resolveOptionalCollectionEntry(source)
        if (resolved && (await lstat(resolved)).isDirectory()) await walk(source, depth + 1)
      }
    }
    for (const directory of directories) await walk(directory === "." ? path : join(/* turbopackIgnore: true */ path, directory), 0)
    return found
  }
  async function plugin(path: string, rootIndex: number, researchOnly = false) {
    for (const marker of [".codex-plugin/plugin.json", ".claude-plugin/plugin.json"]) {
      if (!await exists(join(/* turbopackIgnore: true */ path, marker))) continue
      const metadata: unknown = JSON.parse((await bytes(join(/* turbopackIgnore: true */ path, marker), 1024 * 1024)).toString())
      const parsed = z.object({ name: z.string().max(1000).optional(), skills: z.union([z.string(), z.array(z.string()).max(100)]).optional() }).passthrough().parse(metadata)
      const dirs = ["skills", ...(parsed.skills ? Array.isArray(parsed.skills) ? parsed.skills : [parsed.skills] : [])].map(dir => {
        const normalized = dir.replace(/^\.\//, "").replace(/\/$/, "") || "."
        if (normalized !== ".") PackagePathSchema.parse(normalized)
        return normalized
      })
      if (await exists(join(/* turbopackIgnore: true */ path, "SKILL.md"))) dirs.push(".")
      if (researchOnly) {
        for (const skillRoot of await researchSkillRoots(path, dirs)) {
          try { await snapshot(skillRoot, rootIndex, `${parsed.name || basename(path)}: ${basename(skillRoot)}`, undefined, true) }
          catch (error) { if (!(error instanceof PackageEntryLimitError)) throw error }
        }
        return true
      }
      await snapshot(path, rootIndex, parsed.name || basename(path), dirs); return true
    }
    return false
  }
  async function cache(path: string, rootIndex: number, researchOnly = false, depth = 0, ancestors = new Set<string>()): Promise<void> {
    const target = await canonical(path)
    if (ancestors.has(target)) throw new Error("Discovery directory cycle")
    if (await plugin(path, rootIndex, researchOnly)) return
    if (depth >= 3) return
    for (const name of await children(path)) {
      const sub = join(/* turbopackIgnore: true */ path, name)
      const subTarget = researchOnly ? await resolveOptionalCollectionEntry(sub) : await canonical(sub)
      if (!subTarget) continue
      if ((await lstat(subTarget)).isDirectory()) await cache(sub, rootIndex, researchOnly, depth + 1, new Set([...ancestors, target]))
    }
  }
  for (const [index, root] of roots.entries()) {
    if (await canonical(root.path) !== root.path) throw new Error("Discovery permission: selected root changed")
    if (root.layout === "permission") continue
    if (root.layout === "skill-collection") await skillCollection(root.path, index, `${root.agent} skills`)
    else if (root.layout === "skills") await snapshot(root.path, index, `${root.agent} skills`)
    else if (root.layout === "package") { if (!await plugin(root.path, index)) await snapshot(root.path, index, `${root.agent} package`) }
    else if (root.layout === "plugin-collection") await cache(root.path, index, true)
    else if (root.layout === "plugin-cache") await cache(root.path, index)
    else {
      const skillPaths = root.agent === "codex" ? ["skills", ".agents/skills", ".codex/skills"] : ["skills"]
      for (const skillPath of skillPaths) if (await exists(join(/* turbopackIgnore: true */ root.path, skillPath))) await snapshot(join(/* turbopackIgnore: true */ root.path, skillPath), index, `${root.agent} ${skillPath}`)
      const registry = join(/* turbopackIgnore: true */ root.path, "plugins/installed_plugins.json")
      if (await exists(registry)) {
        // This bounded installation inventory is data, never agent settings.
        // It selects recorded versions, not stale cache versions. It does not
        // imply that the source agent enabled the plugin or grant execution.
        const schema = z.object({ version: z.literal(2), plugins: z.record(z.string(), z.array(z.object({ installPath: z.string().min(1).max(4000), scope: z.string().optional(), version: z.string().optional() }).passthrough()).max(100)) }).passthrough()
        const registryData = schema.parse(JSON.parse((await bytes(registry, 1024 * 1024)).toString()))
        const records = Object.values(registryData.plugins).flat()
        if (records.length > 1000) throw new Error("Discovery plugin limit exceeded")
        for (const record of records) {
          const selected = resolve(root.path, "plugins", record.installPath)
          const resolved = await canonical(selected), cacheRoot = join(/* turbopackIgnore: true */ root.path, "plugins", "cache")
          if (!(resolved.startsWith(cacheRoot + sep) && selected.startsWith(cacheRoot + sep)) && !roots.some(chosen => chosen.layout !== "config" && (resolved === chosen.path || resolved.startsWith(chosen.path + sep)))) throw new Error("Discovery permission: installed content needs a separate selection")
          if (!await plugin(selected, index)) throw new Error("Unrecognized installed plugin metadata")
        }
      } else if (root.agent === "codex") {
        for (const cachePath of ["plugins/cache", ".codex/plugins/cache"]) if (await exists(join(/* turbopackIgnore: true */ root.path, cachePath))) await cache(join(/* turbopackIgnore: true */ root.path, cachePath), index)
      }
    }
  }
  return packages
}
