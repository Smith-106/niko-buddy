// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * BookAnalysisECharts — 拆文库懒加载 ECharts 图表画布（按需引入 echarts/core）。
 *
 * 包含两张只读交互图：
 * 1. 核心角色戏份/重要度横向天际线（点击柱条直接联动选中角色）
 * 2. 拆书章节字数节奏柱线图（含均线参考与拆解状态着色）
 */

import { useMemo, useRef } from "react"
import { useTranslation } from "react-i18next"
import * as echarts from "echarts/core"
import type { ComposeOption } from "echarts/core"
import { BarChart, type BarSeriesOption } from "echarts/charts"
import {
  GridComponent,
  MarkLineComponent,
  TooltipComponent,
  type GridComponentOption,
  type MarkLineComponentOption,
  type TooltipComponentOption,
} from "echarts/components"
import { CanvasRenderer } from "echarts/renderers"
import { useResponsiveEChart } from "@/components/ui/use-responsive-echart"
import { escapeHtml, type VisualThemePalette } from "@/lib/visual-theme-palette"
import { PAYOFF_TYPE_LABELS, STORY_HOOK_LABELS } from "@/lib/novel/book-analysis"
import type { ChapterRhythmBar, ChapterRhythmMetric, CharacterWeightBar } from "./book-analysis-visual-charts"

echarts.use([BarChart, GridComponent, MarkLineComponent, TooltipComponent, CanvasRenderer])

type AnalysisBarOption = ComposeOption<
  BarSeriesOption | GridComponentOption | MarkLineComponentOption | TooltipComponentOption
>

function categoryColor(category: CharacterWeightBar["category"], palette: VisualThemePalette): string {
  switch (category) {
    case "protagonist":
      return palette.primary
    case "antagonist":
      return palette.destructive
    case "supporting":
      return palette.warning
    default:
      return palette.mutedForeground
  }
}

function chapterStatusColor(status: ChapterRhythmBar["status"], palette: VisualThemePalette): string {
  switch (status) {
    case "done":
      return palette.success
    case "failed":
      return palette.destructive
    case "running":
      return palette.warning
    default:
      return palette.primary
  }
}

export function BookAnalysisCharacterWeightCanvas({
  items,
  selectedCharacterId,
  palette,
  compact,
  onSelectCharacter,
}: {
  readonly items: readonly CharacterWeightBar[]
  readonly selectedCharacterId: string | null
  readonly palette: VisualThemePalette
  readonly compact: boolean
  readonly onSelectCharacter?: (characterId: string) => void
}) {
  const { t } = useTranslation()
  const ref = useRef<HTMLDivElement | null>(null)
  const reversed = useMemo(() => [...items].reverse(), [items])

  const option = useMemo<AnalysisBarOption | null>(() => {
    if (reversed.length === 0) return null
    return {
      animationDuration: 260,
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
          const header = t("visualStudio.bookAnalysis.tooltipCharHeader", {
            name: escapeHtml(item.name),
            category: escapeHtml(item.categoryLabel),
          })
          const detail = t("visualStudio.bookAnalysis.tooltipCharDetail", {
            importance: item.importance,
            count: item.appearanceCount,
          })
          return `<div style="font-weight:600;margin-bottom:2px">${header}</div><div>${detail}</div>`
        },
      },
      grid: { top: 8, right: 44, bottom: 18, left: 78, containLabel: false },
      xAxis: {
        type: "value",
        min: 0,
        max: Math.max(10, ...reversed.map((item) => item.importance)),
        axisLabel: { color: palette.mutedForeground, fontSize: 10 },
        splitLine: { lineStyle: { color: palette.border, type: "dashed" } },
      },
      yAxis: {
        type: "category",
        data: reversed.map((item) => item.name),
        axisLine: { lineStyle: { color: palette.border } },
        axisTick: { show: false },
        axisLabel: { color: palette.foreground, fontSize: 11, width: 70, overflow: "truncate" },
      },
      series: [
        {
          type: "bar",
          barMaxWidth: 16,
          data: reversed.map((item) => {
            const active = item.id === selectedCharacterId
            return {
              value: item.importance,
              itemStyle: {
                color: categoryColor(item.category, palette),
                borderRadius: [0, 6, 6, 0],
                borderColor: active ? palette.foreground : "transparent",
                borderWidth: active ? 1.5 : 0,
              },
            }
          }),
          label: {
            show: true,
            position: "right",
            color: palette.mutedForeground,
            fontSize: 10,
            formatter: "{c}",
          },
        },
      ],
    }
  }, [palette, reversed, selectedCharacterId, t])

  const heightPx = compact
    ? Math.min(188, Math.max(120, items.length * 24 + 34))
    : Math.min(276, Math.max(156, items.length * 26 + 38))

  useResponsiveEChart(ref, option, {
    onDataIndexClick: (idx) => {
      const picked = reversed[idx]
      if (picked) onSelectCharacter?.(picked.id)
    },
  })

  return (
    <div
      ref={ref}
      data-testid="book-analysis-character-echarts"
      style={{ height: `${heightPx}px` }}
      className="w-full cursor-pointer"
    />
  )
}

export function BookAnalysisChapterRhythmCanvas({
  items,
  avgCharCount,
  metric = "words",
  avgMetricValue,
  palette,
}: {
  readonly items: readonly ChapterRhythmBar[]
  readonly avgCharCount: number
  readonly metric?: ChapterRhythmMetric
  readonly avgMetricValue?: number
  readonly palette: VisualThemePalette
}) {
  const { t } = useTranslation()
  const ref = useRef<HTMLDivElement | null>(null)
  const effectiveAvg = avgMetricValue ?? avgCharCount

  const option = useMemo<AnalysisBarOption | null>(() => {
    if (items.length === 0) return null
    return {
      animationDuration: 260,
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        backgroundColor: palette.card,
        borderColor: palette.border,
        textStyle: { color: palette.foreground, fontSize: 12 },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : []
          const idx = typeof list[0]?.dataIndex === "number" ? list[0].dataIndex : -1
          const item = items[idx]
          if (!item) return ""
          const detailLine =
            metric === "tension"
              ? t("visualStudio.bookAnalysis.tooltipChapterTension", {
                  score: item.tensionScore ?? 0,
                  hook: escapeHtml(item.hookType ? STORY_HOOK_LABELS[item.hookType] : "-"),
                  payoff: escapeHtml(item.payoffType ? PAYOFF_TYPE_LABELS[item.payoffType] : "-"),
                })
              : metric === "dialogue"
                ? t("visualStudio.bookAnalysis.tooltipChapterDialogue", {
                    pct: Math.round((item.dialogueRatio ?? 0) * 100),
                  })
                : t("visualStudio.bookAnalysis.tooltipChapterWords", {
                    count: item.charCount.toLocaleString(),
                  })
          return `<div style="font-weight:600;margin-bottom:2px">${escapeHtml(item.label)} ${escapeHtml(item.title)}</div><div>${detailLine}</div>`
        },
      },
      grid: { top: 20, right: 18, bottom: 26, left: 48, containLabel: false },
      xAxis: {
        type: "category",
        data: items.map((item) => item.label),
        axisLine: { lineStyle: { color: palette.border } },
        axisTick: { show: false },
        axisLabel: { color: palette.mutedForeground, fontSize: 10 },
      },
      yAxis: {
        type: "value",
        ...(metric === "tension" ? { min: 0, max: 10 } : metric === "dialogue" ? { min: 0, max: 100 } : {}),
        axisLabel: { color: palette.mutedForeground, fontSize: 10 },
        splitLine: { lineStyle: { color: palette.border, type: "dashed" } },
      },
      series: [
        {
          type: "bar",
          barMaxWidth: 22,
          data: items.map((item) => ({
            value:
              metric === "tension"
                ? (item.tensionScore ?? 0)
                : metric === "dialogue"
                  ? Math.round((item.dialogueRatio ?? 0) * 100)
                  : item.charCount,
            itemStyle: {
              color:
                metric === "tension" && (item.tensionScore ?? 0) >= 8
                  ? palette.destructive
                  : chapterStatusColor(item.status, palette),
              borderRadius: [5, 5, 0, 0],
            },
          })),
          markLine:
            effectiveAvg > 0
              ? {
                  symbol: ["none", "none"],
                  silent: true,
                  lineStyle: { color: palette.warning, type: "dashed", width: 1.5 },
                  label: {
                    color: palette.mutedForeground,
                    fontSize: 10,
                    formatter: t("visualStudio.bookAnalysis.avgMarkLine", {
                      count: metric === "dialogue" ? `${effectiveAvg}%` : effectiveAvg.toLocaleString(),
                    }),
                  },
                  data: [{ yAxis: effectiveAvg }],
                }
              : undefined,
        },
      ],
    }
  }, [effectiveAvg, items, metric, palette, t])

  useResponsiveEChart(ref, option)

  return (
    <div
      ref={ref}
      data-testid="book-analysis-rhythm-echarts"
      className="h-[212px] w-full"
    />
  )
}
