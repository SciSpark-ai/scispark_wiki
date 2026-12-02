import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { MemoryVaultStorage } from "@/lib/vault/memory-storage"
import { setServerVaultForTests } from "@/lib/server/vault"
import { setSkillTestOverrides } from "@/lib/server/skill-route"
import { resetFeedRefreshForTests } from "@/lib/server/skill-singleflight-state"
import { readNdjson } from "@/lib/server/ndjson"
import { MockProvider } from "@/lib/llm/mock-provider"
import type { LLMProvider, LLMResult } from "@/lib/llm/types"
import type { PaperRecord } from "@/lib/papers/types"
import { FEED_CACHE_PATH, loadFeed, type FeedResult, type FeedStrategy } from "@/lib/skills/feed"
import { createProject } from "@/lib/projects/repository"
import * as route from "../route"

function structured(json: unknown): LLMResult {
  return {
    text: JSON.stringify(json),
    json,
    usage: { inputTokens: 10, outputTokens: 5 },
    model: "m",
    provider: "anthropic",
    stopReason: "end_turn",
  }
}

function makePaper(title: string, arxiv: string, abstract: string): PaperRecord {
  return {
    ids: { arxiv },
    title,
    abstract,
    authors: [{ name: "A. Researcher" }],
    date: new Date().toISOString().slice(0, 10),
    fields: [],
    source: "arxiv",
  }
}

describe("per-project track feed refresh route", () => {
  let storage: MemoryVaultStorage

  beforeEach(async () => {
    storage = new MemoryVaultStorage()
    await storage.write("profile.md", "# Profile\n\n## Research fields\n\n- machine learning\n")
    await storage.write("interests.md", "# Interests\n\n## Active topics\n\n- sparse attention\n")
    setServerVaultForTests(storage)
    resetFeedRefreshForTests()
  })

  afterEach(() => {
    setServerVaultForTests(null)
    setSkillTestOverrides()
    resetFeedRefreshForTests()
  })

  it("runs Track A and Track B refreshes independently without clobbering jobs, caches, or global feed", async () => {
    const { result: trackA } = await createProject(storage, {
      title: "Track Alpha",
      description: "Auditory attention decoding",
      instructions: "",
      overview: "",
    })
    const { result: trackB } = await createProject(storage, {
      title: "Track Beta",
      description: "Protein folding diffusion",
      instructions: "",
      overview: "",
    })

    const globalCached: FeedResult = {
      generatedAt: "2026-08-01T00:00:00.000Z",
      items: [],
      costUsd: 0,
      strategy: { queries: [{ source: "arxiv", query: "sparse attention", rationale: "global" }] },
      stats: { retrieved: 0, ranked: 0 },
    }
    await storage.write(FEED_CACHE_PATH, JSON.stringify(globalCached))

    let releaseA!: () => void
    let startedA!: () => void
    const gateA = new Promise<void>((resolve) => { releaseA = resolve })
    const aRunning = new Promise<void>((resolve) => { startedA = resolve })

    const strategyCalls: string[] = []
    const strongProvider: LLMProvider = {
      id: "anthropic",
      async complete(_model, req) {
        const userText = req.messages[1].content
        if (userText.includes("Track Alpha")) {
          strategyCalls.push("alpha")
          startedA()
          await gateA
          const strat: FeedStrategy = { queries: [{ source: "arxiv", query: "auditory attention", rationale: "alpha" }] }
          return structured(strat)
        }
        strategyCalls.push("beta")
        const strat: FeedStrategy = { queries: [{ source: "arxiv", query: "protein folding", rationale: "beta" }] }
        return structured(strat)
      },
    }
    const fastProvider: LLMProvider = {
      id: "anthropic",
      async complete(_model, req) {
        const userText = req.messages[1].content
        const evidence = userText.includes("Auditory attention") ? "Auditory attention EEG" : "Protein folding diffusion"
        return structured({
          assessments: [
            {
              index: 0,
              question: { grade: 4, evidence },
              topic: { grade: 4, evidence },
              approach: { grade: null, evidence: "" },
              matches: [],
              excluded: false,
            },
          ],
        })
      },
    }

    setSkillTestOverrides({
      providerOverride: { strong: strongProvider, fast: fastProvider },
      searchFn: async (_source, query) =>
        query.includes("auditory")
          ? [makePaper("Auditory attention EEG paper", "2609.0001", "Auditory attention EEG study.")]
          : [makePaper("Protein folding diffusion paper", "2609.0002", "Protein folding diffusion study.")],
    })

    // Start Track A and wait until it is actively running.
    const postA = await route.POST(
      new Request("http://x/api/skills/feed/refresh", {
        method: "POST",
        body: JSON.stringify({ projectId: trackA.id }),
      }),
    )
    await aRunning

    // Track B starts and finishes immediately while Track A is still in flight!
    const postB = await route.POST(
      new Request("http://x/api/skills/feed/refresh", {
        method: "POST",
        body: JSON.stringify({ projectId: trackB.id }),
      }),
    )
    const feedB = (await readNdjson(postB, () => {})) as FeedResult
    expect(feedB.projectId).toBe(trackB.id)
    expect(feedB.items[0].paper.title).toBe("Protein folding diffusion paper")

    // GET for Track A joins active Track A job, while GET for global sees no active job.
    const globalIdle = await route.GET(new Request("http://x/api/skills/feed/refresh"))
    expect(await readNdjson(globalIdle, () => {})).toBeNull()

    const observeA = await route.GET(
      new Request(`http://x/api/skills/feed/refresh?projectId=${encodeURIComponent(trackA.id)}`),
    )
    releaseA()
    const [feedA, observedA] = (await Promise.all([
      readNdjson(postA, () => {}),
      readNdjson(observeA, () => {}),
    ])) as [FeedResult, FeedResult]

    expect(feedA.projectId).toBe(trackA.id)
    expect(feedA.items[0].paper.title).toBe("Auditory attention EEG paper")
    expect(observedA).toEqual(feedA)
    expect(strategyCalls).toEqual(["alpha", "beta"])

    // All three caches remain cleanly separated.
    expect(await loadFeed(storage)).toEqual(globalCached)
    expect(await loadFeed(storage, trackA.id)).toEqual(feedA)
    expect(await loadFeed(storage, trackB.id)).toEqual(feedB)
  })

  it("isolates track failure ledger records from global GET and rejects path-traversal projectIds", async () => {
    const { result: trackA } = await createProject(storage, {
      title: "Failing Track",
      description: "Rare topic",
      instructions: "",
      overview: "",
    })

    const strong = new MockProvider([
      structured({ queries: [{ source: "arxiv", query: "rare topic", rationale: "track" }] }),
    ])
    setSkillTestOverrides({ providerOverride: { strong }, searchFn: async () => [] })

    const failedPost = await route.POST(
      new Request("http://x/api/skills/feed/refresh", {
        method: "POST",
        body: JSON.stringify({ projectId: trackA.id }),
      }),
    )
    await expect(readNdjson(failedPost, () => {})).rejects.toThrow("No eligible papers")

    // Track A GET reports its own failure, while Global GET stays clean!
    const trackAGet = await route.GET(
      new Request(`http://x/api/skills/feed/refresh?projectId=${encodeURIComponent(trackA.id)}`),
    )
    await expect(readNdjson(trackAGet, () => {})).rejects.toThrow("No eligible papers")

    const globalGet = await route.GET(new Request("http://x/api/skills/feed/refresh"))
    expect(await readNdjson(globalGet, () => {})).toBeNull()

    // Path traversal projectId is rejected cleanly.
    const badPost = await route.POST(
      new Request("http://x/api/skills/feed/refresh", {
        method: "POST",
        body: JSON.stringify({ projectId: "../settings" }),
      }),
    )
    await expect(readNdjson(badPost, () => {})).rejects.toThrow(/Invalid project feed id/i)
  })
})
