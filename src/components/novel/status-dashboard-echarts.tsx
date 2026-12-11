// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * StatusDashboardECharts — 状态总览懒加载 ECharts 画布（按需引入 echarts/core）。
 *
 * 仅保留只读实体构成 / 关系分布横向条图（StatusEntityRelationBarCanvas）；
 * 伏笔生命周期可视化由 ForeshadowingTimelineChain / ForeshadowingPlotTree 承载。
 */

import { useMemo, useRef } from "react"
import * as echarts from "echarts/core"
import type { ComposeOption } from "echarts/core"
import { BarChart, type BarSeriesOption } from "echarts/charts"
import {
  GridComponent,
  TooltipComponent,
  type GridComponentOption,
  type TooltipComponentOption,
} from "echarts/components"
import { CanvasRenderer } from "echarts/renderers"
import { useResponsiveEChart } from "@/components/ui/use-responsive-echart"
import { escapeHtml, type VisualThemePalette } from "@/lib/visual-theme-palette"
import type { DashboardBarItem } from "./status-dashboard-charts"

echarts.use([BarChart, GridComponent, TooltipComponent, CanvasRenderer])

type BarOption = ComposeOption<BarSeriesOption | GridComponentOption | TooltipComponentOption>

function toneColor(tone: DashboardBarItem["tone"], palette: VisualThemePalette): string {
  switch (tone) {
    case "success":
      return palette.success
    case "warning":
      return palette.warning
    case "destructive":
      return palette.destructive
    case "muted":
      return palette.mutedForeground
    default:
      return palette.primary
  }
}

export function StatusEntityRelationBarCanvas({
  items,
  palette,
  unitLabel,
}: {
  readonly items: readonly DashboardBarItem[]
  readonly palette: VisualThemePalette
  readonly unitLabel: string
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const option = useMemo<BarOption | null>(() => {
    if (items.length === 0) return null
    const reversed = [...items].reverse()
    return {
      animationDuration: 280,
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        backgroundColor: palette.card,
        borderColor: palette.border,
        textStyle: { color: palette.foreground, fontSize: 12 },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : []
          const idx = typeof list[0]?.dataIndex === "number" ? list[0].dataIndex : -1
          const item = reversed[idx]
          if (!item) return ""
          return `<div style="font-weight:600;margin-bottom:2px">${escapeHtml(item.label)}</div><div>${item.count} ${escapeHtml(unitLabel)}</div>`
        },
      },
      grid: { top: 10, right: 44, bottom: 18, left: 74, containLabel: false },
      xAxis: {
        type: "value",
        minInterval: 1,
        axisLabel: { color: palette.mutedForeground, fontSize: 10 },
        splitLine: { lineStyle: { color: palette.border, type: "dashed" } },
      },
      yAxis: {
        type: "category",
        data: reversed.map((item) => item.label),
        axisLine: { lineStyle: { color: palette.border } },
        axisTick: { show: false },
        axisLabel: { color: palette.foreground, fontSize: 11, width: 66, overflow: "truncate" },
      },
      series: [
        {
          type: "bar",
          barMaxWidth: 18,
          data: reversed.map((item) => ({
            value: item.count,
            itemStyle: {
              color: toneColor(item.tone, palette),
              borderRadius: [0, 6, 6, 0],
            },
          })),
          label: {
            show: true,
            position: "right",
            color: palette.mutedForeground,
            fontSize: 11,
            formatter: "{c}",
          },
        },
      ],
    }
  }, [items, palette, unitLabel])

  useResponsiveEChart(ref, option)

  return (
    <div
      ref={ref}
      data-testid="status-dashboard-entity-echarts"
      className="h-[228px] w-full"
    />
  )
}
