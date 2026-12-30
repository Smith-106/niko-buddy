// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 剧情图谱交互筛选面板（宣纸水墨浮层工作台）：
 * - 画布左上角常驻轻量「交互筛选」胶囊入口，同步 `graphShowFilters`，不触发 Sigma 重建；
 * - 可视化呈现节点类型占比条（支持单选聚焦「仅看」与多选显隐）、关系层筛选芯片（按 NOVEL_RELATION_LABELS 计数）、
 *   连接度快捷档位（全部 / 枢纽 ≥3 / 核心 ≥5）、布局预设与隐藏节点恢复列表。
 */

import { useMemo, useState, type Dispatch, type SetStateAction } from "react"
import { useTranslation } from "react-i18next"
import { Filter, GitFork, Layers, SlidersHorizontal, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { GraphEdge, GraphNode } from "@/lib/wiki-graph"
import {
  UNLABELED_GRAPH_RELATION_KEY,
  type GraphFilterState,
} from "@/lib/graph-filters"
import { LAYOUT_PRESET_ORDER, type GraphLayoutPresetKey } from "@/lib/graph-layout"
import { GRAPH_MODE_LABELS, type GraphMode } from "@/lib/graph-mode"
import { NODE_TYPE_COLORS, hexToRgba } from "@/lib/graph-style"
import { NOVEL_RELATION_LABELS } from "@/lib/novel/memory"

export interface GraphNodeTypeCompositionItem {
  readonly type: string
  readonly label: string
  readonly count: number
  readonly ratio: number
  readonly color: string
}

export interface GraphRelationCompositionItem {
  readonly key: string
  readonly label: string
  readonly count: number
  readonly ratio: number
}

export interface GraphFilterComposition {
  readonly nodeTypes: readonly GraphNodeTypeCompositionItem[]
  readonly relations: readonly GraphRelationCompositionItem[]
  readonly maxTypeCount: number
}

export function deriveGraphFilterComposition(args: {
  typeCounts: Readonly<Record<string, number>>
  nodeTypeLabels: Readonly<Record<string, string>>
  edges: readonly GraphEdge[]
  unlabeledRelationLabel: string
  unlabeledNodeTypeLabel?: string
}): GraphFilterComposition {
  const { typeCounts, nodeTypeLabels, edges, unlabeledRelationLabel, unlabeledNodeTypeLabel } = args
  const totalNodes = Object.values(typeCounts).reduce((sum, n) => sum + (n > 0 ? n : 0), 0)
  const fallbackOtherLabel = unlabeledNodeTypeLabel?.trim() || nodeTypeLabels.other?.trim() || "other"
  const rawTypes = Object.entries(typeCounts)
    .filter(([, count]) => count > 0)
    .map(([type, count]) => {
      const explicitLabel = nodeTypeLabels[type]?.trim()
      const label = explicitLabel || type.trim() || fallbackOtherLabel
      return {
        type,
        label,
        count,
        ratio: totalNodes > 0 ? count / totalNodes : 0,
        color: NODE_TYPE_COLORS[type] ?? "#8c7a6b",
      }
    })
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))

  const maxTypeCount = rawTypes.reduce((mx, item) => Math.max(mx, item.count), 1)

  const relCounts = new Map<string, number>()
  for (const edge of edges) {
    const key = edge.relation && edge.relation.trim() ? edge.relation : UNLABELED_GRAPH_RELATION_KEY
    relCounts.set(key, (relCounts.get(key) ?? 0) + 1)
  }

  const totalEdges = edges.length
  const relations: GraphRelationCompositionItem[] = [...relCounts.entries()]
    .map(([key, count]) => ({
      key,
      label:
        key === UNLABELED_GRAPH_RELATION_KEY
          ? unlabeledRelationLabel
          : (NOVEL_RELATION_LABELS[key] ?? key),
      count,
      ratio: totalEdges > 0 ? count / totalEdges : 0,
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))

  return { nodeTypes: rawTypes, relations, maxTypeCount }
}

/** 统计用户在默认策略之外主动开启的筛选条件数（用于胶囊徽标）。 */
export function countInteractiveFilters(
  filters: GraphFilterState,
  options?: { modeControlsIsolated?: boolean },
): number {
  let count = 0
  if (filters.hiddenTypes.size > 0) count += filters.hiddenTypes.size
  if (filters.hiddenNodeIds.size > 0) count += filters.hiddenNodeIds.size
  if (filters.hiddenRelations && filters.hiddenRelations.size > 0) count += filters.hiddenRelations.size
  if (filters.maxLinks !== undefined) count += 1
  if (filters.minLinks !== undefined) count += 1
  if (filters.hideIsolated && !options?.modeControlsIsolated) count += 1
  return count
}

export interface GraphFilterCanvasTogglePillProps {
  readonly searchVisible: boolean
  readonly filters: GraphFilterState
  readonly modeControlsIsolated?: boolean
  readonly displayNodeCount: number
  readonly displayEdgeCount: number
  readonly onOpen: () => void
}

export function GraphFilterCanvasTogglePill(props: GraphFilterCanvasTogglePillProps) {
  const { searchVisible, filters, modeControlsIsolated = false, displayNodeCount, displayEdgeCount, onOpen } = props
  const { t } = useTranslation()
  const activeCount = countInteractiveFilters(filters, { modeControlsIsolated })

  return (
    <button
      type="button"
      data-testid="graph-filter-canvas-toggle"
      onClick={onOpen}
      className={`absolute ${searchVisible ? "top-14" : "top-3"} left-3 z-20 inline-flex items-center gap-2 rounded-full border border-border bg-background/95 px-3 py-1.5 text-xs font-medium text-foreground elevation-2 backdrop-blur-sm transition-colors hover:border-primary/50 hover:bg-accent/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}
    >
      <SlidersHorizontal className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
      <span>{t("graph.interactiveFilter")}</span>
      {activeCount > 0 ? (
        <span
          data-testid="graph-filter-active-badge"
          className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[0.625rem] font-semibold tabular-nums text-primary-foreground"
        >
          {activeCount}
        </span>
      ) : null}
      <span className="border-l border-border/80 pl-2 text-[0.6875rem] font-normal tabular-nums text-muted-foreground">
        {displayNodeCount} · {displayEdgeCount}
      </span>
    </button>
  )
}

export interface GraphInteractiveFilterPanelProps {
  readonly searchVisible: boolean
  readonly graphMode: GraphMode
  readonly modeControlsStructural: boolean
  readonly modeControlsIsolated: boolean
  readonly filters: GraphFilterState
  readonly effectiveFilters: GraphFilterState
  readonly layoutPreset: GraphLayoutPresetKey
  readonly nodeTypeLabels: Record<string, string>
  readonly typeCounts: Record<string, number>
  readonly nodes: GraphNode[]
  readonly edges: GraphEdge[]
  readonly displayNodeCount: number
  readonly displayEdgeCount: number
  readonly totalEdgeCount: number
  readonly omittedEdgeCount: number
  readonly onResetFilters: () => void
  readonly onChangeFilters: Dispatch<SetStateAction<GraphFilterState>>
  readonly onChangeLayoutPreset: (preset: GraphLayoutPresetKey) => void
  readonly onClose?: () => void
}

const DENSITY_PRESETS: readonly { value: number | undefined; key: string }[] = [
  { value: undefined, key: "graph.densityAll" },
  { value: 3, key: "graph.densityHub" },
  { value: 5, key: "graph.densityCore" },
]

function NodeTypeCompositionSection({
  items,
  maxTypeCount,
  hiddenTypes,
  onChangeFilters,
}: {
  items: readonly GraphNodeTypeCompositionItem[]
  maxTypeCount: number
  hiddenTypes: ReadonlySet<string>
  onChangeFilters: Dispatch<SetStateAction<GraphFilterState>>
}) {
  const { t } = useTranslation()
  const allTypes = useMemo(() => items.map((item) => item.type), [items])

  const handleSoloType = (targetType: string) => {
    onChangeFilters((prev) => {
      const otherTypes = allTypes.filter((type) => type !== targetType)
      const isAlreadySolo =
        !prev.hiddenTypes.has(targetType) &&
        otherTypes.length > 0 &&
        otherTypes.every((type) => prev.hiddenTypes.has(type))
      if (isAlreadySolo) {
        return { ...prev, hiddenTypes: new Set() }
      }
      return { ...prev, hiddenTypes: new Set(otherTypes) }
    })
  }

  return (
    <div className="space-y-1.5" data-testid="graph-node-type-composition">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1 font-medium text-muted-foreground">
          <Layers className="h-3 w-3" aria-hidden="true" />
          {t("graph.nodeTypes")}
        </span>
        {hiddenTypes.size > 0 ? (
          <button
            type="button"
            className="text-[0.6875rem] text-primary hover:underline"
            onClick={() => onChangeFilters((prev) => ({ ...prev, hiddenTypes: new Set() }))}
          >
            {t("graph.showAllTypes")}
          </button>
        ) : null}
      </div>
      <div className="space-y-1">
        {items.map((item) => {
          const checked = !hiddenTypes.has(item.type)
          const widthPct = Math.max(8, Math.round((item.count / maxTypeCount) * 100))
          return (
            <div
              key={item.type}
              className={`group flex items-center gap-1.5 rounded-md border px-2 py-1 transition-colors ${
                checked ? "border-border/70 bg-card/70" : "border-transparent bg-muted/35 opacity-60"
              }`}
            >
              <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  className="shrink-0"
                  checked={checked}
                  onChange={(e) =>
                    onChangeFilters((prev) => {
                      const next = new Set(prev.hiddenTypes)
                      if (e.target.checked) next.delete(item.type)
                      else next.add(item.type)
                      return { ...prev, hiddenTypes: next }
                    })
                  }
                />
                <span
                  className="h-2.5 w-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: item.color }}
                  aria-hidden="true"
                />
                <span className="min-w-0 truncate font-medium text-foreground">{item.label}</span>
              </label>
              <div className="flex w-16 shrink-0 items-center gap-1.5">
                <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full transition-all"
                    style={{ width: `${widthPct}%`, backgroundColor: hexToRgba(item.color, 0.85) }}
                  />
                </div>
                <span className="w-5 text-right tabular-nums text-muted-foreground">{item.count}</span>
              </div>
              {items.length > 1 ? (
                <button
                  type="button"
                  data-testid={`graph-solo-type-${item.type || "other"}`}
                  onClick={() => handleSoloType(item.type)}
                  className="shrink-0 rounded px-1 py-0.5 text-[0.625rem] text-muted-foreground hover:bg-primary/15 hover:text-primary"
                  title={t("graph.soloTypeHint")}
                >
                  {t("graph.soloType")}
                </button>
              ) : null}
            </div>
          )
        })}
      </div>
    </div>
  )
}

const COLLAPSED_RELATION_LIMIT = 12

/** 折叠态最多显示 limit 条关系芯片，但始终将当前已隐藏（激活过滤）的关系浮出，防止过滤项被截断后无法恢复。 */
export function selectVisibleRelationChips(
  relations: readonly GraphRelationCompositionItem[],
  hiddenRelations: ReadonlySet<string> | undefined,
  showAll: boolean,
  limit = COLLAPSED_RELATION_LIMIT,
): { readonly visible: readonly GraphRelationCompositionItem[]; readonly hiddenOverflowCount: number } {
  if (showAll || relations.length <= limit) {
    return { visible: relations, hiddenOverflowCount: 0 }
  }
  if (!hiddenRelations || hiddenRelations.size === 0) {
    return { visible: relations.slice(0, limit), hiddenOverflowCount: relations.length - limit }
  }
  const activeHidden = relations.filter((rel) => hiddenRelations.has(rel.key))
  if (activeHidden.length >= limit) {
    return { visible: activeHidden, hiddenOverflowCount: relations.length - activeHidden.length }
  }
  const nonHiddenBudget = limit - activeHidden.length
  const visible: GraphRelationCompositionItem[] = []
  let nonHiddenTaken = 0
  for (const rel of relations) {
    if (hiddenRelations.has(rel.key)) {
      visible.push(rel)
    } else if (nonHiddenTaken < nonHiddenBudget) {
      visible.push(rel)
      nonHiddenTaken += 1
    }
  }
  return { visible, hiddenOverflowCount: relations.length - visible.length }
}

function RelationChipsSection({
  relations,
  hiddenRelations,
  onChangeFilters,
}: {
  relations: readonly GraphRelationCompositionItem[]
  hiddenRelations: ReadonlySet<string> | undefined
  onChangeFilters: Dispatch<SetStateAction<GraphFilterState>>
}) {
  const { t } = useTranslation()
  const [showAllRelations, setShowAllRelations] = useState(false)
  if (relations.length === 0) return null

  const hiddenCount = hiddenRelations?.size ?? 0
  const { visible, hiddenOverflowCount } = selectVisibleRelationChips(
    relations,
    hiddenRelations,
    showAllRelations,
  )
  const canToggleOverflow =
    hiddenOverflowCount > 0 || (showAllRelations && relations.length > COLLAPSED_RELATION_LIMIT)

  return (
    <div className="space-y-1.5" data-testid="graph-relation-filter-chips">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1 font-medium text-muted-foreground">
          <GitFork className="h-3 w-3" aria-hidden="true" />
          {t("graph.relationFilters")}
        </span>
        {hiddenCount > 0 ? (
          <button
            type="button"
            className="text-[0.6875rem] text-primary hover:underline"
            onClick={() => onChangeFilters((prev) => ({ ...prev, hiddenRelations: undefined }))}
          >
            {t("graph.showAllRelations")}
          </button>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {visible.map((rel) => {
          const isHidden = hiddenRelations?.has(rel.key) ?? false
          return (
            <button
              key={rel.key}
              type="button"
              data-testid={`graph-relation-chip-${rel.key}`}
              aria-pressed={!isHidden}
              onClick={() =>
                onChangeFilters((prev) => {
                  const next = new Set(prev.hiddenRelations ?? [])
                  if (next.has(rel.key)) next.delete(rel.key)
                  else next.add(rel.key)
                  return { ...prev, hiddenRelations: next.size > 0 ? next : undefined }
                })
              }
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[0.6875rem] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                isHidden
                  ? "border-border/60 bg-muted/30 text-muted-foreground line-through opacity-65"
                  : "border-primary/35 bg-primary/10 font-medium text-foreground hover:bg-primary/20"
              }`}
            >
              <span>{rel.label}</span>
              <span className="tabular-nums opacity-75">{rel.count}</span>
            </button>
          )
        })}
        {canToggleOverflow ? (
          <button
            type="button"
            data-testid="graph-relation-toggle-expand"
            aria-expanded={showAllRelations}
            onClick={() => setShowAllRelations((prev) => !prev)}
            className="inline-flex items-center rounded-full border border-border/70 bg-muted/40 px-2 py-0.5 text-[0.6875rem] tabular-nums text-muted-foreground transition-colors hover:border-primary/40 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {showAllRelations
              ? t("settings.sections.changelog.collapse")
              : t("search.showAllPlus", { count: hiddenOverflowCount })}
          </button>
        ) : null}
      </div>
    </div>
  )
}

function GraphVisibilityStatsBox({
  displayNodeCount,
  totalNodeCount,
  displayEdgeCount,
  totalEdgeCount,
  omittedEdgeCount,
}: {
  displayNodeCount: number
  totalNodeCount: number
  displayEdgeCount: number
  totalEdgeCount: number
  omittedEdgeCount: number
}) {
  const { t } = useTranslation()
  const nodePct = totalNodeCount > 0 ? Math.round((displayNodeCount / totalNodeCount) * 100) : 0
  const edgePct = totalEdgeCount > 0 ? Math.round((displayEdgeCount / totalEdgeCount) * 100) : 0

  return (
    <div className="mb-3 rounded-md border border-border/70 bg-muted/35 p-2.5">
      <div className="mb-1.5 flex items-center justify-between text-[0.6875rem] tabular-nums text-muted-foreground">
        <span>
          {t("graph.showingStats", {
            pages: displayNodeCount,
            total: totalNodeCount,
            links: displayEdgeCount,
            totalLinks: totalEdgeCount,
          })}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <div className="h-1.5 overflow-hidden rounded-full bg-muted">
            <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${nodePct}%` }} />
          </div>
          <span className="block text-[0.625rem] tabular-nums text-muted-foreground">
            {t("graph.visibleNodeRatio")} {nodePct}%
          </span>
        </div>
        <div className="space-y-1">
          <div className="h-1.5 overflow-hidden rounded-full bg-muted">
            <div className="h-full rounded-full bg-info transition-all" style={{ width: `${edgePct}%` }} />
          </div>
          <span className="block text-[0.625rem] tabular-nums text-muted-foreground">
            {t("graph.visibleEdgeRatio")} {edgePct}%
          </span>
        </div>
      </div>
      {omittedEdgeCount > 0 ? (
        <span className="mt-1.5 block text-[0.6875rem] text-muted-foreground">
          {t("graph.focusOmitted", { count: omittedEdgeCount })}
        </span>
      ) : null}
    </div>
  )
}

function GraphQuickFilterControls({
  graphMode,
  modeControlsStructural,
  modeControlsIsolated,
  filters,
  effectiveFilters,
  layoutPreset,
  onChangeFilters,
  onChangeLayoutPreset,
}: {
  graphMode: GraphMode
  modeControlsStructural: boolean
  modeControlsIsolated: boolean
  filters: GraphFilterState
  effectiveFilters: GraphFilterState
  layoutPreset: GraphLayoutPresetKey
  onChangeFilters: Dispatch<SetStateAction<GraphFilterState>>
  onChangeLayoutPreset: (preset: GraphLayoutPresetKey) => void
}) {
  const { t } = useTranslation()
  return (
    <>
      <div className="space-y-1.5" data-testid="graph-density-presets">
        <div className="font-medium text-muted-foreground">
          {t("graph.densityPresetLabel")}
        </div>
        <div className="flex items-center gap-1 rounded-lg bg-muted p-0.5" role="group">
          {DENSITY_PRESETS.map((preset) => {
            const active = filters.minLinks === preset.value
            return (
              <button
                key={preset.key}
                type="button"
                data-testid={`graph-density-${preset.value ?? "all"}`}
                aria-pressed={active}
                onClick={() => onChangeFilters((prev) => ({ ...prev, minLinks: preset.value }))}
                className={`flex-1 rounded-md px-2 py-1 text-[0.6875rem] transition-colors ${
                  active ? "bg-background font-medium text-foreground elevation-1" : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {t(preset.key)}
              </button>
            )
          })}
        </div>
      </div>

      <div className="space-y-1.5">
        <div className="font-medium text-muted-foreground">{t("graph.quickFilters")}</div>
        <label className={`flex items-center gap-2 ${modeControlsStructural ? "cursor-not-allowed opacity-50" : ""}`}>
          <input
            type="checkbox"
            checked={effectiveFilters.hideStructural}
            disabled={modeControlsStructural}
            onChange={(e) => onChangeFilters((prev) => ({ ...prev, hideStructural: e.target.checked }))}
          />
          <span>{t("graph.hideIndexOverview")}</span>
          {modeControlsStructural ? (
            <span className="text-xs text-muted-foreground">
              ({t("novel.graph.modeControlHint", { mode: t(`novel.graph.modeLabels.${graphMode}`, { defaultValue: GRAPH_MODE_LABELS[graphMode] }) })})
            </span>
          ) : null}
        </label>
        <label className={`flex items-center gap-2 ${modeControlsIsolated ? "cursor-not-allowed opacity-50" : ""}`}>
          <input
            type="checkbox"
            checked={effectiveFilters.hideIsolated}
            disabled={modeControlsIsolated}
            onChange={(e) => onChangeFilters((prev) => ({ ...prev, hideIsolated: e.target.checked }))}
          />
          <span>{t("graph.hideIsolated")}</span>
          {modeControlsIsolated ? (
            <span className="text-xs text-muted-foreground">
              ({t("novel.graph.modeControlHint", { mode: t(`novel.graph.modeLabels.${graphMode}`, { defaultValue: GRAPH_MODE_LABELS[graphMode] }) })})
            </span>
          ) : null}
        </label>
      </div>

      <div className="space-y-1.5">
        <div className="font-medium text-muted-foreground">
          {t("graph.layoutPreset.label")}
        </div>
        <div className="flex items-center gap-1 rounded-lg bg-muted p-0.5" role="group" aria-label={t("graph.layoutPreset.label")}>
          {LAYOUT_PRESET_ORDER.map((preset) => (
            <button
              key={preset}
              type="button"
              data-testid={`layout-preset-${preset}`}
              className={`flex-1 rounded-md px-2 py-1 ${
                layoutPreset === preset ? "bg-background font-medium text-foreground elevation-1" : "text-muted-foreground hover:text-foreground"
              }`}
              aria-pressed={layoutPreset === preset}
              onClick={() => onChangeLayoutPreset(preset)}
            >
              {t(`graph.layoutPreset.${preset}`, { defaultValue: preset })}
            </button>
          ))}
        </div>
      </div>
    </>
  )
}

function buildNodeByIdMap(nodes: readonly GraphNode[]): ReadonlyMap<string, GraphNode> {
  const map = new Map<string, GraphNode>()
  for (const node of nodes) {
    if (!map.has(node.id)) {
      map.set(node.id, node)
    }
  }
  return map
}

function HiddenNodesSection({
  hiddenNodeIds,
  nodeById,
  onChangeFilters,
}: {
  hiddenNodeIds: ReadonlySet<string>
  nodeById: ReadonlyMap<string, GraphNode>
  onChangeFilters: Dispatch<SetStateAction<GraphFilterState>>
}) {
  const { t } = useTranslation()
  if (hiddenNodeIds.size === 0) return null

  return (
    <div className="space-y-1.5" data-testid="graph-hidden-nodes-section">
      <div className="font-medium text-muted-foreground">{t("graph.hiddenNodes")}</div>
      <div className="max-h-24 space-y-1 overflow-y-auto">
        {[...hiddenNodeIds].map((nodeId) => {
          const node = nodeById.get(nodeId)
          return (
            <div key={nodeId} className="flex min-w-0 items-center justify-between gap-2 rounded bg-muted/50 px-2 py-1">
              <span className="min-w-0 truncate">{node?.label ?? nodeId}</span>
              <button
                type="button"
                data-testid={`graph-restore-node-${nodeId}`}
                className="shrink-0 text-muted-foreground hover:text-foreground"
                onClick={() =>
                  onChangeFilters((prev) => {
                    const next = new Set(prev.hiddenNodeIds)
                    next.delete(nodeId)
                    return { ...prev, hiddenNodeIds: next }
                  })
                }
              >
                {t("graph.show")}
              </button>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function GraphInteractiveFilterPanel(props: GraphInteractiveFilterPanelProps) {
  const { t } = useTranslation()
  const {
    searchVisible, graphMode, modeControlsStructural, modeControlsIsolated, filters,
    effectiveFilters, layoutPreset, nodeTypeLabels, typeCounts, nodes, edges,
    displayNodeCount, displayEdgeCount, totalEdgeCount, omittedEdgeCount,
    onResetFilters, onChangeFilters, onChangeLayoutPreset, onClose,
  } = props

  const composition = useMemo(
    () =>
      deriveGraphFilterComposition({
        typeCounts,
        nodeTypeLabels,
        edges,
        unlabeledRelationLabel: t("graph.unlabeledRelation"),
        unlabeledNodeTypeLabel: t("graph.nodeTypeLabels.other"),
      }),
    [typeCounts, nodeTypeLabels, edges, t],
  )

  const nodeById = useMemo(() => buildNodeByIdMap(nodes), [nodes])

  const activeCount = countInteractiveFilters(filters, { modeControlsIsolated })

  return (
    <div
      data-testid="graph-interactive-filter-panel"
      className={`editorial-paper-sheet subtle-scroll absolute ${searchVisible ? "top-14" : "top-3"} left-3 z-20 max-h-[calc(100%-17.5rem)] w-80 overflow-y-auto bg-background/95 p-3 text-xs elevation-3 backdrop-blur-sm`}
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-semibold text-foreground">
          <Filter className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span>{t("graph.graphFilters")}</span>
          {activeCount > 0 ? (
            <span className="rounded-full bg-primary/15 px-1.5 py-0.5 text-[0.625rem] font-semibold tabular-nums text-primary">
              {activeCount}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="sm" className="h-6 px-1.5 text-xs" onClick={onResetFilters}>
            {t("graph.reset")}
          </Button>
          {onClose ? (
            <button
              type="button"
              data-testid="graph-filter-close"
              onClick={onClose}
              aria-label={t("common.close")}
              className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>

      <GraphVisibilityStatsBox
        displayNodeCount={displayNodeCount}
        totalNodeCount={nodes.length}
        displayEdgeCount={displayEdgeCount}
        totalEdgeCount={totalEdgeCount}
        omittedEdgeCount={omittedEdgeCount}
      />

      <div className="space-y-3">
        <GraphQuickFilterControls
          graphMode={graphMode}
          modeControlsStructural={modeControlsStructural}
          modeControlsIsolated={modeControlsIsolated}
          filters={filters}
          effectiveFilters={effectiveFilters}
          layoutPreset={layoutPreset}
          onChangeFilters={onChangeFilters}
          onChangeLayoutPreset={onChangeLayoutPreset}
        />

        <NodeTypeCompositionSection
          items={composition.nodeTypes}
          maxTypeCount={composition.maxTypeCount}
          hiddenTypes={filters.hiddenTypes}
          onChangeFilters={onChangeFilters}
        />

        <RelationChipsSection
          relations={composition.relations}
          hiddenRelations={filters.hiddenRelations}
          onChangeFilters={onChangeFilters}
        />

        <div className="space-y-1.5">
          <div className="font-medium text-muted-foreground">{t("graph.maxLinks")}</div>
          <div className="flex items-center gap-2">
            <input
              type="number"
              min={0}
              className="h-7 w-20 rounded border bg-background px-2 text-xs"
              value={filters.maxLinks ?? ""}
              onChange={(e) => {
                const raw = e.target.value.trim()
                const value = Number(raw)
                onChangeFilters((prev) => ({
                  ...prev,
                  maxLinks: raw === "" || !Number.isFinite(value) ? undefined : Math.max(0, value),
                }))
              }}
              placeholder={t("graph.allPlaceholder")}
            />
            <span className="text-muted-foreground">{t("graph.maxLinksHint")}</span>
          </div>
        </div>

        <HiddenNodesSection
          hiddenNodeIds={filters.hiddenNodeIds}
          nodeById={nodeById}
          onChangeFilters={onChangeFilters}
        />
      </div>
    </div>
  )
}
