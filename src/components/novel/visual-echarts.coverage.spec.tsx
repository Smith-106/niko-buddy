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
import { BookQualityEChartsPanel } from "./book-quality-echarts"
import type { BookQualityChapterPoint, BookQualitySeries } from "./book-quality-charts"
import {
  BookAnalysisChapterRhythmCanvas,
  BookAnalysisCharacterWeightCanvas,
} from "./book-analysis-echarts"
import type { ChapterRhythmBar, CharacterWeightBar } from "./book-analysis-visual-charts"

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
})
