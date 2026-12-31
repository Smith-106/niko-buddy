// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * reader-patience-panel.tsx — 读者弃书毒点与耐心余额曲线独立轻量面板（Issue #133.2）。
 *
 * 严格边界：
 *   1. 纯 CSS/SVG 折线图，零引入 echarts 等重库；
 *   2. 100% 离线只读确定性模拟：零 LLM、零写盘、零网络请求、零静态导入 `src/lib/novel/canon/**`；
 *   3. 严格定位为 P2 诊断视图，永不覆盖 P0 Consistency / P1 Anti-AI。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Activity, AlertTriangle, RefreshCw, ShieldAlert } from "lucide-react"

import { toErrorMessage } from "@/lib/utils"
import type { PacingBlueprintStore } from "@/lib/novel/planning"
import {
  DROPOFF_POISON_KINDS,
  READER_GENRE_PRESET_IDS,
  loadProjectCastChapters,
  simulateReaderPatienceCurve,
  type ChapterDropoffRisk,
  type DropoffPoisonKind,
  type DropoffPoisonPoint,
  type ReaderGenrePresetId,
  type ReaderPatienceChapterInput,
  type ReaderPatiencePoint,
  type ReaderPatienceReport,
  type ThrillQuantifierResult,
} from "@/lib/novel/review"

export interface ReaderPatiencePanelProps {
  readonly projectPath?: string
  readonly chapters?: readonly ReaderPatienceChapterInput[]
  readonly pacingBlueprint?: PacingBlueprintStore
  readonly thrillResult?: ThrillQuantifierResult
  readonly initialPreset?: ReaderGenrePresetId
  readonly chapterLoader?: (projectPath: string) => Promise<{
    readonly chapters: readonly ReaderPatienceChapterInput[]
  }>
  readonly onSelectChapter?: (chapterNumber: number) => void
}

type PoisonKindFilter = "all" | DropoffPoisonKind
type CurveWindowMode = "all" | "latest_50" | "latest_20"

const CURVE_WINDOW_OPTIONS: readonly { readonly id: CurveWindowMode; readonly limit: number | null; readonly defaultLabel: string }[] = [
  { id: "all", limit: null, defaultLabel: "All Chapters" },
  { id: "latest_50", limit: 50, defaultLabel: "Latest 50" },
  { id: "latest_20", limit: 20, defaultLabel: "Latest 20" },
]

const PRESET_DEFAULT_LABELS: Readonly<Record<ReaderGenrePresetId, string>> = {
  fast_paced_shuangwen: "Fast-Paced Shuangwen",
  balanced_commercial: "Balanced Commercial",
  mystery_suspense: "Mystery & Suspense",
  literary_slowburn: "Literary Slow-Burn",
}

const POISON_KIND_DEFAULT_LABELS: Readonly<Record<DropoffPoisonKind, string>> = {
  consecutive_suppression: "Consecutive Suppression",
  long_no_dialogue: "Long Non-Dialogue Block",
  high_ai_slop: "High AI Slop",
  exposition_wall: "Exposition Wall",
}

const RISK_DEFAULT_LABELS: Readonly<Record<ChapterDropoffRisk, string>> = {
  healthy: "Healthy",
  warning: "Warning",
  critical: "Critical",
}

const RISK_BADGE_CLASSES: Readonly<Record<ChapterDropoffRisk, string>> = {
  healthy: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  warning: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  critical: "bg-destructive/15 text-destructive",
}

const NODE_FILL_CLASSES: Readonly<Record<ChapterDropoffRisk, string>> = {
  healthy: "fill-emerald-500",
  warning: "fill-amber-500",
  critical: "fill-destructive",
}

function formatSignedDelta(delta: number): string {
  if (delta > 0) return `+${delta.toFixed(1)}`
  return delta.toFixed(1)
}

function PatienceHeader({
  presetId,
  onPresetChange,
  showRefresh,
  loading,
  onRefresh,
}: {
  readonly presetId: ReaderGenrePresetId
  readonly onPresetChange: (next: ReaderGenrePresetId) => void
  readonly showRefresh: boolean
  readonly loading: boolean
  readonly onRefresh: () => void
}) {
  const { t } = useTranslation()
  return (
    <header className="editorial-paper-sheet flex flex-wrap items-center justify-between gap-3 p-4">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <Activity className="h-4 w-4 text-primary" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-foreground">
            {t("reviewCenter.readerPatience.title", { defaultValue: "Reader Patience Curve" })}
          </h2>
          <span
            data-testid="reader-patience-p2-badge"
            className="rounded-full bg-muted px-2 py-0.5 text-[0.6875rem] font-medium text-muted-foreground"
          >
            {t("reviewCenter.readerPatience.p2Badge", {
              defaultValue: "P2 Diagnostic (Zero-LLM)",
            })}
          </span>
        </div>
        <p className="text-xs text-muted-foreground">
          {t("reviewCenter.readerPatience.subtitle", {
            defaultValue: "Deterministic patience balance (0-100) and drop-off poison slice scanner.",
          })}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div
          role="tablist"
          aria-label={t("reviewCenter.readerPatience.presetSelectorLabel", {
            defaultValue: "Genre sensitivity preset",
          })}
          className="inline-flex flex-wrap rounded-md border border-border bg-background/80 p-0.5 text-xs"
        >
          {READER_GENRE_PRESET_IDS.map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={presetId === id}
              data-testid={`reader-patience-preset-${id}`}
              onClick={() => onPresetChange(id)}
              className={`rounded px-2.5 py-1 transition-colors ${
                presetId === id ? "qm-selected font-medium" : "text-muted-foreground qm-hover"
              }`}
            >
              {t(`reviewCenter.readerPatience.preset.${id}`, {
                defaultValue: PRESET_DEFAULT_LABELS[id],
              })}
            </button>
          ))}
        </div>
        {showRefresh ? (
          <button
            type="button"
            data-testid="reader-patience-refresh"
            onClick={onRefresh}
            disabled={loading}
            className="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs text-muted-foreground transition-colors qm-hover disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
            {t("reviewCenter.readerPatience.refresh", { defaultValue: "Refresh" })}
          </button>
        ) : null}
      </div>
    </header>
  )
}

function PatienceSummaryGrid({ report }: { readonly report: ReaderPatienceReport }) {
  const { t } = useTranslation()
  const { summary } = report
  const minSub =
    summary.minPatienceChapter !== null
      ? t("reviewCenter.readerPatience.summaryMinPatienceChapter", {
          chapter: summary.minPatienceChapter,
          defaultValue: `Ch.${summary.minPatienceChapter}`,
        })
      : "-"
  return (
    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
      <div
        data-testid="reader-patience-summary-end"
        className="rounded-lg border border-border/60 bg-background/60 p-3"
      >
        <p className="text-[0.6875rem] text-muted-foreground">
          {t("reviewCenter.readerPatience.summaryEndPatience", { defaultValue: "End Patience" })}
        </p>
        <p className="mt-1 text-base font-semibold tabular-nums text-foreground">
          {summary.endPatience.toFixed(1)} / 100
        </p>
      </div>
      <div
        data-testid="reader-patience-summary-min"
        className="rounded-lg border border-border/60 bg-background/60 p-3"
      >
        <p className="text-[0.6875rem] text-muted-foreground">
          {t("reviewCenter.readerPatience.summaryMinPatience", { defaultValue: "Lowest Trough" })}
        </p>
        <p className="mt-1 text-base font-semibold tabular-nums text-foreground">
          {summary.minPatience.toFixed(1)}
          <span className="ml-1.5 text-xs font-normal text-muted-foreground">{minSub}</span>
        </p>
      </div>
      <div
        data-testid="reader-patience-summary-poisons"
        className="rounded-lg border border-border/60 bg-background/60 p-3"
      >
        <p className="text-[0.6875rem] text-muted-foreground">
          {t("reviewCenter.readerPatience.summaryPoisonCount", { defaultValue: "Poison Slices" })}
        </p>
        <p className="mt-1 text-base font-semibold tabular-nums text-foreground">
          {summary.totalPoisonCount}
        </p>
      </div>
      <div
        data-testid="reader-patience-summary-risk"
        className="rounded-lg border border-border/60 bg-background/60 p-3"
      >
        <p className="text-[0.6875rem] text-muted-foreground">
          {t("reviewCenter.readerPatience.summaryRiskLevel", { defaultValue: "Drop-off Risk" })}
        </p>
        <div className="mt-1.5">
          <span
            className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ${RISK_BADGE_CLASSES[summary.dropoffRiskLevel]}`}
          >
            {t(`reviewCenter.readerPatience.risk.${summary.dropoffRiskLevel}`, {
              defaultValue: RISK_DEFAULT_LABELS[summary.dropoffRiskLevel],
            })}
          </span>
        </div>
      </div>
    </div>
  )
}

function PatienceCurveLegend({
  dangerThreshold,
  criticalThreshold,
}: {
  readonly dangerThreshold: number
  readonly criticalThreshold: number
}) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-xs font-semibold text-foreground">
        {t("reviewCenter.readerPatience.chartHeading", {
          defaultValue: "Chapter-by-Chapter Patience Curve",
        })}
      </h3>
      <div className="flex flex-wrap items-center gap-3 text-[0.6875rem] text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <span className="h-2 w-2 rounded-full bg-primary" aria-hidden="true" />
          {t("reviewCenter.readerPatience.legendPatience", { defaultValue: "Patience Balance" })}
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-0.5 w-3 border-t border-dashed border-amber-500" aria-hidden="true" />
          {t("reviewCenter.readerPatience.legendDangerLine", {
            value: dangerThreshold,
            defaultValue: `Warning (${dangerThreshold})`,
          })}
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-0.5 w-3 border-t border-dashed border-destructive" aria-hidden="true" />
          {t("reviewCenter.readerPatience.legendCriticalLine", {
            value: criticalThreshold,
            defaultValue: `Critical (${criticalThreshold})`,
          })}
        </span>
      </div>
    </div>
  )
}

function PatienceCurveSvg({
  report,
  visiblePoints,
  windowMode,
  onWindowModeChange,
  selectedChapter,
  onSelectChapter,
}: {
  readonly report: ReaderPatienceReport
  readonly visiblePoints: readonly ReaderPatiencePoint[]
  readonly windowMode: CurveWindowMode
  readonly onWindowModeChange: (next: CurveWindowMode) => void
  readonly selectedChapter: number | null
  readonly onSelectChapter: (chapterNumber: number) => void
}) {
  const { t } = useTranslation()
  const { preset } = report
  const totalPoints = report.points.length
  const points = visiblePoints
  const svgW = Math.max(640, Math.min(2400, points.length * 10))
  const svgH = 220
  const padL = 40
  const padR = 20
  const padT = 18
  const padB = 34
  const plotW = svgW - padL - padR
  const plotH = svgH - padT - padB

  const xOf = (idx: number): number =>
    points.length <= 1 ? padL + plotW / 2 : padL + (idx / (points.length - 1)) * plotW
  const yOf = (val: number): number => padT + ((100 - val) / 100) * plotH

  const coords = points.map((pt, idx) => ({ pt, x: xOf(idx), y: yOf(pt.patienceAfter) }))
  const polylinePoints = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ")
  const baselineY = (padT + plotH).toFixed(1)
  const areaPath =
    coords.length > 0
      ? `M ${coords[0]!.x.toFixed(1)} ${baselineY} ${coords
          .map((c) => `L ${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
          .join(" ")} L ${coords[coords.length - 1]!.x.toFixed(1)} ${baselineY} Z`
      : ""
  const labelStep = Math.max(1, Math.ceil(points.length / Math.max(8, Math.floor(svgW / 70))))
  const denseMode = points.length > 60

  return (
    <section className="editorial-paper-sheet space-y-2.5 p-4">
      <PatienceCurveLegend
        dangerThreshold={preset.dangerThreshold}
        criticalThreshold={preset.criticalThreshold}
      />
      {totalPoints > 20 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[0.6875rem] text-muted-foreground">
          <span data-testid="reader-patience-range-info">
            {t("reviewCenter.readerPatience.rangeSummary", {
              shown: points.length,
              total: totalPoints,
              defaultValue: `Showing ${points.length} of ${totalPoints} chapters`,
            })}
          </span>
          <div
            role="tablist"
            aria-label={t("reviewCenter.readerPatience.windowSelectorLabel", {
              defaultValue: "Curve chapter range",
            })}
            className="inline-flex rounded-md border border-border bg-background/80 p-0.5"
          >
            {CURVE_WINDOW_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={windowMode === opt.id}
                data-testid={`reader-patience-window-${opt.id}`}
                onClick={() => onWindowModeChange(opt.id)}
                className={`rounded px-2 py-0.5 transition-colors ${
                  windowMode === opt.id ? "qm-selected font-medium" : "text-muted-foreground qm-hover"
                }`}
              >
                {t(`reviewCenter.readerPatience.window.${opt.id}`, {
                  defaultValue: opt.defaultLabel,
                })}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      <div className="overflow-x-auto rounded-lg border border-border/60 bg-background/60 p-2">
        <svg
          data-testid="reader-patience-curve-svg"
          viewBox={`0 0 ${svgW} ${svgH}`}
          width="100%"
          height={svgH}
          role="img"
          aria-label={t("reviewCenter.readerPatience.chartAriaLabel", {
            defaultValue: "Reader patience balance curve across chapters",
          })}
          className="min-w-[320px]"
        >
          {[0, 25, 50, 75, 100].map((tick) => {
            const y = yOf(tick)
            return (
              <g key={tick}>
                <line x1={padL} y1={y} x2={svgW - padR} y2={y} className="stroke-border/50" strokeWidth={1} />
                <text x={padL - 8} y={y} textAnchor="end" dominantBaseline="middle" className="fill-muted-foreground text-[0.625rem] tabular-nums">
                  {tick}
                </text>
              </g>
            )
          })}
          <line data-testid="reader-patience-danger-line" x1={padL} y1={yOf(preset.dangerThreshold)} x2={svgW - padR} y2={yOf(preset.dangerThreshold)} className="stroke-amber-500/80" strokeWidth={1.25} strokeDasharray="4 4" />
          <line data-testid="reader-patience-critical-line" x1={padL} y1={yOf(preset.criticalThreshold)} x2={svgW - padR} y2={yOf(preset.criticalThreshold)} className="stroke-destructive/80" strokeWidth={1.25} strokeDasharray="3 3" />
          {areaPath ? <path d={areaPath} className="fill-primary/10" /> : null}
          {coords.length >= 2 ? (
            <polyline data-testid="reader-patience-polyline" fill="none" points={polylinePoints} className="stroke-primary" strokeWidth={denseMode ? 1.75 : 2.25} strokeLinejoin="round" strokeLinecap="round" />
          ) : null}
          {coords.map(({ pt, x, y }, idx) => {
            const isSelected = selectedChapter === pt.chapterNumber
            const showLabel = idx % labelStep === 0 || idx === coords.length - 1
            const baseRadius = denseMode ? (pt.poisonCount > 0 ? 3.2 : 2.2) : pt.poisonCount > 0 ? 4.5 : 3.5
            return (
              <g key={pt.chapterNumber}>
                <circle
                  data-testid={`patience-point-ch-${pt.chapterNumber}`}
                  cx={x}
                  cy={y}
                  r={isSelected ? 6 : baseRadius}
                  className={`${NODE_FILL_CLASSES[pt.riskLevel]} cursor-pointer stroke-background`}
                  strokeWidth={isSelected ? 2 : denseMode ? 1 : 1.5}
                  onClick={() => onSelectChapter(pt.chapterNumber)}
                >
                  <title>{`Ch.${pt.chapterNumber}: ${pt.patienceAfter.toFixed(1)} (${formatSignedDelta(pt.netDelta)})`}</title>
                </circle>
                {showLabel ? (
                  <text x={x} y={svgH - 12} textAnchor="middle" className="fill-muted-foreground text-[0.625rem] tabular-nums">
                    {t("reviewCenter.readerPatience.chapterLabel", { chapter: pt.chapterNumber, defaultValue: `Ch.${pt.chapterNumber}` })}
                  </text>
                ) : null}
              </g>
            )
          })}
        </svg>
      </div>
    </section>
  )
}

function SelectedChapterBreakdown({
  point,
  onClear,
}: {
  readonly point: ReaderPatiencePoint
  readonly onClear: () => void
}) {
  const { t } = useTranslation()
  return (
    <section
      data-testid="reader-patience-chapter-detail"
      className="rounded-lg border border-primary/30 bg-primary/5 p-3.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold text-foreground">
          {t("reviewCenter.readerPatience.selectedChapterHeading", {
            chapter: point.chapterNumber,
            defaultValue: `Chapter ${point.chapterNumber} Breakdown`,
          })}
          {point.title ? ` - ${point.title}` : ""}
        </span>
        <button
          type="button"
          data-testid="reader-patience-clear-chapter"
          onClick={onClear}
          className="rounded border border-border bg-background px-2 py-0.5 text-[0.6875rem] text-muted-foreground hover:bg-muted"
        >
          {t("reviewCenter.readerPatience.clearChapterFilter", { defaultValue: "Show All Chapters" })}
        </button>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div className="rounded bg-background/80 p-2">
          <div className="text-[0.625rem] text-muted-foreground">
            {t("reviewCenter.readerPatience.metricPatienceTransition", { defaultValue: "Patience" })}
          </div>
          <div className="font-semibold tabular-nums text-foreground">
            {point.patienceBefore.toFixed(1)} -&gt; {point.patienceAfter.toFixed(1)} ({formatSignedDelta(point.netDelta)})
          </div>
        </div>
        <div className="rounded bg-background/80 p-2">
          <div className="text-[0.625rem] text-muted-foreground">
            {t("reviewCenter.readerPatience.metricThrillRecovery", { defaultValue: "Thrill Recovery" })}
          </div>
          <div className="font-semibold tabular-nums text-emerald-700 dark:text-emerald-300">
            +{point.thrillRecovery.toFixed(1)}
          </div>
        </div>
        <div className="rounded bg-background/80 p-2">
          <div className="text-[0.625rem] text-muted-foreground">
            {t("reviewCenter.readerPatience.metricTotalDrain", { defaultValue: "Total Drain" })}
          </div>
          <div className="font-semibold tabular-nums text-destructive">
            -{point.totalDrain.toFixed(1)}
          </div>
        </div>
        <div className="rounded bg-background/80 p-2">
          <div className="text-[0.625rem] text-muted-foreground">
            {t("reviewCenter.readerPatience.metricSuppressionStreak", { defaultValue: "Suppression Streak" })}
          </div>
          <div className="font-semibold tabular-nums text-foreground">
            {point.consecutiveSuppression.toFixed(1)}
          </div>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap gap-3 text-[0.6875rem] text-muted-foreground">
        <span>
          {t("reviewCenter.readerPatience.metricMaxNonDialogue", {
            chars: point.maxNonDialogueChars,
            defaultValue: `Max non-dialogue: ${point.maxNonDialogueChars}`,
          })}
        </span>
        <span>
          {t("reviewCenter.readerPatience.metricAiSignature", {
            score: point.aiSignatureScore.toFixed(2),
            slop: point.slopPenalty.toFixed(1),
            defaultValue: `AI sig: ${point.aiSignatureScore.toFixed(2)} / Slop: ${point.slopPenalty.toFixed(1)}`,
          })}
        </span>
        <span>
          {t("reviewCenter.readerPatience.metricExpositionRun", {
            run: point.expositionRunMax,
            defaultValue: `Exposition run: ${point.expositionRunMax}`,
          })}
        </span>
      </div>
    </section>
  )
}

function PoisonSlicesSection({
  poisons,
  kindFilter,
  onKindFilterChange,
  selectedChapter,
}: {
  readonly poisons: readonly DropoffPoisonPoint[]
  readonly kindFilter: PoisonKindFilter
  readonly onKindFilterChange: (next: PoisonKindFilter) => void
  readonly selectedChapter: number | null
}) {
  const { t } = useTranslation()
  const filtered = useMemo(
    () =>
      poisons.filter(
        (p) =>
          (kindFilter === "all" || p.kind === kindFilter)
          && (selectedChapter === null || p.chapterNumber === selectedChapter),
      ),
    [poisons, kindFilter, selectedChapter],
  )

  return (
    <section
      data-testid="reader-patience-poison-section"
      className="editorial-paper-sheet space-y-3 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <ShieldAlert className="h-3.5 w-3.5 text-amber-500" aria-hidden="true" />
          {t("reviewCenter.readerPatience.poisonSectionHeading", {
            count: filtered.length,
            defaultValue: `Drop-off Poison Slices (${filtered.length})`,
          })}
        </h3>
        <div className="flex flex-wrap items-center gap-1 text-[0.6875rem]">
          <button
            type="button"
            data-testid="reader-patience-filter-all"
            onClick={() => onKindFilterChange("all")}
            className={`rounded-full border px-2 py-0.5 transition-colors ${
              kindFilter === "all"
                ? "border-primary bg-primary/10 font-medium text-foreground"
                : "border-border text-muted-foreground hover:bg-muted"
            }`}
          >
            {t("reviewCenter.readerPatience.filterAllKinds", { defaultValue: "All" })}
          </button>
          {DROPOFF_POISON_KINDS.map((kind) => (
            <button
              key={kind}
              type="button"
              data-testid={`reader-patience-filter-${kind}`}
              onClick={() => onKindFilterChange(kind)}
              className={`rounded-full border px-2 py-0.5 transition-colors ${
                kindFilter === kind
                  ? "border-primary bg-primary/10 font-medium text-foreground"
                  : "border-border text-muted-foreground hover:bg-muted"
              }`}
            >
              {t(`reviewCenter.readerPatience.poisonKind.${kind}`, {
                defaultValue: POISON_KIND_DEFAULT_LABELS[kind],
              })}
            </button>
          ))}
        </div>
      </div>

      {filtered.length === 0 ? (
        <p data-testid="reader-patience-poison-empty" className="text-xs text-muted-foreground">
          {t("reviewCenter.readerPatience.poisonEmpty", {
            defaultValue: "No high-risk drop-off poison slices detected under the current preset.",
          })}
        </p>
      ) : (
        <ul data-testid="reader-patience-poison-list" className="space-y-2">
          {filtered.map((item) => (
            <li
              key={item.id}
              data-testid={`reader-patience-poison-item-${item.id}`}
              className="space-y-1.5 rounded-md border border-border/60 bg-background/80 p-3 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold text-foreground">
                    {t("reviewCenter.readerPatience.chapterLabel", {
                      chapter: item.chapterNumber,
                      defaultValue: `Ch.${item.chapterNumber}`,
                    })}
                  </span>
                  {item.paragraphRange ? (
                    <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.625rem] text-muted-foreground">
                      {t("reviewCenter.readerPatience.paragraphRange", {
                        start: item.paragraphRange[0],
                        end: item.paragraphRange[1],
                        defaultValue: `P${item.paragraphRange[0]}-P${item.paragraphRange[1]}`,
                      })}
                    </span>
                  ) : null}
                  <span className="rounded-full bg-muted px-2 py-0.5 text-[0.625rem] font-medium text-foreground">
                    {t(`reviewCenter.readerPatience.poisonKind.${item.kind}`, {
                      defaultValue: POISON_KIND_DEFAULT_LABELS[item.kind],
                    })}
                  </span>
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[0.625rem] font-semibold ${
                      item.severity === "high"
                        ? "bg-destructive/15 text-destructive"
                        : "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                    }`}
                  >
                    {t(`reviewCenter.readerPatience.severity.${item.severity}`, {
                      defaultValue: item.severity === "high" ? "High" : "Medium",
                    })}
                  </span>
                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.625rem] text-muted-foreground">
                    {item.priority}
                  </span>
                </div>
                <span className="font-mono text-[0.6875rem] font-semibold text-destructive">
                  {t("reviewCenter.readerPatience.patienceImpact", {
                    impact: item.patienceImpact.toFixed(1),
                    defaultValue: `-${item.patienceImpact.toFixed(1)}`,
                  })}
                </span>
              </div>
              {item.excerpt ? (
                <blockquote
                  data-testid={`reader-patience-poison-excerpt-${item.id}`}
                  className="border-l-2 border-border pl-2.5 text-[0.6875rem] text-muted-foreground"
                >
                  {item.excerpt}
                </blockquote>
              ) : null}
              <p className="text-[0.6875rem] text-foreground/90">{item.detail}</p>
              <p className="text-[0.6875rem] text-muted-foreground">
                <span className="font-medium text-foreground">
                  {t("reviewCenter.readerPatience.suggestionPrefix", { defaultValue: "Suggestion:" })}
                </span>{" "}
                {item.suggestion}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function useReaderPatienceProjectLoader(params: {
  readonly enabled: boolean
  readonly projectPath: string | undefined
  readonly chapterLoader: ReaderPatiencePanelProps["chapterLoader"]
}) {
  const { enabled, projectPath, chapterLoader } = params
  const mountedRef = useRef(true)
  const loadSeqRef = useRef(0)
  const [loadedChapters, setLoadedChapters] = useState<readonly ReaderPatienceChapterInput[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    loadSeqRef.current += 1
    setLoadError(null)
    setLoadedChapters([])
    setLoading(false)
  }, [projectPath])

  const refreshFromProject = useCallback(async () => {
    if (!enabled || !projectPath) return
    const seq = ++loadSeqRef.current
    setLoading(true)
    setLoadError(null)
    try {
      const loader =
        chapterLoader ??
        ((targetProjectPath: string) => loadProjectCastChapters(targetProjectPath, Number.POSITIVE_INFINITY))
      const res = await loader(projectPath)
      if (!mountedRef.current || loadSeqRef.current !== seq) return
      setLoadedChapters(res.chapters)
    } catch (err) {
      console.warn("[reader-patience-panel] failed to load chapters:", err)
      if (!mountedRef.current || loadSeqRef.current !== seq) return
      setLoadError(toErrorMessage(err))
      setLoadedChapters([])
    } finally {
      if (mountedRef.current && loadSeqRef.current === seq) {
        setLoading(false)
      }
    }
  }, [enabled, projectPath, chapterLoader])

  useEffect(() => {
    if (!enabled) return
    void refreshFromProject()
  }, [enabled, refreshFromProject])

  return { loadedChapters, loading, loadError, refreshFromProject }
}

/**
 * 读者弃书毒点与耐心余额曲线面板（纯 CSS/SVG，零 LLM，P2 诊断级）。
 */
export function ReaderPatiencePanel({
  projectPath,
  chapters: providedChapters,
  pacingBlueprint,
  thrillResult,
  initialPreset = "balanced_commercial",
  chapterLoader,
  onSelectChapter,
}: ReaderPatiencePanelProps) {
  const { t } = useTranslation()
  const [presetId, setPresetId] = useState<ReaderGenrePresetId>(initialPreset)
  const [kindFilter, setKindFilter] = useState<PoisonKindFilter>("all")
  const [windowMode, setWindowMode] = useState<CurveWindowMode>("all")
  const [selectedChapter, setSelectedChapter] = useState<number | null>(null)

  useEffect(() => {
    setSelectedChapter(null)
    setKindFilter("all")
    setWindowMode("all")
  }, [projectPath])

  const shouldLoadFromProject = providedChapters === undefined && Boolean(projectPath)
  const { loadedChapters, loading, loadError, refreshFromProject } = useReaderPatienceProjectLoader({
    enabled: shouldLoadFromProject,
    projectPath,
    chapterLoader,
  })

  const effectiveChapters = providedChapters ?? loadedChapters

  const report = useMemo(
    () =>
      simulateReaderPatienceCurve(effectiveChapters, {
        preset: presetId,
        pacingBlueprint,
        thrillResult,
      }),
    [effectiveChapters, presetId, pacingBlueprint, thrillResult],
  )

  const visiblePoints = useMemo(() => {
    const activeOpt = CURVE_WINDOW_OPTIONS.find((opt) => opt.id === windowMode)
    if (!activeOpt || activeOpt.limit === null || report.points.length <= activeOpt.limit) {
      return report.points
    }
    return report.points.slice(-activeOpt.limit)
  }, [report.points, windowMode])

  const selectedPoint = useMemo(
    () =>
      selectedChapter !== null
        ? report.points.find((pt) => pt.chapterNumber === selectedChapter) ?? null
        : null,
    [report.points, selectedChapter],
  )

  const handleSelectChapter = useCallback(
    (chapterNumber: number) => {
      setSelectedChapter((prev) => (prev === chapterNumber ? null : chapterNumber))
      onSelectChapter?.(chapterNumber)
    },
    [onSelectChapter],
  )

  return (
    <div data-testid="reader-patience-panel" className="space-y-4">
      <PatienceHeader
        presetId={presetId}
        onPresetChange={setPresetId}
        showRefresh={shouldLoadFromProject}
        loading={loading}
        onRefresh={() => void refreshFromProject()}
      />

      {loading ? (
        <div
          data-testid="reader-patience-loading"
          className="rounded-lg border border-border/60 bg-background/60 p-6 text-center text-xs text-muted-foreground"
        >
          {t("reviewCenter.readerPatience.loading", {
            defaultValue: "Simulating reader patience curve...",
          })}
        </div>
      ) : loadError ? (
        <div
          data-testid="reader-patience-error"
          role="alert"
          className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-xs text-destructive"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            {t("reviewCenter.readerPatience.loadError", {
              error: loadError,
              defaultValue: `Failed to load chapters: ${loadError}`,
            })}
          </span>
        </div>
      ) : report.points.length === 0 ? (
        <div
          data-testid="reader-patience-empty"
          className="rounded-lg border border-border/60 bg-background/60 p-6 text-center text-xs text-muted-foreground"
        >
          {t("reviewCenter.readerPatience.empty", {
            defaultValue: "No chapters available yet. Write or open chapters to simulate reader patience.",
          })}
        </div>
      ) : (
        <>
          <PatienceSummaryGrid report={report} />
          <PatienceCurveSvg
            report={report}
            visiblePoints={visiblePoints}
            windowMode={windowMode}
            onWindowModeChange={setWindowMode}
            selectedChapter={selectedChapter}
            onSelectChapter={handleSelectChapter}
          />
          {selectedPoint ? (
            <SelectedChapterBreakdown
              point={selectedPoint}
              onClear={() => setSelectedChapter(null)}
            />
          ) : null}
          <PoisonSlicesSection
            poisons={report.poisonPoints}
            kindFilter={kindFilter}
            onKindFilterChange={setKindFilter}
            selectedChapter={selectedChapter}
          />
          <p
            data-testid="reader-patience-p2-note"
            className="text-[0.6875rem] text-muted-foreground"
          >
            {t("reviewCenter.readerPatience.p2NonBlockingNote", {
              defaultValue:
                "P2 diagnostic signal only: never overrides P0 Consistency or P1 Anti-AI gates.",
            })}
          </p>
        </>
      )}
    </div>
  )
}
