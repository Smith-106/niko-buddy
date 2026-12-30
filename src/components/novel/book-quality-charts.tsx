// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 整书质量可视化卡片与纯数据聚合器（零重型图表首屏同步引入，ECharts 按需懒加载）：
 * - 在预检完成后立即可见全书各章噪声（slopPenalty）与 P0 报错分布；
 * - 在批跑返修后自动切换为 Before/After 六维中位分天际线 + 六维均值雷达对照图；
 * - 点击任意章节柱条即可直达该章 Diff 预览。
 */

import { Suspense, lazy, useMemo } from "react"
import { useTranslation } from "react-i18next"
import { BarChart3 } from "lucide-react"
import { canRenderCanvasCharts } from "@/lib/visual-theme-palette"
import {
  BOOK_OPTIMIZATION_SLOP_PENALTY_WARN_DEFAULT,
  type BookOptimizationDraftArtifact,
  type BookOptimizationPolicy,
  type BookOptimizationPreflightReport,
  type BookOptimizationState,
} from "@/lib/novel/book-optimization"
import { SIX_REVIEW_DIMENSION_ORDER, type SixReviewDimensionKey } from "@/lib/novel/review"

const BookQualityEChartsPanel = lazy(() =>
  import("./book-quality-echarts").then((m) => ({ default: m.BookQualityEChartsPanel })),
)

export interface BookQualityChapterPoint {
  readonly chapterNumber: number
  readonly title: string
  readonly beforeMedian: number | null
  readonly afterMedian: number | null
  readonly beforeSlop: number | null
  readonly afterSlop: number | null
  readonly p0Errors: number
  readonly status: string
  readonly hasDraft: boolean
}

export interface BookQualitySeries {
  readonly mode: "scores" | "slop"
  readonly chapters: readonly BookQualityChapterPoint[]
  readonly avgBeforeRadar: Partial<Record<SixReviewDimensionKey, number>> | null
  readonly avgAfterRadar: Partial<Record<SixReviewDimensionKey, number>> | null
  readonly targetMedianScore: number
  readonly maxSlopPenalty: number
  readonly improvedCount: number
  readonly p0ErrorChapters: number
}

function averageDimensionScores(
  list: Array<Partial<Record<SixReviewDimensionKey, number>> | undefined>,
): Partial<Record<SixReviewDimensionKey, number>> | null {
  const sums: Partial<Record<SixReviewDimensionKey, number>> = {}
  const counts: Partial<Record<SixReviewDimensionKey, number>> = {}
  for (const scores of list) {
    if (!scores) continue
    for (const key of SIX_REVIEW_DIMENSION_ORDER) {
      const val = scores[key]
      if (typeof val !== "number" || !Number.isFinite(val)) continue
      sums[key] = (sums[key] ?? 0) + val
      counts[key] = (counts[key] ?? 0) + 1
    }
  }
  const result: Partial<Record<SixReviewDimensionKey, number>> = {}
  let validDims = 0
  for (const key of SIX_REVIEW_DIMENSION_ORDER) {
    const count = counts[key] ?? 0
    if (count > 0) {
      result[key] = Number(((sums[key] ?? 0) / count).toFixed(2))
      validDims += 1
    }
  }
  return validDims > 0 ? result : null
}

/** 从预检报告、状态真源与草稿产物聚合全书可视化序列。 */
function resolveNumericOrNull(val: unknown): number | null {
  return typeof val === "number" ? val : null
}

function buildChapterQualityPoint(
  chapterNumber: number,
  pre: BookOptimizationPreflightReport["items"][number] | undefined,
  entry: BookOptimizationState["perChapter"][number] | undefined,
  draft: BookOptimizationDraftArtifact | undefined,
) {
  const beforeSnap = draft?.before ?? entry?.before
  const afterSnap = draft?.after ?? entry?.after
  const beforeMedian = resolveNumericOrNull(beforeSnap?.sixDimMedian)
  const afterMedian = resolveNumericOrNull(afterSnap?.sixDimMedian)
  const beforeSlop = resolveNumericOrNull(beforeSnap?.slopPenalty) ?? resolveNumericOrNull(pre?.slopPenalty)
  const afterSlop = resolveNumericOrNull(afterSnap?.slopPenalty)
  const p0Errors = afterSnap?.p0ErrorCount ?? beforeSnap?.p0ErrorCount ?? pre?.bookRulesErrors ?? 0
  const improved =
    (beforeMedian !== null && afterMedian !== null && afterMedian > beforeMedian) ||
    (beforeSlop !== null && afterSlop !== null && afterSlop < beforeSlop)

  return {
    beforeRadar: beforeSnap?.sixDimScores,
    afterRadar: afterSnap?.sixDimScores,
    hasScore: beforeMedian !== null || afterMedian !== null,
    improved,
    hasP0Error: p0Errors > 0,
    point: {
      chapterNumber,
      title: draft?.title ?? pre?.title ?? `Ch.${chapterNumber}`,
      beforeMedian,
      afterMedian,
      beforeSlop,
      afterSlop,
      p0Errors,
      status: entry?.status ?? draft?.status ?? (pre?.flagged ? "flagged" : "clean"),
      hasDraft: Boolean(draft),
    } satisfies BookQualityChapterPoint,
  }
}

export function deriveBookQualitySeries(args: {
  preflight: BookOptimizationPreflightReport | null
  state: BookOptimizationState | null
  drafts: readonly BookOptimizationDraftArtifact[]
  policy: BookOptimizationPolicy
}): BookQualitySeries | null {
  const { preflight, state, drafts, policy } = args
  const preflightByCh = new Map(preflight?.items.map((item) => [item.chapterNumber, item]) ?? [])
  const draftByCh = new Map(drafts.map((draft) => [draft.chapterNumber, draft]))
  const chapterNumbers = new Set<number>()
  for (const item of preflight?.items ?? []) chapterNumbers.add(item.chapterNumber)
  for (const rawKey of Object.keys(state?.perChapter ?? {})) {
    const num = Number(rawKey)
    if (Number.isFinite(num)) chapterNumbers.add(num)
  }
  for (const draft of drafts) chapterNumbers.add(draft.chapterNumber)

  const sorted = Array.from(chapterNumbers).sort((a, b) => a - b)
  if (sorted.length === 0) return null

  const beforeRadarList: Array<Partial<Record<SixReviewDimensionKey, number>> | undefined> = []
  const afterRadarList: Array<Partial<Record<SixReviewDimensionKey, number>> | undefined> = []
  let hasScores = false
  let improvedCount = 0
  let p0ErrorChapters = 0

  const chapters: BookQualityChapterPoint[] = sorted.map((chapterNumber) => {
    const built = buildChapterQualityPoint(
      chapterNumber,
      preflightByCh.get(chapterNumber),
      state?.perChapter[chapterNumber],
      draftByCh.get(chapterNumber),
    )
    if (built.beforeRadar) beforeRadarList.push(built.beforeRadar)
    if (built.afterRadar) afterRadarList.push(built.afterRadar)
    if (built.hasScore) hasScores = true
    if (built.hasP0Error) p0ErrorChapters += 1
    if (built.improved) improvedCount += 1
    return built.point
  })

  return {
    mode: hasScores ? "scores" : "slop",
    chapters,
    avgBeforeRadar: averageDimensionScores(beforeRadarList),
    avgAfterRadar: averageDimensionScores(afterRadarList),
    targetMedianScore: policy.p2.targetMedianScore,
    maxSlopPenalty: policy.p1.maxSlopPenalty ?? BOOK_OPTIMIZATION_SLOP_PENALTY_WARN_DEFAULT,
    improvedCount,
    p0ErrorChapters,
  }
}

export interface BookQualityChartsProps {
  readonly preflight: BookOptimizationPreflightReport | null
  readonly state: BookOptimizationState | null
  readonly drafts: readonly BookOptimizationDraftArtifact[]
  readonly policy: BookOptimizationPolicy
  readonly onSelectChapter?: (chapterNumber: number) => void
}

export function BookQualityCharts({
  preflight,
  state,
  drafts,
  policy,
  onSelectChapter,
}: BookQualityChartsProps) {
  const { t } = useTranslation()
  const series = useMemo(
    () => deriveBookQualitySeries({ preflight, state, drafts, policy }),
    [drafts, policy, preflight, state],
  )
  if (!series) return null

  const chartEnabled = canRenderCanvasCharts()

  return (
    <section
      aria-label={t("reviewCenter.bookOptimization.charts.title")}
      data-testid="book-quality-charts"
      className="editorial-paper-sheet flex flex-col gap-3.5 p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border/65 pb-3">
        <div className="flex min-w-0 items-center gap-2">
          <BarChart3 className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-foreground">
              {series.mode === "scores"
                ? t("reviewCenter.bookOptimization.charts.skylineTitle")
                : t("reviewCenter.bookOptimization.charts.preflightTitle")}
            </h3>
            <p className="text-xs text-muted-foreground">
              {t("reviewCenter.bookOptimization.charts.summary", {
                chapters: series.chapters.length,
                improved: series.improvedCount,
                p0: series.p0ErrorChapters,
              })}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1.5 text-[0.6875rem] tabular-nums">
          <span className="rounded-full bg-secondary px-2.5 py-0.5 text-muted-foreground">
            {series.mode === "scores"
              ? `${t("reviewCenter.bookOptimization.charts.targetLine")} ${series.targetMedianScore.toFixed(1)}`
              : `${t("reviewCenter.bookOptimization.charts.slopThreshold")} ${series.maxSlopPenalty.toFixed(1)}`}
          </span>
        </div>
      </div>

      {chartEnabled ? (
        <Suspense
          fallback={
            <div className="flex h-56 items-center justify-center text-xs text-muted-foreground">
              {t("common.loading")}
            </div>
          }
        >
          <BookQualityEChartsPanel series={series} onSelectChapter={onSelectChapter} />
        </Suspense>
      ) : (
        <div data-testid="book-quality-charts-fallback" className="flex flex-wrap gap-1.5">
          {series.chapters.map((ch) => (
            <button
              key={ch.chapterNumber}
              type="button"
              data-testid={`book-quality-chapter-chip-${ch.chapterNumber}`}
              onClick={() => onSelectChapter?.(ch.chapterNumber)}
              className={`rounded-lg border px-2 py-1 text-[0.6875rem] tabular-nums transition-colors hover:bg-accent/60 ${
                ch.p0Errors > 0 ? "border-destructive/50 text-destructive" : "border-border/75 text-foreground"
              }`}
            >
              {t("visualStudio.chapterShort", { n: ch.chapterNumber })}{" "}
              {series.mode === "scores"
                ? `${ch.beforeMedian?.toFixed(1) ?? "—"}→${ch.afterMedian?.toFixed(1) ?? "—"}`
                : `slop ${(ch.afterSlop ?? ch.beforeSlop ?? 0).toFixed(1)}`}
            </button>
          ))}
        </div>
      )}
    </section>
  )
}
