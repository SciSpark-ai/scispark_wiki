import { mkdir, readFile, writeFile, rm, readdir, rename, realpath, lstat } from "node:fs/promises"
import { dirname, join, resolve, sep, relative } from "node:path"
import type { VaultStorage } from "./storage"
import { randomUUID } from "node:crypto"

const LOCK_HEARTBEAT_MS = 10_000
const LOCK_CHOOSING_STALE_MS = 30_000
const LOCK_STALE_MS = 120_000
const TEMP_FILE_RE = /\.\d+\.[a-z0-9]+\.tmp$/i

function probeProcess(pid: number): "alive" | "dead" | "eperm" {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "dead"
  try {
    process.kill(pid, 0)
    return "alive"
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === "ESRCH") return "dead"
    if (code === "EPERM") return "eperm"
    return "alive"
  }
}

export function processIsAlive(pid: number): boolean {
  return probeProcess(pid) !== "dead"
}

/**
 * VaultStorage over a real directory on disk (M11 local-runtime pivot,
 * docs/superpowers/specs/2026-07-14-m11-local-runtime-design.md). The vault is
 * plain files the user owns; this class is the server-side storage the whole
 * runtime uses. Every path is resolved and must stay under the root.
 */
export class NodeFsVaultStorage implements VaultStorage {
  private root: string
  constructor(root: string) {
    this.root = resolve(root)
  }
  get coordinationKey() { return `node-fs:${this.root}` }

  /** Lamport bakery lock over atomic contender files. Each contender writes a
   * unique `${pid}-${uuid}.json` file and heartbeats `updatedAt` while active.
   * Dead-PID (`ESRCH`), cross-user recycled-PID (`EPERM`), and stale tickets
   * whose heartbeat/mtime expired are pruned safely because unique UUID names
   * are never reused by a new owner. Corrupt records fail closed. */
  async exclusive<T>(
    name: string,
    work: () => Promise<T>,
    options?: { staleMs?: number; choosingStaleMs?: number; heartbeatMs?: number },
  ): Promise<T> {
    if (!/^[A-Za-z0-9_-]{1,160}$/.test(name)) throw new Error("Invalid lock name")
    const staleMs = options?.staleMs ?? LOCK_STALE_MS
    const choosingStaleMs = options?.choosingStaleMs ?? LOCK_CHOOSING_STALE_MS
    const heartbeatMs = options?.heartbeatMs ?? LOCK_HEARTBEAT_MS
    const prefix = `.scispark/locks/${name}/`
    const id = `${process.pid}-${randomUUID()}`
    const own = `${prefix}${id}.json`
    type Ticket = { pid: number; choosing: boolean; ticket: number; updatedAt?: number }
    const read = async (path: string): Promise<Ticket | null> => {
      const raw = await this.read(path)
      if (raw === null) return null
      let t: Ticket
      try {
        t = JSON.parse(raw) as Ticket
      } catch {
        throw new Error("Corrupt ownership record; inspect the vault lock")
      }
      if (
        !t ||
        typeof t !== "object" ||
        !Number.isSafeInteger(t.pid) ||
        t.pid < 1 ||
        typeof t.choosing !== "boolean" ||
        !Number.isSafeInteger(t.ticket) ||
        t.ticket < 0 ||
        (t.updatedAt !== undefined && (typeof t.updatedAt !== "number" || !Number.isFinite(t.updatedAt) || t.updatedAt <= 0))
      ) {
        throw new Error("Corrupt ownership record; inspect the vault lock")
      }
      const status = probeProcess(t.pid)
      if (status === "dead" || status === "eperm") {
        if (path !== own) await this.delete(path).catch(() => {})
        return null
      }
      if (path !== own) {
        let lastSeen = t.updatedAt
        if (lastSeen === undefined) {
          try {
            lastSeen = (await lstat(this.abs(path))).mtimeMs
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ENOENT") return null
            throw e
          }
        }
        const maxAge = t.choosing ? choosingStaleMs : staleMs
        if (Date.now() - lastSeen > maxAge) {
          await this.delete(path).catch(() => {})
          return null
        }
      }
      return t
    }
    const paths = async () => {
      try { return (await readdir(this.abs(prefix))).filter((p) => p.endsWith(".json")).map((p) => prefix + p) }
      catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e }
    }
    let released = false
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null
    let heartbeatInFlight: Promise<void> = Promise.resolve()
    await this.write(own, JSON.stringify({ pid: process.pid, choosing: true, ticket: 0, updatedAt: Date.now() }))
    try {
      let ticket = 1
      for (const path of await paths()) ticket = Math.max(ticket, ((await read(path))?.ticket ?? 0) + 1)
      await this.write(own, JSON.stringify({ pid: process.pid, choosing: false, ticket, updatedAt: Date.now() }))
      if (heartbeatMs > 0) {
        heartbeatTimer = setInterval(() => {
          if (released) return
          heartbeatInFlight = heartbeatInFlight.then(() =>
            released
              ? undefined
              : this.write(
                  own,
                  JSON.stringify({ pid: process.pid, choosing: false, ticket, updatedAt: Date.now() }),
                ).catch(() => {}),
          )
        }, heartbeatMs)
        heartbeatTimer.unref?.()
      }
      for (const path of await paths()) {
        if (path === own) continue
        const deadline = Date.now() + 300_000
        while (true) {
          const other = await read(path)
          if (!other || (!other.choosing && (other.ticket > ticket || (other.ticket === ticket && path > own)))) break
          if (Date.now() > deadline) throw new Error("Another vault operation is still running. Try again shortly.")
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
      }
      return await work()
    } finally {
      released = true
      if (heartbeatTimer) clearInterval(heartbeatTimer)
      await heartbeatInFlight
      await this.delete(own)
    }
  }

  private abs(path: string): string {
    const full = resolve(this.root, path)
    if (full !== this.root && !full.startsWith(this.root + sep)) {
      throw new Error(`path escapes outside the vault root: ${path}`)
    }
    return full
  }

  /** Raw generic APIs must not follow aliases to private or out-of-vault data.
   * Resolve the root itself (e.g. /tmp aliases are valid), then inspect every
   * requested component without following symlinks. Missing leaves are safe
   * only after all existing ancestors have been inspected. */
  async hasSymlinkTraversal(path: string): Promise<boolean> {
    const full = this.abs(path)
    let current = await realpath(/* turbopackIgnore: true */ this.root)
    const components = relative(this.root, full).split(sep).filter(Boolean)
    for (const component of components) {
      current = join(current, component)
      try {
        if ((await lstat(current)).isSymbolicLink()) return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
        throw error
      }
    }
    return false
  }

  async read(path: string): Promise<string | null> {
    try {
      return await readFile(this.abs(path), "utf8")
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null
      throw e
    }
  }

  async write(path: string, content: string): Promise<void> {
    const full = this.abs(path)
    await mkdir(dirname(full), { recursive: true })
    // tmp+rename so a crash mid-write never leaves a truncated file (matches the OPFS swap-file atomicity we replaced)
    const tmpPath = `${full}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    try {
      await writeFile(tmpPath, content, "utf8")
      await rename(tmpPath, full)
    } catch (e) {
      await rm(tmpPath, { force: true })
      throw e
    }
  }

  async readBinary(path: string): Promise<Uint8Array | null> {
    try {
      const buf = await readFile(this.abs(path))
      return new Uint8Array(buf)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null
      throw e
    }
  }

  async writeBinary(path: string, data: Uint8Array): Promise<void> {
    const full = this.abs(path)
    await mkdir(dirname(full), { recursive: true })
    // tmp+rename so a crash mid-write never leaves a truncated file (matches the OPFS swap-file atomicity we replaced)
    const tmpPath = `${full}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    try {
      await writeFile(tmpPath, data)
      await rename(tmpPath, full)
    } catch (e) {
      await rm(tmpPath, { force: true })
      throw e
    }
  }

  async delete(path: string): Promise<void> {
    await rm(this.abs(path), { force: true })
  }

  async list(prefix?: string): Promise<string[]> {
    const normPrefix = prefix ?? ""
    if (
      normPrefix.startsWith("/") ||
      normPrefix.includes("\\") ||
      normPrefix
        .split("/")
        .some((seg, i, arr) => seg === ".." || seg === "." || (seg === "" && i < arr.length - 1))
    ) {
      return []
    }

    const lastSlash = normPrefix.lastIndexOf("/")
    const startRel = lastSlash >= 0 ? normPrefix.slice(0, lastSlash) : ""
    const startAbs = startRel ? this.abs(startRel) : this.root

    if (startRel) {
      try {
        if (await this.hasSymlinkTraversal(startRel)) return []
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return []
        throw e
      }
    }

    const out: string[] = []
    const walk = async (dirAbs: string, rel: string): Promise<void> => {
      let entries
      try {
        entries = await readdir(dirAbs, { withFileTypes: true })
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code
        if (code === "ENOENT" || code === "ENOTDIR") return
        throw e
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        const childRel = rel ? `${rel}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
          const dirPrefix = `${childRel}/`
          if (!normPrefix || normPrefix.startsWith(dirPrefix) || dirPrefix.startsWith(normPrefix)) {
            await walk(join(dirAbs, entry.name), childRel)
          }
        } else if (entry.isFile()) {
          if (TEMP_FILE_RE.test(entry.name)) continue
          if (!normPrefix || childRel.startsWith(normPrefix)) out.push(childRel)
        }
      }
    }
    await walk(startAbs, startRel)
    return out.sort()
  }
}
