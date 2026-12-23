// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * WorldTopologyCanvas — 基于 @xyflow/react 的世界观 13 层拓扑关系画布。
 *
 * 数据完全只读派生自 `WorldBlueprint`（layers + crossRefs），零新真源：
 * - 按 5 大编辑台设定域分列排布 13 层节点；
 * - 将 `blueprint.crossRefs` 渲染为带术语标签的有向平滑连线；
 * - 点击任意节点直跳对应世界设定分组；
 * - jsdom 或零尺寸容器下优雅降级为静态节点卡片网格，保证单测与窄视口零崩溃。
 */

import { memo, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import { ArrowRight, Network } from "lucide-react"
import type { WorldBlueprint, WorldLayer } from "@/lib/novel/canon"
import { isRequiredWorldLayer } from "./world-library-helpers"
import {
  WORLD_EDITORIAL_LAYER_GROUPS,
  type WorldEditorialSectionId,
  type WorldLayerGroupId,
} from "./world-library-editorial"
import { useVisualThemePalette } from "@/lib/visual-theme-palette"
import { assignParallelEdgeLanes, IncrementalNodeBBoxCache } from "./canvas-layout-utils"
import { loadCanvasLayoutSnapshot, useCanvasPagehideFlush, type CanvasViewportSnapshot } from "./use-canvas-pagehide-flush"

export interface WorldLayerFlowNodeData extends Record<string, unknown> {
  readonly layer: WorldLayer
  readonly label: string
  readonly groupId: WorldLayerGroupId
  readonly groupLabel: string
  readonly count: number
  readonly required: boolean
  readonly previewItems: readonly string[]
  readonly crossRefDegree: number
}

export type WorldLayerFlowNode = Node<WorldLayerFlowNodeData, "worldLayer">

const GROUP_COLUMNS: Record<WorldLayerGroupId, number> = {
  "rules-origin": 0,
  "nature-geo": 1,
  "society-culture": 2,
  "power-politics": 3,
  "history-conflict": 4,
}

const GROUP_ACCENT_CLASS: Record<WorldLayerGroupId, string> = {
  "rules-origin": "border-primary/45 bg-card",
  "nature-geo": "border-success/45 bg-card",
  "society-culture": "border-border bg-card",
  "power-politics": "border-warning/50 bg-card",
  "history-conflict": "border-destructive/40 bg-card",
}

/** 纯函数：根据 WorldBlueprint 生成确定性分列坐标的节点与交叉引用边。 */
export function buildWorldTopologyGraph(
  blueprint: WorldBlueprint,
  t: (key: string, opts?: Record<string, unknown>) => string,
): { nodes: WorldLayerFlowNode[]; edges: Edge[] } {
  const crossRefs = blueprint.crossRefs ?? []
  const degreeMap = new Map<WorldLayer, number>()
  for (const ref of crossRefs) {
    degreeMap.set(ref.from, (degreeMap.get(ref.from) ?? 0) + 1)
    degreeMap.set(ref.to, (degreeMap.get(ref.to) ?? 0) + 1)
  }

  const nodes: WorldLayerFlowNode[] = []
  for (const group of WORLD_EDITORIAL_LAYER_GROUPS) {
    const col = GROUP_COLUMNS[group.id]
    const groupLabel = t(group.titleKey, { defaultValue: group.id })
    group.layers.forEach((layer, rowIdx) => {
      const entries = blueprint.layers[layer] ?? []
      nodes.push({
        id: layer,
        type: "worldLayer",
        position: { x: col * 276 + 20, y: rowIdx * 136 + 24 },
        data: {
          layer,
          label: t(`novel.worldLibrary.layer.${layer}`, { defaultValue: layer }),
          groupId: group.id,
          groupLabel,
          count: entries.length,
          required: isRequiredWorldLayer(layer),
          previewItems: entries.slice(0, 2),
          crossRefDegree: degreeMap.get(layer) ?? 0,
        },
      })
    })
  }

  const edges: Edge[] = crossRefs.map((ref, idx) => ({
    id: `world-ref-${ref.from}-${ref.to}-${idx}`,
    source: ref.from,
    target: ref.to,
    label: ref.term,
    type: "smoothstep",
    animated: true,
    markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
    style: { strokeWidth: 1.75 },
    labelStyle: { fontSize: 12, fontWeight: 600 },
  }))

  return { nodes, edges }
}

const WorldLayerNodeCard = memo(function WorldLayerNodeCard({
  data,
  selected,
}: NodeProps<WorldLayerFlowNode>) {
  const { t } = useTranslation()
  const emptyRequired = data.required && data.count === 0
  return (
    <div
      data-testid={`world-topology-node-${data.layer}`}
      className={`w-[204px] rounded-xl border px-3 py-2.5 text-xs transition-colors elevation-1 ${
        selected
          ? "border-primary ring-2 ring-primary/25 bg-card"
          : emptyRequired
            ? "border-warning/60 bg-warning/10"
            : data.count > 0
              ? GROUP_ACCENT_CLASS[data.groupId]
              : "border-dashed border-border/75 bg-muted/35 text-muted-foreground"
      }`}
    >
      <Handle type="target" position={Position.Left} className="!h-2 !w-2 !bg-primary" />
      <div className="flex items-center justify-between gap-1.5">
        <span className="truncate font-semibold text-foreground">{data.label}</span>
        <span className="shrink-0 rounded-full bg-secondary px-1.5 py-0.5 text-xs tabular-nums text-foreground">
          {data.count}
        </span>
      </div>
      <div className="mt-0.5 flex items-center justify-between gap-1 text-xs text-muted-foreground">
        <span className="truncate">{data.groupLabel}</span>
        {data.crossRefDegree > 0 ? (
          <span className="shrink-0 text-primary">
            {t("novel.worldLibrary.topology.linkBadge", { count: data.crossRefDegree })}
          </span>
        ) : null}
      </div>
      {data.previewItems.length > 0 ? (
        <ul className="mt-1.5 space-y-0.5 border-t border-border/55 pt-1 text-xs text-muted-foreground">
          {data.previewItems.map((entry, idx) => (
            <li key={`${data.layer}-${idx}`} className="truncate">
              · {entry}
            </li>
          ))}
        </ul>
      ) : null}
      <Handle type="source" position={Position.Right} className="!h-2 !w-2 !bg-primary" />
    </div>
  )
})

const NODE_TYPES: NodeTypes = {
  worldLayer: WorldLayerNodeCard,
}

function canRenderReactFlow(): boolean {
  return typeof window !== "undefined" && typeof ResizeObserver !== "undefined"
}

export interface WorldTopologySectionProps {
  readonly blueprint: WorldBlueprint
  readonly onSelectSection: (section: WorldEditorialSectionId) => void
  readonly compact?: boolean
}

const NARROW_CANVAS_MIN_WIDTH = 560

function WorldTopologyFallbackGrid({
  nodes,
  onSelectSection,
}: {
  readonly nodes: readonly WorldLayerFlowNode[]
  readonly onSelectSection: (section: WorldEditorialSectionId) => void
}) {
  return (
    <div
      data-testid="world-topology-fallback"
      className="grid grid-cols-1 gap-2 @[22rem]/main:grid-cols-2 @[36rem]/main:grid-cols-3 @[56rem]/main:grid-cols-5"
    >
      {nodes.map((node) => (
        <button
          key={node.id}
          type="button"
          data-testid={`world-topology-node-${node.data.layer}`}
          onClick={() => onSelectSection(node.data.groupId)}
          className="editorial-press flex flex-col gap-1 rounded-lg bg-secondary/35 p-2.5 text-left text-xs transition-colors hover:bg-accent/60"
        >
          <div className="flex items-center justify-between gap-1">
            <span className="truncate font-semibold text-foreground">{node.data.label}</span>
            <span className="tabular-nums text-muted-foreground">{node.data.count}</span>
          </div>
          <span className="truncate text-xs text-muted-foreground">{node.data.groupLabel}</span>
        </button>
      ))}
    </div>
  )
}

function useSectionWidth(sectionRef: React.RefObject<HTMLElement | null>): number {
  const [containerWidth, setContainerWidth] = useState<number>(0)
  useEffect(() => {
    const el = sectionRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    const updateWidth = () => {
      const next = Math.round(el.getBoundingClientRect().width)
      if (next > 0) setContainerWidth(next)
    }
    updateWidth()
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width
      if (typeof width === "number" && width > 0) setContainerWidth(Math.round(width))
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [sectionRef])
  return containerWidth
}

export function WorldTopologySection({
  blueprint,
  onSelectSection,
  compact = false,
}: WorldTopologySectionProps) {
  const { t } = useTranslation()
  const palette = useVisualThemePalette()
  const sectionRef = useRef<HTMLElement | null>(null)
  const initialViewport = useMemo(() => loadCanvasLayoutSnapshot("world-topology"), [])
  const viewportRef = useRef<CanvasViewportSnapshot | null>(initialViewport)
  const bboxCacheRef = useRef<IncrementalNodeBBoxCache | null>(null)
  const containerWidth = useSectionWidth(sectionRef)
  const [forceCanvas, setForceCanvas] = useState(false)
  const { nodes, edges } = useMemo(() => buildWorldTopologyGraph(blueprint, t), [blueprint, t])
  const filledCount = useMemo(() => nodes.filter((n) => n.data.count > 0).length, [nodes])
  const crossRefCount = blueprint.crossRefs?.length ?? 0
  const flowCapable = canRenderReactFlow()

  useCanvasPagehideFlush("world-topology", () => viewportRef.current, flowCapable)

  useEffect(() => {
    if (!bboxCacheRef.current) bboxCacheRef.current = new IncrementalNodeBBoxCache()
    bboxCacheRef.current.syncNodes(
      nodes.map((n) => ({ id: n.id, x: n.position.x, y: n.position.y, width: 204, height: 92 })),
      `world:${palette.isDark ? "dark" : "light"}:${compact ? "c" : "f"}`,
    )
  }, [compact, nodes, palette.isDark])

  const isNarrow = containerWidth > 0 && containerWidth < NARROW_CANVAS_MIN_WIDTH
  const flowEnabled = flowCapable && (!isNarrow || forceCanvas)

  const styledEdges = useMemo<Edge[]>(() => {
    const lanes = assignParallelEdgeLanes(edges)
    return edges.map((edge) => {
      const lane = lanes.get(edge.id)
      const laneOffset = lane?.offsetPx ?? 0
      return {
        ...edge,
        zIndex: 10,
        pathOptions: laneOffset !== 0 ? { offset: 20 + Math.abs(laneOffset) } : undefined,
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: palette.primary },
        style: { stroke: palette.primary, strokeWidth: 1.75 },
        labelStyle: {
          fill: palette.foreground,
          fontSize: 12,
          fontWeight: 600,
          transform: lane && lane.labelOffsetY !== 0 ? `translateY(${lane.labelOffsetY}px)` : undefined,
        },
        labelBgStyle: { fill: palette.card, fillOpacity: 0.98, stroke: palette.border },
        labelBgPadding: [6, 3] as [number, number],
        labelBgBorderRadius: 6,
      }
    })
  }, [edges, palette])

  return (
    <section
      ref={sectionRef}
      aria-label={t("novel.worldLibrary.topology.title")}
      data-testid="world-topology-section"
      className="editorial-paper-sheet flex flex-col gap-3 p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/65 pb-3">
        <div className="flex min-w-0 items-center gap-2">
          <Network className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <div className="min-w-0">
            <h3 className="text-[15px] font-semibold text-foreground">
              {t("novel.worldLibrary.topology.title")}
            </h3>
            <p className="text-xs text-muted-foreground">
              {t("novel.worldLibrary.topology.subtitle", {
                filled: filledCount,
                total: nodes.length,
                links: crossRefCount,
              })}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {flowCapable && isNarrow ? (
            <button
              type="button"
              data-testid="world-topology-toggle-mode"
              onClick={() => setForceCanvas((prev) => !prev)}
              className="editorial-press inline-flex shrink-0 items-center gap-1 rounded-full border border-border/75 bg-background px-3 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
            >
              <span>
                {forceCanvas
                  ? t("novel.worldLibrary.topology.showCardGrid")
                  : t("novel.worldLibrary.topology.showInteractiveGraph")}
              </span>
            </button>
          ) : null}
          <button
            type="button"
            data-testid="world-topology-manage-refs-btn"
            onClick={() => onSelectSection("people-relations")}
            className="editorial-press inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-card px-3 py-1 text-xs font-semibold text-foreground transition-colors hover:bg-accent/60"
          >
            <span>{t("novel.worldLibrary.topology.manageRefs")}</span>
            <ArrowRight className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      </div>

      {flowEnabled ? (
        <div
          data-testid="world-topology-canvas"
          className={`w-full max-w-full overflow-hidden rounded-xl border border-border/75 bg-background/60 ${compact ? "h-[360px]" : "h-[420px]"}`}
        >
          <ReactFlow
            nodes={nodes}
            edges={styledEdges}
            nodeTypes={NODE_TYPES}
            className={palette.isDark ? "dark" : "light"}
            defaultViewport={initialViewport ? { x: initialViewport.x, y: initialViewport.y, zoom: initialViewport.zoom } : undefined}
            fitView={!initialViewport}
            fitViewOptions={{ padding: 0.28 }}
            minZoom={0.15}
            maxZoom={1.5}
            nodesDraggable={false}
            nodesConnectable={false}
            proOptions={{ hideAttribution: true }}
            onMoveEnd={(_event, viewport) => {
              viewportRef.current = { x: viewport.x, y: viewport.y, zoom: viewport.zoom }
            }}
            onNodeClick={(_event, node) => {
              const groupId = (node.data as WorldLayerFlowNodeData)?.groupId
              if (groupId) onSelectSection(groupId)
            }}
          >
            <Background color={palette.border} gap={20} size={1} />
            <Controls position="top-right" orientation="horizontal" showInteractive={false} />
          </ReactFlow>
        </div>
      ) : (
        <WorldTopologyFallbackGrid nodes={nodes} onSelectSection={onSelectSection} />
      )}
    </section>
  )
}
