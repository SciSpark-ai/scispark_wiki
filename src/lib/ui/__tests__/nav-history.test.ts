import { describe, it, expect } from "vitest"
import {
  recordNavigation,
  recordBackNavigation,
  hasInAppHistory,
  NAV_CURRENT_KEY,
  NAV_DEPTH_KEY,
  type NavStore,
} from "../nav-history"

function fakeStore(initial: Record<string, string> = {}): NavStore & { data: Record<string, string> } {
  const data = { ...initial }
  return {
    data,
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = v
    },
  }
}

describe("nav-history", () => {
  it("reports no in-app history on a fresh session (direct load)", () => {
    const store = fakeStore()
    expect(hasInAppHistory(store)).toBe(false)
    recordNavigation("/paper/x", store)
    // One recorded URL = the landing page itself; there is nothing behind it.
    expect(hasInAppHistory(store)).toBe(false)
  })

  it("reports in-app history once a second distinct URL is visited", () => {
    const store = fakeStore()
    recordNavigation("/", store)
    recordNavigation("/paper/x", store)
    expect(hasInAppHistory(store)).toBe(true)
    expect(store.data[NAV_CURRENT_KEY]).toBe("/paper/x")
    expect(store.data[NAV_DEPTH_KEY]).toBe("2")
  })

  it("is idempotent per URL — a repeated record does not inflate depth (StrictMode double-effects)", () => {
    const store = fakeStore()
    recordNavigation("/paper/x", store)
    recordNavigation("/paper/x", store)
    recordNavigation("/paper/x", store)
    expect(store.data[NAV_DEPTH_KEY]).toBe("1")
    // The dev-only double-invoke must not make a direct load look navigable,
    // or Back would fire router.back() and leave the app entirely.
    expect(hasInAppHistory(store)).toBe(false)
  })

  it("treats distinct query strings on one pathname as separate entries", () => {
    const store = fakeStore()
    recordNavigation("/papers?q=eeg", store)
    recordNavigation("/papers?q=attention", store)
    expect(hasInAppHistory(store)).toBe(true)
  })

  it("degrades to 'no history' when storage is unavailable or corrupt", () => {
    expect(hasInAppHistory(null)).toBe(false)
    expect(hasInAppHistory(fakeStore({ [NAV_DEPTH_KEY]: "not-a-number" }))).toBe(false)
    // A corrupt depth must not crash the next record, and must recover.
    const store = fakeStore({ [NAV_DEPTH_KEY]: "not-a-number" })
    recordNavigation("/a", store)
    expect(store.data[NAV_DEPTH_KEY]).toBe("1")
  })

  it("does not throw when the store itself throws (private-mode storage)", () => {
    const throwing: NavStore = {
      getItem: () => {
        throw new Error("blocked")
      },
      setItem: () => {
        throw new Error("blocked")
      },
    }
    expect(() => recordNavigation("/a", throwing)).not.toThrow()
    expect(hasInAppHistory(throwing)).toBe(false)
  })

  it("steps back cleanly so returning to the landing page clears in-app history", () => {
    const store = fakeStore()
    recordNavigation("/paper/a", store)
    recordNavigation("/paper/b", store)
    expect(hasInAppHistory(store)).toBe(true)

    expect(recordBackNavigation(store)).toBe(true)
    expect(store.data[NAV_CURRENT_KEY]).toBe("/paper/a")
    expect(store.data[NAV_DEPTH_KEY]).toBe("1")
    expect(hasInAppHistory(store)).toBe(false)

    // Subsequent route-effect sync for /paper/a must stay at depth 1 (not inflate!)
    recordNavigation("/paper/a", store)
    expect(hasInAppHistory(store)).toBe(false)
    expect(recordBackNavigation(store)).toBe(false)
  })

  it("tracks browser Back/Forward popstate and truncates forward stack on new push", () => {
    const store = fakeStore()
    recordNavigation("/", store)
    recordNavigation("/wiki", store)
    recordNavigation("/paper/x", store)
    expect(store.data[NAV_DEPTH_KEY]).toBe("3")

    // Browser Back to /wiki
    recordNavigation("/wiki", store, { isPopstate: true })
    expect(store.data[NAV_DEPTH_KEY]).toBe("2")
    expect(hasInAppHistory(store)).toBe(true)

    // Browser Back to landing /
    recordNavigation("/", store, { isPopstate: true })
    expect(store.data[NAV_DEPTH_KEY]).toBe("1")
    expect(hasInAppHistory(store)).toBe(false)

    // Browser Forward back to /wiki
    recordNavigation("/wiki", store, { isPopstate: true })
    expect(store.data[NAV_DEPTH_KEY]).toBe("2")
    expect(hasInAppHistory(store)).toBe(true)

    // Pushing /projects truncates the old forward branch (/paper/x)
    recordNavigation("/projects", store)
    expect(store.data[NAV_DEPTH_KEY]).toBe("3")
    recordNavigation("/paper/x", store, { isPopstate: true })
    // Unknown popstate entry resets conservatively so Back never ejects
    expect(hasInAppHistory(store)).toBe(false)
  })
})
