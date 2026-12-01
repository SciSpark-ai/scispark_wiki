"use client"

import { useEffect, useState } from "react"
import { Moon, Sun } from "lucide-react"
import { cn } from "@/components/ui/cn"
import { applyTheme, saveUiSettingsRemote } from "@/lib/ui/settings-client"
import type { ThemeMode } from "@/lib/ui/settings"
import {
  THEME_CHANGED_EVENT,
  dispatchThemeChanged,
  fetchUiThemeIfAvailable,
  readStoredThemeOrNull,
  themeModeFromEvent,
} from "./ThemeApplier"

export { THEME_CHANGED_EVENT }

function documentIsDark(): boolean {
  return document.documentElement.dataset.theme === "dark"
}

function modeResolvesDark(mode: ThemeMode): boolean {
  if (mode === "dark") return true
  if (mode === "light") return false
  return documentIsDark()
}

/** A one-click, always-visible light/dark control. The full System/Light/Dark
 * choice remains available in Appearance settings; this button resolves
 * System to the current appearance and flips it explicitly. */
export function ThemeToggle({ className, inert }: { className?: string; inert?: boolean }) {
  const [mode, setMode] = useState<ThemeMode>("system")
  const [isDark, setIsDark] = useState(false)

  useEffect(() => {
    let cancelled = false
    let superseded = false

    const syncFromDom = (explicitMode?: ThemeMode | null) => {
      const nextMode = explicitMode ?? readStoredThemeOrNull()
      if (nextMode) setMode(nextMode)
      setIsDark(explicitMode ? modeResolvesDark(explicitMode) : documentIsDark())
    }

    const onThemeChanged = (event: Event) => {
      superseded = true
      syncFromDom(themeModeFromEvent(event))
    }

    const onStorage = (event: StorageEvent) => {
      if (event.key !== "scispark-theme") return
      superseded = true
      setMode(readStoredThemeOrNull() ?? "system")
      setIsDark(documentIsDark())
    }

    const observer = typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => {
          const stored = readStoredThemeOrNull()
          if (stored) setMode(stored)
          setIsDark(documentIsDark())
        })
      : null
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] })

    window.addEventListener(THEME_CHANGED_EVENT, onThemeChanged)
    window.addEventListener("storage", onStorage)

    queueMicrotask(() => {
      if (!cancelled && !superseded) syncFromDom()
    })

    void fetchUiThemeIfAvailable().then((remoteMode) => {
      if (cancelled || superseded) return
      if (remoteMode !== null) {
        setMode(remoteMode)
        applyTheme(remoteMode)
        setIsDark(documentIsDark())
      } else {
        // Preserve localStorage / DOM theme on transient fetch failures.
        syncFromDom()
      }
    })

    return () => {
      cancelled = true
      observer?.disconnect()
      window.removeEventListener(THEME_CHANGED_EVENT, onThemeChanged)
      window.removeEventListener("storage", onStorage)
    }
  }, [])

  async function toggleTheme() {
    const next: ThemeMode = documentIsDark() ? "light" : "dark"
    setMode(next)
    applyTheme(next)
    setIsDark(next === "dark")
    dispatchThemeChanged(next)
    try {
      await saveUiSettingsRemote({ theme: next })
    } catch {
      // The visual change is already applied locally. A transient persistence
      // failure should not make the theme button feel broken.
    }
  }

  const nextLabel = isDark ? "light" : "dark"

  return (
    <button
      type="button"
      inert={inert}
      onClick={() => void toggleTheme()}
      aria-label={`Switch to ${nextLabel} mode`}
      title={`Switch to ${nextLabel} mode`}
      data-theme-mode={mode}
      className={cn(
        "flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-border-warm bg-light-surface text-espresso transition-colors hover:border-orange/50 hover:text-accent-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ink",
        className,
      )}
    >
      {isDark ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />}
    </button>
  )
}
