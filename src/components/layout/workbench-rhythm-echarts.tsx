// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 工作台全书章节字数节奏波浪图（ECharts 懒加载模块）。
 * 仅引入树摇后的 echarts/core + BarChart + LineChart + Grid + Tooltip + MarkLine + CanvasRenderer。
 */

import { useEffect, useMemo, useRef } from "react"
import * as echarts from "echarts/core"
import { BarChart, LineChart } from "echarts/charts"
import { GridComponent, MarkLineComponent, TooltipComponent } from "echarts/components"
import { CanvasRenderer } from "echarts/renderers"
import { escapeHtml, type VisualThemePalette } from "@/lib/visual-theme-palette"

echarts.use([BarChart, LineChart, GridComponent, TooltipComponent, MarkLineComponent, CanvasRenderer])

export interface WorkbenchRhythmChartPoint {
  readonly chapterLabel: string
  readonly title: string
  readonly words: number
  readonly score: number | null
  readonly statusLabel: string
}

export interface WorkbenchRhythmEChartsProps {
  readonly points: readonly WorkbenchRhythmChartPoint[]
  readonly averageWords: number
  readonly palette: VisualThemePalette
  readonly unitLabel: string
  readonly avgLabel: string
  readonly scoreLabel: string
  readonly ariaLabel?: string
  readonly onSelectIndex?: (index: number) => void
}

function buildRhythmOption(props: WorkbenchRhythmEChartsProps): echarts.EChartsCoreOption {
  const { points, averageWords, palette, unitLabel, avgLabel, scoreLabel } = props
  const labels = points.map((p) => p.chapterLabel)
  const values = points.map((p) => p.words)
  const showRotate = points.length > 14

  return {
    animationDuration: 320,
    grid: { top: 24, right: 86, bottom: showRotate ? 36 : 24, left: 48, containLabel: false },
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "shadow" },
      backgroundColor: palette.card,
      borderColor: palette.border,
      borderWidth: 1,
      textStyle: { color: palette.foreground, fontSize: 12 },
      formatter: (raw: unknown) => {
        const list = Array.isArray(raw) ? raw : [raw]
        const first = list[0] as { dataIndex?: number } | undefined
        const idx = typeof first?.dataIndex === "number" ? first.dataIndex : -1
        const pt = points[idx]
        if (!pt) return ""
        const safeTitle = escapeHtml(pt.title || pt.chapterLabel)
        const safeStatus = escapeHtml(pt.statusLabel)
        const safeUnit = escapeHtml(unitLabel)
        const safeScoreLabel = escapeHtml(scoreLabel)
        const scoreRow =
          pt.score !== null
            ? `<div style="margin-top:2px;opacity:0.85">${safeScoreLabel}：<b>${pt.score.toFixed(1)}</b></div>`
            : ""
        return [
          `<div style="font-weight:600;margin-bottom:3px">${safeTitle}</div>`,
          `<div>${pt.words.toLocaleString()} ${safeUnit} · ${safeStatus}</div>`,
          scoreRow,
        ].join("")
      },
    },
    xAxis: {
      type: "category",
      data: labels,
      axisLine: { lineStyle: { color: palette.border } },
      axisTick: { show: false },
      axisLabel: {
        color: palette.mutedForeground,
        fontSize: 11,
        rotate: showRotate ? 30 : 0,
        interval: points.length > 24 ? "auto" : 0,
      },
    },
    yAxis: {
      type: "value",
      splitNumber: 3,
      axisLabel: {
        color: palette.mutedForeground,
        fontSize: 10,
        formatter: (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v)),
      },
      splitLine: { lineStyle: { color: palette.border, type: "dashed", opacity: 0.65 } },
    },
    series: [
      {
        type: "bar",
        name: unitLabel,
        data: values,
        barMaxWidth: 22,
        itemStyle: {
          color: palette.primary,
          opacity: palette.isDark ? 0.52 : 0.42,
          borderRadius: [4, 4, 0, 0],
        },
        emphasis: {
          itemStyle: { opacity: 0.92 },
        },
        markLine:
          averageWords > 0
            ? {
                silent: true,
                symbol: "none",
                lineStyle: { color: palette.warning, type: "dashed", width: 1.5 },
                label: {
                  show: true,
                  position: "end",
                  formatter: `${avgLabel} ${averageWords.toLocaleString()}`,
                  color: palette.warning,
                  fontSize: 10,
                },
                data: [{ yAxis: averageWords }],
              }
            : undefined,
      },
      {
        type: "line",
        name: avgLabel,
        data: values,
        smooth: 0.35,
        showSymbol: points.length <= 16,
        symbolSize: 5,
        lineStyle: { color: palette.primary, width: 2 },
        itemStyle: { color: palette.primary },
      },
    ],
  }
}

export function WorkbenchRhythmECharts(props: WorkbenchRhythmEChartsProps) {
  const { points, averageWords, palette, unitLabel, avgLabel, scoreLabel, ariaLabel, onSelectIndex } = props
  const containerRef = useRef<HTMLDivElement>(null)
  const chartRef = useRef<echarts.ECharts | null>(null)
  const onSelectRef = useRef(onSelectIndex)
  onSelectRef.current = onSelectIndex

  const option = useMemo(
    () => buildRhythmOption({ points, averageWords, palette, unitLabel, avgLabel, scoreLabel }),
    [points, averageWords, palette, unitLabel, avgLabel, scoreLabel],
  )

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const chart = echarts.init(el)
    chartRef.current = chart

    const handleClick = (params: { dataIndex?: number }) => {
      if (typeof params.dataIndex === "number") {
        onSelectRef.current?.(params.dataIndex)
      }
    }
    chart.on("click", handleClick)

    const onResize = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) chart.resize()
    }
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(onResize)
      observer.observe(el)
    }
    window.addEventListener("resize", onResize)

    return () => {
      chart.off("click", handleClick)
      observer?.disconnect()
      window.removeEventListener("resize", onResize)
      chart.dispose()
      chartRef.current = null
    }
  }, [])

  useEffect(() => {
    chartRef.current?.setOption(option, { notMerge: true })
  }, [option])

  return (
    <div
      ref={containerRef}
      data-testid="workbench-rhythm-echarts"
      className="h-44 w-full"
      aria-label={ariaLabel ?? scoreLabel}
    />
  )
}

export default WorkbenchRhythmECharts
