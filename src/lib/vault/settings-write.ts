import type { VaultStorage } from "./storage"

const SETTINGS_PATH = ".scispark/settings.json"

// One shared serialization chain per storage instance for the single
// .scispark/settings.json file. Before M12, llm/companion/trending each
// owned (or lacked) their own queue, so concurrent cross-module saves could
// lost-update each other's top-level key. Keyed by storage identity.
const settingsWriteQueue = new WeakMap<VaultStorage, Promise<void>>()

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Parsed .scispark/settings.json, or {} when missing/unparseable. */
export async function readSettingsFile(storage: VaultStorage): Promise<Record<string, unknown>> {
  const raw = await storage.read(SETTINGS_PATH)
  if (raw == null) return {}
  try {
    const parsed = JSON.parse(raw)
    return isPlainObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** Strict reader used before mutating .scispark/settings.json so a corrupt
 * file is never silently treated as {} and overwritten (which would wipe
 * stored API keys and sibling settings). */
async function readSettingsFileForWrite(storage: VaultStorage): Promise<Record<string, unknown>> {
  const raw = await storage.read(SETTINGS_PATH)
  if (raw == null) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(
      "Settings file (.scispark/settings.json) contains invalid JSON and was not overwritten to protect stored keys.",
    )
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      "Settings file (.scispark/settings.json) must be a JSON object and was not overwritten to protect stored keys.",
    )
  }
  return parsed
}

/** Serialized read-modify-write of the whole settings file. `mutate` receives the
 * parsed file object and returns the new file object (preserve siblings). */
export async function withSettingsWrite(
  storage: VaultStorage,
  mutate: (file: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  const previous = settingsWriteQueue.get(storage) ?? Promise.resolve()
  const work = async (): Promise<void> => {
    const file = await readSettingsFileForWrite(storage)
    const next = mutate(file)
    await storage.write(SETTINGS_PATH, JSON.stringify(next, null, 2))
  }
  const thisWrite = previous.then(work)
  settingsWriteQueue.set(
    storage,
    thisWrite.then(() => undefined, () => undefined),
  )
  await thisWrite
}
