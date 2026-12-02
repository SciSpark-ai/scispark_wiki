// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MemoryVaultStorage } from "@/lib/vault/memory-storage"
import { serializeDocument } from "@/lib/vault/frontmatter"
import { buildPaperPage } from "@/lib/wiki/authoring"
import type { PaperRecord } from "@/lib/papers/types"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const SLUG = "2409-08710"
const PAPER: PaperRecord = {
  ids: { arxiv: "2409.08710" },
  title: "Ear-EEG for Auditory Attention Decoding",
  authors: [{ name: "A. Author" }],
  abstract: "Original paper abstract body text for reading.",
  fields: [],
  source: "arxiv",
}
const CACHED_DIGEST = {
  summary: "Cached digest summary text.",
  laySummary: "Lay summary.",
  keyPoints: ["Point one"],
  methods: "Methods details.",
  limitations: "Limitations details.",
  fieldContext: "Field context.",
}

const vaultBox: { current: () => Promise<MemoryVaultStorage> } = {
  current: async () => new MemoryVaultStorage(),
}

vi.mock("next/navigation", () => ({
  useParams: () => ({ key: SLUG }),
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
}))
vi.mock("@/lib/vault/get-vault", () => ({ getOpenVault: () => vaultBox.current() }))
vi.mock("@/components/companion/useCompanion", () => ({ requestCompanionCheck: vi.fn(), useCompanion: () => () => {} }))

import PaperPage from "@/app/paper/[key]/page"

let roots: Root[] = []

function mount() {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const root = createRoot(host)
  roots.push(root)
  return { host, root }
}

async function flush(times = 5) {
  for (let i = 0; i < times; i++) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
  }
}

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(() => {
  for (const root of roots) act(() => root.unmount())
  roots = []
  document.body.innerHTML = ""
  vi.unstubAllGlobals()
})

describe("PaperPage UX rescues", () => {
  it("renders error + Retry UI instead of hanging on Loading… when initial load fails", async () => {
    const storage = new MemoryVaultStorage()
    const draft = buildPaperPage(PAPER, { today: "2026-07-17", status: "saved" })
    await storage.write(draft.path, serializeDocument({ ...draft.frontmatter, tldr: "Saved TL;DR" }, draft.body))

    let attempts = 0
    vaultBox.current = async () => {
      attempts += 1
      if (attempts === 1) throw new Error("vault temporarily locked")
      return storage
    }

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("/api/skills/digest")) return Response.json({ result: { digest: null } })
      if (url.includes("/api/projects")) return Response.json({ projects: [] })
      if (url.includes("/api/recommendation/feedback")) return Response.json({ entries: [], warning: null })
      return Response.json({ status: "idle" })
    }))

    const { host, root } = mount()
    await act(async () => { root.render(<PaperPage />) })
    await flush()

    expect(host.textContent).toContain("Could not load this paper")
    expect(host.textContent).toContain("vault temporarily locked")
    expect(host.textContent).not.toContain("Loading…")

    const retry = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Retry")!
    expect(retry).toBeTruthy()
    await act(async () => { retry.click() })
    await flush()

    expect(host.textContent).toContain("Ear-EEG for Auditory Attention Decoding")
  })

  it("does not slam Original abstract shut mid-read when a cached digest resolves after user opened it", async () => {
    const storage = new MemoryVaultStorage()
    const draft = buildPaperPage(PAPER, { today: "2026-07-17", status: "saved" })
    await storage.write(draft.path, serializeDocument({ ...draft.frontmatter, tldr: "Saved TL;DR" }, draft.body))
    vaultBox.current = async () => storage

    let resolveDigest!: (response: Response) => void
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("/api/skills/digest")) {
        return new Promise<Response>((resolve) => { resolveDigest = resolve })
      }
      if (url.includes("/api/projects")) return Promise.resolve(Response.json({ projects: [] }))
      if (url.includes("/api/recommendation/feedback")) return Promise.resolve(Response.json({ entries: [], warning: null }))
      return Promise.resolve(Response.json({ status: "idle" }))
    }))

    const { host, root } = mount()
    await act(async () => { root.render(<PaperPage />) })
    await flush(3)

    const details = host.querySelector("details") as HTMLDetailsElement
    const summary = details.querySelector("summary")!
    // Waiting for cached digest status -> not flash-opened yet.
    expect(details.open).toBe(false)

    // User opens the Original abstract to read while digest lookup is still in flight.
    await act(async () => {
      summary.click()
      details.open = true
      details.dispatchEvent(new Event("toggle"))
    })
    expect(details.open).toBe(true)

    // Now cached digest resolves -> must NOT slam Original abstract shut!
    await act(async () => {
      resolveDigest(Response.json({ result: { digest: CACHED_DIGEST } }))
    })
    await flush(3)
    expect(host.textContent).toContain("Cached digest summary text.")
    expect(details.open).toBe(true)
  })

  it("does not render duplicate ## Digest in PaperSynthesis when PaperDigestView is already shown", async () => {
    const storage = new MemoryVaultStorage()
    const draft = buildPaperPage(PAPER, { today: "2026-07-17", status: "ingested" })
    const ingestedBody = [
      `# ${PAPER.title}`,
      "",
      "## Digest",
      "",
      "DUPLICATE-DIGEST-BODY-MARKER",
      "",
      "## Abstract",
      "",
      PAPER.abstract,
      "",
      "## Links",
      "",
      "- arXiv: https://arxiv.org/abs/2409.08710",
    ].join("\n")
    await storage.write(draft.path, serializeDocument({ ...draft.frontmatter, tldr: "Saved TL;DR" }, ingestedBody))
    vaultBox.current = async () => storage

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("/api/skills/digest")) return Response.json({ result: { digest: CACHED_DIGEST } })
      if (url.includes("/api/projects")) return Response.json({ projects: [] })
      if (url.includes("/api/recommendation/feedback")) return Response.json({ entries: [], warning: null })
      return Response.json({ status: "idle" })
    }))

    const { host, root } = mount()
    await act(async () => { root.render(<PaperPage />) })
    await flush()

    expect(host.textContent).toContain("Cached digest summary text.")
    expect(host.textContent).not.toContain("DUPLICATE-DIGEST-BODY-MARKER")
    expect(host.textContent).toContain("https://arxiv.org/abs/2409.08710")
  })
})
