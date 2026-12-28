// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import {
  ArchiveRestore,
  Backpack,
  BookOpen,
  Bot,
  Clapperboard,
  ClipboardCheck,
  FileText,
  FolderOpen,
  GitFork,
  LayoutDashboard,
  Network,
  ScrollText,
  Search,
  UserRound,
} from "lucide-react"
import type { WikiState } from "@/stores/wiki-store"
import { logger, toErrorMessage } from "@/lib/utils"
export {
  CANONICAL_APP_VIEWS,
  LEGACY_VIEW_REDIRECT_MAP,
  isCanonicalAppView,
  resolveCanonicalView,
  type CanonicalViewResolution,
  type SkillLibrarySubTab,
} from "@/lib/canonical-view"

/** 视图标识（与 wiki-store.activeView 同一联合类型；分组只是展示层，不改分发）。 */
export type NavView = WikiState["activeView"]

export type NavModeGroup = "si" | "ma" | "review" | "shen" | "tools" | "maint"

/** 导航分层：primary 常驻展示，secondary 收进 More 抽屉；undefined 按 primary 处理（向后兼容）。 */
export type NavTier = "primary" | "secondary"

export interface NavItem {
  view: NavView
  icon: typeof FileText
  labelKey: string
  group: NavModeGroup
  tier?: NavTier
}

/**
 * 导航六组（Epic #100 Tier 2.3 收编为 16 个核心顶层视图：13 个侧栏导航项 + search + settings + trash）：
 * - si 开书：工作台 / 开书导演 / 拆文库
 * - ma 写作：章节库
 * - review 审改：审查中心
 * - shen 设定资料：资料源 / 小说图谱 / 伏笔看板 / 状态与物品 / 角色灵魂 / 设定校正
 * - tools 创作工具：AI 写作助手 (ACP)
 * - maint 维护：备份与导出（其余系统配置与技能库收口到设置页分区）
 */
export const NAV_ITEMS: NavItem[] = [
  { view: "workbench", icon: LayoutDashboard, labelKey: "novel.nav.workbench", group: "si", tier: "primary" },
  { view: "director", icon: Clapperboard, labelKey: "novel.nav.director", group: "si", tier: "primary" },
  { view: "bookAnalysis", icon: BookOpen, labelKey: "novel.nav.dismantling", group: "si", tier: "primary" },
  { view: "wiki", icon: FileText, labelKey: "novel.nav.wiki", group: "ma", tier: "primary" },
  { view: "reviewCenter", icon: ClipboardCheck, labelKey: "novel.nav.reviewCenter", group: "review", tier: "primary" },
  { view: "sources", icon: FolderOpen, labelKey: "novel.nav.sources", group: "shen", tier: "primary" },
  { view: "graph", icon: Network, labelKey: "novel.nav.graph", group: "shen", tier: "primary" },
  { view: "foreshadowingMap", icon: GitFork, labelKey: "novel.nav.foreshadowingMap", group: "shen", tier: "primary" },
  { view: "stateLedger", icon: Backpack, labelKey: "novel.nav.stateLedger", group: "shen", tier: "primary" },
  { view: "soul", icon: UserRound, labelKey: "novel.nav.soul", group: "shen", tier: "primary" },
  { view: "canonEditor", icon: ScrollText, labelKey: "novel.nav.canonEditor", group: "shen", tier: "primary" },
  { view: "antigravityAcp", icon: Bot, labelKey: "novel.nav.antigravityAcp", group: "tools", tier: "primary" },
  { view: "backupExport", icon: ArchiveRestore, labelKey: "novel.nav.backupExport", group: "maint", tier: "primary" },
]

export const NAV_EXPERIENCE_MODE_KEY = "niko-buddy-nav-mode"
export const NAV_EXPERIENCE_MODE_EVENT = "niko-buddy:nav-mode-change"

export type NavExperienceMode = "writer" | "advanced"

/**
 * 作家模式（默认首刷）仅露出 6 个核心创作入口，把 5 个重叠中控/维护视图收敛到高级模式：
 * 开书导演 -> 章节库 -> 大纲设定 -> 审查中心 -> AI 写作助手 -> 备份与恢复。
 */
export const WRITER_CORE_VIEWS: readonly NavView[] = [
  "director",
  "wiki",
  "sources",
  "reviewCenter",
  "antigravityAcp",
  "backupExport",
] as const

/**
 * 作家模式「创作工作室」快捷折叠抽屉（Epic #100 收编后保留 6 大核心工作室直达入口）：
 * 工作台 / 伏笔看板 / 状态与物品 / 角色灵魂 / 设定校正 / 拆文库 / 小说图谱。
 */
export const WRITER_STUDIO_VIEWS: readonly NavView[] = [
  "workbench",
  "foreshadowingMap",
  "stateLedger",
  "soul",
  "canonEditor",
  "bookAnalysis",
  "graph",
] as const

const WRITER_STUDIOS_DRAWER_KEY = "niko-buddy-writer-studios-open"

const WRITER_CORE_SET: ReadonlySet<NavView> = new Set(WRITER_CORE_VIEWS)
const WRITER_STUDIO_SET: ReadonlySet<NavView> = new Set(WRITER_STUDIO_VIEWS)

export function isWriterCoreView(view: NavView): boolean {
  return WRITER_CORE_SET.has(view)
}

export function isWriterStudioView(view: NavView): boolean {
  return WRITER_STUDIO_SET.has(view)
}

export function readWriterStudiosOpen(): boolean {
  if (typeof localStorage === "undefined") return false
  try {
    return localStorage.getItem(WRITER_STUDIOS_DRAWER_KEY) === "1"
  } catch (err) {
    logger.warn("NavItems", "readWriterStudiosOpen failed", { error: toErrorMessage(err) })
    return false
  }
}

export function writeWriterStudiosOpen(open: boolean): boolean {
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(WRITER_STUDIOS_DRAWER_KEY, open ? "1" : "0")
    } catch (err) {
      logger.warn("NavItems", "writeWriterStudiosOpen failed", { error: toErrorMessage(err) })
    }
  }
  return open
}

export function readNavExperienceMode(): NavExperienceMode {
  if (typeof localStorage === "undefined") return "writer"
  try {
    return localStorage.getItem(NAV_EXPERIENCE_MODE_KEY) === "advanced" ? "advanced" : "writer"
  } catch (err) {
    logger.warn("NavItems", "readNavExperienceMode failed", { error: toErrorMessage(err) }); return "writer"
  }
}

export function writeNavExperienceMode(mode: NavExperienceMode): NavExperienceMode {
  const normalized: NavExperienceMode = mode === "advanced" ? "advanced" : "writer"
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(NAV_EXPERIENCE_MODE_KEY, normalized)
    } catch (err) {
      logger.warn("NavItems", "writeNavExperienceMode localStorage failed", { error: toErrorMessage(err) })
    }
  }
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    try {
      window.dispatchEvent(new CustomEvent<NavExperienceMode>(NAV_EXPERIENCE_MODE_EVENT, { detail: normalized }))
    } catch (err) {
      logger.warn("NavItems", "dispatch nav-mode-change event failed", { error: toErrorMessage(err) })
    }
  }
  return normalized
}

/** 是否常驻展示（tier 缺省按 primary 处理，保持旧数据兼容）。 */
export function isNavPrimaryTier(item: Pick<NavItem, "tier">): boolean {
  return (item.tier ?? "primary") === "primary"
}

export const SEARCH_NAV_ITEM: { view: NavView; icon: typeof FileText; labelKey: string } = {
  view: "search",
  icon: Search,
  labelKey: "novel.nav.search",
}

export const NAV_GROUP_ORDER: { group: NavModeGroup; labelKey: string }[] = [
  { group: "si", labelKey: "novel.nav.groupSi" },
  { group: "ma", labelKey: "novel.nav.groupMa" },
  { group: "review", labelKey: "novel.nav.groupReview" },
  { group: "shen", labelKey: "novel.nav.groupShen" },
  { group: "tools", labelKey: "novel.nav.groupTools" },
  { group: "maint", labelKey: "novel.nav.groupMaint" },
]

export const NAV_COLLAPSED_GROUPS_KEY = "niko-buddy-nav-collapsed-groups"

/**
 * 有书时首刷只展开写作和审改：无存储偏好时 si/shen/tools/maint 收起。
 * 没有书时开书组不收起。用户点过一次分组后以存储为准。
 */
export const DEFAULT_COLLAPSED_GROUPS: NavModeGroup[] = ["si", "shen", "tools", "maint"]

/** 无存储偏好时的首刷折叠。projectIsNull 为真才展开开书组。 */
export function initialCollapsedGroups(projectIsNull: boolean): NavModeGroup[] {
  if (typeof localStorage !== "undefined" && localStorage.getItem(NAV_COLLAPSED_GROUPS_KEY) !== null) {
    return readCollapsedGroups()
  }
  if (projectIsNull) return DEFAULT_COLLAPSED_GROUPS.filter((group) => group !== "si")
  return [...DEFAULT_COLLAPSED_GROUPS]
}

export function readCollapsedGroups(): NavModeGroup[] {
  /* v8 ignore next -- SSR/non-browser guard when localStorage is unavailable */
  if (typeof localStorage === "undefined") return []
  try {
    const raw = localStorage.getItem(NAV_COLLAPSED_GROUPS_KEY)
    if (raw === null) return [...DEFAULT_COLLAPSED_GROUPS]
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((g): g is NavModeGroup => NAV_GROUP_ORDER.some((o) => o.group === g))
  } catch (err) {
    logger.warn("NavItems", "readCollapsedGroups failed", { error: toErrorMessage(err) }); return []
  }
}
