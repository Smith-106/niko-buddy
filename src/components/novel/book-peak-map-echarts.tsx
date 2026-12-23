// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * BookPeakMapECharts — 懒加载全书卷级峰谷张力曲线画布（按需引入 echarts/core）。
 */

import { useMemo, useRef } from "react"
import { useTranslation } from "react-i18next"
import * as echarts from "echarts/core"
import type { ComposeOption } from "echarts/core"
import { LineChart, type LineSeriesOption } from "echarts/charts"
import {
  GridComponent,
  MarkPointComponent,
  TooltipComponent,
  type GridComponentOption,
  type MarkPointComponentOption,
  type TooltipComponentOption,
} from "echarts/components"
import { CanvasRenderer } from "echarts/renderers"
import { useResponsiveEChart } from "@/components/ui/use-responsive-echart"
import { escapeHtml, type VisualThemePalette } from "@/lib/visual-theme-palette"
import type { BookPeakPoint } from "@/lib/novel/director"

echarts.use([LineChart, GridComponent, MarkPointComponent, TooltipComponent, CanvasRenderer])

type PeakMapOption = ComposeOption<
  LineSeriesOption | GridComponentOption | MarkPointComponentOption | TooltipComponentOption
>

export function BookPeakMapEChartsCanvas({
  points,
  palette,
}: {
  readonly points: readonly BookPeakPoint[]
  readonly palette: VisualThemePalette
}) {
  const { t } = useTranslation()
  const ref = useRef<HTMLDivElement | null>(null)

  const option = useMemo<PeakMapOption | null>(() => {
    if (points.length === 0) return null
    return {
      animationDuration: 260,
      tooltip: {
        trigger: "axis",
        backgroundColor: palette.card,
        borderColor: palette.border,
        textStyle: { color: palette.foreground, fontSize: 12 },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : []
          const idx = typeof list[0]?.dataIndex === "number" ? list[0].dataIndex : -1
          const item = points[idx]
          if (!item) return ""
          const tierText = t(`visualStudio.storyline.peakMap.tier.${item.peakTier}`)
          const titleLine = `<strong>V${item.volumeNumber} · ${escapeHtml(item.title)}</strong>`
          const scoreLine = t("visualStudio.storyline.peakMap.tooltipScore", {
            tier: escapeHtml(tierText),
            intensity: item.peakIntensity,
          })
          const eventLine = item.peakClimaxEvent
            ? `<br/>${escapeHtml(item.peakClimaxEvent)}`
            : ""
          return `${titleLine}<br/>${scoreLine}${eventLine}`
        },
      },
      grid: { left: 40, right: 20, top: 28, bottom: 32 },
      xAxis: {
        type: "category",
        data: points.map((p) => `V${p.volumeNumber}`),
        axisLine: { lineStyle: { color: palette.border } },
        axisLabel: { color: palette.mutedForeground, fontSize: 11 },
      },
      yAxis: {
        type: "value",
        min: 0,
        max: 100,
        splitLine: { lineStyle: { color: palette.border, type: "dashed" } },
        axisLabel: { color: palette.mutedForeground, fontSize: 11 },
      },
      series: [
        {
          type: "line",
          smooth: 0.32,
          symbolSize: 8,
          data: points.map((p) => p.peakIntensity),
          lineStyle: { color: palette.primary, width: 2.5 },
          itemStyle: { color: palette.primary, borderColor: palette.card, borderWidth: 2 },
          areaStyle: { color: palette.accent, opacity: 0.28 },
          markPoint: {
            symbolSize: 34,
            data: [{ type: "max", name: t("visualStudio.storyline.peakMap.maxMark") }],
            itemStyle: { color: palette.warning },
            label: { color: palette.card, fontSize: 10 },
          },
        },
      ],
    }
  }, [palette, points, t])

  useResponsiveEChart(ref, option)

  return (
    <div
      ref={ref}
      data-testid="book-peak-map-echarts"
      className="h-[220px] w-full"
    />
  )
}
