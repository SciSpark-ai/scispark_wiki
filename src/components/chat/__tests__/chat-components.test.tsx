// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import type { ChatMessage } from "@/lib/chat/session"
import { CitationChips } from "../CitationChips"
import { MessageBubble } from "../MessageBubble"
import { MessageList } from "../MessageList"
import { Composer } from "../Composer"
import { ChatOptionsMenu } from "../ChatOptionsMenu"
import { SourcesToggle } from "../SourcesToggle"
import { LEGACY_REVIEW_INTRO, REVIEW_INTRO } from "@/lib/chat/blocks"

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let roots: Root[] = []

function mount(el: React.ReactElement) {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => root.render(el))
  roots.push(root)
  return {
    host,
    rerender: (next: React.ReactElement) => act(() => root.render(next)),
  }
}

afterEach(() => {
  for (const root of roots) act(() => root.unmount())
  roots = []
  document.body.innerHTML = ""
})

function assistantMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    role: "assistant",
    content: "Diffusion models learn a denoising process.",
    citedPageIds: [],
    ...overrides,
  }
}

const PAGE_TITLES: Record<string, string> = {
  "wiki/papers/diffusion-model": "Denoising <i>Diffusion</i> Models",
  "wiki/concepts/attention": "Attention Mechanism",
}

describe("CitationChips", () => {
  it("renders one chip per id with the right href per type (paper vs wiki page)", () => {
    const html = renderToStaticMarkup(
      <CitationChips
        pageIds={["wiki/papers/diffusion-model", "wiki/concepts/attention"]}
        pageTitleById={PAGE_TITLES}
      />,
    )
    expect(html).toMatch(/<a[^>]+href="\/paper\/diffusion-model"/)
    expect(html).toMatch(/<a[^>]+href="\/wiki\/concepts\/attention"/)
    // displayTitle strips markup on the paper chip's label
    expect(html).toContain("Denoising Diffusion Models")
    expect(html).not.toContain("<i>Diffusion</i>")
    expect(html).toContain("Attention Mechanism")
  })

  it("renders an id with no known title using its slug rather than dropping it", () => {
    const html = renderToStaticMarkup(
      <CitationChips pageIds={["wiki/methods/unknown-method"]} pageTitleById={{}} />,
    )
    expect(html).toMatch(/<a[^>]+href="\/wiki\/methods\/unknown-method"/)
    expect(html).toContain("unknown-method")
  })

  it("renders nothing for an empty id list", () => {
    const html = renderToStaticMarkup(<CitationChips pageIds={[]} pageTitleById={{}} />)
    expect(html).toBe("")
  })
})

describe("MessageBubble", () => {
  it("keeps Save available for a paper answer with citation blocks", () => {
    const message = assistantMessage({ blocks: [{ type: "paper-citations", papers: [] }] })
    const html = renderToStaticMarkup(<MessageBubble message={message} pageTitleById={{}} onSave={() => {}} saving={false} />)
    expect(html).toContain("Save to knowledge base")
  })
  it("renders old review introductions neutrally without changing saved content", () => {
    const message = assistantMessage({ content: LEGACY_REVIEW_INTRO, blocks: [{ type: "review", runId: "review_legacy" }] })
    const html = renderToStaticMarkup(<MessageBubble message={message} pageTitleById={{}} onSave={() => {}} saving={false} />)
    expect(html).toContain(REVIEW_INTRO)
    expect(html).not.toContain("No research calls have started")
    expect(message.content).toBe(LEGACY_REVIEW_INTRO)
  })
  it("renders CitationChips for an assistant message with non-empty citedPageIds", () => {
    const message = assistantMessage({ citedPageIds: ["wiki/papers/diffusion-model"] })
    const html = renderToStaticMarkup(
      <MessageBubble message={message} pageTitleById={PAGE_TITLES} onSave={() => {}} saving={false} />,
    )
    expect(html).toMatch(/<a[^>]+href="\/paper\/diffusion-model"/)
  })

  it("renders no CitationChips when citedPageIds is empty", () => {
    const message = assistantMessage({ citedPageIds: [] })
    const html = renderToStaticMarkup(
      <MessageBubble message={message} pageTitleById={PAGE_TITLES} onSave={() => {}} saving={false} />,
    )
    expect(html).not.toMatch(/<a[^>]+href="\/paper\//)
  })

  it("renders the reason and no empty body when error is set with no content", () => {
    const message = assistantMessage({ content: "", error: "the answer step failed: 500 from provider" })
    const html = renderToStaticMarkup(
      <MessageBubble message={message} pageTitleById={PAGE_TITLES} onSave={() => {}} saving={false} />,
    )
    expect(html).toContain("the answer step failed: 500 from provider")
    // Still has real text content beyond the role label — never an empty bubble.
    expect(html.replace(/<[^>]+>/g, "").trim().length).toBeGreaterThan("Assistant".length)
  })

  it("renders the reason alongside real content when both are set (a degraded-but-answered turn)", () => {
    const message = assistantMessage({
      content: "Here is a partial answer.",
      error: "one selected page could not be read",
    })
    const html = renderToStaticMarkup(
      <MessageBubble message={message} pageTitleById={PAGE_TITLES} onSave={() => {}} saving={false} />,
    )
    expect(html).toContain("Here is a partial answer.")
    expect(html).toContain("one selected page could not be read")
  })

  it("renders a quiet note when selectionFallback is set", () => {
    const message = assistantMessage({ selectionFallback: true })
    const html = renderToStaticMarkup(
      <MessageBubble message={message} pageTitleById={PAGE_TITLES} onSave={() => {}} saving={false} />,
    )
    expect(html).toMatch(/keyword/i)
  })

  it("renders no selectionFallback note when unset", () => {
    const message = assistantMessage()
    const html = renderToStaticMarkup(
      <MessageBubble message={message} pageTitleById={PAGE_TITLES} onSave={() => {}} saving={false} />,
    )
    expect(html).not.toMatch(/keyword/i)
  })

  it("notes what was skipped when skippedPageIds is set, using known titles and falling back to slugs", () => {
    const message = assistantMessage({
      skippedPageIds: ["wiki/concepts/attention", "wiki/methods/unknown-method"],
    })
    const html = renderToStaticMarkup(
      <MessageBubble message={message} pageTitleById={PAGE_TITLES} onSave={() => {}} saving={false} />,
    )
    expect(html).toContain("Attention Mechanism")
    expect(html).toContain("unknown-method")
  })

  it("names pages affected by deterministic context truncation", () => {
    const message = assistantMessage({
      truncatedPageIds: ["wiki/concepts/attention", "wiki/methods/unknown-method"],
    })
    const html = renderToStaticMarkup(
      <MessageBubble message={message} pageTitleById={PAGE_TITLES} onSave={() => {}} saving={false} />,
    )
    expect(html).toContain("Context limit reached")
    expect(html).toContain("Attention Mechanism")
    expect(html).toContain("unknown-method")
  })

  it("renders the Save to knowledge base control on an assistant message", () => {
    const message = assistantMessage()
    const html = renderToStaticMarkup(
      <MessageBubble message={message} pageTitleById={PAGE_TITLES} onSave={() => {}} saving={false} />,
    )
    expect(html).toContain("Save to knowledge base")
  })

  it("hides the Save control on an error-only message (nothing was actually answered)", () => {
    const message = assistantMessage({ content: "", error: "the answer step failed: 500 from provider" })
    const html = renderToStaticMarkup(
      <MessageBubble message={message} pageTitleById={PAGE_TITLES} onSave={() => {}} saving={false} />,
    )
    expect(html).not.toContain("Save to knowledge base")
  })

  it("hides the Save control when content is only a generic apology alongside a real error", () => {
    // Mirrors the orchestrator's actual failure shape (SP5 Task 6): a
    // non-empty but non-saveable apology string paired with `error` — the
    // presence check alone (hasContent) must not be enough to offer Save.
    const message = assistantMessage({
      content: "I couldn't answer that just now — the answer step failed. Your question is saved; try again.",
      error: "GMI 500",
    })
    const html = renderToStaticMarkup(
      <MessageBubble message={message} pageTitleById={PAGE_TITLES} onSave={() => {}} saving={false} />,
    )
    expect(html).not.toContain("Save to knowledge base")
  })

  it("still offers Save on a degraded-but-answered turn (selectionFallback set, real content, no error)", () => {
    const message = assistantMessage({ content: "Here is a real answer.", selectionFallback: true })
    const html = renderToStaticMarkup(
      <MessageBubble message={message} pageTitleById={PAGE_TITLES} onSave={() => {}} saving={false} />,
    )
    expect(html).toContain("Save to knowledge base")
  })

  it("still offers Save on a degraded-but-answered turn (skippedPageIds set, real content, no error)", () => {
    const message = assistantMessage({
      content: "Here is a real answer, minus one page.",
      skippedPageIds: ["wiki/concepts/attention"],
    })
    const html = renderToStaticMarkup(
      <MessageBubble message={message} pageTitleById={PAGE_TITLES} onSave={() => {}} saving={false} />,
    )
    expect(html).toContain("Save to knowledge base")
  })

  it("shows a Saving… state and disables the control while saving", () => {
    const message = assistantMessage()
    const html = renderToStaticMarkup(
      <MessageBubble message={message} pageTitleById={PAGE_TITLES} onSave={() => {}} saving={true} />,
    )
    expect(html).toContain("Saving…")
    expect(html).toMatch(/<button[^>]+disabled/)
  })

  it("renders no Save control and no citation chips on a user message", () => {
    const message: ChatMessage = { role: "user", content: "What is a TRF?" }
    const html = renderToStaticMarkup(
      <MessageBubble
        message={message}
        pageTitleById={PAGE_TITLES}
        onSave={() => {}}
        saving={false}
      />,
    )
    expect(html).not.toContain("Save to knowledge base")
    expect(html).not.toMatch(/<a[^>]+href="\/(paper|wiki)\//)
  })

  it("ignores assistant-only fields on a user message even if a caller passes an odd shape", () => {
    // ChatMessage's type doesn't forbid a "user" message from carrying
    // citedPageIds/error/selectionFallback/skippedPageIds — defensive
    // isAssistant gating means none of these render regardless.
    const message: ChatMessage = {
      role: "user",
      content: "What is a TRF?",
      citedPageIds: ["wiki/papers/diffusion-model"],
      error: "should never surface",
      selectionFallback: true,
      skippedPageIds: ["wiki/concepts/attention"],
    }
    const html = renderToStaticMarkup(
      <MessageBubble message={message} pageTitleById={PAGE_TITLES} onSave={() => {}} saving={false} />,
    )
    expect(html).not.toContain("Save to knowledge base")
    expect(html).not.toMatch(/<a[^>]+href="\/(paper|wiki)\//)
    expect(html).not.toContain("should never surface")
    expect(html).not.toMatch(/keyword/i)
    expect(html).not.toMatch(/Couldn.t read/)
  })

  it("calls onSave when the Save control is clicked", () => {
    const onSave = vi.fn()
    const message = assistantMessage()
    const { host } = mount(
      <MessageBubble message={message} pageTitleById={PAGE_TITLES} onSave={onSave} saving={false} />,
    )
    const save = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Save to knowledge base")!
    act(() => save.dispatchEvent(new MouseEvent("click", { bubbles: true })))
    expect(onSave).toHaveBeenCalledTimes(1)
  })

  it("hides Save to knowledge base and shows Find papers + Home Feed actions on an empty-kb systemNotice", () => {
    const onFindPapers = vi.fn()
    const message = assistantMessage({
      content: "Your knowledge base is empty, so there is nothing saved for me to answer from yet.",
      systemNotice: true,
      noticeKind: "empty-kb",
    })
    const { host } = mount(
      <MessageBubble
        message={message}
        pageTitleById={PAGE_TITLES}
        onSave={() => {}}
        saving={false}
        onFindPapers={onFindPapers}
      />,
    )
    expect(host.textContent).not.toContain("Save to knowledge base")
    const findBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Find papers for this question")!
    expect(findBtn).toBeTruthy()
    expect(host.querySelector('a[href="/"]')?.textContent).toContain("Home Feed")
    act(() => findBtn.click())
    expect(onFindPapers).toHaveBeenCalledTimes(1)
  })

  it("defensively hides Save to knowledge base on legacy empty-kb notices without systemNotice", () => {
    const legacy = assistantMessage({
      content: "Your knowledge base is empty, so there is nothing for me to answer from yet. Search for papers on /papers and save one — then ask me again.",
    })
    const html = renderToStaticMarkup(
      <MessageBubble message={legacy} pageTitleById={PAGE_TITLES} onSave={() => {}} saving={false} />,
    )
    expect(html).not.toContain("Save to knowledge base")
    expect(html).toMatch(/<a[^>]+href="\/"/)
  })

  it("hides Save to knowledge base on an empty-project systemNotice", () => {
    const notice = assistantMessage({
      content: "Project has no members yet.",
      systemNotice: true,
      noticeKind: "empty-project",
    })
    const html = renderToStaticMarkup(
      <MessageBubble message={notice} pageTitleById={PAGE_TITLES} onSave={() => {}} saving={false} />,
    )
    expect(html).not.toContain("Save to knowledge base")
    expect(html).not.toContain("Find papers for this question")
  })
})

describe("MessageList", () => {
  it("renders one bubble per message, in order", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "What is a TRF?" },
      assistantMessage({ content: "A TRF is a temporal response function." }),
    ]
    const html = renderToStaticMarkup(
      <MessageList messages={messages} pageTitleById={{}} onSaveMessage={() => {}} savingIndex={null} />,
    )
    const userIdx = html.indexOf("What is a TRF?")
    const assistantIdx = html.indexOf("A TRF is a temporal response function.")
    expect(userIdx).toBeGreaterThanOrEqual(0)
    expect(assistantIdx).toBeGreaterThan(userIdx)
  })

  it("renders an empty state for an empty message list", () => {
    const html = renderToStaticMarkup(
      <MessageList messages={[]} pageTitleById={{}} onSaveMessage={() => {}} savingIndex={null} />,
    )
    expect(html).toMatch(/no messages/i)
  })

  it("marks only the message at savingIndex as saving", () => {
    const messages: ChatMessage[] = [assistantMessage({ content: "first" }), assistantMessage({ content: "second" })]
    const html = renderToStaticMarkup(
      <MessageList messages={messages} pageTitleById={{}} onSaveMessage={() => {}} savingIndex={1} />,
    )
    expect((html.match(/Saving…/g) ?? []).length).toBe(1)
  })

  it("routes each bubble's save click through onSaveMessage with its own index", () => {
    const onSaveMessage = vi.fn()
    const messages: ChatMessage[] = [assistantMessage({ content: "first" }), assistantMessage({ content: "second" })]
    const { host } = mount(
      <MessageList messages={messages} pageTitleById={{}} onSaveMessage={onSaveMessage} savingIndex={null} />,
    )
    const saveButtons = Array.from(host.querySelectorAll("button")).filter(
      (b) => b.textContent === "Save to knowledge base",
    )
    expect(saveButtons).toHaveLength(2)
    act(() => saveButtons[1].dispatchEvent(new MouseEvent("click", { bubbles: true })))
    expect(onSaveMessage).toHaveBeenCalledWith(1)
  })

  it("wires empty-kb Find papers CTA to the preceding user question", () => {
    const onFindPapers = vi.fn()
    const messages: ChatMessage[] = [
      { role: "user", content: "What does EEG show about speech tracking?" },
      assistantMessage({ content: "Your knowledge base is empty.", systemNotice: true, noticeKind: "empty-kb" }),
    ]
    const { host } = mount(
      <MessageList
        messages={messages}
        pageTitleById={{}}
        onSaveMessage={() => {}}
        savingIndex={null}
        onFindPapers={onFindPapers}
      />,
    )
    const findBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Find papers for this question")!
    act(() => findBtn.click())
    expect(onFindPapers).toHaveBeenCalledWith("What does EEG show about speech tracking?")
  })
})

describe("ChatOptionsMenu", () => {
  it("closes on outside click, Escape, and option selection while staying open on inside click", () => {
    const { host } = mount(
      <div>
        <button type="button" id="outside">Outside</button>
        <ChatOptionsMenu>
          <div>
            <button type="button" id="stay">Inside non-closing</button>
            <button type="button" id="choose" data-close-options>Choose option</button>
          </div>
        </ChatOptionsMenu>
      </div>,
    )
    const details = host.querySelector("details")!
    const summary = host.querySelector("summary")!

    act(() => { details.open = true })
    act(() => host.querySelector<HTMLButtonElement>("#stay")!.click())
    expect(details.open).toBe(true)

    act(() => host.querySelector<HTMLButtonElement>("#outside")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })))
    expect(details.open).toBe(false)

    act(() => { details.open = true })
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })) })
    expect(details.open).toBe(false)
    expect(document.activeElement).toBe(summary)

    act(() => { details.open = true })
    act(() => host.querySelector<HTMLButtonElement>("#choose")!.click())
    expect(details.open).toBe(false)
  })
})

describe("Composer", () => {
  it("disables the textarea and submit while busy", () => {
    const html = renderToStaticMarkup(<Composer value="" onChange={() => {}} onSubmit={() => {}} busy={true} />)
    expect(html).toMatch(/<textarea[^>]+disabled/)
    expect(html).toMatch(/<button[^>]+disabled/)
  })

  it("submits on Enter", () => {
    const onSubmit = vi.fn()
    const { host } = mount(<Composer value="What is a TRF?" onChange={() => {}} onSubmit={onSubmit} busy={false} />)
    const textarea = host.querySelector("textarea")!
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
    })
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it("does not submit on Shift+Enter (newline instead)", () => {
    const onSubmit = vi.fn()
    const { host } = mount(<Composer value="What is a TRF?" onChange={() => {}} onSubmit={onSubmit} busy={false} />)
    const textarea = host.querySelector("textarea")!
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }),
      )
    })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it("does not submit on Enter when the value is empty", () => {
    const onSubmit = vi.fn()
    const { host } = mount(<Composer value="   " onChange={() => {}} onSubmit={onSubmit} busy={false} />)
    const textarea = host.querySelector("textarea")!
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
    })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it("does not submit on the Enter that commits an IME composition (isComposing)", () => {
    const onSubmit = vi.fn()
    const { host } = mount(<Composer value="你好" onChange={() => {}} onSubmit={onSubmit} busy={false} />)
    const textarea = host.querySelector("textarea")!
    act(() => {
      // `isComposing` is a real KeyboardEventInit field (fired by a real IME
      // as the compose-committing Enter) — this is the same signal React
      // exposes as e.nativeEvent.isComposing.
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true }),
      )
    })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it("does not submit on the Enter that commits an IME composition (keyCode 229 fallback)", () => {
    const onSubmit = vi.fn()
    const { host } = mount(<Composer value="你好" onChange={() => {}} onSubmit={onSubmit} busy={false} />)
    const textarea = host.querySelector("textarea")!
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, keyCode: 229 }),
      )
    })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it("still submits a plain Enter once composition has ended", () => {
    const onSubmit = vi.fn()
    const { host } = mount(<Composer value="What is a TRF?" onChange={() => {}} onSubmit={onSubmit} busy={false} />)
    const textarea = host.querySelector("textarea")!
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: false }),
      )
    })
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it("disables submit without locking the textarea when submitDisabled is true", () => {
    const onSubmit = vi.fn()
    const { host } = mount(
      <Composer value="Find papers" onChange={() => {}} onSubmit={onSubmit} busy={false} submitDisabled={true} />,
    )
    const textarea = host.querySelector("textarea")!
    const button = host.querySelector("button")!
    expect(textarea.disabled).toBe(false)
    expect(button.disabled).toBe(true)
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
    })
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

describe("SourcesToggle", () => {
  it("reflects an off state", () => {
    const html = renderToStaticMarkup(<SourcesToggle value={false} onChange={() => {}} />)
    expect(html).toContain('aria-checked="false"')
    expect(html).toMatch(/saved papers only/i)
  })

  it("reflects an on state", () => {
    const html = renderToStaticMarkup(<SourcesToggle value={true} onChange={() => {}} />)
    expect(html).toContain('aria-checked="true"')
  })

  it("includes a one-line explanation of what the switch does", () => {
    const html = renderToStaticMarkup(<SourcesToggle value={false} onChange={() => {}} />)
    const text = html.replace(/<[^>]+>/g, " ")
    expect(text).toMatch(/paper/i)
  })

  it("can omit the explanatory copy in a compact options menu", () => {
    const html = renderToStaticMarkup(<SourcesToggle compact value={false} onChange={() => {}} />)
    expect(html).toMatch(/Saved papers only/i)
    expect(html).not.toMatch(/Exclude notes/i)
  })

  it("calls onChange with the new value when toggled", () => {
    const onChange = vi.fn()
    const { host } = mount(<SourcesToggle value={false} onChange={onChange} />)
    const input = host.querySelector("input")! as HTMLInputElement
    // A real click toggles `checked` before firing "change" — matches how a
    // user actually interacts with a checkbox (jsdom doesn't do this for a
    // hand-fired "change" event, since setting `.checked` doesn't fire one).
    act(() => input.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })))
    expect(onChange).toHaveBeenCalledWith(true)
  })
})

it("renders equal-source tool choices and a saved run without offering save-as-answer", () => {
  const ref = { packageId: "fixture.import", skillId: "review", version: "1", digest: "a".repeat(64) }
  const html = renderToStaticMarkup(<MessageList messages={[assistantMessage({ blocks: [{ type: "tool-choice", choice: { id: "11111111-1111-4111-8111-111111111111", prompt: "Choose one", candidates: [{ tool: ref, name: "Evidence Atlas", source: "Local import", distinction: "Structured synthesis" }] } }] })]} pageTitleById={{}} onSaveMessage={() => {}} savingIndex={null} />)
  expect(html).toContain("Evidence Atlas"); expect(html).toContain("Local import"); expect(html).toContain("Structured synthesis")
  expect(html).not.toContain("Recommended")
})

it("reuses the choice operation after a lost response and component reload", async () => {
  const remote = await import("@/lib/extensions/client"), {ToolChoiceBlock}=await import("../ToolChoiceBlock")
  const choose=vi.spyOn(remote,"chooseToolRemote").mockRejectedValue(new Error("Response lost"))
  const tool={packageId:"fixture",skillId:"review",version:"1",digest:"a".repeat(64)},choice={id:"11111111-1111-4111-8111-111111111111",prompt:"Choose",candidates:[{tool,name:"Review",source:"Fixture",distinction:"Evidence"}]}
  try {
    const first=mount(<ToolChoiceBlock choice={choice}/>)
    await act(async()=>{first.host.querySelector("button")!.click()})
    first.rerender(<div/>)
    const second=mount(<ToolChoiceBlock choice={choice}/>)
    await act(async()=>{second.host.querySelector("button")!.click()})
    expect(choose.mock.calls[0][2]).toBe(choose.mock.calls[1][2])
  } finally {choose.mockRestore()}
})

it("keeps technical choice identity in a sibling disclosure instead of the choice button", async () => {
  const { ToolChoiceBlock } = await import("../ToolChoiceBlock")
  const tool = { packageId: "import.opaque", skillId: "SKILL.md", version: "b".repeat(64), digest: "a".repeat(64) }
  const { host } = mount(<ToolChoiceBlock choice={{ id: "11111111-1111-4111-8111-111111111111", prompt: "Choose", candidates: [{ tool, name: "Evidence Atlas", source: tool.packageId, distinction: "Structured synthesis" }] }} />)
  expect(host.querySelector("button")!.textContent).toContain("Imported tool")
  expect(host.querySelector("button")!.textContent).not.toContain(tool.packageId)
  expect(host.querySelector("button")!.textContent).not.toContain(tool.version)
  expect(host.querySelector("button details")).toBeNull()
  expect(host.querySelector("details")!.textContent).toContain(tool.digest)
})

it("clears the cached request on any non-409 error so the user can choose an alternative tool", async () => {
  const remote = await import("@/lib/extensions/client")
  const { ToolChoiceBlock } = await import("../ToolChoiceBlock")
  const toolA = { packageId: "fixture.a", skillId: "review", version: "1", digest: "a".repeat(64) }
  const toolB = { packageId: "fixture.b", skillId: "review", version: "1", digest: "b".repeat(64) }
  const choose = vi.spyOn(remote, "chooseToolRemote")
    .mockRejectedValueOnce(new Error("Temporary server error"))
    .mockResolvedValueOnce({ id: "run_b", tool: toolB } as never)
  const onSelected = vi.fn()
  const choice = {
    id: "11111111-1111-4111-8111-111111111111",
    prompt: "Choose a tool",
    candidates: [
      { tool: toolA, name: "Tool A", source: "Fixture A", distinction: "First" },
      { tool: toolB, name: "Tool B", source: "Fixture B", distinction: "Second" },
    ],
  }
  try {
    const { host } = mount(<ToolChoiceBlock choice={choice} onSelected={onSelected} />)
    const buttons = Array.from(host.querySelectorAll("button"))
    await act(async () => { buttons[0].click() })
    expect(host.textContent).toContain("Temporary server error")
    await act(async () => { buttons[1].click() })
    expect(choose).toHaveBeenNthCalledWith(1, choice.id, toolA, choice.id)
    expect(choose).toHaveBeenNthCalledWith(2, choice.id, toolB, choice.id)
    expect(onSelected).toHaveBeenCalledWith(toolB)
  } finally {
    choose.mockRestore()
  }
})

describe("MessageBubble — tool-clarify and tool-unavailable system notices", () => {
  it("never renders Save to knowledge base on tool-clarify and wires Discuss in chat / Find papers / Open Tools", () => {
    const onSave = vi.fn()
    const onDiscuss = vi.fn()
    const onFind = vi.fn()
    const { host } = mount(
      <MessageBubble
        message={assistantMessage({
          content: "Would you like to discuss this, find papers, or run a research tool?",
          systemNotice: true,
          noticeKind: "tool-clarify",
        })}
        pageTitleById={{}}
        onSave={onSave}
        saving={false}
        onDiscussInChat={onDiscuss}
        onFindPapers={onFind}
      />,
    )
    expect(host.textContent).not.toContain("Save to knowledge base")
    const discussBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Discuss in chat")
    const findBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Find papers")
    const toolsLink = host.querySelector('a[href="/tools"]')
    expect(discussBtn).toBeDefined()
    expect(findBtn).toBeDefined()
    expect(toolsLink?.textContent).toBe("Open Tools")

    act(() => { discussBtn!.click() })
    act(() => { findBtn!.click() })
    expect(onDiscuss).toHaveBeenCalledTimes(1)
    expect(onFind).toHaveBeenCalledTimes(1)
  })

  it("suppresses Save to knowledge base defensively on legacy tool-clarify and tool-unavailable messages", () => {
    const clarifyHtml = renderToStaticMarkup(
      <MessageBubble
        message={assistantMessage({
          content: "Would you like to discuss this, find papers, or run a research tool?",
        })}
        pageTitleById={{}}
        onSave={() => {}}
        saving={false}
      />,
    )
    expect(clarifyHtml).not.toContain("Save to knowledge base")
    expect(clarifyHtml).toContain("Discuss in chat")

    const unavailableHtml = renderToStaticMarkup(
      <MessageBubble
        message={assistantMessage({
          content: "Add a tool from Tools for this research task.",
          systemNotice: true,
          noticeKind: "tool-unavailable",
        })}
        pageTitleById={{}}
        onSave={() => {}}
        saving={false}
      />,
    )
    expect(unavailableHtml).not.toContain("Save to knowledge base")
    expect(unavailableHtml).toContain('href="/tools"')
  })
})
