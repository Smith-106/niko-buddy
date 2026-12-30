// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Nowledge Mem (nmem) 风格画布内节点悬浮微卡：
 * 鼠标悬停画布节点时，在画布右下角轻盈浮现关键指标：
 * 节点名、类型胶囊、High Impact 核心枢纽标记、PageRank 影响力进度条、社区归属、连接数与距焦点跳数。
 */

import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Sparkles, Zap, Users, Network, Route, X } from "lucide-react"
import type { CommunityInfo, GraphEdge, GraphNode } from "@/lib/wiki-graph"
import type { PageRankEntry, PageRankResult } from "@/lib/graph-algorithms"
import { COMMUNITY_COLORS, NODE_TYPE_COLORS, getReadableAccentColor, hexToRgba } from "@/lib/graph-style"

export interface GraphHoverChannel {
  readonly emit: (nodeId: string | null) => void
  readonly subscribe: (listener: (nodeId: string | null) => void) => () => void
}

/** 轻量级节点悬停订阅通道：仅重绘右下角悬浮微卡，避免鼠标经过节点时触发整棵 GraphView/Sigma 重绘。 */
export function createGraphHoverChannel(): GraphHoverChannel {
  const listeners = new Set<(nodeId: string | null) => void>()
  return {
    emit(nodeId) {
      for (const listener of listeners) listener(nodeId)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

interface GraphHoverCardProps {
  readonly node: GraphNode
  readonly nodeTypeLabels: Readonly<Record<string, string>>
  readonly community: CommunityInfo | null
  readonly pageRank: PageRankEntry | null
  readonly hopsFromFocus: number | null
  readonly relationCount: number
  readonly isDarkTheme?: boolean
  readonly onDismiss: () => void
  readonly cardRef: React.RefObject<HTMLDivElement | null>
}

function GraphHoverCard({
  node,
  nodeTypeLabels,
  community,
  pageRank,
  hopsFromFocus,
  relationCount,
  isDarkTheme = false,
  onDismiss,
  cardRef,
}: GraphHoverCardProps) {
  const { t } = useTranslation()

  const typeLabel = nodeTypeLabels[node.type] ?? node.type
  const typeColor = NODE_TYPE_COLORS[node.type] ?? "#94a3b8"
  const readableTypeColor = getReadableAccentColor(typeColor, isDarkTheme)
  const communityColor = COMMUNITY_COLORS[Math.abs(node.community) % COMMUNITY_COLORS.length]
  const readableCommunityColor = getReadableAccentColor(communityColor, isDarkTheme)
  const communityName =
    community?.topNodes[0] ?? t("graph.cluster", { id: node.community + 1 })
  const importancePct = pageRank ? pageRank.percent : null

  return (
    <div
      ref={cardRef}
      role="tooltip"
      aria-live="polite"
      tabIndex={-1}
      data-testid="graph-hover-card"
      className="pointer-events-auto absolute right-3 bottom-14 z-50 w-64 rounded-xl border border-border/80 bg-background/95 p-3 text-xs elevation-3 backdrop-blur-md focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="flex items-start gap-2">
        <span
          className="mt-1 inline-block h-2.5 w-2.5 shrink-0 rounded-full"
          style={{
            backgroundColor: typeColor,
            boxShadow: `0 0 8px ${hexToRgba(typeColor, 0.55)}`,
          }}
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-foreground">{node.label}</div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <span
              className="inline-flex items-center rounded-full px-2 py-0.5 text-[0.625rem] font-medium"
              style={{ backgroundColor: hexToRgba(typeColor, 0.14), color: readableTypeColor }}
            >
              {typeLabel}
            </span>
            {pageRank?.isHighImpact && (
              <span className="inline-flex items-center gap-0.5 rounded-full border border-warning/50 bg-warning/10 px-1.5 py-0.5 text-[0.625rem] font-medium text-warning-foreground">
                <Sparkles className="h-2.5 w-2.5" aria-hidden="true" />
                {t("graph.nmem.highImpact")}
              </span>
            )}
          </div>
        </div>
        <button
          type="button"
          data-testid="graph-hover-card-dismiss"
          aria-label={t("graph.nmem.dismissTooltip")}
          onClick={onDismiss}
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <X className="h-3 w-3" aria-hidden="true" />
        </button>
      </div>

      <div className="mt-2.5 space-y-1.5 border-t border-border/60 pt-2">
        {importancePct !== null && (
          <div className="space-y-1">
            <div className="flex items-center justify-between text-[0.6875rem]">
              <span className="inline-flex items-center gap-1 text-muted-foreground">
                <Zap className="h-3 w-3 text-warning" aria-hidden="true" />
                {t("graph.nmem.importance")}
              </span>
              <span className="font-semibold tabular-nums text-foreground">{importancePct}%</span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-warning transition-all"
                style={{ width: `${Math.max(6, importancePct)}%` }}
              />
            </div>
          </div>
        )}

        <div className="flex items-center justify-between gap-2 text-[0.6875rem]">
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            <Users className="h-3 w-3" aria-hidden="true" />
            {t("graph.nmem.communityLabel")}
          </span>
          <span
            className="max-w-[130px] truncate font-medium"
            style={{ color: readableCommunityColor }}
          >
            {communityName}
          </span>
        </div>

        <div className="flex items-center justify-between gap-2 text-[0.6875rem]">
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            <Network className="h-3 w-3" aria-hidden="true" />
            {t("graph.nmem.connections")}
          </span>
          <span className="font-medium tabular-nums text-foreground">{relationCount}</span>
        </div>

        {hopsFromFocus !== null && (
          <div className="flex items-center justify-between gap-2 text-[0.6875rem]">
            <span className="inline-flex items-center gap-1 text-muted-foreground">
              <Route className="h-3 w-3" aria-hidden="true" />
              {t("graph.nmem.hopsFromFocus")}
            </span>
            <span className="font-medium tabular-nums text-foreground">
              {hopsFromFocus === 0
                ? t("graph.nmem.focusOrigin")
                : t("graph.nmem.hopsCount", { count: hopsFromFocus })}
            </span>
          </div>
        )}
      </div>
    </div>
  )
}

export interface GraphHoverCardLiveProps {
  readonly channel: GraphHoverChannel
  readonly suppressed: boolean
  readonly isDarkTheme?: boolean
  readonly displayNodes: readonly GraphNode[]
  readonly allEdges: readonly GraphEdge[]
  readonly nodeTypeLabels: Readonly<Record<string, string>>
  readonly communities: readonly CommunityInfo[]
  readonly pageRankResult: PageRankResult | null
  readonly focusActive: boolean
  readonly hopsMap: ReadonlyMap<string, number>
}

export function GraphHoverCardLive({
  channel,
  suppressed,
  isDarkTheme = false,
  displayNodes,
  allEdges,
  nodeTypeLabels,
  communities,
  pageRankResult,
  focusActive,
  hopsMap,
}: GraphHoverCardLiveProps) {
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => channel.subscribe(setHoveredNodeId), [channel])

  useEffect(() => {
    if (!hoveredNodeId || suppressed) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") channel.emit(null)
    }
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (cardRef.current && target && cardRef.current.contains(target)) return
      channel.emit(null)
    }
    window.addEventListener("keydown", handleKeyDown)
    document.addEventListener("mousedown", handlePointerDown)
    return () => {
      window.removeEventListener("keydown", handleKeyDown)
      document.removeEventListener("mousedown", handlePointerDown)
    }
  }, [channel, hoveredNodeId, suppressed])

  const nodeMap = useMemo(() => {
    const map = new Map<string, GraphNode>()
    for (const n of displayNodes) map.set(n.id, n)
    return map
  }, [displayNodes])

  const communityMap = useMemo(() => {
    const map = new Map<number, CommunityInfo>()
    for (const c of communities) map.set(c.id, c)
    return map
  }, [communities])

  const degreeMap = useMemo(() => {
    const map = new Map<string, number>()
    for (const edge of allEdges) {
      map.set(edge.source, (map.get(edge.source) ?? 0) + 1)
      if (edge.target !== edge.source) {
        map.set(edge.target, (map.get(edge.target) ?? 0) + 1)
      }
    }
    return map
  }, [allEdges])

  if (suppressed || !hoveredNodeId) return null
  const node = nodeMap.get(hoveredNodeId) ?? null
  if (!node) return null

  const community = communityMap.get(node.community) ?? null
  const pageRank = pageRankResult ? (pageRankResult.entries.get(node.id) ?? null) : null
  const hopsFromFocus = focusActive ? (hopsMap.get(node.id) ?? null) : null
  const relationCount = degreeMap.get(node.id) ?? 0

  return (
    <GraphHoverCard
      node={node}
      nodeTypeLabels={nodeTypeLabels}
      community={community}
      pageRank={pageRank}
      hopsFromFocus={hopsFromFocus}
      relationCount={relationCount}
      isDarkTheme={isDarkTheme}
      onDismiss={() => channel.emit(null)}
      cardRef={cardRef}
    />
  )
}
