// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 可视化驾驶舱与降级/懒加载图表容器全覆盖单测：
 * - diagnostics-visual-cockpit.tsx
 * - style-engine-radar-card.tsx
 * - status-dashboard-charts.tsx
 * - book-analysis-visual-charts.tsx
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import type { DismantlingChapter, ExtractedCharacter } from "@/lib/novel/character"

const {
  canRenderCanvasChartsMock,
} = vi.hoisted(() => ({
  canRenderCanvasChartsMock: vi.fn<() => boolean>(() => false),
}))

vi.mock("echarts/core", () => ({
  use: () => {},
  init: () => ({
    setOption: () => {},
    resize: () => {},
    dispose: () => {},
    on: () => {},
    off: () => {},
  }),
}))

vi.mock("echarts/charts", () => ({
  BarChart: {},
  FunnelChart: {},
  RadarChart: {},
  LineChart: {},
}))

vi.mock("echarts/components", () => ({
  DataZoomComponent: {},
  GridComponent: {},
  LegendComponent: {},
  MarkLineComponent: {},
  RadarComponent: {},
  TooltipComponent: {},
}))

vi.mock("echarts/renderers", () => ({
  CanvasRenderer: {},
}))

vi.mock("@/lib/visual-theme-palette", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/visual-theme-palette")>()
  return {
    ...actual,
    canRenderCanvasCharts: () => canRenderCanvasChartsMock(),
  }
})

import {
  BookAnalysisVisualOverview,
  deriveBookAnalysisVisualSeries,
} from "./book-analysis-visual-charts"

describe("BookAnalysisVisualOverview & deriveBookAnalysisVisualSeries", () => {
  beforeEach(() => {
    canRenderCanvasChartsMock.mockReturnValue(false)
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  const characters: ExtractedCharacter[] = [
    {
      id: "c1",
      name: "沈听寒",
      aliases: [],
      importance: 9,
      category: "protagonist",
      firstAppearance: 1,
      lastAppearance: 10,
      appearanceCount: 20,
      description: "",
      personality: "",
      speechStyle: "",
      relationships: [],
      keyEvents: [],
    },
    {
      id: "c2",
      name: "谢玄冥",
      aliases: [],
      importance: 9,
      category: "antagonist",
      firstAppearance: 1,
      lastAppearance: 10,
      appearanceCount: 15,
      description: "",
      personality: "",
      speechStyle: "",
      relationships: [],
      keyEvents: [],
    },
    {
      id: "c3",
      name: "阿宁",
      aliases: [],
      importance: 5,
      category: "supporting",
      firstAppearance: 2,
      lastAppearance: 8,
      appearanceCount: 6,
      description: "",
      personality: "",
      speechStyle: "",
      relationships: [],
      keyEvents: [],
    },
    {
      id: "c4",
      name: "掌柜",
      aliases: [],
      importance: 5,
      category: "minor",
      firstAppearance: 3,
      lastAppearance: 4,
      appearanceCount: 6,
      description: "",
      personality: "",
      speechStyle: "",
      relationships: [],
      keyEvents: [],
    },
    {
      id: "c5",
      name: "路人甲",
      aliases: [],
      importance: -2,
      category: "minor",
      firstAppearance: 4,
      lastAppearance: 4,
      appearanceCount: -1,
      description: "",
      personality: "",
      speechStyle: "",
      relationships: [],
      keyEvents: [],
    },
  ]

  const chapters: DismantlingChapter[] = [
    { id: "ch2", chapterNumber: 2, title: "暗流", content: "夜色 沉沉 ".repeat(40), status: "running" },
    { id: "ch1", chapterNumber: 1, title: "起势", content: "长街灯火。".repeat(30), status: "done" },
  ]

  it("derives sorted characters with tie-breakers, clamps negatives, and handles defaults", () => {
    const empty = deriveBookAnalysisVisualSeries({})
    expect(empty.topCharacters).toEqual([])
    expect(empty.chapterRhythm).toEqual([])
    expect(empty.avgCharCount).toBe(0)

    const derived = deriveBookAnalysisVisualSeries({
      characters,
      chapters,
      maxCharacters: 5,
      maxChapters: 2,
    })
    expect(derived.topCharacters.map((c) => c.id)).toEqual(["c1", "c2", "c3", "c4", "c5"])
    expect(derived.topCharacters[4]?.importance).toBe(0)
    expect(derived.topCharacters[4]?.appearanceCount).toBe(0)
    expect(derived.categoryCounts).toEqual({ protagonist: 1, antagonist: 1, supporting: 1, minor: 2 })
    expect(derived.chapterRhythm.map((c) => c.chapterNumber)).toEqual([1, 2])
    expect(derived.avgCharCount).toBeGreaterThan(0)
  })

  it("renders null when empty, fallback regular & compact modes, single-panel variants, and lazy ECharts canvases", async () => {
    const empty = render(<BookAnalysisVisualOverview />)
    expect(empty.container.innerHTML).toBe("")
    empty.unmount()

    const onSelectCharacter = vi.fn()
    // 双列非紧凑降级模式 + dismantlingProjectTitle + 点击选中角色
    const { rerender } = render(
      <BookAnalysisVisualOverview
        characters={characters}
        dismantlingChapters={chapters}
        dismantlingProjectTitle="剑来拆解"
        selectedCharacterId="c1"
        onSelectCharacter={onSelectCharacter}
      />,
    )
    expect(screen.getByTestId("book-analysis-visual-overview").className).toContain("lg:grid-cols-2")
    expect(screen.getByTestId("book-analysis-character-fallback")).toBeTruthy()
    expect(screen.getByTestId("book-analysis-rhythm-fallback")).toBeTruthy()
    expect(screen.getByText(/剑来拆解/)).toBeTruthy()
    fireEvent.click(screen.getByTestId("book-analysis-weight-bar-c2"))
    expect(onSelectCharacter).toHaveBeenCalledWith("c2")

    // 紧凑降级模式（div 而非 button）
    rerender(
      <BookAnalysisVisualOverview
        characters={characters}
        dismantlingChapters={chapters}
        selectedCharacterId="c1"
        compact
      />,
    )
    expect(screen.getByTestId("book-analysis-weight-bar-c1").tagName).toBe("DIV")

    // 仅角色（部分分类计数为 0，且无章节面板）
    rerender(<BookAnalysisVisualOverview characters={[characters[0]]} />)
    expect(screen.getByTestId("book-analysis-character-fallback")).toBeTruthy()
    expect(screen.queryByTestId("book-analysis-rhythm-fallback")).toBeNull()

    // 仅章节（无角色、无标题）
    rerender(<BookAnalysisVisualOverview dismantlingChapters={chapters} />)
    expect(screen.queryByTestId("book-analysis-character-fallback")).toBeNull()
    expect(screen.getByTestId("book-analysis-rhythm-fallback")).toBeTruthy()

    // 开启 Canvas ECharts 懒加载模式
    canRenderCanvasChartsMock.mockReturnValue(true)
    rerender(
      <BookAnalysisVisualOverview
        characters={characters}
        dismantlingChapters={chapters}
        selectedCharacterId="c1"
        onSelectCharacter={onSelectCharacter}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId("book-analysis-character-echarts")).toBeTruthy()
      expect(screen.getByTestId("book-analysis-rhythm-echarts")).toBeTruthy()
    })
  })
})
