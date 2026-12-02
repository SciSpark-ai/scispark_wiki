// @vitest-environment jsdom
import { StrictMode, act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { UserProfileDetail } from "@/lib/usermodel/profile"

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { loadUserProfileMock, updateUserProfileRemoteMock, loadRecommendationFeedbackMock } = vi.hoisted(() => ({
  loadUserProfileMock: vi.fn(),
  updateUserProfileRemoteMock: vi.fn(),
  loadRecommendationFeedbackMock: vi.fn(),
}))

vi.mock("@/lib/usermodel/profile-client", () => ({
  loadUserProfile: loadUserProfileMock,
  updateUserProfileRemote: updateUserProfileRemoteMock,
}))

vi.mock("@/lib/recommendation/client", () => ({
  loadRecommendationFeedback: loadRecommendationFeedbackMock,
}))

import { RecommendationCard } from "../RecommendationCard"

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeProfile(overrides: Partial<UserProfileDetail> = {}): UserProfileDetail {
  return {
    name: "Ada Researcher",
    role: "PI",
    fields: "Computational Neuroscience",
    topics: "Neural coding",
    feedPrefs: "Mechanistic papers",
    avatarDataUrl: null,
    revision: "rev-1",
    recommendations: { diversity: "balanced", learnFromFeedback: true, resetAt: null },
    ...overrides,
  }
}

const roots: Root[] = []

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.innerHTML = ""
  loadUserProfileMock.mockReset()
  updateUserProfileRemoteMock.mockReset()
  loadRecommendationFeedbackMock.mockReset()
})

function mountCard(strictMode = true) {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const root = createRoot(host)
  roots.push(root)
  act(() => {
    root.render(strictMode ? <StrictMode><RecommendationCard /></StrictMode> : <RecommendationCard />)
  })
  return host
}

function findRadio(host: HTMLElement, value: string): HTMLInputElement {
  const el = host.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`)
  if (!el) throw new Error(`Radio ${value} not found`)
  return el
}

function findFeedbackCheckbox(host: HTMLElement): HTMLInputElement {
  const el = host.querySelector<HTMLInputElement>('input[type="checkbox"]')
  if (!el) throw new Error("Feedback checkbox not found")
  return el
}

function findButton(host: HTMLElement, label: string): HTMLButtonElement {
  const el = Array.from(host.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === label)
  if (!el) throw new Error(`Button "${label}" not found`)
  return el
}

describe("RecommendationCard", () => {
  it("ignores StrictMode mount #1 response when it resolves before mount #2", async () => {
    const first = createDeferred<UserProfileDetail | null>()
    const second = createDeferred<UserProfileDetail | null>()
    loadUserProfileMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    loadRecommendationFeedbackMock.mockResolvedValue({ entries: [], warning: null })
    updateUserProfileRemoteMock.mockImplementation(async (input: UserProfileDetail) => ({
      result: { ...input, revision: "rev-2" },
      changesetId: "chg-1",
      warnings: [],
    }))

    const host = mountCard(true)
    expect(loadUserProfileMock).toHaveBeenCalledTimes(2)
    expect(host.textContent).toContain("Loading preferences…")

    // Mount #1 resolves first — must be ignored so loading stays true until mount #2 settles.
    await act(async () => {
      first.resolve(makeProfile())
      await first.promise
    })
    expect(host.textContent).toContain("Loading preferences…")
    expect(host.querySelector('input[type="radio"]')).toBeNull()

    // Mount #2 settles — controls become interactive with no pending load left to overwrite edits.
    await act(async () => {
      second.resolve(makeProfile())
      await second.promise
    })
    expect(host.textContent).not.toContain("Loading preferences…")

    await act(async () => {
      findRadio(host, "exploratory").click()
    })
    await act(async () => {
      findFeedbackCheckbox(host).click()
    })
    await act(async () => {
      findButton(host, "Reset learned preferences on Save").click()
    })
    await act(async () => {
      findButton(host, "Save preferences").click()
    })

    expect(updateUserProfileRemoteMock).toHaveBeenCalledTimes(1)
    const saved = updateUserProfileRemoteMock.mock.calls[0][0] as UserProfileDetail
    expect(saved.recommendations?.diversity).toBe("exploratory")
    expect(saved.recommendations?.learnFromFeedback).toBe(false)
    expect(saved.recommendations?.resetAt).toBeTruthy()
  })

  it("preserves user edits when a stale StrictMode mount #1 response settles late", async () => {
    const first = createDeferred<UserProfileDetail | null>()
    const second = createDeferred<UserProfileDetail | null>()
    loadUserProfileMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    loadRecommendationFeedbackMock.mockResolvedValue({ entries: [], warning: null })

    const host = mountCard(true)
    expect(loadUserProfileMock).toHaveBeenCalledTimes(2)

    // Mount #2 resolves first and user edits preferences immediately.
    await act(async () => {
      second.resolve(makeProfile())
      await second.promise
    })
    await act(async () => {
      findRadio(host, "exploratory").click()
    })
    await act(async () => {
      findFeedbackCheckbox(host).click()
    })
    expect(findRadio(host, "exploratory").checked).toBe(true)
    expect(findFeedbackCheckbox(host).checked).toBe(false)

    // Mount #1 resolves late with the old server defaults — must NOT clobber draft.
    await act(async () => {
      first.resolve(makeProfile({ recommendations: { diversity: "balanced", learnFromFeedback: true, resetAt: null } }))
      await first.promise
    })

    expect(findRadio(host, "exploratory").checked).toBe(true)
    expect(findFeedbackCheckbox(host).checked).toBe(false)
  })

  it("ignores out-of-order responses and errors from overlapping manual reloads", async () => {
    const initial = makeProfile({ recommendations: { diversity: "balanced", learnFromFeedback: true, resetAt: null } })
    const slowReload = createDeferred<UserProfileDetail | null>()
    const fastReload = createDeferred<UserProfileDetail | null>()
    loadUserProfileMock
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(slowReload.promise)
      .mockReturnValueOnce(fastReload.promise)
    loadRecommendationFeedbackMock.mockResolvedValue({ entries: [], warning: null })

    const host = mountCard(false)
    await act(async () => {
      await Promise.resolve()
    })
    expect(findRadio(host, "balanced").checked).toBe(true)

    // Trigger two overlapping manual reloads.
    await act(async () => {
      findButton(host, "Reload preferences").click()
    })
    await act(async () => {
      findButton(host, "Reload preferences").click()
    })

    // Latest reload completes first, then user makes an edit.
    await act(async () => {
      fastReload.resolve(makeProfile({ recommendations: { diversity: "focused", learnFromFeedback: true, resetAt: null } }))
      await fastReload.promise
    })
    expect(findRadio(host, "focused").checked).toBe(true)

    await act(async () => {
      findRadio(host, "exploratory").click()
    })
    expect(findRadio(host, "exploratory").checked).toBe(true)

    // Stale reload fails late — must NOT overwrite draft or flash an error message.
    await act(async () => {
      slowReload.reject(new Error("Stale timeout"))
      await slowReload.promise.catch(() => {})
    })

    expect(findRadio(host, "exploratory").checked).toBe(true)
    expect(host.querySelector('[role="status"]')).toBeNull()
  })
})
