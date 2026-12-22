import { useCallback, useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { MODULE_ATLAS, aggregateHeat, buildAtlasIndex, heatTotals, listUnwiredModules, moduleLabel, stageCoverage, toHeatLog } from "@/lib/novel/tools"
import { useModuleHeatStore } from "@/stores/module-heat-store"
import { useWikiStore } from "@/stores/wiki-store"
import {
  EXPANDED_NODE_LIMIT,
  HEAT_ACTIVE_WINDOW_MS,
  MAIN_LANES,
  MAIN_NODE_LIMIT,
  SUPPORT_LANES,
  buildReverseEdges,
  computeActiveLanes,
  computeNowStepInfo,
  filterAndSortLaneModules,
  groupAtlasByLane,
  resolveAtlasFocusStage,
  resolveHeatmapStageLabel,
  type HeatmapStatusFilter,
} from "./module-heatmap-helpers"
import { ModuleHeatmapDrill, ModuleHeatmapUnwired } from "./module-heatmap-drill"
import {
  HeatmapFilterToolbar,
  HeatmapHeaderAndStats,
  HeatmapLanesColumn,
  HeatmapSessionLog,
  type RenderedLaneBucket,
} from "./module-heatmap-chrome"
import { DevToolsHeader } from "./devtools-header"

export { MAIN_LANES, SUPPORT_LANES }

export interface ModuleHeatmapViewProps {
  /** 从 ContentArea 传入的当前项目 ID */
  projectId?: string | null
  /** G4 预留聚焦阶段（可从管线动态回跳定位） */
  focusedStage?: string | null
}

/**
 * 模块接线图 —— 主链 12 泳道（bootstrap → deliver）+ 可展开 8 条辅助泳道（agent..other）。
 * 运行热度来自 `module-heat-store`（编排层埋点）。视图只做投影，不写任何状态。
 */
export function ModuleHeatmapView(props: ModuleHeatmapViewProps = {}) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const install = useModuleHeatStore((s) => s.install)
  const hydrate = useModuleHeatStore((s) => s.hydrate)
  const hits = useModuleHeatStore((s) => s.hits)
  const flush = useModuleHeatStore((s) => s.flush)
  const storeFocusStage = useModuleHeatStore((s) => s.focusStage)
  const setStoreFocusStage = useModuleHeatStore((s) => s.setFocusStage)
  const effectiveFocus = resolveAtlasFocusStage(props.focusedStage ?? storeFocusStage)

  const [selected, setSelected] = useState<string | null>(null)
  const [showSupport, setShowSupport] = useState(false)
  const [expandedLanes, setExpandedLanes] = useState<Record<string, boolean>>({})
  const [statusFilter, setStatusFilter] = useState<HeatmapStatusFilter>("all")
  const [query, setQuery] = useState("")
  const [flushedAt, setFlushedAt] = useState<number | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())

  const projectPath = project?.path ?? null

  useEffect(() => {
    if (effectiveFocus && (SUPPORT_LANES as readonly string[]).includes(effectiveFocus)) {
      setShowSupport(true)
    }
  }, [effectiveFocus])

  useEffect(() => {
    install()
  }, [install])

  useEffect(() => {
    void hydrate(projectPath)
  }, [hydrate, projectPath])

  useEffect(() => {
    const timer = setInterval(() => setNowTick(Date.now()), 15_000)
    return () => clearInterval(timer)
  }, [])

  const heat = useMemo(() => aggregateHeat(hits), [hits])
  const totals = useMemo(() => heatTotals(MODULE_ATLAS, heat), [heat])
  const coverage = useMemo(() => stageCoverage(MODULE_ATLAS, heat), [heat])
  const index = useMemo(() => buildAtlasIndex(MODULE_ATLAS), [])
  const modulesByLane = useMemo(() => groupAtlasByLane(MODULE_ATLAS), [])
  const reverse = useMemo(() => buildReverseEdges(MODULE_ATLAS), [])
  const unwired = useMemo(() => listUnwiredModules(MODULE_ATLAS), [])
  const log = useMemo(() => toHeatLog(hits, moduleLabel, 18), [hits])

  const maxCalls = useMemo(() => {
    let max = 1
    for (const row of heat.values()) if (row.count > max) max = row.count
    return max
  }, [heat])

  const activeCutoff = Math.max(nowTick, hits[hits.length - 1]?.at ?? 0) - HEAT_ACTIVE_WINDOW_MS
  const activeLanes = useMemo(
    () => computeActiveLanes(hits, index, MODULE_ATLAS.stages, activeCutoff),
    [hits, index, activeCutoff],
  )
  const resolveStageLabel = useCallback(
    (stageId: string, fallback: string) => resolveHeatmapStageLabel(stageId, fallback, t),
    [t],
  )
  const nowStep = useMemo(
    () => computeNowStepInfo(hits, index, MODULE_ATLAS.stages, t("heatmap.nowStepOrigin"), resolveStageLabel),
    [hits, index, t, resolveStageLabel],
  )

  const nodeLimit = showSupport ? EXPANDED_NODE_LIMIT : MAIN_NODE_LIMIT
  const toggleExpandLane = (stageId: string) =>
    setExpandedLanes((prev) => ({ ...prev, [stageId]: !prev[stageId] }))
  const handleJumpToPipeline = (pipelineStageId: string) => {
    setStoreFocusStage(pipelineStageId)
    useWikiStore.getState().setActiveView("pipelineMotion")
  }
  const handleSelectModule = (path: string) => {
    if (storeFocusStage) setStoreFocusStage(null)
    setSelected(path)
  }

  const toBuckets = useCallback(
    (ids: readonly string[]): RenderedLaneBucket[] =>
      buildHeatmapLaneBuckets(ids, modulesByLane, heat, query, statusFilter, activeCutoff, resolveStageLabel),
    [modulesByLane, heat, query, statusFilter, activeCutoff, resolveStageLabel],
  )

  const renderedMainLanes = useMemo(() => toBuckets(MAIN_LANES), [toBuckets])
  const renderedSupportLanes = useMemo(
    () => (showSupport ? toBuckets(SUPPORT_LANES) : []),
    [showSupport, toBuckets],
  )

  const selectedEntry = selected ? index.get(selected) : undefined
  const selectedHeat = selected ? heat.get(selected) : undefined
  const selectedLog = selected ? log.filter((row) => row.path === selected) : []

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-4" data-testid="module-heatmap-view">
      <DevToolsHeader active="moduleHeatmap" />
      <HeatmapHeaderAndStats totals={totals} nowStep={nowStep} />
      <HeatmapFilterToolbar
        query={query}
        onQueryChange={setQuery}
        statusFilter={statusFilter}
        onStatusFilterChange={setStatusFilter}
        showSupport={showSupport}
        onToggleSupport={() => setShowSupport((prev) => !prev)}
        projectPath={projectPath}
        onFlush={() => {
          if (!projectPath) return
          void flush(projectPath).then(() => setFlushedAt(Date.now()))
        }}
        flushedAt={flushedAt}
      />

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-[minmax(0,1fr)_320px]">
        <HeatmapLanesColumn
          mainLanes={renderedMainLanes}
          supportLanes={renderedSupportLanes}
          showSupport={showSupport}
          coverage={coverage}
          nodeLimit={nodeLimit}
          expandedLanes={expandedLanes}
          onToggleExpand={toggleExpandLane}
          heat={heat}
          maxCalls={maxCalls}
          activeLanes={activeLanes}
          focusedStage={effectiveFocus}
          selectedPath={selected}
          onSelect={handleSelectModule}
          onJumpToPipeline={handleJumpToPipeline}
        />

        <HeatmapRightColumn
          entry={selectedEntry}
          heat={selectedHeat}
          selectedLog={selectedLog}
          inboundPaths={selectedEntry ? (reverse.get(selectedEntry.p) ?? []) : []}
          unwired={unwired}
          onSelect={handleSelectModule}
          onJumpToPipeline={handleJumpToPipeline}
        />
      </div>

      <HeatmapSessionLog log={log} />
    </div>
  )
}

function buildHeatmapLaneBuckets(
  ids: readonly string[],
  modulesByLane: ReturnType<typeof groupAtlasByLane>,
  heat: ReturnType<typeof aggregateHeat>,
  query: string,
  statusFilter: HeatmapStatusFilter,
  activeCutoff: number,
  resolveStageLabel: (stageId: string, fallback: string) => string,
): RenderedLaneBucket[] {
  return ids.flatMap((stageId) => {
    const stage = MODULE_ATLAS.stages.find((s) => s.id === stageId)
    if (!stage) return []
    const candidates = filterAndSortLaneModules(
      modulesByLane.get(stageId) ?? [],
      heat,
      query,
      statusFilter,
      activeCutoff,
    )
    return candidates.length > 0
      ? [{ stageId, stageLabel: resolveStageLabel(stageId, stage.label), candidates }]
      : []
  })
}

function HeatmapRightColumn({
  entry,
  heat,
  selectedLog,
  inboundPaths,
  unwired,
  onSelect,
  onJumpToPipeline,
}: {
  entry: Parameters<typeof ModuleHeatmapDrill>[0]["entry"]
  heat: Parameters<typeof ModuleHeatmapDrill>[0]["heat"]
  selectedLog: Parameters<typeof ModuleHeatmapDrill>[0]["selectedLog"]
  inboundPaths: Parameters<typeof ModuleHeatmapDrill>[0]["inboundPaths"]
  unwired: Parameters<typeof ModuleHeatmapUnwired>[0]["unwired"]
  onSelect: (path: string) => void
  onJumpToPipeline: (stageId: string) => void
}) {
  return (
    <div className="flex flex-col gap-2">
      <ModuleHeatmapDrill
        entry={entry}
        heat={heat}
        stages={MODULE_ATLAS.stages}
        selectedLog={selectedLog}
        inboundPaths={inboundPaths}
        atlasModules={MODULE_ATLAS.modules}
        onSelect={onSelect}
        onJumpToPipeline={onJumpToPipeline}
      />
      <ModuleHeatmapUnwired unwired={unwired} onSelect={onSelect} />
    </div>
  )
}
