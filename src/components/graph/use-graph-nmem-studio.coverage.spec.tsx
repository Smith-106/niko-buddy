// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import type { TFunction } from "i18next"
import type { CommunityInfo, GraphEdge, GraphNode } from "@/lib/wiki-graph"
import { DEFAULT_GRAPH_FILTERS, type GraphFilterState } from "@/lib/graph-filters"
import { getSigmaThemeColors, type SigmaThemeColors } from "@/lib/graph-style"

interface MockWikiStoreState {
  novelMode: boolean
  project: { id: string; name: string; path: string } | null
  dataVersion: number
  setSelectedFile: (path: string | null) => void
  setFileContent: (content: string) => void
  setPendingEditorHighlight: (h: { path: string; text: string; nonce: number } | null) => void
  setActiveView: (v: string) => void
  bumpDataVersion: () => void
  graphColorMode: "type" | "community"
  setGraphColorMode: (mode: "type" | "community") => void
  graphDisplayMode: "graph" | "document" | "mindmap"
  graphMode: string
  graphLabelDisplayMode: "all" | "focused" | "auto"
  graphEdgeColorHex: string
  graphEdgeStrengthPercent: number
  graphEdgeStyle: "curve" | "line" | "arrow"
  graphEdgeLabelsAlwaysVisible: boolean
  theme: string
  graphShowFilters: boolean
  setGraphShowFilters: (v: boolean) => void
  setGraphStats: (stats: unknown) => void
  setRefreshGraph: (fn: (() => void) | null) => void
}

const hoisted = vi.hoisted(() => {
  const storeState: MockWikiStoreState = {
    novelMode: true,
    project: { id: "p1", name: "Demo", path: "/book" },
    dataVersion: 1,
    setSelectedFile: vi.fn(),
    setFileContent: vi.fn(),
    setPendingEditorHighlight: vi.fn(),
    setActiveView: vi.fn(),
    bumpDataVersion: vi.fn(),
    graphColorMode: "type",
    setGraphColorMode: vi.fn(),
    graphDisplayMode: "graph",
    graphMode: "overview",
    graphLabelDisplayMode: "all",
    graphEdgeColorHex: "#7f8ea3",
    graphEdgeStrengthPercent: 180,
    graphEdgeStyle: "curve",
    graphEdgeLabelsAlwaysVisible: false,
    theme: "light",
    graphShowFilters: false,
    setGraphShowFilters: vi.fn(),
    setGraphStats: vi.fn(),
    setRefreshGraph: vi.fn(),
  }
  return {
    storeState,
    systemDark: false,
    toastSuccess: vi.fn(),
    toastInfo: vi.fn(),
    toastError: vi.fn(),
    loggerWarn: vi.fn(),
  }
})

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: <T,>(selector: (state: MockWikiStoreState) => T): T => selector(hoisted.storeState),
}))

vi.mock("@/lib/theme-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/theme-utils")>()
  return {
    ...actual,
    isSystemDark: () => hoisted.systemDark,
  }
})

vi.mock("@/lib/toast", () => ({
  toast: {
    success: hoisted.toastSuccess,
    info: hoisted.toastInfo,
    error: hoisted.toastError,
  },
}))

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: hoisted.loggerWarn,
    },
  }
})

vi.mock("sigma/rendering", () => ({
  EdgeArrowProgram: class {},
  EdgeClampedProgram: class {},
  EdgeLineProgram: class {},
}))

vi.mock("@sigma/edge-curve", () => ({
  default: class {},
}))

import { useGraphNmemStudio, type UseGraphNmemStudioParams } from "./use-graph-nmem-studio"
import {
  FOCUS_AUTO_THRESHOLD,
  parseChapterNumber,
  useGraphDisplayData,
  useGraphStoreBindings,
  useStableSigmaSettings,
} from "./graph-view-derived"

const MOCK_T = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction

const BASE_NODES: GraphNode[] = [
  { id: "a", label: "林渊", path: "/book/wiki/characters/a.md", type: "character", community: 0, linkCount: 5 },
  { id: "b", label: "苏晚", path: "/book/wiki/characters/b.md", type: "character", community: 0, linkCount: 3 },
  { id: "c", label: "黑曜阁", path: "/book/wiki/factions/c.md", type: "organization", community: 1, linkCount: 2 },
  { id: "d", label: "孤岛", path: "/book/wiki/locations/d.md", type: "location", community: 2, linkCount: 0 },
]

const BASE_EDGES: GraphEdge[] = [
  { source: "a", target: "b", relation: "COOPERATES", weight: 2 },
  { source: "b", target: "c", relation: "HOSTILE", weight: 1 },
  { source: "c", target: "a", weight: 1 },
]

const BASE_COMMUNITIES: CommunityInfo[] = [
  { id: 0, nodeCount: 2, cohesion: 0.9, topNodes: ["林渊", "苏晚"] },
  { id: 1, nodeCount: 1, cohesion: 1, topNodes: ["黑曜阁"] },
]

interface StudioHarness {
  params: UseGraphNmemStudioParams
  extraExpanded: Set<string>
  setColorMode: ReturnType<typeof vi.fn<(mode: "type" | "community") => void>>
  setCustomClusterAssignments: ReturnType<typeof vi.fn<(next: Map<string, number> | null) => void>>
  setExtraExpandedIds: ReturnType<typeof vi.fn<(updater: (prev: Set<string>) => Set<string>) => void>>
  setFocusNodeId: ReturnType<typeof vi.fn<(id: string | null) => void>>
  setFocusOverride: ReturnType<typeof vi.fn<(v: boolean | null) => void>>
  setInspectorNodeId: ReturnType<typeof vi.fn<(id: string | null) => void>>
  setHighlightedNodes: ReturnType<typeof vi.fn<(ids: Set<string>) => void>>
  setOrphanHighlight: ReturnType<typeof vi.fn<(v: boolean) => void>>
  focusCamera: ReturnType<typeof vi.fn<(nodeId: string) => void>>
}

function createStudioHarness(overrides: Partial<UseGraphNmemStudioParams> = {}): StudioHarness {
  const harness: StudioHarness = {
    extraExpanded: new Set<string>(),
    setColorMode: vi.fn(),
    setCustomClusterAssignments: vi.fn(),
    setExtraExpandedIds: vi.fn(),
    setFocusNodeId: vi.fn(),
    setFocusOverride: vi.fn(),
    setInspectorNodeId: vi.fn(),
    setHighlightedNodes: vi.fn(),
    setOrphanHighlight: vi.fn(),
    focusCamera: vi.fn(),
    params: {} as UseGraphNmemStudioParams,
  }
  harness.setExtraExpandedIds.mockImplementation((updater) => {
    harness.extraExpanded = updater(harness.extraExpanded)
  })
  harness.params = {
    projectPath: "/book",
    nodes: BASE_NODES,
    edges: BASE_EDGES,
    displayNodes: BASE_NODES,
    displayEdges: BASE_EDGES,
    baseCommunities: BASE_COMMUNITIES,
    focusNodeId: "a",
    inspectorNodeId: null,
    displayMode: "graph",
    colorMode: "type",
    setColorMode: harness.setColorMode,
    customClusterAssignments: null,
    setCustomClusterAssignments: harness.setCustomClusterAssignments,
    setExtraExpandedIds: harness.setExtraExpandedIds,
    setFocusNodeId: harness.setFocusNodeId,
    setFocusOverride: harness.setFocusOverride,
    setInspectorNodeId: harness.setInspectorNodeId,
    setHighlightedNodes: harness.setHighlightedNodes,
    setOrphanHighlight: harness.setOrphanHighlight,
    focusCamera: harness.focusCamera,
    t: MOCK_T,
    ...overrides,
  }
  return harness
}

function setFullscreenElement(el: Element | null): void {
  Object.defineProperty(document, "fullscreenElement", {
    configurable: true,
    value: el,
  })
}

describe("useGraphNmemStudio — 算法、选择、导航、快捷键与生命周期全分支覆盖", () => {
  const originalExitFullscreen = document.exitFullscreen

  beforeEach(() => {
    vi.clearAllMocks()
    setFullscreenElement(null)
    Object.defineProperty(document, "exitFullscreen", {
      configurable: true,
      writable: true,
      value: originalExitFullscreen,
    })
  })

  afterEach(() => {
    cleanup()
    setFullscreenElement(null)
    Object.defineProperty(document, "exitFullscreen", {
      configurable: true,
      writable: true,
      value: originalExitFullscreen,
    })
  })

  it("处理 Louvain 聚类计算/清除、社区点击高亮切换、PageRank 与最短路径探查", () => {
    const harness = createStudioHarness()
    const { result, rerender } = renderHook((p: UseGraphNmemStudioParams) => useGraphNmemStudio(p), {
      initialProps: harness.params,
    })

    expect(result.current.effectiveCommunities).toBe(BASE_COMMUNITIES)
    expect(result.current.pageRankScoreMap).toBeUndefined()
    expect(result.current.pathEdgeKeySet).toBeUndefined()
    expect(result.current.hasCustomClustering).toBe(false)
    expect(result.current.colorByCommunity).toBe(false)

    // 切换着色模式
    act(() => {
      result.current.toggleColorByCommunity()
    })
    expect(harness.setColorMode).toHaveBeenCalledWith("community")

    // 无 setColorMode 时也不抛错
    rerender({ ...harness.params, colorMode: "community", setColorMode: undefined })
    expect(result.current.colorByCommunity).toBe(true)
    act(() => {
      result.current.toggleColorByCommunity()
    })

    // 带 setColorMode 从 community 切回 type
    rerender({ ...harness.params, colorMode: "community", setColorMode: harness.setColorMode })
    act(() => {
      result.current.toggleColorByCommunity()
    })
    expect(harness.setColorMode).toHaveBeenCalledWith("type")

    // Louvain 聚类计算 + 清除
    act(() => {
      result.current.setLouvainResolution(1.5)
    })
    act(() => {
      result.current.handleComputeClustering()
    })
    expect(harness.setCustomClusterAssignments).toHaveBeenCalledTimes(1)
    expect(result.current.showBubbles).toBe(true)
    expect(result.current.effectiveCommunities).not.toBe(BASE_COMMUNITIES)
    expect(hoisted.toastSuccess).toHaveBeenCalledTimes(1)

    // 选中社区（使用 customClusterAssignments 覆写与默认 n.community 回退）
    const customMap = new Map<string, number>([
      ["a", 7],
      ["b", 7],
    ])
    rerender({ ...harness.params, customClusterAssignments: customMap })
    expect(result.current.hasCustomClustering).toBe(true)

    act(() => {
      result.current.handleSelectCommunityCluster(7)
    })
    expect(result.current.activeCommunityId).toBe(7)
    expect(harness.setOrphanHighlight).toHaveBeenCalledWith(false)
    expect(harness.setHighlightedNodes).toHaveBeenLastCalledWith(new Set(["a", "b"]))
    expect(harness.focusCamera).toHaveBeenCalledWith("a")

    // 再次点击同一社区：取消选中
    act(() => {
      result.current.handleSelectCommunityCluster(7)
    })
    expect(result.current.activeCommunityId).toBeNull()
    expect(harness.setHighlightedNodes).toHaveBeenLastCalledWith(new Set())

    // 点击无可见成员的社区：不调用 focusCamera
    harness.focusCamera.mockClear()
    act(() => {
      result.current.handleSelectCommunityCluster(999)
    })
    expect(result.current.activeCommunityId).toBe(999)
    expect(harness.focusCamera).not.toHaveBeenCalled()

    // 清除聚类
    act(() => {
      result.current.handleClearClustering()
    })
    expect(result.current.showBubbles).toBe(false)
    expect(result.current.activeCommunityId).toBeNull()
    expect(result.current.effectiveCommunities).toBe(BASE_COMMUNITIES)

    // PageRank 计算与清除
    act(() => {
      result.current.handleComputePageRank()
    })
    expect(result.current.pageRankResult).not.toBeNull()
    expect(result.current.scaleByPageRank).toBe(true)
    expect(result.current.pageRankScoreMap?.size).toBe(BASE_NODES.length)

    act(() => {
      result.current.handleClearPageRank()
    })
    expect(result.current.pageRankResult).toBeNull()
    expect(result.current.scaleByPageRank).toBe(false)
    expect(result.current.pageRankScoreMap).toBeUndefined()

    // 最短路径：连通路径 -> 展开路径节点、高亮并聚焦
    act(() => {
      result.current.runPathSearch("a", "c")
    })
    expect(result.current.shortestPath?.found).toBe(true)
    expect(result.current.pathStartId).toBe("a")
    expect(result.current.pathEndId).toBe("c")
    expect(result.current.pathEdgeKeySet?.size).toBeGreaterThan(0)
    expect(harness.extraExpanded.has("a")).toBe(true)
    expect(harness.extraExpanded.has("c")).toBe(true)
    expect(harness.focusCamera).toHaveBeenCalledWith("a")

    // 最短路径：不连通节点 -> pathEdgeKeySet 为 undefined，高亮清空
    harness.focusCamera.mockClear()
    act(() => {
      result.current.runPathSearch("a", "d")
    })
    expect(result.current.shortestPath?.found).toBe(false)
    expect(result.current.pathEdgeKeySet).toBeUndefined()
    expect(harness.setHighlightedNodes).toHaveBeenLastCalledWith(new Set())
    expect(harness.focusCamera).not.toHaveBeenCalled()

    // 清除最短路径
    act(() => {
      result.current.handleClearShortestPath()
    })
    expect(result.current.shortestPath).toBeNull()
  })

  it("处理邻域展开、探索面包屑栈（含 20 步上限与空栈）、Ctrl 多选、套索选择与路径入口", () => {
    const harness = createStudioHarness({ inspectorNodeId: "a" })
    const { result, rerender } = renderHook((p: UseGraphNmemStudioParams) => useGraphNmemStudio(p), {
      initialProps: harness.params,
    })

    // 邻域展开：覆盖出边（b->c）、入边（a->b）与无关边（c->a）
    act(() => {
      result.current.handleExpandNeighbors("b")
    })
    expect(harness.extraExpanded.has("b")).toBe(true)
    expect(harness.extraExpanded.has("a")).toBe(true)
    expect(harness.extraExpanded.has("c")).toBe(true)
    expect(harness.setFocusNodeId).toHaveBeenCalledWith("b")
    expect(harness.focusCamera).toHaveBeenCalledWith("b")
    expect(hoisted.toastInfo).toHaveBeenCalledTimes(1)

    // 孤立节点展开（0 邻居）
    act(() => {
      result.current.handleExpandNeighbors("d")
    })
    expect(harness.extraExpanded.has("d")).toBe(true)

    // 面包屑：null / 同节点忽略；超过 20 条自动截断
    act(() => {
      result.current.pushTrailNode(null, "b")
      result.current.pushTrailNode("a", "a")
    })
    expect(result.current.trailHistory).toEqual([])

    const navigateSpy = vi.fn()
    act(() => {
      result.current.handleStepBack(navigateSpy)
    })
    expect(navigateSpy).not.toHaveBeenCalled()

    act(() => {
      for (let i = 0; i < 22; i += 1) {
        result.current.pushTrailNode(`n${i}`, `n${i + 1}`)
      }
    })
    expect(result.current.trailHistory).toHaveLength(20)
    expect(result.current.trailHistory[0]).toBe("n2")

    act(() => {
      result.current.handleStepBack(navigateSpy)
    })
    expect(navigateSpy).toHaveBeenCalledWith("n21")
    expect(result.current.trailHistory).toHaveLength(19)

    // Ctrl 多选：首次从已有 inspectorNodeId="a" 扩展为 ["a", "b"]（>=2 自动关抽屉开右侧面板）
    act(() => {
      result.current.handleCtrlToggleMultiSelect("b")
    })
    expect(result.current.selectedMultiIds).toEqual(["a", "b"])
    expect(harness.setInspectorNodeId).toHaveBeenCalledWith(null)
    expect(result.current.rightPanelOpen).toBe(true)
    expect(result.current.rightTab).toBe("inspection")

    // Ctrl 再次点击 "b" -> 取消选中 "b"，剩 ["a"]
    act(() => {
      result.current.handleCtrlToggleMultiSelect("b")
    })
    expect(result.current.selectedMultiIds).toEqual(["a"])

    // Ctrl 追加 "c" -> ["a", "c"]
    act(() => {
      result.current.handleCtrlToggleMultiSelect("c")
    })
    expect(result.current.selectedMultiIds).toEqual(["a", "c"])

    // 清除多选；无 inspectorNodeId 时单次 Ctrl 选中 1 个节点不触发 >=2 分支
    act(() => {
      result.current.handleClearMultiSelect()
    })
    expect(result.current.selectedMultiIds).toEqual([])
    rerender({ ...harness.params, inspectorNodeId: null })
    harness.setInspectorNodeId.mockClear()
    act(() => {
      result.current.handleCtrlToggleMultiSelect("c")
    })
    expect(result.current.selectedMultiIds).toEqual(["c"])
    expect(harness.setInspectorNodeId).not.toHaveBeenCalled()

    // 套索单选（去重后仅 1 个节点 -> 选中 inspectorNodeId）与多选（置空 inspectorNodeId）
    act(() => {
      result.current.handleLassoSelect(["b", "b"])
    })
    expect(result.current.selectedMultiIds).toEqual(["b"])
    expect(harness.setInspectorNodeId).toHaveBeenLastCalledWith("b")

    act(() => {
      result.current.handleLassoSelect(["a", "c"])
    })
    expect(result.current.selectedMultiIds).toEqual(["a", "c"])
    expect(harness.setInspectorNodeId).toHaveBeenLastCalledWith(null)
    expect(result.current.interactionMode).toBe("pointer")

    // 路径入口：单节点起查 & 多选两节点查路径
    act(() => {
      result.current.handleFindPathFromNode("b")
    })
    expect(result.current.pathStartId).toBe("b")
    expect(result.current.rightTab).toBe("algo")

    act(() => {
      result.current.handleFindPathBetweenSelected("a", "c")
    })
    expect(harness.setFocusOverride).toHaveBeenCalledWith(false)
    expect(result.current.shortestPath?.found).toBe(true)

    // hoverChannel 与 triggerRecenter
    const receivedHover: Array<string | null> = []
    const unsub = result.current.hoverChannel.subscribe((id) => receivedHover.push(id))
    act(() => {
      result.current.emitNodeHover("a")
      result.current.emitNodeHover(null)
      result.current.triggerRecenter()
    })
    unsub()
    expect(receivedHover).toEqual(["a", null])
    expect(result.current.recenterSignal).toBe(1)
    expect(result.current.hopsMap.get("a")).toBe(0)
  })

  it("严格执行全局快捷键与分层 Escape 优先级、修饰键/可编辑控件保护及非 graph 模式静音", () => {
    const harness = createStudioHarness({ focusNodeId: "a", inspectorNodeId: "b", displayMode: "graph" })
    const { result, rerender } = renderHook((p: UseGraphNmemStudioParams) => useGraphNmemStudio(p), {
      initialProps: harness.params,
    })

    // Shift 临时套索 + keyup / blur 释放
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift" }))
    })
    expect(result.current.lassoActive).toBe(true)
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift" }))
    })
    expect(result.current.lassoActive).toBe(false)

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift" }))
    })
    expect(result.current.lassoActive).toBe(true)
    act(() => {
      window.dispatchEvent(new Event("blur"))
    })
    expect(result.current.lassoActive).toBe(false)

    // 修饰键保护（Ctrl/Meta/Alt 组合直接忽略）
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "c", ctrlKey: true }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "l", metaKey: true }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", altKey: true }))
    })
    expect(result.current.showBubbles).toBe(false)
    expect(result.current.interactionMode).toBe("pointer")

    // C / L / E / 未识别键
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "c" }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "l" }))
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "x" }))
    })
    expect(result.current.showBubbles).toBe(true)
    expect(result.current.interactionMode).toBe("lasso")

    // L 再次切回 pointer
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "l" }))
    })
    expect(result.current.interactionMode).toBe("pointer")

    // E 优先展开 inspectorNodeId ("b")
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "e" }))
    })
    expect(harness.setFocusNodeId).toHaveBeenLastCalledWith("b")

    // inspectorNodeId 为空时 E 展开 focusNodeId ("a")
    rerender({ ...harness.params, inspectorNodeId: null, focusNodeId: "a" })
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "e" }))
    })
    expect(harness.setFocusNodeId).toHaveBeenLastCalledWith("a")

    // 二者皆空时 E 无操作
    harness.setFocusNodeId.mockClear()
    rerender({ ...harness.params, inspectorNodeId: null, focusNodeId: null })
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "e" }))
    })
    expect(harness.setFocusNodeId).not.toHaveBeenCalled()

    // 可编辑目标（INPUT / TEXTAREA / SELECT / contentEditable）忽略普通键与 Escape
    const input = document.createElement("input")
    const textarea = document.createElement("textarea")
    const select = document.createElement("select")
    const editableDiv = document.createElement("div")
    Object.defineProperty(editableDiv, "isContentEditable", { configurable: true, value: true })
    document.body.append(input, textarea, select, editableDiv)

    rerender({ ...harness.params, inspectorNodeId: "b", focusNodeId: "a" })
    act(() => {
      result.current.setInteractionMode("lasso")
    })
    const prevBubbles = result.current.showBubbles
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true }))
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "l", bubbles: true }))
      select.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true }))
      editableDiv.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    })
    expect(result.current.showBubbles).toBe(prevBubbles)
    expect(result.current.interactionMode).toBe("lasso")

    // Escape 分层链：1) connectModalOpen 优先（甚至在输入框内）-> 2) lasso -> 3) overlay selection -> 4) inspector -> 5) 无操作
    act(() => {
      result.current.setConnectModalOpen(true)
      result.current.setSelectedMultiIds(["a", "b"])
    })
    const escModal = new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true })
    act(() => {
      input.dispatchEvent(escModal)
    })
    expect(escModal.defaultPrevented).toBe(true)
    expect(result.current.connectModalOpen).toBe(false)
    expect(result.current.interactionMode).toBe("lasso")

    // 第 2 层：退出 lasso
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    })
    expect(result.current.interactionMode).toBe("pointer")
    expect(result.current.selectedMultiIds).toEqual(["a", "b"])

    // 第 3 层：清除多选/路径/社区高亮
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    })
    expect(result.current.selectedMultiIds).toEqual([])
    expect(harness.setHighlightedNodes).toHaveBeenLastCalledWith(new Set())

    // 第 4 层：关闭 inspectorNodeId
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    })
    expect(harness.setInspectorNodeId).toHaveBeenLastCalledWith(null)

    // 第 5 层：无活跃状态时 Escape 安全返回
    harness.setInspectorNodeId.mockClear()
    rerender({ ...harness.params, inspectorNodeId: null })
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    })
    expect(harness.setInspectorNodeId).not.toHaveBeenCalled()

    // 非 graph 模式不注册键盘监听
    rerender({ ...harness.params, displayMode: "document" })
    const bubblesBefore = result.current.showBubbles
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "c" }))
    })
    expect(result.current.showBubbles).toBe(bubblesBefore)

    input.remove()
    textarea.remove()
    select.remove()
    editableDiv.remove()
  })

  it("处理项目切换全量重置、图拓扑变更失效与裁剪、全屏切换所有成功/失败/降级路径", async () => {
    const harness = createStudioHarness()
    const { result, rerender } = renderHook((p: UseGraphNmemStudioParams) => useGraphNmemStudio(p), {
      initialProps: harness.params,
    })

    // 准备算法结果、多选与额外展开节点
    act(() => {
      result.current.handleComputePageRank()
      result.current.handleLassoSelect(["a", "d"])
      result.current.handleExpandNeighbors("a")
      result.current.pushTrailNode("a", "b")
      result.current.setConnectModalOpen(true)
    })
    expect(harness.extraExpanded.has("a")).toBe(true)
    harness.extraExpanded.add("d")

    // 图拓扑变化（移除节点 d）：失效算法、裁剪多选与 extraExpandedIds
    const reducedNodes = BASE_NODES.filter((n) => n.id !== "d")
    rerender({ ...harness.params, nodes: reducedNodes, displayNodes: reducedNodes })
    expect(result.current.pageRankResult).toBeNull()
    expect(result.current.selectedMultiIds).toEqual(["a"])
    expect(harness.extraExpanded.has("a")).toBe(true)
    expect(harness.extraExpanded.has("d")).toBe(false)

    // 项目路径变化：全量重置
    rerender({ ...harness.params, projectPath: "/book-2", nodes: reducedNodes, displayNodes: reducedNodes })
    expect(result.current.selectedMultiIds).toEqual([])
    expect(result.current.trailHistory).toEqual([])
    expect(result.current.connectModalOpen).toBe(false)
    expect(result.current.scaleByPageRank).toBe(false)
    expect(harness.extraExpanded.size).toBe(0)

    // 全屏路径 1：el === null 直接翻转状态
    act(() => {
      result.current.handleToggleFullscreen(null)
    })
    expect(result.current.isFullscreen).toBe(true)
    act(() => {
      result.current.handleToggleFullscreen(null)
    })
    expect(result.current.isFullscreen).toBe(false)

    // 全屏路径 2：el 无 requestFullscreen 降级翻转
    const plainEl = document.createElement("div")
    Object.defineProperty(plainEl, "requestFullscreen", { configurable: true, value: undefined })
    act(() => {
      result.current.handleToggleFullscreen(plainEl)
    })
    expect(result.current.isFullscreen).toBe(true)

    // 全屏路径 3：requestFullscreen 成功
    const okEl = document.createElement("div")
    okEl.requestFullscreen = vi.fn().mockResolvedValue(undefined)
    act(() => {
      result.current.handleToggleFullscreen(okEl)
    })
    await waitFor(() => {
      expect(okEl.requestFullscreen).toHaveBeenCalledTimes(1)
      expect(result.current.isFullscreen).toBe(true)
    })

    // 全屏路径 4：requestFullscreen 拒绝 -> warn 并翻转
    const failEl = document.createElement("div")
    failEl.requestFullscreen = vi.fn().mockRejectedValue(new Error("fs blocked"))
    act(() => {
      result.current.handleToggleFullscreen(failEl)
    })
    await waitFor(() => {
      expect(hoisted.loggerWarn).toHaveBeenCalledWith(
        "useGraphNmemStudio",
        "requestFullscreen failed",
        expect.objectContaining({ error: expect.stringContaining("fs blocked") }),
      )
      expect(result.current.isFullscreen).toBe(false)
    })

    // 全屏路径 5：document.fullscreenElement 存在时 exitFullscreen 拒绝 -> warn 且置 false
    setFullscreenElement(okEl)
    Object.defineProperty(document, "exitFullscreen", {
      configurable: true,
      writable: true,
      value: vi.fn().mockRejectedValue(new Error("exit fail")),
    })
    act(() => {
      result.current.handleToggleFullscreen(okEl)
    })
    await waitFor(() => {
      expect(hoisted.loggerWarn).toHaveBeenCalledWith(
        "useGraphNmemStudio",
        "exitFullscreen failed",
        expect.objectContaining({ error: expect.stringContaining("exit fail") }),
      )
      expect(result.current.isFullscreen).toBe(false)
    })

    // 全屏路径 6：fullscreenchange 事件同步
    act(() => {
      setFullscreenElement(okEl)
      document.dispatchEvent(new Event("fullscreenchange"))
    })
    expect(result.current.isFullscreen).toBe(true)
    act(() => {
      setFullscreenElement(null)
      document.dispatchEvent(new Event("fullscreenchange"))
    })
    expect(result.current.isFullscreen).toBe(false)
  })
})

describe("graph-view-derived — 章节号解析、Store 绑定、派生子图与 Sigma settings", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    hoisted.systemDark = false
    hoisted.storeState.theme = "light"
  })

  afterEach(() => {
    cleanup()
  })

  it("parseChapterNumber 支持中文、英文、文件数字前缀与空路径回退", () => {
    expect(parseChapterNumber({ label: "第 12 章 风云起", path: "wiki/a.md" })).toBe(12)
    expect(parseChapterNumber({ label: "第3回", path: "wiki/b.md" })).toBe(3)
    expect(parseChapterNumber({ label: "Chapter 9", path: "wiki/c.md" })).toBe(9)
    expect(parseChapterNumber({ label: "ch-4", path: "wiki/d.md" })).toBe(4)
    expect(parseChapterNumber({ label: "序章", path: "chapters/015-intro.md" })).toBe(15)
    expect(parseChapterNumber({ label: "尾声", path: "chapters\\007_end.md" })).toBe(7)
    expect(parseChapterNumber({ label: "无编号", path: "wiki/plain.md" })).toBeNull()
    expect(parseChapterNumber({ label: "空路径", path: "" })).toBeNull()
  })

  it("useGraphStoreBindings 按主题模式（dark / deep-blue / system / light）解析暗色状态", () => {
    hoisted.storeState.theme = "light"
    const { result, rerender } = renderHook(() => useGraphStoreBindings())
    expect(result.current.isDarkTheme).toBe(false)
    expect(result.current.themeColorsRef.current).toEqual(getSigmaThemeColors(false))

    hoisted.storeState.theme = "dark"
    rerender()
    expect(result.current.isDarkTheme).toBe(true)

    hoisted.storeState.theme = "deep-blue"
    rerender()
    expect(result.current.isDarkTheme).toBe(true)

    hoisted.storeState.theme = "system"
    hoisted.systemDark = true
    rerender()
    expect(result.current.isDarkTheme).toBe(true)

    hoisted.systemDark = false
    rerender()
    expect(result.current.isDarkTheme).toBe(false)
  })

  it("useGraphDisplayData 覆盖社区覆写、时间轴过滤、自动焦点阈值、额外展开、伏笔映射与孤立节点", () => {
    const chapterNodes: GraphNode[] = [
      { id: "ch1", label: "第1章", path: "wiki/ch1.md", type: "chapter", community: 0, linkCount: 3 },
      { id: "ch2", label: "第2章", path: "wiki/ch2.md", type: "chapter", community: 0, linkCount: 2 },
      { id: "ch3", label: "第3章", path: "wiki/ch3.md", type: "chapter", community: 1, linkCount: 1 },
      { id: "ch-plain", label: "楔子", path: "wiki/prologue.md", type: "chapter", community: 0, linkCount: 0 },
      { id: "hero", label: "林渊", path: "wiki/hero.md", type: "character", community: 0, linkCount: 4 },
      { id: "ally", label: "苏晚", path: "wiki/ally.md", type: "character", community: 1, linkCount: 1 },
      { id: "far", label: "远方", path: "wiki/far.md", type: "location", community: 2, linkCount: 0 },
    ]
    const chapterEdges: GraphEdge[] = [
      { source: "hero", target: "ch1", relation: "APPEARS_IN", weight: 2 },
      { source: "hero", target: "ch2", relation: "APPEARS_IN", weight: 2 },
      { source: "hero", target: "ch3", relation: "APPEARS_IN", weight: 2 },
      { source: "ch1", target: "ally", relation: "KNOWS", weight: 1 },
      { source: "ally", target: "far", relation: "LOCATED_IN", weight: 1 },
    ]
    const openFilters: GraphFilterState = {
      ...DEFAULT_GRAPH_FILTERS,
      hideStructural: false,
    }
    const overrides = new Map<string, number>([
      ["hero", 9],
      ["ch1", 0],
    ])

    const { result, rerender } = renderHook(
      (props: Parameters<typeof useGraphDisplayData>[0]) => useGraphDisplayData(props),
      {
        initialProps: {
          nodes: chapterNodes,
          edges: chapterEdges,
          effectiveFilters: openFilters,
          maxChapter: 2,
          focusOverride: true,
          focusNodeId: "hero",
          displayMode: "graph",
          focusDepth: 1,
          inspectorNodeId: "hero",
          foreshadowingStore: {
            items: [
              { id: "f1", name: "古玉", status: "planted" },
              { id: "f2", name: "", status: "resolved" },
            ] as unknown as NonNullable<Parameters<typeof useGraphDisplayData>[0]["foreshadowingStore"]>["items"],
            lastUpdated: "",
          },
          communityOverrides: overrides,
          extraExpandedNodeIds: new Set(["far"]),
        },
      },
    )

    // 社区覆写生效，ch3 被时间轴过滤，ch-plain 无编号保留
    expect(result.current.inspectorNode?.community).toBe(9)
    expect(result.current.chapterRange).toEqual({ min: 1, max: 3, current: 2 })
    expect(result.current.timelineGraph.nodes.some((n) => n.id === "ch3")).toBe(false)
    expect(result.current.timelineGraph.nodes.some((n) => n.id === "ch-plain")).toBe(true)
    // 聚焦 1 跳 + extraExpandedNodeIds 并入 "far"
    expect(result.current.focusActive).toBe(true)
    expect(result.current.focusNode?.id).toBe("hero")
    expect(result.current.displayNodeIdSet.has("far")).toBe(true)
    expect(result.current.foreshadowingStatusMap.get("古玉")).toBe("planted")
    expect(result.current.foreshadowingStatusMap.size).toBe(1)
    expect(result.current.typeCounts.chapter).toBe(4)
    expect(result.current.orphanNodeIds).toContain("far")

    // 无 extraExpandedNodeIds 时直接返回 neighborhood；无 focusNodeId 命中时回退 autoFocus
    rerender({
      nodes: chapterNodes,
      edges: chapterEdges,
      effectiveFilters: openFilters,
      maxChapter: null,
      focusOverride: true,
      focusNodeId: "non-existent",
      displayMode: "graph",
      focusDepth: 1,
      inspectorNodeId: "missing",
      foreshadowingStore: null,
      communityOverrides: null,
      extraExpandedNodeIds: new Set(),
    })
    expect(result.current.chapterRange).toEqual({ min: 1, max: 3, current: 3 })
    expect(result.current.inspectorNode).toBeNull()
    expect(result.current.foreshadowingStatusMap.size).toBe(0)
    expect(result.current.neighborhood).not.toBeNull()

    // displayMode !== "graph" 时 neighborhood 为 null
    rerender({
      nodes: chapterNodes,
      edges: chapterEdges,
      effectiveFilters: openFilters,
      maxChapter: null,
      focusOverride: true,
      focusNodeId: "hero",
      displayMode: "document",
      focusDepth: 1,
      inspectorNodeId: null,
      foreshadowingStore: null,
    })
    expect(result.current.neighborhood).toBeNull()
    expect(result.current.displayNodes).toEqual(chapterNodes)

    // 空节点与无章节节点：chapterRange = null，focusNode = null
    rerender({
      nodes: [],
      edges: [],
      effectiveFilters: openFilters,
      maxChapter: null,
      focusOverride: null,
      focusNodeId: null,
      displayMode: "graph",
      focusDepth: 1,
      inspectorNodeId: null,
      foreshadowingStore: null,
    })
    expect(result.current.chapterRange).toBeNull()
    expect(result.current.focusNode).toBeNull()
    expect(result.current.focusActive).toBe(false)

    // 自动焦点触发条件：节点数 > FOCUS_AUTO_THRESHOLD
    const manyNodes: GraphNode[] = Array.from({ length: FOCUS_AUTO_THRESHOLD + 1 }, (_, i) => ({
      id: `n-${i}`,
      label: `N${i}`,
      path: `wiki/n-${i}.md`,
      type: "character",
      community: 0,
      linkCount: 0,
    }))
    rerender({
      nodes: manyNodes,
      edges: [],
      effectiveFilters: openFilters,
      maxChapter: null,
      focusOverride: null,
      focusNodeId: null,
      displayMode: "graph",
      focusDepth: 1,
      inspectorNodeId: null,
      foreshadowingStore: null,
    })
    expect(result.current.focusActive).toBe(true)
  })

  it("useStableSigmaSettings 覆盖三档 visualTier、三档 labelDisplayMode、nodeReducer 与 edgeReducer 全分支", () => {
    const themeColorsRef: { current: SigmaThemeColors } = { current: getSigmaThemeColors(false) }

    const { result, rerender } = renderHook(
      (props: Parameters<typeof useStableSigmaSettings>[0]) => useStableSigmaSettings(props),
      {
        initialProps: {
          edgeCount: 5,
          nodeCount: 20,
          edgeColorHex: "#7f8ea3",
          edgeStyle: "curve",
          edgeLabelsAlwaysVisible: true,
          labelDisplayMode: "all",
          themeColorsRef,
        },
      },
    )

    expect(result.current.sigmaSettings.labelDensity).toBe(1)
    expect(result.current.sigmaSettings.labelGridCellSize).toBe(40)
    expect(result.current.sigmaSettings.labelRenderedSizeThreshold).toBe(0)

    const nodeReducer = result.current.sigmaSettings.nodeReducer
    const edgeReducer = result.current.sigmaSettings.edgeReducer
    expect(nodeReducer).toBeDefined()
    expect(edgeReducer).toBeDefined()

    if (nodeReducer) {
      const plain = nodeReducer("a", { label: "A", size: 10, color: "#111111" })
      expect(plain.size).toBe(10)

      const highlighted = nodeReducer("a", { insightHighlight: true, size: 10 })
      expect(highlighted.size).toBe(15)
      expect(highlighted.forceLabel).toBe(true)

      const highlightedFallback = nodeReducer("a", { insightHighlight: true })
      expect(highlightedFallback.size).toBe(result.current.visualSettings.baseNodeSize * 1.5)

      const hovered = nodeReducer("a", { hovering: true })
      expect(hovered.size).toBe(result.current.visualSettings.baseNodeSize * 1.4)
      expect(hovered.zIndex).toBe(10)

      const dragging = nodeReducer("a", { dragging: true, size: 10 })
      expect(dragging.size).toBe(13.5)
      expect(dragging.zIndex).toBe(12)

      const draggingFallback = nodeReducer("a", { dragging: true })
      expect(draggingFallback.size).toBe(result.current.visualSettings.baseNodeSize * 1.35)

      const dimmed = nodeReducer("a", { dimmed: true, label: "A", size: 10, color: "#222222" })
      expect(dimmed.label).toBe("")
      expect(dimmed.size).toBe(6)

      const dimmedFallback = nodeReducer("a", { dimmed: true })
      expect(dimmedFallback.size).toBe(result.current.visualSettings.baseNodeSize * 0.6)
    }

    if (edgeReducer) {
      const plainEdge = edgeReducer("a->b", { size: 1 })
      expect(plainEdge.size).toBe(1)

      const dimmedEdge = edgeReducer("a->b", { dimmed: true, size: 2 })
      expect(dimmedEdge.size).toBe(1)

      const dimmedFallback = edgeReducer("a->b", { dimmed: true })
      expect(dimmedFallback.size).toBeCloseTo(0.15)

      const relKnown = edgeReducer("a->b", { highlighted: true, relation: "APPEARS_IN", size: 2 })
      expect(relKnown.forceLabel).toBe(true)
      expect(relKnown.size).toBe(3)
      expect(relKnown.label).toBeTruthy()

      const relCustom = edgeReducer("a->b", { highlighted: true, relation: "CUSTOM_BOND" })
      expect(relCustom.label).toBe("CUSTOM_BOND")
      expect(relCustom.size).toBe(2)

      const arrowParts = edgeReducer("林渊->苏晚", { highlighted: true })
      expect(arrowParts.label).toBe("林渊 \u2194 苏晚")

      const noArrow = edgeReducer("plain_edge_key", { highlighted: true })
      expect(noArrow.label).toBeUndefined()
    }

    // 中等规模 (tier 1) + focused 模式
    rerender({
      edgeCount: 5,
      nodeCount: 150,
      edgeColorHex: "#334155",
      edgeStyle: "line",
      edgeLabelsAlwaysVisible: false,
      labelDisplayMode: "focused",
      themeColorsRef,
    })
    expect(result.current.sigmaSettings.labelDensity).toBe(0.25)
    expect(result.current.sigmaSettings.labelGridCellSize).toBe(110)
    expect(result.current.sigmaSettings.labelRenderedSizeThreshold).toBe(8)

    // 大规模 (tier 2) + auto 模式
    rerender({
      edgeCount: 5,
      nodeCount: 600,
      edgeColorHex: "#334155",
      edgeStyle: "arrow",
      edgeLabelsAlwaysVisible: false,
      labelDisplayMode: "auto",
      themeColorsRef,
    })
    expect(result.current.sigmaSettings.labelDensity).toBe(0.4)
    expect(result.current.sigmaSettings.labelGridCellSize).toBe(90)
    expect(result.current.sigmaSettings.labelRenderedSizeThreshold).toBe(6)
  })
})
