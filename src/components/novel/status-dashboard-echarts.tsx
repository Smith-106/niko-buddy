// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * StatusDashboardECharts — 状态总览懒加载 ECharts 画布（按需引入 echarts/core）。
 *
 * 包含两张只读图表：
 * 1. 实体构成 / 关系分布横向条图（EntityRelationBarCanvas）
 * 2. 伏笔跨章生命周期泳道甘特图（ForeshadowingSwimlaneCanvas）
 */

import { useEffect, useMemo, useRef } from "react"
import { useTranslation } from "react-i18next"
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
import { escapeHtml, type VisualThemePalette } from "@/lib/visual-theme-palette"
import type { DashboardBarItem, ForeshadowingSwimlaneItem } from "./status-dashboard-charts"

echarts.use([BarChart, GridComponent, TooltipComponent, CanvasRenderer])

type BarOption = ComposeOption<BarSeriesOption | GridComponentOption | TooltipComponentOption>

function useEChartsCanvas(
  containerRef: React.RefObject<HTMLDivElement | null>,
  option: BarOption | null,
  heightKey?: number,
): void {
  const chartRef = useRef<echarts.ECharts | null>(null)

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const chart = echarts.init(el, undefined, { renderer: "canvas" })
    chartRef.current = chart
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        if (el.clientWidth > 0 && el.clientHeight > 0) chart.resize()
      })
      ro.observe(el)
    }
    const handleWindowResize = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) chart.resize()
    }
    window.addEventListener("resize", handleWindowResize)
    return () => {
      ro?.disconnect()
      window.removeEventListener("resize", handleWindowResize)
      chart.dispose()
      chartRef.current = null
    }
  }, [containerRef])

  useEffect(() => {
    const chart = chartRef.current
    if (!chart || !option) return
    chart.setOption(option, { notMerge: true })
    const el = containerRef.current
    if (el && el.clientWidth > 0 && el.clientHeight > 0) chart.resize()
  }, [containerRef, heightKey, option])
}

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

function swimlaneColor(item: ForeshadowingSwimlaneItem, palette: VisualThemePalette): string {
  if (item.status === "resolved") return palette.success
  if (item.status === "abandoned") return palette.mutedForeground
  if (item.overdue) return palette.destructive
  if (item.status === "advanced") return palette.primary
  return palette.warning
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

  useEChartsCanvas(ref, option)

  return (
    <div
      ref={ref}
      data-testid="status-dashboard-entity-echarts"
      className="h-[228px] w-full"
    />
  )
}

export function StatusForeshadowingSwimlaneCanvas({
  items,
  minChapter,
  maxChapter,
  palette,
}: {
  readonly items: readonly ForeshadowingSwimlaneItem[]
  readonly minChapter: number
  readonly maxChapter: number
  readonly palette: VisualThemePalette
}) {
  const { t } = useTranslation()
  const ref = useRef<HTMLDivElement | null>(null)
  const option = useMemo<BarOption | null>(() => {
    if (items.length === 0) return null
    const reversed = [...items].reverse()
    const base = Math.max(1, minChapter)
    const axisMax = Math.max(base + 1, maxChapter + 1)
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
          const rangeText = item.resolved
            ? t("visualStudio.statusDashboard.swimlaneResolved", {
                planted: item.plantedChapter,
                end: item.endChapter,
              })
            : item.overdue
              ? t("visualStudio.statusDashboard.swimlanePlantedOverdue", {
                  planted: item.plantedChapter,
                  span: item.span,
                })
              : t("visualStudio.statusDashboard.swimlanePlanted", {
                  planted: item.plantedChapter,
                  span: item.span,
                })
          return `<div style="font-weight:600;margin-bottom:2px">${escapeHtml(item.name)}</div><div>${escapeHtml(rangeText)}</div>`
        },
      },
      grid: { top: 10, right: 64, bottom: 24, left: 124, containLabel: false },
      xAxis: {
        type: "value",
        min: 0,
        max: Math.max(2, axisMax - base + 1),
        minInterval: 1,
        axisLabel: {
          color: palette.mutedForeground,
          fontSize: 10,
          formatter: (val: number) => `Ch.${Math.round(base + val)}`,
        },
        splitLine: { lineStyle: { color: palette.border, type: "dashed" } },
      },
      yAxis: {
        type: "category",
        data: reversed.map((item) => item.name),
        axisLine: { lineStyle: { color: palette.border } },
        axisTick: { show: false },
        axisLabel: { color: palette.foreground, fontSize: 11, width: 116, overflow: "truncate" },
      },
      series: [
        {
          name: "offset",
          type: "bar",
          stack: "lifespan",
          silent: true,
          barMaxWidth: 16,
          itemStyle: { color: "transparent" },
          emphasis: { disabled: true },
          data: reversed.map((item) => Math.max(0, item.plantedChapter - base)),
        },
        {
          name: "span",
          type: "bar",
          stack: "lifespan",
          barMaxWidth: 16,
          data: reversed.map((item) => ({
            value: Math.max(1, item.endChapter - item.plantedChapter + 1),
            itemStyle: {
              color: swimlaneColor(item, palette),
              borderRadius: 6,
            },
          })),
          label: {
            show: true,
            position: "right",
            color: palette.mutedForeground,
            fontSize: 10,
            formatter: (param: { dataIndex: number }) => {
              const item = reversed[param.dataIndex]
              if (!item) return ""
              return item.resolved ? `Ch.${item.plantedChapter}→${item.endChapter}` : `Ch.${item.plantedChapter}+${item.span}`
            },
          },
        },
      ],
    }
  }, [items, maxChapter, minChapter, palette, t])

  const heightPx = Math.min(300, Math.max(196, items.length * 28 + 46))
  useEChartsCanvas(ref, option, heightPx)

  return (
    <div
      ref={ref}
      data-testid="status-dashboard-swimlane-echarts"
      style={{ height: `${heightPx}px` }}
      className="w-full"
    />
  )
}
