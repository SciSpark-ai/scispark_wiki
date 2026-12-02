"use client"

import { useEffect, useState } from "react"
import { LocalEngineConnection } from "./LocalEngineConnection"
import { DEFAULT_ENGINES, engineLabel, type EngineSettings } from "@/lib/engines/contracts"
import { Check, Eye, EyeOff, ExternalLink, Loader2, AlertCircle } from "lucide-react"
import { loadRedactedSettings, patchSettings } from "@/lib/llm/settings-client"
import type { ProviderId } from "@/lib/llm/types"
import { estimateCostUsd, formatCost } from "@/lib/llm/pricing"

/**
 * A guided BYOK connection preset. Picking a named provider fills in its
 * provider slot and sensible default fast/strong model names, so a user only
 * has to paste a key. The "Other" preset targets any OpenAI-compatible endpoint
 * — it surfaces a Server URL and Model field so a key from any such service can
 * be used without hard-coding that service into the UI.
 */
interface Preset {
  id: string
  label: string
  blurb: string
  provider: ProviderId
  /** OpenAI-compatible base URL; "" means the provider's default endpoint. */
  baseUrl: string
  fastModel: string
  strongModel: string
  /** Omitted for "Other" — a custom endpoint has no canonical key page. */
  keyUrl?: string
  keyLabel?: string
  /** True for the generic OpenAI-compatible option (user supplies URL + model). */
  custom?: boolean
}

const PRESETS: Preset[] = [
  {
    id: "anthropic",
    label: "Anthropic",
    blurb: "Claude, direct from Anthropic.",
    provider: "anthropic",
    baseUrl: "",
    fastModel: "claude-haiku-4-5",
    strongModel: "claude-sonnet-5",
    keyUrl: "https://console.anthropic.com/settings/keys",
    keyLabel: "console.anthropic.com",
  },
  {
    id: "openai",
    label: "OpenAI",
    blurb: "GPT models, direct from OpenAI.",
    provider: "openai",
    baseUrl: "",
    fastModel: "gpt-4o-mini",
    strongModel: "gpt-4o",
    keyUrl: "https://platform.openai.com/api-keys",
    keyLabel: "platform.openai.com",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    blurb: "One key, many models.",
    provider: "openrouter",
    baseUrl: "",
    fastModel: "anthropic/claude-3.5-haiku",
    strongModel: "anthropic/claude-sonnet-5",
    keyUrl: "https://openrouter.ai/keys",
    keyLabel: "openrouter.ai",
  },
  {
    id: "google",
    label: "Google",
    blurb: "Gemini, from Google AI Studio.",
    provider: "google",
    baseUrl: "",
    fastModel: "gemini-2.0-flash",
    strongModel: "gemini-2.5-pro",
    keyUrl: "https://aistudio.google.com/apikey",
    keyLabel: "aistudio.google.com",
  },
  {
    id: "other",
    label: "Other",
    blurb: "Any OpenAI-compatible service — enter its server URL and model below.",
    provider: "openai",
    baseUrl: "",
    fastModel: "",
    strongModel: "",
    custom: true,
  },
]

type TestState =
  | { status: "idle" }
  | { status: "testing" }
  | { status: "ok"; ms: number; costUsd: number | null }
  | { status: "error"; message: string }

const inputClass =
  "w-full bg-light-surface border border-border-warm/30 rounded-[10px] px-3 py-2.5 text-[14px] text-espresso focus:outline-none focus:border-orange/50"

/** Providers often return their error wrapped as JSON (e.g. `{"error":"..."}`).
 * Unwrap it to the human sentence so the connection test doesn't show raw JSON. */
function friendlyError(message: string): string {
  const trimmed = message.trim()
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: unknown; message?: unknown }
      const inner = parsed.error ?? parsed.message
      if (typeof inner === "string" && inner.trim()) return inner.trim()
    } catch {
      /* not JSON — show as-is */
    }
  }
  return trimmed
}

/** Match a saved config back to a preset so the picker reflects reality on load.
 * A custom OpenAI-compatible base URL (openai provider + non-default endpoint)
 * maps to the generic "Other" option rather than any named service. */
function inferPresetId(provider: ProviderId, baseUrl: string): string {
  if (provider === "openai" && baseUrl.trim()) return "other"
  const direct = PRESETS.find((p) => p.provider === provider && !p.custom && p.baseUrl === "")
  return direct?.id ?? "anthropic"
}

export interface ConnectedAi {
  provider: ProviderId
  providerLabel: string
  model: string
}

export function ConnectAiCard({
  onConnected,
  firstRun = false,
}: {
  onConnected?: (connection: ConnectedAi) => void
  firstRun?: boolean
} = {}) {
  const [loaded, setLoaded] = useState(false)
  const [engines, setEngines] = useState<EngineSettings>(DEFAULT_ENGINES)
  const [engineChoice, setEngineChoice] = useState<EngineSettings["kind"]>("api")
  const [presetId, setPresetId] = useState<string>("anthropic")
  const [fastModel, setFastModel] = useState("")
  const [strongModel, setStrongModel] = useState("")
  const [baseUrl, setBaseUrl] = useState("")
  const [savedOpenAiBaseUrl, setSavedOpenAiBaseUrl] = useState("")
  const [apiKey, setApiKey] = useState("")
  const [showKey, setShowKey] = useState(false)
  const [keySaved, setKeySaved] = useState(false)
  const [savedProviders, setSavedProviders] = useState<Partial<Record<ProviderId, boolean>>>({})
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [test, setTest] = useState<TestState>({ status: "idle" })

  const preset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0]
  const isCustom = !!preset.custom

  useEffect(() => {
    ;(async () => {
      try {
        const s = await loadRedactedSettings()
        setEngines(s.engines ?? DEFAULT_ENGINES)
        setEngineChoice(s.engines?.kind ?? "api")
        const provider = s.tierModels.strong.provider
        const savedBaseUrl = s.baseUrls?.openai ?? ""
        const id = inferPresetId(provider, savedBaseUrl)
        setPresetId(id)
        setFastModel(s.tierModels.fast.model)
        setStrongModel(s.tierModels.strong.model)
        setBaseUrl(provider === "openai" ? savedBaseUrl : s.baseUrls?.openrouter ?? "")
        setSavedOpenAiBaseUrl(savedBaseUrl.trim())
        setKeySaved(!!s.keys[provider]?.present)
        setSavedProviders(Object.fromEntries(Object.entries(s.keys).map(([id, value]) => [id, !!value?.present])))
      } catch {
        // Fall back to the first preset's defaults if settings can't be read.
        const fallback = PRESETS[0]
        setPresetId(fallback.id)
        setFastModel(fallback.fastModel)
        setStrongModel(fallback.strongModel)
        setBaseUrl(fallback.baseUrl)
        setSavedOpenAiBaseUrl("")
        setAdvancedOpen(false)
        setTest({ status: "idle" })
        setKeySaved(false)
        setApiKey("")
      } finally {
        setLoaded(true)
      }
    })()
  }, [])

  function applyPreset(p: Preset) {
    setPresetId(p.id)
    setFastModel(p.fastModel)
    setStrongModel(p.strongModel)
    setBaseUrl(p.baseUrl)
    setAdvancedOpen(false)
    setTest({ status: "idle" })
    setKeySaved(!!savedProviders[p.provider])
    setApiKey("")
  }

  /** In "Other" mode a single Model field drives both tiers; Advanced can split. */
  function setModel(value: string) {
    setStrongModel(value)
    setFastModel(value)
  }

  async function handleSaveAndTest() {
    setSaving(true)
    setTest({ status: "idle" })
    const trimmedStrong = strongModel.trim()
    const trimmedFast = fastModel.trim()
    const resolvedFast = isCustom ? trimmedFast || trimmedStrong : trimmedFast
    const trimmedBaseUrl = baseUrl.trim()
    const baseUrlsPatch: Partial<Record<"openai" | "openrouter", string>> | undefined =
      preset.provider === "openai"
        ? { openai: isCustom ? trimmedBaseUrl : "" }
        : preset.provider === "openrouter"
          ? { openrouter: "" }
          : undefined
    try {
      await patchSettings({
        ...(engines.kind !== "api" ? { engines: { ...engines, kind: "api" } } : {}),
        tierModels: {
          fast: { provider: preset.provider, model: resolvedFast },
          strong: { provider: preset.provider, model: trimmedStrong },
        },
        ...(baseUrlsPatch ? { baseUrls: baseUrlsPatch } : {}),
        ...(apiKey.trim() ? { keys: { [preset.provider]: apiKey.trim() } } : {}),
      })
      setEngines({ ...engines, kind: "api" })
      if (preset.provider === "openai") {
        setSavedOpenAiBaseUrl(isCustom ? trimmedBaseUrl : "")
      }
      if (apiKey.trim()) {
        setKeySaved(true)
        setSavedProviders((previous) => ({ ...previous, [preset.provider]: true }))
        setApiKey("")
      }
    } catch (err) {
      setSaving(false)
      setTest({ status: "error", message: friendlyError(err instanceof Error ? err.message : String(err)) })
      return
    }
    // Test both saved model tiers through the server before handing off.
    setTest({ status: "testing" })
    const started = Date.now()
    try {
      const res = await fetch("/api/settings/test-connection", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      })
      const body = (await res.json().catch(() => null)) as
        | { result?: { status: string; error?: string; costUsd?: number | null } }
        | { error?: string }
        | null
      const result = body && "result" in body ? body.result : undefined
      if (!res.ok || !result || result.status !== "ok") {
        const message =
          result?.error ??
          (body && "error" in body ? body.error : undefined) ??
          `Request failed (${res.status})`
        setTest({ status: "error", message: friendlyError(message ?? "Connection test failed") })
      } else {
        const nextTest = { status: "ok" as const, ms: Date.now() - started, costUsd: result.costUsd ?? null }
        setTest(nextTest)
        onConnected?.({ provider: preset.provider, providerLabel: preset.label, model: strongModel.trim() })
      }
    } catch (err) {
      setTest({ status: "error", message: friendlyError(err instanceof Error ? err.message : String(err)) })
    } finally {
      setSaving(false)
    }
  }

  const connected = test.status === "ok"
  const missingModels = isCustom ? !strongModel.trim() : !strongModel.trim() || !fastModel.trim()
  const missingCustomUrl = isCustom && !baseUrl.trim()
  const reusesOpenAiKeyForOther =
    isCustom &&
    keySaved &&
    !apiKey.trim() &&
    (!savedOpenAiBaseUrl || (Boolean(baseUrl.trim()) && baseUrl.trim() !== savedOpenAiBaseUrl))
  const saveDisabled = saving || (!apiKey.trim() && !keySaved) || missingCustomUrl || missingModels

  return (
    <div className="bg-light-surface rounded-[14px] border border-border-warm/30 p-6">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
        <h2 className="whitespace-nowrap font-heading text-[18px] text-espresso">Connect your AI</h2>
        <span
          className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-badge text-[12px] font-medium ${
            connected
              ? "bg-green-50 text-green-700 border border-green-200"
              : "bg-card-surface text-muted-text border border-border-warm/30"
          }`}
        >
          <span className={`w-1.5 h-1.5 rounded-full ${connected ? "bg-green-500" : "bg-muted-text/50"}`} />
          {engines.kind !== "api" ? `Selected — ${engineLabel(engines.kind)}` : connected ? `Connected — ${preset.label}${strongModel ? ` · ${strongModel}` : ""}` : keySaved ? "Key saved — test connection" : "Not connected"}
        </span>
      </div>
      <div className="my-4 flex flex-wrap gap-2" role="group" aria-label="AI engine">
        {(["api", "codex", "claude-code"] as const).map((kind) => <button key={kind} type="button" aria-pressed={engineChoice === kind} disabled={!loaded || saving} onClick={() => setEngineChoice(kind)} className={`rounded-pill border px-4 py-2 text-sm ${engineChoice === kind ? "border-orange bg-orange/10 text-espresso" : "border-border-warm text-muted-text"}`}>{engineLabel(kind)}</button>)}
      </div>
      {engineChoice !== "api" ? <LocalEngineConnection key={engineChoice} engine={engineChoice} settings={engines} onSaved={setEngines} onConnected={onConnected} firstRun={firstRun} /> : <>
      <p className="text-[13px] text-muted-text mb-5">
        Your key is stored only in this local vault and is never shown again after saving. SciSpark calls the provider
        from its local runtime.{firstRun ? " Once connected, you’ll talk with Sparky and confirm your profile before the first feed starts." : ""}
      </p>

      {!loaded ? (
        <p className="text-[13px] text-muted-text">Loading…</p>
      ) : (
        <fieldset disabled={saving} onChangeCapture={() => setTest({ status: "idle" })} className="min-w-0">
          {/* Provider preset picker */}
          <label className="block text-[13px] text-muted-text font-medium uppercase tracking-[0.06em] mb-2">
            Provider
          </label>
          <div className="flex flex-wrap gap-2 mb-2">
            {PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => applyPreset(p)}
                className={`px-3.5 py-2 rounded-[10px] text-[14px] transition-colors border ${
                  p.id === presetId
                    ? "bg-orange text-on-accent border-orange font-medium"
                    : "bg-light-surface text-espresso border-border-warm/30 hover:border-orange/40"
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>
          <p className="text-[13px] text-muted-text mb-5">
            {preset.blurb}{" "}
            {preset.keyUrl && (
              <a
                href={preset.keyUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-accent-ink hover:text-accent-ink/80"
              >
                Get a key at {preset.keyLabel}
                <ExternalLink size={12} strokeWidth={2} />
              </a>
            )}
          </p>

          {/* Server URL — only for a custom OpenAI-compatible endpoint */}
          {isCustom && (
            <div className="mb-4">
              <label className="block text-[13px] text-muted-text font-medium uppercase tracking-[0.06em] mb-1.5">
                Server URL
              </label>
              <input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://api.your-provider.com/v1"
                autoComplete="off"
                spellCheck={false}
                className={`${inputClass} font-mono`}
              />
              <p className="text-[12px] text-muted-text mt-1">
                Your service&apos;s OpenAI-compatible base URL — usually ends in <code>/v1</code>.
              </p>
            </div>
          )}

          {/* API key */}
          <label className="block text-[13px] text-muted-text font-medium uppercase tracking-[0.06em] mb-1.5">
            API key
          </label>
          <div className="relative mb-1">
            <input
              type={showKey ? "text" : "password"}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={
                reusesOpenAiKeyForOther
                  ? "Paste this server’s API key (leaving blank reuses saved OpenAI key)"
                  : keySaved
                    ? "•••• saved — paste a new key to replace"
                    : "Paste your API key"
              }
              autoComplete="off"
              spellCheck={false}
              className={`${inputClass} pr-11 font-mono`}
            />
            <button
              type="button"
              onClick={() => setShowKey((v) => !v)}
              aria-label={showKey ? "Hide key" : "Show key"}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-text hover:text-espresso"
            >
              {showKey ? <EyeOff size={16} strokeWidth={1.8} /> : <Eye size={16} strokeWidth={1.8} />}
            </button>
          </div>
          {reusesOpenAiKeyForOther && (
            <p role="note" className="mt-1.5 text-[12px] leading-relaxed text-accent-ink">
              {savedOpenAiBaseUrl
                ? "Changing the Server URL will reuse the key currently saved in the OpenAI slot unless you paste a new key above."
                : "Custom endpoints share the OpenAI API key slot. Paste this service’s API key above so your saved OpenAI key is not sent to another server."}
            </p>
          )}

          {isCustom ? (
            /* Custom endpoint: Model is a primary field (drives both tiers);
               Advanced lets a cheaper model handle the fast tier. */
            <>
              <div className="mt-4">
                <label className="block text-[13px] text-muted-text font-medium uppercase tracking-[0.06em] mb-1.5">
                  Model
                </label>
                <input
                  value={strongModel}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="the model id your service expects"
                  autoComplete="off"
                  spellCheck={false}
                  className={`${inputClass} font-mono`}
                />
              </div>
              <button
                type="button"
                onClick={() => setAdvancedOpen((v) => !v)}
                className="text-[13px] text-muted-text hover:text-espresso mt-3 mb-1"
              >
                {advancedOpen ? "▾" : "▸"} Advanced — use a cheaper model for quick steps
              </button>
              {advancedOpen && (
                <div className="mb-2 pl-1">
                  <label className="block text-[12px] text-muted-text mb-1">Fast model (quick steps)</label>
                  <input
                    value={fastModel}
                    onChange={(e) => setFastModel(e.target.value)}
                    placeholder="defaults to the model above"
                    className={`${inputClass} font-mono`}
                  />
                </div>
              )}
            </>
          ) : (
            /* Named provider: models are pre-filled; Advanced lets you tweak. */
            <>
              <button
                type="button"
                onClick={() => setAdvancedOpen((v) => !v)}
                className="text-[13px] text-muted-text hover:text-espresso mt-3 mb-1"
              >
                {advancedOpen ? "▾" : "▸"} Advanced — models
              </button>
              {advancedOpen && (
                <div className="space-y-3 mb-2 pl-1">
                  <div>
                    <label className="block text-[12px] text-muted-text mb-1">Strong model (analysis)</label>
                    <input value={strongModel} onChange={(e) => setStrongModel(e.target.value)} className={`${inputClass} font-mono`} />
                  </div>
                  <div>
                    <label className="block text-[12px] text-muted-text mb-1">Fast model (quick steps)</label>
                    <input value={fastModel} onChange={(e) => setFastModel(e.target.value)} className={`${inputClass} font-mono`} />
                  </div>
                  {missingModels && (
                    <p role="alert" className="text-[12px] text-accent-ink">
                      Enter both a strong model and a fast model before saving.
                    </p>
                  )}
                </div>
              )}
            </>
          )}

          {/* Save & test */}
          {[strongModel, fastModel].some((model) => model && estimateCostUsd(model, { inputTokens: 1, outputTokens: 1 }) === null) && <p className="mt-3 text-[12px] leading-relaxed text-muted-text">SciSpark does not have pricing for one or more selected models. Provider calls may incur charges, and the local budget cannot account for them. Set a spending limit with your provider.</p>}
          <div className="flex items-center gap-3 mt-4">
            <button
              type="button"
              onClick={handleSaveAndTest}
              disabled={saveDisabled}
              className="px-4 py-2 rounded-pill text-[14px] font-medium bg-orange text-on-accent hover:bg-orange/90 disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-2"
            >
              {saving && <Loader2 size={14} className="animate-spin" />}
              {saving ? "Testing connection…" : firstRun ? "Connect & continue" : "Save & test connection"}
            </button>

            {test.status === "ok" && (
              <span className="inline-flex items-center gap-1.5 text-[13px] text-green-700">
                <Check size={15} strokeWidth={2.2} />
                Connected in {test.ms} ms · {formatCost(test.costUsd, 4)}
              </span>
            )}
            {test.status === "error" && (
              <span className="inline-flex items-start gap-1.5 text-[13px] text-red-600 max-w-[380px]">
                <AlertCircle size={15} strokeWidth={2} className="mt-0.5 shrink-0" />
                {test.message}
              </span>
            )}
          </div>
        </fieldset>
      )}
      </>}
    </div>
  )
}
