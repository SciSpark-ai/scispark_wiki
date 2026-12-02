import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtempSync, rmSync, readdirSync, mkdirSync, writeFileSync, symlinkSync, utimesSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { storageContractTests } from "../storage-contract"
import { NodeFsVaultStorage } from "../node-fs-storage"
import { resolveVaultRoot } from "../vault-path"

describe("NodeFsVaultStorage", () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "scispark-vault-")) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  describe("storage contract", () => {
    // Each contract test gets a fresh subdirectory so tests don't interfere.
    let n = 0
    storageContractTests("NodeFsVaultStorage", async () => new NodeFsVaultStorage(join(mkdtempSync(join(tmpdir(), "scispark-c-")), String(n++))))
  })

  it("rejects path traversal on every operation", async () => {
    const s = new NodeFsVaultStorage(dir)
    for (const bad of ["../outside.md", "a/../../outside.md", "/etc/passwd"]) {
      await expect(s.read(bad)).rejects.toThrow(/outside the vault|traversal/i)
      await expect(s.write(bad, "x")).rejects.toThrow(/outside the vault|traversal/i)
      await expect(s.delete(bad)).rejects.toThrow(/outside the vault|traversal/i)
    }
  })

  it("writeBinary/readBinary round-trips bytes losslessly", async () => {
    const s = new NodeFsVaultStorage(dir)
    const bytes = new Uint8Array([0, 1, 2, 255, 254, 128])
    await s.writeBinary("assets/x.bin", bytes)
    expect(Array.from((await s.readBinary("assets/x.bin"))!)).toEqual(Array.from(bytes))
  })

  it("write() and writeBinary() do not leave .tmp files on success", async () => {
    const s = new NodeFsVaultStorage(dir)
    await s.write("test.txt", "content")
    await s.writeBinary("test.bin", new Uint8Array([1, 2, 3]))

    // List all files in dir recursively; none should contain ".tmp"
    const listRecursive = (base: string): string[] => {
      const entries = readdirSync(base, { withFileTypes: true })
      const result: string[] = []
      for (const entry of entries) {
        const fullPath = join(base, entry.name)
        if (entry.isDirectory()) {
          result.push(...listRecursive(fullPath))
        } else {
          result.push(entry.name)
        }
      }
      return result
    }
    const files = listRecursive(dir)
    expect(files.every(f => !f.includes(".tmp"))).toBe(true)
  })

  it("list(prefix) scopes traversal to the target subtree, skips atomic .tmp files and symlinks", async () => {
    const s = new NodeFsVaultStorage(dir)
    await s.write("wiki/concepts/a.md", "# A")
    await s.write("wiki/papers/p.md", "# P")
    await s.write("assets/big.bin", "data")
    // Atomic-write temp file left behind from a simulated crash
    writeFileSync(join(dir, "wiki/concepts/a.md.12345.deadbeef.tmp"), "partial")
    // Symlinked file & directory inside wiki/ and an escaping symlink
    mkdirSync(join(dir, "secret"), { recursive: true })
    writeFileSync(join(dir, "secret/key.txt"), "secret")
    symlinkSync(join(dir, "secret"), join(dir, "wiki/linked-dir"))
    symlinkSync(join(dir, "secret/key.txt"), join(dir, "wiki/linked-file.md"))

    expect(await s.list("wiki/")).toEqual(["wiki/concepts/a.md", "wiki/papers/p.md"])
    expect(await s.list("wiki/con")).toEqual(["wiki/concepts/a.md"])
    expect(await s.list("wiki/linked-dir/")).toEqual([])
    expect(await s.list("../outside")).toEqual([])
    expect(await s.list("nonexistent/")).toEqual([])
  })

  it("exclusive() prunes dead-PID lockfiles instead of leaking them forever (H26)", async () => {
    const s = new NodeFsVaultStorage(dir)
    const deadPath = ".scispark/locks/prune-test/2147483647-dead.json"
    await s.write(deadPath, JSON.stringify({ pid: 2147483647, choosing: false, ticket: 1 }))

    const result = await s.exclusive("prune-test", async () => "acquired")
    expect(result).toBe("acquired")
    expect(existsSync(join(dir, deadPath))).toBe(false)
  })

  it("exclusive() recovers from stale live-PID lockfiles (recycled PID) via updatedAt or mtime (H26)", async () => {
    const s = new NodeFsVaultStorage(dir)
    const staleWithTimestamp = ".scispark/locks/stale-test/00001-recycled.json"
    await s.write(
      staleWithTimestamp,
      JSON.stringify({ pid: process.pid, choosing: false, ticket: 1, updatedAt: Date.now() - 200_000 }),
    )
    const staleChoosing = ".scispark/locks/stale-test/00002-choosing.json"
    await s.write(
      staleChoosing,
      JSON.stringify({ pid: process.pid, choosing: true, ticket: 0, updatedAt: Date.now() - 60_000 }),
    )
    const staleLegacy = ".scispark/locks/stale-test/00003-legacy.json"
    await s.write(staleLegacy, JSON.stringify({ pid: process.pid, choosing: false, ticket: 1 }))
    const oldTime = new Date(Date.now() - 200_000)
    utimesSync(join(dir, staleLegacy), oldTime, oldTime)

    const result = await s.exclusive("stale-test", async () => "recovered")
    expect(result).toBe("recovered")
    expect(existsSync(join(dir, staleWithTimestamp))).toBe(false)
    expect(existsSync(join(dir, staleChoosing))).toBe(false)
    expect(existsSync(join(dir, staleLegacy))).toBe(false)
  })
})

describe("resolveVaultRoot", () => {
  it("prefers SCISPARK_VAULT; falls back to ~/SciSpark/vault", () => {
    expect(resolveVaultRoot({ SCISPARK_VAULT: "/tmp/custom" } as unknown as NodeJS.ProcessEnv)).toBe("/tmp/custom")
    const def = resolveVaultRoot({} as unknown as NodeJS.ProcessEnv)
    expect(def.endsWith("/SciSpark/vault")).toBe(true)
  })
})
