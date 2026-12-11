// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen } from "@testing-library/react"
import {
  readVisualThemePalette,
  resetVisualThemePaletteCache,
  useVisualThemePalette,
  type VisualThemePalette,
} from "./visual-theme-palette"

interface ObservedEntry {
  target: Node
  options: MutationObserverInit | undefined
  callback: MutationCallback
  disconnect: ReturnType<typeof vi.fn>
}

describe("visual-theme-palette (REV2-020 caching & singleton observer)", () => {
  const originalMutationObserver = globalThis.MutationObserver
  const originalMatchMedia = window.matchMedia
  const originalGetComputedStyle = window.getComputedStyle
  const originalCreateElement = document.createElement.bind(document)

  let observedInstances: ObservedEntry[] = []
  let mediaMatches = false
  let mediaChangeListeners: Array<() => void> = []

  beforeEach(() => {
    observedInstances = []
    mediaMatches = false
    mediaChangeListeners = []
    document.documentElement.className = ""
    document.documentElement.removeAttribute("data-theme")
    document.documentElement.removeAttribute("style")
    resetVisualThemePaletteCache()

    class MockMutationObserver {
      private readonly cb: MutationCallback
      readonly disconnect = vi.fn()

      constructor(cb: MutationCallback) {
        this.cb = cb
      }

      observe(target: Node, options?: MutationObserverInit) {
        observedInstances.push({
          target,
          options,
          callback: this.cb,
          disconnect: this.disconnect,
        })
      }

      takeRecords(): MutationRecord[] {
        return []
      }
    }

    globalThis.MutationObserver = MockMutationObserver as unknown as typeof MutationObserver
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(prefers-color-scheme: dark)" ? mediaMatches : false,
      media: query,
      onchange: null,
      addEventListener: (_event: string, listener: () => void) => {
        mediaChangeListeners.push(listener)
      },
      removeEventListener: (_event: string, listener: () => void) => {
        mediaChangeListeners = mediaChangeListeners.filter((fn) => fn !== listener)
      },
      addListener: (listener: () => void) => {
        mediaChangeListeners.push(listener)
      },
      removeListener: (listener: () => void) => {
        mediaChangeListeners = mediaChangeListeners.filter((fn) => fn !== listener)
      },
      dispatchEvent: () => true,
    }))
  })

  afterEach(() => {
    cleanup()
    resetVisualThemePaletteCache()
    globalThis.MutationObserver = originalMutationObserver
    window.matchMedia = originalMatchMedia
    window.getComputedStyle = originalGetComputedStyle
    document.createElement = originalCreateElement
    vi.restoreAllMocks()
  })

  function installMockCanvas(colorToRgba: Record<string, [number, number, number, number]>) {
    let createdCanvasCount = 0
    const getContextSpy = vi.fn()
    const getImageDataSpy = vi.fn()
    let currentFill = "rgba(0, 0, 0, 0)"

    const fakeCtx = {
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      get fillStyle() {
        return currentFill
      },
      set fillStyle(val: string) {
        if (val === "rgba(0, 0, 0, 0)" || Object.prototype.hasOwnProperty.call(colorToRgba, val)) {
          currentFill = val
        }
      },
      getImageData: (...args: unknown[]) => {
        getImageDataSpy(...args)
        const rgba = colorToRgba[currentFill] ?? [0, 0, 0, 0]
        return { data: new Uint8ClampedArray(rgba) }
      },
    }

    document.createElement = ((tagName: string, options?: ElementCreationOptions) => {
      const el = originalCreateElement(tagName, options)
      if (tagName.toLowerCase() === "canvas") {
        createdCanvasCount += 1
        Object.defineProperty(el, "getContext", {
          configurable: true,
          value: (type: string, ctxOpts?: CanvasRenderingContext2DSettings) => {
            getContextSpy(type, ctxOpts)
            return type === "2d" ? fakeCtx : null
          },
        })
      }
      return el
    }) as typeof document.createElement

    return {
      getCreatedCanvasCount: () => createdCanvasCount,
      getContextSpy,
      getImageDataSpy,
    }
  }

  function PaletteConsumer({ id, onRender }: { id: string; onRender?: (p: VisualThemePalette) => void }) {
    const palette = useVisualThemePalette()
    onRender?.(palette)
    return (
      <div data-testid={`consumer-${id}`} data-dark={String(palette.isDark)}>
        {palette.primary}
      </div>
    )
  }

  it("shares one singleton MutationObserver across multiple consumers and disconnects when all unmount", () => {
    const { unmount } = render(
      <>
        <PaletteConsumer id="a" />
        <PaletteConsumer id="b" />
        <PaletteConsumer id="c" />
        <PaletteConsumer id="d" />
      </>,
    )

    expect(observedInstances).toHaveLength(1)
    expect(observedInstances[0]?.target).toBe(document.documentElement)
    expect(observedInstances[0]?.options).toEqual({
      attributes: true,
      attributeFilter: ["class", "data-theme"],
    })
    expect(mediaChangeListeners).toHaveLength(1)

    unmount()
    expect(observedInstances[0]?.disconnect).toHaveBeenCalledTimes(1)
    expect(mediaChangeListeners).toHaveLength(0)
  })

  it("does not observe or recompute on style attribute mutations (e.g. font-size edits)", () => {
    const renderSpy = vi.fn()
    const computedStyleSpy = vi.spyOn(window, "getComputedStyle")

    render(<PaletteConsumer id="style-guard" onRender={renderSpy} />)
    const initialRenders = renderSpy.mock.calls.length
    const initialComputedCalls = computedStyleSpy.mock.calls.length

    expect(observedInstances[0]?.options?.attributeFilter).not.toContain("style")

    act(() => {
      document.documentElement.style.setProperty("--editor-font-size", "20px")
      document.documentElement.style.fontSize = "18px"
    })

    expect(renderSpy.mock.calls.length).toBe(initialRenders)
    expect(computedStyleSpy.mock.calls.length).toBe(initialComputedCalls)
  })

  it("reuses one lazy 1x1 willReadFrequently canvas and caches resolved CSS color tokens", () => {
    const canvasMock = installMockCanvas({
      "oklch(0.62 0.16 28)": [168, 68, 50, 255],
      "oklch(0.95 0.02 85)": [250, 246, 238, 255],
    })

    window.getComputedStyle = vi.fn().mockImplementation(
      () =>
        ({
          getPropertyValue: (name: string) => {
            if (name === "--primary") return "oklch(0.62 0.16 28)"
            // 多个令牌共用同一 oklch 色值时也应命中缓存，仅读回 1 次
            if (name === "--card" || name === "--primary-foreground") return "oklch(0.95 0.02 85)"
            return ""
          },
        }) as unknown as CSSStyleDeclaration,
    )

    const p1 = readVisualThemePalette()
    const p2 = readVisualThemePalette()
    expect(p1).toBe(p2)
    expect(p1.primary).toBe("#a84432")
    expect(p1.card).toBe("#faf6ee")
    expect(p1.primaryForeground).toBe("#faf6ee")

    // 只创建 1 个 1×1 Canvas 且传入 { willReadFrequently: true }
    expect(canvasMock.getCreatedCanvasCount()).toBe(1)
    expect(canvasMock.getContextSpy).toHaveBeenCalledTimes(1)
    expect(canvasMock.getContextSpy).toHaveBeenCalledWith("2d", { willReadFrequently: true })
    // 仅 2 个唯一 oklch 令牌，只应执行 2 次 getImageData（后续重复读取 0 次）
    expect(canvasMock.getImageDataSpy).toHaveBeenCalledTimes(2)

    // 即使切换到另一个 class 签名，相同 oklch 令牌仍直接命中色值缓存，不再调用 getImageData
    document.documentElement.classList.add("paper-ink")
    const p3 = readVisualThemePalette()
    expect(p3.primary).toBe("#a84432")
    expect(canvasMock.getCreatedCanvasCount()).toBe(1)
    expect(canvasMock.getImageDataSpy).toHaveBeenCalledTimes(2)
  })

  it("updates all mounted consumers immediately when data-theme or prefers-color-scheme changes", () => {
    const canvasMock = installMockCanvas({
      "oklch(0.62 0.16 28)": [168, 68, 50, 255],
      "oklch(0.70 0.14 28)": [212, 115, 94, 255],
    })

    window.getComputedStyle = vi.fn().mockImplementation(
      () =>
        ({
          getPropertyValue: (name: string) => {
            const dark = document.documentElement.getAttribute("data-theme") === "dark" || mediaMatches
            if (name === "--primary") return dark ? "oklch(0.70 0.14 28)" : "oklch(0.62 0.16 28)"
            return ""
          },
        }) as unknown as CSSStyleDeclaration,
    )

    render(
      <>
        <PaletteConsumer id="one" />
        <PaletteConsumer id="two" />
      </>,
    )

    expect(screen.getByTestId("consumer-one").textContent).toBe("#a84432")
    expect(screen.getByTestId("consumer-one").getAttribute("data-dark")).toBe("false")
    expect(screen.getByTestId("consumer-two").textContent).toBe("#a84432")
    // 挂载阶段两个消费者共享快照，不会双倍 readback
    expect(canvasMock.getImageDataSpy).toHaveBeenCalledTimes(1)

    act(() => {
      document.documentElement.setAttribute("data-theme", "dark")
      const obs = observedInstances[0]
      obs?.callback([], {} as MutationObserver)
    })

    expect(screen.getByTestId("consumer-one").textContent).toBe("#d4735e")
    expect(screen.getByTestId("consumer-one").getAttribute("data-dark")).toBe("true")
    expect(screen.getByTestId("consumer-two").textContent).toBe("#d4735e")
    expect(canvasMock.getImageDataSpy).toHaveBeenCalledTimes(2)

    // 切回浅色后再通过 matchMedia(prefers-color-scheme: dark) 触发变化
    act(() => {
      document.documentElement.removeAttribute("data-theme")
      observedInstances[0]?.callback([], {} as MutationObserver)
    })
    expect(screen.getByTestId("consumer-one").textContent).toBe("#a84432")

    act(() => {
      mediaMatches = true
      for (const listener of [...mediaChangeListeners]) listener()
    })
    expect(screen.getByTestId("consumer-one").textContent).toBe("#d4735e")
  })

  it("reacts to real DOM data-theme mutations while ignoring style mutations", async () => {
    globalThis.MutationObserver = originalMutationObserver
    resetVisualThemePaletteCache()

    const computedStyleSpy = vi.spyOn(window, "getComputedStyle")
    render(<PaletteConsumer id="real-mo" />)

    expect(screen.getByTestId("consumer-real-mo").getAttribute("data-dark")).toBe("false")
    const callsAfterMount = computedStyleSpy.mock.calls.length

    await act(async () => {
      document.documentElement.style.setProperty("--editor-font-size", "22px")
      await Promise.resolve()
    })
    expect(computedStyleSpy.mock.calls.length).toBe(callsAfterMount)

    await act(async () => {
      document.documentElement.setAttribute("data-theme", "dark")
      await Promise.resolve()
    })
    expect(screen.getByTestId("consumer-real-mo").getAttribute("data-dark")).toBe("true")
  })

  it("degrades gracefully without throwing when canvas 2d context is unavailable", () => {
    document.createElement = ((tagName: string, options?: ElementCreationOptions) => {
      const el = originalCreateElement(tagName, options)
      if (tagName.toLowerCase() === "canvas") {
        Object.defineProperty(el, "getContext", {
          configurable: true,
          value: () => null,
        })
      }
      return el
    }) as typeof document.createElement

    window.getComputedStyle = vi.fn().mockImplementation(
      () =>
        ({
          getPropertyValue: (name: string) => (name === "--primary" ? "oklch(0.62 0.16 28)" : ""),
        }) as unknown as CSSStyleDeclaration,
    )

    const palette = readVisualThemePalette()
    expect(palette.isDark).toBe(false)
    expect(palette.primary).toBe("#a84432")
  })

  it("REV2-032: ignores phantom data-theme='midnight' while recognizing dark and deep-blue via theme-utils SSOT", () => {
    resetVisualThemePaletteCache()
    document.documentElement.setAttribute("data-theme", "midnight")
    expect(readVisualThemePalette().isDark).toBe(false)

    document.documentElement.setAttribute("data-theme", "deep-blue")
    expect(readVisualThemePalette().isDark).toBe(true)

    document.documentElement.removeAttribute("data-theme")
    document.documentElement.classList.add("dark")
    expect(readVisualThemePalette().isDark).toBe(true)
  })
})
