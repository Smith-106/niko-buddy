// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * StatusDashboardView — 统一状态总览（只读聚合页，F-DASH-001..008）。
 *
 * 五维只读派生，零写回（不调任何 save / setActiveView / preset 写路径）：
 * - 关系：buildWikiGraph 全量边 + NOVEL_RELATION_LABELS 中文分组（F-DASH-001）
 * - 场景：全量 location/chapter 节点 + parseChapterNumber 章节水位（F-DASH-002）
 * - 人物状态：loadCharacterStates 单次加载 + dataVersion 订阅，characterName → character: 节点内存 join（F-DASH-003）
 * - 伏笔：foreshadowing-tracker 读路径 + analyzeForeshadowingDebt，列表 60 行截断（F-DASH-004）
 * - 正史：canon_query_batch 分页（单批 ≤100，总量 ≤500）；非 Tauri 宿主 degraded-empty（F-DASH-005）
 *
 * 口径（Q1/R3）：主行数字一律全量集合；view-filtered（dashboard hiddenTypes 经
 * applyGraphFilters，与 graph-view effectiveFilters 同语义）只作次行标注。
 * 时间锚（Q5）：valid_at_chapter = 全量 chapter 节点 maxChapter；查询经
 * buildCanonEdgeFilter 搭载。
 * 新鲜度（Q2/R2）：挂载加载 + dataVersion 变化重载，cancelled-flag 防竞态
 * （graph-view.tsx:192-210 同模式）。
 *
 * Q2 provenance（T3.0 验证结论，entity-pages 投影源）：
 * - character/location/organization/item/event/chapter ← snapshotToGraphNodes
 *   （graph-adapter.ts:164；快照投影）
 * - foreshadowing ← foreshadowingChanges → `foreshadowing:` entity pages
 *   （chapter-ingest-output.ts:211）+ foreshadowing-tracker.json
 * - secret ← knowledgeChanges → `secret:` entity pages（:217）
 * - conflict ← conflicts → `conflict:` entity pages（:222）
 * - canon-rule ← newCanonFacts → `canon-rule:` entity pages（:236）+ canon DB
 * - timeline-point ← timelineEvents → `timeline:` entity pages（:229；
 *   detectNodeType 把 timeline-point:/时间点 归一为 timeline-point）
 * 以上十类全部有源，故 DASHBOARD_DIM_TYPES 全启用；未知类型渲染“待验证”态，
 * 永不伪造 0（Q2 ruling）。
 */

import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { BarChart3, Loader2 } from "lucide-react"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { useWikiStore } from "@/stores/wiki-store"
import { applyGraphFilters, DEFAULT_GRAPH_FILTERS } from "@/lib/graph-filters"
import type { GraphEdge, GraphNode } from "@/lib/wiki-graph"
import { buildWikiGraph } from "@/lib/wiki-graph"
import { buildCanonEdgeFilter, queryCanonEdges, type CanonFact } from "@/lib/novel/canon"
import { loadCharacterStates, type CharacterState } from "@/lib/novel/character"
import {
  analyzeForeshadowingDebt,
  loadForeshadowingTracker,
  resolveForeshadowingWatermark,
  type ForeshadowingStore,
} from "@/lib/novel/memory"
import { isTauri } from "@/lib/platform"
import { StatusDashboardVisualCharts } from "./status-dashboard-charts"
import { StatusDashboardDetailCards, StatusDashboardKpiStrip } from "./status-dashboard-visuals"
import {
  DASHBOARD_DIM_TYPES,
  DASHBOARD_FILTER_KEY,
  DASHBOARD_FILTERS_EVENT,
  loadDashboardHiddenTypes,
  saveDashboardHiddenTypes,
  toggleDashboardHiddenType,
  type DashboardDimType,
} from "./dashboard-filter-storage"

export {
  DASHBOARD_DIM_TYPES,
  DASHBOARD_FILTER_KEY,
  DASHBOARD_FILTERS_EVENT,
  loadDashboardHiddenTypes,
  saveDashboardHiddenTypes,
  toggleDashboardHiddenType,
  type DashboardDimType,
}

/** 伏笔列表截断（foreshadowing-panel GANTT_MAX_ROWS=60 同口径）。 */
export const FORESHADOWING_LIST_LIMIT = 60

/** canon 单批上限（plan R6：limit≤100）。 */
export const CANON_QUERY_LIMIT = 100

/** canon 总量上限（plan R6：总量≤500，超量截断+标注）。 */
export const CANON_TOTAL_CAP = 500

export function countNodesByType(nodes: readonly Pick<GraphNode, "type">[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const n of nodes) counts[n.type] = (counts[n.type] ?? 0) + 1
  return counts
}

export function groupEdgesByRelation(edges: readonly Pick<GraphEdge, "relation">[]): Record<string, number> {
  const groups: Record<string, number> = {}
  for (const e of edges) {
    const key = e.relation && e.relation.length > 0 ? e.relation : "AFFECTS"
    groups[key] = (groups[key] ?? 0) + 1
  }
  return groups
}

/**
 * 章节号解析（与 graph-view.tsx:51 parseChapterNumber 同源口径；
 * 本地复刻以避免聚合页直引 sigma 重型视图模块）。
 */
export function parseDashboardChapterNumber(node: Pick<GraphNode, "label" | "path">): number | null {
  const text = `${node.label} ${node.path}`
  const cn = text.match(/第\s*(\d+)\s*[章节回话]/)
  if (cn) return Number(cn[1])
  const en = text.match(/(?:ch(?:apter)?|c)[-_ ]?(\d+)/i)
  if (en) return Number(en[1])
  const file = node.path.split(/[/\\]/).pop() ?? ""
  const num = file.match(/^(\d+)[-_ ]/)
  if (num) return Number(num[1])
  return null
}

/** 全量 chapter 节点最大编号（Q5 默认锚；无章节节点时 null）。 */
export function maxChapterFromNodes(nodes: readonly Pick<GraphNode, "label" | "path" | "type">[]): number | null {
  const nums = nodes
    .filter((n) => n.type === "chapter")
    .map(parseDashboardChapterNumber)
    .filter((n): n is number => n !== null)
  if (nums.length === 0) return null
  return Math.max(...nums)
}

export function truncateRows<T>(rows: readonly T[], limit: number): { visible: T[]; hiddenCount: number } {
  if (rows.length <= limit) return { visible: [...rows], hiddenCount: 0 }
  return { visible: rows.slice(0, limit), hiddenCount: rows.length - limit }
}

export { formatCharacterStateLine } from "./status-dashboard-visuals"

export interface StatusDashboardGraph {
  nodes: GraphNode[]
  edges: GraphEdge[]
}

export interface StatusDashboardLoaders {
  loadGraph: (projectPath: string) => Promise<StatusDashboardGraph>
  loadCharacters: (projectPath: string) => Promise<CharacterState[]>
  loadForeshadowing: (projectPath: string) => Promise<ForeshadowingStore>
  loadCanonFacts: (projectPath: string, anchor: number | null) => Promise<CanonFact[]>
}

async function defaultLoadGraph(projectPath: string): Promise<StatusDashboardGraph> {
  const result = await buildWikiGraph(projectPath)
  return { nodes: result.nodes, edges: result.edges }
}

async function defaultLoadCharacters(projectPath: string): Promise<CharacterState[]> {
  const store = await loadCharacterStates(projectPath)
  return store.characters
}

async function defaultLoadForeshadowing(projectPath: string): Promise<ForeshadowingStore> {
  return loadForeshadowingTracker(projectPath)
}

/** canon 分页拉取：单批 ≤100，总量封顶 500（R6）；超量截断由调用方按返回长度判定。 */
async function defaultLoadCanonFacts(projectPath: string, anchor: number | null): Promise<CanonFact[]> {
  const facts: CanonFact[] = []
  for (let page = 0; page * CANON_QUERY_LIMIT < CANON_TOTAL_CAP; page += 1) {
    const batch = await queryCanonEdges(
      projectPath,
      buildCanonEdgeFilter({
        edgeKinds: ["world_fact"],
        validAtChapter: anchor ?? undefined,
        limit: CANON_QUERY_LIMIT,
        offset: page * CANON_QUERY_LIMIT,
      }),
    )
    facts.push(...batch)
    if (batch.length < CANON_QUERY_LIMIT) break
    if (facts.length >= CANON_TOTAL_CAP) break
  }
  return facts.slice(0, CANON_TOTAL_CAP)
}

const defaultLoaders: StatusDashboardLoaders = {
  loadGraph: defaultLoadGraph,
  loadCharacters: defaultLoadCharacters,
  loadForeshadowing: defaultLoadForeshadowing,
  loadCanonFacts: defaultLoadCanonFacts,
}

export interface StatusDashboardViewProps {
  loaders?: Partial<StatusDashboardLoaders>
  /** 非 Tauri 宿主判定（默认 isTauri()；单测注入用）。 */
  hostIsTauri?: boolean
}

interface DashboardData {
  nodes: GraphNode[]
  edges: GraphEdge[]
  characters: CharacterState[]
  foreshadowing: ForeshadowingStore
  canonFacts: CanonFact[]
  canonCapped: boolean
}

function buildDashboardDerivedMetrics(data: DashboardData | null, anchor: number | null) {
  if (!data) {
    return {
      characterRows: { matched: [] as CharacterState[], unmodeledCount: 0 },
      foreshadowingView: null,
      canonJoin: { ruleCount: 0, timelineCount: 0 },
    }
  }
  const nodeIds = new Set(data.nodes.map((n) => n.id))
  const matched: CharacterState[] = []
  let unmodeledCount = 0
  for (const c of data.characters) {
    if (nodeIds.has(`character:${c.characterName}`)) matched.push(c)
    else unmodeledCount += 1
  }

  const items = data.foreshadowing.items
  const statusCounts: Record<string, number> = {}
  for (const item of items) statusCounts[item.status] = (statusCounts[item.status] ?? 0) + 1
  const watermark = resolveForeshadowingWatermark(items, anchor)
  const debt = analyzeForeshadowingDebt(data.foreshadowing, watermark)
  const sorted = [...items].sort((a, b) => a.plantedChapter - b.plantedChapter)
  const foreshadowingView = { statusCounts, debt, ...truncateRows(sorted, FORESHADOWING_LIST_LIMIT), total: items.length }

  let ruleCount = 0
  let timelineCount = 0
  for (const n of data.nodes) {
    if (n.type === "canon-rule") ruleCount += 1
    else if (n.type === "timeline-point" || n.type === "timeline") timelineCount += 1
  }

  return {
    characterRows: { matched, unmodeledCount },
    foreshadowingView,
    canonJoin: { ruleCount, timelineCount },
  }
}

function useStatusDashboardData(params: {
  readonly projectPath: string | null
  readonly projectId: string | undefined
  readonly dataVersion: number
  readonly tauriHost: boolean
  readonly customLoaders: Partial<StatusDashboardLoaders> | undefined
}) {
  const { projectPath, projectId, dataVersion, tauriHost, customLoaders } = params
  const loaders = useMemo<StatusDashboardLoaders>(
    () => ({ ...defaultLoaders, ...(customLoaders ?? {}) }),
    [customLoaders],
  )
  const loadersRef = useRef(loaders)
  useEffect(() => { loadersRef.current = loaders }, [loaders])

  const [data, setData] = useState<DashboardData | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  useEffect(() => {
    void projectId
    if (!projectPath) {
      setData(null)
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    void (async () => {
      try {
        const activeLoaders = loadersRef.current
        const [graph, characters, foreshadowing] = await Promise.all([
          activeLoaders.loadGraph(projectPath),
          activeLoaders.loadCharacters(projectPath),
          activeLoaders.loadForeshadowing(projectPath),
        ])
        const anchor = maxChapterFromNodes(graph.nodes)
        // canon 只读：非 Tauri 宿主直接 degraded-empty，不发起查询、不伪造零事实。
        const canonFacts = tauriHost ? await activeLoaders.loadCanonFacts(projectPath, anchor) : []
        if (cancelled) return
        setData({
          nodes: graph.nodes,
          edges: graph.edges,
          characters,
          foreshadowing,
          canonFacts,
          canonCapped: canonFacts.length >= CANON_TOTAL_CAP,
        })
      } catch (err) {
        if (cancelled) return
        setLoadError(err instanceof Error ? err.message : String(err))
        setData(null)
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [projectPath, projectId, dataVersion, tauriHost])

  return { data, loading, loadError }
}

function useDashboardHiddenTypes(): Set<string> {
  const [dimHidden, setDimHidden] = useState<Set<string>>(() => loadDashboardHiddenTypes())
  useEffect(() => {
    const onChange = () => setDimHidden(loadDashboardHiddenTypes())
    window.addEventListener(DASHBOARD_FILTERS_EVENT, onChange)
    window.addEventListener("storage", onChange)
    return () => {
      window.removeEventListener(DASHBOARD_FILTERS_EVENT, onChange)
      window.removeEventListener("storage", onChange)
    }
  }, [])
  return dimHidden
}

export function StatusDashboardView(props: StatusDashboardViewProps) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const tauriHost = props.hostIsTauri ?? isTauri()
  const dimHidden = useDashboardHiddenTypes()

  const { data, loading, loadError } = useStatusDashboardData({
    projectPath: project?.path ?? null,
    projectId: project?.id,
    dataVersion,
    tauriHost,
    customLoaders: props.loaders,
  })

  const fullCounts = useMemo(() => (data ? countNodesByType(data.nodes) : {}), [data])
  const edgeGroups = useMemo(() => (data ? groupEdgesByRelation(data.edges) : {}), [data])
  const anchor = useMemo(() => (data ? maxChapterFromNodes(data.nodes) : null), [data])
  const viewFiltered = useMemo(() => {
    if (!data) return null
    if (dimHidden.size === 0) return null
    return applyGraphFilters(data.nodes, data.edges, { ...DEFAULT_GRAPH_FILTERS, hiddenTypes: dimHidden })
  }, [data, dimHidden])

  const { characterRows, foreshadowingView, canonJoin } = useMemo(
    () => buildDashboardDerivedMetrics(data, anchor),
    [data, anchor],
  )
  const knownEntities = useMemo(() => {
    if (!data) return []
    return Array.from(
      new Set(
        data.nodes
          .filter((n) => n.type === "character" || n.type === "organization")
          .map((n) => n.label.trim())
          .filter((n) => n.length >= 2),
      ),
    )
  }, [data])
  const openForeshadowingStudio =
    typeof setActiveView === "function" ? () => setActiveView("foreshadowingMap") : undefined

  if (!project) {
    return (
      <EditorialEmptyState
        testId="dashboard-no-project"
        className="h-full"
        icon={<BarChart3 className="h-5 w-5" />}
        title={t("novel.statusDashboard.title", { defaultValue: "状态总览" })}
        titleAs="h1"
        description={t("novel.statusDashboard.noProject", { defaultValue: "未打开项目。" })}
      />
    )
  }

  if (loading && !data) {
    return (
      <EditorialEmptyState
        className="h-full"
        icon={<Loader2 className="h-5 w-5 animate-spin" />}
        title={t("novel.statusDashboard.title", { defaultValue: "状态总览" })}
        titleAs="h1"
        description={<span role="status">{t("novel.statusDashboard.loading", { defaultValue: "加载中..." })}</span>}
      />
    )
  }

  const caliberFull = t("novel.statusDashboard.caliber.fullGraph", { defaultValue: "全图口径" })
  const caliberSecondary = t("novel.statusDashboard.caliber.viewFiltered", { defaultValue: "当前视图（次行）" })
  const emptyText = t("novel.statusDashboard.empty", { defaultValue: "暂无数据。" })

  return (
    <div className="subtle-scroll flex h-full flex-col gap-4 overflow-y-auto p-4 sm:p-6">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border/65 pb-3">
        <h1 className="text-lg font-semibold tracking-tight text-foreground">
          {t("novel.statusDashboard.title", { defaultValue: "状态总览" })}
        </h1>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span data-testid="caliber-full-graph" className="rounded-full border border-border/75 bg-card px-2.5 py-0.5">
            {caliberFull}
          </span>
          <span data-testid="dashboard-time-anchor" className="rounded-full border border-border/75 bg-card px-2.5 py-0.5 tabular-nums">
            {anchor !== null
              ? t("novel.statusDashboard.timeAnchor", { defaultValue: "时间锚：第 {{chapter}} 章", chapter: anchor })
              : t("novel.statusDashboard.timeAnchorUnknown", { defaultValue: "时间锚：—" })}
          </span>
          {viewFiltered && (
            <span data-testid="caliber-view-filtered" className="rounded-full border border-border/75 bg-muted/50 px-2.5 py-0.5 tabular-nums">
              {caliberSecondary}：{viewFiltered.nodes.length}/{data?.nodes.length ?? 0}·{viewFiltered.edges.length}/{data?.edges.length ?? 0}
            </span>
          )}
        </div>
      </header>
      {loadError && (
        <p role="alert" className="text-sm text-destructive">
          {loadError}
        </p>
      )}

      {data ? (
        <>
          <StatusDashboardKpiStrip
            nodeCount={data.nodes.length}
            edgeCount={data.edges.length}
            modeledCharacters={characterRows.matched.length}
            unmodeledCharacters={characterRows.unmodeledCount}
            debtScore={foreshadowingView && foreshadowingView.total > 0 ? foreshadowingView.debt.debtScore : null}
            unresolvedForeshadowing={foreshadowingView?.debt.totalUnresolved ?? 0}
            canonFactCount={tauriHost ? data.canonFacts.length : null}
            t={t}
          />
          <StatusDashboardVisualCharts
            fullCounts={fullCounts}
            edgeGroups={edgeGroups}
            foreshadowingItems={data.foreshadowing.items}
            anchor={anchor}
            knownEntities={knownEntities}
            onOpenForeshadowingStudio={openForeshadowingStudio}
          />
        </>
      ) : null}

      <StatusDashboardDetailCards
        fullCounts={fullCounts}
        edgeGroups={edgeGroups}
        edgeCount={data?.edges.length ?? 0}
        characterRows={characterRows}
        foreshadowingView={foreshadowingView}
        foreshadowingItems={data?.foreshadowing.items}
        anchor={anchor}
        knownEntities={knownEntities}
        onOpenForeshadowingStudio={openForeshadowingStudio}
        canonFacts={data?.canonFacts ?? []}
        canonCapped={Boolean(data?.canonCapped)}
        canonCap={CANON_TOTAL_CAP}
        canonJoin={canonJoin}
        tauriHost={tauriHost}
        emptyText={emptyText}
        t={t}
      />
    </div>
  )
}
