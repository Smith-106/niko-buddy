// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowLeft, Copy, Minus, Square, X, Type, Search, Expand, Shrink, Menu } from "lucide-react"
import { useWikiStore } from "@/stores/wiki-store"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { isTauri } from "@/lib/platform"
import { saveUiFontSizeScale } from "@/lib/project-store"
import { logger, toErrorMessage } from "@/lib/utils"
import { ThemePickerPopover } from "./theme-picker-popover"
import { NAV_ITEMS } from "./nav-items"

function resolveBreadcrumbTitle(
  activeView: string,
  selectedFile: string | null,
  t: (key: string) => string,
): string | null {
  if (activeView === "wiki" || activeView === "sources") {
    if (selectedFile) {
      const base = selectedFile.replace(/\\/g, "/").split("/").pop() ?? ""
      const stem = base.replace(/\.md$/i, "").trim()
      if (stem) return stem
    }
  }
  const navItem = NAV_ITEMS.find((entry) => entry.view === activeView)
  if (navItem) return t(navItem.labelKey)
  return null
}

function TitleBarQuickActions() {
  const { t } = useTranslation()
  const uiFontSizeScale = useWikiStore((s) => s.uiFontSizeScale)
  const setUiFontSizeScale = useWikiStore((s) => s.setUiFontSizeScale)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setActiveSettingsCategory = useWikiStore((s) => s.setActiveSettingsCategory)
  // 写作专注模式：顶栏常驻开关，显眼但不打扰；AppLayout 据此隐藏两侧边栏。
  const focusMode = useWikiStore((s) => s.focusMode)
  const setFocusMode = useWikiStore((s) => s.setFocusMode)

  const bumpFont = (delta: number) => {
    const next = Math.max(0.85, Math.min(1.3, Math.round((uiFontSizeScale + delta) * 100) / 100))
    setUiFontSizeScale(next)
    void Promise.resolve(saveUiFontSizeScale(next)).catch((err: unknown) => {
      logger.warn("TitleBar", "saveUiFontSizeScale failed", {
        scale: next,
        error: toErrorMessage(err),
      })
    })
  }

  return (
    <div className="flex shrink-0 items-center gap-1">
      <button
        type="button"
        onClick={() => setFocusMode(!focusMode)}
        data-testid="focus-mode-toggle"
        aria-pressed={focusMode ?? false}
        title={`${t(focusMode ? "layout.focusMode.exit" : "layout.focusMode.enter")} (${t("layout.focusMode.shortcut")})`}
        aria-label={t(focusMode ? "layout.focusMode.exit" : "layout.focusMode.enter")}
        className={`soft-button flex h-7 shrink-0 items-center gap-1.5 rounded-xl px-2 text-xs hover:bg-accent/60 hover:text-foreground ${
          focusMode ? "bg-accent text-foreground" : "text-muted-foreground"
        }`}
      >
        {focusMode ? <Shrink className="h-3.5 w-3.5" /> : <Expand className="h-3.5 w-3.5" />}
        <span className="hidden lg:inline">{t("layout.focusMode.label")}</span>
      </button>
      <ThemePickerPopover variant="icon" />
      <div className="hidden items-center gap-1 md:flex">
        <button
          type="button"
          onClick={() => bumpFont(-0.05)}
          disabled={uiFontSizeScale <= 0.85}
          className="soft-button flex h-7 w-7 items-center justify-center rounded-xl text-muted-foreground hover:bg-accent/60 hover:text-foreground"
          title={t("titleBar.decreaseFont")}
          aria-label={t("titleBar.decreaseFont")}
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
          title={t("titleBar.increaseFont")}
          aria-label={t("titleBar.increaseFont")}
        >
          <Type className="h-3.5 w-3.5" />
          <span className="text-xs">＋</span>
        </button>
      </div>
    </div>
  )
}

function resolveMaximizeActionLabel(rawToggleLabel: string, maximized: boolean): string {
  const parts = rawToggleLabel.split("/").map((part) => part.trim()).filter(Boolean)
  if (parts.length >= 2) {
    return maximized ? parts[1] : parts[0]
  }
  return rawToggleLabel
}

function WindowControlButtons() {
  const { t } = useTranslation()
  const [maximized, setMaximized] = useState(false)

  useEffect(() => {
    if (!isTauri()) return
    let cancelled = false
    let unlistenResize: (() => void) | null = null

    const syncMaximized = async () => {
      try {
        const w = getCurrentWindow()
        if (typeof w.isMaximized !== "function") return
        const next = Boolean(await w.isMaximized())
        if (!cancelled) setMaximized(next)
      } catch (err) {
        logger.warn("TitleBar", "isMaximized query failed", { error: toErrorMessage(err) })
      }
    }

    void syncMaximized()
    try {
      const w = getCurrentWindow()
      if (typeof w.onResized === "function") {
        void Promise.resolve(w.onResized(() => { void syncMaximized() }))
          .then((unlisten) => {
            if (cancelled) unlisten()
            else unlistenResize = unlisten
          })
          .catch((err: unknown) => {
            logger.warn("TitleBar", "onResized subscribe failed", { error: toErrorMessage(err) })
          })
      }
    } catch (err) {
      logger.warn("TitleBar", "getCurrentWindow onResized failed", { error: toErrorMessage(err) })
    }

    return () => {
      cancelled = true
      unlistenResize?.()
    }
  }, [])

  const win = async (op: "min" | "max" | "close") => {
    if (!isTauri()) return
    try {
      const w = getCurrentWindow()
      if (op === "min") await w.minimize()
      else if (op === "max") {
        await w.toggleMaximize()
        if (typeof w.isMaximized === "function") {
          setMaximized(Boolean(await w.isMaximized()))
        } else {
          setMaximized((prev) => !prev)
        }
      } else await w.close()
    } catch (err) {
      logger.warn("TitleBar", "window control failed", { op, error: toErrorMessage(err) })
    }
  }

  const maximizeLabel = resolveMaximizeActionLabel(
    t("titleBar.toggleMaximize"),
    maximized,
  )

  return (
    <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
      <button
        type="button"
        onClick={() => win("min")}
        className="soft-button flex h-7 w-7 items-center justify-center rounded-xl text-muted-foreground hover:bg-accent/60 hover:text-foreground sm:w-9"
        title={t("titleBar.minimize")}
        aria-label={t("titleBar.minimize")}
      >
        <Minus className="h-4 w-4" />
      </button>
      <button
        type="button"
        data-testid="titlebar-maximize-btn"
        aria-pressed={maximized}
        onClick={() => win("max")}
        className="soft-button flex h-7 w-7 items-center justify-center rounded-xl text-muted-foreground hover:bg-accent/60 hover:text-foreground sm:w-9"
        title={maximizeLabel}
        aria-label={maximizeLabel}
      >
        {maximized ? <Copy className="h-3.5 w-3.5" aria-hidden="true" /> : <Square className="h-3.5 w-3.5" aria-hidden="true" />}
      </button>
      <button
        type="button"
        onClick={() => win("close")}
        className="soft-button flex h-7 w-7 items-center justify-center rounded-xl text-muted-foreground hover:bg-destructive/80 hover:text-destructive-foreground sm:w-9"
        title={t("common.close")}
        aria-label={t("common.close")}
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
  const activeView = useWikiStore((s) => s?.activeView ?? "wiki")
  const selectedFile = useWikiStore((s) => s?.selectedFile ?? null)
  const returnContext = useWikiStore((s) => s?.returnContext ?? null)
  const setActiveView = useWikiStore((s) => s?.setActiveView)
  const returnToOrigin = useWikiStore((s) => s?.returnToOrigin)
  const focusMode = useWikiStore((s) => Boolean(s?.focusMode))
  const isMac = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || "")
  const breadcrumbLabel = project ? resolveBreadcrumbTitle(activeView, selectedFile, t) : null
  const showReturnPill = Boolean(returnContext && returnContext.view !== activeView && returnToOrigin)

  return (
    <header
      data-testid="title-bar"
      // 无边框窗口（tauri.conf.json decorations:false）下，整条顶栏是拖拽区：
      // Tauri 的 drag.js 只对 data-tauri-drag-region 生效，bare 值仅自身可拖，
      // "deep" 让整个子树可拖；BUTTON/A/INPUT 等可点元素会自动阻断拖拽，
      // 双击该区域由 Tauri 内置处理为最大化/还原。
      data-tauri-drag-region="deep"
      className={`flex h-10 shrink-0 items-center justify-between gap-1.5 overflow-hidden border-b px-2 transition-colors duration-200 sm:gap-2 sm:px-3 ${
        focusMode ? "border-border/40 bg-background/85" : "bg-muted/40"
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
          <nav
            aria-label={t("titleBar.breadcrumbAria")}
            data-testid="titlebar-breadcrumb"
            className="hidden min-w-0 items-center gap-1 overflow-hidden md:flex"
          >
            <span aria-hidden="true" className="shrink-0 text-xs text-muted-foreground">·</span>
            <button
              type="button"
              data-testid="titlebar-workbench-btn"
              onClick={() => setActiveView?.("workbench")}
              title={t("titleBar.openWorkbench")}
              className="soft-button inline-flex h-6 max-w-[160px] items-center truncate rounded-lg px-2 text-xs text-muted-foreground hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {project.name}
            </button>
            {breadcrumbLabel && (
              <>
                <span aria-hidden="true" className="shrink-0 text-xs text-muted-foreground/70">/</span>
                <span className="max-w-[180px] truncate text-xs text-foreground/85" title={breadcrumbLabel}>
                  {breadcrumbLabel}
                </span>
              </>
            )}
          </nav>
        )}
        {showReturnPill && (
          <button
            type="button"
            data-testid="titlebar-return-pill"
            onClick={() => returnToOrigin?.()}
            className="soft-button hidden h-6 shrink-0 items-center gap-1 rounded-full border border-border/70 bg-card/85 px-2 text-xs text-foreground hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:inline-flex"
          >
            <ArrowLeft className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span className="max-w-[120px] truncate">
              {returnContext?.label
                ? t("titleBar.returnToLabel", { label: returnContext.label })
                : t("titleBar.returnToOrigin")}
            </span>
          </button>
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
        title={t("commandPalette.hint")}
        className="soft-button flex h-7 shrink-0 items-center gap-2 rounded-xl border border-border/70 px-2 text-muted-foreground hover:bg-accent/60 hover:text-foreground lg:px-2.5"
      >
        <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="sr-only text-xs lg:not-sr-only">{t("commandPalette.placeholder")}</span>
        <kbd className="hidden shrink-0 rounded border border-border px-1 text-xs lg:inline">{isMac ? "⌘ K" : "Ctrl K"}</kbd>
      </button>
      <div className="hidden flex-1 sm:block" />
      {/* 中：主题 / 专注 / 字号快捷入口 */}
      <TitleBarQuickActions />
      {/* 右：窗口控制（仅非 macOS 桌面端；macOS 使用原生 titleBarStyle: Overlay 交通灯按钮） */}
      {isTauri() && !isMac && <WindowControlButtons />}
    </header>
  )
}
