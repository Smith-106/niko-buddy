// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Nowledge Mem (nmem) 风格右侧检查器 & 算法双标签工作台（Graph Algo | Inspection）：
 * - 默认常驻右栏（可一键折叠），与主画布形成 72% / 28% 黄金比例；
 * - Inspection Tab：单选内嵌升级版 NodeInspectorDrawer（含社区卡片、影响力进度条、建立连线、扩展邻域）；
 *   多选/套索态展示共同邻居与一键最短路径；空选态展示交互速览；
 * - Graph Algo Tab：Louvain 社区聚类、PageRank 核心度、最短路径与结构洞察。
 */

import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import { Cpu, Eye, Network, Route, Sparkles, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useStudioTabs } from "@/components/ui/studio-tabs"
import type { CommunityInfo, GraphEdge, GraphNode } from "@/lib/wiki-graph"
import { findSharedNeighbors, type PageRankEntry, type PageRankResult, type ShortestPathResult } from "@/lib/graph-algorithms"
import type { KnowledgeGap, SurprisingConnection } from "@/lib/graph-insights"
import { NodeInspectorDrawer } from "./node-inspector-drawer"
import { GraphAlgoPanel } from "./graph-algo-panel"
import { GraphConnectModal } from "./graph-connect-modal"

export type GraphRightTab = "algo" | "inspection"

const GRAPH_RIGHT_TABS: readonly GraphRightTab[] = ["algo", "inspection"]
const GRAPH_RIGHT_TAB_ITEMS = [
  { id: "algo", testId: "graph-tab-algo", icon: Cpu, labelKey: "graph.nmem.tabAlgo" },
  { id: "inspection", testId: "graph-tab-inspection", icon: Eye, labelKey: "graph.nmem.tabInspection" },
] as const

export interface GraphRightWorkbenchProps {
  readonly open: boolean
  readonly activeTab: GraphRightTab
  readonly isDarkTheme?: boolean
  readonly projectPath: string
  readonly inspectorNode: GraphNode | null
  readonly selectedNodeIds: readonly string[]
  readonly nodes: GraphNode[]
  readonly edges: GraphEdge[]
  readonly communities: readonly CommunityInfo[]
  readonly nodeTypeLabels: Record<string, string>
  readonly visibleNodeIds: Set<string>
  readonly pageRankResult: PageRankResult | null
  readonly louvainResolution: number
  readonly hasCustomClustering: boolean
  readonly showBubbles: boolean
  readonly colorByCommunity: boolean
  readonly activeCommunityId: number | null
  readonly scaleByPageRank: boolean
  readonly pathStartId: string
  readonly pathEndId: string
  readonly shortestPath: ShortestPathResult | null
  readonly surprisingConns: readonly SurprisingConnection[]
  readonly knowledgeGaps: readonly KnowledgeGap[]
  readonly connectModalOpen: boolean
  readonly onChangeTab: (tab: GraphRightTab) => void
  readonly onSelectNode: (nodeId: string) => void
  readonly onOpenWiki: (path: string) => void
  readonly onCloseInspector: () => void
  readonly onExpandNeighbors: (nodeId: string) => void
  readonly onOpenConnectModal: () => void
  readonly onCloseConnectModal: () => void
  readonly onConnectedRelation: (info: { targetNode: GraphNode; relationLine: string; alreadyExists: boolean }) => void
  readonly onFindPathFromNode: (nodeId: string) => void
  readonly onFindPathBetweenSelected: (startId: string, endId: string) => void
  readonly onClearMultiSelect: () => void
  readonly onSelectCommunityCluster: (communityId: number) => void
  readonly onChangeResolution: (resolution: number) => void
  readonly onComputeClustering: () => void
  readonly onClearClustering: () => void
  readonly onToggleShowBubbles: () => void
  readonly onToggleColorByCommunity: () => void
  readonly onComputePageRank: () => void
  readonly onClearPageRank: () => void
  readonly onToggleScaleByPageRank: () => void
  readonly onChangePathStart: (nodeId: string) => void
  readonly onChangePathEnd: (nodeId: string) => void
  readonly onComputeShortestPath: () => void
  readonly onClearShortestPath: () => void
  readonly onHighlightNodeIds: (ids: Set<string>) => void
  readonly onHideNode: (nodeId: string) => void
}

function MultiSelectInspectionBody({
  selectedNodeIds,
  nodes,
  edges,
  nodeTypeLabels,
  onSelectNode,
  onFindPathBetweenSelected,
  onClearMultiSelect,
}: {
  selectedNodeIds: readonly string[]
  nodes: readonly GraphNode[]
  edges: readonly GraphEdge[]
  nodeTypeLabels: Readonly<Record<string, string>>
  onSelectNode: (nodeId: string) => void
  onFindPathBetweenSelected: (startId: string, endId: string) => void
  onClearMultiSelect: () => void
}) {
  const { t } = useTranslation()
  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes])
  const selectedNodes = useMemo(
    () => selectedNodeIds.map((id) => nodeMap.get(id)).filter((n): n is GraphNode => Boolean(n)),
    [selectedNodeIds, nodeMap],
  )
  const sharedNeighborIds = useMemo(
    () => findSharedNeighbors(edges, selectedNodeIds),
    [edges, selectedNodeIds],
  )

  return (
    <div data-testid="graph-multiselect-inspector" className="space-y-3 p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-foreground">
          {t("graph.nmem.multiSelectedTitle", { count: selectedNodes.length })}
        </span>
        <button
          type="button"
          onClick={onClearMultiSelect}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="h-3 w-3" aria-hidden="true" />
          {t("graph.nmem.clear")}
        </button>
      </div>

      {selectedNodes.length >= 2 && (
        <Button
          type="button"
          size="sm"
          data-testid="graph-multiselect-shortest-path-btn"
          className="h-7 w-full gap-1.5 text-xs"
          onClick={() => onFindPathBetweenSelected(selectedNodes[0].id, selectedNodes[1].id)}
        >
          <Route className="h-3.5 w-3.5" aria-hidden="true" />
          {t("graph.nmem.findPathBetweenFirstTwo")}
        </Button>
      )}

      <div className="space-y-1">
        {selectedNodes.map((n) => (
          <button
            key={n.id}
            type="button"
            onClick={() => onSelectNode(n.id)}
            className="flex w-full items-center justify-between gap-2 rounded-lg border border-border/70 bg-card/70 px-2.5 py-1.5 text-left hover:bg-accent"
          >
            <span className="truncate font-medium text-foreground">{n.label}</span>
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[0.625rem] text-muted-foreground">
              {nodeTypeLabels[n.type] ?? n.type}
            </span>
          </button>
        ))}
      </div>

      <div className="space-y-1.5 border-t border-border/60 pt-2">
        <div className="font-medium text-muted-foreground">
          {t("graph.nmem.sharedNeighbors", { count: sharedNeighborIds.length })}
        </div>
        {sharedNeighborIds.length === 0 ? (
          <div className="text-[0.6875rem] text-muted-foreground">{t("graph.nmem.noSharedNeighbors")}</div>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {sharedNeighborIds.slice(0, 12).map((id) => {
              const target = nodeMap.get(id)
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => onSelectNode(id)}
                  className="rounded-full border border-border/70 bg-background px-2 py-0.5 text-[0.6875rem] text-foreground hover:border-primary/50 hover:text-primary"
                >
                  {target?.label ?? id}
                </button>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

function EmptyInspectionGuide({ onSwitchToAlgo }: { onSwitchToAlgo: () => void }) {
  const { t } = useTranslation()
  return (
    <div data-testid="graph-inspection-empty" className="flex h-full flex-col items-center justify-center gap-3 p-5 text-center text-xs">
      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-primary/10 text-primary">
        <Network className="h-5 w-5" aria-hidden="true" />
      </div>
      <div className="space-y-1">
        <div className="font-semibold text-foreground">{t("graph.nmem.emptyInspectorTitle")}</div>
        <p className="text-[0.6875rem] leading-relaxed text-muted-foreground">
          {t("graph.nmem.emptyInspectorDesc")}
        </p>
      </div>
      <ul className="w-full space-y-1 rounded-xl border border-border/70 bg-muted/30 p-3 text-left text-[0.6875rem] text-muted-foreground">
        <li>• {t("graph.nmem.tipClickNode")}</li>
        <li>• {t("graph.nmem.tipLassoSelect")}</li>
        <li>• {t("graph.nmem.tipShortcutC")}</li>
        <li>• {t("graph.nmem.tipShortcutE")}</li>
      </ul>
      <Button type="button" size="sm" variant="outline" className="h-7 gap-1.5 text-xs" onClick={onSwitchToAlgo}>
        <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
        {t("graph.nmem.openAlgoTab")}
      </Button>
    </div>
  )
}

export function GraphRightWorkbench(props: GraphRightWorkbenchProps) {
  const { t } = useTranslation()
  const workbenchTabs = useStudioTabs<GraphRightTab>({
    ids: GRAPH_RIGHT_TABS,
    activeId: props.activeTab,
    onSelect: props.onChangeTab,
    panelMounted: props.open,
  })
  if (!props.open) return null

  const inspectorPageRank: PageRankEntry | null =
    props.inspectorNode && props.pageRankResult
      ? props.pageRankResult.entries.get(props.inspectorNode.id) ?? null
      : null
  const inspectorCommunity: CommunityInfo | null = props.inspectorNode
    ? props.communities.find((c) => c.id === props.inspectorNode?.community) ?? null
    : null

  return (
    <aside
      data-testid="graph-right-workbench"
      aria-label={t("graph.nmem.workbenchAria")}
      className="flex h-full w-80 shrink-0 flex-col border-l border-border/80 bg-background/95 backdrop-blur-sm"
    >
      <div className="shrink-0 border-b border-border/70 p-2">
        <div
          {...workbenchTabs.getTabListProps(t("graph.nmem.workbenchTabsAria"))}
          className="grid grid-cols-2 gap-1 rounded-lg bg-muted/60 p-0.5 text-xs"
        >
          {GRAPH_RIGHT_TAB_ITEMS.map(({ id, testId, icon: Icon, labelKey }) => (
            <button
              key={id}
              {...workbenchTabs.getTabProps(id)}
              data-testid={testId}
              className={`inline-flex h-7 items-center justify-center gap-1.5 rounded-md px-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                props.activeTab === id
                  ? "bg-background font-semibold text-foreground elevation-1"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Icon className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t(labelKey)}</span>
            </button>
          ))}
        </div>
      </div>

      <div {...workbenchTabs.getTabPanelProps(props.activeTab)} className="flex min-h-0 flex-1 flex-col">
        {props.activeTab === "algo" ? (
          <ScrollArea className="flex-1">
            <GraphAlgoPanel
              nodes={props.nodes}
              communities={props.communities}
              louvainResolution={props.louvainResolution}
              hasCustomClustering={props.hasCustomClustering}
              showBubbles={props.showBubbles}
              colorByCommunity={props.colorByCommunity}
              activeCommunityId={props.activeCommunityId}
              pageRankResult={props.pageRankResult}
              scaleByPageRank={props.scaleByPageRank}
              pathStartId={props.pathStartId}
              pathEndId={props.pathEndId}
              shortestPath={props.shortestPath}
              surprisingConns={props.surprisingConns}
              knowledgeGaps={props.knowledgeGaps}
              onChangeResolution={props.onChangeResolution}
              onComputeClustering={props.onComputeClustering}
              onClearClustering={props.onClearClustering}
              onToggleShowBubbles={props.onToggleShowBubbles}
              onToggleColorByCommunity={props.onToggleColorByCommunity}
              onSelectCommunityCluster={props.onSelectCommunityCluster}
              onComputePageRank={props.onComputePageRank}
              onClearPageRank={props.onClearPageRank}
              onToggleScaleByPageRank={props.onToggleScaleByPageRank}
              onFocusNode={props.onSelectNode}
              onChangePathStart={props.onChangePathStart}
              onChangePathEnd={props.onChangePathEnd}
              onComputeShortestPath={props.onComputeShortestPath}
              onClearShortestPath={props.onClearShortestPath}
              onHighlightNodeIds={props.onHighlightNodeIds}
            />
          </ScrollArea>
        ) : props.inspectorNode ? (
          <div className="flex min-h-0 flex-1 flex-col">
            {props.connectModalOpen && (
              <div className="shrink-0 border-b border-border/60 p-3">
                <GraphConnectModal
                  projectPath={props.projectPath}
                  sourceNode={props.inspectorNode}
                  nodes={props.nodes}
                  nodeTypeLabels={props.nodeTypeLabels}
                  onConnected={props.onConnectedRelation}
                  onClose={props.onCloseConnectModal}
                />
              </div>
            )}
            <NodeInspectorDrawer
              embedded
              isDarkTheme={props.isDarkTheme}
              node={props.inspectorNode}
              nodes={props.nodes}
              edges={props.edges}
              nodeTypeLabels={props.nodeTypeLabels}
              visibleNodeIds={props.visibleNodeIds}
              communityInfo={inspectorCommunity}
              pageRank={inspectorPageRank}
              onSelectNode={props.onSelectNode}
              onOpenWiki={props.onOpenWiki}
              onClose={props.onCloseInspector}
              onSelectCommunity={props.onSelectCommunityCluster}
              onExpandNeighbors={props.onExpandNeighbors}
              onConnectNode={props.onOpenConnectModal}
              onFindPathFromNode={props.onFindPathFromNode}
              onHideNode={props.onHideNode}
            />
          </div>
        ) : props.selectedNodeIds.length >= 2 ? (
          <ScrollArea className="flex-1">
            <MultiSelectInspectionBody
              selectedNodeIds={props.selectedNodeIds}
              nodes={props.nodes}
              edges={props.edges}
              nodeTypeLabels={props.nodeTypeLabels}
              onSelectNode={props.onSelectNode}
              onFindPathBetweenSelected={props.onFindPathBetweenSelected}
              onClearMultiSelect={props.onClearMultiSelect}
            />
          </ScrollArea>
        ) : (
          <EmptyInspectionGuide onSwitchToAlgo={() => props.onChangeTab("algo")} />
        )}
      </div>
    </aside>
  )
}
