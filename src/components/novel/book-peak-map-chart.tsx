// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * BookPeakMapChart — 全书卷级峰谷张力曲线图（含无障碍数据表切换与 5 主题变量适配）。
 *
 * 数据只读派生自结构化大纲（`OutlineModel`），不创建新真源；
 * 在 jsdom 或禁用画布环境下降级为无障碍语义表格，支持一键在曲线视图与表格视图之间切换。
 */

import { lazy, Suspense, useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { Activity, Table2 } from "lucide-react"
import { buildBookPeakMapSeries, type BookPeakPoint, type OutlineModel } from "@/lib/novel/director"
import { canRenderCanvasCharts, useVisualThemePalette } from "@/lib/visual-theme-palette"

const LazyBookPeakMapEChartsCanvas = lazy(() =>
  import("./book-peak-map-echarts").then((m) => ({ default: m.BookPeakMapEChartsCanvas })),
)

export interface BookPeakMapChartProps {
  readonly outline: OutlineModel | null
}

function tierBadgeClass(tier: BookPeakPoint["peakTier"]): string {
  switch (tier) {
    case "finale":
      return "border-destructive/45 bg-destructive/12 text-destructive"
    case "climax":
      return "border-warning/50 bg-warning/15 text-warning-foreground"
    case "rising":
      return "border-primary/45 bg-primary/12 text-primary"
    case "setup":
    default:
      return "border-border bg-secondary/70 text-muted-foreground"
  }
}

function formatChapterSpan(point: BookPeakPoint, emptyLabel: string): string {
  if (point.startChapter === null || point.endChapter === null) return emptyLabel
  if (point.startChapter === point.endChapter) return `Ch.${point.startChapter}`
  return `Ch.${point.startChapter}–${point.endChapter}`
}

function BookPeakMapAccessibleTable({ points }: { readonly points: readonly BookPeakPoint[] }) {
  const { t } = useTranslation()
  const emptySpan = t("visualStudio.storyline.peakMap.noChapters")
  return (
    <div data-testid="book-peak-map-table-wrap" className="overflow-x-auto">
      <table className="w-full border-collapse text-left text-xs">
        <caption className="sr-only">{t("visualStudio.storyline.peakMap.title")}</caption>
        <thead>
          <tr className="border-b border-border/70 text-[11px] text-muted-foreground">
            <th scope="col" className="py-1.5 pr-3 font-medium">{t("visualStudio.storyline.peakMap.colVolume")}</th>
            <th scope="col" className="py-1.5 pr-3 font-medium">{t("visualStudio.storyline.peakMap.colTier")}</th>
            <th scope="col" className="py-1.5 pr-3 font-medium">{t("visualStudio.storyline.peakMap.colIntensity")}</th>
            <th scope="col" className="py-1.5 pr-3 font-medium">{t("visualStudio.storyline.peakMap.colChapters")}</th>
            <th scope="col" className="py-1.5 font-medium">{t("visualStudio.storyline.peakMap.colEvent")}</th>
          </tr>
        </thead>
        <tbody>
          {points.map((point) => (
            <tr
              key={point.volumeNumber}
              data-testid={`book-peak-map-row-${point.volumeNumber}`}
              className="border-b border-border/45 last:border-b-0"
            >
              <td className="py-2 pr-3 font-medium text-foreground">
                V{point.volumeNumber} · {point.title}
              </td>
              <td className="py-2 pr-3">
                <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-medium ${tierBadgeClass(point.peakTier)}`}>
                  {t(`visualStudio.storyline.peakMap.tier.${point.peakTier}`)}
                </span>
              </td>
              <td className="py-2 pr-3 tabular-nums font-semibold text-foreground">
                {point.peakIntensity}
              </td>
              <td className="py-2 pr-3 tabular-nums text-muted-foreground">
                {formatChapterSpan(point, emptySpan)}
              </td>
              <td className="py-2 text-muted-foreground">
                {point.peakClimaxEvent || t("visualStudio.storyline.peakMap.noEvent")}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function BookPeakMapChart({ outline }: BookPeakMapChartProps) {
  const { t } = useTranslation()
  const palette = useVisualThemePalette()
  const [mounted, setMounted] = useState(false)
  const [showTable, setShowTable] = useState(false)

  useEffect(() => {
    setMounted(true)
  }, [])

  const points = useMemo(() => buildBookPeakMapSeries(outline), [outline])
  if (points.length === 0) return null

  const canUseECharts = mounted && canRenderCanvasCharts()
  const renderTable = showTable || !canUseECharts

  return (
    <section
      data-testid="book-peak-map-section"
      aria-label={t("visualStudio.storyline.peakMap.title")}
      className="editorial-paper-sheet flex flex-col gap-3 p-3.5 sm:p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <Activity className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <div className="min-w-0">
            <h2 className="truncate text-xs font-semibold text-foreground">
              {t("visualStudio.storyline.peakMap.title")}
            </h2>
            <p className="truncate text-[11px] text-muted-foreground">
              {t("visualStudio.storyline.peakMap.subtitle", { count: points.length })}
            </p>
          </div>
        </div>
        <button
          type="button"
          data-testid="book-peak-map-toggle-table"
          aria-pressed={showTable}
          onClick={() => setShowTable((prev) => !prev)}
          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
        >
          {showTable ? (
            <Activity className="h-3 w-3" aria-hidden="true" />
          ) : (
            <Table2 className="h-3 w-3" aria-hidden="true" />
          )}
          <span>
            {showTable
              ? t("visualStudio.storyline.peakMap.showChart")
              : t("visualStudio.storyline.peakMap.showTable")}
          </span>
        </button>
      </div>

      {renderTable ? (
        <BookPeakMapAccessibleTable points={points} />
      ) : (
        <Suspense fallback={<BookPeakMapAccessibleTable points={points} />}>
          <LazyBookPeakMapEChartsCanvas points={points} palette={palette} />
        </Suspense>
      )}
    </section>
  )
}
