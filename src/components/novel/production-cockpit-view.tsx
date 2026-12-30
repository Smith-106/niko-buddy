// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * production-cockpit-view.tsx — 商业连载产能与存稿水位驾驶舱视图（Issue #145.1）。
 *
 * 工程边界：
 * - 独立 React.lazy 面板，仅经 `@/lib/novel/planning` 公开子入口消费纯本地派生引擎；
 * - 纯 SVG 渲染日更产出序列与卷里程碑燃尽曲线，零第三方图表膨胀、零网络请求、零静态导入 `canon/**`；
 * - 超龄 `.qm-drafts/` 归档必须经 Base UI `<Dialog>` 显式二次确认，且仅调用外部既有归档回调，绝不物理硬删。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  Activity,
  AlertTriangle,
  Archive,
  BookOpen,
  CheckCircle2,
  Clock,
  Flame,
  ShieldCheck,
  TrendingDown,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DEFAULT_DAILY_TARGET_WORDS,
  DEFAULT_STALE_DRAFT_DAYS,
  MAX_DAILY_TARGET_WORDS,
  MIN_DAILY_TARGET_WORDS,
  PRODUCTION_WINDOW_OPTIONS,
  buildVolumeBurndownSeries,
  computeProductionCockpitMetrics,
  findStaleDraftArtifacts,
  type DailyOutputPoint,
  type DraftArtifactEntry,
  type ProductionChapterRecord,
  type ProductionCockpitMetrics,
  type ProductionVolumeTarget,
  type ProductionWindowDays,
  type RunwayAlertLevel,
  type StaleDraftArtifact,
  type VolumeBurndownSummary,
} from "@/lib/novel/planning"
import { cn, toErrorMessage } from "@/lib/utils"

export interface ProductionCockpitViewProps {
  readonly chapters: readonly ProductionChapterRecord[]
  readonly volumes?: readonly ProductionVolumeTarget[]
  readonly drafts?: readonly DraftArtifactEntry[]
  readonly initialDailyTargetWords?: number
  readonly initialWindowDays?: ProductionWindowDays
  readonly staleDraftDays?: number
  readonly nowMs?: number
  readonly onArchiveDraft?: (artifact: StaleDraftArtifact) => Promise<void> | void
  readonly onDailyTargetChange?: (targetWords: number) => void
  readonly className?: string
}

interface ArchiveNoticeState {
  readonly kind: "success" | "error"
  readonly message: string
}

function formatInt(value: number): string {
  return Math.round(value).toLocaleString("en-US")
}

function runwayBadgeClass(level: RunwayAlertLevel): string {
  if (level === "critical") return "bg-destructive/15 text-destructive"
  if (level === "warning") return "bg-warning/20 text-warning-foreground"
  return "bg-success/15 text-success-foreground"
}

function runwayLabelKey(level: RunwayAlertLevel): { key: string; fallback: string } {
  if (level === "critical") {
    return { key: "workbench.productionCockpit.runwayCritical", fallback: "Critical Risk" }
  }
  if (level === "warning") {
    return { key: "workbench.productionCockpit.runwayWarning", fallback: "Low Buffer" }
  }
  return { key: "workbench.productionCockpit.runwayHealthy", fallback: "Healthy" }
}

function CockpitKpiGrid({ metrics }: { readonly metrics: ProductionCockpitMetrics }) {
  const { t } = useTranslation()
  const alertMeta = runwayLabelKey(metrics.runwayAlertLevel)
  const attainmentPct = Math.round(metrics.targetAttainmentRate * 100)

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <div
        data-testid="cockpit-kpi-runway"
        className="rounded-lg border border-border/70 bg-background/80 p-3.5"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
            {t("workbench.productionCockpit.kpiRunwayLabel", { defaultValue: "Buffer Runway" })}
          </span>
          <span
            data-testid="cockpit-runway-badge"
            data-alert-level={metrics.runwayAlertLevel}
            className={cn(
              "rounded-full px-2 py-0.5 text-[0.625rem] font-medium",
              runwayBadgeClass(metrics.runwayAlertLevel),
            )}
          >
            {t(alertMeta.key, { defaultValue: alertMeta.fallback })}
          </span>
        </div>
        <p
          data-testid="cockpit-runway-days"
          className="mt-1.5 text-xl font-semibold tabular-nums text-foreground"
        >
          {t("workbench.productionCockpit.kpiRunwayValue", {
            days: metrics.runwayDays,
            defaultValue: "{{days}} days",
          })}
        </p>
        <p className="mt-1 text-[0.6875rem] text-muted-foreground">
          {metrics.bufferGapWordsToHealthy === 0
            ? t("workbench.productionCockpit.runwaySafeHint", {
                days: metrics.warningThresholdDays,
                defaultValue: "Buffer meets safety line (>= {{days}}d)",
              })
            : t("workbench.productionCockpit.runwayGapHint", {
                words: formatInt(metrics.bufferGapWordsToHealthy),
                defaultValue: "{{words}} words below safety line",
              })}
        </p>
      </div>

      <div
        data-testid="cockpit-kpi-burn-rate"
        className="rounded-lg border border-border/70 bg-background/80 p-3.5"
      >
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Flame className="h-3.5 w-3.5" aria-hidden="true" />
          {t("workbench.productionCockpit.kpiBurnRateLabel", {
            days: metrics.windowDays,
            defaultValue: "Daily Burn Rate ({{days}}d)",
          })}
        </span>
        <p
          data-testid="cockpit-burn-rate-value"
          className="mt-1.5 text-xl font-semibold tabular-nums text-foreground"
        >
          {t("workbench.productionCockpit.wordsPerDay", {
            words: formatInt(metrics.burnRateWordsPerDay),
            defaultValue: "{{words}} w/day",
          })}
        </p>
        <p className="mt-1 text-[0.6875rem] text-muted-foreground">
          {t("workbench.productionCockpit.kpiBurnRateMeta", {
            rate: attainmentPct,
            active: metrics.activeDaysCount,
            total: metrics.windowDays,
            defaultValue: "{{rate}}% of target · {{active}}/{{total}} active days",
          })}
        </p>
      </div>

      <div
        data-testid="cockpit-kpi-buffer-words"
        className="rounded-lg border border-border/70 bg-background/80 p-3.5"
      >
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Clock className="h-3.5 w-3.5" aria-hidden="true" />
          {t("workbench.productionCockpit.kpiBufferWordsLabel", {
            defaultValue: "Buffered Words",
          })}
        </span>
        <p className="mt-1.5 text-xl font-semibold tabular-nums text-foreground">
          {t("workbench.productionCockpit.wordsUnit", {
            words: formatInt(metrics.bufferedWords),
            defaultValue: "{{words}} words",
          })}
        </p>
        <p className="mt-1 text-[0.6875rem] text-muted-foreground">
          {t("workbench.productionCockpit.kpiBufferMeta", {
            bufferedChapters: metrics.bufferedChapters,
            draftWords: formatInt(metrics.draftWords),
            defaultValue: "{{bufferedChapters}} buffered ch · {{draftWords}} draft words",
          })}
        </p>
      </div>

      <div
        data-testid="cockpit-kpi-total-words"
        className="rounded-lg border border-border/70 bg-background/80 p-3.5"
      >
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
          {t("workbench.productionCockpit.kpiTotalWordsLabel", {
            defaultValue: "Total Manuscript Words",
          })}
        </span>
        <p className="mt-1.5 text-xl font-semibold tabular-nums text-foreground">
          {t("workbench.productionCockpit.wordsUnit", {
            words: formatInt(metrics.totalWords),
            defaultValue: "{{words}} words",
          })}
        </p>
        <p className="mt-1 text-[0.6875rem] text-muted-foreground">
          {t("workbench.productionCockpit.kpiTotalMeta", {
            publishedChapters: metrics.publishedChapters,
            publishedWords: formatInt(metrics.publishedWords),
            defaultValue: "{{publishedChapters}} published ch · {{publishedWords}} words",
          })}
        </p>
      </div>
    </div>
  )
}

function DailyOutputChartSection({
  series,
  windowDays,
  dailyTargetWords,
  windowTotalWords,
  targetMetDaysCount,
}: {
  readonly series: readonly DailyOutputPoint[]
  readonly windowDays: ProductionWindowDays
  readonly dailyTargetWords: number
  readonly windowTotalWords: number
  readonly targetMetDaysCount: number
}) {
  const { t } = useTranslation()
  const hasAnyWords = series.some((item) => item.words > 0)
  const svgW = 460
  const svgH = 180
  const padL = 44
  const padR = 12
  const padT = 14
  const padB = 28
  const plotW = svgW - padL - padR
  const plotH = svgH - padT - padB
  const maxVal = Math.max(dailyTargetWords, ...series.map((p) => p.words), 1000)
  const targetY = padT + plotH * (1 - dailyTargetWords / maxVal)
  const stepW = series.length > 0 ? plotW / series.length : plotW
  const barW = Math.max(4, Math.min(20, stepW * 0.68))
  const tickStep = series.length > 14 ? 5 : series.length > 7 ? 2 : 1

  return (
    <section
      data-testid="cockpit-daily-output-section"
      className="flex flex-col gap-2.5 rounded-lg border border-border/70 bg-background/80 p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Activity className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {t("workbench.productionCockpit.dailyChartTitle", {
            days: windowDays,
            defaultValue: "Daily Output Series ({{days}}d)",
          })}
        </h3>
        <span className="text-[0.6875rem] text-muted-foreground">
          {t("workbench.productionCockpit.dailyChartTargetLegend", {
            words: formatInt(dailyTargetWords),
            defaultValue: "Target {{words}} words",
          })}
        </span>
      </div>

      {!hasAnyWords ? (
        <p data-testid="cockpit-daily-output-empty" className="py-10 text-center text-xs text-muted-foreground">
          {t("workbench.productionCockpit.dailyChartEmpty", {
            defaultValue: "No timestamped local chapter output in this window",
          })}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <svg
            data-testid="cockpit-daily-output-svg"
            viewBox={`0 0 ${svgW} ${svgH}`}
            width="100%"
            height={svgH}
            role="img"
            aria-label={t("workbench.productionCockpit.dailyChartAria", {
              days: windowDays,
              defaultValue: "Daily word output bar chart for the last {{days}} days",
            })}
            className="min-w-[320px]"
          >
            <line
              x1={padL}
              y1={padT + plotH}
              x2={svgW - padR}
              y2={padT + plotH}
              className="stroke-border"
              strokeWidth={1}
            />
            <line
              data-testid="cockpit-daily-target-line"
              x1={padL}
              y1={targetY}
              x2={svgW - padR}
              y2={targetY}
              className="stroke-warning-foreground/70"
              strokeWidth={1}
              strokeDasharray="4 3"
            />
            <text
              x={padL - 6}
              y={padT + 4}
              textAnchor="end"
              className="fill-muted-foreground text-[0.625rem] tabular-nums"
            >
              {formatInt(maxVal)}
            </text>
            <text
              x={padL - 6}
              y={padT + plotH}
              textAnchor="end"
              className="fill-muted-foreground text-[0.625rem] tabular-nums"
            >
              0
            </text>
            {series.map((point, idx) => {
              const cx = padL + idx * stepW + stepW / 2
              const barH = point.words > 0 ? Math.max(2, (point.words / maxVal) * plotH) : 0
              const y = padT + plotH - barH
              const showLabel = idx % tickStep === 0 || idx === series.length - 1
              return (
                <g key={point.dateKey}>
                  <rect
                    x={cx - barW / 2}
                    y={y}
                    width={barW}
                    height={barH}
                    rx={2}
                    className={point.metTarget ? "fill-primary" : "fill-primary/45"}
                  >
                    <title>{`${point.dateKey}: ${point.words}`}</title>
                  </rect>
                  {showLabel ? (
                    <text
                      x={cx}
                      y={svgH - 8}
                      textAnchor="middle"
                      className="fill-muted-foreground text-[0.625rem] tabular-nums"
                    >
                      {point.shortLabel}
                    </text>
                  ) : null}
                </g>
              )
            })}
          </svg>
        </div>
      )}

      <p className="text-[0.6875rem] text-muted-foreground">
        {t("workbench.productionCockpit.dailyChartActiveMeta", {
          words: formatInt(windowTotalWords),
          metDays: targetMetDaysCount,
          defaultValue: "Window total {{words}} words · {{metDays}} target-met days",
        })}
      </p>
    </section>
  )
}

function VolumeBurndownChart({ volume }: { readonly volume: VolumeBurndownSummary }) {
  const { t } = useTranslation()
  const svgW = 460
  const svgH = 180
  const padL = 48
  const padR = 16
  const padT = 14
  const padB = 28
  const plotW = svgW - padL - padR
  const plotH = svgH - padT - padB
  const maxY = Math.max(volume.targetWords, ...volume.points.map((p) => p.actualRemainingWords), 1000)
  const maxStep = Math.max(volume.plannedChapters, volume.points.length - 1, 1)

  const toX = (step: number) => padL + (step / maxStep) * plotW
  const toY = (val: number) => padT + plotH * (1 - val / maxY)

  const idealLine = `${toX(0)},${toY(volume.targetWords)} ${toX(maxStep)},${toY(0)}`
  const actualPolyline = volume.points
    .map((pt) => `${toX(pt.stepIndex).toFixed(1)},${toY(pt.actualRemainingWords).toFixed(1)}`)
    .join(" ")

  return (
    <div className="overflow-x-auto">
      <svg
        data-testid="cockpit-burndown-svg"
        viewBox={`0 0 ${svgW} ${svgH}`}
        width="100%"
        height={svgH}
        role="img"
        aria-label={t("workbench.productionCockpit.burndownAria", {
          volume: volume.title,
          defaultValue: "Volume target word burndown chart for {{volume}}",
        })}
        className="min-w-[320px]"
      >
        <line
          x1={padL}
          y1={padT}
          x2={padL}
          y2={padT + plotH}
          className="stroke-border"
          strokeWidth={1}
        />
        <line
          x1={padL}
          y1={padT + plotH}
          x2={svgW - padR}
          y2={padT + plotH}
          className="stroke-border"
          strokeWidth={1}
        />
        <text
          x={padL - 6}
          y={padT + 4}
          textAnchor="end"
          className="fill-muted-foreground text-[0.625rem] tabular-nums"
        >
          {formatInt(maxY)}
        </text>
        <text
          x={padL - 6}
          y={padT + plotH}
          textAnchor="end"
          className="fill-muted-foreground text-[0.625rem] tabular-nums"
        >
          0
        </text>
        <polyline
          data-testid="cockpit-burndown-ideal-line"
          points={idealLine}
          fill="none"
          className="stroke-muted-foreground/60"
          strokeWidth={1.5}
          strokeDasharray="5 4"
        />
        <polyline
          data-testid="cockpit-burndown-actual-line"
          points={actualPolyline}
          fill="none"
          className="stroke-primary"
          strokeWidth={2}
        />
        {volume.points.map((pt) => (
          <circle
            key={`${volume.volumeNumber}-${pt.stepIndex}`}
            cx={toX(pt.stepIndex)}
            cy={toY(pt.actualRemainingWords)}
            r={3}
            className="fill-primary"
          >
            <title>{`${pt.label}: ${pt.actualRemainingWords}`}</title>
          </circle>
        ))}
        <text
          x={padL}
          y={svgH - 8}
          textAnchor="start"
          className="fill-muted-foreground text-[0.625rem]"
        >
          {t("workbench.productionCockpit.burndownStartLabel", { defaultValue: "Start" })}
        </text>
        <text
          x={svgW - padR}
          y={svgH - 8}
          textAnchor="end"
          className="fill-muted-foreground text-[0.625rem] tabular-nums"
        >
          {`#${maxStep}`}
        </text>
      </svg>
    </div>
  )
}

function VolumeBurndownSection({
  volumes,
  selectedVolumeNumber,
  onSelectVolume,
}: {
  readonly volumes: readonly VolumeBurndownSummary[]
  readonly selectedVolumeNumber: number | null
  readonly onSelectVolume: (volumeNumber: number) => void
}) {
  const { t } = useTranslation()
  const activeVolume =
    volumes.find((v) => v.volumeNumber === selectedVolumeNumber) ?? volumes[0] ?? null

  return (
    <section
      data-testid="cockpit-burndown-section"
      className="flex flex-col gap-2.5 rounded-lg border border-border/70 bg-background/80 p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <TrendingDown className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {t("workbench.productionCockpit.burndownTitle", {
            defaultValue: "Volume Milestone Burndown",
          })}
        </h3>
        {activeVolume ? (
          <div className="flex items-center gap-3 text-[0.6875rem] text-muted-foreground">
            <span>
              {t("workbench.productionCockpit.burndownIdealLegend", {
                defaultValue: "Ideal Burndown",
              })}
            </span>
            <span className="font-medium text-primary">
              {t("workbench.productionCockpit.burndownActualLegend", {
                defaultValue: "Actual Remaining",
              })}
            </span>
          </div>
        ) : null}
      </div>

      {!activeVolume ? (
        <p data-testid="cockpit-burndown-empty" className="py-10 text-center text-xs text-muted-foreground">
          {t("workbench.productionCockpit.burndownEmpty", {
            defaultValue: "No volume target data available",
          })}
        </p>
      ) : (
        <>
          {volumes.length > 1 ? (
            <div className="flex flex-wrap gap-1.5">
              {volumes.map((vol) => {
                const isSelected = vol.volumeNumber === activeVolume.volumeNumber
                return (
                  <button
                    key={vol.volumeNumber}
                    type="button"
                    data-testid={`cockpit-volume-tab-${vol.volumeNumber}`}
                    aria-pressed={isSelected}
                    onClick={() => onSelectVolume(vol.volumeNumber)}
                    className={cn(
                      "rounded-full px-2.5 py-1 text-[0.6875rem] transition-colors",
                      isSelected
                        ? "bg-primary text-primary-foreground font-medium"
                        : "bg-secondary text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {vol.title}
                  </button>
                )
              })}
            </div>
          ) : null}

          <VolumeBurndownChart volume={activeVolume} />

          <ul data-testid="cockpit-volume-progress-list" className="space-y-2 pt-1">
            {volumes.map((vol) => (
              <li
                key={vol.volumeNumber}
                data-testid={`cockpit-volume-row-${vol.volumeNumber}`}
                className="space-y-1 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-foreground">{vol.title}</span>
                  <span className="text-[0.6875rem] tabular-nums text-muted-foreground">
                    {t("workbench.productionCockpit.volumeProgressLine", {
                      completed: formatInt(vol.completedWords),
                      target: formatInt(vol.targetWords),
                      percent: vol.completionPercent,
                      defaultValue: "{{completed}} / {{target}} words ({{percent}}%)",
                    })}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-primary transition-all"
                    style={{ width: `${Math.min(100, Math.max(0, vol.completionPercent))}%` }}
                  />
                </div>
                <div className="flex items-center justify-between text-[0.6875rem] text-muted-foreground">
                  <span>
                    {vol.remainingWords === 0
                      ? t("workbench.productionCockpit.volumeCompletedBadge", {
                          defaultValue: "Completed",
                        })
                      : t("workbench.productionCockpit.volumeRemainingDays", {
                          words: formatInt(vol.remainingWords),
                          days: vol.estimatedDaysRemaining,
                          defaultValue: "{{words}} left · est. {{days}}d",
                        })}
                  </span>
                  <span className="tabular-nums">{`${vol.completedChapters}/${vol.plannedChapters}`}</span>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}

function StaleDraftsSection({
  staleDrafts,
  staleThresholdDays,
  hasArchiveHandler,
  archivingId,
  notice,
  onRequestArchive,
}: {
  readonly staleDrafts: readonly StaleDraftArtifact[]
  readonly staleThresholdDays: number
  readonly hasArchiveHandler: boolean
  readonly archivingId: string | null
  readonly notice: ArchiveNoticeState | null
  readonly onRequestArchive: (artifact: StaleDraftArtifact) => void
}) {
  const { t } = useTranslation()

  return (
    <section
      data-testid="cockpit-stale-drafts-section"
      className="space-y-2.5 rounded-lg border border-border/70 bg-background/80 p-3.5"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <Archive className="h-3.5 w-3.5 text-warning-foreground" aria-hidden="true" />
            {t("workbench.productionCockpit.staleDraftsTitle", {
              defaultValue: "Stale .qm-drafts/ Read-Only List",
            })}
          </h3>
          <p className="text-[0.6875rem] text-muted-foreground">
            {t("workbench.productionCockpit.staleDraftsSubtitle", {
              days: staleThresholdDays,
              defaultValue:
                "Unarchived drafts older than {{days}}d; archive requires confirmation and never hard-deletes",
            })}
          </p>
        </div>
        <span
          data-testid="cockpit-stale-drafts-count"
          className="rounded-full bg-secondary px-2 py-0.5 text-[0.6875rem] font-medium tabular-nums text-muted-foreground"
        >
          {t("workbench.productionCockpit.staleDraftsCount", {
            count: staleDrafts.length,
            defaultValue: "{{count}} stale",
          })}
        </span>
      </div>

      {notice ? (
        <div
          role={notice.kind === "error" ? "alert" : "status"}
          data-testid="cockpit-archive-notice"
          className={cn(
            "flex items-center gap-2 rounded-md border px-3 py-2 text-xs",
            notice.kind === "error"
              ? "border-destructive/40 bg-destructive/10 text-destructive"
              : "border-success/40 bg-success/10 text-success-foreground",
          )}
        >
          {notice.kind === "error" ? (
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          )}
          <span>{notice.message}</span>
        </div>
      ) : null}

      {staleDrafts.length === 0 ? (
        <p data-testid="cockpit-stale-drafts-empty" className="py-4 text-center text-xs text-muted-foreground">
          {t("workbench.productionCockpit.staleDraftsEmpty", {
            days: staleThresholdDays,
            defaultValue: "No stale drafts older than {{days}} days",
          })}
        </p>
      ) : (
        <ul data-testid="cockpit-stale-drafts-list" className="divide-y divide-border/60">
          {staleDrafts.map((artifact) => (
            <li
              key={artifact.id}
              data-testid={`cockpit-stale-draft-${artifact.id}`}
              className="flex flex-wrap items-center justify-between gap-2 py-2.5 first:pt-0 last:pb-0"
            >
              <div className="min-w-0 space-y-0.5">
                <p className="truncate text-xs font-medium text-foreground">
                  {artifact.chapterName ?? artifact.fileName}
                </p>
                <p className="truncate font-mono text-[0.6875rem] text-muted-foreground">
                  {artifact.filePath}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[0.625rem] font-medium tabular-nums text-warning-foreground">
                  {t("workbench.productionCockpit.staleDraftAge", {
                    days: artifact.ageDays,
                    defaultValue: "{{days}}d old",
                  })}
                </span>
                <span className="text-[0.6875rem] tabular-nums text-muted-foreground">
                  {t("workbench.productionCockpit.staleDraftWords", {
                    words: formatInt(artifact.words),
                    defaultValue: "{{words}} words",
                  })}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!hasArchiveHandler || archivingId === artifact.id}
                  title={
                    hasArchiveHandler
                      ? undefined
                      : t("workbench.productionCockpit.archiveReadOnlyTooltip", {
                          defaultValue: "Read-only mode: no archive handler wired",
                        })
                  }
                  data-testid={`cockpit-archive-btn-${artifact.id}`}
                  onClick={() => onRequestArchive(artifact)}
                  className="h-7 gap-1 px-2 text-xs"
                >
                  <Archive className="h-3 w-3" aria-hidden="true" />
                  {t("workbench.productionCockpit.archiveButton", { defaultValue: "Archive Draft" })}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function ArchiveConfirmDialog({
  pendingDraft,
  submitting,
  onCancel,
  onConfirm,
}: {
  readonly pendingDraft: StaleDraftArtifact | null
  readonly submitting: boolean
  readonly onCancel: () => void
  readonly onConfirm: () => void
}) {
  const { t } = useTranslation()

  return (
    <Dialog
      open={pendingDraft !== null}
      onOpenChange={(open) => {
        if (!open && !submitting) onCancel()
      }}
    >
      <DialogContent data-testid="cockpit-archive-confirm-dialog">
        <DialogHeader>
          <DialogTitle>
            {t("workbench.productionCockpit.confirmArchiveTitle", {
              defaultValue: "Confirm Stale Draft Archive",
            })}
          </DialogTitle>
          <DialogDescription>
            {t("workbench.productionCockpit.confirmArchiveDesc", {
              defaultValue:
                "This action invokes the existing archive callback only and never performs physical deletion.",
            })}
          </DialogDescription>
        </DialogHeader>
        {pendingDraft ? (
          <div className="space-y-1.5 rounded-md border border-border/70 bg-muted/30 p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">
                {t("workbench.productionCockpit.confirmArchivePathLabel", {
                  defaultValue: "Draft Path",
                })}
              </span>
              <span className="truncate font-mono text-foreground">{pendingDraft.filePath}</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">
                {t("workbench.productionCockpit.confirmArchiveAgeLabel", {
                  defaultValue: "Age",
                })}
              </span>
              <span className="tabular-nums text-foreground">
                {t("workbench.productionCockpit.staleDraftAge", {
                  days: pendingDraft.ageDays,
                  defaultValue: "{{days}}d old",
                })}
              </span>
            </div>
          </div>
        ) : null}
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={submitting}
            data-testid="cockpit-archive-confirm-cancel"
            onClick={onCancel}
          >
            {t("workbench.productionCockpit.confirmArchiveCancel", { defaultValue: "Cancel" })}
          </Button>
          <Button
            type="button"
            disabled={submitting}
            data-testid="cockpit-archive-confirm-submit"
            onClick={onConfirm}
          >
            {submitting
              ? t("workbench.productionCockpit.confirmArchiveSubmitting", {
                  defaultValue: "Archiving...",
                })
              : t("workbench.productionCockpit.confirmArchiveSubmit", {
                  defaultValue: "Confirm Archive",
                })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function CockpitHeader({
  dailyTargetInput,
  windowDays,
  onDailyTargetInputChange,
  onWindowDaysChange,
}: {
  readonly dailyTargetInput: string
  readonly windowDays: ProductionWindowDays
  readonly onDailyTargetInputChange: (raw: string) => void
  readonly onWindowDaysChange: (days: ProductionWindowDays) => void
}) {
  const { t } = useTranslation()

  return (
    <header className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/70 bg-background/80 p-3.5">
      <div className="space-y-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">
            {t("workbench.productionCockpit.title", {
              defaultValue: "Production & Buffer Cockpit",
            })}
          </h2>
          <span className="rounded-full bg-secondary px-2 py-0.5 text-[0.625rem] font-medium text-muted-foreground">
            {t("workbench.productionCockpit.localOnlyBadge", {
              defaultValue: "Local Read-Only",
            })}
          </span>
        </div>
        <p className="text-xs text-muted-foreground">
          {t("workbench.productionCockpit.subtitle", {
            defaultValue:
              "Local read-only analytics: buffer runway, volume burndown, and stale draft hygiene",
          })}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span>
            {t("workbench.productionCockpit.dailyTargetLabel", {
              defaultValue: "Daily Target (words)",
            })}
          </span>
          <input
            type="number"
            min={MIN_DAILY_TARGET_WORDS}
            max={MAX_DAILY_TARGET_WORDS}
            step={500}
            data-testid="cockpit-daily-target-input"
            aria-label={t("workbench.productionCockpit.dailyTargetLabel", {
              defaultValue: "Daily Target (words)",
            })}
            value={dailyTargetInput}
            onChange={(e) => onDailyTargetInputChange(e.target.value)}
            className="w-24 rounded-md border border-border bg-background px-2 py-1 text-xs tabular-nums text-foreground"
          />
        </label>

        <div
          role="group"
          aria-label={t("workbench.productionCockpit.windowSelectorAria", {
            defaultValue: "Daily output window",
          })}
          className="flex items-center gap-1 rounded-md border border-border/70 bg-muted/40 p-0.5"
        >
          {PRODUCTION_WINDOW_OPTIONS.map((days) => {
            const isSelected = windowDays === days
            return (
              <button
                key={days}
                type="button"
                data-testid={`cockpit-window-${days}`}
                aria-pressed={isSelected}
                onClick={() => onWindowDaysChange(days)}
                className={cn(
                  "rounded px-2 py-1 text-[0.6875rem] tabular-nums transition-colors",
                  isSelected
                    ? "bg-background font-semibold text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t("workbench.productionCockpit.windowOption", {
                  days,
                  defaultValue: "{{days}}d",
                })}
              </button>
            )
          })}
        </div>
      </div>
    </header>
  )
}

function useStaleDraftArchiveFlow(
  onArchiveDraft: ((artifact: StaleDraftArtifact) => Promise<void> | void) | undefined,
) {
  const { t } = useTranslation()
  const mountedRef = useRef(true)
  const [archivedIds, setArchivedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [pendingArchive, setPendingArchive] = useState<StaleDraftArtifact | null>(null)
  const [archivingId, setArchivingId] = useState<string | null>(null)
  const [archiveNotice, setArchiveNotice] = useState<ArchiveNoticeState | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const confirmArchive = useCallback(async () => {
    if (!pendingArchive || !onArchiveDraft) return
    const target = pendingArchive
    setArchivingId(target.id)
    setArchiveNotice(null)
    try {
      await onArchiveDraft(target)
      if (!mountedRef.current) return
      setArchivedIds((prev) => {
        const next = new Set(prev)
        next.add(target.id)
        return next
      })
      setArchiveNotice({
        kind: "success",
        message: t("workbench.productionCockpit.archiveSuccessNotice", {
          name: target.fileName,
          defaultValue: "Archived via existing archive workflow: {{name}}",
        }),
      })
      setPendingArchive(null)
    } catch (err) {
      console.warn("[production-cockpit] Failed to archive stale draft:", err)
      if (!mountedRef.current) return
      setArchiveNotice({
        kind: "error",
        message: t("workbench.productionCockpit.archiveErrorNotice", {
          error: toErrorMessage(err),
          defaultValue: "Archive failed: {{error}}",
        }),
      })
      setPendingArchive(null)
    } finally {
      if (mountedRef.current) {
        setArchivingId(null)
      }
    }
  }, [pendingArchive, onArchiveDraft, t])

  return {
    archivedIds,
    pendingArchive,
    archivingId,
    archiveNotice,
    setPendingArchive,
    confirmArchive,
  }
}

/** 商业连载产能与存稿水位驾驶舱视图（独立 React.lazy 面板，纯本地派生）。 */
export function ProductionCockpitView({
  chapters,
  volumes,
  drafts = [],
  initialDailyTargetWords = DEFAULT_DAILY_TARGET_WORDS,
  initialWindowDays = 14,
  staleDraftDays = DEFAULT_STALE_DRAFT_DAYS,
  nowMs,
  onArchiveDraft,
  onDailyTargetChange,
  className,
}: ProductionCockpitViewProps) {
  const [dailyTargetInput, setDailyTargetInput] = useState<string>(String(initialDailyTargetWords))
  const [dailyTargetWords, setDailyTargetWords] = useState<number>(initialDailyTargetWords)
  const [windowDays, setWindowDays] = useState<ProductionWindowDays>(initialWindowDays)
  const [selectedVolumeNumber, setSelectedVolumeNumber] = useState<number | null>(null)
  const archiveFlow = useStaleDraftArchiveFlow(onArchiveDraft)

  useEffect(() => {
    setDailyTargetWords(initialDailyTargetWords)
    setDailyTargetInput(String(initialDailyTargetWords))
  }, [initialDailyTargetWords])

  const metrics = useMemo(
    () =>
      computeProductionCockpitMetrics({
        chapters,
        volumes,
        drafts,
        dailyTargetWords,
        windowDays,
        staleDraftDays,
        nowMs,
      }),
    [chapters, volumes, drafts, dailyTargetWords, windowDays, staleDraftDays, nowMs],
  )

  const volumeBurndown = useMemo(
    () =>
      buildVolumeBurndownSeries({
        chapters,
        volumes,
        dailyTargetWords: metrics.dailyTargetWords,
      }),
    [chapters, volumes, metrics.dailyTargetWords],
  )

  const visibleStaleDrafts = useMemo(
    () =>
      findStaleDraftArtifacts(drafts, {
        staleThresholdDays: staleDraftDays,
        nowMs,
      }).filter((item) => !archiveFlow.archivedIds.has(item.id)),
    [drafts, staleDraftDays, nowMs, archiveFlow.archivedIds],
  )

  const handleDailyTargetInputChange = useCallback(
    (raw: string) => {
      setDailyTargetInput(raw)
      const parsed = Number(raw)
      if (!Number.isFinite(parsed) || parsed < MIN_DAILY_TARGET_WORDS) return
      const clamped = Math.min(MAX_DAILY_TARGET_WORDS, Math.round(parsed))
      setDailyTargetWords(clamped)
      onDailyTargetChange?.(clamped)
    },
    [onDailyTargetChange],
  )

  return (
    <div
      data-testid="production-cockpit-view"
      className={cn("flex flex-col gap-4 text-foreground", className)}
    >
      <CockpitHeader
        dailyTargetInput={dailyTargetInput}
        windowDays={windowDays}
        onDailyTargetInputChange={handleDailyTargetInputChange}
        onWindowDaysChange={setWindowDays}
      />

      <CockpitKpiGrid metrics={metrics} />

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <DailyOutputChartSection
          series={metrics.dailySeries}
          windowDays={metrics.windowDays}
          dailyTargetWords={metrics.dailyTargetWords}
          windowTotalWords={metrics.windowTotalWords}
          targetMetDaysCount={metrics.targetMetDaysCount}
        />
        <VolumeBurndownSection
          volumes={volumeBurndown}
          selectedVolumeNumber={selectedVolumeNumber}
          onSelectVolume={setSelectedVolumeNumber}
        />
      </div>

      <StaleDraftsSection
        staleDrafts={visibleStaleDrafts}
        staleThresholdDays={staleDraftDays}
        hasArchiveHandler={typeof onArchiveDraft === "function"}
        archivingId={archiveFlow.archivingId}
        notice={archiveFlow.archiveNotice}
        onRequestArchive={archiveFlow.setPendingArchive}
      />

      <ArchiveConfirmDialog
        pendingDraft={archiveFlow.pendingArchive}
        submitting={archiveFlow.archivingId !== null}
        onCancel={() => archiveFlow.setPendingArchive(null)}
        onConfirm={() => {
          void archiveFlow.confirmArchive()
        }}
      />
    </div>
  )
}
