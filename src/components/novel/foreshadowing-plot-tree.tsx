// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * ForeshadowingPlotTree — 双形态剧情伏笔树组件。
 *
 * 支持 3 种聚类口径（按核心人物 / 按起埋卷段 / 按事件与主题脉络）
 * 与 2 种展示形态一键切换：
 * - `canvas`: 基于 `@xyflow/react` 的自由缩放/拖拽思维导图画布（点击枝干可折叠/展开，选中叶节点展开里程碑链）
 * - `outline`: 紧凑可折叠宣纸目录树（适合 200+ 条大书高频滚动检索）
 */

import { memo, useMemo, useState } from "react"
import type { TFunction } from "i18next"
import { useTranslation } from "react-i18next"
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitBranch,
  ListTree,
  Network,
  Sparkles,
  X,
} from "lucide-react"
import { useVisualThemePalette } from "@/lib/visual-theme-palette"
import {
  buildForeshadowingFlowGraph,
  buildForeshadowingTreeModel,
  type BranchTreeNodeData,
  type ForeshadowingChainRow,
  type ForeshadowingDebtLevel,
  type ForeshadowingTreeBranch,
  type ForeshadowingTreeGroupBy,
  type LeafTreeNodeData,
  type MilestoneTreeNodeData,
  type RootTreeNodeData,
} from "./foreshadowing-visual-model"

export type ForeshadowingTreeDisplayMode = "canvas" | "outline"

export interface ForeshadowingPlotTreeProps {
  readonly rows: readonly ForeshadowingChainRow[]
  readonly maxChapter: number
  readonly totalOpen: number
  readonly totalResolved: number
  readonly totalCritical: number
  readonly defaultDisplayMode?: ForeshadowingTreeDisplayMode
  readonly defaultGroupBy?: ForeshadowingTreeGroupBy
  readonly selectedItemId?: string | null
  readonly onSelectItem?: (itemId: string) => void
  readonly onJumpToChapter?: (chapter: number) => void
  readonly tall?: boolean
  readonly showInlineDetail?: boolean
}

function debtBadgeTone(level: ForeshadowingDebtLevel): string {
  switch (level) {
    case "critical": return "border-destructive/50 bg-destructive/10 text-destructive"
    case "warning": return "border-warning/50 bg-warning/15 text-warning-foreground"
    case "resolved": return "border-success/50 bg-success/15 text-success-foreground"
    case "abandoned": return "border-border bg-muted text-muted-foreground"
    default: return "border-primary/40 bg-primary/10 text-primary"
  }
}

function debtDotClass(level: ForeshadowingDebtLevel): string {
  switch (level) {
    case "critical": return "bg-destructive"
    case "warning": return "bg-warning"
    case "resolved": return "bg-success"
    case "abandoned": return "bg-muted-foreground/50"
    default: return "bg-primary"
  }
}

const RootTreeNode = memo(function RootTreeNode({ data }: NodeProps) {
  const { t } = useTranslation()
  const d = data as RootTreeNodeData
  return (
    <div className="editorial-paper-sheet w-52 border-primary/50 px-3 py-2.5 shadow-sm">
      <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
        <GitBranch className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
        <span className="truncate">{d.title}</span>
      </div>
      <div className="mt-1.5 flex flex-wrap gap-1.5 text-[10px] tabular-nums text-muted-foreground">
        <span>{t("visualStudio.foreshadowingStudio.rootTotal", { count: d.total })}</span>
        <span>{t("visualStudio.foreshadowingStudio.rootOpen", { count: d.open })}</span>
        <span>{t("visualStudio.foreshadowingStudio.rootResolved", { count: d.resolved })}</span>
      </div>
      <Handle type="source" position={Position.Right} className="!h-2 !w-2 !bg-primary" />
    </div>
  )
})

const BranchTreeNode = memo(function BranchTreeNode({ data }: NodeProps) {
  const { t } = useTranslation()
  const d = data as BranchTreeNodeData
  return (
    <div
      className={`editorial-paper-sheet w-56 cursor-pointer px-3 py-2 transition-colors ${
        d.criticalCount > 0 ? "border-destructive/45" : "border-border/80"
      }`}
    >
      <Handle type="target" position={Position.Left} className="!h-2 !w-2 !bg-primary/80" />
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {d.expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
          <span className="truncate text-xs font-semibold text-foreground" title={d.label}>
            {d.label}
          </span>
        </div>
        <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-foreground">
          {d.count}
        </span>
      </div>
      <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-muted-foreground tabular-nums">
        <span>{d.chapterRange}</span>
        <span className={d.criticalCount > 0 ? "font-medium text-destructive" : ""}>
          {d.criticalCount > 0
            ? t("visualStudio.foreshadowingStudio.branchCriticalShort", { count: d.criticalCount })
            : t("visualStudio.foreshadowingStudio.branchOpenShort", { count: d.openCount })}
        </span>
      </div>
      <Handle type="source" position={Position.Right} className="!h-2 !w-2 !bg-primary/70" />
    </div>
  )
})

const LeafTreeNode = memo(function LeafTreeNode({ data }: NodeProps) {
  const { t } = useTranslation()
  const d = data as LeafTreeNodeData
  return (
    <div
      className={`w-64 cursor-pointer rounded-lg border px-2.5 py-2 shadow-xs transition-colors ${
        d.selected
          ? "border-primary bg-primary/10"
          : "border-border/80 bg-card hover:border-primary/45"
      }`}
    >
      <Handle type="target" position={Position.Left} className="!h-1.5 !w-1.5 !bg-muted-foreground" />
      <div className="flex items-center gap-1.5">
        <span className={`h-2 w-2 shrink-0 rounded-full ${debtDotClass(d.debtLevel)}`} aria-hidden="true" />
        <span className="truncate text-xs font-medium text-foreground" title={d.name}>
          {d.name}
        </span>
      </div>
      <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-muted-foreground tabular-nums">
        <span>
          {d.status === "resolved"
            ? t("visualStudio.foreshadowingStudio.spanResolved", { start: d.plantedChapter, end: d.endChapter })
            : t("visualStudio.foreshadowingStudio.spanActive", { start: d.plantedChapter, advances: d.advanceCount })}
        </span>
        <span className={`rounded-full border px-1.5 py-0.2 text-[9px] font-medium ${debtBadgeTone(d.debtLevel)}`}>
          {t(`visualStudio.foreshadowingStudio.level.${d.debtLevel}`)}
        </span>
      </div>
      <Handle type="source" position={Position.Right} className="!h-1.5 !w-1.5 !bg-primary/70" />
    </div>
  )
})

const MilestoneTreeNode = memo(function MilestoneTreeNode({ data }: NodeProps) {
  const { t } = useTranslation()
  const d = data as MilestoneTreeNodeData
  const toneClass =
    d.kind === "resolved"
      ? "border-success/60 bg-success/15 text-success-foreground"
      : d.kind === "overdue"
        ? "border-destructive/60 bg-destructive/12 text-destructive"
        : d.kind === "abandoned"
          ? "border-border bg-muted text-muted-foreground"
          : "border-primary/50 bg-card text-foreground"
  const icon =
    d.kind === "resolved" ? (
      <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
    ) : d.kind === "overdue" ? (
      <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
    ) : d.kind === "abandoned" ? (
      <X className="h-3 w-3 shrink-0" aria-hidden="true" />
    ) : (
      <Sparkles className="h-3 w-3 shrink-0 text-primary" aria-hidden="true" />
    )
  const label =
    d.kind === "overdue"
      ? t("visualStudio.foreshadowingStudio.milestoneOverdueShort", { stale: d.staleSpan ?? 0 })
      : t(`visualStudio.foreshadowingStudio.milestoneKind.${d.kind}`, { chapter: d.chapter })

  return (
    <div className={`flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium shadow-xs ${toneClass}`}>
      <Handle type="target" position={Position.Left} className="!h-1.5 !w-1.5 !bg-primary/70" />
      {icon}
      <span className="whitespace-nowrap">{label}</span>
      <Handle type="source" position={Position.Right} className="!h-1.5 !w-1.5 !bg-primary/70" />
    </div>
  )
})

const TREE_NODE_TYPES: NodeTypes = {
  rootNode: RootTreeNode,
  branchNode: BranchTreeNode,
  leafNode: LeafTreeNode,
  milestoneNode: MilestoneTreeNode,
}

function OutlineBranchSection({
  branch,
  expanded,
  selectedItemId,
  showInlineDetail,
  onToggle,
  onSelectItem,
  onJumpToChapter,
  t,
}: {
  readonly branch: ForeshadowingTreeBranch
  readonly expanded: boolean
  readonly selectedItemId: string | null
  readonly showInlineDetail: boolean
  readonly onToggle: () => void
  readonly onSelectItem: (id: string) => void
  readonly onJumpToChapter?: (chapter: number) => void
  readonly t: TFunction
}) {
  return (
    <div
      data-testid={`plot-tree-branch-${branch.id}`}
      className="rounded-lg border border-border/70 bg-background/60"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/35"
      >
        <div className="flex min-w-0 items-center gap-2">
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
          <span className="truncate text-xs font-semibold text-foreground">{branch.label}</span>
          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium tabular-nums text-foreground">
            {branch.rows.length}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2 text-[11px] tabular-nums text-muted-foreground">
          <span className="hidden sm:inline">Ch.{branch.minChapter}–{branch.maxChapter}</span>
          {branch.criticalCount > 0 ? (
            <span className="rounded-full bg-destructive/12 px-1.5 py-0.5 text-[10px] font-medium text-destructive">
              {t("visualStudio.foreshadowingStudio.branchCriticalShort", { count: branch.criticalCount })}
            </span>
          ) : null}
          {branch.resolvedCount > 0 ? (
            <span className="rounded-full bg-success/15 px-1.5 py-0.5 text-[10px] font-medium text-success-foreground">
              {t("visualStudio.foreshadowingStudio.branchResolvedShort", { count: branch.resolvedCount })}
            </span>
          ) : null}
        </div>
      </button>

      {expanded ? (
        <ul className="space-y-1 border-t border-border/50 px-3 py-2">
          {branch.rows.map((row) => {
            const isSelected = selectedItemId === row.item.id
            const advanceChapters = row.milestones.filter((m) => m.kind === "advanced").map((m) => m.chapter)
            return (
              <li
                key={row.item.id}
                className="relative pl-4 before:absolute before:top-0 before:bottom-0 before:left-1.5 before:w-px before:bg-border/75"
              >
                <div
                  className={`rounded-md border px-2.5 py-1.5 transition-colors ${
                    isSelected
                      ? "border-primary/60 bg-primary/8"
                      : "border-border/50 bg-card/75 hover:border-border"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => onSelectItem(row.item.id)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      <span className={`h-2 w-2 shrink-0 rounded-full ${debtDotClass(row.debtLevel)}`} aria-hidden="true" />
                      <span className="truncate text-xs font-medium text-foreground">{row.item.name}</span>
                    </button>
                    <div className="flex shrink-0 items-center gap-1.5 text-[10px] tabular-nums">
                      <span className="text-muted-foreground">
                        Ch.{row.startChapter}
                        {advanceChapters.length > 0 ? ` → ●×${advanceChapters.length}` : ""}
                        {row.item.status === "resolved" ? ` → ✓Ch.${row.endChapter}` : ""}
                      </span>
                      <span className={`rounded-full border px-1.5 py-0.2 text-[10px] font-medium ${debtBadgeTone(row.debtLevel)}`}>
                        {t(`visualStudio.foreshadowingStudio.level.${row.debtLevel}`)}
                      </span>
                    </div>
                  </div>
                  {isSelected && showInlineDetail ? (
                    <div className="mt-1.5 border-t border-border/50 pt-1.5 text-xs">
                      {row.item.description ? <p className="leading-5 text-foreground">{row.item.description}</p> : null}
                      {row.item.notes ? <p className="mt-0.5 text-muted-foreground">{row.item.notes}</p> : null}
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        {row.milestones
                          .filter((m) => m.kind !== "overdue")
                          .map((m, idx) =>
                            onJumpToChapter ? (
                              <button
                                key={`${m.kind}-${m.chapter}-${idx}`}
                                type="button"
                                onClick={() => onJumpToChapter(m.chapter)}
                                className="inline-flex items-center gap-1 rounded-full border border-border/75 bg-background px-2 py-0.5 text-[11px] hover:border-primary/50 hover:text-primary"
                              >
                                <span>{t(`visualStudio.foreshadowingStudio.milestoneKind.${m.kind}`, { chapter: m.chapter })}</span>
                                <ExternalLink className="h-2.5 w-2.5" aria-hidden="true" />
                              </button>
                            ) : (
                              <span
                                key={`${m.kind}-${m.chapter}-${idx}`}
                                className="rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-[11px] text-muted-foreground"
                              >
                                {t(`visualStudio.foreshadowingStudio.milestoneKind.${m.kind}`, { chapter: m.chapter })}
                              </span>
                            ),
                          )}
                      </div>
                    </div>
                  ) : null}
                </div>
              </li>
            )
          })}
        </ul>
      ) : null}
    </div>
  )
}

function PlotTreeToolbar({
  groupBy,
  displayMode,
  onGroupChange,
  onDisplayModeChange,
  onExpandAll,
  onCollapseAll,
  t,
}: {
  readonly groupBy: ForeshadowingTreeGroupBy
  readonly displayMode: ForeshadowingTreeDisplayMode
  readonly onGroupChange: (mode: ForeshadowingTreeGroupBy) => void
  readonly onDisplayModeChange: (mode: ForeshadowingTreeDisplayMode) => void
  readonly onExpandAll: () => void
  readonly onCollapseAll: () => void
  readonly t: TFunction
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div
        role="group"
        aria-label={t("visualStudio.foreshadowingStudio.groupByAria")}
        className="flex flex-wrap items-center gap-1 rounded-full border border-border/75 bg-muted/35 p-0.5 text-[11px]"
      >
        {(["character", "volume", "theme"] as const).map((mode) => (
          <button
            key={mode}
            type="button"
            aria-pressed={groupBy === mode}
            data-testid={`plot-tree-group-${mode}`}
            onClick={() => onGroupChange(mode)}
            className={`rounded-full px-2.5 py-0.5 transition-colors ${
              groupBy === mode
                ? "bg-card font-semibold text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {t(`visualStudio.foreshadowingStudio.groupBy.${mode}`)}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1 text-[11px]">
          <button
            type="button"
            data-testid="plot-tree-expand-all"
            onClick={onExpandAll}
            className="rounded border border-border/70 bg-background px-2 py-0.5 text-muted-foreground hover:text-foreground"
          >
            {t("visualStudio.foreshadowingStudio.expandAll")}
          </button>
          <button
            type="button"
            data-testid="plot-tree-collapse-all"
            onClick={onCollapseAll}
            className="rounded border border-border/70 bg-background px-2 py-0.5 text-muted-foreground hover:text-foreground"
          >
            {t("visualStudio.foreshadowingStudio.collapseAll")}
          </button>
        </div>

        <div
          role="group"
          aria-label={t("visualStudio.foreshadowingStudio.displayModeAria")}
          className="flex items-center gap-1 rounded-full border border-border/75 bg-muted/35 p-0.5 text-[11px]"
        >
          <button
            type="button"
            aria-pressed={displayMode === "canvas"}
            data-testid="plot-tree-mode-canvas"
            onClick={() => onDisplayModeChange("canvas")}
            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 transition-colors ${
              displayMode === "canvas"
                ? "bg-card font-semibold text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Network className="h-3 w-3" aria-hidden="true" />
            <span>{t("visualStudio.foreshadowingStudio.modeCanvas")}</span>
          </button>
          <button
            type="button"
            aria-pressed={displayMode === "outline"}
            data-testid="plot-tree-mode-outline"
            onClick={() => onDisplayModeChange("outline")}
            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 transition-colors ${
              displayMode === "outline"
                ? "bg-card font-semibold text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <ListTree className="h-3 w-3" aria-hidden="true" />
            <span>{t("visualStudio.foreshadowingStudio.modeOutline")}</span>
          </button>
        </div>
      </div>
    </div>
  )
}

function PlotTreeCanvasPanel({
  flowGraph,
  styledEdges,
  tall,
  palette,
  onToggleBranch,
  onSelectItem,
  onJumpToChapter,
  t,
}: {
  readonly flowGraph: ReturnType<typeof buildForeshadowingFlowGraph>
  readonly styledEdges: Array<{ id: string; source: string; target: string; type?: string; animated?: boolean; markerEnd: { type: MarkerType; width: number; height: number; color: string }; style: { stroke: string; strokeWidth: number } }>
  readonly tall: boolean
  readonly palette: ReturnType<typeof useVisualThemePalette>
  readonly onToggleBranch: (branchId: string) => void
  readonly onSelectItem: (itemId: string) => void
  readonly onJumpToChapter?: (chapter: number) => void
  readonly t: TFunction
}) {
  return (
    <div className="space-y-1.5">
      <p className="text-[11px] text-muted-foreground">{t("visualStudio.foreshadowingStudio.canvasHint")}</p>
      <div
        data-testid="foreshadowing-tree-canvas"
        className={`w-full overflow-hidden rounded-xl border border-border/75 bg-background/80 ${tall ? "h-[540px]" : "h-[380px]"}`}
      >
        <ReactFlow
          nodes={flowGraph.nodes}
          edges={styledEdges}
          nodeTypes={TREE_NODE_TYPES}
          fitView
          fitViewOptions={{ padding: 0.18 }}
          minZoom={0.28}
          maxZoom={1.6}
          proOptions={{ hideAttribution: true }}
          className={palette.isDark ? "dark" : "light"}
          onNodeClick={(_evt, node) => {
            if (node.type === "branchNode") {
              onToggleBranch((node.data as BranchTreeNodeData).branchId)
            } else if (node.type === "leafNode") {
              onSelectItem((node.data as LeafTreeNodeData).itemId)
            } else if (node.type === "milestoneNode") {
              const d = node.data as MilestoneTreeNodeData
              if (d.kind !== "overdue") onJumpToChapter?.(d.chapter)
            }
          }}
        >
          <Background color={palette.border} gap={20} size={1} />
          <Controls showInteractive={false} />
          <MiniMap
            pannable
            zoomable
            nodeColor={palette.primary}
            maskColor={palette.isDark ? "rgba(15,23,42,0.45)" : "rgba(248,245,236,0.55)"}
          />
        </ReactFlow>
      </div>
    </div>
  )
}

export function ForeshadowingPlotTree({
  rows,
  maxChapter,
  totalOpen,
  totalResolved,
  totalCritical,
  defaultDisplayMode = "canvas",
  defaultGroupBy = "character",
  selectedItemId = null,
  onSelectItem,
  onJumpToChapter,
  tall = false,
  showInlineDetail = false,
}: ForeshadowingPlotTreeProps) {
  const { t } = useTranslation()
  const palette = useVisualThemePalette()
  const [groupBy, setGroupBy] = useState<ForeshadowingTreeGroupBy>(defaultGroupBy)
  const [displayMode, setDisplayMode] = useState<ForeshadowingTreeDisplayMode>(defaultDisplayMode)
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null)
  const [manualExpanded, setManualExpanded] = useState<Record<string, boolean>>({})

  const effectiveSelectedId = selectedItemId ?? localSelectedId
  const fallbackLabel =
    groupBy === "character"
      ? t("visualStudio.foreshadowingStudio.fallbackCharacter")
      : t("visualStudio.foreshadowingStudio.fallbackTheme")

  const tree = useMemo(
    () =>
      buildForeshadowingTreeModel({
        rows, groupBy, maxChapter, fallbackLabel,
        formatVolumeLabel: (index, start, end) => t("visualStudio.foreshadowingStudio.volumeBranchLabel", { index, start, end }),
      }),
    [fallbackLabel, groupBy, maxChapter, rows, t],
  )

  const expandedSet = useMemo(() => {
    const next = new Set<string>(tree.defaultExpandedIds)
    for (const [id, open] of Object.entries(manualExpanded)) {
      if (open) next.add(id)
      else next.delete(id)
    }
    return next
  }, [manualExpanded, tree.defaultExpandedIds])

  const flowGraph = useMemo(
    () =>
      buildForeshadowingFlowGraph({
        tree, expandedBranchIds: expandedSet, selectedItemId: effectiveSelectedId,
        rootTitle: t("visualStudio.foreshadowingStudio.treeRootTitle"),
        totalOpen, totalResolved, totalCritical,
      }),
    [effectiveSelectedId, expandedSet, t, totalCritical, totalOpen, totalResolved, tree],
  )

  const styledEdges = useMemo(
    () =>
      flowGraph.edges.map((edge) => ({
        ...edge,
        markerEnd: { type: MarkerType.ArrowClosed, width: 11, height: 11, color: palette.primary },
        style: { stroke: palette.border, strokeWidth: 1.5 },
      })),
    [flowGraph.edges, palette.border, palette.primary],
  )

  const handleToggleBranch = (branchId: string) =>
    setManualExpanded((prev) => ({ ...prev, [branchId]: !expandedSet.has(branchId) }))
  const handleExpandAll = () => {
    const next: Record<string, boolean> = {}
    for (const b of tree.branches) next[b.id] = true
    setManualExpanded(next)
  }
  const handleCollapseAll = () => {
    const next: Record<string, boolean> = {}
    for (const b of tree.branches) next[b.id] = false
    setManualExpanded(next)
  }
  const handleSelectItem = (itemId: string) => {
    if (onSelectItem) onSelectItem(itemId)
    else setLocalSelectedId((prev) => (prev === itemId ? null : itemId))
  }
  const flowEnabled = typeof window !== "undefined" && typeof ResizeObserver !== "undefined"

  return (
    <div data-testid="foreshadowing-plot-tree" className="flex flex-col gap-3">
      <PlotTreeToolbar
        groupBy={groupBy}
        displayMode={displayMode}
        onGroupChange={(mode) => { setGroupBy(mode); setManualExpanded({}) }}
        onDisplayModeChange={setDisplayMode}
        onExpandAll={handleExpandAll}
        onCollapseAll={handleCollapseAll}
        t={t}
      />

      {tree.branches.length === 0 ? (
        <div
          data-testid="foreshadowing-tree-empty"
          className="rounded-lg border border-dashed border-border/75 px-4 py-8 text-center text-xs text-muted-foreground"
        >
          {t("visualStudio.foreshadowingStudio.emptyFiltered")}
        </div>
      ) : displayMode === "canvas" && flowEnabled ? (
        <PlotTreeCanvasPanel
          flowGraph={flowGraph}
          styledEdges={styledEdges}
          tall={tall}
          palette={palette}
          onToggleBranch={handleToggleBranch}
          onSelectItem={handleSelectItem}
          onJumpToChapter={onJumpToChapter}
          t={t}
        />
      ) : (
        <div data-testid="foreshadowing-tree-outline" className="space-y-2">
          {tree.branches.map((branch) => (
            <OutlineBranchSection
              key={branch.id}
              branch={branch}
              expanded={expandedSet.has(branch.id)}
              selectedItemId={effectiveSelectedId}
              showInlineDetail={showInlineDetail}
              onToggle={() => handleToggleBranch(branch.id)}
              onSelectItem={handleSelectItem}
              onJumpToChapter={onJumpToChapter}
              t={t}
            />
          ))}
        </div>
      )}
    </div>
  )
}
