import { resolve } from "node:path"
import { NextResponse } from "next/server"
import { getServerVault } from "@/lib/server/vault"
import { isGenericVaultSymlinkPath, isPrivateWorkflowPath } from "@/lib/server/workflow-private-paths"
import { isSafeVaultRelativePath } from "@/lib/vault/safe-path"

const SENTINEL_ROOT = resolve("/__vault_root__")
const PROTECTED_SETTINGS_ABS = resolve(SENTINEL_ROOT, ".scispark/settings.json").toLowerCase()
const READ_CONCURRENCY = 32

function isProtectedSettingsPath(path: string): boolean {
  return resolve(SENTINEL_ROOT, path).toLowerCase() === PROTECTED_SETTINGS_ABS
}

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url)
  const rawPrefix = url.searchParams.get("prefix")
  const rawExt = url.searchParams.get("ext")
  const prefix = rawPrefix === null ? "wiki/" : rawPrefix
  const ext = rawExt !== null ? rawExt : rawPrefix === null ? ".md" : ""

  const trimmedPrefix = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix
  if (!trimmedPrefix || !isSafeVaultRelativePath(trimmedPrefix)) {
    return Response.json({ error: "prefix must be a safe vault-relative prefix" }, { status: 400 })
  }
  if (isProtectedSettingsPath(trimmedPrefix)) {
    return Response.json({ error: "settings are managed via /api/settings" }, { status: 403 })
  }
  if (isPrivateWorkflowPath(trimmedPrefix)) {
    return Response.json({ error: "workflow state is managed via workflow APIs" }, { status: 403 })
  }

  try {
    const storage = await getServerVault()
    const paths = (await storage.list(prefix)).filter((path) => {
      if (ext && !path.endsWith(ext)) return false
      if (!isSafeVaultRelativePath(path)) return false
      if (isProtectedSettingsPath(path)) return false
      if (isPrivateWorkflowPath(path)) return false
      return true
    })

    const files: Array<{ path: string; content: string }> = []
    for (let i = 0; i < paths.length; i += READ_CONCURRENCY) {
      const batch = paths.slice(i, i + READ_CONCURRENCY)
      const results = await Promise.all(
        batch.map(async (path) => {
          if (await isGenericVaultSymlinkPath(storage, path)) return null
          const content = await storage.read(path)
          return content === null ? null : { path, content }
        }),
      )
      for (const item of results) {
        if (item !== null) files.push(item)
      }
    }

    return NextResponse.json({ files }, { headers: { "Cache-Control": "no-store" } })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return Response.json({ error: message }, { status: 500 })
  }
}
