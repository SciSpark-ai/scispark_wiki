"use client"

import { useEffect, useRef, useState } from "react"
import { loadCompanionSettingsRemote, saveCompanionSettingsRemote } from "@/lib/companion/settings-client"
import {
  DEFAULT_COMPANION_SETTINGS,
  DAILY_BUDGET,
  type Chattiness,
  type CompanionSettings,
} from "@/lib/companion/settings"

const CHATTINESS_LEVELS: Chattiness[] = ["off", "low", "medium", "high"]
const CHATTINESS_BLURB: Record<Chattiness, string> = {
  off: "Never speaks up on its own",
  low: "Occasional nudges",
  medium: "A balanced amount",
  high: "Chimes in often",
}

const inputClass =
  "w-full bg-light-surface border border-border-warm/30 rounded-[10px] px-3 py-2.5 text-[14px] text-espresso focus:outline-none focus:border-orange/50"

type LoadState = "loading" | "ready" | "error"

export function CompanionCard() {
  const [loadState, setLoadState] = useState<LoadState>("loading")
  const [loadError, setLoadError] = useState<string | null>(null)
  const [name, setName] = useState(DEFAULT_COMPANION_SETTINGS.companionName)
  const [chattiness, setChattiness] = useState<Chattiness>(DEFAULT_COMPANION_SETTINGS.chattiness)
  const [status, setStatus] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)
  const savedRef = useRef<CompanionSettings | null>(null)

  useEffect(() => {
    let cancelled = false
    loadCompanionSettingsRemote().then(
      (c) => {
        if (cancelled) return
        setName(c.companionName)
        setChattiness(c.chattiness)
        savedRef.current = { companionName: c.companionName, chattiness: c.chattiness }
        setLoadError(null)
        setLoadState("ready")
      },
      (err: unknown) => {
        if (cancelled) return
        setLoadError(err instanceof Error ? err.message : String(err))
        setLoadState("error")
      },
    )
    return () => {
      cancelled = true
    }
  }, [reloadTick])

  const handleRetry = () => {
    setLoadState("loading")
    setLoadError(null)
    setReloadTick((tick) => tick + 1)
  }

  async function persist(next: CompanionSettings) {
    setStatus("Saving…")
    setError(null)
    try {
      const stored = (await saveCompanionSettingsRemote(next)) ?? next
      savedRef.current = { companionName: stored.companionName, chattiness: stored.chattiness }
      setStatus("Saved")
      setTimeout(() => setStatus(null), 1500)
    } catch (err) {
      setStatus(null)
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  function handleNameBlur() {
    if (
      savedRef.current &&
      savedRef.current.companionName === name &&
      savedRef.current.chattiness === chattiness
    ) {
      return
    }
    void persist({ companionName: name, chattiness })
  }

  return (
    <div className="bg-light-surface rounded-[14px] border border-border-warm/30 p-6 mt-4">
      <div className="flex items-center justify-between mb-1">
        <h2 className="font-heading text-[18px] text-espresso">Research companion</h2>
        {status && <span className="text-[13px] text-muted-text">{status}</span>}
      </div>
      <p className="text-[13px] text-muted-text mb-5">
        Sparky speaks up only when there is something new to act on. Limits apply across tabs and reloads.
        Your chats and paper-feedback questions are not limited.
      </p>

      {loadState === "loading" ? (
        <p className="text-[13px] text-muted-text">Loading…</p>
      ) : loadState === "error" ? (
        <div role="alert" className="text-[13px] text-accent-ink">
          <p>Couldn&apos;t load companion settings: {loadError}</p>
          <button
            type="button"
            onClick={handleRetry}
            className="mt-2 text-[13px] text-accent-ink underline hover:text-accent-ink-hover"
          >
            Try again
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
          <div>
            <label className="block text-[13px] text-muted-text font-medium uppercase tracking-[0.06em] mb-1.5">
              Name
            </label>
            <input
              aria-label="Companion name"
              value={name}
              maxLength={40}
              onChange={(e) => setName(e.target.value)}
              onBlur={handleNameBlur}
              className={inputClass}
            />
          </div>
          <div>
            <label className="block text-[13px] text-muted-text font-medium uppercase tracking-[0.06em] mb-1.5">
              Chattiness
            </label>
            <select
              aria-label="Chattiness"
              value={chattiness}
              onChange={(e) => {
                const value = e.target.value as Chattiness
                setChattiness(value)
                void persist({ companionName: name, chattiness: value })
              }}
              className={inputClass}
            >
              {CHATTINESS_LEVELS.map((level) => (
                <option key={level} value={level}>
                  {level} — {CHATTINESS_BLURB[level]} (max {DAILY_BUDGET[level]}/24 hours)
                </option>
              ))}
            </select>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="mt-4 text-[13px] text-accent-ink">
          Couldn&apos;t save: {error}
        </p>
      )}
    </div>
  )
}
