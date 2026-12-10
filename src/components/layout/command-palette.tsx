// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Compass, CornerDownLeft, FileText, Palette, Search, SlidersHorizontal, Zap } from "lucide-react"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { isImeComposing } from "@/lib/keyboard-utils"
import { saveTheme } from "@/lib/project-store"
import { applyTheme, type ThemeMode } from "@/lib/theme-utils"
import { SETTINGS_NAV_GROUPS, SETTINGS_SEARCH_ALIASES } from "@/components/settings/settings-nav-config"
import { useMainControlRuntimeStore } from "@/stores/main-control-runtime-store"
import { useWikiStore, type SettingsCategoryId } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import {
  NAV_EXPERIENCE_MODE_EVENT,
  NAV_EXPERIENCE_MODE_KEY,
  NAV_ITEMS,
  SEARCH_NAV_ITEM,
  readNavExperienceMode,
  writeNavExperienceMode,
  type NavExperienceMode,
  type NavItem,
  type NavView,
} from "./nav-items"

/**
 * 命令面板（Ctrl/⌘+K）。
 *
 * 背景（findings-1 F-12 / findings-4 ROI #1，2026-10-16）：导航一栏 15 项 + 底部 6 项，
 * 全部视图与章节只能靠鼠标在侧栏里找；键盘用户没有任何「直接跳转」通道，新用户也不知道
 * 「章节库」叫什么。参考对标（lore-weave ⌘P / ⌘⇧P、novelWriter 的命令面板）一致采用
 * 「一个输入框直达任意目标」。
 *
 * 设计要点：
 * - 键盘优先：↑/↓ 选择、Enter 执行、Esc 关闭（Esc 由共享 Dialog 处理）。
 * - 鼠标可达：标题栏中央有可见入口（标题栏「搜索…」按钮），不只是隐藏快捷键。
 * - 纯展示层：只调用既有的 setActiveView / setSelectedFile，不新增真源、不触碰 Draft-first。
 * - 数据源同侧栏：NAV_ITEMS 与 icon-sidebar 共用（见 ./nav-items.ts），章节来自只读 fileTree。
 */

interface CommandPaletteProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

type PaletteEntryKind = "action" | "view" | "setting" | "theme" | "chapter"

interface PaletteEntry {
  id: string
  label: string
  hint: string
  keywords: string
  kind: PaletteEntryKind
  shortcut?: string
  run: () => void
}

const SETTINGS_CATEGORY_LABEL_KEYS: Record<SettingsCategoryId, string> = {
  llm: "settings.categories.llm",
  rerank: "settings.categories.rerank",
  embedding: "settings.categories.embedding",
  network: "settings.categories.network",
  interface: "settings.categories.interface",
  novel: "settings.categories.novel",
  "usage-guide": "settings.categories.usageGuide",
  "skill-library": "settings.categories.skillLibrary",
  mcp: "settings.categories.mcp",
  "external-control": "settings.categories.externalControl",
  multimodal: "settings.categories.multimodal",
  "web-search": "settings.categories.webSearch",
  output: "settings.categories.output",
  maintenance: "settings.categories.maintenance",
  "data-management": "settings.categories.dataManagement",
  feedback: "settings.categories.feedback",
  "contact-support": "settings.categories.contactSupport",
  changelog: "settings.categories.changelog",
}

const PALETTE_THEMES: ReadonlyArray<{ mode: ThemeMode; labelKey: string; fallback: string; aliases: string }> = [
  { mode: "paper-ink", labelKey: "commandPalette.themePaperInk", fallback: "主题：书卷宣纸", aliases: "theme paper ink editorial scroll cinnabar 书卷 宣纸 水墨 印泥" },
  { mode: "system", labelKey: "commandPalette.themeSystem", fallback: "主题：跟随系统", aliases: "theme system auto 跟随系统 自动主题" },
  { mode: "light", labelKey: "commandPalette.themeLight", fallback: "主题：浅色模式", aliases: "theme light day 浅色 明亮 白色" },
  { mode: "dark", labelKey: "commandPalette.themeDark", fallback: "主题：深色模式", aliases: "theme dark night 深色 暗色 夜间" },
  { mode: "deep-blue", labelKey: "commandPalette.themeDeepBlue", fallback: "主题：深蓝护眼", aliases: "theme deep blue eye 深蓝 护眼" },
  { mode: "eye-care", labelKey: "commandPalette.themeEyeCare", fallback: "主题：暖纸护眼", aliases: "theme eye care warm paper sepia 暖纸 护眼" },
]

function renderEntryIcon(kind: PaletteEntryKind) {
  switch (kind) {
    case "action": return <Zap className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
    case "view": return <Compass className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    case "setting": return <SlidersHorizontal className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    case "theme": return <Palette className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    case "chapter": return <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
  }
}

/** 关键视图的双语检索别名补充，确保中英文自然词均可一步命中。 */
const NAV_EXTRA_KEYWORDS: Partial<Record<NavView, string>> = {
  worldLibrary: "世界蓝图 世界样本库 世界观 五层蓝图 world blueprint worldLibrary",
  knowledgeLibrary: "资产库 知识资料库 知识库 素材库 asset library knowledge library knowledgeLibrary",
  marketRadar: "市场雷达 题材雷达 热点趋势 公开榜单 market radar marketRadar",
}

function isChapterFile(node: FileNode): boolean {
  return !node.is_dir && /\.md$/i.test(node.name) && node.path.replace(/\\/g, "/").includes("/wiki/chapters/")
}

function collectChapterEntries(nodes: FileNode[]): { path: string; title: string }[] {
  const out: { path: string; title: string }[] = []
  const walk = (list: FileNode[]) => {
    for (const node of list) {
      if (node.is_dir) {
        if (node.children) walk(node.children)
        continue
      }
      if (!isChapterFile(node)) continue
      out.push({ path: node.path, title: node.name.replace(/\.md$/i, "") })
    }
  }
  walk(nodes)
  return out
}

/** 归一化匹配：忽略大小写、空白与常见分隔符，让「第12章」也能命中「chapter-012.md」。 */
function normalizeQuery(value: string): string {
  return value.toLowerCase().replace(/[\s\-_/\\()[\]，。、]/g, "")
}

/**
 * 提取章节号并拼入中英文检索别名，兑现「第12章」命中「chapter-012.md」。
 */
export function buildChapterKeywords(title: string, path: string): string {
  const normalizedPath = path.replace(/\\/g, "/")
  const baseName = normalizedPath.split("/").pop()?.replace(/\.md$/i, "") ?? ""
  const candidate = `${title} ${baseName}`
  const match =
    candidate.match(/(?:^|[^\da-z])(?:chapter|ch)[\s_-]*0*(\d+)/i)
    ?? candidate.match(/第\s*0*(\d+)\s*[章节回]/)
    ?? baseName.match(/^0*(\d+)(?:[^\d]|$)/)
  if (!match?.[1]) return path
  const n = Number.parseInt(match[1], 10)
  if (!Number.isSafeInteger(n) || n <= 0) return path
  const pad3 = String(n).padStart(3, "0")
  return `第${n}章 第${pad3}章 chapter${n} ch${n} ${path}`
}

const EMPTY_FILE_TREE: FileNode[] = []
const EMPTY_ENTRIES: PaletteEntry[] = []

function useNavExperienceModeState(open: boolean) {
  const [navMode, setNavMode] = useState<NavExperienceMode>(() => readNavExperienceMode())
  const navModeRef = useRef(navMode)
  useEffect(() => {
    navModeRef.current = navMode
  }, [navMode])
  useEffect(() => {
    if (!open) return undefined
    setNavMode(readNavExperienceMode())
    if (typeof window === "undefined") return undefined
    const handleModeEvent = (event: Event) => {
      const detail = (event as CustomEvent<NavExperienceMode | undefined>).detail
      setNavMode(detail === "advanced" || detail === "writer" ? detail : readNavExperienceMode())
    }
    const handleStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === NAV_EXPERIENCE_MODE_KEY) {
        setNavMode(readNavExperienceMode())
      }
    }
    window.addEventListener(NAV_EXPERIENCE_MODE_EVENT, handleModeEvent)
    window.addEventListener("storage", handleStorage)
    return () => {
      window.removeEventListener(NAV_EXPERIENCE_MODE_EVENT, handleModeEvent)
      window.removeEventListener("storage", handleStorage)
    }
  }, [open])
  const toggleNavMode = useCallback(() => {
    const next = writeNavExperienceMode(navModeRef.current === "writer" ? "advanced" : "writer")
    navModeRef.current = next
    setNavMode(next)
  }, [])
  return [navMode, toggleNavMode] as const
}

type PaletteTranslateFn = ReturnType<typeof useTranslation>["t"]

function buildSettingAndThemeEntries(params: {
  t: PaletteTranslateFn
  setActiveView: (view: NavView | "search" | "settings") => void
  setActiveSettingsCategory?: (category: SettingsCategoryId) => void
  setTheme?: (theme: ThemeMode) => void
}): PaletteEntry[] {
  const { t, setActiveView, setActiveSettingsCategory, setTheme } = params
  const kindSetting = t("commandPalette.kindSetting", { defaultValue: "设置" })
  const kindTheme = t("commandPalette.kindTheme", { defaultValue: "主题" })
  const settingEntries: PaletteEntry[] = SETTINGS_NAV_GROUPS.flatMap((group) =>
    group.categories.map((categoryId) => {
      const labelKey = SETTINGS_CATEGORY_LABEL_KEYS[categoryId]
      const catLabel = t(labelKey)
      return {
        id: `setting:${categoryId}`,
        label: `${t("novel.nav.settings")} · ${catLabel}`,
        hint: kindSetting,
        kind: "setting" as const,
        keywords: `setting ${categoryId} ${catLabel} ${t(labelKey, { lng: "en" })} ${SETTINGS_SEARCH_ALIASES[categoryId]}`,
        run: () => {
          setActiveSettingsCategory?.(categoryId)
          setActiveView("settings")
        },
      }
    }),
  )
  const themeEntries: PaletteEntry[] = PALETTE_THEMES.map((item) => ({
    id: `theme:${item.mode}`,
    label: t(item.labelKey, { defaultValue: item.fallback }),
    hint: kindTheme,
    kind: "theme",
    keywords: `${item.mode} ${item.aliases} ${t(item.labelKey, { lng: "en", defaultValue: item.fallback })}`,
    run: () => {
      setTheme?.(item.mode)
      saveTheme(item.mode)
      applyTheme(item.mode)
    },
  }))
  return [...settingEntries, ...themeEntries]
}

function buildPaletteEntries(params: {
  t: PaletteTranslateFn
  isMac: boolean
  focusMode: boolean
  navMode: NavExperienceMode
  fileTree: FileNode[] | null | undefined
  setActiveView: (view: NavView | "search" | "settings") => void
  setActiveSettingsCategory?: (category: SettingsCategoryId) => void
  setSelectedFile: (path: string | null) => void
  setFocusMode: (focus: boolean) => void
  setTheme?: (theme: ThemeMode) => void
  toggleNavMode: () => void
}): {
  defaultEntries: PaletteEntry[]
  allEntries: PaletteEntry[]
} {
  const {
    t, isMac, focusMode, navMode, fileTree,
    setActiveView, setActiveSettingsCategory, setSelectedFile, setFocusMode, setTheme, toggleNavMode,
  } = params
  const mod = isMac ? "⌘" : "Ctrl+"
  const kindAction = t("commandPalette.kindAction", { defaultValue: "操作" })
  const kindView = t("commandPalette.kindView", { defaultValue: "视图" })
  const kindChapter = t("commandPalette.kindChapter", { defaultValue: "章节" })

  const actionEntries: PaletteEntry[] = [
    {
      id: "action:focus-mode",
      label: t(focusMode ? "layout.focusMode.exit" : "layout.focusMode.enter"),
      hint: kindAction,
      kind: "action",
      shortcut: `${mod}\\`,
      keywords: `focus zen ${t("layout.focusMode.label")} ${t("layout.focusMode.enter")} ${t("layout.focusMode.exit")}`,
      run: () => setFocusMode(!focusMode),
    },
    {
      id: "action:launch-campaign",
      label: t("commandPalette.launchCampaign", { defaultValue: "启动长程战役" }),
      hint: kindAction,
      kind: "action",
      keywords: `campaign batch cruise 长程战役 批量写作 自主战役 自动写章 ${t("commandPalette.launchCampaign", { defaultValue: "启动长程战役" })} ${t("commandPalette.launchCampaign", { lng: "en", defaultValue: "Launch Autonomous Campaign" })}`,
      run: () => {
        useMainControlRuntimeStore.getState().requestLaunchDialog("campaign")
        setActiveView("mainControl")
      },
    },
    {
      id: "action:launch-incubator",
      label: t("commandPalette.launchIncubator", { defaultValue: "冷启动孵化新书" }),
      hint: kindAction,
      kind: "action",
      keywords: `incubator coldstart bootstrap 冷启动 孵化新书 一键开书 自动孵化 ${t("commandPalette.launchIncubator", { defaultValue: "冷启动孵化新书" })} ${t("commandPalette.launchIncubator", { lng: "en", defaultValue: "Launch Novel Incubator" })}`,
      run: () => {
        useMainControlRuntimeStore.getState().requestLaunchDialog("incubator")
        setActiveView("mainControl")
      },
    },
    {
      id: "action:toggle-nav-mode",
      label: navMode === "writer" ? t("novel.nav.switchToAdvanced") : t("novel.nav.switchToWriter"),
      hint: kindAction,
      kind: "action",
      keywords: `writer advanced expert mode nav 作家模式 高级模式 专家模式 精简视图 核心视图 ${t("novel.nav.writerMode")} ${t("novel.nav.advancedMode")} ${t("novel.nav.switchToAdvanced")} ${t("novel.nav.switchToWriter")}`,
      run: toggleNavMode,
    },
    {
      id: "action:toggle-chat",
      label: t("commandPalette.toggleChat", { defaultValue: "展开 / 收起 AI 对话栏" }),
      hint: kindAction,
      kind: "action",
      shortcut: `${mod}J`,
      keywords: "chat ai panel dock 对话 聊天 助手 侧栏",
      run: () => {
        const state = useWikiStore.getState()
        if (state.focusMode) {
          window.dispatchEvent(new CustomEvent("niko-toggle-ai-chat"))
        } else {
          state.setChatExpanded?.(!state.chatExpanded)
        }
      },
    },
  ]

  const navEntries: PaletteEntry[] = [
    ...NAV_ITEMS.map((item: NavItem) => ({
      id: `view:${item.view}`,
      label: t(item.labelKey),
      hint: kindView,
      kind: "view" as const,
      keywords: `${item.view} ${t(item.labelKey)} ${t(item.labelKey, { lng: "en" })} ${NAV_EXTRA_KEYWORDS[item.view] ?? ""}`,
      run: () => setActiveView(item.view),
    })),
    {
      id: `view:${SEARCH_NAV_ITEM.view}`,
      label: t(SEARCH_NAV_ITEM.labelKey),
      hint: kindView,
      kind: "view",
      keywords: `search ${t(SEARCH_NAV_ITEM.labelKey)}`,
      run: () => setActiveView(SEARCH_NAV_ITEM.view),
    },
    {
      id: "view:settings",
      label: t("novel.nav.settings"),
      hint: kindView,
      kind: "view",
      shortcut: `${mod},`,
      keywords: `settings ${t("novel.nav.settings")}`,
      run: () => setActiveView("settings"),
    },
  ]

  const secondaryEntries = buildSettingAndThemeEntries({ t, setActiveView, setActiveSettingsCategory, setTheme })
  const chapterEntries: PaletteEntry[] = collectChapterEntries(fileTree ?? []).map((chapter) => ({
    id: `chapter:${chapter.path}`,
    label: chapter.title,
    hint: kindChapter,
    kind: "chapter",
    keywords: buildChapterKeywords(chapter.title, chapter.path),
    run: () => {
      setActiveView("wiki")
      setSelectedFile(chapter.path)
    },
  }))

  return {
    defaultEntries: [...actionEntries, ...navEntries, ...chapterEntries.slice(0, 20)],
    allEntries: [...actionEntries, ...navEntries, ...secondaryEntries, ...chapterEntries],
  }
}

function CommandPaletteOptionRow({
  entry,
  index,
  isActive,
  onHover,
  onSelect,
}: {
  entry: PaletteEntry
  index: number
  isActive: boolean
  onHover: (index: number) => void
  onSelect: (entry: PaletteEntry) => void
}) {
  return (
    <button
      id={`command-palette-${entry.id}`}
      data-index={index}
      type="button"
      role="option"
      tabIndex={-1}
      aria-selected={isActive}
      onMouseEnter={() => onHover(index)}
      onClick={() => onSelect(entry)}
      className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm transition-colors ${
        isActive
          ? "bg-accent font-medium text-accent-foreground ring-1 ring-inset ring-primary/30"
          : "text-foreground hover:bg-accent/50"
      }`}
    >
      {renderEntryIcon(entry.kind)}
      <span className="min-w-0 flex-1 truncate">{entry.label}</span>
      {entry.shortcut ? (
        <kbd className="shrink-0 rounded border border-border/80 bg-background/70 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
          {entry.shortcut}
        </kbd>
      ) : null}
      <span className="shrink-0 text-xs text-muted-foreground">{entry.hint}</span>
      {isActive && <CornerDownLeft className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />}
    </button>
  )
}

export function CommandPalette({ open, onOpenChange }: CommandPaletteProps) {
  const { t } = useTranslation()
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setActiveSettingsCategory = useWikiStore((s) => s.setActiveSettingsCategory)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const focusMode = useWikiStore((s) => s.focusMode)
  const setFocusMode = useWikiStore((s) => s.setFocusMode)
  const setTheme = useWikiStore((s) => s.setTheme)
  // 关闭态不订阅 fileTree，避免后台树刷新触发无意义的面板重渲染与全书章节索引重建。
  const fileTree = useWikiStore((s) => (open ? s.fileTree : EMPTY_FILE_TREE))
  const [query, setQuery] = useState("")
  const [activeIndex, setActiveIndex] = useState(0)
  const [navMode, toggleNavMode] = useNavExperienceModeState(open)
  const listRef = useRef<HTMLDivElement | null>(null)
  const ignoreHoverUntilPointerMoveRef = useRef(false)
  const isMac = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || "")

  useEffect(() => {
    if (!open) return
    setQuery("")
    setActiveIndex(0)
    ignoreHoverUntilPointerMoveRef.current = false
  }, [open])

  const { defaultEntries, allEntries } = useMemo(
    () =>
      open
        ? buildPaletteEntries({
            t,
            isMac,
            focusMode,
            navMode,
            fileTree,
            setActiveView,
            setActiveSettingsCategory,
            setSelectedFile,
            setFocusMode,
            setTheme,
            toggleNavMode,
          })
        : { defaultEntries: EMPTY_ENTRIES, allEntries: EMPTY_ENTRIES },
    [fileTree, focusMode, isMac, navMode, open, setActiveSettingsCategory, setActiveView, setFocusMode, setSelectedFile, setTheme, t, toggleNavMode],
  )

  const filtered = useMemo(() => {
    if (!open) return EMPTY_ENTRIES
    const q = normalizeQuery(query)
    if (!q) return defaultEntries
    return allEntries
      .filter((entry) => normalizeQuery(`${entry.label}${entry.keywords}`).includes(q))
      .slice(0, 40)
  }, [allEntries, defaultEntries, open, query])

  const runEntry = useCallback(
    (entry: PaletteEntry | undefined) => {
      if (!entry) return
      entry.run()
      onOpenChange(false)
    },
    [onOpenChange],
  )

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return
    if (event.key === "ArrowDown") {
      event.preventDefault()
      ignoreHoverUntilPointerMoveRef.current = true
      setActiveIndex((prev) => (filtered.length === 0 ? 0 : (prev + 1) % filtered.length))
    } else if (event.key === "ArrowUp") {
      event.preventDefault()
      ignoreHoverUntilPointerMoveRef.current = true
      setActiveIndex((prev) => (filtered.length === 0 ? 0 : (prev - 1 + filtered.length) % filtered.length))
    } else if (event.key === "Home") {
      event.preventDefault()
      ignoreHoverUntilPointerMoveRef.current = true
      setActiveIndex(0)
    } else if (event.key === "End") {
      event.preventDefault()
      ignoreHoverUntilPointerMoveRef.current = true
      setActiveIndex(filtered.length === 0 ? 0 : filtered.length - 1)
    } else if (event.key === "Enter") {
      event.preventDefault()
      runEntry(filtered[activeIndex])
    }
  }

  useEffect(() => { setActiveIndex(0) }, [query])

  useEffect(() => {
    const container = listRef.current
    if (!container) return
    const active = container.querySelector(`[data-index="${activeIndex}"]`)
    active?.scrollIntoView({ block: "nearest" })
  }, [activeIndex])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        closeLabel={t("common.close", { defaultValue: "关闭" })}
        data-testid="command-palette"
        className="top-[18%] max-w-xl translate-y-0 gap-0 overflow-hidden p-0"
      >
        <DialogTitle className="sr-only">
          {t("commandPalette.title", { defaultValue: "命令面板" })}
        </DialogTitle>
        <div className="flex items-center gap-2 border-b px-3 py-2">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleKeyDown}
            role="combobox"
            aria-expanded
            aria-controls="command-palette-list"
            aria-activedescendant={filtered[activeIndex] ? `command-palette-${filtered[activeIndex].id}` : undefined}
            aria-label={t("commandPalette.placeholder", { defaultValue: "搜索章节与功能" })}
            placeholder={t("commandPalette.placeholder", { defaultValue: "搜索章节与功能" })}
            className="h-8 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
          <kbd className="shrink-0 rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground">
            Esc
          </kbd>
        </div>
        <div
          ref={listRef}
          id="command-palette-list"
          role="listbox"
          aria-label={t("commandPalette.title", { defaultValue: "命令面板" })}
          onMouseMove={() => {
            ignoreHoverUntilPointerMoveRef.current = false
          }}
          className="subtle-scroll max-h-[22rem] overflow-y-auto p-1"
        >
          {filtered.length === 0 ? (
            <div className="px-3 py-6 text-center text-sm text-muted-foreground">
              {t("commandPalette.empty", { defaultValue: "没有匹配的章节或功能" })}
            </div>
          ) : (
            filtered.map((entry, index) => (
              <CommandPaletteOptionRow
                key={entry.id}
                entry={entry}
                index={index}
                isActive={index === activeIndex}
                onHover={(idx) => {
                  if (!ignoreHoverUntilPointerMoveRef.current) setActiveIndex(idx)
                }}
                onSelect={runEntry}
              />
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
