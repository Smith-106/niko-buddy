// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * ForeshadowingPlotTreeCanvas — `@xyflow/react` 懒加载节点画布子模块。
 *
 * 独立拆出以隔离 `xyflow-vendor` 与 `@xyflow/react/dist/style.css`，
 * 仅在用户处于画布形态且宿主支持 `ResizeObserver` 时按需加载，
 * 同时延迟 `useVisualThemePalette` 与 `buildForeshadowingFlowGraph` 计算。
 */

import { memo, useCallback, useEffect, useMemo, useRef, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  useReactFlow,
  type Edge,
  type FitViewOptions,
  type NodeMouseHandler,
  type NodeProps,
  type NodeTypes,
  type ProOptions,
} from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  GitBranch,
  Sparkles,
  X,
} from "lucide-react"
import { logger, toErrorMessage } from "@/lib/utils"
import { useVisualThemePalette } from "@/lib/visual-theme-palette"
import { assignParallelEdgeLanes } from "./canvas-layout-utils"
import { useCanvasPagehideFlush, type CanvasViewportSnapshot } from "./use-canvas-pagehide-flush"
import {
  applyForeshadowingFlowSelection,
  buildForeshadowingFlowGraphBase,
  resolveOverflowPinnedItemId,
  type BranchTreeNodeData,
  type ForeshadowingDebtLevel,
  type ForeshadowingTreeModel,
  type LeafTreeNodeData,
  type MilestoneTreeNodeData,
  type OverflowTreeNodeData,
  type RootTreeNodeData,
} from "./foreshadowing-visual-model"

export interface ForeshadowingPlotTreeCanvasProps {
  readonly tree: ForeshadowingTreeModel
  readonly expandedBranchIds: ReadonlySet<string>
  readonly selectedItemId: string | null
  readonly totalOpen: number
  readonly totalResolved: number
  readonly totalCritical: number
  readonly tall: boolean
  readonly onToggleBranch: (branchId: string) => void
  readonly onSelectItem: (itemId: string) => void
  readonly onJumpToChapter?: (chapter: number) => void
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
      <div className="mt-1.5 flex flex-wrap gap-1.5 text-[0.625rem] tabular-nums text-muted-foreground">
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
        <div className="flex shrink-0 items-center gap-1">
          <span className="rounded-full bg-muted px-1.5 py-0.5 text-[0.625rem] font-medium tabular-nums text-foreground">
            {d.count}
          </span>
          {d.hiddenCount > 0 ? (
            <span
              data-testid={`branch-overflow-badge-${d.branchId}`}
              className="rounded-full border border-warning/50 bg-warning/15 px-1.5 py-0.5 text-[0.625rem] font-medium tabular-nums text-warning-foreground"
            >
              +{d.hiddenCount}
            </span>
          ) : null}
        </div>
      </div>
      <div className="mt-1 flex items-center justify-between gap-2 text-[0.625rem] text-muted-foreground tabular-nums">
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
      <div className="mt-1 flex items-center justify-between gap-2 text-[0.625rem] text-muted-foreground tabular-nums">
        <span>
          {d.status === "resolved"
            ? t("visualStudio.foreshadowingStudio.spanResolved", { start: d.plantedChapter, end: d.endChapter })
            : t("visualStudio.foreshadowingStudio.spanActive", { start: d.plantedChapter, advances: d.advanceCount })}
        </span>
        <span className={`rounded-full border px-1.5 py-0.2 text-[0.5625rem] font-medium ${debtBadgeTone(d.debtLevel)}`}>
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
    <div className={`flex items-center gap-1 rounded-full border px-2.5 py-1 text-[0.6875rem] font-medium shadow-xs ${toneClass}`}>
      <Handle type="target" position={Position.Left} className="!h-1.5 !w-1.5 !bg-primary/70" />
      {icon}
      <span className="whitespace-nowrap">{label}</span>
      <Handle type="source" position={Position.Right} className="!h-1.5 !w-1.5 !bg-primary/70" />
    </div>
  )
})

const OverflowTreeNode = memo(function OverflowTreeNode({ data }: NodeProps) {
  const { t } = useTranslation()
  const d = data as OverflowTreeNodeData
  return (
    <div
      data-testid={`overflow-node-${d.branchId}`}
      className="flex w-64 items-center justify-between gap-2 rounded-lg border border-dashed border-warning/55 bg-warning/10 px-2.5 py-1.5 text-[0.6875rem] text-warning-foreground shadow-xs"
    >
      <Handle type="target" position={Position.Left} className="!h-1.5 !w-1.5 !bg-warning" />
      <span className="font-semibold tabular-nums">+{d.hiddenCount}</span>
      <span className="truncate text-[0.625rem] tabular-nums opacity-90">
        {t("visualStudio.foreshadowingStudio.showingCount", {
          shown: d.visibleCount,
          total: d.totalCount,
        })}
      </span>
    </div>
  )
})

const TREE_NODE_TYPES: NodeTypes = {
  rootNode: RootTreeNode,
  branchNode: BranchTreeNode,
  leafNode: LeafTreeNode,
  overflowNode: OverflowTreeNode,
  milestoneNode: MilestoneTreeNode,
}

const FIT_VIEW_OPTIONS: FitViewOptions = { padding: 0.2 }
const PRO_OPTIONS: ProOptions = { hideAttribution: true }

function styleFlowEdges(edges: readonly Edge[], primaryColor: string, borderColor: string): Edge[] {
  const lanes = assignParallelEdgeLanes(edges)
  return edges.map((edge) => {
    const lane = lanes.get(edge.id)
    return {
      ...edge,
      markerEnd: { type: MarkerType.ArrowClosed, width: 11, height: 11, color: primaryColor },
      style: { stroke: borderColor, strokeWidth: 1.5 },
      labelStyle: lane && lane.labelOffsetY !== 0 ? { transform: `translateY(${lane.labelOffsetY}px)` } : edge.labelStyle,
    }
  })
}

function FlowViewportAutoFit({
  fitKey,
  containerRef,
}: {
  readonly fitKey: string
  readonly containerRef: RefObject<HTMLDivElement | null>
}) {
  const { fitView } = useReactFlow()
  const prevKeyRef = useRef<string | null>(null)
  const lastSizeRef = useRef<{ width: number; height: number } | null>(null)

  const scheduleFit = useCallback(
    (reason: string) =>
      window.requestAnimationFrame(() => {
        void fitView(FIT_VIEW_OPTIONS).catch((err: unknown) => {
          logger.warn("ForeshadowingPlotTreeCanvas", `fitView failed after ${reason}`, {
            fitKey,
            error: toErrorMessage(err),
          })
        })
      }),
    [fitKey, fitView],
  )

  useEffect(() => {
    if (prevKeyRef.current === null) {
      prevKeyRef.current = fitKey
      return
    }
    if (prevKeyRef.current === fitKey) return
    prevKeyRef.current = fitKey
    const rafId = scheduleFit("layout change")
    return () => window.cancelAnimationFrame(rafId)
  }, [fitKey, scheduleFit])

  useEffect(() => {
    const el = containerRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    let rafId: number | null = null
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect
      if (!rect || rect.width <= 0 || rect.height <= 0) return
      const prev = lastSizeRef.current
      lastSizeRef.current = { width: rect.width, height: rect.height }
      if (!prev) return
      if (Math.abs(rect.width - prev.width) < 8 && Math.abs(rect.height - prev.height) < 8) return
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      rafId = scheduleFit("container resize")
    })
    observer.observe(el)
    return () => {
      observer.disconnect()
      if (rafId !== null) window.cancelAnimationFrame(rafId)
    }
  }, [containerRef, scheduleFit])

  return null
}

export function ForeshadowingPlotTreeCanvas({
  tree,
  expandedBranchIds,
  selectedItemId,
  totalOpen,
  totalResolved,
  totalCritical,
  tall,
  onToggleBranch,
  onSelectItem,
  onJumpToChapter,
}: ForeshadowingPlotTreeCanvasProps) {
  const { t } = useTranslation()
  const palette = useVisualThemePalette()
  const uiFontSizeScale = useWikiStore((s) => s.uiFontSizeScale)
  const layoutScale = Number.isFinite(uiFontSizeScale) && uiFontSizeScale > 1 ? uiFontSizeScale : 1
  const rootTitle = t("visualStudio.foreshadowingStudio.treeRootTitle")
  const containerRef = useRef<HTMLDivElement | null>(null)
  const viewportRef = useRef<CanvasViewportSnapshot | null>(null)
  useCanvasPagehideFlush("foreshadowing-plot-tree", () => viewportRef.current)

  const overflowPinnedId = useMemo(
    () => resolveOverflowPinnedItemId(tree, expandedBranchIds, selectedItemId),
    [expandedBranchIds, selectedItemId, tree],
  )

  const baseGraph = useMemo(
    () =>
      buildForeshadowingFlowGraphBase({
        tree,
        expandedBranchIds,
        pinnedItemId: overflowPinnedId,
        rootTitle,
        totalOpen,
        totalResolved,
        totalCritical,
        layoutScale,
      }),
    [expandedBranchIds, layoutScale, overflowPinnedId, rootTitle, totalCritical, totalOpen, totalResolved, tree],
  )

  const flowSelection = useMemo(
    () => applyForeshadowingFlowSelection(baseGraph, selectedItemId),
    [baseGraph, selectedItemId],
  )

  const styledBaseEdges = useMemo(
    () => styleFlowEdges(baseGraph.edges, palette.primary, palette.border),
    [baseGraph.edges, palette.border, palette.primary],
  )

  const styledEdges = useMemo(() => {
    if (flowSelection.milestoneEdges.length === 0) return styledBaseEdges
    return [
      ...styledBaseEdges,
      ...styleFlowEdges(flowSelection.milestoneEdges, palette.primary, palette.border),
    ]
  }, [flowSelection.milestoneEdges, palette.border, palette.primary, styledBaseEdges])

  const fitKey = useMemo(() => {
    const expandedKey = Array.from(expandedBranchIds).sort().join(",")
    const milestoneKey =
      flowSelection.milestoneCount > 0 ? `${selectedItemId ?? ""}:${flowSelection.milestoneCount}` : ""
    return `${tree.groupBy}|${layoutScale}|${expandedKey}|${milestoneKey}`
  }, [expandedBranchIds, flowSelection.milestoneCount, layoutScale, selectedItemId, tree.groupBy])

  const handleNodeClick = useCallback<NodeMouseHandler>(
    (_evt, node) => {
      if (node.type === "branchNode") {
        onToggleBranch((node.data as BranchTreeNodeData).branchId)
      } else if (node.type === "leafNode") {
        onSelectItem((node.data as LeafTreeNodeData).itemId)
      } else if (node.type === "milestoneNode") {
        const d = node.data as MilestoneTreeNodeData
        if (d.kind !== "overdue") onJumpToChapter?.(d.chapter)
      }
    },
    [onJumpToChapter, onSelectItem, onToggleBranch],
  )

  return (
    <div className="space-y-1.5">
      <p className="text-[0.6875rem] text-muted-foreground">{t("visualStudio.foreshadowingStudio.canvasHint")}</p>
      <div
        ref={containerRef}
        data-testid="foreshadowing-tree-canvas"
        className={`w-full overflow-hidden rounded-xl border border-border/75 bg-background/80 ${
          tall ? "min-h-[540px] h-[clamp(540px,calc(100dvh_-_21rem),1040px)]" : "h-[380px]"
        }`}
      >
        <ReactFlow
          nodes={flowSelection.nodes}
          edges={styledEdges}
          nodeTypes={TREE_NODE_TYPES}
          fitView
          fitViewOptions={FIT_VIEW_OPTIONS}
          minZoom={0.28}
          maxZoom={1.6}
          proOptions={PRO_OPTIONS}
          className={palette.isDark ? "dark" : "light"}
          onMoveEnd={(_event, viewport) => {
            viewportRef.current = { x: viewport.x, y: viewport.y, zoom: viewport.zoom }
          }}
          onNodeClick={handleNodeClick}
        >
          <FlowViewportAutoFit fitKey={fitKey} containerRef={containerRef} />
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

export default ForeshadowingPlotTreeCanvas
