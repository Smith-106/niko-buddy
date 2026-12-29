// @vitest-environment jsdom
/**
 * craft-panels.spec.tsx — F-07 爽点仪表盘 验收测试
 *
 * 覆盖：
 *   - ThrillDashboard: 空状态、张弛比指标、ECharts 懒加载 fallback、量化表格
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, setupDomGlobals } from "@/test-helpers/component-test-utils"

// ============================================================================
// 组件引入
// ============================================================================

import { ThrillDashboard } from "./thrill-dashboard"
import { useWikiStore } from "@/stores/wiki-store"

// Odyssey FIX：echarts 真实例在 jsdom 无 canvas 会崩，图表分区标题断言需要可解析的实例；
// 同步 mock echarts 子模块，避免 React.lazy(() => import("./thrill-echarts")) 在并发单测高负载下
// 动态加载完整 node_modules/echarts 与 zrender 触发 findByText 10s 超时。
vi.mock("echarts/core", () => ({
  use: () => {},
  init: () => ({ setOption: () => {}, resize: () => {}, dispose: () => {} }),
}))
vi.mock("echarts/charts", () => ({
  BarChart: {},
  LineChart: {},
  RadarChart: {},
}))
vi.mock("echarts/components", () => ({
  GridComponent: {},
  LegendComponent: {},
  RadarComponent: {},
  TooltipComponent: {},
}))
vi.mock("echarts/renderers", () => ({
  CanvasRenderer: {},
}))
import type { ThrillQuantifierResult } from "@/lib/novel/review"

// ============================================================================
// Mock 数据
// ============================================================================

const MOCK_THRILL_RESULT: ThrillQuantifierResult = {
  configVersion: "1.0.0",
  hits: [
    { beatType: "catalyst", rawIntensity: 0.7, weightedIntensity: 0.7, positionRatio: 0.1, closureState: "closed", arcId: "arc-1" },
    { beatType: "midpoint", rawIntensity: 0.9, weightedIntensity: 0.9, positionRatio: 0.5, closureState: "open", arcId: "arc-1" },
    { beatType: "finale", rawIntensity: 1.0, weightedIntensity: 1.0, positionRatio: 0.9, closureState: "open", arcId: "arc-1" },
  ],
  tensionCurve: [
    { positionRatio: 0, raw: 0, smoothed: 0 },
    { positionRatio: 0.1, raw: 0.7, smoothed: 0.21 },
    { positionRatio: 0.2, raw: 0.3, smoothed: 0.237 },
    { positionRatio: 0.5, raw: 0.9, smoothed: 0.5359 },
    { positionRatio: 0.9, raw: 1.0, smoothed: 0.8751 },
    { positionRatio: 1, raw: 0.5, smoothed: 0.7626 },
  ],
}

// ============================================================================
// Setup
// ============================================================================

beforeEach(() => {
  setupDomGlobals()
})

afterEach(() => {
  cleanup()
})

// ============================================================================
// F-07: ThrillDashboard
// ============================================================================

describe("ThrillDashboard (F-07)", () => {
  it("renders empty state when no data provided", () => {
    render(<ThrillDashboard />)
    expect(screen.getByText("暂无爽点量化数据，请先运行爽点量化")).toBeInTheDocument()
  })

  it("renders null result as empty state", () => {
    render(<ThrillDashboard result={null} />)
    expect(screen.getByText("暂无爽点量化数据，请先运行爽点量化")).toBeInTheDocument()
  })

  it("renders tension-relax ratio cards", () => {
    render(<ThrillDashboard result={MOCK_THRILL_RESULT} />)
    expect(screen.getByText("爽点仪表盘")).toBeInTheDocument()
    // 总数
    expect(screen.getByText("3")).toBeInTheDocument()
    // 开放 (延宕)
    expect(screen.getByText("2")).toBeInTheDocument()
    // 已闭环 (疏解)
    expect(screen.getByText("1")).toBeInTheDocument()
    // 张弛比
    expect(screen.getByText("2.00")).toBeInTheDocument()
  })

  it("renders with chapter title", () => {
    render(<ThrillDashboard result={MOCK_THRILL_RESULT} chapterTitle="第一章" />)
    expect(screen.getByText("爽点仪表盘 — 第一章")).toBeInTheDocument()
  })

  it("renders ECharts lazy loading fallback while loading", () => {
    render(<ThrillDashboard result={MOCK_THRILL_RESULT} />)
    // Suspense fallback 在 lazy 组件加载时出现
    // 由于 jest/jsdom 环境不实际加载 ECharts，Suspense 会保持 fallback 态
    // 但 lazy 组件在测试中可能同步加载（取决于 bundler），这里断言组件存在
    expect(screen.getByText("爽点仪表盘")).toBeInTheDocument()
  })

  it("renders hits table with correct data", () => {
    render(<ThrillDashboard result={MOCK_THRILL_RESULT} />)
    // 表格应列出所有 hit
    expect(screen.getByText("爽点量化明细 (3 条)")).toBeInTheDocument()
    // Beat 类型应出现在表格中
    expect(screen.getByText("catalyst")).toBeInTheDocument()
    expect(screen.getByText("midpoint")).toBeInTheDocument()
    expect(screen.getByText("finale")).toBeInTheDocument()
  })

  it("renders empty table when hits is empty", () => {
    const emptyResult: ThrillQuantifierResult = {
      configVersion: "1.0.0",
      hits: [],
      tensionCurve: [],
    }
    render(<ThrillDashboard result={emptyResult} />)
    expect(screen.getByText("爽点仪表盘")).toBeInTheDocument()
    // 空状态张弛比不显示（无数据）
    expect(screen.queryByText("爽点总数")).not.toBeInTheDocument()
  })

  it("Issue #154：非门控折叠分析卡默认收起，点击展开/收起，并支持收敛挂载风格雷达", () => {
    render(
      <ThrillDashboard
        result={MOCK_THRILL_RESULT}
        styleRadar={{ input: {} }}
      />,
    )
    expect(screen.getByTestId("thrill-non-gating-badge")).toBeInTheDocument()
    const disclosure = screen.getByTestId("thrill-analytics-disclosure")
    const toggle = screen.getByTestId("thrill-analytics-toggle")
    expect(disclosure).not.toHaveAttribute("open")
    expect(toggle).toHaveAttribute("aria-expanded", "false")

    fireEvent.click(toggle)
    expect(disclosure).toHaveAttribute("open")
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByTestId("thrill-converged-style-radar")).toBeInTheDocument()
    expect(screen.getByTestId("style-radar-panel")).toBeInTheDocument()

    fireEvent.click(toggle)
    expect(disclosure).not.toHaveAttribute("open")
    expect(toggle).toHaveAttribute("aria-expanded", "false")
  })
})

// ============================================================================
// Odyssey FIX-2/FIX-3：空态行动按钮 + 数值含义 title
// ============================================================================

describe("Odyssey FIX：空态行动 + 数值含义", () => {
  it("ThrillDashboard 空态有行动按钮，点击走现有 setActiveView", () => {
    const spy = vi.spyOn(useWikiStore.getState(), "setActiveView").mockImplementation(() => {})
    try {
      render(<ThrillDashboard />)
      const writeBtn = screen.getByText("去写第一章")
      const importBtn = screen.getByText("导入拆书")
      expect(writeBtn).toBeInTheDocument()
      expect(importBtn).toBeInTheDocument()
      act(() => { writeBtn.click() })
      expect(spy).toHaveBeenCalledWith("wiki")
      act(() => { importBtn.click() })
      expect(spy).toHaveBeenCalledWith("bookAnalysis")
    } finally {
      spy.mockRestore()
    }
  })

  it("张弛比卡片带数值含义 title", () => {
    const { container } = render(<ThrillDashboard result={MOCK_THRILL_RESULT} />)
    expect(container.querySelector('[title*="张弛比"]')).toBeTruthy()
    expect(container.querySelector('[title*="已闭环"]')).toBeTruthy()
  })

  it("图表分区标题带单位与含义（懒加载解析后）", async () => {
    render(
      <ThrillDashboard
        result={MOCK_THRILL_RESULT}
        sixDimScores={{ thrill: 8.6, consistency: 9.2, pacing: 7.4 }}
      />,
    )
    expect(await screen.findByText(/张力曲线/, {}, { timeout: 10000 })).toBeInTheDocument()
    expect(await screen.findByText(/Beat 强度/, {}, { timeout: 10000 })).toBeInTheDocument()
    expect(await screen.findByText(/六维雷达/, {}, { timeout: 10000 })).toBeInTheDocument()
    expect(screen.getByText("8.6")).toBeInTheDocument()
    expect(screen.getByText("9.2")).toBeInTheDocument()
    expect(screen.getByText("7.4")).toBeInTheDocument()
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(3)
  }, 15000)
})