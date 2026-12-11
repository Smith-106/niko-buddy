// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import Graph from "graphology"
import type { CommunityInfo } from "@/lib/wiki-graph"
import type { Point2D } from "@/lib/graph-community-bubbles"

interface MockSigmaInstance {
  getGraph: () => Graph | null
  graphToViewport?: (coords: Point2D) => Point2D
  on?: (event: string, listener: () => void) => void
  off?: (event: string, listener: () => void) => void
}

const mocks = vi.hoisted(() => ({
  sigma: {
    getGraph: () => null,
  } as MockSigmaInstance,
  loggerWarn: vi.fn(),
}))

vi.mock("@react-sigma/core", () => ({
  useSigma: () => mocks.sigma,
}))

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: mocks.loggerWarn,
    },
  }
})

import { GraphCommunityBubblesOverlay } from "./graph-community-bubbles-overlay"
import { GraphLassoOverlay } from "./graph-lasso-overlay"

function buildBubbleGraph(): Graph {
  const g = new Graph()
  // 社区 0：3 节点形成平滑凸包
  g.addNode("a", { x: 0, y: 0, community: 0 })
  g.addNode("b", { x: 100, y: 0, community: 0 })
  g.addNode("c", { x: 50, y: 90, community: 0 })
  // 社区 1：2 节点形成胶囊
  g.addNode("d", { x: 250, y: 20, community: 1 })
  g.addNode("e", { x: 310, y: 80, community: 1 })
  // 社区 2：1 节点（低于 minNodesPerBubble=2 不渲染）
  g.addNode("solo", { x: 420, y: 40, community: 2 })
  // 社区字段非数字（回落社区 0）+ 非有限坐标（被跳过）
  g.addNode("nonnum-comm", { x: 40, y: 40, community: "invalid" })
  g.addNode("bad-coord", { x: Number.NaN, y: 10, community: 0 })
  g.addNode("bad-coord-type", { x: "str", y: "str", community: 0 })
  return g
}

const COMMUNITIES: CommunityInfo[] = [
  { id: 0, nodeCount: 4, cohesion: 0.9, topNodes: ["青云宗"] },
  // 社区 1 故意不提供 topNodes，覆盖 `#${commId + 1}` 回退分支
  { id: 1, nodeCount: 2, cohesion: 1, topNodes: [] },
]

describe("GraphCommunityBubblesOverlay — rAF 同步、主题/聚焦态与异常容错", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it("enabled=false 时返回 null 且不注册 afterRender；enabled=true 通过 rAF 绘制气泡并响应聚焦/静音/暗色主题", () => {
    const g = buildBubbleGraph()
    const listeners = new Map<string, () => void>()
    const rafQueue: FrameRequestCallback[] = []
    const cancelSpy = vi.fn()

    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    vi.stubGlobal("cancelAnimationFrame", cancelSpy)

    const onSpy = vi.fn((event: string, fn: () => void) => {
      listeners.set(event, fn)
    })
    const offSpy = vi.fn((event: string) => {
      listeners.delete(event)
    })
    mocks.sigma = {
      getGraph: () => g,
      graphToViewport: ({ x, y }) => ({ x: x + 10, y: y + 10 }),
      on: onSpy,
      off: offSpy,
    }

    const { rerender, unmount } = render(
      <GraphCommunityBubblesOverlay
        enabled={false}
        communities={COMMUNITIES}
        isDarkTheme={false}
      />,
    )
    expect(screen.queryByTestId("graph-community-bubbles")).toBeNull()
    expect(onSpy).not.toHaveBeenCalled()

    // 开启 enabled，安排 rAF；在 rAF 执行前再触发一次 afterRender 走去重守卫
    rerender(
      <GraphCommunityBubblesOverlay
        enabled
        communities={COMMUNITIES}
        isDarkTheme={false}
        activeCommunityId={null}
      />,
    )
    expect(onSpy).toHaveBeenCalledWith("afterRender", expect.any(Function))
    expect(rafQueue).toHaveLength(1)
    act(() => {
      listeners.get("afterRender")?.()
    })
    expect(rafQueue).toHaveLength(1)

    // 冲洗 rAF，产出社区 0 与社区 1 气泡
    act(() => {
      const cb = rafQueue.shift()
      cb?.(16)
    })
    const svg = screen.getByTestId("graph-community-bubbles")
    expect(svg.querySelectorAll("[data-community-bubble]")).toHaveLength(2)
    expect(svg.textContent).toContain("青云宗")
    expect(svg.textContent).toContain("#2")

    // 浅色主题 + activeCommunityId=0（社区 0 聚焦，社区 1 静音）
    rerender(
      <GraphCommunityBubblesOverlay
        enabled
        communities={COMMUNITIES}
        isDarkTheme={false}
        activeCommunityId={0}
      />,
    )
    const focusedPath = svg.querySelector('[data-community-bubble="0"] path')
    const mutedPath = svg.querySelector('[data-community-bubble="1"] path')
    expect(focusedPath?.getAttribute("stroke-width")).toBe("1.8")
    expect(mutedPath?.getAttribute("stroke-width")).toBe("1.1")

    // 暗色主题 + 默认无聚焦态 + 有聚焦/静音态
    rerender(
      <GraphCommunityBubblesOverlay
        enabled
        communities={COMMUNITIES}
        isDarkTheme
        activeCommunityId={null}
      />,
    )
    rerender(
      <GraphCommunityBubblesOverlay
        enabled
        communities={COMMUNITIES}
        isDarkTheme
        activeCommunityId={1}
      />,
    )
    expect(svg.querySelector('[data-community-bubble="1"] path')?.getAttribute("stroke-width")).toBe("1.8")

    // 触发新的待执行 rAF 后立即卸载 -> 校验 cancelAnimationFrame 与 sigma.off
    act(() => {
      listeners.get("afterRender")?.()
    })
    unmount()
    expect(cancelSpy).toHaveBeenCalled()
    expect(offSpy).toHaveBeenCalledWith("afterRender", expect.any(Function))
  })

  it("在无 rAF 环境同步计算，并安全处理缺省 graphToViewport / 空图 / getGraph 异常 / graphToViewport 异常与非有限坐标", () => {
    vi.stubGlobal("requestAnimationFrame", undefined)

    // 1. 缺少 graphToViewport 与 sigma.on/off
    mocks.sigma = {
      getGraph: () => buildBubbleGraph(),
    }
    const { rerender, unmount } = render(
      <GraphCommunityBubblesOverlay enabled communities={COMMUNITIES} isDarkTheme={false} />,
    )
    expect(screen.queryByTestId("graph-community-bubbles")).toBeNull()

    // 2. getGraph 抛错
    mocks.sigma = {
      getGraph: () => {
        throw new Error("graph disposed")
      },
      graphToViewport: (p) => p,
    }
    rerender(
      <GraphCommunityBubblesOverlay enabled communities={[...COMMUNITIES]} isDarkTheme={false} />,
    )
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      "GraphCommunityBubbles",
      "getGraph failed",
      expect.objectContaining({ error: expect.stringContaining("graph disposed") }),
    )

    // 3. 空图（order === 0）
    mocks.sigma = {
      getGraph: () => new Graph(),
      graphToViewport: (p) => p,
    }
    rerender(
      <GraphCommunityBubblesOverlay enabled communities={[...COMMUNITIES]} isDarkTheme={false} />,
    )
    expect(screen.queryByTestId("graph-community-bubbles")).toBeNull()

    // 4. graphToViewport 对部分节点返回 NaN、对部分节点抛错，但其余节点仍正常成泡
    const g = new Graph()
    g.addNode("p1", { x: 10, y: 10, community: 0 })
    g.addNode("p2", { x: 80, y: 10, community: 0 })
    g.addNode("p-nan", { x: 500, y: 500, community: 0 })
    g.addNode("p-throw", { x: 999, y: 999, community: 0 })
    mocks.sigma = {
      getGraph: () => g,
      graphToViewport: ({ x, y }) => {
        if (x === 500) return { x: Number.NaN, y }
        if (x === 999) throw new Error("project boom")
        return { x, y }
      },
    }
    rerender(
      <GraphCommunityBubblesOverlay enabled communities={[...COMMUNITIES]} isDarkTheme={false} />,
    )
    expect(screen.getByTestId("graph-community-bubbles")).toBeTruthy()
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      "GraphCommunityBubbles",
      "graphToViewport failed",
      expect.objectContaining({ error: expect.stringContaining("project boom") }),
    )

    // 切回 enabled=false 清空覆盖层
    rerender(
      <GraphCommunityBubblesOverlay enabled={false} communities={COMMUNITIES} isDarkTheme={false} />,
    )
    expect(screen.queryByTestId("graph-community-bubbles")).toBeNull()
    unmount()
  })
})

describe("GraphLassoOverlay — 套索指针绘制、窗口抬起、失活收尾与异常容错", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
  })

  function buildLassoGraph(): Graph {
    const g = new Graph()
    g.addNode("inside-1", { x: 50, y: 50 })
    g.addNode("inside-2", { x: 60, y: 60 })
    g.addNode("outside", { x: 300, y: 300 })
    g.addNode("bad-node", { x: Number.NaN, y: 50 })
    g.addNode("str-node", { x: "x", y: "y" })
    return g
  }

  it("未激活时返回 null；左键拖拽绘制闭合路径并命中多边形内部节点，忽略右键与 <4px 抖动", () => {
    const g = buildLassoGraph()
    const onSelectNodes = vi.fn()
    mocks.sigma = {
      getGraph: () => g,
      graphToViewport: (pt) => pt,
    }

    const { rerender } = render(<GraphLassoOverlay active={false} onSelectNodes={onSelectNodes} />)
    expect(screen.queryByTestId("graph-lasso-overlay")).toBeNull()

    rerender(<GraphLassoOverlay active onSelectNodes={onSelectNodes} />)
    const overlay = screen.getByTestId("graph-lasso-overlay")
    overlay.getBoundingClientRect = () =>
      ({
        left: 10,
        top: 20,
        right: 510,
        bottom: 520,
        width: 500,
        height: 500,
        x: 10,
        y: 20,
        toJSON: () => ({}),
      }) as DOMRect
    const setCap = vi.fn()
    const relCap = vi.fn()
    overlay.setPointerCapture = setCap
    overlay.releasePointerCapture = relCap

    // 未开始绘制时 move/up 无操作；右键 down 无操作
    fireEvent.pointerMove(overlay, { clientX: 20, clientY: 30 })
    fireEvent.pointerUp(overlay, { pointerId: 1 })
    fireEvent.pointerDown(overlay, { button: 2, clientX: 20, clientY: 30, pointerId: 1 })
    expect(setCap).not.toHaveBeenCalled()

    // 左键开始绘制包含 (50,50) 与 (60,60) 的矩形套索（考虑 rect offset +10,+20）
    fireEvent.pointerDown(overlay, { button: 0, clientX: 20, clientY: 30, pointerId: 1 }) // local (10,10)
    // <4px 抖动被忽略
    fireEvent.pointerMove(overlay, { clientX: 21, clientY: 31 })
    expect(overlay.querySelector("svg")).toBeNull()

    fireEvent.pointerMove(overlay, { clientX: 130, clientY: 30 }) // local (120,10)
    expect(overlay.querySelector("svg path")?.getAttribute("d")).toContain("M 10.0 10.0 L 120.0 10.0 Z")
    fireEvent.pointerMove(overlay, { clientX: 130, clientY: 140 }) // local (120,120)
    fireEvent.pointerMove(overlay, { clientX: 20, clientY: 140 }) // local (10,120)
    fireEvent.pointerUp(overlay, { pointerId: 1 })

    expect(setCap).toHaveBeenCalledWith(1)
    expect(relCap).toHaveBeenCalledWith(1)
    expect(onSelectNodes).toHaveBeenCalledWith(["inside-1", "inside-2"])
    expect(overlay.querySelector("svg")).toBeNull()
  })

  it("支持空命中静默、少于 3 点静默、PointerCancel 中止、窗口 pointerup 与绘制中失活收尾", () => {
    const g = buildLassoGraph()
    const onSelectNodes = vi.fn()
    mocks.sigma = {
      getGraph: () => g,
      graphToViewport: (pt) => pt,
    }

    const { rerender } = render(<GraphLassoOverlay active onSelectNodes={onSelectNodes} />)
    const overlay = screen.getByTestId("graph-lasso-overlay")
    overlay.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 500, bottom: 500, width: 500, height: 500, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect

    // 少于 3 个顶点 -> 不回调
    fireEvent.pointerDown(overlay, { button: 0, clientX: 0, clientY: 0, pointerId: 2 })
    fireEvent.pointerMove(overlay, { clientX: 10, clientY: 0 })
    fireEvent.pointerUp(overlay, { pointerId: 2 })
    expect(onSelectNodes).not.toHaveBeenCalled()

    // 多边形未框中任何节点 -> 不回调
    fireEvent.pointerDown(overlay, { button: 0, clientX: 400, clientY: 400, pointerId: 3 })
    fireEvent.pointerMove(overlay, { clientX: 450, clientY: 400 })
    fireEvent.pointerMove(overlay, { clientX: 450, clientY: 450 })
    fireEvent.pointerUp(overlay, { pointerId: 3 })
    expect(onSelectNodes).not.toHaveBeenCalled()

    // onPointerCancel 中止绘制且不触发回调
    fireEvent.pointerDown(overlay, { button: 0, clientX: 0, clientY: 0, pointerId: 4 })
    fireEvent.pointerMove(overlay, { clientX: 100, clientY: 0 })
    fireEvent.pointerMove(overlay, { clientX: 100, clientY: 100 })
    fireEvent.pointerCancel(overlay)
    expect(onSelectNodes).not.toHaveBeenCalled()
    expect(overlay.querySelector("svg")).toBeNull()

    // 通过 window pointerup 结束绘制并命中节点
    fireEvent.pointerDown(overlay, { button: 0, clientX: 0, clientY: 0, pointerId: 5 })
    fireEvent.pointerMove(overlay, { clientX: 120, clientY: 0 })
    fireEvent.pointerMove(overlay, { clientX: 120, clientY: 120 })
    fireEvent.pointerMove(overlay, { clientX: 0, clientY: 120 })
    act(() => {
      window.dispatchEvent(new Event("pointerup"))
    })
    expect(onSelectNodes).toHaveBeenCalledTimes(1)

    // 绘制过程中 active 变为 false -> effect 触发 finishLasso
    onSelectNodes.mockClear()
    fireEvent.pointerDown(overlay, { button: 0, clientX: 0, clientY: 0, pointerId: 6 })
    fireEvent.pointerMove(overlay, { clientX: 120, clientY: 0 })
    fireEvent.pointerMove(overlay, { clientX: 120, clientY: 120 })
    fireEvent.pointerMove(overlay, { clientX: 0, clientY: 120 })
    rerender(<GraphLassoOverlay active={false} onSelectNodes={onSelectNodes} />)
    expect(onSelectNodes).toHaveBeenCalledTimes(1)
  })

  it("安全捕获 pointerCapture 异常、缺少 graphToViewport 与 getGraph 抛错", () => {
    const onSelectNodes = vi.fn()
    mocks.sigma = {
      getGraph: () => {
        throw new Error("hit test crash")
      },
      graphToViewport: (pt) => pt,
    }

    render(<GraphLassoOverlay active onSelectNodes={onSelectNodes} />)
    const overlay = screen.getByTestId("graph-lasso-overlay")
    overlay.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 500, bottom: 500, width: 500, height: 500, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    overlay.setPointerCapture = () => {
      throw new Error("capture denied")
    }
    overlay.releasePointerCapture = () => {
      throw new Error("release denied")
    }

    fireEvent.pointerDown(overlay, { button: 0, clientX: 0, clientY: 0, pointerId: 7 })
    fireEvent.pointerMove(overlay, { clientX: 100, clientY: 0 })
    fireEvent.pointerMove(overlay, { clientX: 100, clientY: 100 })
    fireEvent.pointerUp(overlay, { pointerId: 7 })

    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      "GraphLassoOverlay",
      "setPointerCapture failed",
      expect.anything(),
    )
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      "GraphLassoOverlay",
      "releasePointerCapture failed",
      expect.anything(),
    )
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      "GraphLassoOverlay",
      "lasso hit test failed",
      expect.anything(),
    )
    expect(onSelectNodes).not.toHaveBeenCalled()

    // graphToViewport 缺失时直接返回
    mocks.sigma = { getGraph: () => buildLassoGraph() }
    fireEvent.pointerDown(overlay, { button: 0, clientX: 0, clientY: 0, pointerId: 8 })
    fireEvent.pointerMove(overlay, { clientX: 100, clientY: 0 })
    fireEvent.pointerMove(overlay, { clientX: 100, clientY: 100 })
    fireEvent.pointerUp(overlay, { pointerId: 8 })
    expect(onSelectNodes).not.toHaveBeenCalled()
  })
})
