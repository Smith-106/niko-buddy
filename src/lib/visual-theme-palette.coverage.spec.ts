// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * visual-theme-palette.ts 全分支与边界行为覆盖单测：
 * - 色值解析（hex、rgba 半透明、透明无效色、Canvas 异常降级、LRU 缓存淘汰）
 * - 调色板签名缓存淘汰、SSR 回退与无变更去重通知
 * - escapeHtml、pickContrastTextColor（3/6 位 hex、rgb/rgba、非法色值、WCAG 对比度）
 * - canRenderCanvasCharts（环境探测、UA 守卫、缓存命中、失败降级）
 * - MutationObserver + 现代/旧版 matchMedia 订阅与清理生命周期
 */

import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen } from "@testing-library/react"
import {
  canRenderCanvasCharts,
  escapeHtml,
  pickContrastTextColor,
  readVisualThemePalette,
  resetVisualThemePaletteCache,
  useVisualThemePalette,
  type VisualThemePalette,
} from "./visual-theme-palette"

interface CapturedObserver {
  callback: MutationCallback
  disconnect: ReturnType<typeof vi.fn>
}

describe("visual-theme-palette.coverage", () => {
  const originalMutationObserver = globalThis.MutationObserver
  const originalMatchMedia = window.matchMedia
  const originalGetComputedStyle = window.getComputedStyle
  const originalCreateElement = document.createElement.bind(document)
  const originalUserAgentDescriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, "userAgent")

  let observers: CapturedObserver[] = []

  beforeEach(() => {
    observers = []
    document.documentElement.className = ""
    document.documentElement.removeAttribute("data-theme")
    resetVisualThemePaletteCache()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    cleanup()
    resetVisualThemePaletteCache()
    globalThis.MutationObserver = originalMutationObserver
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    })
    window.getComputedStyle = originalGetComputedStyle
    document.createElement = originalCreateElement
    if (originalUserAgentDescriptor) {
      Object.defineProperty(Navigator.prototype, "userAgent", originalUserAgentDescriptor)
    }
    vi.restoreAllMocks()
  })

  function installCanvasMock(
    resolveRgba: (fill: string) => [number, number, number, number] | "throw",
    options?: { throwOnGetContext?: boolean; omitGetImageData?: boolean; returnNullCtx?: boolean },
  ) {
    let currentFill = "rgba(0, 0, 0, 0)"
    const fakeCtx: Record<string, unknown> = {
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      get fillStyle() {
        return currentFill
      },
      set fillStyle(val: string) {
        currentFill = val
      },
    }
    if (!options?.omitGetImageData) {
      fakeCtx.getImageData = () => {
        const res = resolveRgba(currentFill)
        if (res === "throw") {
          throw new Error("canvas readback tainted")
        }
        return { data: new Uint8ClampedArray(res) }
      }
    }

    document.createElement = ((tagName: string, createOpts?: ElementCreationOptions) => {
      const el = originalCreateElement(tagName, createOpts)
      if (tagName.toLowerCase() === "canvas") {
        Object.defineProperty(el, "getContext", {
          configurable: true,
          value: () => {
            if (options?.throwOnGetContext) throw new Error("2d context blocked")
            if (options?.returnNullCtx) return null
            return fakeCtx
          },
        })
      }
      return el
    }) as typeof document.createElement
  }

  function installMockMutationObserver() {
    class FakeMutationObserver {
      private readonly cb: MutationCallback
      readonly disconnect = vi.fn()
      constructor(cb: MutationCallback) {
        this.cb = cb
      }
      observe() {
        observers.push({ callback: this.cb, disconnect: this.disconnect })
      }
      takeRecords(): MutationRecord[] {
        return []
      }
    }
    globalThis.MutationObserver = FakeMutationObserver as unknown as typeof MutationObserver
  }

  it("escapes all HTML special characters and leaves safe text untouched", () => {
    expect(escapeHtml(`<div class="a" data-x='b'>&</div>`)).toBe(
      "&lt;div class=&quot;a&quot; data-x=&#39;b&#39;&gt;&amp;&lt;/div&gt;",
    )
    expect(escapeHtml("纯中文与ABC123")).toBe("纯中文与ABC123")
  })

  it("selects WCAG highest-contrast foreground color across 3/6 hex, rgb/rgba, and invalid fallbacks", () => {
    // 亮背景选深色文字，暗背景选浅色文字
    expect(pickContrastTextColor("#fff")).toBe("#1c1917")
    expect(pickContrastTextColor("#000")).toBe("#faf6ee")
    expect(pickContrastTextColor("#faf6ee")).toBe("#1c1917")
    expect(pickContrastTextColor("#050505")).toBe("#faf6ee")
    expect(pickContrastTextColor("rgb(245, 240, 230)")).toBe("#1c1917")
    expect(pickContrastTextColor("rgba(10, 12, 14, 0.9)")).toBe("#faf6ee")
    // 无效填充色回退 lightText
    expect(pickContrastTextColor("not-a-valid-color", "#eeeeee", "#111111")).toBe("#eeeeee")
    // lightText / darkText 不可解析时使用内置默认 RGB 参与比较
    expect(pickContrastTextColor("#ffffff", "invalid-light", "invalid-dark")).toBe("invalid-dark")
    expect(pickContrastTextColor("#000000", "invalid-light", "invalid-dark")).toBe("invalid-light")
  })

  it("handles hex shortcuts, transparent/translucent/opaque canvas colors, errors, and bounded LRU eviction", () => {
    installCanvasMock((fill) => {
      if (fill === "invalid-color") return [0, 0, 0, 0]
      if (fill === "translucent-color") return [12, 34, 56, 128]
      if (fill === "boom-color") return "throw"
      if (fill.startsWith("dyn-")) {
        const num = Number(fill.slice(4))
        return [num % 256, (num * 3) % 256, (num * 7) % 256, 255]
      }
      return [168, 68, 50, 255]
    })

    let primaryRaw = "#abc"
    let cardRaw = "#123456"
    let accentRaw = "translucent-color"
    let infoRaw = "invalid-color"
    let warningRaw = "boom-color"
    window.getComputedStyle = vi.fn().mockImplementation(
      () =>
        ({
          getPropertyValue: (name: string) => {
            if (name === "--primary") return primaryRaw
            if (name === "--card") return cardRaw
            if (name === "--accent") return accentRaw
            if (name === "--info-foreground") return infoRaw
            if (name === "--warning-foreground") return warningRaw
            return ""
          },
        }) as unknown as CSSStyleDeclaration,
    )

    const p1 = readVisualThemePalette()
    expect(p1.primary).toBe("#abc")
    expect(p1.card).toBe("#123456")
    expect(p1.accent).toBe("rgba(12, 34, 56, 0.502)")
    expect(p1.info).toBe("#2f6496") // 透明像素回退 LIGHT_FALLBACK.info
    expect(p1.warning).toBe("#b4711d") // getImageData 异常回退

    // 换主题签名后再次读到缓存中的 null（invalid-color），直接返回 fallback
    document.documentElement.setAttribute("data-theme", "paper-ink")
    const p2 = readVisualThemePalette()
    expect(p2.info).toBe("#2f6496")

    // 连续写入 >256 个不同色值触发 resolvedColorCache 淘汰 + >16 个签名触发 paletteBySignature 淘汰
    accentRaw = ""
    infoRaw = ""
    warningRaw = ""
    for (let i = 0; i < 262; i += 1) {
      primaryRaw = `dyn-${i}`
      document.documentElement.className = `sig-${i}`
      const p = readVisualThemePalette()
      expect(p.primary.startsWith("#")).toBe(true)
    }
  })

  it("handles missing canvas getImageData, getContext throwing, missing matchMedia, and SSR window/document undefined", () => {
    // getContext 抛错
    installCanvasMock(() => [0, 0, 0, 255], { throwOnGetContext: true })
    window.getComputedStyle = vi.fn().mockImplementation(
      () =>
        ({
          getPropertyValue: (name: string) => (name === "--primary" ? "oklch(0.6 0.1 20)" : ""),
        }) as unknown as CSSStyleDeclaration,
    )
    expect(readVisualThemePalette().primary).toBe("#a84432")

    // ctx 缺少 getImageData
    resetVisualThemePaletteCache()
    installCanvasMock(() => [0, 0, 0, 255], { omitGetImageData: true })
    expect(readVisualThemePalette().primary).toBe("#a84432")

    // matchMedia 不存在时签名回退 prefersDark=false
    resetVisualThemePaletteCache()
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: undefined })
    expect(readVisualThemePalette().isDark).toBe(false)

    // window 为 undefined 时直接返回 LIGHT_FALLBACK
    vi.stubGlobal("window", undefined)
    try {
      expect(readVisualThemePalette().isDark).toBe(false)
      expect(canRenderCanvasCharts()).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("probes canRenderCanvasCharts across jsdom UA, missing ResizeObserver, success cache, null ctx, and throw", () => {
    // 无 ResizeObserver -> 命中环境变量守卫 false
    vi.stubGlobal("ResizeObserver", undefined)
    expect(canRenderCanvasCharts()).toBe(false)

    // 有 ResizeObserver 但保持 jsdom 默认 UA -> 命中 /jsdom/i UA 守卫返回 false
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    )
    expect(canRenderCanvasCharts()).toBe(false)

    // 模拟真实 Chromium UA + 正常 2D ctx -> true 且缓存
    Object.defineProperty(Navigator.prototype, "userAgent", {
      configurable: true,
      get: () => "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36",
    })
    installCanvasMock(() => [0, 0, 0, 255])
    expect(canRenderCanvasCharts()).toBe(true)
    expect(canRenderCanvasCharts()).toBe(true) // 命中 cachedCanvasChartSupport

    // 重置缓存 + getContext 返回 null -> false
    resetVisualThemePaletteCache()
    installCanvasMock(() => [0, 0, 0, 255], { returnNullCtx: true })
    expect(canRenderCanvasCharts()).toBe(false)

    // 重置缓存 + getContext 抛错 -> false
    resetVisualThemePaletteCache()
    installCanvasMock(() => [0, 0, 0, 255], { throwOnGetContext: true })
    expect(canRenderCanvasCharts()).toBe(false)
  })

  it("supports SSR snapshot, legacy matchMedia addListener/removeListener, no-op notifications, and cache reset while subscribed", () => {
    function Consumer({ onRender }: { onRender?: (p: VisualThemePalette) => void }) {
      const palette = useVisualThemePalette()
      onRender?.(palette)
      return createElement("div", { "data-testid": "palette-val" }, `${palette.isDark}:${palette.primary}`)
    }

    // SSR 走 getServerVisualThemePalette
    const markup = renderToStaticMarkup(createElement(Consumer))
    expect(markup).toContain("false:#a84432")

    // 旧版 matchMedia（仅 addListener / removeListener）
    installMockMutationObserver()
    const legacyListeners: Array<() => void> = []
    const addListener = vi.fn((fn: () => void) => {
      legacyListeners.push(fn)
    })
    const removeListener = vi.fn((fn: () => void) => {
      const idx = legacyListeners.indexOf(fn)
      if (idx >= 0) legacyListeners.splice(idx, 1)
    })
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addListener,
      removeListener,
    })) as unknown as typeof window.matchMedia

    const onRender = vi.fn()
    const { unmount } = render(createElement(Consumer, { onRender }))
    expect(addListener).toHaveBeenCalledTimes(1)
    const rendersAfterMount = onRender.mock.calls.length

    // 签名改变但计算出的调色板各字段全等 -> 不通知 listener，不触发重渲染
    act(() => {
      document.documentElement.classList.add("unrelated-class")
      observers[0]?.callback([], {} as MutationObserver)
    })
    expect(onRender).toHaveBeenCalledTimes(rendersAfterMount)

    // 订阅中调用 resetVisualThemePaletteCache（paletteListeners.size > 0 不拆解 observer）
    resetVisualThemePaletteCache()
    expect(observers[0]?.disconnect).not.toHaveBeenCalled()

    // 切换到 dark 后触发旧版 matchMedia 回调 -> 通知消费者更新
    act(() => {
      document.documentElement.setAttribute("data-theme", "dark")
      for (const fn of [...legacyListeners]) fn()
    })
    expect(screen.getByTestId("palette-val").textContent).toContain("true:")

    unmount()
    expect(removeListener).toHaveBeenCalledTimes(1)
    expect(observers[0]?.disconnect).toHaveBeenCalledTimes(1)

    // 现代 matchMedia（addEventListener / removeEventListener）订阅与解绑
    const modernListeners: Array<() => void> = []
    const addEventListener = vi.fn((_ev: string, fn: () => void) => {
      modernListeners.push(fn)
    })
    const removeEventListener = vi.fn((_ev: string, fn: () => void) => {
      const idx = modernListeners.indexOf(fn)
      if (idx >= 0) modernListeners.splice(idx, 1)
    })
    let prefersDark = false
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: prefersDark,
      media: query,
      addEventListener,
      removeEventListener,
    })) as unknown as typeof window.matchMedia

    document.documentElement.removeAttribute("data-theme")
    resetVisualThemePaletteCache()
    const rModern = render(createElement(Consumer))
    expect(addEventListener).toHaveBeenCalledTimes(1)
    act(() => {
      prefersDark = true
      document.documentElement.setAttribute("data-theme", "dark")
      for (const fn of [...modernListeners]) fn()
    })
    expect(screen.getByTestId("palette-val").textContent).toContain("true:")
    rModern.unmount()
    expect(removeEventListener).toHaveBeenCalledTimes(1)

    // matchMedia 返回 null 时安全跳过绑定
    window.matchMedia = vi.fn().mockReturnValue(null) as unknown as typeof window.matchMedia
    const r2 = render(createElement(Consumer))
    r2.unmount()
  })
})
