// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import fs from "node:fs"
import path from "node:path"
import { useRef } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, render } from "@testing-library/react"
import type { EChartsCoreOption } from "echarts/core"
import { useResponsiveEChart, type EChartClickParams } from "./use-responsive-echart"

type ClickListener = (params: EChartClickParams) => void

interface MockChartInstance {
  readonly setOption: ReturnType<typeof vi.fn>
  readonly resize: ReturnType<typeof vi.fn>
  readonly dispose: ReturnType<typeof vi.fn>
  readonly on?: ReturnType<typeof vi.fn>
  readonly off?: ReturnType<typeof vi.fn>
  readonly emitClick: (params: EChartClickParams) => void
}

const mockControl = vi.hoisted(() => ({
  omitEvents: false,
  instances: [] as MockChartInstance[],
  initSpy: vi.fn(),
}))

vi.mock("echarts/core", () => ({
  init: (...args: unknown[]) => {
    mockControl.initSpy(...args)
    const listeners = new Set<ClickListener>()
    const setOption = vi.fn()
    const resize = vi.fn()
    const dispose = vi.fn()
    const emitClick = (params: EChartClickParams) => {
      for (const fn of listeners) fn(params)
    }
    const base: MockChartInstance = mockControl.omitEvents
      ? { setOption, resize, dispose, emitClick }
      : {
          setOption,
          resize,
          dispose,
          on: vi.fn((event: string, cb: ClickListener) => {
            if (event === "click") listeners.add(cb)
          }),
          off: vi.fn((event: string, cb: ClickListener) => {
            if (event === "click") listeners.delete(cb)
          }),
          emitClick,
        }
    mockControl.instances.push(base)
    return base
  },
}))

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = []
  readonly observe = vi.fn()
  readonly unobserve = vi.fn()
  readonly disconnect = vi.fn()
  private readonly cb: ResizeObserverCallback

  constructor(cb: ResizeObserverCallback) {
    this.cb = cb
    FakeResizeObserver.instances.push(this)
  }

  trigger(): void {
    this.cb([], this)
  }
}

interface FrameQueue {
  readonly pending: Map<number, FrameRequestCallback>
  readonly requestSpy: ReturnType<typeof vi.fn>
  readonly cancelSpy: ReturnType<typeof vi.fn>
  readonly flushAll: () => void
}

function installFakeRaf(): FrameQueue {
  let nextId = 1
  const pending = new Map<number, FrameRequestCallback>()
  const requestSpy = vi.fn((cb: FrameRequestCallback) => {
    const id = nextId++
    pending.set(id, cb)
    return id
  })
  const cancelSpy = vi.fn((id: number) => {
    pending.delete(id)
  })
  vi.stubGlobal("requestAnimationFrame", requestSpy)
  vi.stubGlobal("cancelAnimationFrame", cancelSpy)
  return {
    pending,
    requestSpy,
    cancelSpy,
    flushAll: () => {
      const entries = Array.from(pending.entries())
      pending.clear()
      for (const [, cb] of entries) cb(16)
    },
  }
}

function setElementSize(el: HTMLElement, width: number, height: number): void {
  Object.defineProperty(el, "clientWidth", { configurable: true, value: width })
  Object.defineProperty(el, "clientHeight", { configurable: true, value: height })
}

function ChartHarness({
  option,
  notMerge,
  onClick,
  onDataIndexClick,
  mountContainer = true,
}: {
  readonly option: EChartsCoreOption | null
  readonly notMerge?: boolean
  readonly onClick?: (params: EChartClickParams) => void
  readonly onDataIndexClick?: (dataIndex: number) => void
  readonly mountContainer?: boolean
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  useResponsiveEChart(ref, option, { notMerge, onClick, onDataIndexClick })
  return mountContainer ? <div ref={ref} data-testid="chart-host" /> : null
}

describe("useResponsiveEChart (REV2-035)", () => {
  beforeEach(() => {
    mockControl.omitEvents = false
    mockControl.instances = []
    mockControl.initSpy.mockClear()
    FakeResizeObserver.instances = []
    vi.stubGlobal("ResizeObserver", FakeResizeObserver)
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("保持 components/ui 边界纯洁且全部 6 个 ECharts 画布组件统一复用 useResponsiveEChart", () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/ui/use-responsive-echart.ts"),
      "utf-8",
    )
    expect(src).not.toMatch(/from\s+["']@\/lib\/novel/)
    expect(src).not.toMatch(/import\s*\(\s*["']@\/lib\/novel/)

    const echartsComponents = [
      "src/components/novel/status-dashboard-echarts.tsx",
      "src/components/novel/book-quality-echarts.tsx",
      "src/components/novel/book-analysis-echarts.tsx",
      "src/components/novel/diagnostics-budget-echarts.tsx",
      "src/components/layout/workbench-rhythm-echarts.tsx",
      "src/components/novel/craft/thrill-echarts.tsx",
    ]
    for (const relPath of echartsComponents) {
      const content = fs.readFileSync(path.resolve(process.cwd(), relPath), "utf-8")
      expect(content, `${relPath} should import useResponsiveEChart`).toContain(
        "@/components/ui/use-responsive-echart",
      )
      expect(content, `${relPath} should not call echarts.init directly`).not.toContain("echarts.init(")
      expect(content, `${relPath} should not attach window resize listener`).not.toContain(
        'addEventListener("resize"',
      )
    }
  })

  it("更新 option 仅调用 setOption({ notMerge })，绝不附加无条件 chart.resize()，且卸载时完整 dispose", () => {
    const optA: EChartsCoreOption = { series: [{ type: "bar", data: [1, 2] }] }
    const optB: EChartsCoreOption = { series: [{ type: "bar", data: [3, 4] }] }

    const { rerender, unmount } = render(<ChartHarness option={optA} />)
    expect(mockControl.initSpy).toHaveBeenCalledTimes(1)
    expect(mockControl.initSpy).toHaveBeenCalledWith(
      expect.any(HTMLDivElement),
      undefined,
      { renderer: "canvas" },
    )

    const chart = mockControl.instances[0]
    expect(chart.setOption).toHaveBeenCalledTimes(1)
    expect(chart.setOption).toHaveBeenCalledWith(optA, { notMerge: true })
    expect(chart.resize).not.toHaveBeenCalled()

    rerender(<ChartHarness option={optB} notMerge={false} />)
    expect(mockControl.initSpy).toHaveBeenCalledTimes(1)
    expect(chart.setOption).toHaveBeenCalledTimes(2)
    expect(chart.setOption).toHaveBeenLastCalledWith(optB, { notMerge: false })
    expect(chart.resize).not.toHaveBeenCalled()

    unmount()
    expect(FakeResizeObserver.instances[0]?.disconnect).toHaveBeenCalledTimes(1)
    expect(chart.off).toHaveBeenCalledWith("click", expect.any(Function))
    expect(chart.dispose).toHaveBeenCalledTimes(1)
  })

  it("零尺寸守卫：clientWidth 或 clientHeight <= 0 时跳过 resize，正尺寸且变化时才触发，尺寸未变不重复 resize", () => {
    const raf = installFakeRaf()
    const opt: EChartsCoreOption = { series: [] }
    const { getByTestId, unmount } = render(<ChartHarness option={opt} />)
    const host = getByTestId("chart-host")
    const chart = mockControl.instances[0]
    const ro = FakeResizeObserver.instances[0]

    // jsdom 默认 0x0：触发观察器后不应 resize
    ro.trigger()
    raf.flushAll()
    expect(chart.resize).not.toHaveBeenCalled()

    // 仅宽度 > 0、高度仍为 0：同样跳过
    setElementSize(host, 420, 0)
    ro.trigger()
    raf.flushAll()
    expect(chart.resize).not.toHaveBeenCalled()

    // 变为正尺寸 420x240：触发 1 次 resize
    setElementSize(host, 420, 240)
    ro.trigger()
    raf.flushAll()
    expect(chart.resize).toHaveBeenCalledTimes(1)

    // 尺寸未变再次触发 ResizeObserver：跳过冗余 resize
    ro.trigger()
    raf.flushAll()
    expect(chart.resize).toHaveBeenCalledTimes(1)

    // 变为隐藏 0x0 再恢复原尺寸 420x240：均无需 resize
    setElementSize(host, 0, 0)
    ro.trigger()
    raf.flushAll()
    expect(chart.resize).toHaveBeenCalledTimes(1)

    setElementSize(host, 420, 240)
    ro.trigger()
    raf.flushAll()
    expect(chart.resize).toHaveBeenCalledTimes(1)

    // 变为新尺寸 640x240：再次触发 1 次 resize
    setElementSize(host, 640, 240)
    ro.trigger()
    raf.flushAll()
    expect(chart.resize).toHaveBeenCalledTimes(2)

    unmount()
  })

  it("同一帧内多次 ResizeObserver 回调合并为单次 rAF + 单次 chart.resize，卸载前取消待执行 rAF", () => {
    const raf = installFakeRaf()
    const opt: EChartsCoreOption = { series: [] }
    const { getByTestId, unmount } = render(<ChartHarness option={opt} />)
    const host = getByTestId("chart-host")
    const chart = mockControl.instances[0]
    const ro = FakeResizeObserver.instances[0]

    setElementSize(host, 300, 200)
    ro.trigger()
    setElementSize(host, 360, 200)
    ro.trigger()
    setElementSize(host, 480, 220)
    ro.trigger()

    // 三次触发仅入队 1 次 rAF
    expect(raf.requestSpy).toHaveBeenCalledTimes(1)
    expect(chart.resize).not.toHaveBeenCalled()

    raf.flushAll()
    expect(chart.resize).toHaveBeenCalledTimes(1)

    // 再次调度 rAF 后在帧执行前卸载：取消 rAF 且不调用已销毁实例的 resize
    setElementSize(host, 560, 240)
    ro.trigger()
    expect(raf.requestSpy).toHaveBeenCalledTimes(2)

    unmount()
    expect(raf.cancelSpy).toHaveBeenCalledTimes(1)
    raf.flushAll()
    expect(chart.resize).toHaveBeenCalledTimes(1)
  })

  it("不挂载冗余 window.resize 监听：触发 window resize 事件不会调用 chart.resize", () => {
    const raf = installFakeRaf()
    const addListenerSpy = vi.spyOn(window, "addEventListener")
    const opt: EChartsCoreOption = { series: [] }

    const { getByTestId, unmount } = render(<ChartHarness option={opt} />)
    const host = getByTestId("chart-host")
    const chart = mockControl.instances[0]

    const resizeRegistrations = addListenerSpy.mock.calls.filter(([event]) => event === "resize")
    expect(resizeRegistrations).toHaveLength(0)

    setElementSize(host, 600, 300)
    window.dispatchEvent(new Event("resize"))
    raf.flushAll()
    expect(chart.resize).not.toHaveBeenCalled()

    unmount()
  })

  it("稳定 ref 桥接点击事件：更换回调引用不重建图表，且卸载时解除监听", () => {
    const opt: EChartsCoreOption = { series: [] }
    const firstClick = vi.fn()
    const firstIndexClick = vi.fn()
    const secondClick = vi.fn()
    const secondIndexClick = vi.fn()

    const { rerender, unmount } = render(
      <ChartHarness option={opt} onClick={firstClick} onDataIndexClick={firstIndexClick} />,
    )
    const chart = mockControl.instances[0]
    expect(mockControl.initSpy).toHaveBeenCalledTimes(1)
    expect(chart.on).toHaveBeenCalledTimes(1)

    chart.emitClick({ dataIndex: 2, name: "第3章" })
    expect(firstClick).toHaveBeenCalledWith({ dataIndex: 2, name: "第3章" })
    expect(firstIndexClick).toHaveBeenCalledWith(2)

    // 更换回调引用，不应重新 init 或重复 setOption
    rerender(<ChartHarness option={opt} onClick={secondClick} onDataIndexClick={secondIndexClick} />)
    expect(mockControl.initSpy).toHaveBeenCalledTimes(1)
    expect(chart.setOption).toHaveBeenCalledTimes(1)

    chart.emitClick({ dataIndex: 5, name: "第6章" })
    expect(firstClick).toHaveBeenCalledTimes(1)
    expect(secondClick).toHaveBeenCalledWith({ dataIndex: 5, name: "第6章" })
    expect(secondIndexClick).toHaveBeenCalledWith(5)

    // 无数字 dataIndex 时仅触发 onClick，不触发 onDataIndexClick
    chart.emitClick({ name: "背景点击" })
    expect(secondClick).toHaveBeenCalledTimes(2)
    expect(secondIndexClick).toHaveBeenCalledTimes(1)

    unmount()
    expect(chart.off).toHaveBeenCalledTimes(1)
    expect(chart.dispose).toHaveBeenCalledTimes(1)
  })

  it("优雅降级：option 为 null 延迟初始化、ResizeObserver/rAF 缺失与精简 mock 均不崩溃", () => {
    vi.useFakeTimers()
    try {
      mockControl.omitEvents = true
      vi.stubGlobal("ResizeObserver", undefined)
      const opt: EChartsCoreOption = { series: [] }

      // 初始 option=null 不初始化；变为非 null 且容器挂载后才初始化
      const { rerender, unmount } = render(<ChartHarness option={null} mountContainer={false} />)
      expect(mockControl.initSpy).not.toHaveBeenCalled()

      rerender(<ChartHarness option={opt} mountContainer />)
      expect(mockControl.initSpy).toHaveBeenCalledTimes(1)
      expect(mockControl.instances[0]?.setOption).toHaveBeenCalledWith(opt, { notMerge: true })

      // 恢复 option=null 立即销毁旧实例
      rerender(<ChartHarness option={null} mountContainer />)
      expect(mockControl.instances[0]?.dispose).toHaveBeenCalledTimes(1)

      unmount()

      // rAF 缺失时通过 setTimeout 节流 ResizeObserver
      mockControl.omitEvents = false
      vi.stubGlobal("ResizeObserver", FakeResizeObserver)
      vi.stubGlobal("requestAnimationFrame", undefined)
      vi.stubGlobal("cancelAnimationFrame", undefined)

      const fallbackRender = render(<ChartHarness option={opt} />)
      const host = fallbackRender.getByTestId("chart-host")
      const fallbackChart = mockControl.instances[1]
      const ro = FakeResizeObserver.instances[0]
      setElementSize(host, 500, 260)
      ro.trigger()
      ro.trigger()
      expect(fallbackChart.resize).not.toHaveBeenCalled()
      vi.advanceTimersByTime(16)
      expect(fallbackChart.resize).toHaveBeenCalledTimes(1)
      fallbackRender.unmount()
    } finally {
      vi.useRealTimers()
    }
  })
})
