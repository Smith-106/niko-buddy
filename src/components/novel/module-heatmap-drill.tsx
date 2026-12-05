import { useTranslation } from "react-i18next"
import { ArrowUpRight } from "lucide-react"
import { moduleLabel } from "@/lib/novel"
import type { HeatLogEntry, ModuleAtlas, ModuleAtlasEntry, ModuleHeat, UnwiredModule } from "@/lib/novel/tools"
import {
  STAGE_TO_PIPELINE_STAGE,
  formatClock,
  formatLatencySummary,
} from "./module-heatmap-helpers"

export interface ModuleHeatmapDrillProps {
  entry?: ModuleAtlasEntry
  heat?: ModuleHeat
  stages: ModuleAtlas["stages"]
  selectedLog: readonly HeatLogEntry[]
  inboundPaths: readonly string[]
  atlasModules: readonly ModuleAtlasEntry[]
  onSelect: (path: string) => void
  onJumpToPipeline?: (pipelineStageId: string, atlasStageId: string) => void
}

function getUnwiredReasonLabel(
  entry: ModuleAtlasEntry,
  t: (key: string, options?: Record<string, unknown>) => string,
): string | null {
  if (entry.x) return t("heatmap.unwiredReasonSpec")
  if (entry.o) return t("heatmap.unwiredReasonOrphan")
  if (!entry.r) return t("heatmap.unwiredReasonUnreachable")
  return null
}

function DrillRefList({
  title,
  paths,
  onSelect,
}: {
  title: string
  paths: readonly string[]
  onSelect: (path: string) => void
}) {
  if (paths.length === 0) return null
  return (
    <div className="flex flex-col gap-1 pt-1">
      <span className="text-[11px] font-medium text-muted-foreground">{title}</span>
      <div className="flex flex-wrap gap-1">
        {paths.slice(0, 8).map((path) => (
          <button
            key={path}
            type="button"
            onClick={() => onSelect(path)}
            title={path}
            className="max-w-[140px] truncate rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] hover:bg-muted"
          >
            {moduleLabel(path)}
          </button>
        ))}
        {paths.length > 8 ? (
          <span className="px-1 text-[11px] text-muted-foreground">+{paths.length - 8}</span>
        ) : null}
      </div>
    </div>
  )
}

export function ModuleHeatmapDrill({
  entry,
  heat,
  stages,
  selectedLog,
  inboundPaths,
  atlasModules,
  onSelect,
  onJumpToPipeline,
}: ModuleHeatmapDrillProps) {
  const { t } = useTranslation()

  if (!entry) {
    return (
      <div className="rounded-lg border p-2" data-testid="heatmap-drill">
        <h3 className="mb-1 text-xs font-semibold">{t("heatmap.drillTitle")}</h3>
        <p className="text-xs text-muted-foreground">{t("heatmap.drillHint")}</p>
      </div>
    )
  }

  const stage = stages[entry.s]
  const stageId = stage?.id ?? "other"
  const isUnwired = entry.x || entry.o || !entry.r
  const reasonLabel = getUnwiredReasonLabel(entry, t)
  const latency = formatLatencySummary(heat)
  const outboundPaths = entry.i
    .map((idx) => atlasModules[idx]?.p)
    .filter((p): p is string => Boolean(p))

  return (
    <div className="rounded-lg border p-2" data-testid="heatmap-drill">
      <div className="mb-1 flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold">{t("heatmap.drillTitle")}</h3>
        {onJumpToPipeline ? (
          <button
            type="button"
            onClick={() => onJumpToPipeline(STAGE_TO_PIPELINE_STAGE[stageId] ?? "goal", stageId)}
            className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
            data-testid="heatmap-drill-jump"
          >
            <ArrowUpRight className="h-3 w-3" />
            <span>{stage?.label ?? stageId}</span>
          </button>
        ) : null}
      </div>

      <div className="flex flex-col gap-1 text-xs">
        <code className="break-all text-xs">{entry.p}</code>
        <div className="flex flex-wrap gap-2 text-muted-foreground">
          <span>{t("heatmap.importsOut", { count: entry.i.length })}</span>
          <span>{t("heatmap.importsIn", { count: inboundPaths.length })}</span>
          <span>{t("heatmap.loc", { count: entry.l })}</span>
        </div>

        <div className="flex flex-wrap gap-2">
          <span className={heat ? "text-primary" : "text-muted-foreground"}>
            {heat ? t("heatmap.calls", { count: heat.count }) : t("heatmap.never")}
          </span>
          {heat ? (
            <span className="text-muted-foreground">
              {t("heatmap.lastCall", { time: formatClock(heat.lastAt) })}
            </span>
          ) : null}
          {latency ? (
            <span className="text-muted-foreground tabular-nums" data-testid="heatmap-drill-latency">
              {t("heatmap.latencyStats", {
                avg: latency.avgMs,
                total: latency.totalMs,
                defaultValue: `平均 ${latency.avgMs}ms · 累计 ${latency.totalMs}ms`,
              })}
            </span>
          ) : null}
          {heat && heat.errors > 0 ? (
            <span className="text-destructive">{t("heatmap.errors", { count: heat.errors })}</span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <span className={isUnwired ? "text-warning-foreground" : "text-success-foreground"}>
            {isUnwired ? t("heatmap.unwiredFlag") : t("heatmap.wiredFlag")}
          </span>
          {reasonLabel ? (
            <span
              className="rounded border border-warning/40 bg-warning/10 px-1.5 py-0.5 text-[11px] text-warning-foreground"
              data-testid="heatmap-drill-unwired-reason"
            >
              {reasonLabel}
            </span>
          ) : null}
        </div>

        <DrillRefList
          title={t("heatmap.outboundRefsTitle", { defaultValue: "出边依赖" })}
          paths={outboundPaths}
          onSelect={onSelect}
        />
        <DrillRefList
          title={t("heatmap.inboundRefsTitle", { defaultValue: "被谁引用" })}
          paths={inboundPaths}
          onSelect={onSelect}
        />

        {entry.e && entry.e.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1 pt-1">
            <span className="text-[11px] text-muted-foreground">
              {t("heatmap.externalDepsTitle", { defaultValue: "外部依赖：" })}
            </span>
            {entry.e.map((pkg) => (
              <span
                key={pkg}
                className="rounded border border-warning/40 bg-warning/10 px-1 py-0.5 font-mono text-[11px] text-warning-foreground"
              >
                {pkg}
              </span>
            ))}
          </div>
        ) : null}

        {selectedLog.length > 0 ? (
          <div className="mt-1 flex flex-col gap-0.5" data-testid="heatmap-drill-log">
            {selectedLog.slice(0, 5).map((row, i) => (
              <span key={`${row.at}-${i}`} className="text-muted-foreground">
                {formatClock(row.at)} {row.ok ? "✓" : "✗"} {row.ms !== undefined ? `${row.ms}ms ` : ""}
                {row.detail ?? ""}
              </span>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
}

export interface ModuleHeatmapUnwiredProps {
  unwired: readonly UnwiredModule[]
  onSelect: (path: string) => void
}

export function ModuleHeatmapUnwired({ unwired, onSelect }: ModuleHeatmapUnwiredProps) {
  const { t } = useTranslation()
  return (
    <div className="rounded-lg border p-2" data-testid="heatmap-unwired">
      <h3 className="mb-1 text-xs font-semibold">{t("heatmap.unwiredTitle")}</h3>
      {unwired.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t("heatmap.unwiredEmpty")}</p>
      ) : (
        <ul className="flex flex-col gap-0.5">
          {unwired.slice(0, 10).map((row) => (
            <li key={row.path}>
              <button
                type="button"
                onClick={() => onSelect(row.path)}
                className="flex w-full items-center justify-between gap-2 rounded px-1 text-left text-xs hover:bg-muted"
              >
                <span className="truncate font-mono">{moduleLabel(row.path)}</span>
                <span className="shrink-0 text-xs text-warning-foreground">
                  {row.reason === "specOnly"
                    ? t("heatmap.unwiredReasonSpec")
                    : row.reason === "orphan"
                      ? t("heatmap.unwiredReasonOrphan")
                      : t("heatmap.unwiredReasonUnreachable")}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
