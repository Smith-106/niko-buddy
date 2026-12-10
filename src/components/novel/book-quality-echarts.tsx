// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 整书质量门可视化 ECharts 组件（懒加载目标）：
 * - ChapterQualitySkylineChart：章节质量天际线（Before/After 六维中位分 + 门槛线，或预检 Slop/P0 风险分布）
 * - BookSixDimComparisonRadar：全书优化前后六维均值雷达对照
 */

import { useEffect, useId, useMemo, useRef } from "react"
import { useTranslation } from "react-i18next"
import * as echarts from "echarts/core"
import type { ComposeOption } from "echarts/core"
import { BarChart, RadarChart } from "echarts/charts"
import type { BarSeriesOption, RadarSeriesOption } from "echarts/charts"
import {
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  MarkLineComponent,
  RadarComponent,
  TooltipComponent,
} from "echarts/components"
import type {
  DataZoomComponentOption,
  GridComponentOption,
  LegendComponentOption,
  MarkLineComponentOption,
  RadarComponentOption,
  TooltipComponentOption,
} from "echarts/components"
import { CanvasRenderer } from "echarts/renderers"
import { SIX_REVIEW_DIMENSION_ORDER } from "@/lib/novel/review"
import { useVisualThemePalette, type VisualThemePalette } from "@/lib/visual-theme-palette"
import type { BookQualitySeries } from "./book-quality-charts"

echarts.use([
  BarChart,
  RadarChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  MarkLineComponent,
  DataZoomComponent,
  RadarComponent,
  CanvasRenderer,
])

type BookQualityEChartsOption = ComposeOption<
  | BarSeriesOption
  | RadarSeriesOption
  | GridComponentOption
  | TooltipComponentOption
  | LegendComponentOption
  | MarkLineComponentOption
  | DataZoomComponentOption
  | RadarComponentOption
>

function useResponsiveEChart(
  containerRef: React.RefObject<HTMLDivElement | null>,
  option: BookQualityEChartsOption | null,
  onBarClick?: (dataIndex: number) => void,
) {
  const instanceRef = useRef<echarts.ECharts | null>(null)
  const clickHandlerRef = useRef(onBarClick)
  clickHandlerRef.current = onBarClick

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const chart = echarts.init(el, undefined, { renderer: "canvas" })
    instanceRef.current = chart

    const handleClick = (params: { dataIndex?: number }) => {
      if (typeof params.dataIndex === "number") {
        clickHandlerRef.current?.(params.dataIndex)
      }
    }
    chart.on("click", handleClick)

    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => chart.resize())
      ro.observe(el)
    }
    const handleResize = () => chart.resize()
    window.addEventListener("resize", handleResize)

    return () => {
      chart.off("click", handleClick)
      ro?.disconnect()
      window.removeEventListener("resize", handleResize)
      chart.dispose()
      instanceRef.current = null
    }
  }, [containerRef])

  useEffect(() => {
    if (instanceRef.current && option) {
      instanceRef.current.setOption(option, { notMerge: true })
    }
  }, [option])
}

function buildScoreSkylineOption(
  series: BookQualitySeries,
  palette: VisualThemePalette,
  labels: { before: string; after: string; target: string; yAxis: string; formatChapter: (n: number) => string },
): BookQualityEChartsOption {
  const xLabels = series.chapters.map((c) => labels.formatChapter(c.chapterNumber))
  const beforeData = series.chapters.map((c) => (c.beforeMedian !== null ? Number(c.beforeMedian.toFixed(2)) : null))
  const afterData = series.chapters.map((c) => ({
    value: c.afterMedian !== null ? Number(c.afterMedian.toFixed(2)) : null,
    itemStyle: {
      color: c.p0Errors > 0 ? palette.destructive : palette.primary,
      borderRadius: [4, 4, 0, 0],
    },
  }))

  return {
    backgroundColor: "transparent",
    tooltip: {
      trigger: "axis",
      backgroundColor: palette.card,
      borderColor: palette.border,
      textStyle: { color: palette.foreground, fontSize: 12 },
    },
    legend: {
      top: 0,
      textStyle: { color: palette.mutedForeground, fontSize: 11 },
    },
    grid: { left: 42, right: 16, top: 34, bottom: series.chapters.length > 18 ? 48 : 28 },
    dataZoom: series.chapters.length > 18 ? [{ type: "inside" }, { type: "slider", height: 14, bottom: 4 }] : undefined,
    xAxis: {
      type: "category",
      data: xLabels,
      axisLine: { lineStyle: { color: palette.border } },
      axisLabel: { color: palette.mutedForeground, fontSize: 10 },
    },
    yAxis: {
      type: "value",
      min: 0,
      max: 10,
      name: labels.yAxis,
      nameTextStyle: { color: palette.mutedForeground, fontSize: 10 },
      axisLabel: { color: palette.mutedForeground, fontSize: 10 },
      splitLine: { lineStyle: { color: palette.border, type: "dashed", opacity: 0.55 } },
    },
    series: [
      {
        name: labels.before,
        type: "bar",
        barMaxWidth: 18,
        itemStyle: { color: palette.border, borderRadius: [4, 4, 0, 0] },
        data: beforeData,
      },
      {
        name: labels.after,
        type: "bar",
        barMaxWidth: 18,
        data: afterData,
        markLine: {
          symbol: "none",
          label: {
            formatter: `${labels.target} ${series.targetMedianScore.toFixed(1)}`,
            color: palette.success,
            fontSize: 10,
          },
          lineStyle: { color: palette.success, type: "dashed", width: 1.5 },
          data: [{ yAxis: series.targetMedianScore }],
        },
      },
    ],
  }
}

function buildSlopSkylineOption(
  series: BookQualitySeries,
  palette: VisualThemePalette,
  labels: { slop: string; threshold: string; yAxis: string; formatChapter: (n: number) => string },
): BookQualityEChartsOption {
  const xLabels = series.chapters.map((c) => labels.formatChapter(c.chapterNumber))
  const values = series.chapters.map((c) => {
    const val = c.afterSlop ?? c.beforeSlop ?? 0
    const color =
      c.p0Errors > 0
        ? palette.destructive
        : val >= series.maxSlopPenalty
          ? palette.warning
          : palette.success
    return {
      value: Number(val.toFixed(2)),
      itemStyle: { color, borderRadius: [4, 4, 0, 0] },
    }
  })

  return {
    backgroundColor: "transparent",
    tooltip: {
      trigger: "axis",
      backgroundColor: palette.card,
      borderColor: palette.border,
      textStyle: { color: palette.foreground, fontSize: 12 },
    },
    grid: { left: 42, right: 16, top: 24, bottom: series.chapters.length > 18 ? 48 : 28 },
    dataZoom: series.chapters.length > 18 ? [{ type: "inside" }, { type: "slider", height: 14, bottom: 4 }] : undefined,
    xAxis: {
      type: "category",
      data: xLabels,
      axisLine: { lineStyle: { color: palette.border } },
      axisLabel: { color: palette.mutedForeground, fontSize: 10 },
    },
    yAxis: {
      type: "value",
      min: 0,
      name: labels.yAxis,
      nameTextStyle: { color: palette.mutedForeground, fontSize: 10 },
      axisLabel: { color: palette.mutedForeground, fontSize: 10 },
      splitLine: { lineStyle: { color: palette.border, type: "dashed", opacity: 0.55 } },
    },
    series: [
      {
        name: labels.slop,
        type: "bar",
        barMaxWidth: 22,
        data: values,
        markLine: {
          symbol: "none",
          label: {
            formatter: `${labels.threshold} ${series.maxSlopPenalty.toFixed(1)}`,
            color: palette.warning,
            fontSize: 10,
          },
          lineStyle: { color: palette.warning, type: "dashed", width: 1.5 },
          data: [{ yAxis: series.maxSlopPenalty }],
        },
      },
    ],
  }
}

function BookQualityRadarCanvas({
  option,
  ariaLabel,
}: {
  readonly option: BookQualityEChartsOption
  readonly ariaLabel: string
}) {
  const radarRef = useRef<HTMLDivElement>(null)
  const radarId = useId()
  useResponsiveEChart(radarRef, option)
  return (
    <div className="@[56rem]/main:col-span-5">
      <div
        ref={radarRef}
        id={`book-radar-${radarId}`}
        data-testid="book-quality-radar-canvas"
        className="h-56 w-full"
        role="img"
        aria-label={ariaLabel}
      />
    </div>
  )
}

export function BookQualityEChartsPanel({
  series,
  onSelectChapter,
}: {
  readonly series: BookQualitySeries
  readonly onSelectChapter?: (chapterNumber: number) => void
}) {
  const { t } = useTranslation()
  const palette = useVisualThemePalette()
  const skylineRef = useRef<HTMLDivElement>(null)
  const skylineId = useId()

  const skylineOption = useMemo<BookQualityEChartsOption>(() => {
    const formatChapter = (n: number) => t("visualStudio.chapterShort", { n })
    if (series.mode === "scores") {
      return buildScoreSkylineOption(series, palette, {
        before: t("reviewCenter.bookOptimization.charts.beforeSeries"),
        after: t("reviewCenter.bookOptimization.charts.afterSeries"),
        target: t("reviewCenter.bookOptimization.charts.targetLine"),
        yAxis: t("reviewCenter.bookOptimization.charts.scoreAxis"),
        formatChapter,
      })
    }
    return buildSlopSkylineOption(series, palette, {
      slop: t("reviewCenter.bookOptimization.charts.slopSeries"),
      threshold: t("reviewCenter.bookOptimization.charts.slopThreshold"),
      yAxis: t("reviewCenter.bookOptimization.charts.slopAxis"),
      formatChapter,
    })
  }, [palette, series, t])

  const hasRadar = Boolean(series.avgBeforeRadar || series.avgAfterRadar)
  const radarOption = useMemo<BookQualityEChartsOption | null>(() => {
    if (!hasRadar) return null
    const indicator = SIX_REVIEW_DIMENSION_ORDER.map((key) => ({
      name: t(`reviewCenter.dimension.${key}`),
      max: 10,
    }))
    const data: NonNullable<RadarSeriesOption["data"]> = []
    if (series.avgBeforeRadar) {
      data.push({
        name: t("reviewCenter.bookOptimization.charts.beforeRadar"),
        value: SIX_REVIEW_DIMENSION_ORDER.map((k) => Number((series.avgBeforeRadar?.[k] ?? 0).toFixed(2))),
        lineStyle: { color: palette.mutedForeground, type: "dashed", width: 1.5 },
        itemStyle: { color: palette.mutedForeground },
        areaStyle: { color: palette.border, opacity: 0.22 },
      })
    }
    if (series.avgAfterRadar) {
      data.push({
        name: t("reviewCenter.bookOptimization.charts.afterRadar"),
        value: SIX_REVIEW_DIMENSION_ORDER.map((k) => Number((series.avgAfterRadar?.[k] ?? 0).toFixed(2))),
        lineStyle: { color: palette.primary, width: 2 },
        itemStyle: { color: palette.primary },
        areaStyle: { color: palette.primary, opacity: 0.2 },
      })
    }
    return {
      backgroundColor: "transparent",
      tooltip: {
        backgroundColor: palette.card,
        borderColor: palette.border,
        textStyle: { color: palette.foreground, fontSize: 12 },
      },
      legend: { bottom: 0, textStyle: { color: palette.mutedForeground, fontSize: 11 } },
      radar: {
        indicator,
        center: ["50%", "46%"],
        radius: "62%",
        axisName: { color: palette.foreground, fontSize: 10 },
        splitLine: { lineStyle: { color: palette.border, opacity: 0.7 } },
        splitArea: { areaStyle: { color: ["transparent", palette.accent] } },
      },
      series: [{ type: "radar", data }],
    }
  }, [hasRadar, palette, series.avgAfterRadar, series.avgBeforeRadar, t])

  useResponsiveEChart(skylineRef, skylineOption, (idx) => {
    const ch = series.chapters[idx]
    if (ch) onSelectChapter?.(ch.chapterNumber)
  })

  return (
    <div className={`grid gap-4 ${radarOption ? "grid-cols-1 @[56rem]/main:grid-cols-12" : "grid-cols-1"}`}>
      <div className={radarOption ? "@[56rem]/main:col-span-7" : ""}>
        <div
          ref={skylineRef}
          id={`book-skyline-${skylineId}`}
          data-testid="book-quality-skyline-canvas"
          className="h-56 w-full"
          role="img"
          aria-label={t("reviewCenter.bookOptimization.charts.skylineTitle")}
        />
      </div>
      {radarOption ? (
        <BookQualityRadarCanvas
          option={radarOption}
          ariaLabel={t("reviewCenter.bookOptimization.charts.radarTitle")}
        />
      ) : null}
    </div>
  )
}
