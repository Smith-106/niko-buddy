// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 工作台全书章节字数节奏波浪图（workbench-rhythm-echarts.tsx）全分支覆盖单测。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { render, screen } from "@/test-helpers/component-test-utils"
import type { VisualThemePalette } from "@/lib/visual-theme-palette"
import WorkbenchRhythmEChartsDefault, {
  WorkbenchRhythmECharts,
  type WorkbenchRhythmChartPoint,
} from "./workbench-rhythm-echarts"

type ClickHandler = (params: { dataIndex?: number }) => void

interface MockChart {
  readonly options: Array<Record<string, unknown>>
  readonly setOption: ReturnType<typeof vi.fn>
  readonly resize: ReturnType<typeof vi.fn>
  readonly dispose: ReturnType<typeof vi.fn>
  readonly on: ReturnType<typeof vi.fn>
  readonly off: ReturnType<typeof vi.fn>
  emitClick: (params: { dataIndex?: number }) => void
}

const { instances, echartsUseSpy, echartsInitSpy } = vi.hoisted(() => {
  const list: MockChart[] = []
  const useSpy = vi.fn()
  const initSpy = vi.fn(() => {
    const options: Array<Record<string, unknown>> = []
    const handlers = new Map<string, ClickHandler[]>()
    const chart: MockChart = {
      options,
      setOption: vi.fn((opt: Record<string, unknown>) => {
        options.push(opt)
      }),
      resize: vi.fn(),
      dispose: vi.fn(),
      on: vi.fn((event: string, cb: ClickHandler) => {
        const arr = handlers.get(event) ?? []
        arr.push(cb)
        handlers.set(event, arr)
      }),
      off: vi.fn((event: string, cb: ClickHandler) => {
        const arr = handlers.get(event)
        if (!arr) return
        handlers.set(
          event,
          arr.filter((fn) => fn !== cb),
        )
      }),
      emitClick(params) {
        for (const cb of [...(handlers.get("click") ?? [])]) {
          cb(params)
        }
      },
    }
    list.push(chart)
    return chart
  })
  return { instances: list, echartsUseSpy: useSpy, echartsInitSpy: initSpy }
})

vi.mock("echarts/core", () => ({
  use: (...args: unknown[]) => echartsUseSpy(...args),
  init: () => echartsInitSpy(),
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
  ...LIGHT_PALETTE,
  isDark: true,
  primary: "#d4735e",
}

function makePoints(count: number): WorkbenchRhythmChartPoint[] {
  return Array.from({ length: count }, (_, idx) => ({
    chapterLabel: `第${idx + 1}章`,
    title: idx === 0 ? `开篇<img src=x>&` : idx === 1 ? "" : `章节标题 ${idx + 1}`,
    words: 2000 + idx * 150,
    score: idx % 2 === 0 ? 8.6 : null,
    statusLabel: idx === 0 ? "已定稿<ok>" : "草稿",
  }))
}

function lastOption(): Record<string, unknown> {
  const chart = instances[instances.length - 1]
  return chart.options[chart.options.length - 1]
}

describe("WorkbenchRhythmECharts", () => {
  beforeEach(() => {
    instances.length = 0
    echartsInitSpy.mockClear()
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it("builds short-series option, escapes tooltip fields, formats yAxis, handles click and default ariaLabel", () => {
    expect(WorkbenchRhythmEChartsDefault).toBe(WorkbenchRhythmECharts)
    const onSelectIndex = vi.fn()

    const { unmount } = render(
      <WorkbenchRhythmECharts
        points={makePoints(6)}
        averageWords={2400}
        palette={LIGHT_PALETTE}
        unitLabel="字<u&>"
        avgLabel="均值"
        scoreLabel="综合分<b>"
        onSelectIndex={onSelectIndex}
      />,
    )

    const host = screen.getByTestId("workbench-rhythm-echarts")
    expect(host.getAttribute("aria-label")).toBe("综合分<b>")
    expect(instances).toHaveLength(1)

    const opt = lastOption()
    expect((opt.grid as { bottom: number }).bottom).toBe(24)
    const xAxis = opt.xAxis as { axisLabel: { rotate: number; interval: number | string } }
    expect(xAxis.axisLabel.rotate).toBe(0)
    expect(xAxis.axisLabel.interval).toBe(0)

    const yAxis = opt.yAxis as { axisLabel: { formatter: (v: number) => string } }
    expect(yAxis.axisLabel.formatter(2500)).toBe("2.5k")
    expect(yAxis.axisLabel.formatter(600)).toBe("600")

    const series = opt.series as Array<{
      itemStyle?: { opacity?: number }
      markLine?: { label?: { formatter?: string }; data?: Array<{ yAxis: number }> }
      showSymbol?: boolean
    }>
    expect(series[0].itemStyle?.opacity).toBe(0.42)
    expect(series[0].markLine?.data).toEqual([{ yAxis: 2400 }])
    expect(series[0].markLine?.label?.formatter).toContain("均值")
    expect(series[1].showSymbol).toBe(true)

    const tooltip = opt.tooltip as { formatter: (raw: unknown) => string }
    // 数组输入 + 有 score + XSS 转义
    const html0 = tooltip.formatter([{ dataIndex: 0 }])
    expect(html0).toContain("开篇&lt;img src=x&gt;&amp;")
    expect(html0).toContain("字&lt;u&amp;&gt;")
    expect(html0).toContain("已定稿&lt;ok&gt;")
    expect(html0).toContain("综合分&lt;b&gt;：<b>8.6</b>")

    // 非数组对象输入 + 空 title 回退 chapterLabel + score === null 无评分行
    const html1 = tooltip.formatter({ dataIndex: 1 })
    expect(html1).toContain("第2章")
    expect(html1).not.toContain("综合分")

    // 无效 / 越界输入返回空串
    expect(tooltip.formatter([])).toBe("")
    expect(tooltip.formatter({})).toBe("")
    expect(tooltip.formatter([{ dataIndex: 99 }])).toBe("")

    // 点击联动
    instances[0].emitClick({ dataIndex: 3 })
    expect(onSelectIndex).toHaveBeenCalledWith(3)

    unmount()
    expect(instances[0].off).toHaveBeenCalledTimes(1)
    expect(instances[0].dispose).toHaveBeenCalledTimes(1)
  })

  it("handles >14 and >24 chapter counts, dark opacity, averageWords=0, custom ariaLabel, and rAF ResizeObserver", () => {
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
    const cancelRafSpy = vi.fn()
    vi.stubGlobal("ResizeObserver", FakeResizeObserver)
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    vi.stubGlobal("cancelAnimationFrame", cancelRafSpy)

    const { rerender, unmount } = render(
      <WorkbenchRhythmECharts
        points={makePoints(15)}
        averageWords={0}
        palette={DARK_PALETTE}
        unitLabel="字"
        avgLabel="均值"
        scoreLabel="综合分"
        ariaLabel="章节字数节奏"
      />,
    )

    const host = screen.getByTestId("workbench-rhythm-echarts")
    expect(host.getAttribute("aria-label")).toBe("章节字数节奏")

    const opt15 = lastOption()
    expect((opt15.grid as { bottom: number }).bottom).toBe(36)
    expect((opt15.xAxis as { axisLabel: { rotate: number; interval: number | string } }).axisLabel.rotate).toBe(30)
    expect((opt15.xAxis as { axisLabel: { interval: number | string } }).axisLabel.interval).toBe(0)
    const series15 = opt15.series as Array<{
      itemStyle?: { opacity?: number }
      markLine?: unknown
      showSymbol?: boolean
    }>
    expect(series15[0].itemStyle?.opacity).toBe(0.52)
    expect(series15[0].markLine).toBeUndefined()
    expect(series15[1].showSymbol).toBe(true)

    // 超过 24 章：interval='auto' 且 showSymbol=false
    rerender(
      <WorkbenchRhythmECharts
        points={makePoints(26)}
        averageWords={2500}
        palette={DARK_PALETTE}
        unitLabel="字"
        avgLabel="均值"
        scoreLabel="综合分"
      />,
    )
    const opt26 = lastOption()
    expect((opt26.xAxis as { axisLabel: { interval: number | string } }).axisLabel.interval).toBe("auto")
    expect((opt26.series as Array<{ showSymbol?: boolean }>)[1].showSymbol).toBe(false)

    // 0x0 尺寸不触发 resize，正尺寸合并同帧多次通知为单次 resize
    FakeResizeObserver.last?.fire()
    for (const cb of rafQueue.splice(0, rafQueue.length)) cb(16)
    expect(instances[0].resize).toHaveBeenCalledTimes(0)

    Object.defineProperty(host, "clientWidth", { configurable: true, value: 640 })
    Object.defineProperty(host, "clientHeight", { configurable: true, value: 176 })
    FakeResizeObserver.last?.fire()
    FakeResizeObserver.last?.fire()
    for (const cb of rafQueue.splice(0, rafQueue.length)) cb(32)
    expect(instances[0].resize).toHaveBeenCalledTimes(1)

    // 再次排队未 flush 直接卸载，触发 cancelAnimationFrame 清理
    Object.defineProperty(host, "clientWidth", { configurable: true, value: 720 })
    FakeResizeObserver.last?.fire()
    unmount()
    expect(cancelRafSpy).toHaveBeenCalledTimes(1)
    expect(FakeResizeObserver.last?.disconnect).toHaveBeenCalledTimes(1)
    expect(instances[0].dispose).toHaveBeenCalledTimes(1)
  })
})
