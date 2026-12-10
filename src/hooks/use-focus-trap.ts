import { useEffect, useRef, type RefObject } from "react"

export interface UseFocusTrapOptions {
  active: boolean
  restoreFocus?: boolean
  autoFocus?: boolean
  initialFocusRef?: RefObject<HTMLElement | null>
  /** 按下 Escape 且当前弹层位于焦陷阱栈顶时触发（自动拦截冒泡）。 */
  onEscape?: () => void
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'

const activeTrapStack: symbol[] = []

function isElementVisibleForFocus(el: HTMLElement, container: HTMLElement): boolean {
  if (el.hasAttribute("hidden") || el.hasAttribute("inert") || el.getAttribute("aria-hidden") === "true") {
    return false
  }
  const hiddenAncestor = el.closest('[hidden], [inert], [aria-hidden="true"]')
  if (hiddenAncestor && container.contains(hiddenAncestor)) {
    return false
  }
  const closedDetails = el.closest("details:not([open])")
  if (closedDetails && container.contains(closedDetails)) {
    const ownSummary = el.closest("summary")
    if (!ownSummary || ownSummary.parentElement !== closedDetails) {
      return false
    }
  }
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const style = window.getComputedStyle(el)
    if (style.display === "none" || style.visibility === "hidden") {
      return false
    }
  }
  return true
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => isElementVisibleForFocus(el, container),
  )
}

function isTopTrap(token: symbol): boolean {
  return activeTrapStack.length > 0 && activeTrapStack[activeTrapStack.length - 1] === token
}

function isFocusInsideHigherDialog(container: HTMLElement, activeEl: Element | null): boolean {
  if (!activeEl) return false
  const dialogHost = activeEl.closest?.(
    '[data-slot="dialog-content"], [role="dialog"][aria-modal="true"], [role="alertdialog"]',
  )
  return Boolean(dialogHost && !container.contains(dialogHost))
}

/** 为自定义 role="dialog" 弹层提供栈式焦点陷阱、初始聚焦与关闭后焦点归还。 */
export function useFocusTrap(
  containerRef: RefObject<HTMLElement | null>,
  options: UseFocusTrapOptions,
): void {
  const { active, restoreFocus = true, autoFocus = false, initialFocusRef, onEscape } = options
  const initialFocusRefLatest = useRef(initialFocusRef)
  initialFocusRefLatest.current = initialFocusRef
  const onEscapeRef = useRef(onEscape)
  onEscapeRef.current = onEscape

  useEffect(() => {
    if (!active) return
    const token = Symbol("focus-trap")
    activeTrapStack.push(token)
    const previousActive =
      typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null

    const container = containerRef.current
    if (container && autoFocus) {
      const target = initialFocusRefLatest.current?.current
      const isTargetDisabled = Boolean(
        target && "disabled" in target && (target as { disabled?: boolean }).disabled,
      )
      if (target && !isTargetDisabled) {
        target.focus()
      } else {
        const focusables = getFocusableElements(container)
        if (focusables.length > 0) {
          focusables[0].focus()
        } else {
          container.focus()
        }
      }
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        const currentContainer = containerRef.current
        if (
          !e.defaultPrevented &&
          onEscapeRef.current &&
          isTopTrap(token) &&
          (!currentContainer || !isFocusInsideHigherDialog(currentContainer, document.activeElement))
        ) {
          e.preventDefault()
          e.stopPropagation()
          onEscapeRef.current()
        }
        return
      }
      if (e.key !== "Tab" || !isTopTrap(token)) return
      const currentContainer = containerRef.current
      if (!currentContainer) return
      const activeEl = document.activeElement as HTMLElement | null
      if (isFocusInsideHigherDialog(currentContainer, activeEl)) return

      const focusables = getFocusableElements(currentContainer)
      if (focusables.length === 0) {
        e.preventDefault()
        currentContainer.focus()
        return
      }

      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const inside = activeEl ? currentContainer.contains(activeEl) : false

      if (e.shiftKey) {
        if (!inside || activeEl === first || activeEl === currentContainer) {
          e.preventDefault()
          last.focus()
        }
      } else if (!inside || activeEl === last) {
        e.preventDefault()
        first.focus()
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => {
      window.removeEventListener("keydown", handleKeyDown)
      const idx = activeTrapStack.lastIndexOf(token)
      if (idx !== -1) {
        activeTrapStack.splice(idx, 1)
      }
      if (restoreFocus && previousActive && previousActive.isConnected !== false) {
        previousActive.focus?.()
      }
    }
  }, [active, autoFocus, containerRef, restoreFocus])
}
