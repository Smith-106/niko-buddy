// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 16 核心视图声明式壳层侧栏与布局策略表（防 1280×800 三栏挤压单一真源）。
 *
 * - `tree`（2 视图）：挂载 `KnowledgeTree` 章节/大纲树。
 * - `delegated`（7 视图）：挂载该视图专属次级侧栏。
 * - `collapsed`（7 视图）：默认不挂载 220px 次级侧栏，把空间还给主画布/工作室。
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

  // Delegated context sidebar views (7)
  director: { sidebarMode: "delegated", chromeProfile: "studio" },
  bookAnalysis: { sidebarMode: "delegated", chromeProfile: "studio" },
  reviewCenter: { sidebarMode: "delegated", chromeProfile: "studio" },
  graph: { sidebarMode: "delegated", chromeProfile: "studio" },
  soul: { sidebarMode: "delegated", chromeProfile: "studio" },
  search: { sidebarMode: "delegated", chromeProfile: "utility" },
  trash: { sidebarMode: "delegated", chromeProfile: "utility" },

  // Collapsed secondary sidebar views (7) — reclaim +220px for studio / utility canvases
  workbench: { sidebarMode: "collapsed", chromeProfile: "studio" },
  foreshadowingMap: { sidebarMode: "collapsed", chromeProfile: "studio" },
  stateLedger: { sidebarMode: "collapsed", chromeProfile: "studio" },
  canonEditor: { sidebarMode: "collapsed", chromeProfile: "studio" },
  antigravityAcp: { sidebarMode: "collapsed", chromeProfile: "studio" },
  backupExport: { sidebarMode: "collapsed", chromeProfile: "utility" },
  settings: { sidebarMode: "collapsed", chromeProfile: "fullscreen" },
}

export const BOOK_OPTIMIZATION_SIDEBAR_BREAKPOINT = 1360

export function getViewChromePolicy(
  activeView: string,
  _novelMode = true,
): ViewChromePolicy {
  const base = VIEW_CHROME_POLICY[activeView as AppActiveView]
  if (!base) return { sidebarMode: "collapsed", chromeProfile: "utility" }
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
