// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 48 视图声明式壳层侧栏与布局策略表（防 1280×800 三栏挤压单一真源）。
 *
 * - `tree`（2 视图 + 非小说模式 lint）：挂载 `KnowledgeTree` 章节/大纲树。
 * - `delegated`（11 视图）：挂载该视图专属次级侧栏。
 * - `collapsed`（35 视图）：默认不挂载 220px 次级侧栏，把空间还给主画布/三栏工作室。
 */

import type { AppActiveView } from "@/types/app-config"

export type ViewSidebarMode = "tree" | "delegated" | "collapsed"
export type ViewChromeProfile = "writing" | "studio" | "utility" | "fullscreen"

export interface ViewChromePolicy {
  readonly sidebarMode: ViewSidebarMode
  readonly chromeProfile: ViewChromeProfile
}

export const VIEW_CHROME_POLICY: Record<AppActiveView, ViewChromePolicy> = {
  // Tree sidebar views (2)
  wiki: { sidebarMode: "tree", chromeProfile: "writing" },
  sources: { sidebarMode: "tree", chromeProfile: "writing" },

  // Delegated context sidebar views (11; lint falls back to tree when novelMode === false)
  director: { sidebarMode: "delegated", chromeProfile: "studio" },
  bookAnalysis: { sidebarMode: "delegated", chromeProfile: "studio" },
  reviewCenter: { sidebarMode: "delegated", chromeProfile: "studio" },
  lint: { sidebarMode: "delegated", chromeProfile: "studio" },
  graph: { sidebarMode: "delegated", chromeProfile: "studio" },
  soul: { sidebarMode: "delegated", chromeProfile: "studio" },
  skillLibrary: { sidebarMode: "delegated", chromeProfile: "studio" },
  writingSkillLibrary: { sidebarMode: "delegated", chromeProfile: "studio" },
  skillFavorites: { sidebarMode: "delegated", chromeProfile: "studio" },
  search: { sidebarMode: "delegated", chromeProfile: "utility" },
  trash: { sidebarMode: "delegated", chromeProfile: "utility" },

  // Collapsed secondary sidebar views (35) — reclaim +220px for studio / utility canvases
  workbench: { sidebarMode: "collapsed", chromeProfile: "studio" },
  bookshelf: { sidebarMode: "collapsed", chromeProfile: "studio" },
  storySimulation: { sidebarMode: "collapsed", chromeProfile: "studio" },
  genreLibrary: { sidebarMode: "collapsed", chromeProfile: "studio" },
  storyModeLibrary: { sidebarMode: "collapsed", chromeProfile: "studio" },
  mainControl: { sidebarMode: "collapsed", chromeProfile: "studio" },
  sceneBeats: { sidebarMode: "collapsed", chromeProfile: "studio" },
  revisionImpact: { sidebarMode: "collapsed", chromeProfile: "studio" },
  followUpCenter: { sidebarMode: "collapsed", chromeProfile: "studio" },
  antiAiRules: { sidebarMode: "collapsed", chromeProfile: "utility" },
  statusDashboard: { sidebarMode: "collapsed", chromeProfile: "studio" },
  foreshadowingMap: { sidebarMode: "collapsed", chromeProfile: "studio" },
  storylineStudio: { sidebarMode: "collapsed", chromeProfile: "studio" },
  storyChronicle: { sidebarMode: "collapsed", chromeProfile: "studio" },
  stateLedger: { sidebarMode: "collapsed", chromeProfile: "studio" },
  canonEditor: { sidebarMode: "collapsed", chromeProfile: "studio" },
  worldLibrary: { sidebarMode: "collapsed", chromeProfile: "studio" },
  knowledgeLibrary: { sidebarMode: "collapsed", chromeProfile: "studio" },
  creativeHub: { sidebarMode: "collapsed", chromeProfile: "studio" },
  titleStudio: { sidebarMode: "collapsed", chromeProfile: "studio" },
  antigravityAcp: { sidebarMode: "collapsed", chromeProfile: "studio" },
  styleEngine: { sidebarMode: "collapsed", chromeProfile: "studio" },
  marketRadar: { sidebarMode: "collapsed", chromeProfile: "studio" },
  backupExport: { sidebarMode: "collapsed", chromeProfile: "utility" },
  exportCenter: { sidebarMode: "collapsed", chromeProfile: "utility" },
  diagnosticsCenter: { sidebarMode: "collapsed", chromeProfile: "utility" },
  dataManager: { sidebarMode: "collapsed", chromeProfile: "utility" },
  modelRoutes: { sidebarMode: "collapsed", chromeProfile: "utility" },
  workflowEditor: { sidebarMode: "collapsed", chromeProfile: "utility" },
  mcpManager: { sidebarMode: "collapsed", chromeProfile: "utility" },
  help: { sidebarMode: "collapsed", chromeProfile: "utility" },
  settings: { sidebarMode: "collapsed", chromeProfile: "fullscreen" },
  moduleHeatmap: { sidebarMode: "collapsed", chromeProfile: "utility" },
  pipelineMotion: { sidebarMode: "collapsed", chromeProfile: "utility" },
  liveExecution: { sidebarMode: "collapsed", chromeProfile: "utility" },
}

export const BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT = 1360

export function getViewChromePolicy(
  activeView: string,
  novelMode = true,
): ViewChromePolicy {
  const base = VIEW_CHROME_POLICY[activeView as AppActiveView]
  if (!base) return { sidebarMode: "collapsed", chromeProfile: "utility" }
  if (activeView === "lint" && !novelMode) {
    return { sidebarMode: "tree", chromeProfile: "writing" }
  }
  return base
}

export function shouldAutoCollapseForBookOptimization(
  activeView: string,
  selectedReviewDimension: string | null | undefined,
  viewportWidth: number,
): boolean {
  return (
    activeView === "reviewCenter" &&
    selectedReviewDimension === "book-optimization" &&
    viewportWidth < BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT
  )
}
