"use client"

import { useEffect } from "react"
import { loadUiSettingsRemote, applyTheme } from "@/lib/ui/settings-client"
import type { ThemeMode } from "@/lib/ui/settings"

export const THEME_CHANGED_EVENT = "scispark-theme-changed"

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === "light" || value === "dark" || value === "system"
}

export function readStoredThemeOrNull(): ThemeMode | null {
  try {
    const stored = localStorage.getItem("scispark-theme")
    if (isThemeMode(stored)) return stored
  } catch {
    // storage unavailable
  }
  return null
}

export function themeModeFromEvent(event: Event): ThemeMode | null {
  const detail = (event as CustomEvent<unknown>).detail
  if (isThemeMode(detail)) return detail
  if (typeof detail === "object" && detail !== null) {
    const record = detail as { theme?: unknown; mode?: unknown }
    if (isThemeMode(record.theme)) return record.theme
    if (isThemeMode(record.mode)) return record.mode
  }
  return null
}

export function dispatchThemeChanged(mode: ThemeMode): void {
  window.dispatchEvent(new CustomEvent(THEME_CHANGED_EVENT, { detail: { theme: mode, mode } }))
}

/** Fetches server UI settings without turning transient network/HTTP errors into
 * `"system"`. Returns `null` on failure so callers keep the localStorage / DOM
 * theme untouched instead of clobbering it. */
export async function fetchUiThemeIfAvailable(): Promise<ThemeMode | null> {
  let failed = false
  try {
    const ui = await loadUiSettingsRemote(async (input, init) => {
      try {
        const res = await fetch(input, init)
        if (!res.ok) {
          failed = true
          return res
        }
        const text = await res.text()
        try {
          const parsed: unknown = JSON.parse(text)
          return {
            ok: true,
            json: async () => parsed,
          } as Response
        } catch {
          failed = true
          return { ok: false } as Response
        }
      } catch (err) {
        failed = true
        throw err
      }
    })
    return failed ? null : ui.theme
  } catch {
    return null
  }
}

/** Syncs the persisted theme mode on mount and follows OS changes in
 * "system" mode. Renders nothing. */
export default function ThemeApplier() {
  useEffect(() => {
    let mode: ThemeMode = readStoredThemeOrNull() ?? "system"
    let cancelled = false

    const onThemeChanged = (event: Event) => {
      cancelled = true
      mode = themeModeFromEvent(event) ?? readStoredThemeOrNull() ?? mode
    }

    const onStorage = (event: StorageEvent) => {
      if (event.key !== "scispark-theme") return
      cancelled = true
      const next = readStoredThemeOrNull() ?? "system"
      mode = next
      applyTheme(next)
      dispatchThemeChanged(next)
    }

    void fetchUiThemeIfAvailable().then((remoteMode) => {
      if (cancelled || remoteMode === null) return
      mode = remoteMode
      applyTheme(mode)
      dispatchThemeChanged(mode)
    })

    const media = typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)")
      : null
    const onChange = () => {
      // Re-read the mode from the localStorage mirror rather than relying
      // solely on the closed-over `mode` — direct applyTheme() callers (e.g.
      // AppearanceCard) can update storage after mount.
      const current = readStoredThemeOrNull() ?? mode
      mode = current
      if (current === "system") {
        applyTheme("system")
        dispatchThemeChanged("system")
      }
    }

    window.addEventListener(THEME_CHANGED_EVENT, onThemeChanged)
    window.addEventListener("storage", onStorage)
    media?.addEventListener("change", onChange)
    return () => {
      cancelled = true
      window.removeEventListener(THEME_CHANGED_EVENT, onThemeChanged)
      window.removeEventListener("storage", onStorage)
      media?.removeEventListener("change", onChange)
    }
  }, [])
  return null
}
