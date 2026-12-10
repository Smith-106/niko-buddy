// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 诊断中心门控流水线漏斗图与预算归因横向图（ECharts 懒加载模块）。
 * 树摇引入 FunnelChart + BarChart + Grid + Tooltip + CanvasRenderer；所有动态 tooltip 字段均经 escapeHtml 转义。
 */

import { useEffect, useMemo, useRef } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import * as echarts from "echarts/core"
import { BarChart, FunnelChart } from "echarts/charts"
import { GridComponent, TooltipComponent } from "echarts/components"
import { CanvasRenderer } from "echarts/renderers"
import {
  escapeHtml,
  pickContrastTextColor,
  type VisualThemePalette,
} from "@/lib/visual-theme-palette"

echarts.use([BarChart, FunnelChart, GridComponent, TooltipComponent, CanvasRenderer])

export interface FunnelChartStageInput {
  readonly key: string
  readonly label: string
  readonly count: number
  readonly sharePct: number
  readonly tone: "primary" | "info" | "success" | "warning" | "destructive"
}

export interface AttributionChartRowInput {
  readonly key: string
  readonly label: string
  readonly tokens: number
  readonly calls: number
  readonly wallclockMs: number
  readonly eventsCounted: number
  readonly sharePct: number
}

export type AttributionMetricMode = "tokens" | "calls" | "wallclockMs"

export interface DiagnosticsBudgetEChartsProps {
  readonly funnelStages: readonly FunnelChartStageInput[]
  readonly attributionRows: readonly AttributionChartRowInput[]
  readonly metricMode: AttributionMetricMode
  readonly palette: VisualThemePalette
}

function resolveToneColor(tone: FunnelChartStageInput["tone"], palette: VisualThemePalette): string {
  switch (tone) {
    case "success":
      return palette.success
    case "warning":
      return palette.warning
    case "destructive":
      return palette.destructive
    case "info":
      return palette.info
    case "primary":
    default:
      return palette.primary
  }
}

function buildFunnelOption(
  stages: readonly FunnelChartStageInput[],
  palette: VisualThemePalette,
  t: TFunction,
): echarts.EChartsCoreOption {
  const activeStages = stages.filter((s) => s.count > 0)
  return {
    animationDuration: 300,
    tooltip: {
      trigger: "item",
      backgroundColor: palette.card,
      borderColor: palette.border,
      borderWidth: 1,
      textStyle: { color: palette.foreground, fontSize: 12 },
      formatter: (raw: unknown) => {
        const item = raw as { dataIndex?: number }
        const st = typeof item?.dataIndex === "number" ? activeStages[item.dataIndex] : undefined
        if (!st) return ""
        const eventsLabel = escapeHtml(t("visualStudio.diagnostics.eventsLabel"))
        const shareText = escapeHtml(t("visualStudio.diagnostics.sharePct", { share: st.sharePct }))
        return [
          `<div style="font-weight:600;margin-bottom:2px">${escapeHtml(st.label)}</div>`,
          `<div>${eventsLabel}<b>${st.count.toLocaleString()}</b> (${shareText})</div>`,
        ].join("")
      },
    },
    series: [
      {
        type: "funnel",
        left: "6%",
        top: 10,
        bottom: 10,
        width: "88%",
        minSize: "22%",
        maxSize: "100%",
        sort: "none",
        gap: 4,
        label: {
          show: true,
          position: "inside",
          fontSize: 11,
          fontWeight: 600,
          formatter: (raw: unknown) => {
            const p = raw as { name?: string; value?: number }
            return `${p.name ?? ""} (${p.value ?? 0})`
          },
        },
        itemStyle: {
          borderColor: palette.card,
          borderWidth: 1.5,
          borderRadius: 4,
        },
        data: activeStages.map((st) => {
          const fillColor = resolveToneColor(st.tone, palette)
          const labelColor = pickContrastTextColor(fillColor, "#faf6ee", "#1c1917")
          return {
            name: st.label,
            value: st.count,
            itemStyle: { color: fillColor },
            label: { color: labelColor },
          }
        }),
      },
    ],
  }
}

function buildAttributionOption(
  rows: readonly AttributionChartRowInput[],
  metricMode: AttributionMetricMode,
  palette: VisualThemePalette,
  t: TFunction,
): echarts.EChartsCoreOption {
  const topRows = rows.slice(0, 7).reverse()
  const unitText =
    metricMode === "calls"
      ? t("visualStudio.diagnostics.unitCalls")
      : metricMode === "wallclockMs"
        ? t("visualStudio.diagnostics.unitDurationSec")
        : "Tokens"
  return {
    animationDuration: 300,
    grid: { top: 8, right: 56, bottom: 20, left: 124, containLabel: false },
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
        const row = typeof first?.dataIndex === "number" ? topRows[first.dataIndex] : undefined
        if (!row) return ""
        const sec = (row.wallclockMs / 1000).toFixed(1)
        const tokenLabel = escapeHtml(t("visualStudio.diagnostics.tokenLabel"))
        const callsDuration = escapeHtml(
          t("visualStudio.diagnostics.callsAndDuration", { calls: row.calls.toLocaleString(), sec }),
        )
        return [
          `<div style="font-weight:600;margin-bottom:3px">${escapeHtml(row.label)}</div>`,
          `<div>${tokenLabel}<b>${row.tokens.toLocaleString()}</b> (${row.sharePct}%)</div>`,
          `<div>${callsDuration}</div>`,
        ].join("")
      },
    },
    xAxis: {
      type: "value",
      splitNumber: 3,
      axisLabel: {
        color: palette.mutedForeground,
        fontSize: 10,
        formatter: (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v)),
      },
      splitLine: { lineStyle: { color: palette.border, type: "dashed", opacity: 0.65 } },
    },
    yAxis: {
      type: "category",
      data: topRows.map((r) => r.label),
      axisLine: { lineStyle: { color: palette.border } },
      axisTick: { show: false },
      axisLabel: {
        color: palette.foreground,
        fontSize: 11,
        width: 116,
        overflow: "truncate",
      },
    },
    series: [
      {
        type: "bar",
        name: unitText,
        barMaxWidth: 18,
        data: topRows.map((r) =>
          metricMode === "calls"
            ? r.calls
            : metricMode === "wallclockMs"
              ? Number((r.wallclockMs / 1000).toFixed(2))
              : r.tokens,
        ),
        itemStyle: {
          color: palette.primary,
          borderRadius: [0, 4, 4, 0],
          opacity: palette.isDark ? 0.85 : 0.78,
        },
        label: {
          show: true,
          position: "right",
          color: palette.mutedForeground,
          fontSize: 10,
          formatter: (raw: unknown) => {
            const p = raw as { value?: number }
            const val = typeof p.value === "number" ? p.value : 0
            if (metricMode === "wallclockMs") return `${val.toFixed(1)}s`
            return val >= 1000 ? `${(val / 1000).toFixed(1)}k` : String(val)
          },
        },
      },
    ],
  }
}

function ManagedChartCanvas({
  option,
  testId,
  ariaLabel,
}: {
  option: echarts.EChartsCoreOption
  testId: string
  ariaLabel: string
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const chartRef = useRef<echarts.ECharts | null>(null)

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const chart = echarts.init(el)
    chartRef.current = chart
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
      observer?.disconnect()
      window.removeEventListener("resize", onResize)
      chart.dispose()
      chartRef.current = null
    }
  }, [])

  useEffect(() => {
    chartRef.current?.setOption(option, { notMerge: true })
  }, [option])

  return <div ref={containerRef} data-testid={testId} className="h-52 w-full" aria-label={ariaLabel} />
}

export function DiagnosticsBudgetECharts(props: DiagnosticsBudgetEChartsProps) {
  const { funnelStages, attributionRows, metricMode, palette } = props
  const { t } = useTranslation()
  const funnelOption = useMemo(() => buildFunnelOption(funnelStages, palette, t), [funnelStages, palette, t])
  const attrOption = useMemo(
    () => buildAttributionOption(attributionRows, metricMode, palette, t),
    [attributionRows, metricMode, palette, t],
  )
  const hasFunnel = funnelStages.some((s) => s.count > 0)
  const hasAttr = attributionRows.length > 0
  const metricLabel =
    metricMode === "calls"
      ? t("visualStudio.diagnostics.byCalls")
      : metricMode === "wallclockMs"
        ? t("visualStudio.diagnostics.byDurationSec")
        : t("visualStudio.diagnostics.byTokens")

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <div className="rounded-lg border border-border/80 bg-card/70 p-3">
        <div className="mb-1.5 flex items-center justify-between text-xs">
          <span className="font-medium text-foreground">{t("visualStudio.diagnostics.funnelTitle")}</span>
          <span className="text-muted-foreground">{t("visualStudio.diagnostics.funnelSubtitle")}</span>
        </div>
        {hasFunnel ? (
          <ManagedChartCanvas
            option={funnelOption}
            testId="diagnostics-funnel-echarts"
            ariaLabel={t("visualStudio.diagnostics.funnelChartAria")}
          />
        ) : (
          <p className="py-16 text-center text-xs text-muted-foreground">{t("visualStudio.diagnostics.funnelEmpty")}</p>
        )}
      </div>

      <div className="rounded-lg border border-border/80 bg-card/70 p-3">
        <div className="mb-1.5 flex items-center justify-between text-xs">
          <span className="font-medium text-foreground">{t("visualStudio.diagnostics.attributionTitle")}</span>
          <span className="text-muted-foreground">{metricLabel}</span>
        </div>
        {hasAttr ? (
          <ManagedChartCanvas
            option={attrOption}
            testId="diagnostics-attribution-echarts"
            ariaLabel={t("visualStudio.diagnostics.attributionChartAria")}
          />
        ) : (
          <p className="py-16 text-center text-xs text-muted-foreground">
            {t("visualStudio.diagnostics.attributionEmpty")}
          </p>
        )}
      </div>
    </div>
  )
}

export default DiagnosticsBudgetECharts
