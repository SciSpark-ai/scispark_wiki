// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import type Graph from "graphology"
import type { KnowledgeGraph } from "@/lib/viz/graph"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

interface FakeSigmaInstance {
  graph: Graph
  settings: Record<string, unknown>
  handlers: Record<string, (payload?: unknown) => void>
  on: ReturnType<typeof vi.fn>
  setSetting: ReturnType<typeof vi.fn>
  refresh: ReturnType<typeof vi.fn>
  resize: ReturnType<typeof vi.fn>
  kill: ReturnType<typeof vi.fn>
}

const sigmaInstances: FakeSigmaInstance[] = []
let sigmaThrowError: Error | null = null

vi.mock("sigma", () => {
  return {
    default: class FakeSigma {
      graph: Graph
      settings: Record<string, unknown>
      handlers: Record<string, (payload?: unknown) => void> = {}
      on = vi.fn((event: string, fn: (payload?: unknown) => void) => {
        this.handlers[event] = fn
      })
      setSetting = vi.fn((key: string, value: unknown) => {
        this.settings[key] = value
      })
      refresh = vi.fn()
      resize = vi.fn()
      kill = vi.fn()

      constructor(graph: Graph, _container: HTMLElement, settings: Record<string, unknown>) {
        if (sigmaThrowError) throw sigmaThrowError
        this.graph = graph
        this.settings = { ...settings }
        sigmaInstances.push(this)
      }
    },
  }
})

vi.mock("graphology-layout-forceatlas2", () => ({
  default: { assign: vi.fn() },
}))

import GraphView from "../GraphView"

const FULL_GRAPH: KnowledgeGraph = {
  nodes: [
    { id: "wiki/papers/p1", title: "Paper One", type: "paper", community: 0, degree: 3 },
    { id: "wiki/concepts/c1", title: "Concept One", type: "concept", community: 1, degree: 3 },
  ],
  edges: [
    {
      source: "wiki/papers/p1",
      target: "wiki/concepts/c1",
      weight: 3,
      signals: { wikilink: 1, sharedSource: 0, adamicAdar: 0, typeAffinity: 0 },
    },
  ],
  communities: 2,
}

const FILTERED_GRAPH: KnowledgeGraph = {
  nodes: [{ id: "wiki/concepts/c1", title: "Concept One", type: "concept", community: 1, degree: 0 }],
  edges: [],
  communities: 1,
}

describe("GraphView runtime resilience & dark-mode labels", () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    sigmaInstances.length = 0
    sigmaThrowError = null
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      disconnect() {}
    }
    document.documentElement.removeAttribute("data-theme")
    document.documentElement.style.setProperty("--text-primary", "#2b180a")
    host = document.createElement("div")
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    document.documentElement.removeAttribute("data-theme")
    document.documentElement.style.removeProperty("--text-primary")
  })

  it("configures Sigma labelColor from --text-primary and updates it when data-theme changes", async () => {
    act(() => {
      root.render(<GraphView graph={FULL_GRAPH} onSelectNode={() => {}} />)
    })
    expect(sigmaInstances).toHaveLength(1)
    expect(sigmaInstances[0].settings.labelColor).toEqual({ color: "#2b180a" })

    await act(async () => {
      document.documentElement.style.setProperty("--text-primary", "#f4ead9")
      document.documentElement.setAttribute("data-theme", "dark")
      await new Promise((r) => setTimeout(r, 0))
    })

    expect(sigmaInstances[0].setSetting).toHaveBeenCalledWith("labelColor", { color: "#f4ead9" })
    expect(sigmaInstances[0].refresh).toHaveBeenCalled()
  })

  it("resets hoveredNodeRef on graph rebuild and does not crash when selectedId is filtered out", () => {
    act(() => {
      root.render(<GraphView graph={FULL_GRAPH} selectedId="wiki/papers/p1" onSelectNode={() => {}} />)
    })
    const first = sigmaInstances[0]
    first.handlers.enterNode?.({ node: "wiki/papers/p1" })

    // Re-render with filtered graph that excludes the hovered & selected paper node.
    act(() => {
      root.render(<GraphView graph={FILTERED_GRAPH} selectedId="wiki/papers/p1" onSelectNode={() => {}} />)
    })
    const second = sigmaInstances[1]
    const nodeReducer = second.settings.nodeReducer as (
      node: string,
      data: Record<string, unknown>,
    ) => Record<string, unknown>
    expect(() => nodeReducer("wiki/concepts/c1", { community: 1, label: "Concept One", size: 8 })).not.toThrow()
    expect(nodeReducer("wiki/concepts/c1", { community: 1, label: "Concept One", size: 8 }).label).toBe("Concept One")
  })

  it("renders a graceful fallback when Sigma fails to initialize (e.g. WebGL unavailable)", async () => {
    sigmaThrowError = new Error("WebGL context unavailable")
    await act(async () => {
      root.render(<GraphView graph={FULL_GRAPH} onSelectNode={() => {}} />)
      await new Promise((r) => setTimeout(r, 0))
    })
    const alert = host.querySelector('[role="alert"]')
    expect(alert).toBeTruthy()
    expect(alert?.textContent).toContain("WebGL context unavailable")
  })
})
