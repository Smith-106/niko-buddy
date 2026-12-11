// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Nowledge Mem (nmem) 风格图谱顶部双层工具体系：
 * 1. `GraphTopSearchBar`：主检索框 + Depth 1–5 探索深度分段器 + 全图切换 + 右侧工作台开关；
 * 2. `GraphFrostedCanvasBar`：画布顶部磨砂玻璃工具条（局部/全图态、焦点回退面包屑、社区气泡开关 C、
 *    指针/套索模式 L、扩展邻域 E、视角居中、全屏切换）。
 */

import { useTranslation } from "react-i18next"
import {
  ArrowLeft,
  Crosshair,
  GitBranch,
  Lasso,
  Layers,
  Maximize2,
  Minimize2,
  MousePointer2,
  Network,
  PanelRightClose,
  PanelRightOpen,
  Sparkles,
  X,
} from "lucide-react"
import type { GraphNode } from "@/lib/wiki-graph"
import { GraphNodeSearch } from "./graph-node-search"

export type GraphDepthValue = 1 | 2 | 3 | 4 | 5
export type GraphInteractionMode = "pointer" | "lasso"

export interface GraphTopSearchBarProps {
  readonly searchVisible: boolean
  readonly timelineNodes: GraphNode[]
  readonly displayNodeCount: number
  readonly displayEdgeCount: number
  readonly totalNodeCount: number
  readonly totalEdgeCount: number
  readonly focusActive: boolean
  readonly focusDepth: GraphDepthValue
  readonly rightPanelOpen: boolean
  readonly onSearchSelectNode: (nodeId: string) => void
  readonly onSelectDepth: (depth: GraphDepthValue) => void
  readonly onEnableFocus: () => void
  readonly onShowFullGraph: () => void
  readonly onToggleRightPanel: () => void
}

const DEPTH_STEPS: readonly GraphDepthValue[] = [1, 2, 3, 4, 5]

export function GraphTopSearchBar({
  searchVisible,
  timelineNodes,
  displayNodeCount,
  displayEdgeCount,
  totalNodeCount,
  totalEdgeCount,
  focusActive,
  focusDepth,
  rightPanelOpen,
  onSearchSelectNode,
  onSelectDepth,
  onEnableFocus,
  onShowFullGraph,
  onToggleRightPanel,
}: GraphTopSearchBarProps) {
  const { t } = useTranslation()

  return (
    <div
      data-testid="graph-nmem-search-bar"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-background/95 px-3 py-2 text-xs"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        {searchVisible && (
          <div className="min-w-0 flex-1 max-w-md">
            <GraphNodeSearch nodes={timelineNodes} onSelectNode={onSearchSelectNode} />
          </div>
        )}
        <span
          data-testid="graph-header-stats"
          className="hidden shrink-0 items-center gap-1 rounded-full border border-border/60 bg-muted/40 px-2.5 py-1 text-[11px] tabular-nums text-muted-foreground sm:inline-flex"
        >
          <span>
            {t("graph.nmem.statsBadge", {
              nodes: displayNodeCount,
              totalNodes: totalNodeCount,
              edges: displayEdgeCount,
              totalEdges: totalEdgeCount,
            })}
          </span>
        </span>
      </div>

      {searchVisible && (
        <div className="flex shrink-0 items-center gap-2">
          {timelineNodes.length > 0 && (
            <div
              data-testid="graph-depth-selector"
              role="group"
              aria-label={t("graph.nmem.depthLabel")}
              className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-muted/50 py-0.5 pl-2.5 pr-1"
            >
              <GitBranch className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="mr-0.5 text-[11px] font-medium text-muted-foreground">
                {t("graph.nmem.depthLabel")}
              </span>
              {DEPTH_STEPS.map((d) => {
                const isActive = focusActive && focusDepth === d
                const hopLabel =
                  d === 1
                    ? t("graph.oneHop", { defaultValue: "1跳" })
                    : d === 2
                      ? t("graph.twoHops", { defaultValue: "2跳" })
                      : t("graph.nmem.depthHopAria", { count: d })
                return (
                  <button
                    key={d}
                    type="button"
                    data-testid={`graph-focus-depth-${d}`}
                    aria-pressed={isActive}
                    aria-label={hopLabel}
                    onClick={() => {
                      if (!focusActive) onEnableFocus()
                      onSelectDepth(d)
                    }}
                    className={`inline-flex h-6 min-w-6 items-center justify-center rounded-full px-1.5 text-[11px] tabular-nums transition-colors ${
                      isActive
                        ? "bg-background font-semibold text-foreground elevation-1 ring-1 ring-primary/30"
                        : "text-muted-foreground hover:bg-background/60 hover:text-foreground"
                    }`}
                  >
                    {focusActive && d <= 2 ? hopLabel : d}
                  </button>
                )
              })}
              <span className="mx-0.5 h-3.5 w-px bg-border/80" aria-hidden="true" />
              <button
                type="button"
                data-testid="graph-show-full-btn"
                aria-pressed={!focusActive}
                onClick={focusActive ? onShowFullGraph : onEnableFocus}
                className={`inline-flex h-6 items-center rounded-full px-2 text-[11px] transition-colors ${
                  !focusActive
                    ? "bg-background font-semibold text-foreground elevation-1"
                    : "text-muted-foreground hover:bg-background/60 hover:text-foreground"
                }`}
              >
                {focusActive
                  ? t("graph.showFullGraph", { defaultValue: "全图" })
                  : t("graph.enableFocus", { defaultValue: "聚焦模式" })}
              </button>
            </div>
          )}

          <button
            type="button"
            data-testid="graph-right-panel-toggle"
            aria-pressed={rightPanelOpen}
            title={rightPanelOpen ? t("graph.nmem.collapsePanel") : t("graph.nmem.expandPanel")}
            aria-label={rightPanelOpen ? t("graph.nmem.collapsePanel") : t("graph.nmem.expandPanel")}
            onClick={onToggleRightPanel}
            className={`inline-flex h-7 w-7 items-center justify-center rounded-lg border transition-colors ${
              rightPanelOpen
                ? "border-primary/40 bg-primary/10 text-primary"
                : "border-border/70 bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
          >
            {rightPanelOpen ? (
              <PanelRightClose className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <PanelRightOpen className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>
        </div>
      )}
    </div>
  )
}

export interface GraphFrostedCanvasBarProps {
  readonly focusActive: boolean
  readonly focusNode: GraphNode | null
  readonly canStepBack: boolean
  readonly selectedMultiCount: number
  readonly showBubbles: boolean
  readonly interactionMode: GraphInteractionMode
  readonly hasActivePath: boolean
  readonly hasSelectedNode: boolean
  readonly isFullscreen: boolean
  readonly onStepBack: () => void
  readonly onClearMultiSelect: () => void
  readonly onClearPath: () => void
  readonly onToggleBubbles: () => void
  readonly onChangeInteractionMode: (mode: GraphInteractionMode) => void
  readonly onExpandSelectedNeighbors: () => void
  readonly onRecenterCamera: () => void
  readonly onToggleFullscreen: () => void
}

function CanvasToolActionGroup({
  showBubbles,
  interactionMode,
  hasSelectedNode,
  isFullscreen,
  onToggleBubbles,
  onChangeInteractionMode,
  onExpandSelectedNeighbors,
  onRecenterCamera,
  onToggleFullscreen,
}: {
  showBubbles: boolean
  interactionMode: GraphInteractionMode
  hasSelectedNode: boolean
  isFullscreen: boolean
  onToggleBubbles: () => void
  onChangeInteractionMode: (mode: GraphInteractionMode) => void
  onExpandSelectedNeighbors: () => void
  onRecenterCamera: () => void
  onToggleFullscreen: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex shrink-0 items-center gap-1">
      <button
        type="button"
        data-testid="graph-toggle-bubbles-btn"
        aria-pressed={showBubbles}
        title={t("graph.nmem.toggleBubblesShortcut")}
        aria-label={t("graph.nmem.toggleBubbles")}
        onClick={onToggleBubbles}
        className={`inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11px] transition-colors ${
          showBubbles
            ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/30"
            : "text-muted-foreground hover:bg-accent hover:text-foreground"
        }`}
      >
        <Layers className="h-3.5 w-3.5" aria-hidden="true" />
        <span className="hidden md:inline">{t("graph.nmem.bubblesShort")}</span>
      </button>

      <span className="mx-0.5 h-4 w-px bg-border/70" aria-hidden="true" />

      <button
        type="button"
        data-testid="graph-mode-pointer-btn"
        aria-pressed={interactionMode === "pointer"}
        title={t("graph.nmem.pointerMode")}
        aria-label={t("graph.nmem.pointerMode")}
        onClick={() => onChangeInteractionMode("pointer")}
        className={`inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors ${
          interactionMode === "pointer"
            ? "bg-accent font-medium text-foreground elevation-1"
            : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
        }`}
      >
        <MousePointer2 className="h-3.5 w-3.5" aria-hidden="true" />
      </button>

      <button
        type="button"
        data-testid="graph-mode-lasso-btn"
        aria-pressed={interactionMode === "lasso"}
        title={t("graph.nmem.lassoModeShortcut")}
        aria-label={t("graph.nmem.lassoMode")}
        onClick={() => onChangeInteractionMode(interactionMode === "lasso" ? "pointer" : "lasso")}
        className={`inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors ${
          interactionMode === "lasso"
            ? "bg-primary/15 text-primary ring-1 ring-primary/30"
            : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
        }`}
      >
        <Lasso className="h-3.5 w-3.5" aria-hidden="true" />
      </button>

      <span className="mx-0.5 h-4 w-px bg-border/70" aria-hidden="true" />

      <button
        type="button"
        data-testid="graph-expand-neighbors-btn"
        disabled={!hasSelectedNode}
        title={t("graph.nmem.expandNeighborsShortcut")}
        aria-label={t("graph.nmem.expandNeighbors")}
        onClick={onExpandSelectedNeighbors}
        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
      >
        <Network className="h-3.5 w-3.5" aria-hidden="true" />
      </button>

      <button
        type="button"
        data-testid="graph-recenter-btn"
        title={t("graph.resetView")}
        aria-label={t("graph.resetView")}
        onClick={onRecenterCamera}
        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        <Crosshair className="h-3.5 w-3.5" aria-hidden="true" />
      </button>

      <button
        type="button"
        data-testid="graph-fullscreen-btn"
        aria-pressed={isFullscreen}
        title={isFullscreen ? t("graph.nmem.exitFullscreen") : t("graph.nmem.enterFullscreen")}
        aria-label={isFullscreen ? t("graph.nmem.exitFullscreen") : t("graph.nmem.enterFullscreen")}
        onClick={onToggleFullscreen}
        className={`inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors ${
          isFullscreen
            ? "bg-accent text-foreground"
            : "text-muted-foreground hover:bg-accent hover:text-foreground"
        }`}
      >
        {isFullscreen ? (
          <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
        )}
      </button>
    </div>
  )
}

export function GraphFrostedCanvasBar({
  focusActive,
  focusNode,
  canStepBack,
  selectedMultiCount,
  showBubbles,
  interactionMode,
  hasActivePath,
  hasSelectedNode,
  isFullscreen,
  onStepBack,
  onClearMultiSelect,
  onClearPath,
  onToggleBubbles,
  onChangeInteractionMode,
  onExpandSelectedNeighbors,
  onRecenterCamera,
  onToggleFullscreen,
}: GraphFrostedCanvasBarProps) {
  const { t } = useTranslation()

  return (
    <div
      data-testid="graph-frosted-toolbar"
      className="absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2 border-b border-border/50 bg-background/75 px-3 py-1.5 text-xs backdrop-blur-md"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
        <span
          data-testid="graph-sampling-badge"
          className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
            focusActive
              ? "bg-primary/12 text-primary"
              : "bg-muted/70 text-muted-foreground"
          }`}
        >
          <Sparkles className="h-3 w-3" aria-hidden="true" />
          {focusActive ? t("graph.nmem.sampledMode") : t("graph.nmem.fullMode")}
        </span>

        {focusActive && focusNode && (
          <span
            className="max-w-44 truncate text-[11px] font-medium text-foreground"
            title={focusNode.label}
          >
            {t("graph.focus", { defaultValue: "焦点" })}: {focusNode.label}
          </span>
        )}

        {canStepBack && (
          <button
            type="button"
            data-testid="graph-trail-back-btn"
            onClick={onStepBack}
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/70 bg-background/80 px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            title={t("graph.nmem.stepBackHint")}
          >
            <ArrowLeft className="h-3 w-3" aria-hidden="true" />
            {t("graph.nmem.stepBack")}
          </button>
        )}

        {selectedMultiCount >= 2 && (
          <span
            data-testid="graph-multiselect-badge"
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-info/40 bg-info/10 px-2 py-0.5 text-[11px] font-medium text-info-foreground"
          >
            {t("graph.nmem.multiSelectedCount", { count: selectedMultiCount })}
            <button
              type="button"
              onClick={onClearMultiSelect}
              aria-label={t("graph.nmem.clearSelection")}
              className="rounded-full p-0.5 hover:bg-info/20"
            >
              <X className="h-2.5 w-2.5" aria-hidden="true" />
            </button>
          </span>
        )}

        {hasActivePath && (
          <button
            type="button"
            data-testid="graph-clear-path-btn"
            onClick={onClearPath}
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-warning/40 bg-warning/10 px-2 py-0.5 text-[11px] font-medium text-warning-foreground hover:bg-warning/20"
          >
            {t("graph.nmem.clearPath")}
            <X className="h-2.5 w-2.5" aria-hidden="true" />
          </button>
        )}
      </div>

      <CanvasToolActionGroup
        showBubbles={showBubbles}
        interactionMode={interactionMode}
        hasSelectedNode={hasSelectedNode}
        isFullscreen={isFullscreen}
        onToggleBubbles={onToggleBubbles}
        onChangeInteractionMode={onChangeInteractionMode}
        onExpandSelectedNeighbors={onExpandSelectedNeighbors}
        onRecenterCamera={onRecenterCamera}
        onToggleFullscreen={onToggleFullscreen}
      />
    </div>
  )
}
