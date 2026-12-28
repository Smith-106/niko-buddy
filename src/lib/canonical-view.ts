// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import type { AppActiveView, SettingsCategoryId } from "@/types/app-config"

export type SkillLibrarySubTab = "de-ai" | "writing" | "favorites"

export interface CanonicalViewResolution {
  readonly view: AppActiveView
  readonly settingsCategory?: SettingsCategoryId
  readonly skillLibraryTab?: SkillLibrarySubTab
  readonly redirectedFrom?: string
}

/**
 * Epic #100 Tier 2.3 收编后的 16 个核心顶层视图（原 48 视图 -> 16 核心视图）。
 */
export const CANONICAL_APP_VIEWS: readonly AppActiveView[] = Object.freeze([
  "workbench",
  "director",
  "wiki",
  "sources",
  "graph",
  "soul",
  "canonEditor",
  "foreshadowingMap",
  "stateLedger",
  "reviewCenter",
  "bookAnalysis",
  "antigravityAcp",
  "backupExport",
  "search",
  "settings",
  "trash",
])

const CANONICAL_APP_VIEW_SET: ReadonlySet<string> = new Set(CANONICAL_APP_VIEWS)

/**
 * 旧版已退场/合并的 31 个视图向 16 核心视图的平滑重定向表。
 * 保证历史 localStorage 持久态、旧深链与外部 MCP `ui.navigate` 均零崩溃着陆。
 */
export const LEGACY_VIEW_REDIRECT_MAP: Readonly<
  Record<string, Omit<CanonicalViewResolution, "redirectedFrom">>
> = Object.freeze({
  bookshelf: { view: "workbench" },
  statusDashboard: { view: "workbench" },
  creativeHub: { view: "workbench" },
  storySimulation: { view: "director" },
  genreLibrary: { view: "director" },
  storyModeLibrary: { view: "director" },
  titleStudio: { view: "director" },
  sceneBeats: { view: "wiki" },
  mainControl: { view: "antigravityAcp" },
  liveExecution: { view: "antigravityAcp" },
  pipelineMotion: { view: "antigravityAcp" },
  moduleHeatmap: { view: "antigravityAcp" },
  revisionImpact: { view: "reviewCenter" },
  followUpCenter: { view: "reviewCenter" },
  lint: { view: "reviewCenter" },
  antiAiRules: { view: "reviewCenter" },
  storylineStudio: { view: "foreshadowingMap" },
  storyChronicle: { view: "stateLedger" },
  worldLibrary: { view: "canonEditor" },
  knowledgeLibrary: { view: "sources" },
  styleEngine: { view: "bookAnalysis" },
  exportCenter: { view: "backupExport" },
  skillLibrary: { view: "settings", settingsCategory: "skill-library", skillLibraryTab: "de-ai" },
  writingSkillLibrary: {
    view: "settings",
    settingsCategory: "skill-library",
    skillLibraryTab: "writing",
  },
  skillFavorites: {
    view: "settings",
    settingsCategory: "skill-library",
    skillLibraryTab: "favorites",
  },
  diagnosticsCenter: { view: "settings", settingsCategory: "maintenance" },
  dataManager: { view: "settings", settingsCategory: "data-management" },
  modelRoutes: { view: "settings", settingsCategory: "llm" },
  workflowEditor: { view: "settings", settingsCategory: "novel" },
  mcpManager: { view: "settings", settingsCategory: "mcp" },
  help: { view: "settings", settingsCategory: "usage-guide" },
})

export function isCanonicalAppView(raw: string): raw is AppActiveView {
  return CANONICAL_APP_VIEW_SET.has(raw)
}

/**
 * 解析视图 ID：命中 16 个核心视图直接返回；命中旧视图别名则返回目标核心视图与可选设置分区；未知返回 null。
 */
export function resolveCanonicalView(raw: string): CanonicalViewResolution | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (isCanonicalAppView(trimmed)) {
    return { view: trimmed }
  }
  const redirected = LEGACY_VIEW_REDIRECT_MAP[trimmed]
  if (redirected) {
    return {
      ...redirected,
      redirectedFrom: trimmed,
    }
  }
  return null
}
