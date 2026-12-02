// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from "vitest"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryVaultStorage } from "@/lib/vault/memory-storage"
import { parseDocument, serializeDocument } from "@/lib/vault/frontmatter"
import type { Frontmatter } from "@/lib/vault/types"
import type { VaultStorage } from "@/lib/vault/storage"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { routeState, pushMock, replaceMock, getOpenVaultMock } = vi.hoisted(() => ({
  routeState: { id: ["notes", "note-1"] as string[] },
  pushMock: vi.fn(),
  replaceMock: vi.fn(),
  getOpenVaultMock: vi.fn<() => Promise<VaultStorage>>(),
}))

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: routeState.id }),
  useRouter: () => ({ push: pushMock, replace: replaceMock }),
}))

vi.mock("@/lib/vault/get-vault", () => ({
  getOpenVault: getOpenVaultMock,
}))

import WikiPageDetail from "../[...id]/page"

const fm = (type: string, title: string): Frontmatter => ({
  type,
  title,
  created: "2026-07-11",
  updated: "2026-07-11",
  tags: [],
  related: [],
  sources: [],
})

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.innerHTML = ""
  routeState.id = ["notes", "note-1"]
  pushMock.mockReset()
  replaceMock.mockReset()
  getOpenVaultMock.mockReset()
})

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!
  setter.call(el, value)
  el.dispatchEvent(new Event("input", { bubbles: true }))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe("WikiPageDetail", () => {
  it("allows renaming an Untitled note, disables Save while saving, and writes updated frontmatter", async () => {
    const storage = new MemoryVaultStorage()
    await storage.write(
      "wiki/notes/note-1.md",
      serializeDocument(fm("note", "Untitled note"), "# Untitled note\n"),
    )

    const writeGate = deferred<void>()
    const origWrite = storage.write.bind(storage)
    const writeSpy = vi.spyOn(storage, "write").mockImplementation(async (path, content) => {
      await writeGate.promise
      return origWrite(path, content)
    })
    getOpenVaultMock.mockResolvedValue(storage)

    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)

    await act(async () => root.render(<WikiPageDetail />))

    const titleInput = host.querySelector('input[aria-label="Page title"]') as HTMLInputElement
    expect(titleInput).not.toBeNull()
    expect(titleInput.value).toBe("Untitled note")

    await act(async () => setInputValue(titleInput, "Renamed research note"))

    const saveButton = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Save")!
    expect(saveButton.disabled).toBe(false)

    // Start save without resolving writeGate yet -> Save must be disabled & show "Saving…"
    await act(async () => {
      saveButton.click()
      await Promise.resolve()
    })
    expect(saveButton.disabled).toBe(true)
    expect(saveButton.textContent).toBe("Saving…")

    // Second click while saving must be ignored.
    await act(async () => saveButton.click())
    expect(writeSpy).toHaveBeenCalledTimes(1)

    await act(async () => {
      writeGate.resolve()
      await Promise.resolve()
    })

    const persisted = await storage.read("wiki/notes/note-1.md")
    expect(persisted).not.toBeNull()
    expect(parseDocument(persisted!).frontmatter.title).toBe("Renamed research note")
    expect(saveButton.disabled).toBe(false)
    expect(saveButton.textContent).toBe("Save")
  })

  it("resets stale page on id change and guards load() against Page A -> Page B races", async () => {
    const storageA = new MemoryVaultStorage()
    await storageA.write("wiki/notes/page-a.md", serializeDocument(fm("note", "Page A"), "Body A"))
    const storageB = new MemoryVaultStorage()
    await storageB.write("wiki/notes/page-b.md", serializeDocument(fm("note", "Page B"), "Body B"))

    const gateA = deferred<VaultStorage>()
    const gateB = deferred<VaultStorage>()
    getOpenVaultMock.mockReturnValueOnce(gateA.promise).mockReturnValueOnce(gateB.promise)

    routeState.id = ["notes", "page-a"]
    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)

    await act(async () => root.render(<WikiPageDetail />))
    expect(host.textContent).toContain("Loading…")

    // Switch to Page B before Page A finishes loading.
    routeState.id = ["notes", "page-b"]
    await act(async () => root.render(<WikiPageDetail />))
    expect(host.textContent).toContain("Loading…")

    // Page B resolves first.
    await act(async () => {
      gateB.resolve(storageB)
      await Promise.resolve()
    })
    const titleInput = host.querySelector('input[aria-label="Page title"]') as HTMLInputElement
    expect(titleInput.value).toBe("Page B")

    // Slow Page A resolves later — must NOT overwrite Page B!
    await act(async () => {
      gateA.resolve(storageA)
      await Promise.resolve()
    })
    expect((host.querySelector('input[aria-label="Page title"]') as HTMLInputElement).value).toBe("Page B")
    expect((host.querySelector("textarea") as HTMLTextAreaElement).value).toBe("Body B\n")

    // Navigating to a new page C immediately resets stale Page B to Loading…
    const gateC = deferred<VaultStorage>()
    getOpenVaultMock.mockReturnValueOnce(gateC.promise)
    routeState.id = ["notes", "page-c"]
    await act(async () => root.render(<WikiPageDetail />))
    expect(host.textContent).toContain("Loading…")
    expect(host.querySelector('input[aria-label="Page title"]')).toBeNull()
  })

  it("asks for confirmation on unsaved changes when leaving or discarding edits", async () => {
    const storage = new MemoryVaultStorage()
    await storage.write("wiki/notes/note-1.md", serializeDocument(fm("note", "Initial title"), "Initial body"))
    getOpenVaultMock.mockResolvedValue(storage)

    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)

    await act(async () => root.render(<WikiPageDetail />))

    const textarea = host.querySelector("textarea") as HTMLTextAreaElement
    await act(async () => setInputValue(textarea, "Unsaved edits"))

    // Click "← Wiki" link while dirty -> prompts confirmation instead of leaving silently.
    const backLink = Array.from(host.querySelectorAll("a")).find((a) => a.getAttribute("href") === "/wiki")!
    await act(async () => backLink.click())
    const dialog = host.querySelector('[role="dialog"][aria-label="Unsaved changes"]')
    expect(dialog).not.toBeNull()
    expect(pushMock).not.toHaveBeenCalled()

    // Choosing "Keep editing" dismisses dialog and keeps edits.
    const keepBtn = Array.from(dialog!.querySelectorAll("button")).find((b) => b.textContent === "Keep editing")!
    await act(async () => keepBtn.click())
    expect(host.querySelector('[role="dialog"][aria-label="Unsaved changes"]')).toBeNull()
    expect(textarea.value).toBe("Unsaved edits")

    // Clicking Discard asks for confirmation, then reverts body on confirm.
    const discardTrigger = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Discard")!
    await act(async () => discardTrigger.click())
    const discardDialog = host.querySelector('[role="dialog"][aria-label="Unsaved changes"]')!
    const confirmDiscard = Array.from(discardDialog.querySelectorAll("button")).find(
      (b) => b.textContent === "Discard changes",
    )!
    await act(async () => confirmDiscard.click())
    expect(textarea.value).toBe("Initial body\n")

    // Make dirty again, click "← Wiki", and confirm "Leave without saving".
    await act(async () => setInputValue(textarea, "More unsaved edits"))
    await act(async () => backLink.click())
    const leaveBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Leave without saving")!
    await act(async () => leaveBtn.click())
    expect(pushMock).toHaveBeenCalledWith("/wiki")
  })
})
