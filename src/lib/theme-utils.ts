/**
 * 主题工具函数：规范主题目录、统一提交、检测系统主题、应用主题、监听系统主题变化
 */

import {
  THEME_CATALOG,
  commitThemeChange as commitThemeChangeBase,
  type AppTheme,
  type CommitThemeChangeDeps,
  type EffectiveThemeMode,
  type ThemeCatalogEntry,
  type ThemeMode,
} from "./theme-catalog"

export {
  THEME_CATALOG,
  type AppTheme,
  type CommitThemeChangeDeps,
  type EffectiveThemeMode,
  type ThemeCatalogEntry,
  type ThemeMode,
}

const VALID_EFFECTIVE_THEMES: ReadonlySet<string> = new Set<EffectiveThemeMode>([
  "light",
  "dark",
  "deep-blue",
  "eye-care",
  "paper-ink",
])

/**
 * 统一提交主题切换（默认接入 `applyTheme` 与 `saveTheme`，支持 `deps` 注入以便单测隔离）。
 */
export function commitThemeChange(theme: ThemeMode, deps: CommitThemeChangeDeps = {}): void {
  commitThemeChangeBase(theme, {
    ...deps,
    applyTheme: deps.applyTheme ?? applyTheme,
  })
}

/**
 * 解析包含 system 在内的实际生效主题。
 */
export function resolveEffectiveTheme(theme: ThemeMode): EffectiveThemeMode {
  return theme === "system" ? getSystemTheme() : theme
}

/**
 * 判断主题（解析 system 后）是否为深色表面（dark 或 deep-blue）。
 */
export function isDarkEffectiveTheme(theme: ThemeMode): boolean {
  const effective = resolveEffectiveTheme(theme)
  return effective === "dark" || effective === "deep-blue"
}

/**
 * 从当前 documentElement 类名或合法 `data-theme` 属性读取已应用的实际主题（无 DOM 环境或未知主题回退 light）。
 */
export function readEffectiveThemeFromDocument(): EffectiveThemeMode {
  if (typeof document === "undefined") return "light"
  const root = document.documentElement
  const cl = root.classList
  if (cl.contains("dark")) return "dark"
  if (cl.contains("deep-blue")) return "deep-blue"
  if (cl.contains("paper-ink")) return "paper-ink"
  if (cl.contains("eye-care")) return "eye-care"
  const dataTheme = root.getAttribute("data-theme")
  if (dataTheme && VALID_EFFECTIVE_THEMES.has(dataTheme)) {
    return dataTheme as EffectiveThemeMode
  }
  return "light"
}

/**
 * 检测系统是否为深色模式
 */
export function isSystemDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia("(prefers-color-scheme: dark)").matches
}

/**
 * 获取系统当前对应的实际主题（light 或 dark）
 */
export function getSystemTheme(): "light" | "dark" {
  return isSystemDark() ? "dark" : "light"
}

/**
 * 应用主题到 documentElement
 */
export function applyTheme(theme: ThemeMode): void {
  if (typeof document === "undefined") return

  const html = document.documentElement
  html.classList.remove("dark", "deep-blue", "eye-care", "paper-ink")

  let actualTheme = theme
  if (theme === "system") {
    actualTheme = getSystemTheme()
  }

  if (actualTheme === "dark") {
    html.classList.add("dark")
  } else if (actualTheme === "deep-blue") {
    html.classList.add("deep-blue")
  } else if (actualTheme === "eye-care") {
    html.classList.add("eye-care")
  } else if (actualTheme === "paper-ink") {
    html.classList.add("paper-ink")
  }
}

/**
 * 监听系统主题变化，当主题为system模式时自动切换
 * 返回一个取消监听的函数
 */
export function watchSystemTheme(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {}

  const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)")
  const handler = () => onChange()

  if (mediaQuery.addEventListener) {
    mediaQuery.addEventListener("change", handler)
    return () => mediaQuery.removeEventListener("change", handler)
  } else {
    // 兼容旧浏览器
    mediaQuery.addListener(handler)
    return () => mediaQuery.removeListener(handler)
  }
}
