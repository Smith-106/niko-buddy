import { useTranslation } from "react-i18next"
import { Activity, CircleDot, Flame, Layers, RefreshCw, Unplug } from "lucide-react"
import type { HeatLogEntry, HeatTotals, ModuleAtlasEntry, ModuleHeat, StageCoverage } from "@/lib/novel/tools"
import { useWikiStore } from "@/stores/wiki-store"
import { cn } from "@/lib/utils"
import {
  formatClock,
  type HeatmapStatusFilter,
  type NowStepInfo,
} from "./module-heatmap-helpers"
import { HeatmapFlowConnector, HeatmapStat, ModuleHeatmapLane } from "./module-heatmap-lane"

const STATUS_FILTERS: readonly { id: HeatmapStatusFilter; key: string; fallback: string }[] = [
  { id: "all", key: "heatmap.filterAll", fallback: "全部" },
  { id: "active", key: "heatmap.filterActive", fallback: "仅看活跃" },
  { id: "error", key: "heatmap.filterError", fallback: "仅看报错" },
  { id: "cold", key: "heatmap.filterCold", fallback: "未调用" },
]

export interface HeatmapHeaderAndStatsProps {
  totals: HeatTotals
  nowStep: NowStepInfo | null
}

export function HeatmapHeaderAndStats({ totals, nowStep }: HeatmapHeaderAndStatsProps) {
  const { t } = useTranslation()
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-base font-semibold">{t("heatmap.title")}</h2>
          <span className="text-xs text-muted-foreground">{t("heatmap.subtitle")}</span>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          <span className="flex items-center gap-1">
            <span className="h-2 w-2 rounded-sm bg-accent" /> {t("heatmap.legendCurrent")}
          </span>
          <span className="flex items-center gap-1">
            <span className="h-2 w-2 rounded-sm bg-warning" /> {t("heatmap.legendExternal")}
          </span>
          <span className="flex items-center gap-1">
            <span className="h-2 w-2 rounded-sm bg-destructive" /> {t("heatmap.legendRework")}
          </span>
          <span className="flex items-center gap-1">
            <span className="h-2 w-2 rounded-sm bg-muted-foreground/40" /> {t("heatmap.legendIdle")}
          </span>
          <span className="flex items-center gap-1" data-testid="heatmap-legend-unwired">
            <span className="h-2 w-2 rounded-sm border border-dashed border-muted-foreground" />{" "}
            {t("heatmap.legendUnwired")}
          </span>
          <span className="flex items-center gap-1" data-testid="heatmap-legend-error">
            <span className="h-1.5 w-1.5 rounded-full bg-destructive" /> {t("heatmap.legendErrorDot")}
          </span>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2 md:grid-cols-6" data-testid="heatmap-stats">
        <HeatmapStat label={t("heatmap.statModules")} value={totals.modules} icon={Layers} />
        <HeatmapStat label={t("heatmap.statWired")} value={totals.wired} icon={CircleDot} />
        <HeatmapStat label={t("heatmap.statUnwired")} value={totals.unwired} icon={Unplug} tone="warning" />
        <HeatmapStat label={t("heatmap.statCalls")} value={totals.totalCalls} icon={Activity} />
        <HeatmapStat label={t("heatmap.statCoverage")} value={`${Math.round(totals.coverage * 100)}%`} icon={Flame} />
        <HeatmapStat label={t("heatmap.statErrors")} value={totals.errors} icon={CircleDot} tone="destructive" />
      </div>

      {nowStep ? (
        <div
          data-testid="heatmap-now"
          className="flex items-center gap-2 rounded-lg border border-accent/40 bg-accent/5 px-3 py-1.5 text-xs"
        >
          <span aria-hidden className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent" />
          <span>
            {nowStep.mainIdx >= 0
              ? t("heatmap.nowStep", {
                index: nowStep.mainIdx + 1,
                total: nowStep.total,
                stage: nowStep.label,
                calls: nowStep.calls,
                prev: nowStep.prevLabel,
              })
              : t("heatmap.nowStepSupport", {
                stage: nowStep.label,
                calls: nowStep.calls,
                prev: nowStep.prevLabel,
              })}
          </span>
        </div>
      ) : null}
    </>
  )
}

export interface HeatmapFilterToolbarProps {
  query: string
  onQueryChange: (next: string) => void
  statusFilter: HeatmapStatusFilter
  onStatusFilterChange: (next: HeatmapStatusFilter) => void
  showSupport: boolean
  onToggleSupport: () => void
  projectPath: string | null
  onFlush: () => void
  flushedAt: number | null
}

export function HeatmapFilterToolbar({
  query,
  onQueryChange,
  statusFilter,
  onStatusFilterChange,
  showSupport,
  onToggleSupport,
  projectPath,
  onFlush,
  flushedAt,
}: HeatmapFilterToolbarProps) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-wrap items-center gap-2">
      <input
        type="search"
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        placeholder={t("heatmap.searchPlaceholder")}
        data-testid="heatmap-search"
        className="h-7 w-64 rounded-md border bg-background px-2 text-xs"
      />
      <div
        className="flex flex-wrap items-center gap-1"
        role="group"
        aria-label={t("heatmap.filterGroup", { defaultValue: "状态筛选" })}
      >
        {STATUS_FILTERS.map((chip) => (
          <button
            key={chip.id}
            type="button"
            aria-pressed={statusFilter === chip.id}
            onClick={() => onStatusFilterChange(chip.id)}
            data-testid={`heatmap-filter-${chip.id}`}
            className={cn(
              "h-7 rounded-md border px-2 text-xs transition-colors",
              statusFilter === chip.id
                ? "border-accent bg-accent/15 text-foreground"
                : "border-border text-muted-foreground hover:bg-muted",
            )}
          >
            {t(chip.key, { defaultValue: chip.fallback })}
          </button>
        ))}
      </div>
      <button
        type="button"
        onClick={onToggleSupport}
        aria-pressed={showSupport}
        aria-label={showSupport ? t("heatmap.hideSupport") : t("heatmap.showSupport")}
        data-testid="heatmap-toggle-support"
        className="h-7 rounded-md border px-2 text-xs hover:bg-muted"
      >
        {showSupport ? t("heatmap.hideSupport") : t("heatmap.showSupport")}
      </button>
      <button
        type="button"
        disabled={!projectPath}
        onClick={onFlush}
        data-testid="heatmap-flush"
        className={cn(
          "flex h-7 items-center gap-1 rounded-md border px-2 text-xs",
          projectPath ? "hover:bg-muted" : "cursor-not-allowed opacity-50",
        )}
      >
        <RefreshCw className="h-3 w-3" />
        {t("heatmap.flushNow")}
      </button>
      {flushedAt ? (
        <span className="text-xs text-muted-foreground" data-testid="heatmap-flushed">
          {t("heatmap.flushed", { time: formatClock(flushedAt) })}
        </span>
      ) : null}
    </div>
  )
}

export function HeatmapSessionLog({ log }: { log: readonly HeatLogEntry[] }) {
  const { t } = useTranslation()
  return (
    <div className="rounded-lg border p-2" data-testid="heatmap-session-log">
      <h3 className="mb-1 text-xs font-semibold">{t("heatmap.sessionLog")}</h3>
      {log.length === 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-xs text-muted-foreground">{t("heatmap.logEmpty")}</p>
          <button
            type="button"
            data-testid="heatmap-lightup"
            onClick={() => useWikiStore.getState().setActiveView("mainControl")}
            className="h-6 rounded-md border border-accent/50 bg-accent/10 px-2 text-xs text-foreground transition-colors hover:bg-accent/20"
          >
            {t("heatmap.lightUp")}
          </button>
        </div>
      ) : (
        <ul className="flex flex-col gap-0.5 font-mono text-xs">
          {log.map((row, i) => (
            <li key={`${row.at}-${row.path}-${i}`} className="flex gap-2">
              <span className="text-muted-foreground">{formatClock(row.at)}</span>
              <span className={row.ok ? "text-foreground" : "text-destructive"}>
                {row.ok ? "✓" : "✗"}
              </span>
              <span className="w-40 shrink-0 truncate">{row.label}</span>
              {row.ms === undefined ? null : (
                <span className="text-muted-foreground">{row.ms}ms</span>
              )}
              {row.detail ? (
                <span className="truncate text-muted-foreground">{row.detail}</span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export interface RenderedLaneBucket {
  stageId: string
  stageLabel: string
  candidates: readonly ModuleAtlasEntry[]
}

export interface HeatmapLanesColumnProps {
  mainLanes: readonly RenderedLaneBucket[]
  supportLanes: readonly RenderedLaneBucket[]
  showSupport: boolean
  coverage: readonly StageCoverage[]
  nodeLimit: number
  expandedLanes: Readonly<Record<string, boolean>>
  onToggleExpand: (stageId: string) => void
  heat: Map<string, ModuleHeat>
  maxCalls: number
  activeLanes: Set<string>
  focusedStage?: string | null
  selectedPath: string | null
  onSelect: (path: string) => void
  onJumpToPipeline: (pipelineStageId: string, atlasStageId: string) => void
}

export function HeatmapLanesColumn({
  mainLanes,
  supportLanes,
  showSupport,
  coverage,
  nodeLimit,
  expandedLanes,
  onToggleExpand,
  heat,
  maxCalls,
  activeLanes,
  focusedStage,
  selectedPath,
  onSelect,
  onJumpToPipeline,
}: HeatmapLanesColumnProps) {
  const { t } = useTranslation()
  const renderBucket = (row: RenderedLaneBucket) => (
    <ModuleHeatmapLane
      stageId={row.stageId}
      stageLabel={row.stageLabel}
      coverageRow={coverage.find((c) => c.stageId === row.stageId)}
      allCandidates={row.candidates}
      limit={nodeLimit}
      expanded={Boolean(expandedLanes[row.stageId])}
      onToggleExpand={onToggleExpand}
      heat={heat}
      maxCalls={maxCalls}
      isActive={activeLanes.has(row.stageId)}
      isFocused={focusedStage === row.stageId}
      selectedPath={selectedPath}
      onSelect={onSelect}
      onJumpToPipeline={onJumpToPipeline}
    />
  )

  return (
    <div className="flex flex-col gap-1.5" data-testid="heatmap-lanes">
      {mainLanes.length === 0 ? (
        <div className="rounded-lg border border-dashed p-3 text-xs text-muted-foreground">
          {t("heatmap.filterEmpty", { defaultValue: "当前筛选条件下没有匹配的模块" })}
        </div>
      ) : (
        mainLanes.map((row, i) => {
          const next = mainLanes[i + 1]
          return (
            <div key={row.stageId} className="flex flex-col gap-1">
              {renderBucket(row)}
              {next ? (
                <HeatmapFlowConnector
                  fromId={row.stageId}
                  fromLabel={row.stageLabel}
                  toLabel={next.stageLabel}
                  flowing={activeLanes.has(next.stageId)}
                />
              ) : null}
            </div>
          )
        })
      )}
      {showSupport ? (
        <div className="mt-2 flex flex-col gap-1.5" data-testid="heatmap-support-lanes">
          {supportLanes.map((row) => (
            <div key={row.stageId}>{renderBucket(row)}</div>
          ))}
        </div>
      ) : null}
    </div>
  )
}
