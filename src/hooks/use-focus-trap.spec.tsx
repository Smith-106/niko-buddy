// @vitest-environment jsdom
import { useRef } from "react"
import { afterEach, describe, expect, it } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"
import { useFocusTrap } from "./use-focus-trap"

function TrapFixture({
  active = true,
  autoFocus = true,
  restoreFocus = true,
  empty = false,
  useInitialRef = false,
}: {
  active?: boolean
  autoFocus?: boolean
  restoreFocus?: boolean
  empty?: boolean
  useInitialRef?: boolean
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const secondRef = useRef<HTMLButtonElement | null>(null)
  useFocusTrap(ref, {
    active,
    autoFocus,
    restoreFocus,
    initialFocusRef: useInitialRef ? secondRef : undefined,
  })

  if (!active) return null
  return (
    <div ref={ref} tabIndex={-1} role="dialog" data-testid="trap-dialog">
      {!empty && (
        <>
          <button type="button">First</button>
          <button type="button" ref={secondRef}>Second</button>
        </>
      )}
    </div>
  )
}

describe("useFocusTrap", () => {
  afterEach(() => {
    cleanup()
  })

  it("wraps Tab / Shift+Tab inside dialog and restores focus on unmount", () => {
    const outside = document.createElement("button")
    outside.textContent = "Outside"
    document.body.appendChild(outside)
    outside.focus()

    const { unmount } = render(<TrapFixture />)
    const first = screen.getByText("First")
    const second = screen.getByText("Second")
    expect(document.activeElement).toBe(first)

    second.focus()
    fireEvent.keyDown(window, { key: "Tab" })
    expect(document.activeElement).toBe(first)

    fireEvent.keyDown(window, { key: "Tab", shiftKey: true })
    expect(document.activeElement).toBe(second)

    // Non-Tab key is ignored; outside focus on active trap pulls focus back in.
    fireEvent.keyDown(window, { key: "Enter" })
    outside.focus()
    fireEvent.keyDown(window, { key: "Tab" })
    expect(document.activeElement).toBe(first)

    unmount()
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })

  it("focuses initialFocusRef or container when empty, respects higher Base UI dialogs and stacked traps", () => {
    render(<TrapFixture useInitialRef />)
    expect(document.activeElement).toBe(screen.getByText("Second"))

    cleanup()
    const { rerender } = render(<TrapFixture empty />)
    const dialog = screen.getByTestId("trap-dialog")
    expect(document.activeElement).toBe(dialog)
    fireEvent.keyDown(window, { key: "Tab" })
    expect(document.activeElement).toBe(dialog)

    // Nested higher Base UI dialog slot yields focus handling.
    const portal = document.createElement("div")
    portal.setAttribute("data-slot", "dialog-content")
    const portalBtn = document.createElement("button")
    portal.appendChild(portalBtn)
    document.body.appendChild(portal)
    portalBtn.focus()
    fireEvent.keyDown(window, { key: "Tab" })
    expect(document.activeElement).toBe(portalBtn)
    portal.remove()

    rerender(<TrapFixture active={false} restoreFocus={false} />)
  })

  it("filters out hidden, inert, aria-hidden, closed details, and CSS-hidden elements from Tab cycle", () => {
    function HiddenFixture() {
      const ref = useRef<HTMLDivElement | null>(null)
      useFocusTrap(ref, { active: true, autoFocus: true })
      return (
        <div ref={ref} tabIndex={-1} role="dialog">
          <button type="button" hidden>SelfHidden</button>
          <div aria-hidden="true">
            <button type="button">AncestorAriaHidden</button>
          </div>
          <details>
            <summary>DetailsSummary</summary>
            <button type="button">InsideClosedDetails</button>
          </details>
          <button type="button" style={{ display: "none" }}>DisplayNone</button>
          <button type="button" style={{ visibility: "hidden" }}>VisibilityHidden</button>
          <button type="button">VisibleEnd</button>
        </div>
      )
    }

    render(<HiddenFixture />)
    const summary = screen.getByText("DetailsSummary")
    const visibleEnd = screen.getByText("VisibleEnd")
    expect(document.activeElement).toBe(summary)

    visibleEnd.focus()
    fireEvent.keyDown(window, { key: "Tab" })
    expect(document.activeElement).toBe(summary)
  })
})
