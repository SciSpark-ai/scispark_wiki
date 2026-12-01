// @vitest-environment jsdom
import { act, Profiler } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { usePaperFeedbackStore } from "@/stores/paper-feedback-store"
import { useCompanionStore } from "@/stores/companion-store"
import { loadRecommendationFeedback } from "@/lib/recommendation/client"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("@/lib/recommendation/client", () => ({
  FEEDBACK_CHANGED_EVENT: "scispark:feedback-changed",
  loadRecommendationFeedback: vi.fn(async () => ({ entries: [], warning: null })),
  clearRecommendationFeedbackRemote: vi.fn(async () => ({ result: null, changesetId: "cs-clear", warnings: [] })),
  sendRecommendationFeedback: vi.fn(async (paperKey, reason) => ({
    result: { paperKey, reason, title: "Paper", topics: [], at: "2026-09-06T00:00:00.000Z" },
    changesetId: "cs-test",
    revision: "a".repeat(64),
    warnings: [],
  })),
}))

import { PaperFeedback } from "../PaperFeedback"

let roots: Root[] = []

function mount(el: React.ReactElement) {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const root = createRoot(host)
  roots.push(root)
  return { host, root, render: (node: React.ReactElement = el) => act(async () => { root.render(node) }) }
}

beforeEach(() => {
  vi.mocked(loadRecommendationFeedback).mockReset().mockResolvedValue({ entries: [], warning: null })
  usePaperFeedbackStore.setState({ entries: {}, ready: false, error: null, pending: {} })
  useCompanionStore.setState({ feedbackQuestions: [] })
})

afterEach(() => {
  for (const root of roots) act(() => root.unmount())
  roots = []
  document.body.innerHTML = ""
})

describe("PaperFeedback", () => {
  it("renders only one global store error banner across multiple mounted cards", async () => {
    vi.mocked(loadRecommendationFeedback).mockRejectedValue(new Error("network down"))
    const { host, render } = mount(
      <div>
        <PaperFeedback paperKey="doi:10.1/a" title="Paper A" />
        <PaperFeedback paperKey="doi:10.1/b" title="Paper B" />
        <PaperFeedback paperKey="doi:10.1/c" title="Paper C" />
      </div>,
    )
    await render()
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })

    const alerts = host.querySelectorAll('[role="alert"]')
    expect(alerts).toHaveLength(1)
    expect(alerts[0].textContent).toContain("Saved feedback could not be loaded")
  })

  it("uses narrow Zustand selectors so updating paper B does not re-render paper A", async () => {
    const onRenderA = vi.fn()
    const onRenderB = vi.fn()
    const { render } = mount(
      <div>
        <Profiler id="a" onRender={onRenderA}>
          <PaperFeedback paperKey="doi:10.1/a" title="Paper A" />
        </Profiler>
        <Profiler id="b" onRender={onRenderB}>
          <PaperFeedback paperKey="doi:10.1/b" title="Paper B" />
        </Profiler>
      </div>,
    )
    await render()
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })

    const beforeA = onRenderA.mock.calls.length
    const beforeB = onRenderB.mock.calls.length
    await act(async () => {
      usePaperFeedbackStore.getState().setEntry("doi:10.1/b", {
        paperKey: "doi:10.1/b",
        reason: "more_like_this",
        title: "Paper b",
        topics: [],
        at: "2026-09-06T00:00:00.000Z",
        revision: "a".repeat(64),
      })
    })
    expect(onRenderA.mock.calls.length).toBe(beforeA)
    expect(onRenderB.mock.calls.length).toBeGreaterThan(beforeB)
  })
})
