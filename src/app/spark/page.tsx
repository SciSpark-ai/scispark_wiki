"use client"

import { Suspense, useCallback, useEffect, useMemo, useState } from "react"
import { useSearchParams } from "next/navigation"
import { getOpenVault } from "@/lib/vault/get-vault"
import { loadBundle, type Bundle } from "@/lib/vault/bundle"
import { SparkPanel } from "@/components/spark/SparkPanel"
import { IdeaGallery } from "@/components/spark/IdeaGallery"
import { PageHeader } from "@/components/ui/PageHeader"
import { LoadingState } from "@/components/ui/LoadingState"
import { Button } from "@/components/ui/Button"
import { listToolsRemote, updateToolVersionRemote } from "@/lib/extensions/client"
import { toolKey } from "@/lib/extensions/contracts"

const SPARK_TOOL_KEY = toolKey({ packageId: "scispark.builtin", skillId: "idea-spark" })

async function readOpenBundle(): Promise<Bundle> {
  const vault = await getOpenVault()
  return loadBundle(vault)
}

function SparkPageContent() {
  const searchParams = useSearchParams()

  // Companion "Spark an idea" deep-link (src/lib/companion/triggers.ts):
  // ?cluster=<comma-separated wiki page ids> pre-fills the vault warm-start
  // for the top-level Quick/Deep Spark actions — the user still types a
  // direction and clicks through, the companion only proposes.
  const clusterPageIds = useMemo(() => {
    const raw = searchParams.get("cluster")
    if (!raw) return undefined
    const ids = raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    return ids.length > 0 ? ids : undefined
  }, [searchParams])

  const [bundle, setBundle] = useState<Bundle | null>(null)
  const [bundleError, setBundleError] = useState<string | null>(null)
  const [toolDisabled, setToolDisabled] = useState(false)
  const [enablingTool, setEnablingTool] = useState(false)
  const [enableError, setEnableError] = useState<string | null>(null)

  const refreshBundle = useCallback(async () => {
    setBundle(await readOpenBundle())
    setBundleError(null)
  }, [])

  useEffect(() => {
    let alive = true
    const checkTool = async () => {
      const library = await listToolsRemote().catch(() => null)
      if (!alive || !library) return
      const sparkTool = library.tools.find(
        (t) => t.ref.packageId === "scispark.builtin" && t.ref.skillId === "idea-spark",
      )
      setToolDisabled(Boolean(sparkTool && !sparkTool.enabled))
    }
    void checkTool()
    const listener = () => { void checkTool() }
    window.addEventListener("scispark-tools-changed", listener)
    return () => {
      alive = false
      window.removeEventListener("scispark-tools-changed", listener)
    }
  }, [])

  const handleEnableSpark = useCallback(async () => {
    setEnablingTool(true)
    setEnableError(null)
    try {
      await updateToolVersionRemote(SPARK_TOOL_KEY, {
        action: "enable",
        operationId: crypto.randomUUID(),
        enabled: true,
      })
      setToolDisabled(false)
    } catch (err) {
      setEnableError(err instanceof Error ? err.message : "Could not enable Idea Spark.")
    } finally {
      setEnablingTool(false)
    }
  }, [])

  useEffect(() => {
    let cancelled = false

    readOpenBundle().then(
      (loaded) => {
        if (cancelled) return
        setBundle(loaded)
        setBundleError(null)
      },
      (error: unknown) => {
        if (cancelled) return
        setBundleError(error instanceof Error ? error.message : String(error))
      },
    )

    return () => {
      cancelled = true
    }
  }, [])

  return (
    <div className="p-7">
      <PageHeader
        title="Spark"
        description="Vault-grounded research idea generation — Quick Spark for a few cheap seeds, Deep Spark for a fully audited idea page."
      />

      <div className="mt-5">
        {toolDisabled ? (
          <div className="max-w-lg rounded-card border border-border-warm bg-light-surface px-5 py-6">
            <h2 className="font-heading text-[18px] text-espresso tracking-heading-card">
              Idea Spark is currently off for this profile
            </h2>
            <p className="mt-2 text-[13px] text-muted-text tracking-body">
              Enable Idea Spark to generate quick research seeds and deep idea proposals grounded in your vault.
            </p>
            {enableError && (
              <p role="alert" className="mt-3 text-[13px] text-accent-ink">
                {enableError}
              </p>
            )}
            <Button onClick={() => void handleEnableSpark()} disabled={enablingTool} className="mt-4">
              {enablingTool ? "Enabling…" : "Enable Idea Spark"}
            </Button>
          </div>
        ) : (
          <SparkPanel clusterPageIds={clusterPageIds} onIdeaSaved={refreshBundle} />
        )}
      </div>

      <div className="mt-10">
        <h2 className="font-heading text-[20px] text-espresso tracking-heading-card mb-3">Idea gallery</h2>
        {bundleError && <p role="alert" className="mb-3 text-[13px] text-accent-ink">Error: {bundleError}</p>}
        {bundle ? (
          <IdeaGallery bundle={bundle} />
        ) : bundleError ? null : (
          <div className="text-[13px] text-muted-text tracking-body">Loading…</div>
        )}
      </div>
    </div>
  )
}

export default function SparkPage() {
  return (
    <Suspense
      fallback={
        <div className="p-7">
          <LoadingState />
        </div>
      }
    >
      <SparkPageContent />
    </Suspense>
  )
}
