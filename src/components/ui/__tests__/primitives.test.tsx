// @vitest-environment jsdom
import { describe, it, expect } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { Button } from "../Button"
import { Card } from "../Card"
import { Chip } from "../Chip"
import { PageHeader } from "../PageHeader"
import { StickyPageTop } from "../StickyPageTop"
import { EmptyState } from "../EmptyState"
import { LoadingState } from "../LoadingState"

describe("ui primitives", () => {
  it("Button variants render token classes", () => {
    expect(renderToStaticMarkup(<Button>Go</Button>)).toContain("bg-orange")
    expect(renderToStaticMarkup(<Button variant="secondary">Go</Button>)).toContain("border-border-warm")
    expect(renderToStaticMarkup(<Button variant="quiet">Go</Button>)).toContain("text-muted-text")
  })
  it("Card, Chip, PageHeader, EmptyState, LoadingState render", () => {
    expect(renderToStaticMarkup(<Card>x</Card>)).toContain("rounded-card")
    expect(renderToStaticMarkup(<Chip>tag</Chip>)).toContain("rounded-badge")
    const header = renderToStaticMarkup(<PageHeader title="Papers" description="d" actions={<span>a</span>} />)
    expect(header).toContain("Papers")
    expect(header).toContain("font-heading")
    expect(header).toContain("sticky top-0")
    expect(header).toContain("flex-wrap")
    expect(renderToStaticMarkup(<EmptyState title="Nothing yet" hint="h" />)).toContain("Nothing yet")
    expect(renderToStaticMarkup(<LoadingState label="Loading…" />)).toContain("Loading…")
  })
  it("PageHeader wraps on narrow viewports in both sticky and non-sticky modes", () => {
    const nonSticky = renderToStaticMarkup(<PageHeader sticky={false} title="Very Long Title" actions={<button>Action</button>} />)
    expect(nonSticky).not.toContain("sticky top-0")
    expect(nonSticky).toContain("flex-wrap")
    expect(nonSticky).toContain("min-w-0")
  })
  it("StickyPageTop avoids negative horizontal bleed margins", () => {
    const html = renderToStaticMarkup(<StickyPageTop><span>Top</span></StickyPageTop>)
    expect(html).toContain("sticky top-0")
    expect(html).not.toMatch(/\b-mx-/)
  })
})
