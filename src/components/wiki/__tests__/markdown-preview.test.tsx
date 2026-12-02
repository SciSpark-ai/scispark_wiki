// @vitest-environment jsdom
import { describe, it, expect } from "vitest"
import { isValidElement, type ReactElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { renderMarkdown } from "../markdown-preview"

/**
 * Regression guard (2026-07-18, found on Tong's SP2 live walk): the block
 * renderer incremented its `key` counter INSIDE children expressions
 * (`h-${key++}`) while the element's own key read `b-${key}`. Under the
 * automatic JSX runtime, `key` is jsx()'s third ARGUMENT and evaluates
 * AFTER the props/children — so the increment ran first and the element's
 * key collided with the next block's ("two children with the same key,
 * b-4"). Keys must be computed before any JSX side effects.
 */

function topLevelKeys(markdown: string): string[] {
  const fragment = renderMarkdown(markdown) as ReactElement<{ children: unknown }>
  const children = fragment.props.children
  const arr = Array.isArray(children) ? children : [children]
  return arr.filter(isValidElement).map((el) => String(el.key))
}

describe("renderMarkdown block keys", () => {
  it("assigns unique keys across heading/list/paragraph/code blocks", () => {
    const md = [
      "# Title",
      "",
      "- one",
      "- two",
      "",
      "A paragraph.",
      "",
      "## Section",
      "",
      "- three",
      "- four",
      "",
      "```",
      "code",
      "```",
      "",
      "1. ordered",
      "2. list",
    ].join("\n")
    const keys = topLevelKeys(md)
    expect(keys.length).toBeGreaterThanOrEqual(6)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it("renders the walk-reported shape (heading directly followed by a list) without key collisions", () => {
    const keys = topLevelKeys("# H\n\n- a\n- b")
    expect(new Set(keys).size).toBe(keys.length)
  })

  it("still renders content correctly", () => {
    const html = renderToStaticMarkup(<>{renderMarkdown("# H\n\npara **bold**\n\n- item")}</>)
    expect(html).toContain("H")
    expect(html).toContain("<strong>bold</strong>")
    expect(html).toContain("<li>item</li>")
  })
})

describe("renderMarkdown tables, links & inline math", () => {
  it("parses a table immediately following a paragraph without a blank line", () => {
    const md = [
      "Summary of results:",
      "| Model | Score |",
      "| --- | --- |",
      "| ResNet | 91.2% |",
    ].join("\n")
    const html = renderToStaticMarkup(<>{renderMarkdown(md)}</>)
    expect(html).toContain("<p class=")
    expect(html).toContain("Summary of results:")
    expect(html).toContain("<table")
    expect(html).toContain("ResNet")
    expect(html).toContain("91.2%")
    expect(html).not.toContain("Summary of results: | Model")
  })

  it("does not hang on non-table lines starting with a pipe", () => {
    const html = renderToStaticMarkup(<>{renderMarkdown("Equation:\n|x| = 5")}</>)
    expect(html).toContain("|x| = 5")
    expect(html).not.toContain("<table")
  })

  it("renders tables responsively without forced min-w-[640px] overflow", () => {
    const md = "| Col A | Col B |\n| --- | --- |\n| 1 | 2 |"
    const html = renderToStaticMarkup(<>{renderMarkdown(md)}</>)
    expect(html).toContain("overflow-x-auto")
    expect(html).toContain("w-full")
    expect(html).not.toContain("min-w-[640px]")
  })

  it("handles parenthesized URLs cleanly in markdown links", () => {
    const md = "See (also [Foo](https://en.wikipedia.org/wiki/Foo_(bar))) and [Nested](https://example.com/a_(b_(c)))."
    const html = renderToStaticMarkup(<>{renderMarkdown(md)}</>)
    expect(html).toContain('href="https://en.wikipedia.org/wiki/Foo_(bar)"')
    expect(html).toContain('href="https://example.com/a_(b_(c))"')
    expect(html).toContain(">Foo</a>)")
    expect(html).toContain(">Nested</a>.")

    // links: false (ChatMarkdown) strips the parenthesized URL cleanly without leaving stray ')'
    const noLinks = renderToStaticMarkup(<>{renderMarkdown("Check [Foo](https://en.wikipedia.org/wiki/Foo_(bar)).", { links: false })}</>)
    expect(noLinks).toContain("Check Foo.")
    expect(noLinks).not.toContain("<a")
    expect(noLinks).not.toContain(")")
  })

  it("does not turn inline * math/multiplication into italic spans while preserving real italics", () => {
    const mathHtml = renderToStaticMarkup(
      <>{renderMarkdown("Compute 2 * 3 * 4, a * b, a * b + c * d, 2*3*4, 2*(x + 1) + 3*(y + 1), 2 ** 3 ** 4, and p < 0.05* vs p < 0.01*.")}</>,
    )
    expect(mathHtml).not.toContain("<em>")
    expect(mathHtml).not.toContain("<strong>")
    expect(mathHtml).toContain("2 * 3 * 4")
    expect(mathHtml).toContain("a * b")
    expect(mathHtml).toContain("2*(x + 1) + 3*(y + 1)")

    const emphasisHtml = renderToStaticMarkup(
      <>{renderMarkdown("Here (*p* < 0.05), *italic phrase*, *multiply 2 * 3 here*, and **2 * 3** work.")}</>,
    )
    expect(emphasisHtml).toContain("(<em>p</em> &lt; 0.05)")
    expect(emphasisHtml).toContain("<em>italic phrase</em>")
    expect(emphasisHtml).toContain("<em>multiply 2 * 3 here</em>")
    expect(emphasisHtml).toContain("<strong>2 * 3</strong>")
  })
})
