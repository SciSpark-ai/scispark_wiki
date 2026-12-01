// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from "vitest"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import type { Bundle } from "@/lib/vault/bundle"
import type { Frontmatter, WikiPage } from "@/lib/vault/types"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const {
  quickSparkMock,
  saveSeedMock,
  deepSparkMock,
  estimateMock,
  observeSkillJobMock,
} = vi.hoisted(() => ({
  quickSparkMock: vi.fn(),
  saveSeedMock: vi.fn(),
  deepSparkMock: vi.fn(),
  estimateMock: vi.fn(),
  observeSkillJobMock: vi.fn(() => new Promise<void>(() => {})),
}))

vi.mock("@/lib/spark/client", () => ({
  quickSparkRemote: quickSparkMock,
  saveSeedRemote: saveSeedMock,
  deepSparkRemote: deepSparkMock,
  estimateRemote: estimateMock,
}))

vi.mock("@/lib/skills/job-client", () => ({
  observeSkillJob: observeSkillJobMock,
}))

import { SparkPanel } from "../SparkPanel"
import { IdeaGallery } from "../IdeaGallery"

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.innerHTML = ""
  quickSparkMock.mockReset()
  saveSeedMock.mockReset()
  deepSparkMock.mockReset()
  estimateMock.mockReset()
  observeSkillJobMock.mockClear()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function setTextareaValue(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!
  setter.call(el, value)
  el.dispatchEvent(new Event("input", { bubbles: true }))
}

describe("SparkPanel", () => {
  it("catches estimateRemote() failures without unhandled rejection and prevents double-click races", async () => {
    const estimateGate = deferred<number | null>()
    estimateMock.mockReturnValueOnce(estimateGate.promise)

    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)

    await act(async () => root.render(<SparkPanel />))

    const textarea = host.querySelector("textarea") as HTMLTextAreaElement
    await act(async () => setTextareaValue(textarea, "Sparse retrieval for long contexts"))

    const deepButton = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Deep Spark")!
    await act(async () => {
      deepButton.click()
      deepButton.click()
      await Promise.resolve()
    })

    // Only one estimate call and button is disabled while estimating.
    expect(estimateMock).toHaveBeenCalledTimes(1)
    expect(deepButton.disabled).toBe(true)

    await act(async () => {
      estimateGate.reject(new Error("Estimator service unavailable"))
      await Promise.resolve()
    })

    expect(host.textContent).toContain("Estimator service unavailable")
    expect(deepButton.disabled).toBe(false)
  })

  it("does NOT write a seed stub before confirmation and uses inline confirm instead of window.confirm", async () => {
    const confirmSpy = vi.spyOn(window, "confirm")
    quickSparkMock.mockResolvedValue({
      seeds: [
        {
          title: "<i>Adaptive</i> Routing &amp; Caching",
          hook: "Route queries dynamically",
          rationale: "Reduces compute",
          groundingPageIds: ["wiki/papers/p1"],
        },
      ],
      costUsd: 0.01,
    })
    estimateMock.mockResolvedValue(0.42)
    saveSeedMock.mockResolvedValue({ path: "wiki/ideas/adaptive-routing.md" })
    deepSparkMock.mockResolvedValue({
      outcome: { kind: "idea", status: "sparked", ideaPageId: "wiki/ideas/adaptive-routing" },
      costUsd: 0.4,
    })

    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)

    await act(async () => root.render(<SparkPanel />))

    const textarea = host.querySelector("textarea") as HTMLTextAreaElement
    await act(async () => setTextareaValue(textarea, "Adaptive routing"))

    const quickButton = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Quick Spark")!
    await act(async () => quickButton.click())

    // Seed title is rendered via displayTitle()
    expect(host.textContent).toContain("Adaptive Routing & Caching")

    const developBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Develop fully")!
    await act(async () => developBtn.click())

    // Must NOT have called window.confirm or saveSeedRemote yet!
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(saveSeedMock).not.toHaveBeenCalled()
    expect(deepSparkMock).not.toHaveBeenCalled()

    const dialog = host.querySelector('[role="dialog"][aria-label="Confirm Deep Spark"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.textContent).toContain("~$0.42 — proceed?")

    // Cancel must leave zero stubs written.
    const cancelBtn = Array.from(dialog!.querySelectorAll("button")).find((b) => b.textContent === "Cancel")!
    await act(async () => cancelBtn.click())
    expect(saveSeedMock).not.toHaveBeenCalled()
    expect(host.querySelector('[role="dialog"][aria-label="Confirm Deep Spark"]')).toBeNull()

    // Click Develop fully again and Proceed -> now saves seed and runs deep spark.
    await act(async () => developBtn.click())
    const proceedBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Proceed")!
    await act(async () => proceedBtn.click())

    expect(saveSeedMock).toHaveBeenCalledTimes(1)
    expect(deepSparkMock).toHaveBeenCalledTimes(1)
    expect(deepSparkMock.mock.calls[0][0]).toMatchObject({
      seedPageId: "wiki/ideas/adaptive-routing",
    })
    confirmSpy.mockRestore()
  })
})

describe("IdeaGallery", () => {
  it("renders idea titles through displayTitle()", () => {
    const fm: Frontmatter = {
      type: "idea",
      title: "<b>Sub-quadratic</b> Attention &amp; Sparse Memory",
      created: "2026-07-11",
      updated: "2026-07-11",
      tags: [],
      related: ["wiki/papers/p1"],
      sources: [],
      status: "sparked",
      depth: "deep",
    }
    const page: WikiPage = { id: "wiki/ideas/subq", path: "wiki/ideas/subq.md", frontmatter: fm, body: "" }
    const bundle: Bundle = { pages: new Map([[page.id, page]]), links: [], errors: [] }

    const html = renderToStaticMarkup(<IdeaGallery bundle={bundle} />)
    expect(html).toContain("Sub-quadratic Attention &amp; Sparse Memory")
    expect(html).not.toContain("&lt;b&gt;")
  })
})
