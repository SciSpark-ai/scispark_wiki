// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("next/navigation", () => ({
  usePathname: () => "/paper/demo-paper",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock("@/lib/vault/get-vault", () => ({ getOpenVault: vi.fn(async () => ({})) }))
vi.mock("@/lib/papers/resolve", () => ({
  resolvePaperByKey: vi.fn(async () => null),
  resolvePaperBySlug: vi.fn(async () => ({ title: "Demo Paper" })),
}))
vi.mock("@/lib/chat/session", async (importOriginal) => ({ ...await importOriginal<object>(), loadSession: vi.fn(async () => null) }))
vi.mock("@/lib/skills/job-client", () => ({ observeSkillJob: vi.fn(async () => undefined) }))

import { CompanionMascot } from "../CompanionMascot"

let roots: Root[] = []

afterEach(() => {
  for (const root of roots) act(() => root.unmount())
  roots = []
  document.body.innerHTML = ""
})

describe("CompanionMascot", () => {
  it("dismisses any active text selection and notifies selection bubbles when clicked", async () => {
    const dismissSpy = vi.fn()
    document.addEventListener("scispark-dismiss-selection", dismissSpy)
    const removeAllRanges = vi.fn()
    const selectionSpy = vi.spyOn(window, "getSelection").mockReturnValue({ removeAllRanges } as unknown as Selection)

    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)

    try {
      await act(async () => root.render(<CompanionMascot />))
      const toggle = host.querySelector<HTMLButtonElement>("[data-companion-toggle]")!
      await act(async () => toggle.click())

      expect(removeAllRanges).toHaveBeenCalledTimes(1)
      expect(dismissSpy).toHaveBeenCalledTimes(1)
    } finally {
      document.removeEventListener("scispark-dismiss-selection", dismissSpy)
      selectionSpy.mockRestore()
    }
  })
})
