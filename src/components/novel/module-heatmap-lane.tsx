import { useTranslation } from "react-i18next"
import { ArrowUpRight, ExternalLink, type LucideIcon } from "lucide-react"
import { moduleLabel, normalizeHeatLevel } from "@/lib/novel"
import type { ModuleAtlasEntry, ModuleHeat, StageCoverage } from "@/lib/novel/tools"
import { cn } from "@/lib/utils"
import {
  REWORK_PAIRS,
  STAGE_TO_PIPELINE_STAGE,
  formatLatencySummary,
  heatBackgroundStyle,
} from "./module-heatmap-helpers"

export interface HeatmapStatProps {
  label: string
  value: string | number
  icon: LucideIcon
  tone?: "warning" | "destructive"
}

export function HeatmapStat({ label, value, icon: Icon, tone }: HeatmapStatProps) {
  return (
    <div className="flex items-center gap-2 rounded-lg border bg-card/60 px-2.5 py-2">
      <Icon
        className={cn(
          "h-4 w-4 shrink-0",
          tone === "destructive"
            ? "text-destructive"
            : tone === "warning"
              ? "text-warning"
              : "text-accent",
        )}
      />
      <div className="min-w-0">
        <div className="truncate text-xs text-muted-foreground">{label}</div>
        <div className="text-sm font-semibold tabular-nums">{value}</div>
      </div>
    </div>
  )
}

export interface HeatmapFlowConnectorProps {
  fromId: string
  fromLabel: string
  toLabel: string
  flowing: boolean
}

export function HeatmapFlowConnector({
  fromId,
  fromLabel,
  toLabel,
  flowing,
}: HeatmapFlowConnectorProps) {
  return (
    <div
      className="flex items-center gap-2 py-0.5 pl-24"
      data-testid={`heatmap-flow-${fromId}`}
      data-flowing={flowing ? "true" : "false"}
    >
      <span
        aria-hidden
        className={cn(
          "flex flex-col items-center",
          flowing ? "text-primary" : "text-muted-foreground",
        )}
      >
        <span className="h-2.5 w-px bg-current opacity-60" />
        <span className={cn("text-xs leading-none", flowing && "animate-pulse")}>▼</span>
      </span>
      <span className="text-xs text-muted-foreground">
        {fromLabel} → {toLabel}
      </span>
    </div>
  )
}

export interface ModuleHeatmapLaneProps {
  stageId: string
  stageLabel: string
  coverageRow?: StageCoverage
  allCandidates: readonly ModuleAtlasEntry[]
  limit: number
  expanded: boolean
  onToggleExpand: (stageId: string) => void
  heat: Map<string, ModuleHeat>
  maxCalls: number
  isActive: boolean
  isFocused?: boolean
  selectedPath: string | null
  onSelect: (path: string) => void
  onJumpToPipeline?: (pipelineStageId: string, atlasStageId: string) => void
}

export function ModuleHeatmapLane({
  stageId,
  stageLabel,
  coverageRow,
  allCandidates,
  limit,
  expanded,
  onToggleExpand,
  heat,
  maxCalls,
  isActive,
  isFocused,
  selectedPath,
  onSelect,
  onJumpToPipeline,
}: ModuleHeatmapLaneProps) {
  const { t } = useTranslation()
  if (allCandidates.length === 0) return null

  const effectiveLimit = expanded ? allCandidates.length : limit
  const visibleNodes = allCandidates.slice(0, effectiveLimit)
  const hiddenCount = Math.max(0, allCandidates.length - visibleNodes.length)
  const rework = REWORK_PAIRS.some(([from]) => from === stageId)
  const targetPipelineStage = STAGE_TO_PIPELINE_STAGE[stageId] ?? "goal"

  return (
    <div
      className={cn(
        "flex flex-col gap-1.5 rounded-lg border px-2.5 py-2 transition-colors",
        isActive ? "border-accent/60 bg-accent/5" : "border-border/60",
        isFocused ? "ring-1 ring-primary" : "",
      )}
      data-testid={`heatmap-lane-${stageId}`}
      data-active={isActive ? "true" : "false"}
      data-focused={isFocused ? "true" : undefined}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium">{stageLabel}</span>
          <span className="text-xs text-muted-foreground">
            {t("heatmap.laneStats", {
              modules: coverageRow?.modules ?? allCandidates.length,
              hit: coverageRow?.hitModules ?? 0,
              calls: coverageRow?.calls ?? 0,
            })}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {rework ? (
            <span className="text-xs text-destructive" data-testid={`heatmap-rework-${stageId}`}>
              {t("heatmap.reworkMark")}
            </span>
          ) : null}
          {hiddenCount > 0 ? (
            <button
              type="button"
              onClick={() => onToggleExpand(stageId)}
              aria-expanded={false}
              className="rounded border border-border/70 px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted"
              data-testid={`heatmap-hidden-${stageId}`}
              title={t("heatmap.laneHiddenHint", { count: hiddenCount })}
            >
              {t("heatmap.laneHidden", { count: hiddenCount })}
            </button>
          ) : expanded && allCandidates.length > limit ? (
            <button
              type="button"
              onClick={() => onToggleExpand(stageId)}
              aria-expanded={true}
              className="rounded border border-border/70 px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted"
              data-testid={`heatmap-collapse-${stageId}`}
            >
              {t("heatmap.laneCollapse", { defaultValue: "收起" })}
            </button>
          ) : null}
          {onJumpToPipeline ? (
            <button
              type="button"
              onClick={() => onJumpToPipeline(targetPipelineStage, stageId)}
              data-testid={`heatmap-lane-jump-${stageId}`}
              className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              aria-label={t("heatmap.jumpToPipelineAria", {
                defaultValue: `在管线动态中查看${stageLabel}`,
                stage: stageLabel,
              })}
              title={t("heatmap.jumpToPipeline", { defaultValue: "在管线动态中查看" })}
            >
              <ArrowUpRight className="h-3 w-3" />
              <span>{t("heatmap.jumpToPipelineShort", { defaultValue: "管线" })}</span>
            </button>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {visibleNodes.map((entry) => {
          const moduleHeat = heat.get(entry.p)
          const level = normalizeHeatLevel(moduleHeat?.count ?? 0, maxCalls)
          const unwiredFlag = entry.x || entry.o || !entry.r
          const latency = formatLatencySummary(moduleHeat)
          return (
            <button
              key={entry.p}
              type="button"
              onClick={() => onSelect(entry.p)}
              aria-pressed={selectedPath === entry.p}
              title={`${entry.p}${moduleHeat ? ` · ${moduleHeat.count} calls` : ""}${latency ? ` · ~${latency.avgMs}ms` : ""}`}
              data-testid={`heatmap-node-${moduleLabel(entry.p)}`}
              data-unwired={unwiredFlag ? "true" : "false"}
              className={cn(
                "flex max-w-[240px] items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs transition-colors",
                unwiredFlag ? "border-dashed border-muted-foreground/40 text-muted-foreground" : "border-border",
                moduleHeat ? "text-foreground" : "text-muted-foreground",
                selectedPath === entry.p ? "ring-1 ring-accent" : "",
              )}
              style={heatBackgroundStyle(level, Boolean(moduleHeat))}
            >
              {moduleHeat && moduleHeat.errors > 0 ? (
                <span className="h-1.5 w-1.5 rounded-full bg-destructive" />
              ) : null}
              <span className="max-w-[160px] truncate">{moduleLabel(entry.p)}</span>
              {moduleHeat ? (
                <span className="text-xs text-muted-foreground tabular-nums">{moduleHeat.count}</span>
              ) : null}
              {latency ? (
                <span className="text-[10px] text-muted-foreground tabular-nums">{latency.avgMs}ms</span>
              ) : null}
              {entry.e && entry.e.length > 0 ? (
                <ExternalLink className="h-2.5 w-2.5 text-warning" />
              ) : null}
            </button>
          )
        })}
      </div>
    </div>
  )
}
