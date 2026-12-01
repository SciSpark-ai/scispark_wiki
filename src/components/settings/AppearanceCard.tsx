"use client"

import { useEffect, useRef, useState } from "react"
import { applyTheme, loadUiSettingsRemote, saveUiSettingsRemote } from "@/lib/ui/settings-client"
import type { ThemeMode } from "@/lib/ui/settings"
import { Button } from "@/components/ui/Button"

const MODES: Array<{ value: ThemeMode; label: string }> = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
]

function readInitialTheme(): ThemeMode {
  if (typeof window === "undefined") return "system"
  try {
    const stored = window.localStorage.getItem("scispark-theme")
    if (stored === "system" || stored === "light" || stored === "dark") return stored
  } catch {
    // storage unavailable (private mode) — fall back to document attribute
  }
  if (typeof document !== "undefined" && document.documentElement.dataset.theme === "dark") {
    return "dark"
  }
  return "system"
}

export function AppearanceCard() {
  const [mode, setMode] = useState<ThemeMode>(readInitialTheme)
  const [error, setError] = useState<string | null>(null)
  const userChangedRef = useRef(false)

  useEffect(() => {
    let cancelled = false
    void loadUiSettingsRemote().then((ui) => {
      if (cancelled || userChangedRef.current) return
      setMode(ui.theme)
    })
    return () => {
      cancelled = true
    }
  }, [])

  async function choose(next: ThemeMode) {
    userChangedRef.current = true
    setMode(next)
    applyTheme(next)
    setError(null)
    try {
      await saveUiSettingsRemote({ theme: next })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(`Theme applied locally, but couldn't save: ${message}`)
    }
  }

  return (
    <div>
      <h3 className="font-heading text-[16px] text-espresso tracking-heading-card">Theme</h3>
      <p className="mt-1 text-[12px] text-muted-text">How SciSpark looks on this machine.</p>
      <div className="mt-3 flex gap-2">
        {MODES.map((m) => (
          <Button
            key={m.value}
            variant={mode === m.value ? "primary" : "secondary"}
            aria-pressed={mode === m.value}
            onClick={() => void choose(m.value)}
          >
            {m.label}
          </Button>
        ))}
      </div>
      {error && (
        <p role="alert" className="mt-2 text-[12px] text-accent-ink">
          {error}
        </p>
      )}
    </div>
  )
}
