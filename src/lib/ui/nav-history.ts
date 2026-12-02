/**
 * In-app navigation depth, so a "Back" control can tell the difference
 * between "the user got here by clicking through the app" (go back to
 * wherever that was) and "the user landed here directly" (a bookmark, a
 * pasted link, a fresh tab — there is nothing to go back TO, so fall back
 * to a real href).
 *
 * Why this exists at all: `/paper/[key]`'s back link used to be a hardcoded
 * `/papers`, so arriving from the home feed and clicking back dumped you on
 * Search (Tong, 2026-07-19). The fix is `router.back()`, which needs this
 * guard — calling it with no in-app history either does nothing or leaves
 * the app entirely.
 *
 * `window.history.length` can't answer this: it counts entries from the
 * whole tab session, including pages from other sites, and never resets.
 *
 * Session-scoped (sessionStorage) on purpose: a new tab starts fresh, which
 * is exactly the semantics of "can I go back within this session".
 */

export const NAV_CURRENT_KEY = "scispark:nav-current"
export const NAV_DEPTH_KEY = "scispark:nav-depth"
export const NAV_STACK_KEY = "scispark:nav-stack"
export const NAV_INDEX_KEY = "scispark:nav-index"

const MAX_NAV_STACK = 200

/** Minimal surface of sessionStorage this module needs, so tests can pass a fake. */
export type NavStore = Pick<Storage, "getItem" | "setItem">

interface NavStackState {
  stack: string[]
  index: number
}

let popstateListenerInstalled = false

function defaultStore(): NavStore | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage
  } catch {
    // Storage can throw outright (Safari private mode, blocked third-party
    // contexts). Degrading to null means "no in-app history" — the back
    // control falls back to its href, which is always a valid destination.
    return null
  }
}

function readStackState(store: NavStore): NavStackState | null {
  const rawStack = store.getItem(NAV_STACK_KEY)
  const rawIndex = store.getItem(NAV_INDEX_KEY)
  if (!rawStack || rawIndex === null) return null
  try {
    const parsed: unknown = JSON.parse(rawStack)
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((item): item is string => typeof item === "string")) {
      return null
    }
    const index = Number(rawIndex)
    if (!Number.isInteger(index) || index < 0 || index >= parsed.length) return null
    return { stack: parsed, index }
  } catch {
    return null
  }
}

function writeStackState(store: NavStore, stack: string[], index: number): void {
  let trimmedStack = stack
  let trimmedIndex = index
  if (trimmedStack.length > MAX_NAV_STACK) {
    const overflow = trimmedStack.length - MAX_NAV_STACK
    trimmedStack = trimmedStack.slice(overflow)
    trimmedIndex = Math.max(0, trimmedIndex - overflow)
  }
  store.setItem(NAV_STACK_KEY, JSON.stringify(trimmedStack))
  store.setItem(NAV_INDEX_KEY, String(trimmedIndex))
  store.setItem(NAV_CURRENT_KEY, trimmedStack[trimmedIndex])
  store.setItem(NAV_DEPTH_KEY, String(trimmedIndex + 1))
}

function ensurePopstateListener(): void {
  if (typeof window === "undefined" || popstateListenerInstalled) return
  popstateListenerInstalled = true
  window.addEventListener("popstate", () => {
    const store = defaultStore()
    if (!store) return
    try {
      if (store.getItem(NAV_STACK_KEY) === null && store.getItem(NAV_CURRENT_KEY) === null) return
    } catch {
      return
    }
    recordNavigation(window.location.pathname + window.location.search, store, { isPopstate: true })
  })
}

/**
 * Records a navigation to `url`. **Idempotent per URL**: re-recording the
 * URL already stored as current is a no-op, so React StrictMode's
 * double-invoked effects (dev only) and post-back syncs can't inflate the
 * depth and make a landing page look like it has in-app history behind it.
 */
export function recordNavigation(
  url: string,
  store: NavStore | null = defaultStore(),
  options?: { isPopstate?: boolean },
): void {
  if (!store) return
  if (typeof window !== "undefined" && store === defaultStore()) {
    ensurePopstateListener()
  }
  try {
    const state = readStackState(store)
    if (state) {
      if (state.stack[state.index] === url) return
      if (options?.isPopstate) {
        // Browser Back: prefer the nearest matching earlier entry so going back
        // to the landing page moves index back to 0 (no in-app history behind it).
        for (let i = state.index - 1; i >= 0; i--) {
          if (state.stack[i] === url) {
            writeStackState(store, state.stack, i)
            return
          }
        }
        // Browser Forward: advance cursor to the nearest matching later entry.
        for (let i = state.index + 1; i < state.stack.length; i++) {
          if (state.stack[i] === url) {
            writeStackState(store, state.stack, i)
            return
          }
        }
        // Unknown popstate destination — reset conservatively so Back never ejects.
        writeStackState(store, [url], 0)
        return
      }
      const nextStack = state.stack.slice(0, state.index + 1)
      nextStack.push(url)
      writeStackState(store, nextStack, nextStack.length - 1)
      return
    }

    const rawCurrent = store.getItem(NAV_CURRENT_KEY)
    const rawDepth = Number(store.getItem(NAV_DEPTH_KEY) ?? "0")
    const validDepth = Number.isFinite(rawDepth) && rawDepth >= 1 ? Math.floor(rawDepth) : 0
    if (rawCurrent === url && validDepth >= 1) {
      if (validDepth === 1) writeStackState(store, [url], 0)
      return
    }
    if (options?.isPopstate) {
      writeStackState(store, [url], 0)
      return
    }
    if (rawCurrent && validDepth >= 1) {
      writeStackState(store, [rawCurrent, url], 1)
      return
    }
    writeStackState(store, [url], 0)
  } catch {
    // Quota/security errors are not worth breaking navigation over.
  }
}

/**
 * Steps the recorded in-app history cursor back by one entry before invoking
 * `router.back()`. Keeps `hasInAppHistory()` accurate immediately (including on
 * double-clicks and after landing back on the first in-app page).
 */
export function recordBackNavigation(store: NavStore | null = defaultStore()): boolean {
  if (!store) return false
  try {
    const state = readStackState(store)
    if (state) {
      if (state.index <= 0) return false
      writeStackState(store, state.stack, state.index - 1)
      return true
    }
    const rawDepth = Number(store.getItem(NAV_DEPTH_KEY) ?? "0")
    if (!Number.isFinite(rawDepth) || rawDepth <= 1) return false
    store.setItem(NAV_DEPTH_KEY, String(Math.floor(rawDepth) - 1))
    return true
  } catch {
    return false
  }
}

/**
 * True when there is an actual in-app entry behind the current page in this
 * session's navigation stack, so `router.back()` will stay inside SciSpark.
 */
export function hasInAppHistory(store: NavStore | null = defaultStore()): boolean {
  if (!store) return false
  try {
    const state = readStackState(store)
    if (state) return state.index > 0
    const depth = Number(store.getItem(NAV_DEPTH_KEY) ?? "0")
    return Number.isFinite(depth) && depth > 1
  } catch {
    return false
  }
}

/** Direct workflow links fall back to their actual conversation or saved Runs. */
export function workflowHistoryHref(sessionId?: string): string {
  return sessionId ? `/chat/${encodeURIComponent(sessionId)}` : "/history?tab=runs"
}
