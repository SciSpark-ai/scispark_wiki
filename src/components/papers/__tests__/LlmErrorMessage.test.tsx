// @vitest-environment jsdom
import { describe, it, expect } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { LlmErrorMessage } from "../LlmErrorMessage"

describe("LlmErrorMessage", () => {
  it('renders an accessible role="alert" container with the error text', () => {
    const html = renderToStaticMarkup(<LlmErrorMessage message="This tool is not enabled." />)
    expect(html).toContain('role="alert"')
    expect(html).toContain("This tool is not enabled.")
    expect(html).not.toContain('href="/settings"')
  })

  it("includes a Connect a provider link on missing API key errors", () => {
    const html = renderToStaticMarkup(<LlmErrorMessage message="Missing API key for provider anthropic" />)
    expect(html).toContain('role="alert"')
    expect(html).toContain('href="/settings"')
    expect(html).toContain("Connect a provider")
  })
})
