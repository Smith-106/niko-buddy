// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  ExternalLink,
  EyeOff,
  FileText,
  Link2,
  Network,
  Route,
  Sparkles,
  Tag,
  Users,
  X,
  Zap,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import type { CommunityInfo, GraphEdge, GraphNode } from "@/lib/wiki-graph"
import type { PageRankEntry } from "@/lib/graph-algorithms"
import { COMMUNITY_COLORS, NODE_TYPE_COLORS, getReadableAccentColor, hexToRgba } from "@/lib/graph-style"
import { logger, toErrorMessage } from "@/lib/utils"

export interface NodeInspectorDrawerProps {
  node: GraphNode | null
  nodes: GraphNode[]
  edges: GraphEdge[]
  /** 节点类型显示名映射（与图例共用），缺省回落到原始 type 键。 */
  nodeTypeLabels?: Record<string, string>
  /** 当前视图实际渲染的节点 id 集合；用于标注“对端被过滤隐藏、点击不会飞入”。 */
  visibleNodeIds?: Set<string>
  /** 为 true 时无外框绝对定位，直接嵌入右侧工作台（nmem 模式）。 */
  embedded?: boolean
  isDarkTheme?: boolean
  communityInfo?: CommunityInfo | null
  pageRank?: PageRankEntry | null
  onSelectNode: (nodeId: string) => void
  onOpenWiki?: (path: string) => void
  onClose: () => void
  onSelectCommunity?: (communityId: number) => void
  onExpandNeighbors?: (nodeId: string) => void
  onConnectNode?: () => void
  onFindPathFromNode?: (nodeId: string) => void
  onHideNode?: (nodeId: string) => void
}

interface RelationItem {
  id: string
  targetNodeId: string
  targetLabel: string
  targetType: string
  relation: string
}

function RelationGroupList({
  direction,
  items,
  nodeTypeLabels,
  visibleNodeIds,
  onSelectNode,
}: {
  direction: "outgoing" | "incoming"
  items: readonly RelationItem[]
  nodeTypeLabels?: Record<string, string>
  visibleNodeIds?: Set<string>
  onSelectNode: (nodeId: string) => void
}) {
  const { t } = useTranslation()
  if (items.length === 0) return null
  const isOut = direction === "outgoing"

  return (
    <div className="space-y-1.5" data-relation-group={direction}>
      <div className="flex items-center gap-1 text-xs font-medium text-muted-foreground">
        {isOut ? (
          <ArrowRight className="h-3 w-3 text-primary" />
        ) : (
          <ArrowLeft className="h-3 w-3 text-muted-foreground" />
        )}
        <span>
          {isOut
            ? t("graph.inspectorOutgoing")
            : t("graph.inspectorIncoming")}
        </span>
        <span className="text-xs text-muted-foreground tabular-nums">({items.length})</span>
      </div>
      <div className="space-y-1">
        {items.map((rel) => (
          <button
            key={rel.id}
            type="button"
            onClick={() => onSelectNode(rel.targetNodeId)}
            className="group flex w-full items-center justify-between gap-2 rounded-lg border bg-card/60 p-2 text-left text-xs transition-colors hover:bg-accent/80 hover:text-foreground"
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate font-medium text-foreground group-hover:text-primary">
                  {rel.targetLabel}
                </span>
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                  {nodeTypeLabels?.[rel.targetType] ?? rel.targetType}
                </span>
                {visibleNodeIds && !visibleNodeIds.has(rel.targetNodeId) && (
                  <span
                    data-testid="inspector-relation-filtered"
                    className="shrink-0 rounded border border-dashed px-1.5 py-0.5 text-xs text-muted-foreground"
                    title={t("graph.inspectorFilteredHint")}
                  >
                    {t("graph.inspectorFiltered")}
                  </span>
                )}
              </div>
              <div className="mt-0.5 truncate text-xs text-muted-foreground">{rel.relation}</div>
            </div>
            {isOut ? (
              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 group-hover:text-primary" />
            ) : (
              <ArrowLeft className="h-3.5 w-3.5 shrink-0 text-muted-foreground/60 transition-transform group-hover:-translate-x-0.5 group-hover:text-primary" />
            )}
          </button>
        ))}
      </div>
    </div>
  )
}

function InspectorActionGrid({
  node,
  onExpandNeighbors,
  onConnectNode,
  onFindPathFromNode,
  onHideNode,
}: {
  node: GraphNode
  onExpandNeighbors?: (nodeId: string) => void
  onConnectNode?: () => void
  onFindPathFromNode?: (nodeId: string) => void
  onHideNode?: (nodeId: string) => void
}) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
  }, [])
  const hasAny = Boolean(onExpandNeighbors || onConnectNode || onFindPathFromNode || onHideNode)
  if (!hasAny) return null

  const handleCopy = () => {
    try {
      const writeResult = navigator.clipboard?.writeText(node.label)
      void Promise.resolve(writeResult).catch((err) => {
        logger.warn("NodeInspectorDrawer", "clipboard writeText rejected", { error: toErrorMessage(err) })
      })
      setCopied(true)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500)
    } catch (err) {
      logger.warn("NodeInspectorDrawer", "clipboard writeText failed", { error: toErrorMessage(err) })
      setCopied(false)
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-2">
      {onExpandNeighbors && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="inspector-expand-btn"
          className="h-7 gap-1 px-2 text-[0.6875rem]"
          onClick={() => onExpandNeighbors(node.id)}
        >
          <Network className="h-3 w-3" aria-hidden="true" />
          {t("graph.nmem.expandShort")}
        </Button>
      )}
      {onConnectNode && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="inspector-connect-btn"
          className="h-7 gap-1 px-2 text-[0.6875rem]"
          onClick={onConnectNode}
        >
          <Link2 className="h-3 w-3" aria-hidden="true" />
          {t("graph.nmem.connectShort")}
        </Button>
      )}
      {onFindPathFromNode && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="inspector-path-btn"
          className="h-7 gap-1 px-2 text-[0.6875rem]"
          onClick={() => onFindPathFromNode(node.id)}
        >
          <Route className="h-3 w-3" aria-hidden="true" />
          {t("graph.nmem.pathShort")}
        </Button>
      )}
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className="h-7 w-7 text-muted-foreground hover:text-foreground"
        title={t("graph.nmem.copyLabel")}
        aria-label={t("graph.nmem.copyLabel")}
        onClick={handleCopy}
      >
        {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
      </Button>
      {onHideNode && (
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="h-7 w-7 text-muted-foreground hover:text-destructive"
          title={t("graph.hideThisNode")}
          aria-label={t("graph.hideThisNode")}
          onClick={() => onHideNode(node.id)}
        >
          <EyeOff className="h-3.5 w-3.5" />
        </Button>
      )}
    </div>
  )
}

function useFloatingInspectorFocus(
  panelRef: React.RefObject<HTMLDivElement | null>,
  onCloseRef: React.MutableRefObject<() => void>,
  nodeId: string | null,
  embedded: boolean,
) {
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const isFloatingOpen = Boolean(nodeId) && !embedded

  useEffect(() => {
    if (!isFloatingOpen) return
    const activeEl = document.activeElement
    previousFocusRef.current =
      activeEl instanceof HTMLElement && !panelRef.current?.contains(activeEl)
        ? activeEl
        : null
    panelRef.current?.focus()
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation()
        onCloseRef.current()
      }
    }
    document.addEventListener("keydown", handleKeyDown)
    return () => {
      document.removeEventListener("keydown", handleKeyDown)
      const prev = previousFocusRef.current
      previousFocusRef.current = null
      if (prev && prev.isConnected) prev.focus()
    }
  }, [isFloatingOpen, panelRef, onCloseRef])

  useEffect(() => {
    if (isFloatingOpen) panelRef.current?.focus()
  }, [nodeId, isFloatingOpen, panelRef])
}

export function NodeInspectorDrawer({
  node,
  nodes,
  edges,
  nodeTypeLabels,
  visibleNodeIds,
  embedded = false,
  isDarkTheme = false,
  communityInfo = null,
  pageRank = null,
  onSelectNode,
  onOpenWiki,
  onClose,
  onSelectCommunity,
  onExpandNeighbors,
  onConnectNode,
  onFindPathFromNode,
  onHideNode,
}: NodeInspectorDrawerProps) {
  const { t } = useTranslation()
  const panelRef = useRef<HTMLDivElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  useFloatingInspectorFocus(panelRef, onCloseRef, node?.id ?? null, embedded)

  const nodeMap = useMemo(() => {
    const map = new Map<string, GraphNode>()
    for (const n of nodes) map.set(n.id, n)
    return map
  }, [nodes])

  const { incoming, outgoing } = useMemo(() => {
    if (!node) return { incoming: [], outgoing: [] }
    const inc: RelationItem[] = []
    const out: RelationItem[] = []
    const fallbackRelation = t("graph.links")
    for (const edge of edges) {
      const relation = edge.relation || fallbackRelation
      if (edge.target === node.id) {
        const sourceNode = nodeMap.get(edge.source)
        inc.push({
          id: `in:${edge.source}->${edge.target}:${relation}`,
          targetNodeId: edge.source,
          targetLabel: sourceNode?.label || edge.source,
          targetType: sourceNode?.type || "unknown",
          relation,
        })
      } else if (edge.source === node.id) {
        const targetNode = nodeMap.get(edge.target)
        out.push({
          id: `out:${edge.source}->${edge.target}:${relation}`,
          targetNodeId: edge.target,
          targetLabel: targetNode?.label || edge.target,
          targetType: targetNode?.type || "unknown",
          relation,
        })
      }
    }
    return { incoming: inc, outgoing: out }
  }, [node, edges, nodeMap, t])

  if (!node) return null

  const totalRelations = incoming.length + outgoing.length
  const typeColor = NODE_TYPE_COLORS[node.type] ?? "#94a3b8"
  const readableTypeColor = getReadableAccentColor(typeColor, isDarkTheme)
  const commColor = COMMUNITY_COLORS[Math.abs(node.community ?? 0) % COMMUNITY_COLORS.length]
  const containerClass = embedded
    ? "flex min-h-0 flex-1 flex-col focus:outline-none"
    : "absolute top-3 right-14 bottom-3 z-20 flex w-80 max-w-[calc(100%-4rem)] flex-col rounded-xl border bg-background/95 elevation-3 backdrop-blur-md animate-in slide-in-from-right-4 duration-200"

  return (
    <div
      role="region"
      aria-label={t("graph.inspectorTitle")}
      ref={panelRef}
      tabIndex={-1}
      data-testid="node-inspector-drawer"
      className={containerClass}
    >
      <div className="flex shrink-0 items-center justify-between border-b px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <Network className="h-4 w-4 shrink-0 text-primary" />
          <h3 className="truncate text-sm font-semibold text-foreground">
            {t("graph.inspectorTitle")}
          </h3>
        </div>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="h-7 w-7 text-muted-foreground hover:text-foreground"
          onClick={onClose}
          aria-label={t("graph.inspectorClose")}
        >
          <X className="h-4 w-4" />
        </Button>
      </div>

      <ScrollArea className="flex-1 px-4 py-3">
        <div className="space-y-2.5 border-b pb-3">
          <div>
            <div className="mb-1 flex items-center gap-1.5">
              <span
                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[0.6875rem] font-medium"
                style={{ backgroundColor: hexToRgba(typeColor, 0.15), color: readableTypeColor }}
              >
                <Tag className="h-3 w-3" />
                <span data-testid="inspector-node-type">
                  {nodeTypeLabels?.[node.type] ??
                    (node.type || t("graph.nodeTypeDefault"))}
                </span>
              </span>
              {pageRank?.isHighImpact && (
                <span className="inline-flex items-center gap-0.5 rounded-full border border-warning/50 bg-warning/10 px-1.5 py-0.5 text-[0.625rem] font-medium text-warning-foreground">
                  <Sparkles className="h-2.5 w-2.5" aria-hidden="true" />
                  {t("graph.nmem.highImpact")}
                </span>
              )}
            </div>
            <h2
              className="break-words text-base font-bold text-foreground"
              data-testid="inspector-node-label"
            >
              {node.label}
            </h2>
          </div>

          {node.community !== undefined && (
            <button
              type="button"
              disabled={!onSelectCommunity}
              onClick={() => onSelectCommunity?.(node.community)}
              className={`flex w-full items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/35 px-2.5 py-2 text-left text-xs ${
                onSelectCommunity ? "cursor-pointer transition-colors hover:border-primary/40 hover:bg-accent/50" : "cursor-default"
              }`}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span
                  className="h-2.5 w-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: commColor }}
                  aria-hidden="true"
                />
                <span className="truncate font-medium text-foreground">
                  {communityInfo?.topNodes[0] ?? `${t("graph.community")} #${node.community}`}
                </span>
              </span>
              <span className="inline-flex shrink-0 items-center gap-1 text-[0.6875rem] text-muted-foreground tabular-nums">
                <Users className="h-3 w-3" />
                {communityInfo ? communityInfo.nodeCount : `#${node.community}`}
              </span>
            </button>
          )}

          <div className="space-y-1.5 rounded-lg border border-border/60 bg-card/40 p-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">
                {t("graph.inspectorLinks")}
              </span>
              <span className="font-semibold tabular-nums text-foreground">
                {node.linkCount ?? totalRelations}
              </span>
            </div>
            {pageRank && (
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1 text-muted-foreground">
                    <Zap className="h-3 w-3 text-warning" aria-hidden="true" />
                    {t("graph.nmem.importance")}
                  </span>
                  <span className="font-semibold tabular-nums text-foreground">{pageRank.percent}%</span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-warning"
                    style={{ width: `${Math.max(6, pageRank.percent)}%` }}
                  />
                </div>
              </div>
            )}
            {node.path && (
              <div className="flex items-center gap-1.5 pt-0.5 text-[0.6875rem] text-muted-foreground">
                <FileText className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate" title={node.path}>
                  {node.path}
                </span>
              </div>
            )}
          </div>

          <InspectorActionGrid
            node={node}
            onExpandNeighbors={onExpandNeighbors}
            onConnectNode={onConnectNode}
            onFindPathFromNode={onFindPathFromNode}
            onHideNode={onHideNode}
          />
        </div>

        <div className="space-y-4 py-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-muted-foreground">
              {t("graph.inspectorRelations")} ({totalRelations})
            </span>
          </div>

          {totalRelations === 0 ? (
            <div className="py-4 text-center text-xs text-muted-foreground">
              {t("graph.inspectorNoRelations")}
            </div>
          ) : (
            <>
              <RelationGroupList
                direction="outgoing"
                items={outgoing}
                nodeTypeLabels={nodeTypeLabels}
                visibleNodeIds={visibleNodeIds}
                onSelectNode={onSelectNode}
              />
              <RelationGroupList
                direction="incoming"
                items={incoming}
                nodeTypeLabels={nodeTypeLabels}
                visibleNodeIds={visibleNodeIds}
                onSelectNode={onSelectNode}
              />
            </>
          )}
        </div>
      </ScrollArea>

      {onOpenWiki && node.path && (
        <div className="shrink-0 border-t bg-muted/20 p-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-full gap-2 text-xs"
            onClick={() => onOpenWiki(node.path)}
          >
            <ExternalLink className="h-3.5 w-3.5" />
            {t("graph.inspectorOpenWiki")}
          </Button>
        </div>
      )}
    </div>
  )
}
