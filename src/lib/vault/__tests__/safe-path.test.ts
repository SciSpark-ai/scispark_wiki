import { describe, it, expect } from "vitest"
import { isSafeVaultRelativePath } from "../safe-path"

describe("isSafeVaultRelativePath", () => {
  it("accepts normal vault-relative paths", () => {
    expect(isSafeVaultRelativePath("wiki/concepts/saint-protocol.md")).toBe(true)
    expect(isSafeVaultRelativePath(".scispark/chats/chat_123.json")).toBe(true)
    expect(isSafeVaultRelativePath("raw/paper.v2.pdf")).toBe(true)
    expect(isSafeVaultRelativePath("index.md")).toBe(true)
  })

  it.each([
    "",
    "/absolute.md",
    "../outside.md",
    "wiki/../outside.md",
    "wiki/./file.md",
    "wiki//double.md",
    "wiki\\backslash.md",
    "C:\\outside.md",
    "C:relative.md",
    "d:wiki/a.md",
    ".scispark/settings.json::$DATA",
    "wiki/paper.md:Zone.Identifier",
    ".scispark/settings.json.",
    ".scispark/settings.json ",
    "wiki/dir./file.md",
    "wiki/dir /file.md",
    " leading-space.md",
    "trailing-space.md ",
    "wiki/null\u0000byte.md",
  ])("rejects unsafe or Windows/NTFS-bypass path %j", (path) => {
    expect(isSafeVaultRelativePath(path)).toBe(false)
  })
})
