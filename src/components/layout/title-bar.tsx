// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useTranslation } from "react-i18next"
import { Sun, Moon, Monitor, Eye, ArrowLeftRight, Minus, Square, X, Type, Search, Expand, Shrink, Menu } from "lucide-react"
import { useWikiStore } from "@/stores/wiki-store"
import { saveTheme } from "@/lib/project-store"
import { applyTheme, type ThemeMode } from "@/lib/theme-utils"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { isTauri } from "@/lib/platform"

const THEME_ORDER: ThemeMode[] = ["system", "light", "dark", "deep-blue", "eye-care"]

function renderThemeIcon(theme: ThemeMode) {
  switch (theme) {
    case "light": return <Sun className="h-4 w-4" />
    case "dark": return <Moon className="h-4 w-4" />
    case "deep-blue": return <Monitor className="h-4 w-4" />
    case "eye-care": return <Eye className="h-4 w-4" />
    default: return <ArrowLeftRight className="h-4 w-4" />
  }
}

function TitleBarQuickActions() {
  const { t } = useTranslation()
  const theme = useWikiStore((s) => s.theme)
  const setTheme = useWikiStore((s) => s.setTheme)
  const uiFontSizeScale = useWikiStore((s) => s.uiFontSizeScale)
  const setUiFontSizeScale = useWikiStore((s) => s.setUiFontSizeScale)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setActiveSettingsCategory = useWikiStore((s) => s.setActiveSettingsCategory)
  // 写作专注模式：顶栏常驻开关，显眼但不打扰；AppLayout 据此隐藏两侧边栏。
  const focusMode = useWikiStore((s) => s.focusMode)
  const setFocusMode = useWikiStore((s) => s.setFocusMode)

  const cycleTheme = () => {
    const next = THEME_ORDER[(THEME_ORDER.indexOf(theme) + 1) % THEME_ORDER.length]
    setTheme(next)
    saveTheme(next)
    applyTheme(next)
  }

  const bumpFont = (delta: number) => {
    const next = Math.round((uiFontSizeScale + delta) * 100) / 100
    setUiFontSizeScale(next)
  }

  return (
    <div className="flex shrink-0 items-center gap-1">
      <button
        type="button"
        onClick={() => setFocusMode(!focusMode)}
        data-testid="focus-mode-toggle"
        aria-pressed={focusMode ?? false}
        title={`${t(focusMode ? "layout.focusMode.exit" : "layout.focusMode.enter", { defaultValue: focusMode ? "退出专注模式" : "进入专注模式" })} (${t("layout.focusMode.shortcut", { defaultValue: "Ctrl+\\" })})`}
        aria-label={t(focusMode ? "layout.focusMode.exit" : "layout.focusMode.enter", { defaultValue: focusMode ? "退出专注模式" : "进入专注模式" })}
        className={`soft-button flex h-7 shrink-0 items-center gap-1.5 rounded-xl px-2 text-xs hover:bg-accent/60 hover:text-foreground ${
          focusMode ? "bg-accent text-foreground" : "text-muted-foreground"
        }`}
      >
        {focusMode ? <Shrink className="h-3.5 w-3.5" /> : <Expand className="h-3.5 w-3.5" />}
        <span className="hidden lg:inline">{t("layout.focusMode.label", { defaultValue: "专注" })}</span>
      </button>
      <button
        type="button"
        onClick={cycleTheme}
        className="soft-button flex h-7 w-7 items-center justify-center rounded-xl text-muted-foreground hover:bg-accent/60 hover:text-foreground"
        title={t("theme.switch")}
        aria-label={t("theme.switch")}
      >
        {renderThemeIcon(theme)}
      </button>
      <div className="hidden items-center gap-1 md:flex">
        <button
          type="button"
          onClick={() => bumpFont(-0.05)}
          disabled={uiFontSizeScale <= 0.85}
          className="soft-button flex h-7 w-7 items-center justify-center rounded-xl text-muted-foreground hover:bg-accent/60 hover:text-foreground"
          title={t("titleBar.decreaseFont", { defaultValue: "减小字号" })}
          aria-label={t("titleBar.decreaseFont", { defaultValue: "减小字号" })}
        >
          <Type className="h-3.5 w-3.5" />
          <span className="text-xs">−</span>
        </button>
        <button
          type="button"
          onClick={() => {
            setActiveSettingsCategory("interface")
            setActiveView("settings")
          }}
          className="soft-button flex h-7 items-center rounded-xl px-2 text-xs tabular-nums text-muted-foreground hover:bg-accent/60 hover:text-foreground"
          title={t("settings.sections.interface.fontSize")}
        >
          <span className="sr-only">{t("settings.sections.interface.fontSize")} </span>
          <span>{Math.round(uiFontSizeScale * 100)}%</span>
        </button>
        <button
          type="button"
          onClick={() => bumpFont(0.05)}
          disabled={uiFontSizeScale >= 1.3}
          className="soft-button flex h-7 w-7 items-center justify-center rounded-xl text-muted-foreground hover:bg-accent/60 hover:text-foreground"
          title={t("titleBar.increaseFont", { defaultValue: "增大字号" })}
          aria-label={t("titleBar.increaseFont", { defaultValue: "增大字号" })}
        >
          <Type className="h-3.5 w-3.5" />
          <span className="text-xs">＋</span>
        </button>
      </div>
    </div>
  )
}

function WindowControlButtons() {
  const { t } = useTranslation()
  const win = async (op: "min" | "max" | "close") => {
    if (!isTauri()) return
    try {
      const w = getCurrentWindow()
      if (op === "min") await w.minimize()
      else if (op === "max") await w.toggleMaximize()
      else await w.close()
    } catch {
      /* 窗口控制失败静默：不阻塞顶栏其余功能 */
    }
  }

  return (
    <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
      <button
        type="button"
        onClick={() => win("min")}
        className="soft-button flex h-7 w-7 items-center justify-center rounded-xl text-muted-foreground hover:bg-accent/60 hover:text-foreground sm:w-9"
        title={t("titleBar.minimize", { defaultValue: "最小化" })}
        aria-label={t("titleBar.minimize", { defaultValue: "最小化" })}
      >
        <Minus className="h-4 w-4" />
      </button>
      <button
        type="button"
        onClick={() => win("max")}
        className="soft-button flex h-7 w-7 items-center justify-center rounded-xl text-muted-foreground hover:bg-accent/60 hover:text-foreground sm:w-9"
        title={t("titleBar.toggleMaximize", { defaultValue: "最大化/还原" })}
        aria-label={t("titleBar.toggleMaximize", { defaultValue: "最大化/还原" })}
      >
        <Square className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        onClick={() => win("close")}
        className="soft-button flex h-7 w-7 items-center justify-center rounded-xl text-muted-foreground hover:bg-destructive/80 hover:text-destructive-foreground sm:w-9"
        title={t("common.close", { defaultValue: "关闭" })}
        aria-label={t("common.close", { defaultValue: "关闭" })}
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  )
}

/**
 * 应用顶栏：logo+项目名（左）· 主题/字号快捷入口（中）· 窗口控制（右，仅 Tauri）。
 * 收纳 icon-sidebar 底部操作组的高频项，缓解窄栏拥挤；原底部按钮保留（不删入口）。
 */
export function TitleBar({
  onOpenCommandPalette,
  onToggleMobileNav,
  mobileNavOpen = false,
}: {
  onOpenCommandPalette?: () => void
  onToggleMobileNav?: () => void
  mobileNavOpen?: boolean
} = {}) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const focusMode = useWikiStore((s) => Boolean(s?.focusMode))
  const isMac = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || "")

  return (
    <header
      data-testid="title-bar"
      // 无边框窗口（tauri.conf.json decorations:false）下，整条顶栏是拖拽区：
      // Tauri 的 drag.js 只对 data-tauri-drag-region 生效，bare 值仅自身可拖，
      // "deep" 让整个子树可拖；BUTTON/A/INPUT 等可点元素会自动阻断拖拽，
      // 双击该区域由 Tauri 内置处理为最大化/还原。
      data-tauri-drag-region="deep"
      className={`flex h-10 shrink-0 items-center justify-between gap-1.5 overflow-hidden border-b bg-muted/40 px-2 transition-opacity duration-200 sm:gap-2 sm:px-3 ${
        focusMode ? "opacity-65 hover:opacity-100 focus-within:opacity-100" : ""
      }`}
    >
      {/* 左：窄屏导航按钮 + 应用名 + 项目名 */}
      <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
        {onToggleMobileNav && (
          <button
            type="button"
            onClick={onToggleMobileNav}
            data-testid="mobile-nav-toggle"
            aria-expanded={mobileNavOpen}
            aria-label={t("titleBar.toggleNav")}
            title={t("titleBar.toggleNav")}
            className="soft-button flex h-7 w-7 shrink-0 items-center justify-center rounded-xl text-muted-foreground hover:bg-accent/60 hover:text-foreground md:hidden"
          >
            <Menu className="h-4 w-4" />
          </button>
        )}
        <span className="shrink-0 whitespace-nowrap text-sm font-semibold">Niko Buddy</span>
        {project && (
          <>
            <span aria-hidden="true" className="hidden shrink-0 text-xs text-muted-foreground md:inline">·</span>
            <span className="hidden truncate text-xs text-muted-foreground md:inline" title={project.name}>
              {project.name}
            </span>
          </>
        )}
      </div>
      <div className="hidden flex-1 sm:block" />
      {/* 中：命令面板入口（findings-1 F-12）——鼠标用户可见、不只靠快捷键。
          标题栏中央原本是一个空 `<div className="flex-1" />` 空槽。
          点击等价于 Ctrl/⌘+K；由 AppLayout 注入打开命令。 */}
      <button
        type="button"
        onClick={() => onOpenCommandPalette?.()}
        data-testid="command-palette-trigger"
        title={t("commandPalette.hint", { defaultValue: "Ctrl/⌘+K 打开命令面板" })}
        className="soft-button flex h-7 shrink-0 items-center gap-2 rounded-xl border border-border/70 px-2 text-muted-foreground hover:bg-accent/60 hover:text-foreground lg:px-2.5"
      >
        <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="sr-only text-xs lg:not-sr-only">{t("commandPalette.placeholder", { defaultValue: "搜索章节与功能" })}</span>
        <kbd className="hidden shrink-0 rounded border border-border px-1 text-xs lg:inline">{isMac ? "⌘ K" : "Ctrl K"}</kbd>
      </button>
      <div className="hidden flex-1 sm:block" />
      {/* 中：主题 / 专注 / 字号快捷入口 */}
      <TitleBarQuickActions />
      {/* 右：窗口控制（仅桌面端） */}
      {isTauri() && <WindowControlButtons />}
    </header>
  )
}
