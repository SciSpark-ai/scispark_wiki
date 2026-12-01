import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { MemoryVaultStorage } from "@/lib/vault/memory-storage"
import { setServerVaultForTests } from "@/lib/server/vault"
import { GET, PUT, DELETE } from "../route"

describe("/api/vault/file path & skill-jobs security boundaries (C16)", () => {
  let storage: MemoryVaultStorage

  beforeEach(() => {
    storage = new MemoryVaultStorage()
    setServerVaultForTests(storage)
  })

  afterEach(() => {
    setServerVaultForTests(null)
  })

  it.each([
    ".scispark/skill-jobs/abc123.json",
    ".SciSpark/SKILL-JOBS/abc123.json",
    "x/../.scispark/skill-jobs/abc123.json",
  ])("blocks generic file access to server-owned skill-jobs path %j", async (path) => {
    await storage.write(".scispark/skill-jobs/abc123.json", '{"status":"running"}')
    const url = "http://local/api/vault/file?path=" + encodeURIComponent(path)
    expect((await GET(new Request(url))).status).toBe(403)
    expect((await PUT(new Request(url, { method: "PUT", body: "forged" }))).status).toBe(403)
    expect((await DELETE(new Request(url, { method: "DELETE" }))).status).toBe(403)
    expect(await storage.read(".scispark/skill-jobs/abc123.json")).toBe('{"status":"running"}')
  })

  it.each([
    ".scispark/settings.json.",
    ".scispark/settings.json ",
    ".scispark/settings.json::$DATA",
    "C:settings.json",
    "wiki/folder./note.md",
    "wiki/note.md:ads",
  ])("rejects NTFS trailing dot/space, ADS colons, and drive-relative path %j before storage access", async (path) => {
    const url = "http://local/api/vault/file?path=" + encodeURIComponent(path)
    expect((await GET(new Request(url))).status).toBe(400)
    expect((await PUT(new Request(url, { method: "PUT", body: "x" }))).status).toBe(400)
    expect((await DELETE(new Request(url, { method: "DELETE" }))).status).toBe(400)
  })
})
