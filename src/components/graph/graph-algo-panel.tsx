// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Nowledge Mem (nmem) 风格右侧「图谱算法（Graph Algo）」工作台：
 * 1. 社区聚类（Clustering / Louvain）：Resolution 0.1–3.0 滑块 + 社区气泡/着色开关 + Compute/Clear + 簇列表；
 * 2. 节点影响力（Node Importance / PageRank）：Compute/Clear + 按影响力缩放节点开关 + Top 8 枢纽排行；
 * 3. 最短路径与结构洞察（Path & Insights）：任意两节点最短路径逐跳可视化 + 意外连接/知识缺口。
 */

import { useId, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Layers,
  Link2,
  Play,
  Route,
  Sparkles,
  Trash2,
  Zap,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import type { CommunityInfo, GraphNode } from "@/lib/wiki-graph"
import type { KnowledgeGap, SurprisingConnection } from "@/lib/graph-insights"
import type { PageRankResult, ShortestPathResult } from "@/lib/graph-algorithms"
import { NOVEL_RELATION_LABELS } from "@/lib/novel/memory"
import { COMMUNITY_COLORS } from "@/lib/graph-style"

export interface GraphAlgoPanelProps {
  readonly nodes: readonly GraphNode[]
  readonly communities: readonly CommunityInfo[]
  readonly louvainResolution: number
  readonly hasCustomClustering: boolean
  readonly showBubbles: boolean
  readonly colorByCommunity: boolean
  readonly activeCommunityId: number | null
  readonly pageRankResult: PageRankResult | null
  readonly scaleByPageRank: boolean
  readonly pathStartId: string
  readonly pathEndId: string
  readonly shortestPath: ShortestPathResult | null
  readonly surprisingConns: readonly SurprisingConnection[]
  readonly knowledgeGaps: readonly KnowledgeGap[]
  readonly onChangeResolution: (resolution: number) => void
  readonly onComputeClustering: () => void
  readonly onClearClustering: () => void
  readonly onToggleShowBubbles: () => void
  readonly onToggleColorByCommunity: () => void
  readonly onSelectCommunityCluster: (communityId: number) => void
  readonly onComputePageRank: () => void
  readonly onClearPageRank: () => void
  readonly onToggleScaleByPageRank: () => void
  readonly onFocusNode: (nodeId: string) => void
  readonly onChangePathStart: (nodeId: string) => void
  readonly onChangePathEnd: (nodeId: string) => void
  readonly onComputeShortestPath: () => void
  readonly onClearShortestPath: () => void
  readonly onHighlightNodeIds: (ids: Set<string>) => void
}

function AlgoSwitchRow({
  label,
  checked,
  testId,
  onToggle,
}: {
  label: string
  checked: boolean
  testId: string
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      data-testid={testId}
      onClick={onToggle}
      className="flex w-full items-center justify-between gap-2 rounded-md py-1 text-left text-xs text-foreground hover:text-primary"
    >
      <span>{label}</span>
      <span
        className={`relative inline-flex h-4.5 w-8 shrink-0 items-center rounded-full transition-colors ${
          checked ? "bg-primary" : "bg-muted-foreground/30"
        }`}
      >
        <span
          className={`inline-block h-3.5 w-3.5 rounded-full bg-background shadow-sm transition-transform ${
            checked ? "translate-x-4" : "translate-x-0.5"
          }`}
        />
      </span>
    </button>
  )
}

function ClusterListSection({
  communities,
  activeCommunityId,
  onSelectCommunityCluster,
}: {
  communities: readonly CommunityInfo[]
  activeCommunityId: number | null
  onSelectCommunityCluster: (id: number) => void
}) {
  const { t } = useTranslation()
  if (communities.length === 0) return null
  return (
    <div className="space-y-1 border-t border-border/50 pt-2">
      <div className="text-[0.6875rem] font-medium text-muted-foreground">
        {t("graph.nmem.detectedClusters", { count: communities.length })}
      </div>
      <div className="max-h-36 space-y-1 overflow-y-auto pr-0.5">
        {communities.slice(0, 12).map((comm) => {
          const color = COMMUNITY_COLORS[Math.abs(comm.id) % COMMUNITY_COLORS.length]
          const active = activeCommunityId === comm.id
          return (
            <button
              key={comm.id}
              type="button"
              data-testid={`graph-algo-cluster-${comm.id}`}
              onClick={() => onSelectCommunityCluster(comm.id)}
              className={`flex w-full items-center justify-between gap-2 rounded-lg border px-2 py-1.5 text-left transition-colors ${
                active
                  ? "border-primary/50 bg-primary/10 text-foreground"
                  : "border-transparent bg-background/60 text-muted-foreground hover:bg-accent hover:text-foreground"
              }`}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span
                  className="h-2.5 w-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: color }}
                  aria-hidden="true"
                />
                <span className="truncate font-medium text-foreground">
                  {comm.topNodes[0] ?? t("graph.cluster", { id: comm.id + 1 })}
                </span>
              </span>
              <span className="shrink-0 tabular-nums text-[0.6875rem] text-muted-foreground">
                {comm.nodeCount} · {Math.round(comm.cohesion * 100)}%
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

function ClusteringAlgoCard(props: {
  louvainResolution: number
  hasCustomClustering: boolean
  showBubbles: boolean
  activeCommunityId: number | null
  onChangeResolution: (v: number) => void
  onComputeClustering: () => void
  onClearClustering: () => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(true)

  return (
    <section
      data-testid="graph-algo-clustering-card"
      className="rounded-xl border border-border/80 bg-card/70 text-xs"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-start justify-between gap-2 px-3 py-2.5 text-left"
      >
        <div className="flex items-start gap-2 min-w-0">
          <Layers className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          <div className="min-w-0">
            <div className="font-semibold text-foreground">{t("graph.nmem.clusteringTitle")}</div>
            <div className="text-[0.6875rem] text-muted-foreground">{t("graph.nmem.clusteringSubtitle")}</div>
          </div>
        </div>
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        )}
      </button>

      {open && (
        <div className="space-y-3 border-t border-border/60 px-3 py-2.5">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[0.6875rem]">
              <span className="font-medium text-muted-foreground">{t("graph.nmem.resolutionLabel")}</span>
              <span className="font-semibold tabular-nums text-foreground">
                {props.louvainResolution.toFixed(1)}
              </span>
            </div>
            <input
              type="range"
              min={0.1}
              max={3.0}
              step={0.1}
              value={props.louvainResolution}
              aria-label={t("graph.nmem.resolutionLabel")}
              data-testid="graph-algo-resolution-slider"
              onChange={(e) => props.onChangeResolution(Number(e.target.value))}
              className="h-5 w-full cursor-pointer accent-primary"
            />
            <div className="flex items-center justify-between text-[0.625rem] tabular-nums text-muted-foreground">
              <span>0.1</span>
              <span>1.0</span>
              <span>3.0</span>
            </div>
            <p className="text-[0.6875rem] text-muted-foreground">{t("graph.nmem.resolutionHint")}</p>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <Button
              type="button"
              size="sm"
              data-testid="graph-algo-compute-clustering"
              className="h-7 gap-1 text-xs"
              onClick={props.onComputeClustering}
            >
              <Play className="h-3 w-3" aria-hidden="true" />
              {t("graph.nmem.compute")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="graph-algo-clear-clustering"
              className="h-7 gap-1 text-xs"
              disabled={!props.hasCustomClustering && !props.showBubbles && props.activeCommunityId === null}
              onClick={props.onClearClustering}
            >
              <Trash2 className="h-3 w-3" aria-hidden="true" />
              {t("graph.nmem.clear")}
            </Button>
          </div>
        </div>
      )}
    </section>
  )
}

function PageRankAlgoCard(props: {
  nodes: readonly GraphNode[]
  pageRankResult: PageRankResult | null
  scaleByPageRank: boolean
  onComputePageRank: () => void
  onClearPageRank: () => void
  onToggleScaleByPageRank: () => void
  onFocusNode: (nodeId: string) => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(true)
  const nodeMap = useMemo(() => new Map(props.nodes.map((n) => [n.id, n])), [props.nodes])

  return (
    <section
      data-testid="graph-algo-pagerank-card"
      className="rounded-xl border border-border/80 bg-card/70 text-xs"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-start justify-between gap-2 px-3 py-2.5 text-left"
      >
        <div className="flex items-start gap-2 min-w-0">
          <Zap className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
          <div className="min-w-0">
            <div className="font-semibold text-foreground">{t("graph.nmem.importanceTitle")}</div>
            <div className="text-[0.6875rem] text-muted-foreground">{t("graph.nmem.importanceSubtitle")}</div>
          </div>
        </div>
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        )}
      </button>

      {open && (
        <div className="space-y-2.5 border-t border-border/60 px-3 py-2.5">
          <AlgoSwitchRow
            label={t("graph.nmem.scaleByPageRankSwitch")}
            checked={props.scaleByPageRank}
            testId="graph-algo-scale-pagerank-switch"
            onToggle={props.onToggleScaleByPageRank}
          />

          <div className="grid grid-cols-2 gap-2">
            <Button
              type="button"
              size="sm"
              data-testid="graph-algo-compute-pagerank"
              className="h-7 gap-1 text-xs"
              onClick={props.onComputePageRank}
            >
              <Play className="h-3 w-3" aria-hidden="true" />
              {t("graph.nmem.compute")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="graph-algo-clear-pagerank"
              className="h-7 gap-1 text-xs"
              disabled={!props.pageRankResult}
              onClick={props.onClearPageRank}
            >
              <Trash2 className="h-3 w-3" aria-hidden="true" />
              {t("graph.nmem.clear")}
            </Button>
          </div>

          {props.pageRankResult && props.pageRankResult.ranked.length > 0 && (
            <div className="space-y-1.5 border-t border-border/50 pt-2">
              <div className="text-[0.6875rem] font-medium text-muted-foreground">
                {t("graph.nmem.topHubsTitle")}
              </div>
              {props.pageRankResult.ranked.slice(0, 8).map((entry) => {
                const node = nodeMap.get(entry.nodeId)
                if (!node) return null
                return (
                  <button
                    key={entry.nodeId}
                    type="button"
                    data-testid={`graph-algo-rank-${entry.nodeId}`}
                    onClick={() => props.onFocusNode(entry.nodeId)}
                    className="w-full space-y-1 rounded-lg bg-background/60 px-2 py-1.5 text-left transition-colors hover:bg-accent"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium text-foreground">{node.label}</span>
                      <span className="shrink-0 tabular-nums text-[0.6875rem] text-muted-foreground">
                        {entry.percent}%
                      </span>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                      <div
                        className="h-full rounded-full bg-warning"
                        style={{ width: `${Math.max(8, entry.percent)}%` }}
                      />
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

function ShortestPathResultView({
  shortestPath,
  nodeMap,
  onFocusNode,
}: {
  shortestPath: ShortestPathResult
  nodeMap: ReadonlyMap<string, GraphNode>
  onFocusNode: (id: string) => void
}) {
  const { t } = useTranslation()
  return (
    <div
      data-testid="graph-path-result"
      className="rounded-lg border border-border/70 bg-background/70 p-2 space-y-1.5"
    >
      {!shortestPath.found ? (
        <div className="text-[0.6875rem] text-muted-foreground">{t("graph.nmem.pathNotFound")}</div>
      ) : (
        <>
          <div className="flex items-center justify-between text-[0.6875rem] font-medium text-foreground">
            <span>{t("graph.nmem.pathFoundHops", { count: shortestPath.hops.length })}</span>
          </div>
          <div className="space-y-1">
            {shortestPath.hops.map((hop, idx) => {
              const fromLabel = nodeMap.get(hop.fromId)?.label ?? hop.fromId
              const toLabel = nodeMap.get(hop.toId)?.label ?? hop.toId
              const relText = hop.relation
                ? (NOVEL_RELATION_LABELS[hop.relation] ?? hop.relation)
                : t("graph.links")
              return (
                <div
                  key={`${hop.fromId}-${hop.toId}-${idx}`}
                  className="flex flex-wrap items-center gap-1 text-[0.6875rem]"
                >
                  <button
                    type="button"
                    onClick={() => onFocusNode(hop.fromId)}
                    className="font-medium text-foreground hover:text-primary hover:underline"
                  >
                    {fromLabel}
                  </button>
                  <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[0.625rem] text-primary">
                    {hop.direction === "outgoing" ? "→" : "←"} {relText}
                  </span>
                  <button
                    type="button"
                    onClick={() => onFocusNode(hop.toId)}
                    className="font-medium text-foreground hover:text-primary hover:underline"
                  >
                    {toLabel}
                  </button>
                </div>
              )
            })}
          </div>
        </>
      )}
    </div>
  )
}

function StructureSignalsSection({
  surprisingConns,
  knowledgeGaps,
  onHighlightNodeIds,
}: {
  surprisingConns: readonly SurprisingConnection[]
  knowledgeGaps: readonly KnowledgeGap[]
  onHighlightNodeIds: (ids: Set<string>) => void
}) {
  const { t } = useTranslation()
  if (surprisingConns.length === 0 && knowledgeGaps.length === 0) return null
  return (
    <div className="space-y-1.5 border-t border-border/50 pt-2">
      <div className="flex items-center gap-1 text-[0.6875rem] font-medium text-muted-foreground">
        <Sparkles className="h-3 w-3 text-warning" aria-hidden="true" />
        {t("graph.nmem.structureSignals")}
      </div>
      {surprisingConns.slice(0, 3).map((conn) => (
        <button
          key={conn.key}
          type="button"
          onClick={() => onHighlightNodeIds(new Set([conn.source.id, conn.target.id]))}
          className="flex w-full items-center gap-1.5 rounded-md bg-background/60 px-2 py-1 text-left text-[0.6875rem] hover:bg-accent"
        >
          <Link2 className="h-3 w-3 shrink-0 text-info" aria-hidden="true" />
          <span className="truncate font-medium text-foreground">
            {conn.source.label} ↔ {conn.target.label}
          </span>
        </button>
      ))}
      {knowledgeGaps.slice(0, 3).map((gap) => (
        <button
          key={gap.title}
          type="button"
          onClick={() => onHighlightNodeIds(new Set(gap.nodeIds))}
          className="flex w-full items-center gap-1.5 rounded-md bg-background/60 px-2 py-1 text-left text-[0.6875rem] hover:bg-accent"
        >
          <AlertTriangle className="h-3 w-3 shrink-0 text-warning" aria-hidden="true" />
          <span className="truncate text-foreground">{gap.title}</span>
        </button>
      ))}
    </div>
  )
}

function PathAndInsightsCard(props: {
  nodes: readonly GraphNode[]
  pathStartId: string
  pathEndId: string
  shortestPath: ShortestPathResult | null
  surprisingConns: readonly SurprisingConnection[]
  knowledgeGaps: readonly KnowledgeGap[]
  onChangePathStart: (id: string) => void
  onChangePathEnd: (id: string) => void
  onComputeShortestPath: () => void
  onClearShortestPath: () => void
  onFocusNode: (id: string) => void
  onHighlightNodeIds: (ids: Set<string>) => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(true)
  const nodeMap = useMemo(() => new Map(props.nodes.map((n) => [n.id, n])), [props.nodes])
  const sortedNodes = useMemo(
    () =>
      [...props.nodes].sort(
        (a, b) => (b.linkCount ?? 0) - (a.linkCount ?? 0) || a.label.localeCompare(b.label),
      ),
    [props.nodes],
  )

  return (
    <section
      data-testid="graph-algo-path-card"
      className="rounded-xl border border-border/80 bg-card/70 text-xs"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-start justify-between gap-2 px-3 py-2.5 text-left"
      >
        <div className="flex items-start gap-2 min-w-0">
          <Route className="mt-0.5 h-3.5 w-3.5 shrink-0 text-info" aria-hidden="true" />
          <div className="min-w-0">
            <div className="font-semibold text-foreground">{t("graph.nmem.pathTitle")}</div>
            <div className="text-[0.6875rem] text-muted-foreground">{t("graph.nmem.pathSubtitle")}</div>
          </div>
        </div>
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        )}
      </button>

      {open && (
        <div className="space-y-2.5 border-t border-border/60 px-3 py-2.5">
          <div className="space-y-1.5">
            <select
              aria-label={t("graph.nmem.pathStartLabel")}
              data-testid="graph-path-start-select"
              value={props.pathStartId}
              onChange={(e) => props.onChangePathStart(e.target.value)}
              className="h-7 w-full rounded-md border border-input bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-ring"
            >
              <option value="">{t("graph.nmem.pathStartPlaceholder")}</option>
              {sortedNodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.label}
                </option>
              ))}
            </select>
            <select
              aria-label={t("graph.nmem.pathEndLabel")}
              data-testid="graph-path-end-select"
              value={props.pathEndId}
              onChange={(e) => props.onChangePathEnd(e.target.value)}
              className="h-7 w-full rounded-md border border-input bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-ring"
            >
              <option value="">{t("graph.nmem.pathEndPlaceholder")}</option>
              {sortedNodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.label}
                </option>
              ))}
            </select>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <Button
              type="button"
              size="sm"
              data-testid="graph-path-find-btn"
              className="h-7 gap-1 text-xs"
              disabled={!props.pathStartId || !props.pathEndId || props.pathStartId === props.pathEndId}
              onClick={props.onComputeShortestPath}
            >
              <Route className="h-3 w-3" aria-hidden="true" />
              {t("graph.nmem.findPath")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="graph-path-clear-btn"
              className="h-7 gap-1 text-xs"
              disabled={!props.shortestPath}
              onClick={props.onClearShortestPath}
            >
              <Trash2 className="h-3 w-3" aria-hidden="true" />
              {t("graph.nmem.clear")}
            </Button>
          </div>

          {props.shortestPath && (
            <ShortestPathResultView
              shortestPath={props.shortestPath}
              nodeMap={nodeMap}
              onFocusNode={props.onFocusNode}
            />
          )}

          <StructureSignalsSection
            surprisingConns={props.surprisingConns}
            knowledgeGaps={props.knowledgeGaps}
            onHighlightNodeIds={props.onHighlightNodeIds}
          />
        </div>
      )}
    </section>
  )
}

export function GraphAlgoPanel(props: GraphAlgoPanelProps) {
  const { t } = useTranslation()
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const advancedPanelId = useId()
  const isolatedNodeIds = useMemo(
    () => props.nodes.filter((n) => (n.linkCount ?? 0) === 0).map((n) => n.id),
    [props.nodes],
  )

  return (
    <div data-testid="graph-algo-panel" className="space-y-3 p-3">
      {/* SLIM-30：默认仅突出阵营着色与孤立角色筛选 */}
      <section
        data-testid="graph-algo-quick-card"
        className="space-y-2.5 rounded-xl border border-border/80 bg-card/70 p-3 text-xs"
      >
        <div className="flex items-center gap-2 font-semibold text-foreground">
          <Layers className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span>{t("graph.nmem.quickControlsTitle")}</span>
        </div>

        <div className="space-y-1">
          <AlgoSwitchRow
            label={t("graph.nmem.colorByCommunitySwitch")}
            checked={props.colorByCommunity}
            testId="graph-algo-color-community-switch"
            onToggle={props.onToggleColorByCommunity}
          />
          <AlgoSwitchRow
            label={t("graph.nmem.showCommunitiesSwitch")}
            checked={props.showBubbles}
            testId="graph-algo-show-bubbles-switch"
            onToggle={props.onToggleShowBubbles}
          />
        </div>

        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="graph-algo-isolated-filter-btn"
          className="h-7 w-full gap-1.5 text-xs"
          disabled={isolatedNodeIds.length === 0}
          onClick={() => props.onHighlightNodeIds(new Set(isolatedNodeIds))}
        >
          <AlertTriangle className="h-3 w-3 text-warning" aria-hidden="true" />
          <span>{t("graph.nmem.isolatedFilterAction", { count: isolatedNodeIds.length })}</span>
        </Button>

        <ClusterListSection
          communities={props.communities}
          activeCommunityId={props.activeCommunityId}
          onSelectCommunityCluster={props.onSelectCommunityCluster}
        />
      </section>

      {/* SLIM-30：Louvain / PageRank / 最短路径收纳到高级折叠区 */}
      <div className="rounded-xl border border-border/80 bg-card/50 text-xs">
        <button
          type="button"
          data-testid="graph-algo-advanced-toggle"
          aria-expanded={advancedOpen}
          aria-controls={advancedPanelId}
          onClick={() => setAdvancedOpen((prev) => !prev)}
          className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left font-medium text-muted-foreground hover:text-foreground"
        >
          <span>{t("graph.nmem.advancedAlgoToggle")}</span>
          {advancedOpen ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          )}
        </button>

        {advancedOpen && (
          <div
            id={advancedPanelId}
            role="region"
            aria-label={t("graph.nmem.advancedAlgoToggle")}
            data-testid="graph-algo-advanced-section"
            className="space-y-3 border-t border-border/60 p-2.5"
          >
            <ClusteringAlgoCard
              louvainResolution={props.louvainResolution}
              hasCustomClustering={props.hasCustomClustering}
              showBubbles={props.showBubbles}
              activeCommunityId={props.activeCommunityId}
              onChangeResolution={props.onChangeResolution}
              onComputeClustering={props.onComputeClustering}
              onClearClustering={props.onClearClustering}
            />
            <PageRankAlgoCard
              nodes={props.nodes}
              pageRankResult={props.pageRankResult}
              scaleByPageRank={props.scaleByPageRank}
              onComputePageRank={props.onComputePageRank}
              onClearPageRank={props.onClearPageRank}
              onToggleScaleByPageRank={props.onToggleScaleByPageRank}
              onFocusNode={props.onFocusNode}
            />
            <PathAndInsightsCard
              nodes={props.nodes}
              pathStartId={props.pathStartId}
              pathEndId={props.pathEndId}
              shortestPath={props.shortestPath}
              surprisingConns={props.surprisingConns}
              knowledgeGaps={props.knowledgeGaps}
              onChangePathStart={props.onChangePathStart}
              onChangePathEnd={props.onChangePathEnd}
              onComputeShortestPath={props.onComputeShortestPath}
              onClearShortestPath={props.onClearShortestPath}
              onFocusNode={props.onFocusNode}
              onHighlightNodeIds={props.onHighlightNodeIds}
            />
          </div>
        )}
      </div>
    </div>
  )
}
