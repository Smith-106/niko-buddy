// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen } from "@testing-library/react"
import {
  BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT,
  isBelowBookOptSidebarBreakpoint,
  requestSidebarExpand,
  subscribeSidebarExpand,
  useIsBelowBookOptSidebarBreakpoint,
} from "./sidebar-breakpoint"

function BreakpointConsumer({ id }: { readonly id: string }) {
  const below = useIsBelowBookOptSidebarBreakpoint()
  return <span data-testid={id}>{below ? "below" : "wide"}</span>
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("sidebar-breakpoint (REV2-059)", () => {
  it("isBelowBookOptSidebarBreakpoint 按 1360px 断点严格判定", () => {
    expect(BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT).toBe(1360)
    expect(isBelowBookOptSidebarBreakpoint(1359)).toBe(true)
    expect(isBelowBookOptSidebarBreakpoint(1360)).toBe(false)
    expect(isBelowBookOptSidebarBreakpoint(Number.NaN)).toBe(false)
    expect(isBelowBookOptSidebarBreakpoint(undefined)).toBe(false)
  })

  it("多组件共享单一 window.resize 监听并在跨断点时响应更新，最后一个卸载后自动解绑", () => {
    const prevInnerWidth = window.innerWidth
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true })
    const addSpy = vi.spyOn(window, "addEventListener")
    const removeSpy = vi.spyOn(window, "removeEventListener")

    try {
      const view = render(
        <>
          <BreakpointConsumer id="consumer-a" />
          <BreakpointConsumer id="consumer-b" />
        </>,
      )

      const resizeAdds = addSpy.mock.calls.filter(([eventName]) => eventName === "resize")
      expect(resizeAdds).toHaveLength(1)
      expect(screen.getByTestId("consumer-a").textContent).toBe("wide")
      expect(screen.getByTestId("consumer-b").textContent).toBe("wide")

      act(() => {
        Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true, writable: true })
        window.dispatchEvent(new Event("resize"))
      })
      expect(screen.getByTestId("consumer-a").textContent).toBe("below")
      expect(screen.getByTestId("consumer-b").textContent).toBe("below")

      act(() => {
        Object.defineProperty(window, "innerWidth", { value: 1360, configurable: true, writable: true })
        window.dispatchEvent(new Event("resize"))
      })
      expect(screen.getByTestId("consumer-a").textContent).toBe("wide")
      expect(screen.getByTestId("consumer-b").textContent).toBe("wide")

      view.unmount()
      const resizeRemoves = removeSpy.mock.calls.filter(([eventName]) => eventName === "resize")
      expect(resizeRemoves).toHaveLength(1)
    } finally {
      Object.defineProperty(window, "innerWidth", { value: prevInnerWidth, configurable: true, writable: true })
    }
  })

  it("subscribeSidebarExpand / requestSidebarExpand 支持多订阅与精确退订", () => {
    const first = vi.fn()
    const second = vi.fn()
    const unsubFirst = subscribeSidebarExpand(first)
    const unsubSecond = subscribeSidebarExpand(second)

    try {
      requestSidebarExpand()
      expect(first).toHaveBeenCalledTimes(1)
      expect(second).toHaveBeenCalledTimes(1)

      unsubFirst()
      requestSidebarExpand()
      expect(first).toHaveBeenCalledTimes(1)
      expect(second).toHaveBeenCalledTimes(2)
    } finally {
      unsubFirst()
      unsubSecond()
    }
  })
})
