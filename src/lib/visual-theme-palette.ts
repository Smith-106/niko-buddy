// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 主题感知可视化调色板：把 CSS 语义令牌转为 Canvas/ECharts 与 React Flow 均可稳定消费的 RGB/Hex 色值，
 * 并监听根节点 `class` / `data-theme` 变更，确保 6 套主题（含宣纸水墨与暗色）对比度清晰自然。
 */

import { useEffect, useState } from "react"
import { logger, toErrorMessage } from "@/lib/utils"

export interface VisualThemePalette {
  readonly isDark: boolean
  readonly foreground: string
  readonly mutedForeground: string
  readonly primary: string
  readonly primaryForeground: string
  readonly card: string
  readonly border: string
  readonly accent: string
  readonly info: string
  readonly success: string
  readonly warning: string
  readonly destructive: string
}

const LIGHT_FALLBACK: VisualThemePalette = {
  isDark: false,
  foreground: "#2c241b",
  mutedForeground: "#6b6156",
  primary: "#a84432",
  primaryForeground: "#faf6ee",
  card: "#faf6ee",
  border: "#ddd3c2",
  accent: "#efe6d5",
  info: "#2f6496",
  success: "#2d7a4f",
  warning: "#b4711d",
  destructive: "#b83b32",
}

const DARK_FALLBACK: VisualThemePalette = {
  isDark: true,
  foreground: "#e8e3d9",
  mutedForeground: "#9e9689",
  primary: "#d4735e",
  primaryForeground: "#1c1917",
  card: "#201e1b",
  border: "#38332d",
  accent: "#2d2924",
  info: "#72a8df",
  success: "#4ba672",
  warning: "#d89c3d",
  destructive: "#e05c53",
}

function colorToCanvasString(raw: string, fallback: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(trimmed)) return trimmed
  if (typeof document === "undefined") return fallback
  try {
    const canvas = document.createElement("canvas")
    canvas.width = 1
    canvas.height = 1
    const ctx = canvas.getContext("2d")
    if (!ctx || typeof ctx.getImageData !== "function") return fallback
    ctx.clearRect(0, 0, 1, 1)
    // 先置为全透明，防止无效 CSS 色值被静默忽略后沿用默认的纯黑 #000000
    ctx.fillStyle = "rgba(0, 0, 0, 0)"
    ctx.fillStyle = trimmed
    ctx.fillRect(0, 0, 1, 1)
    const data = ctx.getImageData(0, 0, 1, 1).data
    if (data[3] === 0) return fallback
    if (data[3] < 255) {
      const alpha = Number((data[3] / 255).toFixed(3))
      return `rgba(${data[0]}, ${data[1]}, ${data[2]}, ${alpha})`
    }
    const hex = (n: number) => n.toString(16).padStart(2, "0")
    return `#${hex(data[0])}${hex(data[1])}${hex(data[2])}`
  } catch (err) {
    logger.warn("visual-theme-palette", "canvas color resolve fallback", {
      raw: trimmed,
      error: toErrorMessage(err),
    })
    return fallback
  }
}

function readTokenColor(
  styles: CSSStyleDeclaration,
  varName: string,
  fallback: string,
): string {
  const raw = styles.getPropertyValue(varName).trim()
  if (!raw) return fallback
  return colorToCanvasString(raw, fallback)
}

function isSamePalette(a: VisualThemePalette, b: VisualThemePalette): boolean {
  return (
    a.isDark === b.isDark &&
    a.foreground === b.foreground &&
    a.mutedForeground === b.mutedForeground &&
    a.primary === b.primary &&
    a.primaryForeground === b.primaryForeground &&
    a.card === b.card &&
    a.border === b.border &&
    a.accent === b.accent &&
    a.info === b.info &&
    a.success === b.success &&
    a.warning === b.warning &&
    a.destructive === b.destructive
  )
}

export function readVisualThemePalette(): VisualThemePalette {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return LIGHT_FALLBACK
  }
  const root = document.documentElement
  const isDark =
    root.classList.contains("dark") ||
    root.classList.contains("deep-blue") ||
    root.getAttribute("data-theme") === "dark" ||
    root.getAttribute("data-theme") === "midnight" ||
    root.getAttribute("data-theme") === "deep-blue"
  const fb = isDark ? DARK_FALLBACK : LIGHT_FALLBACK
  const styles = window.getComputedStyle(root)

  return {
    isDark,
    foreground: readTokenColor(styles, "--foreground", fb.foreground),
    mutedForeground: readTokenColor(styles, "--muted-foreground", fb.mutedForeground),
    primary: readTokenColor(styles, "--primary", fb.primary),
    primaryForeground: readTokenColor(styles, "--primary-foreground", fb.primaryForeground),
    card: readTokenColor(styles, "--card", fb.card),
    border: readTokenColor(styles, "--border", fb.border),
    accent: readTokenColor(styles, "--accent", fb.accent),
    info: readTokenColor(styles, "--info-foreground", fb.info),
    success: readTokenColor(styles, "--success-foreground", fb.success),
    warning: readTokenColor(styles, "--warning-foreground", fb.warning),
    destructive: readTokenColor(styles, "--destructive", fb.destructive),
  }
}

const HTML_ESCAPE_MAP: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}

/** 纯函数：转义动态文本中的 HTML 特殊字符，防止 ECharts HTML tooltip 注入或 DOM 破坏。 */
export function escapeHtml(raw: string): string {
  return raw.replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch)
}

function parseRgbChannels(color: string): [number, number, number] | null {
  const hex = color.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)
  if (hex) {
    const raw = hex[1]
    if (raw.length === 3) {
      return [
        Number.parseInt(raw[0] + raw[0], 16),
        Number.parseInt(raw[1] + raw[1], 16),
        Number.parseInt(raw[2] + raw[2], 16),
      ]
    }
    return [
      Number.parseInt(raw.slice(0, 2), 16),
      Number.parseInt(raw.slice(2, 4), 16),
      Number.parseInt(raw.slice(4, 6), 16),
    ]
  }
  const rgba = color.trim().match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i)
  if (rgba) {
    return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3])]
  }
  return null
}

function relativeLuminance(rgb: [number, number, number]): number {
  const toLinear = (c: number) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * toLinear(rgb[0]) + 0.7152 * toLinear(rgb[1]) + 0.0722 * toLinear(rgb[2])
}

/** 根据 WCAG 对比度比值选择最高对比度前景文字色，确保全部 6 套主题清晰可读。 */
export function pickContrastTextColor(
  fillColor: string,
  lightText = "#faf6ee",
  darkText = "#1c1917",
): string {
  const fillRgb = parseRgbChannels(fillColor)
  if (!fillRgb) return lightText
  const fillLum = relativeLuminance(fillRgb)
  const lightLum = relativeLuminance(parseRgbChannels(lightText) ?? [250, 246, 238])
  const darkLum = relativeLuminance(parseRgbChannels(darkText) ?? [28, 25, 23])
  const contrastWithLight = (Math.max(fillLum, lightLum) + 0.05) / (Math.min(fillLum, lightLum) + 0.05)
  const contrastWithDark = (Math.max(fillLum, darkLum) + 0.05) / (Math.min(fillLum, darkLum) + 0.05)
  return contrastWithDark >= contrastWithLight ? darkText : lightText
}

let cachedCanvasChartSupport: boolean | null = null

/**
 * 运行时检测当前宿主是否支持 2D Canvas 渲染（供 ECharts 懒加载门控）：
 * - SSR / Node / jsdom（即使测试通过 setupDomGlobals 注入 ResizeObserver）均安全返回 false，走语义降级条图；
 * - 真实浏览器 / Tauri WebView2 返回 true 并缓存结果，零重复探针开销。
 */
export function canRenderCanvasCharts(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined" || typeof ResizeObserver === "undefined") {
    return false
  }
  if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) {
    return false
  }
  if (cachedCanvasChartSupport !== null) return cachedCanvasChartSupport
  try {
    const canvas = document.createElement("canvas")
    cachedCanvasChartSupport = Boolean(canvas.getContext?.("2d"))
  } catch (err) {
    logger.warn("visual-theme-palette", "canvas 2d capability probe failed", {
      error: toErrorMessage(err),
    })
    cachedCanvasChartSupport = false
  }
  return cachedCanvasChartSupport
}

export function useVisualThemePalette(): VisualThemePalette {
  const [palette, setPalette] = useState<VisualThemePalette>(() => readVisualThemePalette())

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return
    const sync = () => {
      const next = readVisualThemePalette()
      setPalette((prev) => (isSamePalette(prev, next) ? prev : next))
    }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "style"],
    })
    return () => observer.disconnect()
  }, [])

  return palette
}
