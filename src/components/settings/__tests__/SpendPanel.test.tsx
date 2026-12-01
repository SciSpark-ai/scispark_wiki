// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from "vitest"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import type { SkillAcceptance } from "@/lib/runs/acceptance"
import type { OrchestratorRunRecord } from "@/lib/runs/ledger"
import type { UsageSummary } from "@/lib/llm/usage-summary"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { loadUsageMock, patchSettingsMock } = vi.hoisted(() => ({
  loadUsageMock: vi.fn(),
  patchSettingsMock: vi.fn(),
}))

vi.mock("@/lib/llm/usage-client", () => ({
  loadUsage: loadUsageMock,
}))

vi.mock("@/lib/llm/settings-client", () => ({
  patchSettings: patchSettingsMock,
}))

import { AcceptanceTable, RecentRunsList, SpendPanel } from "../SpendPanel"

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.innerHTML = ""
  loadUsageMock.mockReset()
  patchSettingsMock.mockReset()
})

describe("AcceptanceTable", () => {
  it("shows the empty state when there are no acceptance rows", () => {
    const html = renderToStaticMarkup(<AcceptanceTable acceptance={[]} />)
    expect(html).toContain("No changesets yet.")
  })

  it("renders the accept percentage and cost-per-accepted for a normal row", () => {
    const rows: SkillAcceptance[] = [
      { skill: "ingest", applied: 4, reverted: 1, acceptRate: 0.75, totalCostUsd: 1.2, costPerAcceptedUsd: 0.4 },
    ]
    const html = renderToStaticMarkup(<AcceptanceTable acceptance={rows} />)
    expect(html).toContain("ingest")
    expect(html).toContain("75%")
    expect(html).toContain("$0.4000")
    // A genuine per-accepted figure must not carry the total-spend-fallback tooltip.
    expect(html).not.toContain("total spend (no accepted changesets)")
  })

  it("still surfaces total spend for an applied:0 row instead of hiding it behind a dash", () => {
    const rows: SkillAcceptance[] = [
      { skill: "spark-deep", applied: 0, reverted: 0, acceptRate: null, totalCostUsd: 0.5, costPerAcceptedUsd: null },
    ]
    const html = renderToStaticMarkup(<AcceptanceTable acceptance={rows} />)
    expect(html).toContain("spark-deep")
    expect(html).toContain("—") // accept rate has no meaning with 0 applied
    expect(html).toContain("$0.5000") // but the real spend must still be visible
    // The $/accepted cell is showing total spend, not a real per-accepted figure — flagged via title.
    expect(html).toContain('title="total spend (no accepted changesets)"')
  })

  it("renders a dash for both rate and cost when the skill is entirely unpriced", () => {
    const rows: SkillAcceptance[] = [
      { skill: "mystery", applied: 2, reverted: 0, acceptRate: 1, totalCostUsd: null, costPerAcceptedUsd: null },
    ]
    const html = renderToStaticMarkup(<AcceptanceTable acceptance={rows} />)
    expect(html).toContain("mystery")
    expect(html).toContain("100%")
    expect(html).toContain("—")
  })
})

describe("RecentRunsList", () => {
  it("shows the empty state when there are no runs", () => {
    const html = renderToStaticMarkup(<RecentRunsList runs={[]} />)
    expect(html).toContain("No runs recorded yet.")
  })

  it("surfaces the failure reason and colors a failed run with semantic accent ink", () => {
    const runs: OrchestratorRunRecord[] = [
      {
        ts: "2026-07-19T00:00:00.000Z",
        orchestrator: "trending-refresh",
        trigger: "user",
        status: "failed",
        reason: "request timed out after 120000ms",
      },
    ]
    const html = renderToStaticMarkup(<RecentRunsList runs={runs} now={new Date("2026-07-19T00:05:00.000Z")} />)
    expect(html).toContain("trending-refresh")
    expect(html).toContain("request timed out after 120000ms")
    expect(html).toContain("text-accent-ink")
    expect(html).not.toContain("text-red-600")
    expect(html).toContain("5m ago")
  })

  it("colors a skipped run muted and shows its cost when present", () => {
    const runs: OrchestratorRunRecord[] = [
      {
        ts: "2026-07-19T00:00:00.000Z",
        orchestrator: "feed-refresh",
        trigger: "schedule",
        status: "skipped",
        reason: "over budget",
        costUsd: 0.01,
      },
    ]
    const html = renderToStaticMarkup(<RecentRunsList runs={runs} now={new Date("2026-07-19T00:00:30.000Z")} />)
    expect(html).toContain("feed-refresh")
    expect(html).toContain("over budget")
    expect(html).toContain("$0.0100")
    expect(html).toContain("just now")
    expect(html).toContain("text-muted-text")
  })

  it("does not color an ok run accent-ink or muted", () => {
    const runs: OrchestratorRunRecord[] = [
      { ts: "2026-07-19T00:00:00.000Z", orchestrator: "ingest", trigger: "user", status: "ok" },
    ]
    const html = renderToStaticMarkup(<RecentRunsList runs={runs} now={new Date("2026-07-19T00:00:30.000Z")} />)
    expect(html).not.toContain("text-accent-ink")
    expect(html).not.toContain("text-red-600")
  })

  it("shows only the last 10 runs", () => {
    const runs: OrchestratorRunRecord[] = Array.from({ length: 15 }, (_, i) => ({
      ts: new Date(Date.UTC(2026, 6, 19, 0, i)).toISOString(),
      orchestrator: "ingest" as const,
      trigger: "user" as const,
      status: "ok" as const,
    }))
    const html = renderToStaticMarkup(<RecentRunsList runs={runs} now={new Date(Date.UTC(2026, 6, 19, 1, 0))} />)
    expect((html.match(/ingest/g) ?? []).length).toBe(10)
  })
})

function makeUsage(todayUsd: number | null, budgetUsd: number) {
  const summary: UsageSummary = {
    today: { totalUsd: todayUsd, bySkill: [] },
    days: [{ date: "2026-07-19", totalUsd: todayUsd }],
    unpricedCount: 0,
  }
  return { summary, budgetUsd, acceptance: [], recentRuns: [] }
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event("input", { bubbles: true }))
}

describe("SpendPanel", () => {
  it("rejects an empty budget string instead of saving dailyBudgetUsd: 0", async () => {
    loadUsageMock.mockResolvedValue(makeUsage(1, 5))
    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)

    await act(async () => root.render(<SpendPanel />))

    const input = host.querySelector('input[type="number"]') as HTMLInputElement
    const saveButton = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Save")!
    expect(input.value).toBe("5")

    await act(async () => setInputValue(input, ""))
    await act(async () => saveButton.click())

    expect(patchSettingsMock).not.toHaveBeenCalled()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("non-negative number")
  })

  it("marks spend as overBudget when todayUsd === budgetUsd", async () => {
    loadUsageMock.mockResolvedValue(makeUsage(5, 5))
    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)

    await act(async () => root.render(<SpendPanel />))

    expect(host.textContent).toContain("Over daily budget.")
    expect(host.innerHTML).toContain("bg-accent-ink")
    expect(host.innerHTML).not.toContain("text-red-")
    expect(host.innerHTML).not.toContain("bg-red-")
  })
})
