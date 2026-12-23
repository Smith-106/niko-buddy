// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals } from "@/test-helpers/component-test-utils"
import type { OutlineModel } from "@/lib/novel/director"
import { outlineChapterId } from "@/lib/novel/director"
import * as visualTheme from "@/lib/visual-theme-palette"
import { BookPeakMapChart } from "./book-peak-map-chart"
import { BookPeakMapEChartsCanvas } from "./book-peak-map-echarts"

const echartOptionSpy = vi.hoisted(() => ({ lastOption: null as Record<string, unknown> | null }))

vi.mock("@/components/ui/use-responsive-echart", () => ({
  useResponsiveEChart: (_ref: unknown, option: Record<string, unknown> | null) => {
    echartOptionSpy.lastOption = option
  },
}))

function makeOutline(): OutlineModel {
  return {
    schemaVersion: 2,
    updatedAt: "2026-12-23",
    volumes: [
      {
        number: 1,
        title: "初入宗门",
        arc: "奠基铺垫",
        peakTier: "setup",
        peakIntensity: 35,
        peakClimaxEvent: "入门大考",
        chapters: [
          {
            id: outlineChapterId(1, 1),
            volume: 1,
            chapter: 1,
            title: "山门",
            pov: "林渊",
            arc: "入门",
            entities: [],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "入门", scenes: [], emotion: "平静" },
            updatedAt: "2026-12-23",
          },
          {
            id: outlineChapterId(1, 12),
            volume: 1,
            chapter: 12,
            title: "大考",
            pov: "林渊",
            arc: "入门",
            entities: [],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "通过", scenes: [], emotion: "激动" },
            updatedAt: "2026-12-23",
          },
        ],
      },
      {
        number: 2,
        title: "风云暗涌",
        arc: "秘境历练",
        peakTier: "rising",
        peakIntensity: 68,
        chapters: [
          {
            id: outlineChapterId(2, 13),
            volume: 2,
            chapter: 13,
            title: "入秘境",
            pov: "林渊",
            arc: "秘境",
            entities: [],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "探索", scenes: [], emotion: "紧张" },
            updatedAt: "2026-12-23",
          },
        ],
      },
      {
        number: 3,
        title: "宗门浩劫",
        arc: "",
        peakTier: "climax",
        peakIntensity: 86,
        chapters: [],
      },
      {
        number: 4,
        title: "终局清算",
        arc: "决战天穹",
        peakTier: "finale",
        peakIntensity: 96,
        peakClimaxEvent: "斩断因果",
        chapters: [],
      },
    ],
  }
}

describe("BookPeakMapChart & BookPeakMapEChartsCanvas (W2-4)", () => {
  beforeEach(() => {
    setupDomGlobals()
    echartOptionSpy.lastOption = null
  })

  afterEach(() => {
    cleanup()
  })

  it("returns null when outline is empty or null", () => {
    const { container } = render(<BookPeakMapChart outline={null} />)
    expect(container.firstChild).toBeNull()
  })

  it("renders accessible peak table with all 4 tiers and toggles view button aria-pressed", () => {
    render(<BookPeakMapChart outline={makeOutline()} />)
    expect(screen.getByTestId("book-peak-map-section")).toBeInTheDocument()
    expect(screen.getByTestId("book-peak-map-table-wrap")).toBeInTheDocument()
    expect(screen.getByTestId("book-peak-map-row-1")).toHaveTextContent("Ch.1–12")
    expect(screen.getByTestId("book-peak-map-row-2")).toHaveTextContent("Ch.13")
    expect(screen.getByTestId("book-peak-map-row-3")).toHaveTextContent("待规划")
    expect(screen.getByTestId("book-peak-map-row-4")).toHaveTextContent("斩断因果")

    const toggle = screen.getByTestId("book-peak-map-toggle-table")
    expect(toggle.getAttribute("aria-pressed")).toBe("false")
    fireEvent.click(toggle)
    expect(toggle.getAttribute("aria-pressed")).toBe("true")
    fireEvent.click(toggle)
    expect(toggle.getAttribute("aria-pressed")).toBe("false")
  })

  it("lazy-loads BookPeakMapEChartsCanvas when canvas charts are supported", async () => {
    const spy = vi.spyOn(visualTheme, "canRenderCanvasCharts").mockReturnValue(true)
    try {
      render(<BookPeakMapChart outline={makeOutline()} />)
      expect(await screen.findByTestId("book-peak-map-echarts")).toBeInTheDocument()
      fireEvent.click(screen.getByTestId("book-peak-map-toggle-table"))
      expect(screen.getByTestId("book-peak-map-table-wrap")).toBeInTheDocument()
    } finally {
      spy.mockRestore()
    }
  })

  it("builds ECharts option and formats tooltip safely in BookPeakMapEChartsCanvas", () => {
    const palette = {
      isDark: false,
      primary: "#3b82f6",
      primaryForeground: "#ffffff",
      accent: "#dbeafe",
      info: "#0ea5e9",
      foreground: "#111827",
      mutedForeground: "#6b7280",
      card: "#ffffff",
      border: "#e5e7eb",
      success: "#10b981",
      warning: "#f59e0b",
      destructive: "#ef4444",
    }
    render(<BookPeakMapEChartsCanvas points={[]} palette={palette} />)
    expect(echartOptionSpy.lastOption).toBeNull()

    cleanup()
    render(
      <BookPeakMapEChartsCanvas
        points={[
          {
            volumeNumber: 1,
            title: "起卷<script>",
            arc: "铺垫",
            chapterCount: 5,
            startChapter: 1,
            endChapter: 5,
            peakTier: "setup",
            peakIntensity: 40,
            peakClimaxEvent: "事件A",
            isExplicit: true,
          },
          {
            volumeNumber: 2,
            title: "终卷",
            arc: "",
            chapterCount: 0,
            startChapter: null,
            endChapter: null,
            peakTier: "finale",
            peakIntensity: 95,
            peakClimaxEvent: "",
            isExplicit: true,
          },
        ]}
        palette={palette}
      />,
    )
    expect(screen.getByTestId("book-peak-map-echarts")).toBeInTheDocument()
    const opt = echartOptionSpy.lastOption as { tooltip: { formatter: (params: unknown) => string } }
    expect(opt).toBeTruthy()
    const html0 = opt.tooltip.formatter([{ dataIndex: 0 }])
    expect(html0).toContain("&lt;script&gt;")
    expect(html0).toContain("事件A")
    const html1 = opt.tooltip.formatter([{ dataIndex: 1 }])
    expect(html1).toContain("95")
    expect(opt.tooltip.formatter([{ dataIndex: 99 }])).toBe("")
    expect(opt.tooltip.formatter("not-array")).toBe("")
  })
})
