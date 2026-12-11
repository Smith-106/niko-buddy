// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * ECharts 懒加载画布单测全覆盖：
 * - diagnostics-budget-echarts.tsx
 * - book-quality-echarts.tsx
 * - book-analysis-echarts.tsx
 * - status-dashboard-echarts.tsx
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { render, screen } from "@/test-helpers/component-test-utils"
import type { VisualThemePalette } from "@/lib/visual-theme-palette"
import DiagnosticsBudgetEChartsDefault, {
  DiagnosticsBudgetECharts,
  type AttributionChartRowInput,
  type FunnelChartStageInput,
} from "./diagnostics-budget-echarts"
import { BookQualityEChartsPanel } from "./book-quality-echarts"
import type { BookQualityChapterPoint, BookQualitySeries } from "./book-quality-charts"
import {
  BookAnalysisChapterRhythmCanvas,
  BookAnalysisCharacterWeightCanvas,
} from "./book-analysis-echarts"
import type { ChapterRhythmBar, CharacterWeightBar } from "./book-analysis-visual-charts"
import { StatusEntityRelationBarCanvas } from "./status-dashboard-echarts"
import type { DashboardBarItem } from "./status-dashboard-charts"

type ClickHandler = (params: { dataIndex?: number; seriesIndex?: number; name?: string; value?: unknown }) => void

interface MockChartInstance {
  readonly el: HTMLElement
  readonly options: Array<Record<string, unknown>>
  readonly setOption: ReturnType<typeof vi.fn>
  readonly resize: ReturnType<typeof vi.fn>
  readonly dispose: ReturnType<typeof vi.fn>
  readonly on: ReturnType<typeof vi.fn>
  readonly off: ReturnType<typeof vi.fn>
  readonly handlers: Map<string, ClickHandler[]>
  emitClick: (params: { dataIndex?: number }) => void
}

const { mockInstances, echartsUseSpy, echartsInitSpy } = vi.hoisted(() => {
  const instances: MockChartInstance[] = []
  const useSpy = vi.fn()
  const initSpy = vi.fn((el: HTMLElement) => {
    const options: Array<Record<string, unknown>> = []
    const handlers = new Map<string, ClickHandler[]>()
    const instance: MockChartInstance = {
      el,
      options,
      handlers,
      setOption: vi.fn((opt: Record<string, unknown>) => {
        options.push(opt)
      }),
      resize: vi.fn(),
      dispose: vi.fn(),
      on: vi.fn((event: string, cb: ClickHandler) => {
        const list = handlers.get(event) ?? []
        list.push(cb)
        handlers.set(event, list)
      }),
      off: vi.fn((event: string, cb: ClickHandler) => {
        const list = handlers.get(event)
        if (!list) return
        handlers.set(
          event,
          list.filter((fn) => fn !== cb),
        )
      }),
      emitClick(params) {
        for (const cb of [...(handlers.get("click") ?? [])]) {
          cb(params)
        }
      },
    }
    instances.push(instance)
    return instance
  })
  return { mockInstances: instances, echartsUseSpy: useSpy, echartsInitSpy: initSpy }
})

vi.mock("echarts/core", () => ({
  use: (...args: unknown[]) => echartsUseSpy(...args),
  init: (el: HTMLElement) => echartsInitSpy(el),
}))

const LIGHT_PALETTE: VisualThemePalette = {
  isDark: false,
  foreground: "#2c241b",
  mutedForeground: "#6b6156",
  primary: "#a84432",
  primaryForeground: "#faf6ee",
  card: "#faf6ee",
  border: "#ddd3c2",
  accent: "#efe6d5",
  info: "#2f6496",
  success: "#2d7a4f",
  warning: "#b4711d",
  destructive: "#b83b32",
}

const DARK_PALETTE: VisualThemePalette = {
  isDark: true,
  foreground: "#e8e3d9",
  mutedForeground: "#9e9689",
  primary: "#d4735e",
  primaryForeground: "#1c1917",
  card: "#201e1b",
  border: "#38332d",
  accent: "#2d2924",
  info: "#72a8df",
  success: "#4ba672",
  warning: "#d89c3d",
  destructive: "#e05c53",
}

function lastOptionOf(instanceIndex: number): Record<string, unknown> {
  const inst = mockInstances[instanceIndex]
  if (!inst || inst.options.length === 0) {
    throw new Error(`No captured option for chart instance ${instanceIndex}`)
  }
  return inst.options[inst.options.length - 1]
}

interface AxisTooltipOption {
  formatter: (raw: unknown) => string
}

interface AxisLabelOption {
  axisLabel: {
    formatter: (v: number) => string
  }
}

interface SeriesItemOption {
  name?: string
  data?: Array<{
    name?: string
    value?: number | null
    itemStyle?: { color?: string; borderColor?: string; borderWidth?: number }
    label?: { color?: string }
  } | number | null>
  itemStyle?: { opacity?: number; color?: string }
  label?: { formatter?: ((raw: unknown) => string) | string }
  markLine?: {
    label?: { formatter?: string }
    data?: Array<{ yAxis: number }>
  }
}

describe("visual-echarts.coverage", () => {
  beforeEach(() => {
    mockInstances.length = 0
    echartsInitSpy.mockClear()
    document.documentElement.className = ""
    document.documentElement.removeAttribute("data-theme")
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  describe("DiagnosticsBudgetECharts", () => {
    const sampleStages: FunnelChartStageInput[] = [
      { key: "retrieval", label: "上下文检索", count: 12, sharePct: 100, tone: "info" },
      { key: "generate", label: "正文生成<tag>", count: 10, sharePct: 83, tone: "primary" },
      { key: "gate-pass", label: "门控通过", count: 8, sharePct: 67, tone: "success" },
      { key: "retry", label: "返修重试", count: 3, sharePct: 25, tone: "warning" },
      { key: "fail", label: "阻断失败", count: 1, sharePct: 8, tone: "destructive" },
      { key: "empty", label: "零事件阶段", count: 0, sharePct: 0, tone: "primary" },
    ]

    const sampleRows: AttributionChartRowInput[] = Array.from({ length: 8 }, (_, idx) => ({
      key: `row-${idx}`,
      label: idx === 0 ? `生成<script>&"'` : `阶段-${idx}`,
      tokens: (8 - idx) * 600,
      calls: 10 - idx,
      wallclockMs: (idx + 1) * 1250,
      eventsCounted: idx + 1,
      sharePct: Math.round(((8 - idx) / 36) * 100),
    }))

    it("renders both charts, resolves all tones, escapes XSS, and invokes every formatter in tokens mode", () => {
      expect(DiagnosticsBudgetEChartsDefault).toBe(DiagnosticsBudgetECharts)

      const { unmount } = render(
        <DiagnosticsBudgetECharts
          funnelStages={sampleStages}
          attributionRows={sampleRows}
          metricMode="tokens"
          palette={LIGHT_PALETTE}
        />,
      )

      expect(screen.getByTestId("diagnostics-funnel-echarts")).toBeTruthy()
      expect(screen.getByTestId("diagnostics-attribution-echarts")).toBeTruthy()
      expect(mockInstances).toHaveLength(2)

      // 漏斗图 option 与全部回调校验
      const funnelOpt = lastOptionOf(0)
      const funnelTooltip = funnelOpt.tooltip as AxisTooltipOption
      const funnelHtml = funnelTooltip.formatter({ dataIndex: 1 })
      expect(funnelHtml).toContain("正文生成&lt;tag&gt;")
      expect(funnelHtml).toContain("10")
      expect(funnelTooltip.formatter({ dataIndex: 99 })).toBe("")
      expect(funnelTooltip.formatter({})).toBe("")
      expect(funnelTooltip.formatter(null)).toBe("")

      const funnelSeries = (funnelOpt.series as SeriesItemOption[])[0]
      const funnelData = funnelSeries.data as Array<{ itemStyle: { color: string }; label: { color: string } }>
      expect(funnelData).toHaveLength(5) // 过滤掉 count === 0
      expect(funnelData.map((d) => d.itemStyle.color)).toEqual([
        LIGHT_PALETTE.info,
        LIGHT_PALETTE.primary,
        LIGHT_PALETTE.success,
        LIGHT_PALETTE.warning,
        LIGHT_PALETTE.destructive,
      ])
      const funnelLabelFmt = funnelSeries.label?.formatter as (raw: unknown) => string
      expect(funnelLabelFmt({ name: "门控通过", value: 8 })).toBe("门控通过 (8)")
      expect(funnelLabelFmt({})).toBe(" (0)")

      // 归因图 option、slice(0, 7) 倒序与全部 formatter 校验
      const attrOpt = lastOptionOf(1)
      const attrTooltip = attrOpt.tooltip as AxisTooltipOption
      // topRows = rows.slice(0, 7).reverse() => index 6 对应 row-0
      const attrHtmlArr = attrTooltip.formatter([{ dataIndex: 6 }])
      expect(attrHtmlArr).toContain("生成&lt;script&gt;&amp;&quot;&#39;")
      expect(attrHtmlArr).toContain("4,800")
      const attrHtmlObj = attrTooltip.formatter({ dataIndex: 0 })
      expect(attrHtmlObj).toContain("阶段-6")
      expect(attrTooltip.formatter([])).toBe("")
      expect(attrTooltip.formatter([{ dataIndex: 99 }])).toBe("")

      const xAxis = attrOpt.xAxis as AxisLabelOption
      expect(xAxis.axisLabel.formatter(1500)).toBe("1.5k")
      expect(xAxis.axisLabel.formatter(800)).toBe("800")

      const attrSeries = (attrOpt.series as SeriesItemOption[])[0]
      expect(attrSeries.itemStyle?.opacity).toBe(0.78)
      expect(attrSeries.data).toHaveLength(7)
      const attrLabelFmt = attrSeries.label?.formatter as (raw: unknown) => string
      expect(attrLabelFmt({ value: 2400 })).toBe("2.4k")
      expect(attrLabelFmt({ value: 320 })).toBe("320")
      expect(attrLabelFmt({})).toBe("0")

      unmount()
      expect(mockInstances[0].dispose).toHaveBeenCalledTimes(1)
      expect(mockInstances[1].dispose).toHaveBeenCalledTimes(1)
    })

    it("supports calls and wallclockMs metric modes, dark palette opacity, and empty states", () => {
      const { rerender, unmount } = render(
        <DiagnosticsBudgetECharts
          funnelStages={sampleStages}
          attributionRows={sampleRows.slice(0, 2)}
          metricMode="calls"
          palette={DARK_PALETTE}
        />,
      )

      const callsOpt = lastOptionOf(1)
      const callsSeries = (callsOpt.series as SeriesItemOption[])[0]
      expect(callsSeries.itemStyle?.opacity).toBe(0.85)
      expect(callsSeries.data).toEqual([9, 10])

      rerender(
        <DiagnosticsBudgetECharts
          funnelStages={sampleStages}
          attributionRows={sampleRows.slice(0, 2)}
          metricMode="wallclockMs"
          palette={DARK_PALETTE}
        />,
      )

      const durationOpt = lastOptionOf(1)
      const durationSeries = (durationOpt.series as SeriesItemOption[])[0]
      expect(durationSeries.data).toEqual([2.5, 1.25])
      const durationFmt = durationSeries.label?.formatter as (raw: unknown) => string
      expect(durationFmt({ value: 2.5 })).toBe("2.5s")
      expect(durationFmt({})).toBe("0.0s")

      // 空漏斗与空归因走占位文案
      rerender(
        <DiagnosticsBudgetECharts
          funnelStages={[{ key: "zero", label: "零", count: 0, sharePct: 0, tone: "info" }]}
          attributionRows={[]}
          metricMode="tokens"
          palette={LIGHT_PALETTE}
        />,
      )
      expect(screen.queryByTestId("diagnostics-funnel-echarts")).toBeNull()
      expect(screen.queryByTestId("diagnostics-attribution-echarts")).toBeNull()

      unmount()
    })
  })

  describe("BookQualityEChartsPanel", () => {
    function makeChapters(count: number): BookQualityChapterPoint[] {
      return Array.from({ length: count }, (_, idx) => ({
        chapterNumber: idx + 1,
        title: `第${idx + 1}章`,
        beforeMedian: idx === 0 ? null : 7.2 + (idx % 3) * 0.4,
        afterMedian: idx === 1 ? null : 8.5 + (idx % 2) * 0.5,
        beforeSlop: idx === 0 ? null : 4.2,
        afterSlop: idx === 0 ? null : idx === 1 ? null : idx === 2 ? 6.5 : 2.1,
        p0Errors: idx === 0 ? 2 : 0,
        status: "done",
        hasDraft: true,
      }))
    }

    it("renders scores mode with >18 chapters (dataZoom), both radars, and chapter click callback", () => {
      const onSelectChapter = vi.fn()
      const series: BookQualitySeries = {
        mode: "scores",
        chapters: makeChapters(20),
        avgBeforeRadar: { thrill: 7.1, pacing: 7.4 },
        avgAfterRadar: { thrill: 8.6, pull: 8.9 },
        targetMedianScore: 8.5,
        maxSlopPenalty: 5,
        improvedCount: 18,
        p0ErrorChapters: 1,
      }

      const { unmount } = render(
        <BookQualityEChartsPanel series={series} onSelectChapter={onSelectChapter} />,
      )

      expect(screen.getByTestId("book-quality-skyline-canvas")).toBeTruthy()
      expect(screen.getByTestId("book-quality-radar-canvas")).toBeTruthy()
      expect(mockInstances).toHaveLength(2)

      // 注意：子组件 BookQualityRadarCanvas 的 useEffect 先于父组件 BookQualityEChartsPanel 执行
      const radarInst = mockInstances.find((inst) => inst.el.getAttribute("data-testid") === "book-quality-radar-canvas")
      const skylineInst = mockInstances.find((inst) => inst.el.getAttribute("data-testid") === "book-quality-skyline-canvas")
      expect(radarInst).toBeDefined()
      expect(skylineInst).toBeDefined()

      const skylineOpt = skylineInst!.options[skylineInst!.options.length - 1]
      expect(Array.isArray(skylineOpt.dataZoom)).toBe(true)
      expect((skylineOpt.grid as { bottom: number }).bottom).toBe(48)
      const scoreSeries = skylineOpt.series as SeriesItemOption[]
      expect(scoreSeries[0].data?.[0]).toBeNull()
      const afterItems = scoreSeries[1].data as Array<{ value: number | null; itemStyle: { color: string } }>
      expect(afterItems[0].itemStyle.color).toBe(LIGHT_PALETTE.destructive)
      expect(afterItems[1].value).toBeNull()
      expect(afterItems[2].itemStyle.color).toBe(LIGHT_PALETTE.primary)

      const radarOpt = radarInst!.options[radarInst!.options.length - 1]
      const radarSeries = (radarOpt.series as Array<{ data: Array<{ value: number[] }> }>)[0]
      expect(radarSeries.data).toHaveLength(2)
      expect(radarSeries.data[0].value).toHaveLength(6)

      // 点击有效章节索引、越界索引与非数字索引
      skylineInst!.emitClick({ dataIndex: 2 })
      expect(onSelectChapter).toHaveBeenCalledWith(3)
      skylineInst!.emitClick({ dataIndex: 999 })
      skylineInst!.emitClick({})
      expect(onSelectChapter).toHaveBeenCalledTimes(1)

      unmount()
    })

    it("renders slop mode with <=18 chapters (no dataZoom) and >18 chapters, plus single/no radar branches", () => {
      const shortSlopSeries: BookQualitySeries = {
        mode: "slop",
        chapters: makeChapters(4),
        avgBeforeRadar: null,
        avgAfterRadar: null,
        targetMedianScore: 8.5,
        maxSlopPenalty: 5,
        improvedCount: 2,
        p0ErrorChapters: 1,
      }

      const { rerender, unmount } = render(<BookQualityEChartsPanel series={shortSlopSeries} />)
      expect(screen.queryByTestId("book-quality-radar-canvas")).toBeNull()
      expect(mockInstances).toHaveLength(1)

      const shortOpt = lastOptionOf(0)
      expect(shortOpt.dataZoom).toBeUndefined()
      expect((shortOpt.grid as { bottom: number }).bottom).toBe(28)
      const slopItems = ((shortOpt.series as SeriesItemOption[])[0].data ?? []) as Array<{
        value: number
        itemStyle: { color: string }
      }>
      // idx 0: p0Errors=2 -> destructive; idx 1: beforeSlop=4.2 < 5 -> success; idx 2: afterSlop=6.5 >= 5 -> warning; idx 3: afterSlop=2.1 -> success
      expect(slopItems[0].value).toBe(0)
      expect(slopItems[0].itemStyle.color).toBe(LIGHT_PALETTE.destructive)
      expect(slopItems[1].value).toBe(4.2)
      expect(slopItems[1].itemStyle.color).toBe(LIGHT_PALETTE.success)
      expect(slopItems[2].value).toBe(6.5)
      expect(slopItems[2].itemStyle.color).toBe(LIGHT_PALETTE.warning)

      // 无 onSelectChapter 时点击安全不抛错
      mockInstances[0].emitClick({ dataIndex: 0 })

      // 切换为 >18 章 slop + 仅 avgBeforeRadar + scores<=18
      rerender(
        <BookQualityEChartsPanel
          series={{
            ...shortSlopSeries,
            chapters: makeChapters(19),
            avgBeforeRadar: { thrill: 6.5 },
            avgAfterRadar: null,
          }}
        />,
      )
      expect(screen.getByTestId("book-quality-radar-canvas")).toBeTruthy()
      const updatedSkylineOpt = mockInstances[0].options[mockInstances[0].options.length - 1]
      expect(Array.isArray(updatedSkylineOpt.dataZoom)).toBe(true)

      rerender(
        <BookQualityEChartsPanel
          series={{
            ...shortSlopSeries,
            mode: "scores",
            chapters: makeChapters(3),
            avgBeforeRadar: null,
            avgAfterRadar: { pacing: 8.2 },
          }}
        />,
      )
      const shortScoreOpt = mockInstances[0].options[mockInstances[0].options.length - 1]
      expect(shortScoreOpt.dataZoom).toBeUndefined()

      unmount()
    })
  })

  describe("BookAnalysisECharts", () => {
    const characters: CharacterWeightBar[] = [
      { id: "c1", name: "沈听寒<b>", importance: 9.5, appearanceCount: 18, category: "protagonist", categoryLabel: "主角&" },
      { id: "c2", name: "谢玄冥", importance: 8.2, appearanceCount: 11, category: "antagonist", categoryLabel: "反派" },
      { id: "c3", name: "苏晚晴", importance: 6.8, appearanceCount: 9, category: "supporting", categoryLabel: "配角" },
      { id: "c4", name: "掌柜", importance: 3.0, appearanceCount: 2, category: "minor", categoryLabel: "次要" },
    ]

    const chapters: ChapterRhythmBar[] = [
      { id: "ch1", chapterNumber: 1, label: "Ch.1", title: "雨夜<script>", charCount: 3200, status: "done" },
      { id: "ch2", chapterNumber: 2, label: "Ch.2", title: "断桥", charCount: 2800, status: "failed" },
      { id: "ch3", chapterNumber: 3, label: "Ch.3", title: "伏杀", charCount: 3500, status: "running" },
      { id: "ch4", chapterNumber: 4, label: "Ch.4", title: "余烬", charCount: 2900, status: "pending" },
    ]

    it("renders character weight canvas in regular and compact modes, escapes tooltip, handles click and empty list", () => {
      const onSelectCharacter = vi.fn()
      const { rerender, unmount } = render(
        <BookAnalysisCharacterWeightCanvas
          items={characters}
          selectedCharacterId="c1"
          palette={LIGHT_PALETTE}
          compact={false}
          onSelectCharacter={onSelectCharacter}
        />,
      )

      const host = screen.getByTestId("book-analysis-character-echarts")
      expect(host.style.height).toBe("156px")
      expect(mockInstances).toHaveLength(1)

      const opt = lastOptionOf(0)
      const seriesData = ((opt.series as SeriesItemOption[])[0].data ?? []) as Array<{
        itemStyle: { color: string; borderColor: string; borderWidth: number }
      }>
      // reversed: [c4(minor), c3(supporting), c2(antagonist), c1(protagonist, active)]
      expect(seriesData.map((d) => d.itemStyle.color)).toEqual([
        LIGHT_PALETTE.mutedForeground,
        LIGHT_PALETTE.warning,
        LIGHT_PALETTE.destructive,
        LIGHT_PALETTE.primary,
      ])
      expect(seriesData[3].itemStyle.borderColor).toBe(LIGHT_PALETTE.foreground)
      expect(seriesData[3].itemStyle.borderWidth).toBe(1.5)
      expect(seriesData[0].itemStyle.borderColor).toBe("transparent")

      const tooltip = opt.tooltip as AxisTooltipOption
      const html = tooltip.formatter([{ dataIndex: 3 }])
      expect(html).toContain("沈听寒&lt;b&gt;")
      expect(html).toContain("主角&amp;")
      expect(tooltip.formatter("not-array")).toBe("")
      expect(tooltip.formatter([{}])).toBe("")
      expect(tooltip.formatter([{ dataIndex: 99 }])).toBe("")

      // 点击事件回传 reversed[idx].id
      mockInstances[0].emitClick({ dataIndex: 3 })
      expect(onSelectCharacter).toHaveBeenCalledWith("c1")
      mockInstances[0].emitClick({ dataIndex: 99 })
      expect(onSelectCharacter).toHaveBeenCalledTimes(1)

      // compact 模式 + 无 onSelectCharacter
      rerender(
        <BookAnalysisCharacterWeightCanvas
          items={characters}
          selectedCharacterId={null}
          palette={DARK_PALETTE}
          compact
        />,
      )
      expect(screen.getByTestId("book-analysis-character-echarts").style.height).toBe("130px")
      mockInstances[0].emitClick({ dataIndex: 0 })

      // 空数组时 option 为 null，释放旧图表实例
      rerender(
        <BookAnalysisCharacterWeightCanvas
          items={[]}
          selectedCharacterId={null}
          palette={DARK_PALETTE}
          compact
        />,
      )
      expect(mockInstances[0].dispose).toHaveBeenCalledTimes(1)

      unmount()
    })

    it("renders chapter rhythm canvas with status colors, markLine toggling, tooltip escaping, and empty list", () => {
      const { rerender, unmount } = render(
        <BookAnalysisChapterRhythmCanvas items={chapters} avgCharCount={3100} palette={LIGHT_PALETTE} />,
      )

      expect(screen.getByTestId("book-analysis-rhythm-echarts")).toBeTruthy()
      expect(mockInstances).toHaveLength(1)

      const opt = lastOptionOf(0)
      const series = (opt.series as SeriesItemOption[])[0]
      const barData = (series.data ?? []) as Array<{ itemStyle: { color: string } }>
      expect(barData.map((d) => d.itemStyle.color)).toEqual([
        LIGHT_PALETTE.success,
        LIGHT_PALETTE.destructive,
        LIGHT_PALETTE.warning,
        LIGHT_PALETTE.primary,
      ])
      expect(series.markLine?.data).toEqual([{ yAxis: 3100 }])

      const tooltip = opt.tooltip as AxisTooltipOption
      const html = tooltip.formatter([{ dataIndex: 0 }])
      expect(html).toContain("Ch.1 雨夜&lt;script&gt;")
      expect(tooltip.formatter("bad")).toBe("")
      expect(tooltip.formatter([{}])).toBe("")
      expect(tooltip.formatter([{ dataIndex: 88 }])).toBe("")

      // avgCharCount === 0 隐藏均线
      rerender(<BookAnalysisChapterRhythmCanvas items={chapters} avgCharCount={0} palette={DARK_PALETTE} />)
      const noMarkOpt = lastOptionOf(0)
      expect((noMarkOpt.series as SeriesItemOption[])[0].markLine).toBeUndefined()

      // 空数据
      rerender(<BookAnalysisChapterRhythmCanvas items={[]} avgCharCount={0} palette={DARK_PALETTE} />)
      expect(mockInstances[0].dispose).toHaveBeenCalledTimes(1)

      unmount()
    })
  })

  describe("StatusEntityRelationBarCanvas", () => {
    const items: DashboardBarItem[] = [
      { key: "char", label: "角色<1>", count: 15, tone: "primary" },
      { key: "loc", label: "地点", count: 9, tone: "success" },
      { key: "org", label: "组织", count: 5, tone: "warning" },
      { key: "evt", label: "事件", count: 4, tone: "destructive" },
      { key: "rule", label: "铁律", count: 2, tone: "muted" },
    ]

    it("renders all 5 tone colors, reverses display order, escapes HTML in tooltip, and handles ResizeObserver + empty state", () => {
      class FakeResizeObserver {
        static last: FakeResizeObserver | null = null
        readonly observe = vi.fn()
        readonly disconnect = vi.fn()
        private readonly cb: () => void
        constructor(cb: () => void) {
          this.cb = cb
          FakeResizeObserver.last = this
        }
        fire() {
          this.cb()
        }
      }

      const rafQueue: FrameRequestCallback[] = []
      vi.stubGlobal("ResizeObserver", FakeResizeObserver)
      vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
        rafQueue.push(cb)
        return rafQueue.length
      })
      vi.stubGlobal("cancelAnimationFrame", vi.fn())

      const { rerender, unmount } = render(
        <StatusEntityRelationBarCanvas items={items} palette={LIGHT_PALETTE} unitLabel="项&条" />,
      )

      const host = screen.getByTestId("status-dashboard-entity-echarts")
      expect(mockInstances).toHaveLength(1)

      const opt = lastOptionOf(0)
      const seriesData = ((opt.series as SeriesItemOption[])[0].data ?? []) as Array<{
        value: number
        itemStyle: { color: string }
      }>
      expect(seriesData.map((d) => d.itemStyle.color)).toEqual([
        LIGHT_PALETTE.mutedForeground,
        LIGHT_PALETTE.destructive,
        LIGHT_PALETTE.warning,
        LIGHT_PALETTE.success,
        LIGHT_PALETTE.primary,
      ])

      const tooltip = opt.tooltip as AxisTooltipOption
      const html = tooltip.formatter([{ dataIndex: 4 }])
      expect(html).toContain("角色&lt;1&gt;")
      expect(html).toContain("15 项&amp;条")
      expect(tooltip.formatter(null)).toBe("")
      expect(tooltip.formatter([{}])).toBe("")
      expect(tooltip.formatter([{ dataIndex: 99 }])).toBe("")

      // ResizeObserver 响应正尺寸变化
      Object.defineProperty(host, "clientWidth", { configurable: true, value: 420 })
      Object.defineProperty(host, "clientHeight", { configurable: true, value: 228 })
      FakeResizeObserver.last?.fire()
      for (const cb of rafQueue.splice(0, rafQueue.length)) cb(16)
      expect(mockInstances[0].resize).toHaveBeenCalledTimes(1)

      // 空数据释放实例
      rerender(<StatusEntityRelationBarCanvas items={[]} palette={LIGHT_PALETTE} unitLabel="项" />)
      expect(mockInstances[0].dispose).toHaveBeenCalledTimes(1)
      expect(FakeResizeObserver.last?.disconnect).toHaveBeenCalledTimes(1)

      unmount()
    })
  })
})
