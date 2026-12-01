import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MemoryVaultStorage } from "@/lib/vault/memory-storage"
import { NodeFsVaultStorage } from "@/lib/vault/node-fs-storage"
import { setServerVaultForTests } from "@/lib/server/vault"
import { GET } from "../route"

describe("GET /api/vault/bundle", () => {
  let storage: MemoryVaultStorage

  beforeEach(() => {
    storage = new MemoryVaultStorage()
    setServerVaultForTests(storage)
  })

  afterEach(() => {
    setServerVaultForTests(null)
  })

  it("returns all wiki markdown files in one response with no-store header", async () => {
    await storage.write("wiki/concepts/b.md", "# B")
    await storage.write("wiki/concepts/a.md", "# A")
    await storage.write("wiki/papers/p.md", "# P")
    await storage.write("wiki/assets/diagram.png", "binary-placeholder")
    await storage.write("raw/note.md", "# Raw")
    await storage.write(".scispark/settings.json", '{"keys":{"openai":"secret"}}')

    const res = await GET(new Request("http://local/api/vault/bundle"))
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(await res.json()).toEqual({
      files: [
        { path: "wiki/concepts/a.md", content: "# A" },
        { path: "wiki/concepts/b.md", content: "# B" },
        { path: "wiki/papers/p.md", content: "# P" },
      ],
    })
  })

  it("rejects unsafe prefixes (400) and private/settings prefixes (403)", async () => {
    expect((await GET(new Request("http://local/api/vault/bundle?prefix=../outside/"))).status).toBe(400)
    expect((await GET(new Request("http://local/api/vault/bundle?prefix=C:wiki/"))).status).toBe(400)
    expect((await GET(new Request("http://local/api/vault/bundle?prefix=.scispark/settings.json."))).status).toBe(400)

    expect((await GET(new Request("http://local/api/vault/bundle?prefix=.scispark/settings.json"))).status).toBe(403)
    expect((await GET(new Request("http://local/api/vault/bundle?prefix=.scispark/tools/"))).status).toBe(403)
    expect((await GET(new Request("http://local/api/vault/bundle?prefix=.scispark/skill-jobs/"))).status).toBe(403)
  })

  it("omits settings.json, skill-jobs, and workflow state even when listing .scispark/", async () => {
    await storage.write(".scispark/settings.json", '{"keys":{"openai":"secret"}}')
    await storage.write(".scispark/skill-jobs/abc.json", '{"status":"running"}')
    await storage.write(".scispark/tool-runs/r1/run.json", '{"id":"r1"}')
    await storage.write(".scispark/projects/p1.json", '{"id":"p1"}')

    const res = await GET(new Request("http://local/api/vault/bundle?prefix=.scispark/"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      files: [{ path: ".scispark/projects/p1.json", content: '{"id":"p1"}' }],
    })
  })

  it("skips symlinked files and directories on NodeFsVaultStorage", async () => {
    const root = await mkdtemp(join(tmpdir(), "scispark-bundle-symlink-"))
    try {
      const fsStorage = new NodeFsVaultStorage(root)
      setServerVaultForTests(fsStorage)
      await fsStorage.write("wiki/real.md", "# Real")
      await fsStorage.write(".scispark/settings.json", '{"keys":{"openai":"secret"}}')
      await mkdir(join(root, "wiki"), { recursive: true })
      await symlink(join(root, ".scispark/settings.json"), join(root, "wiki/leaked.md"))

      const res = await GET(new Request("http://local/api/vault/bundle"))
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        files: [{ path: "wiki/real.md", content: "# Real" }],
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
