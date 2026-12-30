// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import i18n from "@/i18n"
import { BookOpen, Compass, CornerDownLeft, FileText, Palette, Search, SlidersHorizontal, Users, Zap } from "lucide-react"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { EntityRenameDialog } from "@/components/novel/entity-rename-dialog"
import { buildCanonEdgeFilter, queryCanonEdges } from "@/lib/novel/canon"
import { isImeComposing } from "@/lib/keyboard-utils"
import { saveTheme } from "@/lib/project-store"
import { THEME_CATALOG, commitThemeChange } from "@/lib/theme-catalog"
import { applyTheme, type ThemeMode } from "@/lib/theme-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  SETTINGS_NAV_GROUPS,
  SETTINGS_SEARCH_ALIASES,
  type ActiveSettingsCategoryId,
} from "@/components/settings/settings-nav-config"
import { useWikiStore, type SettingsCategoryId } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import { isChapterPath, isOutlinePath } from "./preview-panel-helpers"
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

type PaletteEntryKind = "action" | "view" | "setting" | "theme" | "chapter" | "outline" | "entity"

interface PaletteEntry {
  id: string
  label: string
  hint: string
  keywords: string
  kind: PaletteEntryKind
  shortcut?: string
  run: () => void
}

const SETTINGS_CATEGORY_LABEL_KEYS: Record<ActiveSettingsCategoryId, string> = {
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
  "web-search": "settings.categories.webSearch",
  output: "settings.categories.output",
  maintenance: "settings.categories.maintenance",
  "data-management": "settings.categories.dataManagement",
  feedback: "settings.categories.feedback",
  "contact-support": "settings.categories.contactSupport",
  changelog: "settings.categories.changelog",
}

function renderEntryIcon(kind: PaletteEntryKind) {
  switch (kind) {
    case "action": return <Zap className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
    case "view": return <Compass className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    case "setting": return <SlidersHorizontal className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    case "theme": return <Palette className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    case "chapter": return <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    case "outline": return <BookOpen className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    case "entity": return <Users className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
  }
}

const ENTITY_DIR_SEGMENTS = new Set([
  "characters",
  "entities",
  "world",
  "factions",
  "locations",
  "items",
  "settings",
  "lore",
])

function isEntityFile(node: FileNode): boolean {
  if (node.is_dir || !/\.md$/i.test(node.name)) return false
  const parts = node.path.replace(/\\/g, "/").toLowerCase().split("/")
  return parts.some((segment) => ENTITY_DIR_SEGMENTS.has(segment))
}

function collectOutlineAndEntityFiles(nodes: FileNode[]): {
  outlines: Array<{ path: string; title: string }>
  entities: Array<{ path: string; title: string }>
} {
  const outlines: Array<{ path: string; title: string }> = []
  const entities: Array<{ path: string; title: string }> = []
  const walk = (list: FileNode[]) => {
    for (const node of list) {
      if (node.is_dir) {
        if (node.children) walk(node.children)
        continue
      }
      if (!/\.md$/i.test(node.name)) continue
      const title = node.name.replace(/\.md$/i, "")
      if (isOutlinePath(node.path)) {
        outlines.push({ path: node.path, title })
      } else if (isEntityFile(node)) {
        entities.push({ path: node.path, title })
      }
    }
  }
  walk(nodes)
  return { outlines, entities }
}

function useCanonEntityIndex(open: boolean, projectPath: string): string[] {
  const [names, setNames] = useState<string[]>([])
  useEffect(() => {
    if (!open || !projectPath) {
      setNames([])
      return
    }
    let cancelled = false
    void queryCanonEdges(projectPath, buildCanonEdgeFilter({ limit: 200 }))
      .then((facts) => {
        if (cancelled) return
        const unique = new Set<string>()
        for (const fact of facts) {
          for (const raw of [fact.sourceId, fact.targetId]) {
            const cleaned = raw?.trim().replace(/^(?:ent|pov|char|loc|org|item):/i, "")
            if (cleaned) unique.add(cleaned)
          }
        }
        setNames([...unique].sort((a, b) => a.localeCompare(b, "zh-Hans-CN")).slice(0, 120))
      })
      .catch((err) => {
        logger.warn("CommandPalette", "queryCanonEdges for entity index failed (fail-open)", {
          error: toErrorMessage(err),
        })
        if (!cancelled) setNames([])
      })
    return () => {
      cancelled = true
    }
  }, [open, projectPath])
  return names
}

/** 关键视图的双语检索别名补充，确保中英文自然词均可一步命中。 */
const NAV_EXTRA_KEYWORD_KEYS: Partial<Record<NavView, string>> = {}

function isChapterFile(node: FileNode): boolean {
  return !node.is_dir && /\.md$/i.test(node.name) && isChapterPath(node.path)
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
  return `${i18n.t("components.layout.commandPalette.chapterKeywords", { n, pad3 })} ${path}`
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
  const kindSetting = t("commandPalette.kindSetting")
  const kindTheme = t("commandPalette.kindTheme")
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
  const themeEntries: PaletteEntry[] = THEME_CATALOG.map((item) => ({
    id: `theme:${item.id}`,
    label: t(item.paletteLabelKey, { defaultValue: item.paletteFallback }),
    hint: kindTheme,
    kind: "theme",
    keywords: `${item.id} ${item.paletteAliases} ${t(item.paletteLabelKey, { lng: "en", defaultValue: item.paletteFallback })}`,
    run: () => {
      commitThemeChange(item.id, {
        setTheme,
        applyTheme,
        saveTheme,
        source: "CommandPalette",
      })
    },
  }))
  return [...settingEntries, ...themeEntries]
}

function buildOutlineAndEntityPaletteEntries(params: {
  t: PaletteTranslateFn
  fileTree: FileNode[] | null | undefined
  canonEntityNames: readonly string[]
  setActiveView: (view: NavView | "search" | "settings") => void
  setSelectedFile: (path: string | null) => void
  setWorldLibraryTarget?: (target: { sectionId?: string; layerKey?: string } | null) => void
}): PaletteEntry[] {
  const { t, fileTree, canonEntityNames, setActiveView, setSelectedFile, setWorldLibraryTarget } = params
  const kindOutline = t("commandPalette.kindOutline")
  const kindEntity = t("commandPalette.kindEntity")
  const { outlines, entities: fileEntities } = collectOutlineAndEntityFiles(fileTree ?? [])
  const outlineEntries: PaletteEntry[] = outlines.map((outline) => ({
    id: `outline:${outline.path}`,
    label: outline.title,
    hint: kindOutline,
    kind: "outline",
    keywords: `${i18n.t("components.layout.commandPalette.outlineKeywords")} ${outline.title} ${outline.path}`,
    run: () => {
      setActiveView("wiki")
      setSelectedFile(outline.path)
    },
  }))
  const entityFileEntries: PaletteEntry[] = fileEntities.map((entity) => ({
    id: `entity-file:${entity.path}`,
    label: entity.title,
    hint: kindEntity,
    kind: "entity",
    keywords: `${i18n.t("components.layout.commandPalette.entityFileKeywords")} ${entity.title} ${entity.path}`,
    run: () => {
      setActiveView("wiki")
      setSelectedFile(entity.path)
    },
  }))
  const seenEntityLabels = new Set(fileEntities.map((item) => item.title.toLowerCase()))
  const canonEntityEntries: PaletteEntry[] = canonEntityNames
    .filter((name) => !seenEntityLabels.has(name.toLowerCase()))
    .map((name) => ({
      id: `entity-canon:${name}`,
      label: name,
      hint: kindEntity,
      kind: "entity",
      keywords: `${i18n.t("components.layout.commandPalette.entityCanonKeywords")} ${name}`,
      run: () => {
        setWorldLibraryTarget?.({ sectionId: "people-relations" })
        setActiveView("canonEditor")
      },
    }))
  return [...outlineEntries, ...entityFileEntries, ...canonEntityEntries]
}

function buildPaletteEntries(params: {
  t: PaletteTranslateFn
  isMac: boolean
  focusMode: boolean
  navMode: NavExperienceMode
  fileTree: FileNode[] | null | undefined
  canonEntityNames: readonly string[]
  setActiveView: (view: NavView | "search" | "settings") => void
  setActiveSettingsCategory?: (category: SettingsCategoryId) => void
  setSelectedFile: (path: string | null) => void
  setFocusMode: (focus: boolean) => void
  setTheme?: (theme: ThemeMode) => void
  setWorldLibraryTarget?: (target: { sectionId?: string; layerKey?: string } | null) => void
  toggleNavMode: () => void
  onOpenEntityRename: () => void
}): {
  defaultEntries: PaletteEntry[]
  allEntries: PaletteEntry[]
} {
  const {
    t, isMac, focusMode, navMode, fileTree, canonEntityNames,
    setActiveView, setActiveSettingsCategory, setSelectedFile, setFocusMode, setTheme,
    setWorldLibraryTarget, toggleNavMode, onOpenEntityRename,
  } = params
  const mod = isMac ? "⌘" : "Ctrl+"
  const kindAction = t("commandPalette.kindAction")
  const kindView = t("commandPalette.kindView")
  const kindChapter = t("commandPalette.kindChapter")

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
      id: "action:toggle-nav-mode",
      label: navMode === "writer" ? t("novel.nav.switchToAdvanced") : t("novel.nav.switchToWriter"),
      hint: kindAction,
      kind: "action",
      keywords: `${i18n.t("components.layout.commandPalette.actionKeywordsNavMode")} ${t("novel.nav.writerMode")} ${t("novel.nav.advancedMode")} ${t("novel.nav.switchToAdvanced")} ${t("novel.nav.switchToWriter")}`,
      run: toggleNavMode,
    },
    {
      id: "action:toggle-chat",
      label: t("commandPalette.toggleChat"),
      hint: kindAction,
      kind: "action",
      shortcut: `${mod}J`,
      keywords: i18n.t("components.layout.commandPalette.actionKeywordsToggleChat"),
      run: () => {
        const state = useWikiStore.getState()
        if (state.focusMode) {
          window.dispatchEvent(new CustomEvent("niko-toggle-ai-chat"))
        } else {
          state.setChatExpanded?.(!state.chatExpanded)
        }
      },
    },
    {
      id: "action:entity-rename",
      label: t("commandPalette.entityRename"),
      hint: kindAction,
      kind: "action",
      keywords: `${i18n.t("components.layout.commandPalette.actionKeywordsEntityRename")} ${t("commandPalette.entityRename")}`,
      run: onOpenEntityRename,
    },
  ]

  const navEntries: PaletteEntry[] = [
    ...NAV_ITEMS.map((item: NavItem) => ({
      id: `view:${item.view}`,
      label: t(item.labelKey),
      hint: kindView,
      kind: "view" as const,
      keywords: `${item.view} ${t(item.labelKey)} ${t(item.labelKey, { lng: "en" })} ${NAV_EXTRA_KEYWORD_KEYS[item.view] ? i18n.t(NAV_EXTRA_KEYWORD_KEYS[item.view]!) : ""}`,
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
  const outlineAndEntityEntries = buildOutlineAndEntityPaletteEntries({
    t, fileTree, canonEntityNames, setActiveView, setSelectedFile, setWorldLibraryTarget,
  })

  return {
    defaultEntries: [...actionEntries, ...navEntries, ...chapterEntries.slice(0, 20)],
    allEntries: [
      ...actionEntries,
      ...navEntries,
      ...secondaryEntries,
      ...chapterEntries,
      ...outlineAndEntityEntries,
    ],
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
        <kbd className="shrink-0 rounded border border-border/80 bg-background/70 px-1.5 py-0.5 font-mono text-[0.6875rem] text-muted-foreground">
          {entry.shortcut}
        </kbd>
      ) : null}
      <span className="shrink-0 text-xs text-muted-foreground">{entry.hint}</span>
      {isActive && <CornerDownLeft className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />}
    </button>
  )
}

function useAutoCloseOnViewChange(open: boolean, activeView: string, onOpenChange: (open: boolean) => void) {
  const prevActiveViewRef = useRef(activeView)
  useEffect(() => {
    const prevView = prevActiveViewRef.current
    prevActiveViewRef.current = activeView
    if (open && prevView !== activeView) onOpenChange(false)
  }, [activeView, open, onOpenChange])
}

function CommandPaletteDialogBody({
  t,
  query,
  filtered,
  activeIndex,
  listRef,
  ignoreHoverUntilPointerMoveRef,
  onQueryChange,
  onKeyDown,
  onHoverIndex,
  onSelectEntry,
}: {
  t: PaletteTranslateFn
  query: string
  filtered: PaletteEntry[]
  activeIndex: number
  listRef: React.RefObject<HTMLDivElement | null>
  ignoreHoverUntilPointerMoveRef: React.MutableRefObject<boolean>
  onQueryChange: (value: string) => void
  onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => void
  onHoverIndex: (index: number) => void
  onSelectEntry: (entry: PaletteEntry) => void
}) {
  return (
    <DialogContent
      showCloseButton={false}
      closeLabel={t("common.close")}
      data-testid="command-palette"
      className="top-[18%] max-w-xl translate-y-0 gap-0 overflow-hidden p-0"
    >
      <DialogTitle className="sr-only">{t("commandPalette.title")}</DialogTitle>
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          autoFocus
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={onKeyDown}
          role="combobox"
          aria-expanded
          aria-controls="command-palette-list"
          aria-activedescendant={filtered[activeIndex] ? `command-palette-${filtered[activeIndex].id}` : undefined}
          aria-label={t("commandPalette.placeholder")}
          placeholder={t("commandPalette.placeholder")}
          className="h-8 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
        />
        <kbd className="shrink-0 rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground">Esc</kbd>
      </div>
      <div
        ref={listRef}
        id="command-palette-list"
        role="listbox"
        aria-label={t("commandPalette.title")}
        onMouseMove={() => { ignoreHoverUntilPointerMoveRef.current = false }}
        className="subtle-scroll max-h-[22rem] overflow-y-auto p-1"
      >
        {filtered.length === 0 ? (
          <div className="px-3 py-6 text-center text-sm text-muted-foreground">{t("commandPalette.empty")}</div>
        ) : (
          filtered.map((entry, index) => (
            <CommandPaletteOptionRow
              key={entry.id}
              entry={entry}
              index={index}
              isActive={index === activeIndex}
              onHover={(idx) => { if (!ignoreHoverUntilPointerMoveRef.current) onHoverIndex(idx) }}
              onSelect={onSelectEntry}
            />
          ))
        )}
      </div>
    </DialogContent>
  )
}

export function CommandPalette({ open, onOpenChange }: CommandPaletteProps) {
  const { t } = useTranslation()
  const activeView = useWikiStore((s) => s.activeView)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setActiveSettingsCategory = useWikiStore((s) => s.setActiveSettingsCategory)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const focusMode = useWikiStore((s) => s.focusMode)
  const setFocusMode = useWikiStore((s) => s.setFocusMode)
  const setTheme = useWikiStore((s) => s.setTheme)
  const setWorldLibraryTarget = useWikiStore((s) => s.setWorldLibraryTarget)
  const projectPath = useWikiStore((s) => s.project?.path ?? "")
  const fileTree = useWikiStore((s) => (open ? s.fileTree : EMPTY_FILE_TREE))
  const [query, setQuery] = useState("")
  const [activeIndex, setActiveIndex] = useState(0)
  const [renameOpen, setRenameOpen] = useState(false)
  const [navMode, toggleNavMode] = useNavExperienceModeState(open)
  const canonEntityNames = useCanonEntityIndex(open, projectPath)
  const listRef = useRef<HTMLDivElement | null>(null)
  const ignoreHoverUntilPointerMoveRef = useRef(false)
  const isMac = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || "")
  useAutoCloseOnViewChange(open, activeView, onOpenChange)

  useEffect(() => {
    if (!open) return
    setQuery(""); setActiveIndex(0); ignoreHoverUntilPointerMoveRef.current = false
  }, [open])

  const openEntityRename = useCallback(() => {
    setRenameOpen(true)
  }, [])

  const { defaultEntries, allEntries } = useMemo(
    () =>
      open
        ? buildPaletteEntries({
            t, isMac, focusMode, navMode, fileTree, canonEntityNames,
            setActiveView, setActiveSettingsCategory, setSelectedFile, setFocusMode, setTheme,
            setWorldLibraryTarget, toggleNavMode, onOpenEntityRename: openEntityRename,
          })
        : { defaultEntries: EMPTY_ENTRIES, allEntries: EMPTY_ENTRIES },
    [canonEntityNames, fileTree, focusMode, isMac, navMode, open, openEntityRename, setActiveSettingsCategory, setActiveView, setFocusMode, setSelectedFile, setTheme, setWorldLibraryTarget, t, toggleNavMode],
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
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <CommandPaletteDialogBody
          t={t} query={query} filtered={filtered} activeIndex={activeIndex}
          listRef={listRef} ignoreHoverUntilPointerMoveRef={ignoreHoverUntilPointerMoveRef}
          onQueryChange={setQuery} onKeyDown={handleKeyDown} onHoverIndex={setActiveIndex} onSelectEntry={runEntry}
        />
      </Dialog>
      {renameOpen ? (
        <EntityRenameDialog open={renameOpen} onOpenChange={setRenameOpen} projectPath={projectPath} initialOldName="" />
      ) : null}
    </>
  )
}
