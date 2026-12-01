import { realpath } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import type { VaultStorage } from "../vault/storage"
import { NodeFsVaultStorage } from "../vault/node-fs-storage"
import { resolveVaultRoot } from "../vault/vault-path"
import { openVault } from "../vault/scaffold"
import { cookies, headers } from "next/headers"
import { getProfileSession, initializeLocalProfiles } from "./local-profiles"
import { PROFILE_COOKIE, PROFILE_HEADER } from "../local-profile-contract"

const vaults = new Map<string, Promise<VaultStorage>>()
let testOverride: VaultStorage | null = null

/** Resolve symlink aliases (e.g. /var -> /private/var on macOS) so cached vault
 * roots and coordinationKeys match local-profiles' canonical profile.vaultPath. */
async function canonicalVaultRoot(root: string): Promise<string> {
  const resolved = resolve(/* turbopackIgnore: true */ root)
  try {
    return await realpath(/* turbopackIgnore: true */ resolved)
  } catch {
    try {
      return join(await realpath(/* turbopackIgnore: true */ dirname(resolved)), basename(resolved))
    } catch {
      return resolved
    }
  }
}

/** Test hook: force the server vault (pass null to clear). */
export function setServerVaultForTests(storage: VaultStorage | null): void {
  testOverride = storage
  vaults.clear()
}

/** Cache storage by canonical root, never by a mutable global active profile. */
export async function openServerVault(root: string): Promise<VaultStorage> {
  const canonical = await canonicalVaultRoot(root)
  if (!vaults.has(canonical)) {
    const pending = (async () => {
      const storage = new NodeFsVaultStorage(canonical)
      await openVault(storage)
      return storage
    })().catch((err) => {
      vaults.delete(canonical)
      throw err
    })
    vaults.set(canonical, pending)
  }
  return vaults.get(canonical)!
}

/** Startup recovery and the opt-in scheduler retain their explicit configured vault. */
export async function getDefaultServerVault(): Promise<VaultStorage> {
  if (testOverride) return testOverride
  // Startup recovery opens/scaffolds this vault before the profile UI. Capture
  // new versus legacy origin first, so a fresh launch never inherits tools.
  await initializeLocalProfiles()
  return openServerVault(await canonicalVaultRoot(resolveVaultRoot()))
}

/** Resolve the request's session once before handing storage to background work. */
export async function getServerVault(): Promise<VaultStorage> {
  if (testOverride) return testOverride
  const profile = await getProfileSession((await cookies()).get(PROFILE_COOKIE)?.value)
  const expected = (await headers()).get(PROFILE_HEADER)
  if (!profile || (expected !== null && expected !== profile.id)) throw new Error("Open a local profile to access its vault")
  return openServerVault(profile.vaultPath)
}
