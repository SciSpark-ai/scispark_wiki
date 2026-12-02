"use client"

import { useEffect, type RefObject } from "react"

const FOCUSABLE_SELECTOR = "a[href],button,input,select,textarea,summary,[tabindex]"

// Module-level coordination for stacked modals:
// - `modalStack` ensures only the topmost open modal traps Tab/focusin/Escape.
// - `inertLocks` reference-counts elements made inert by modals so closing one
//   modal never strips `inert` while another modal still needs it (and never
//   strips `inert` from elements that were already inert before any modal opened).
// - `scrollLockCount` reference-counts `document.body.style.overflow = "hidden"`.
const modalStack: HTMLElement[] = []
const inertLocks = new WeakMap<HTMLElement, number>()
let scrollLockCount = 0
let savedBodyOverflow = ""

function isFocusableElement(el: HTMLElement): boolean {
  const closedDetails = el.closest("details:not([open])")
  if (closedDetails && !(el.tagName === "SUMMARY" && el.parentElement === closedDetails)) {
    return false
  }
  const isNativeSummary = el.tagName === "SUMMARY" && (el.getAttribute("tabindex") === null || el.tabIndex >= 0)
  if (!isNativeSummary && el.tabIndex < 0) return false
  if (el.matches(":disabled") || el.closest("[hidden],[inert]")) return false
  const style = getComputedStyle(el)
  return style.display !== "none" && style.visibility !== "hidden"
}

/** Contain a modal within the existing layout and restore its surrounding UI. */
export function useModalFocus(ref: RefObject<HTMLElement | null>, open: boolean, close: () => void, fallbackFocus?: () => HTMLElement | null) {
  useEffect(() => {
    const panel = ref.current
    if (!open || !panel) return
    const previous = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null
    modalStack.push(panel)

    const locked: HTMLElement[] = []
    for (let node: HTMLElement | null = panel; node?.parentElement; node = node.parentElement) {
      for (const sibling of node.parentElement.children) {
        if (sibling instanceof HTMLElement && sibling !== node) {
          const existing = inertLocks.get(sibling)
          if (existing !== undefined) {
            inertLocks.set(sibling, existing + 1)
            locked.push(sibling)
          } else if (!sibling.hasAttribute("inert")) {
            inertLocks.set(sibling, 1)
            sibling.setAttribute("inert", "")
            locked.push(sibling)
          }
        }
      }
      if (node.parentElement === document.body) break
    }

    if (scrollLockCount === 0) {
      savedBodyOverflow = document.body.style.overflow
    }
    scrollLockCount += 1
    document.body.style.overflow = "hidden"

    const isTopModal = () => modalStack[modalStack.length - 1] === panel
    const focusable = () => [...panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(isFocusableElement)

    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTopModal()) return
      if (event.key === "Escape") {
        if (event.defaultPrevented || event.isComposing) return
        if (event.target instanceof HTMLInputElement && event.target.type === "search" && event.target.value !== "") {
          // Let the browser / search input clear its query before Escape closes the modal.
          return
        }
        event.preventDefault()
        event.stopPropagation()
        close()
        return
      }
      if (event.key !== "Tab") return
      const items = focusable(), first = items[0], last = items.at(-1)
      if (!first) { event.preventDefault(); panel.focus(); return }
      if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
        event.preventDefault(); last!.focus()
      } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === panel)) {
        event.preventDefault(); first.focus()
      }
    }
    const containFocus = (event: FocusEvent) => {
      if (!isTopModal()) return
      if (event.target instanceof Node && !panel.contains(event.target)) panel.focus()
    }
    document.addEventListener("keydown", onKeyDown)
    document.addEventListener("focusin", containFocus)
    panel.focus()
    return () => {
      document.removeEventListener("keydown", onKeyDown)
      document.removeEventListener("focusin", containFocus)
      const stackIdx = modalStack.lastIndexOf(panel)
      if (stackIdx !== -1) modalStack.splice(stackIdx, 1)

      for (const element of locked) {
        const count = (inertLocks.get(element) ?? 1) - 1
        if (count <= 0) {
          inertLocks.delete(element)
          element.removeAttribute("inert")
        } else {
          inertLocks.set(element, count)
        }
      }

      scrollLockCount = Math.max(0, scrollLockCount - 1)
      if (scrollLockCount === 0) {
        document.body.style.overflow = savedBodyOverflow
      }

      const target = previous?.isConnected ? previous : fallbackFocus?.()
      const remainingTop = modalStack[modalStack.length - 1]
      if (!remainingTop) {
        target?.focus()
      } else if (target && remainingTop.contains(target)) {
        target.focus()
      } else if (!remainingTop.contains(document.activeElement)) {
        remainingTop.focus()
      }
    }
  }, [ref, open, close, fallbackFocus])
}
