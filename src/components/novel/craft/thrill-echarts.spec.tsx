// @vitest-environment jsdom
/** C4 冒烟覆盖：src/components/novel/craft/thrill-echarts.tsx（自动生成，核心行为由专项 spec 加深） */
import { describe, expect, it, vi } from "vitest"
import { TensionCurveChart, BeatIntensityChart, SixDimRadarChart } from "./thrill-echarts"
import { render } from "@/test-helpers/component-test-utils"

// jsdom 无 canvas：echarts.init 会崩，mock 捕获 setOption 以便断言 tooltip 含义文案
const captured: unknown[] = []
const resizeCalls: number[] = []
vi.mock("echarts/core", () => ({
  use: () => {},
  init: () => ({
    setOption: (opt: unknown) => {
      captured.push(opt)
    },
    resize: () => {
      resizeCalls.push(1)
    },
    dispose: () => {},
  }),
}))

function lastOption(): Record<string, unknown> {
  return captured[captured.length - 1] as Record<string, unknown>
}

describe("thrill-echarts.tsx smoke", () => {
  it("renders TensionCurveChart without crashing", () => {
    const { unmount } = render(<TensionCurveChart tensionCurve={[{ positionRatio: 0.5, raw: 0.8, smoothed: 0.7 }]} />)
    expect(document.body.innerHTML.length).toBeGreaterThan(0)
    unmount()
  })
  it("renders BeatIntensityChart without crashing", () => {
    const { unmount } = render(<BeatIntensityChart hits={[{ beatType: "reveal", rawIntensity: 0.9, weightedIntensity: 1.1, positionRatio: 0.3, closureState: "closed", arcId: null }]} />)
    expect(document.body.innerHTML.length).toBeGreaterThan(0)
    unmount()
  })
  it("renders SixDimRadarChart without crashing", () => {
    const { unmount } = render(<SixDimRadarChart scores={{ thrill: 8, pacing: 7 }} />)
    expect(document.body.innerHTML.length).toBeGreaterThan(0)
    unmount()
  })
})

describe("thrill-echarts tooltip 含义（Odyssey FIX-1）", () => {
  it("张力曲线 tooltip 解释原始/平滑含义与取值范围", () => {
    captured.length = 0
    const { unmount, container } = render(
      <TensionCurveChart tensionCurve={[{ positionRatio: 0.1, raw: 0.7, smoothed: 0.21 }]} />,
    )
    const tooltip = (lastOption().tooltip ?? {}) as { formatter?: (p: unknown) => string }
    const text = tooltip.formatter?.([
      { seriesName: "原始张力", value: 0.7, axisValueLabel: "10.0" },
      { seriesName: "平滑张力", value: 0.21, axisValueLabel: "10.0" },
    ])
    expect(text).toContain("全书位置 10.0%")
    expect(text).toContain("原始叠加强度")
    expect(text).toContain("阅读体感节奏")
    expect(text).toContain("0–1")
    expect(container.querySelector("[title]")?.getAttribute("title")).toContain("0–1")
    unmount()
  })

  it("Beat tooltip 解释加权强度定义与闭环含义", () => {
    captured.length = 0
    const { unmount, container } = render(
      <BeatIntensityChart hits={[{ beatType: "reveal", rawIntensity: 0.9, weightedIntensity: 1.1, positionRatio: 0.3, closureState: "closed", arcId: null }]} />,
    )
    const tooltip = (lastOption().tooltip ?? {}) as { formatter?: (p: unknown) => string }
    const text = tooltip.formatter?.([{ value: 1.1, dataIndex: 0 }])
    expect(text).toContain("原始强度 × 闭环权重")
    expect(text).toContain(">1 为高光")
    expect(text).toContain("已闭环疏解")
    expect(container.querySelector("[title]")?.getAttribute("title")).toContain("加权强度")
    unmount()
  })

  it("六维雷达 tooltip 标注 0–10 分制", () => {
    captured.length = 0
    const { unmount, container } = render(<SixDimRadarChart scores={{ thrill: 8, pacing: 7 }} />)
    const tooltip = (lastOption().tooltip ?? {}) as { formatter?: (p: unknown) => string }
    const text = tooltip.formatter?.([{ value: [8, 0, 7, 0, 0, 0], name: "六维评分" }])
    expect(text).toContain("0–10 分")
    expect(text).toContain("/ 10")
    expect(container.querySelector("[title]")?.getAttribute("title")).toContain("0–10")
    unmount()
  })

  it("REV-033: 三个图表 HTML tooltip 均转义动态字段中的 HTML 元字符以防 XSS", () => {
    const xss = `<img src="x" onerror='alert(1)'>&`
    const escaped = `&lt;img src=&quot;x&quot; onerror=&#39;alert(1)&#39;&gt;&amp;`

    // 1. TensionCurveChart: pos 与 seriesName
    captured.length = 0
    const u1 = render(<TensionCurveChart tensionCurve={[{ positionRatio: 0.2, raw: 0.5, smoothed: 0.4 }]} />)
    const t1 = (lastOption().tooltip ?? {}) as { formatter?: (p: unknown) => string }
    const html1 = t1.formatter?.([{ seriesName: xss, value: 0.5, axisValueLabel: xss }]) ?? ""
    expect(html1).toContain(escaped)
    expect(html1).not.toContain("<img")
    u1.unmount()

    // 2. BeatIntensityChart: hit.beatType
    captured.length = 0
    const u2 = render(
      <BeatIntensityChart
        hits={[{ beatType: xss, rawIntensity: 0.9, weightedIntensity: 1.1, positionRatio: 0.3, closureState: "closed", arcId: null }]}
      />,
    )
    const t2 = (lastOption().tooltip ?? {}) as { formatter?: (p: unknown) => string }
    const html2 = t2.formatter?.([{ value: 1.1, dataIndex: 0 }]) ?? ""
    expect(html2).toContain(`类型: ${escaped}`)
    expect(html2).not.toContain("<img")
    u2.unmount()

    // 3. SixDimRadarChart: indicator[i].name (via labels)
    captured.length = 0
    const u3 = render(<SixDimRadarChart scores={{ thrill: 8 }} labels={{ thrill: xss }} />)
    const t3 = (lastOption().tooltip ?? {}) as { formatter?: (p: unknown) => string }
    const html3 = t3.formatter?.([{ value: [8, 0, 0, 0, 0, 0], name: "六维评分" }]) ?? ""
    expect(html3).toContain(`${escaped}: 8.0 / 10`)
    expect(html3).not.toContain("<img")
    u3.unmount()
  })
})

describe("尺寸变化响应", () => {
  it("REV2-035: rAF 节流 ResizeObserver 仅在正尺寸变化时触发 chart.resize，零尺寸与 window.resize 均不触发", () => {
    class FakeResizeObserver {
      static last: FakeResizeObserver | null = null
      private cb: () => void
      constructor(cb: () => void) {
        this.cb = cb
        FakeResizeObserver.last = this
      }
      observe() {}
      disconnect() {}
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
    vi.stubGlobal("cancelAnimationFrame", () => {})
    const flushRaf = () => {
      const pending = rafQueue.splice(0, rafQueue.length)
      for (const cb of pending) cb(16)
    }
    try {
      const before = resizeCalls.length
      const { container, unmount } = render(
        <TensionCurveChart tensionCurve={[{ positionRatio: 0.5, raw: 0.8, smoothed: 0.7 }]} />,
      )
      const host = container.querySelector('[role="img"]') as HTMLElement

      // jsdom 0x0 守卫：不应触发 resize
      FakeResizeObserver.last!.fire()
      flushRaf()
      expect(resizeCalls.length).toBe(before)

      // 正尺寸且同帧多次通知：合并为单次 resize
      Object.defineProperty(host, "clientWidth", { configurable: true, value: 480 })
      Object.defineProperty(host, "clientHeight", { configurable: true, value: 220 })
      FakeResizeObserver.last!.fire()
      FakeResizeObserver.last!.fire()
      flushRaf()
      expect(resizeCalls.length).toBe(before + 1)

      // 不再挂载冗余 window.resize 监听
      window.dispatchEvent(new Event("resize"))
      flushRaf()
      expect(resizeCalls.length).toBe(before + 1)
      unmount()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
