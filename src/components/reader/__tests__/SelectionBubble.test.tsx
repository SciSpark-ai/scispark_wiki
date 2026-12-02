// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import SelectionBubble from "../SelectionBubble"
import type { SurfaceSelection } from "../HtmlSurface"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let roots: Root[] = []

function mount(el: React.ReactElement) {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => root.render(el))
  roots.push(root)
  return { host, rerender: (next: React.ReactElement) => act(() => root.render(next)) }
}

afterEach(() => {
  for (const root of roots) act(() => root.unmount())
  roots = []
  document.body.innerHTML = ""
  vi.restoreAllMocks()
})

describe("SelectionBubble", () => {
  it("positions above the selection when there is room at the top of the viewport", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 260,
      bottom: 36,
      width: 260,
      height: 36,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect)

    const selection: SurfaceSelection = {
      start: 0,
      end: 10,
      text: "hello world",
      rectTop: 200,
      rectLeft: 120,
      rectBottom: 222,
    }
    const { host } = mount(
      <SelectionBubble selection={selection} onAsk={() => {}} onCapture={() => {}} />,
    )

    const bubble = host.querySelector<HTMLElement>('[role="toolbar"]')!
    expect(bubble.dataset.placement).toBe("above")
    // 200 - 36 (height) - 10 (gap) = 154px
    expect(bubble.style.top).toBe("154px")
    expect(bubble.style.left).toBe("120px")
  })

  it("flips below the selection when near the top of the viewport so it is never clipped", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 260,
      bottom: 36,
      width: 260,
      height: 36,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect)

    const selection: SurfaceSelection = {
      start: 0,
      end: 10,
      text: "top-of-page text",
      rectTop: 14,
      rectLeft: 80,
      rectBottom: 34,
    }
    const { host } = mount(
      <SelectionBubble selection={selection} onAsk={() => {}} onCapture={() => {}} />,
    )

    const bubble = host.querySelector<HTMLElement>('[role="toolbar"]')!
    expect(bubble.dataset.placement).toBe("below")
    // 34 (rectBottom) + 10 (gap) = 44px — cleanly below the selected line.
    expect(bubble.style.top).toBe("44px")
    expect(bubble.style.left).toBe("80px")
  })

  it("flips below using fallback height when rectBottom is omitted near viewport top", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 260,
      bottom: 36,
      width: 260,
      height: 36,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect)

    const selection: SurfaceSelection = {
      start: 0,
      end: 10,
      text: "top-of-page text",
      rectTop: 10,
      rectLeft: 80,
    }
    const { host } = mount(
      <SelectionBubble selection={selection} onAsk={() => {}} onCapture={() => {}} />,
    )

    const bubble = host.querySelector<HTMLElement>('[role="toolbar"]')!
    expect(bubble.dataset.placement).toBe("below")
    // 10 + 24 (fallback line height) + 10 (gap) = 44px
    expect(bubble.style.top).toBe("44px")
  })

  it("clamps horizontal position inside the viewport right edge", () => {
    Object.defineProperty(window, "innerWidth", { value: 400, configurable: true })
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 260,
      bottom: 36,
      width: 260,
      height: 36,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect)

    const selection: SurfaceSelection = {
      start: 0,
      end: 5,
      text: "hello",
      rectTop: 200,
      rectLeft: 350,
      rectBottom: 220,
    }
    const { host } = mount(
      <SelectionBubble selection={selection} onAsk={() => {}} onCapture={() => {}} />,
    )

    const bubble = host.querySelector<HTMLElement>('[role="toolbar"]')!
    // 400 - 260 - 8 = 132px
    expect(bubble.style.left).toBe("132px")
  })
})
