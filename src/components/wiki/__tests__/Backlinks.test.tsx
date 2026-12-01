// @vitest-environment jsdom
import { describe, it, expect } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import type { Bundle } from "@/lib/vault/bundle"
import type { Frontmatter, WikiPage } from "@/lib/vault/types"
import { Backlinks, uniqueBacklinks } from "../Backlinks"

const fm = (type: string, title: string): Frontmatter => ({
  type,
  title,
  created: "2026-07-11",
  updated: "2026-07-11",
  tags: [],
  related: [],
  sources: [],
})

function makePage(id: string, type: string, title: string): WikiPage {
  return { id, path: `${id}.md`, frontmatter: fm(type, title), body: "" }
}

describe("Backlinks", () => {
  it("deduplicates repeated backlinks from the same source page", () => {
    const bundle: Bundle = {
      pages: new Map([
        ["wiki/concepts/target", makePage("wiki/concepts/target", "concept", "Target")],
        ["wiki/notes/a", makePage("wiki/notes/a", "note", "Alpha Note")],
      ]),
      links: [
        { from: "wiki/notes/a", to: "wiki/concepts/target" },
        { from: "wiki/notes/a", to: "wiki/concepts/target" },
        { from: "wiki/notes/a", to: "wiki/concepts/target" },
      ],
      errors: [],
    }

    expect(uniqueBacklinks(bundle, "wiki/concepts/target")).toEqual(["wiki/notes/a"])
    const html = renderToStaticMarkup(<Backlinks bundle={bundle} id="wiki/concepts/target" />)
    expect(html.match(/Alpha Note/g)).toHaveLength(1)
  })

  it("links paper backlinks to /paper/[slug] and formats titles with displayTitle()", () => {
    const bundle: Bundle = {
      pages: new Map([
        ["wiki/concepts/target", makePage("wiki/concepts/target", "concept", "Target")],
        [
          "wiki/papers/arxiv-2409-08710",
          makePage("wiki/papers/arxiv-2409-08710", "paper", "<i>Sparse</i> Attention &amp; Retrieval"),
        ],
        [
          "wiki/concepts/other",
          makePage("wiki/concepts/other", "concept", "R&amp;D &lt;em&gt;Notes&lt;/em&gt;"),
        ],
      ]),
      links: [
        { from: "wiki/papers/arxiv-2409-08710", to: "wiki/concepts/target" },
        { from: "wiki/papers/arxiv-2409-08710", to: "wiki/concepts/target" },
        { from: "wiki/concepts/other", to: "wiki/concepts/target" },
      ],
      errors: [],
    }

    const html = renderToStaticMarkup(<Backlinks bundle={bundle} id="wiki/concepts/target" />)
    const host = document.createElement("div")
    host.innerHTML = html
    const links = Array.from(host.querySelectorAll("a"))
    expect(links).toHaveLength(2)

    const paperLink = links.find((a) => a.getAttribute("href") === "/paper/arxiv-2409-08710")
    expect(paperLink).toBeDefined()
    expect(paperLink?.textContent).toBe("Sparse Attention & Retrieval")

    const conceptLink = links.find((a) => a.getAttribute("href") === "/wiki/concepts/other")
    expect(conceptLink).toBeDefined()
    expect(conceptLink?.textContent).toBe("R&D <em>Notes</em>")
  })
})
