// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import type { ReactNode } from "react"
import { useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { CommunityInfo, GraphEdge, GraphNode } from "@/lib/wiki-graph"
import { DEFAULT_GRAPH_FILTERS, UNLABELED_GRAPH_RELATION_KEY, type GraphFilterState } from "@/lib/graph-filters"
import { GRAPH_VISUAL_SETTINGS, type GraphLayoutPresetKey } from "@/lib/graph-layout"
import { getSigmaThemeColors, type SigmaThemeColors } from "@/lib/graph-style"
import type { KnowledgeGap, SurprisingConnection } from "@/lib/graph-insights"
import type { PageRankResult, ShortestPathResult } from "@/lib/graph-algorithms"
import type { JsonCanvasImportPreview } from "@/lib/novel/export-kit"
import type { GraphHoverChannel } from "./graph-hover-card"

const stageMocks = vi.hoisted(() => ({
  pickDirectory: vi.fn<() => Promise<string | null>>(),
  openProject: vi.fn<(path: string) => Promise<{ id: string; name: string; path: string }>>(),
  claimProjectOwnership: vi.fn<
    (path: string) => Promise<{
      ok: boolean
      conflict?: boolean
      occupant?: { app: string; startedAt: string }
    }>
  >(),
  hydrateProjectOnOpen: vi.fn<(proj: { id: string; name: string; path: string }) => Promise<void>>(),
  requestConfirm: vi.fn<(msg: string) => Promise<boolean>>(),
  toastError: vi.fn<(msg: string) => void>(),
  loggerWarn: vi.fn(),
  sigmaSetSettings: vi.fn(),
  lastLassoOnSelect: null as ((ids: string[]) => void) | null,
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      typeof opts?.defaultValue === "string" ? opts.defaultValue : key,
  }),
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    pickDirectory: stageMocks.pickDirectory,
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    openProject: stageMocks.openProject,
  }
})

vi.mock("@/lib/project-owner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/project-owner")>()
  return {
    ...actual,
    claimProjectOwnership: stageMocks.claimProjectOwnership,
  }
})

vi.mock("@/lib/composition-root", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/composition-root")>()
  return {
    ...actual,
    hydrateProjectOnOpen: stageMocks.hydrateProjectOnOpen,
  }
})

vi.mock("@/lib/confirm-dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/confirm-dialog")>()
  return {
    ...actual,
    requestConfirm: stageMocks.requestConfirm,
  }
})

vi.mock("@/lib/toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/toast")>()
  return {
    ...actual,
    toast: {
      ...actual.toast,
      error: stageMocks.toastError,
      success: vi.fn(),
      info: vi.fn(),
    },
  }
})

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: stageMocks.loggerWarn,
    },
  }
})

vi.mock("@react-sigma/core", () => ({
  SigmaContainer: ({ children }: { children?: ReactNode }) => (
    <div data-testid="mock-sigma-container">{children}</div>
  ),
  useSetSettings: () => stageMocks.sigmaSetSettings,
}))

vi.mock("./document-graph-view", () => ({
  DocumentGraphView: () => <div data-testid="mock-document-view" />,
}))

vi.mock("./mindmap-views", () => ({
  MindMapGraphView: () => <div data-testid="mock-mindmap-view" />,
  ZoomControls: () => <div data-testid="mock-zoom-controls" />,
}))

vi.mock("./sigma-graph-views", () => ({
  CameraFocusController: () => null,
  EventHandler: () => null,
  GraphLoader: () => null,
  HighlightManager: () => null,
  SigmaCameraResetTrigger: () => null,
  SigmaResizeRefresher: () => null,
}))

vi.mock("./graph-node-search", () => ({
  GraphNodeSearch: () => <div data-testid="mock-node-search" />,
}))

vi.mock("./graph-legend", () => ({
  GraphLegend: () => <div data-testid="mock-graph-legend" />,
}))

vi.mock("./graph-community-bubbles-overlay", () => ({
  GraphCommunityBubblesOverlay: () => <div data-testid="mock-bubbles-overlay" />,
}))

vi.mock("./graph-lasso-overlay", () => ({
  GraphLassoOverlay: ({ onSelectNodes }: { onSelectNodes: (ids: string[]) => void }) => {
    stageMocks.lastLassoOnSelect = onSelectNodes
    return <div data-testid="mock-lasso-overlay" />
  },
}))

vi.mock("./graph-hover-card", () => ({
  GraphHoverCardLive: () => <div data-testid="mock-hover-card-live" />,
}))

vi.mock("@/components/layout/knowledge-tree", () => ({
  BatchExtractScopeDialog: ({ seedChapter }: { seedChapter: number | null }) => (
    <div data-testid="mock-batch-extract-dialog">{String(seedChapter)}</div>
  ),
}))

import {
  GraphCanvasInteropBar,
  GraphCanvasStage,
  GraphChapterTimelineBar,
  GraphEmptyStateView,
  GraphFocusStatusBar,
  type GraphCanvasStageProps,
} from "./graph-view-stage"
import { GraphAlgoPanel, type GraphAlgoPanelProps } from "./graph-algo-panel"
import { NodeInspectorDrawer } from "./node-inspector-drawer"
import {
  countInteractiveFilters,
  deriveGraphFilterComposition,
  GraphFilterCanvasTogglePill,
  GraphInteractiveFilterPanel,
  selectVisibleRelationChips,
  type GraphRelationCompositionItem,
} from "./graph-interactive-filter-panel"

const NODES: GraphNode[] = [
  { id: "n1", label: "林渊", path: "/book/wiki/characters/n1.md", type: "character", community: 0, linkCount: 5 },
  { id: "n2", label: "苏晚", path: "/book/wiki/characters/n2.md", type: "character", community: 0, linkCount: 3 },
  { id: "n3", label: "黑曜阁", path: "/book/wiki/orgs/n3.md", type: "organization", community: 1, linkCount: 3 },
  { id: "n4", label: "无名物", path: "", type: "", community: 2, linkCount: 0 },
]

const EDGES: GraphEdge[] = [
  { source: "n1", target: "n2", relation: "COOPERATES", weight: 2 },
  { source: "n3", target: "n1", relation: "", weight: 1 },
  { source: "n1", target: "ghost-out", relation: "CUSTOM_REL", weight: 1 },
  { source: "ghost-in", target: "n1", relation: "APPEARS_IN", weight: 1 },
]

const COMMUNITIES: CommunityInfo[] = [
  { id: 0, nodeCount: 2, cohesion: 0.9, topNodes: ["林渊", "苏晚"] },
  { id: 1, nodeCount: 1, cohesion: 1, topNodes: [] },
]

const TYPE_LABELS: Record<string, string> = {
  character: "角色",
  organization: "势力",
  other: "其他",
}

function makeStageProps(overrides: Partial<GraphCanvasStageProps> = {}): GraphCanvasStageProps {
  const themeColorsRef: { current: SigmaThemeColors } = { current: getSigmaThemeColors(false) }
  return {
    displayMode: "graph",
    filteredNodes: NODES,
    filteredEdges: EDGES,
    editingNode: null,
    editingPath: "",
    editingContent: "",
    editStatus: null,
    savingNode: false,
    onEditNode: vi.fn(),
    onChangeEditingContent: vi.fn(),
    onSaveNodeEdit: vi.fn(),
    onCancelNodeEdit: vi.fn(),
    graphMindMap: {
      roots: [],
      totalNodes: 0,
      totalEdges: 0,
      isolatedNodes: [],
    } as unknown as GraphCanvasStageProps["graphMindMap"],
    sigmaKey: 1,
    edgeStyle: "curve",
    sigmaSettings: {},
    themeColorsRef,
    isDarkTheme: false,
    displayNodes: NODES,
    displayEdges: EDGES,
    layoutPreset: "community",
    colorMode: "type",
    novelMode: true,
    graphMode: "overview",
    labelDisplayMode: "all",
    edgeColorHex: "#7f8ea3",
    edgeStrengthPercent: 180,
    edgeLabelsAlwaysVisible: false,
    visualSettings: GRAPH_VISUAL_SETTINGS,
    foreshadowingStatusMap: new Map(),
    onLayoutSettled: vi.fn(),
    onNodeClick: vi.fn(),
    onNodeDoubleClick: vi.fn(),
    onNodeContextMenu: vi.fn(),
    onStageClick: vi.fn(),
    highlightedNodes: new Set(),
    inspectorNodeId: null,
    cameraFocus: null,
    layoutSignal: 0,
    inspectorNode: null,
    nodes: NODES,
    edges: EDGES,
    onInspectorSelectNode: vi.fn(),
    timelineNodes: [NODES[0]],
    onOpenNodeFileAndSwitchWiki: vi.fn(),
    onCloseInspector: vi.fn(),
    nodeTypeLabels: TYPE_LABELS,
    displayNodeIdSet: new Set(["n1", "n2"]),
    searchVisible: false,
    onSearchSelectNode: vi.fn(),
    batchScope: null,
    projectPath: "/book",
    onCloseBatchScope: vi.fn(),
    typeCounts: { character: 2, organization: 1 },
    communities: COMMUNITIES,
    hiddenTypes: new Set(),
    orphanHighlight: false,
    orphanNodeIds: [],
    legendCollapsed: false,
    onToggleLegendCollapsed: vi.fn(),
    onShowAllTypes: vi.fn(),
    onToggleOrphan: vi.fn(),
    onToggleType: vi.fn(),
    onSelectCommunity: vi.fn(),
    ...overrides,
  }
}

describe("graph-view-stage — 空态/项目打开、Canvas 互操作、焦点栏、时间轴播放与画布舞台", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stageMocks.lastLassoOnSelect = null
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
  })

  it("GraphEmptyStateView 覆盖 4 类早退态及 openProjectFromGraph 取消/占用冲突/确认/异常全路径", async () => {
    const onRetry = vi.fn()
    const onGoToSources = vi.fn()

    // 1. 无项目：点击「打开项目」覆盖 5 条分支
    const { rerender } = render(
      <GraphEmptyStateView
        hasProject={false}
        loading={false}
        error={null}
        nodeCount={0}
        novelMode
        onRetry={onRetry}
        onGoToSources={onGoToSources}
      />,
    )
    const openBtn = screen.getByRole("button", { name: "打开项目" })

    // 1a) pickDirectory 返回 null
    stageMocks.pickDirectory.mockResolvedValueOnce(null)
    fireEvent.click(openBtn)
    await waitFor(() => expect(stageMocks.pickDirectory).toHaveBeenCalledTimes(1))
    expect(stageMocks.openProject).not.toHaveBeenCalled()

    // 1b) 正常打开无冲突 -> hydrateProjectOnOpen
    stageMocks.pickDirectory.mockResolvedValueOnce("/book")
    stageMocks.openProject.mockResolvedValueOnce({ id: "p1", name: "Book", path: "/book" })
    stageMocks.claimProjectOwnership.mockResolvedValueOnce({ ok: true })
    stageMocks.hydrateProjectOnOpen.mockResolvedValueOnce(undefined)
    fireEvent.click(openBtn)
    await waitFor(() => expect(stageMocks.hydrateProjectOnOpen).toHaveBeenCalledTimes(1))

    // 1c) 占用冲突且用户取消 -> 不 hydrate
    stageMocks.pickDirectory.mockResolvedValueOnce("/book")
    stageMocks.openProject.mockResolvedValueOnce({ id: "p1", name: "Book", path: "/book" })
    stageMocks.claimProjectOwnership.mockResolvedValueOnce({
      ok: false,
      conflict: true,
      occupant: { app: "OtherApp", startedAt: "2026-10-01T10:00:00Z" },
    })
    stageMocks.requestConfirm.mockResolvedValueOnce(false)
    fireEvent.click(openBtn)
    await waitFor(() => expect(stageMocks.requestConfirm).toHaveBeenCalledTimes(1))
    expect(stageMocks.hydrateProjectOnOpen).toHaveBeenCalledTimes(1)

    // 1d) 占用冲突且用户确认 -> hydrate
    stageMocks.pickDirectory.mockResolvedValueOnce("/book")
    stageMocks.openProject.mockResolvedValueOnce({ id: "p1", name: "Book", path: "/book" })
    stageMocks.claimProjectOwnership.mockResolvedValueOnce({
      ok: false,
      conflict: true,
      occupant: { app: "OtherApp", startedAt: "2026-10-01T10:00:00Z" },
    })
    stageMocks.requestConfirm.mockResolvedValueOnce(true)
    stageMocks.hydrateProjectOnOpen.mockResolvedValueOnce(undefined)
    fireEvent.click(openBtn)
    await waitFor(() => expect(stageMocks.hydrateProjectOnOpen).toHaveBeenCalledTimes(2))

    // 1e) openProject 抛错 -> toast.error
    stageMocks.pickDirectory.mockResolvedValueOnce("/book")
    stageMocks.openProject.mockRejectedValueOnce(new Error("io fail"))
    fireEvent.click(openBtn)
    await waitFor(() =>
      expect(stageMocks.toastError).toHaveBeenCalledWith(expect.stringContaining("io fail")),
    )

    // 2. 加载骨架
    rerender(
      <GraphEmptyStateView
        hasProject
        loading
        error={null}
        nodeCount={0}
        novelMode
        onRetry={onRetry}
        onGoToSources={onGoToSources}
      />,
    )
    expect(screen.getByTestId("graph-loading-skeleton")).toBeTruthy()

    // 3. 错误重试
    rerender(
      <GraphEmptyStateView
        hasProject
        loading={false}
        error="加载失败"
        nodeCount={0}
        novelMode
        onRetry={onRetry}
        onGoToSources={onGoToSources}
      />,
    )
    expect(screen.getByText("加载失败")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "graph.retry" }))
    expect(onRetry).toHaveBeenCalledTimes(1)

    // 4. 空节点（novelMode true 与 false）
    rerender(
      <GraphEmptyStateView
        hasProject
        loading={false}
        error={null}
        nodeCount={0}
        novelMode
        onRetry={onRetry}
        onGoToSources={onGoToSources}
      />,
    )
    expect(screen.getByText("novel.graph.importSourcesHint")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "去导入资料" }))
    expect(onGoToSources).toHaveBeenCalledTimes(1)

    rerender(
      <GraphEmptyStateView
        hasProject
        loading={false}
        error={null}
        nodeCount={0}
        novelMode={false}
        onRetry={onRetry}
        onGoToSources={onGoToSources}
      />,
    )
    expect(screen.getByText("graph.importSourcesHint")).toBeTruthy()
  })

  it("GraphCanvasInteropBar 覆盖导出、导入面板展开、文件读取、文本编辑、解析、报错、预览合并与取消", async () => {
    const onExportCanvas = vi.fn()
    const onToggleImport = vi.fn()
    const onChangeImportText = vi.fn()
    const onPickImportFile = vi.fn()
    const onParsePreview = vi.fn()
    const onConfirmMerge = vi.fn()
    const onCancelImport = vi.fn()

    const preview: JsonCanvasImportPreview = {
      addedNodes: [{ id: "x", label: "X", type: "character", path: "x.md", linkCount: 0, community: 0 }],
      updatedNodes: [],
      addedEdges: [{ source: "x", target: "n1", weight: 1 }],
      groups: [{ id: "g1", label: "组1", nodeIds: ["x"] }],
    } as unknown as JsonCanvasImportPreview

    const { rerender } = render(
      <GraphCanvasInteropBar
        importOpen={false}
        importText=""
        importError={null}
        importPreview={null}
        onExportCanvas={onExportCanvas}
        onToggleImport={onToggleImport}
        onChangeImportText={onChangeImportText}
        onPickImportFile={onPickImportFile}
        onParsePreview={onParsePreview}
        onConfirmMerge={onConfirmMerge}
        onCancelImport={onCancelImport}
      />,
    )
    expect(screen.queryByTestId("graph-canvas-import-panel")).toBeNull()
    fireEvent.click(screen.getByTestId("graph-export-canvas-btn"))
    fireEvent.click(screen.getByTestId("graph-import-canvas-btn"))
    expect(onExportCanvas).toHaveBeenCalledTimes(1)
    expect(onToggleImport).toHaveBeenCalledTimes(1)

    rerender(
      <GraphCanvasInteropBar
        importOpen
        importText='{"nodes":[]}'
        importError="格式无效"
        importPreview={preview}
        onExportCanvas={onExportCanvas}
        onToggleImport={onToggleImport}
        onChangeImportText={onChangeImportText}
        onPickImportFile={onPickImportFile}
        onParsePreview={onParsePreview}
        onConfirmMerge={onConfirmMerge}
        onCancelImport={onCancelImport}
      />,
    )
    expect(screen.getByTestId("graph-canvas-import-error").textContent).toBe("格式无效")
    expect(screen.getByTestId("graph-canvas-import-preview")).toBeTruthy()

    fireEvent.click(screen.getByTestId("graph-import-canvas-pick-btn"))
    expect(onPickImportFile).toHaveBeenCalledTimes(1)

    fireEvent.change(screen.getByTestId("graph-import-canvas-textarea"), {
      target: { value: '{"nodes":[1]}' },
    })
    expect(onChangeImportText).toHaveBeenCalledWith('{"nodes":[1]}')

    fireEvent.click(screen.getByTestId("graph-import-canvas-parse-btn"))
    expect(onParsePreview).toHaveBeenCalledWith('{"nodes":[]}')

    fireEvent.click(screen.getByTestId("graph-canvas-confirm-merge"))
    expect(onConfirmMerge).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("graph-canvas-cancel-import"))
    expect(onCancelImport).toHaveBeenCalledTimes(1)

    // 文件上传：空文件列表 & 有效文件
    const fileInput = screen.getByTestId("graph-import-canvas-file")
    fireEvent.change(fileInput, { target: { files: [] } })

    const mockFile = {
      text: vi.fn().mockResolvedValue('{"nodes":[],"edges":[]}'),
    }
    fireEvent.change(fileInput, { target: { files: [mockFile] } })
    await waitFor(() => {
      expect(onChangeImportText).toHaveBeenCalledWith('{"nodes":[],"edges":[]}')
      expect(onParsePreview).toHaveBeenCalledWith('{"nodes":[],"edges":[]}')
    })
  })

  it("GraphFocusStatusBar 与 GraphChapterTimelineBar 覆盖聚焦切换、深度选择、定时播放/暂停/重置与边界停止", () => {
    const onEnableFocus = vi.fn()
    const onSelectDepth = vi.fn()
    const onShowFullGraph = vi.fn()

    const { rerender } = render(
      <GraphFocusStatusBar
        focusActive={false}
        focusNode={null}
        hasNeighborhood={false}
        displayNodeCount={3}
        timelineNodeCount={10}
        focusDepth={1}
        onEnableFocus={onEnableFocus}
        onSelectDepth={onSelectDepth}
        onShowFullGraph={onShowFullGraph}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "聚焦模式" }))
    expect(onEnableFocus).toHaveBeenCalledTimes(1)

    // focusActive=true 但无 neighborhood -> 不渲染内容
    rerender(
      <GraphFocusStatusBar
        focusActive
        focusNode={null}
        hasNeighborhood={false}
        displayNodeCount={3}
        timelineNodeCount={10}
        focusDepth={1}
        onEnableFocus={onEnableFocus}
        onSelectDepth={onSelectDepth}
        onShowFullGraph={onShowFullGraph}
      />,
    )
    expect(screen.queryByTestId("graph-focus-depth-1")).toBeNull()

    // 正常聚焦态：1跳/2跳切换与全图按钮
    rerender(
      <GraphFocusStatusBar
        focusActive
        focusNode={NODES[0]}
        hasNeighborhood
        displayNodeCount={3}
        timelineNodeCount={10}
        focusDepth={2}
        onEnableFocus={onEnableFocus}
        onSelectDepth={onSelectDepth}
        onShowFullGraph={onShowFullGraph}
      />,
    )
    fireEvent.click(screen.getByTestId("graph-focus-depth-1"))
    fireEvent.click(screen.getByTestId("graph-focus-depth-2"))
    fireEvent.click(screen.getByRole("button", { name: "全图" }))
    expect(onSelectDepth).toHaveBeenCalledWith(1)
    expect(onSelectDepth).toHaveBeenCalledWith(2)
    expect(onShowFullGraph).toHaveBeenCalledTimes(1)

    cleanup()

    // GraphChapterTimelineBar 定时器播放、暂停、滑块拖动、重置与退化区间停播
    vi.useFakeTimers()
    const onChangeMaxChapter = vi.fn()
    const tl = render(
      <GraphChapterTimelineBar
        chapterRange={{ min: 1, max: 3, current: 3 }}
        maxChapter={null}
        onChangeMaxChapter={onChangeMaxChapter}
      />,
    )
    expect(screen.queryByTestId("graph-chapter-timeline-reset")).toBeNull()

    // 当前已在终点 -> 点击播放先重置到 min(1) 并开始播放
    fireEvent.click(screen.getByTestId("graph-chapter-timeline-play"))
    expect(onChangeMaxChapter).toHaveBeenCalledWith(1)
    expect(screen.getByTestId("graph-chapter-timeline-play").getAttribute("aria-pressed")).toBe("true")

    // 更新 current=1 -> 900ms 后自动推至 2
    tl.rerender(
      <GraphChapterTimelineBar
        chapterRange={{ min: 1, max: 3, current: 1 }}
        maxChapter={1}
        onChangeMaxChapter={onChangeMaxChapter}
      />,
    )
    act(() => {
      vi.advanceTimersByTime(900)
    })
    expect(onChangeMaxChapter).toHaveBeenCalledWith(2)

    // 更新 current=2 -> 900ms 后到达 max(3) 传 null 并停止播放
    tl.rerender(
      <GraphChapterTimelineBar
        chapterRange={{ min: 1, max: 3, current: 2 }}
        maxChapter={2}
        onChangeMaxChapter={onChangeMaxChapter}
      />,
    )
    act(() => {
      vi.advanceTimersByTime(900)
    })
    expect(onChangeMaxChapter).toHaveBeenLastCalledWith(null)
    expect(screen.getByTestId("graph-chapter-timeline-play").getAttribute("aria-pressed")).toBe("false")

    // 手动开始后立即暂停
    fireEvent.click(screen.getByTestId("graph-chapter-timeline-play"))
    expect(screen.getByTestId("graph-chapter-timeline-play").getAttribute("aria-pressed")).toBe("true")
    fireEvent.click(screen.getByTestId("graph-chapter-timeline-play"))
    expect(screen.getByTestId("graph-chapter-timeline-play").getAttribute("aria-pressed")).toBe("false")

    // 播放中区间退化为 min>=max -> effect 自动停播
    fireEvent.click(screen.getByTestId("graph-chapter-timeline-play"))
    tl.rerender(
      <GraphChapterTimelineBar
        chapterRange={{ min: 2, max: 2, current: 2 }}
        maxChapter={2}
        onChangeMaxChapter={onChangeMaxChapter}
      />,
    )
    expect(screen.getByTestId("graph-chapter-timeline-play").getAttribute("aria-pressed")).toBe("false")

    // 滑块 < max 与 >= max，以及重置按钮
    tl.rerender(
      <GraphChapterTimelineBar
        chapterRange={{ min: 1, max: 5, current: 2 }}
        maxChapter={2}
        onChangeMaxChapter={onChangeMaxChapter}
      />,
    )
    const slider = screen.getByTestId("graph-chapter-timeline-slider")
    fireEvent.change(slider, { target: { value: "4" } })
    expect(onChangeMaxChapter).toHaveBeenLastCalledWith(4)
    fireEvent.change(slider, { target: { value: "5" } })
    expect(onChangeMaxChapter).toHaveBeenLastCalledWith(null)

    fireEvent.click(screen.getByTestId("graph-chapter-timeline-reset"))
    expect(onChangeMaxChapter).toHaveBeenLastCalledWith(null)
  })

  it("GraphCanvasStage 覆盖 document/mindmap/graph 三视图、SigmaThemeSync、防剧透 onOpenWiki、悬浮卡/搜索/批量框与套索缺省回调", () => {
    const onOpenWiki = vi.fn()
    const hoverChannel: GraphHoverChannel = {
      subscribe: vi.fn(() => () => {}),
      emit: vi.fn(),
    }

    const { rerender } = render(<GraphCanvasStage {...makeStageProps({ displayMode: "document" })} />)
    expect(screen.getByTestId("mock-document-view")).toBeTruthy()
    expect(screen.getByTestId("mock-graph-legend")).toBeTruthy()

    rerender(<GraphCanvasStage {...makeStageProps({ displayMode: "mindmap" })} />)
    expect(screen.getByTestId("mock-mindmap-view")).toBeTruthy()

    // graph 模式：未启用顶部工作台，挂载独立 Inspector、Search、HoverCardLive、BatchExtractScopeDialog
    rerender(
      <GraphCanvasStage
        {...makeStageProps({
          displayMode: "graph",
          isDarkTheme: true,
          inspectorNode: NODES[0],
          inspectorNodeId: "n1",
          timelineNodes: [NODES[0]],
          onOpenNodeFileAndSwitchWiki: onOpenWiki,
          hoverChannel,
          searchVisible: true,
          batchScope: { chapter: 3 },
          cameraFocus: { nodeId: "n1", nonce: 2 },
          recenterSignal: 1,
          showBubbles: true,
          activeCommunityId: 0,
          lassoActive: true,
        })}
      />,
    )
    expect(screen.getByTestId("mock-sigma-container")).toBeTruthy()
    expect(stageMocks.sigmaSetSettings).toHaveBeenCalled()
    expect(screen.getByTestId("mock-hover-card-live")).toBeTruthy()
    expect(screen.getByTestId("mock-node-search")).toBeTruthy()
    expect(screen.getByTestId("mock-batch-extract-dialog").textContent).toBe("3")
    expect(screen.getByTestId("node-inspector-drawer")).toBeTruthy()

    // 执行缺省 onLassoSelectNodes 回退空函数，验证无报错
    expect(stageMocks.lastLassoOnSelect).not.toBeNull()
    stageMocks.lastLassoOnSelect?.(["n1"])

    // 节点在 timelineNodes 中 -> 允许打开 Wiki
    fireEvent.click(screen.getByRole("button", { name: /打开完整 Wiki 档案/ }))
    expect(onOpenWiki).toHaveBeenCalledWith(NODES[0])

    // 节点不在 timelineNodes 中 -> 防剧透守卫阻断
    onOpenWiki.mockClear()
    rerender(
      <GraphCanvasStage
        {...makeStageProps({
          displayMode: "graph",
          inspectorNode: NODES[1],
          timelineNodes: [NODES[0]],
          onOpenNodeFileAndSwitchWiki: onOpenWiki,
        })}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: /打开完整 Wiki 档案/ }))
    expect(onOpenWiki).not.toHaveBeenCalled()

    // useTopWorkbenchChrome=true 隐藏独立 Inspector 与 Search
    rerender(
      <GraphCanvasStage
        {...makeStageProps({
          displayMode: "graph",
          useTopWorkbenchChrome: true,
          inspectorNode: NODES[0],
          searchVisible: true,
          onLassoSelectNodes: vi.fn(),
        })}
      />,
    )
    expect(screen.queryByTestId("node-inspector-drawer")).toBeNull()
    expect(screen.queryByTestId("mock-node-search")).toBeNull()
  })
})

describe("GraphAlgoPanel — 聚类、PageRank、最短路径与结构信号全分支覆盖", () => {
  afterEach(() => {
    cleanup()
  })

  function makeAlgoProps(overrides: Partial<GraphAlgoPanelProps> = {}): GraphAlgoPanelProps {
    const pageRankResult: PageRankResult = {
      entries: new Map([
        ["n1", { nodeId: "n1", rawScore: 0.6, normalizedScore: 1, percent: 100, isHighImpact: true }],
        ["n2", { nodeId: "n2", rawScore: 0.3, normalizedScore: 0.5, percent: 50, isHighImpact: false }],
        ["ghost", { nodeId: "ghost", rawScore: 0.1, normalizedScore: 0.2, percent: 20, isHighImpact: false }],
      ]),
      ranked: [
        { nodeId: "n1", rawScore: 0.6, normalizedScore: 1, percent: 100, isHighImpact: true },
        { nodeId: "n2", rawScore: 0.3, normalizedScore: 0.5, percent: 50, isHighImpact: false },
        { nodeId: "ghost", rawScore: 0.1, normalizedScore: 0.2, percent: 20, isHighImpact: false },
      ],
    }
    const shortestPath: ShortestPathResult = {
      found: true,
      startId: "n1",
      endId: "n3",
      nodeIds: ["n1", "n2", "n3"],
      edgeKeys: ["n1->n2", "n3->n2"],
      hops: [
        { fromId: "n1", toId: "n2", relation: "APPEARS_IN", direction: "outgoing", edgeKey: "n1->n2" },
        { fromId: "n2", toId: "n3", relation: "CUSTOM_BOND", direction: "incoming", edgeKey: "n3->n2" },
        { fromId: "missing-a", toId: "missing-b", relation: "", direction: "outgoing", edgeKey: "missing-a->missing-b" },
      ],
    }
    const surprisingConns: SurprisingConnection[] = [
      { key: "n1-n3", source: NODES[0], target: NODES[2], score: 0.9, reasons: ["cross-community"] },
    ]
    const knowledgeGaps: KnowledgeGap[] = [
      {
        type: "isolated-node",
        title: "孤立角色缺口",
        description: "desc",
        nodeIds: ["n4"],
        suggestion: "connect",
      },
    ]
    return {
      nodes: NODES,
      communities: COMMUNITIES,
      louvainResolution: 1.0,
      hasCustomClustering: true,
      showBubbles: true,
      colorByCommunity: true,
      activeCommunityId: 0,
      pageRankResult,
      scaleByPageRank: true,
      pathStartId: "n1",
      pathEndId: "n3",
      shortestPath,
      surprisingConns,
      knowledgeGaps,
      onChangeResolution: vi.fn(),
      onComputeClustering: vi.fn(),
      onClearClustering: vi.fn(),
      onToggleShowBubbles: vi.fn(),
      onToggleColorByCommunity: vi.fn(),
      onSelectCommunityCluster: vi.fn(),
      onComputePageRank: vi.fn(),
      onClearPageRank: vi.fn(),
      onToggleScaleByPageRank: vi.fn(),
      onFocusNode: vi.fn(),
      onChangePathStart: vi.fn(),
      onChangePathEnd: vi.fn(),
      onComputeShortestPath: vi.fn(),
      onClearShortestPath: vi.fn(),
      onHighlightNodeIds: vi.fn(),
      ...overrides,
    }
  }

  it("完整驱动聚类、PageRank、路径逐跳点击、结构信号高亮与三张卡片折叠/展开", () => {
    const props = makeAlgoProps()
    const { rerender } = render(<GraphAlgoPanel {...props} />)

    // 聚类控件：滑块、开关、Compute/Clear、社区列表（含缺省 topNodes 回退）
    fireEvent.change(screen.getByTestId("graph-algo-resolution-slider"), { target: { value: "2.2" } })
    expect(props.onChangeResolution).toHaveBeenCalledWith(2.2)

    fireEvent.click(screen.getByTestId("graph-algo-show-bubbles-switch"))
    fireEvent.click(screen.getByTestId("graph-algo-color-community-switch"))
    fireEvent.click(screen.getByTestId("graph-algo-compute-clustering"))
    fireEvent.click(screen.getByTestId("graph-algo-clear-clustering"))
    fireEvent.click(screen.getByTestId("graph-algo-cluster-0"))
    fireEvent.click(screen.getByTestId("graph-algo-cluster-1"))

    expect(props.onToggleShowBubbles).toHaveBeenCalledTimes(1)
    expect(props.onToggleColorByCommunity).toHaveBeenCalledTimes(1)
    expect(props.onComputeClustering).toHaveBeenCalledTimes(1)
    expect(props.onClearClustering).toHaveBeenCalledTimes(1)
    expect(props.onSelectCommunityCluster).toHaveBeenCalledWith(0)
    expect(props.onSelectCommunityCluster).toHaveBeenCalledWith(1)

    // PageRank 控件与排行点击（ghost 不在 nodeMap 中应被跳过）
    fireEvent.click(screen.getByTestId("graph-algo-scale-pagerank-switch"))
    fireEvent.click(screen.getByTestId("graph-algo-compute-pagerank"))
    fireEvent.click(screen.getByTestId("graph-algo-clear-pagerank"))
    fireEvent.click(screen.getByTestId("graph-algo-rank-n1"))
    expect(screen.queryByTestId("graph-algo-rank-ghost")).toBeNull()
    expect(props.onToggleScaleByPageRank).toHaveBeenCalledTimes(1)
    expect(props.onComputePageRank).toHaveBeenCalledTimes(1)
    expect(props.onClearPageRank).toHaveBeenCalledTimes(1)
    expect(props.onFocusNode).toHaveBeenCalledWith("n1")

    // 路径选择器、查找/清除与逐跳 from/to 点击（含 outgoing/incoming 与缺省 label 回退）
    fireEvent.change(screen.getByTestId("graph-path-start-select"), { target: { value: "n2" } })
    fireEvent.change(screen.getByTestId("graph-path-end-select"), { target: { value: "n1" } })
    fireEvent.click(screen.getByTestId("graph-path-find-btn"))
    fireEvent.click(screen.getByTestId("graph-path-clear-btn"))
    expect(props.onChangePathStart).toHaveBeenCalledWith("n2")
    expect(props.onChangePathEnd).toHaveBeenCalledWith("n1")
    expect(props.onComputeShortestPath).toHaveBeenCalledTimes(1)
    expect(props.onClearShortestPath).toHaveBeenCalledTimes(1)

    const pathResult = screen.getByTestId("graph-path-result")
    fireEvent.click(within(pathResult).getByRole("button", { name: "missing-a" }))
    fireEvent.click(within(pathResult).getByRole("button", { name: "missing-b" }))
    expect(props.onFocusNode).toHaveBeenCalledWith("missing-a")
    expect(props.onFocusNode).toHaveBeenCalledWith("missing-b")

    // 结构信号：意外连接 & 知识缺口
    fireEvent.click(screen.getByRole("button", { name: /林渊 ↔ 黑曜阁/ }))
    expect(props.onHighlightNodeIds).toHaveBeenCalledWith(new Set(["n1", "n3"]))
    fireEvent.click(screen.getByRole("button", { name: "孤立角色缺口" }))
    expect(props.onHighlightNodeIds).toHaveBeenCalledWith(new Set(["n4"]))

    // 三张卡片折叠 -> ChevronRight 分支，再展开
    const clusterHeader = within(screen.getByTestId("graph-algo-clustering-card")).getAllByRole("button")[0]
    const prHeader = within(screen.getByTestId("graph-algo-pagerank-card")).getAllByRole("button")[0]
    const pathHeader = within(screen.getByTestId("graph-algo-path-card")).getAllByRole("button")[0]
    fireEvent.click(clusterHeader)
    fireEvent.click(prHeader)
    fireEvent.click(pathHeader)
    expect(clusterHeader.getAttribute("aria-expanded")).toBe("false")
    expect(prHeader.getAttribute("aria-expanded")).toBe("false")
    expect(pathHeader.getAttribute("aria-expanded")).toBe("false")
    fireEvent.click(clusterHeader)
    fireEvent.click(prHeader)
    fireEvent.click(pathHeader)

    // 空社区、空 PageRank、未找到路径、空结构信号、禁用开关分支
    rerender(
      <GraphAlgoPanel
        {...makeAlgoProps({
          communities: [],
          hasCustomClustering: false,
          showBubbles: false,
          colorByCommunity: false,
          activeCommunityId: null,
          pageRankResult: null,
          scaleByPageRank: false,
          pathStartId: "n1",
          pathEndId: "n1",
          shortestPath: { found: false, startId: "n1", endId: "n4", nodeIds: [], edgeKeys: [], hops: [] },
          surprisingConns: [],
          knowledgeGaps: [],
        })}
      />,
    )
    expect((screen.getByTestId("graph-algo-clear-clustering") as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId("graph-algo-clear-pagerank") as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId("graph-path-find-btn") as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId("graph-path-result").textContent).toContain("graph.nmem.pathNotFound")
  })
})

describe("NodeInspectorDrawer — 嵌入态、操作网格、剪贴板成功/拒绝/抛错、社区与缺省回退", () => {
  const originalClipboard = navigator.clipboard

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      writable: true,
      value: originalClipboard,
    })
  })

  it("覆盖 embedded 态（不监听 Escape）、高影响力徽章、社区点击、ActionGrid 全部按钮与剪贴板定时/异常路径", async () => {
    const onClose = vi.fn()
    const onSelectNode = vi.fn()
    const onSelectCommunity = vi.fn()
    const onExpandNeighbors = vi.fn()
    const onConnectNode = vi.fn()
    const onFindPathFromNode = vi.fn()
    const onHideNode = vi.fn()
    const onOpenWiki = vi.fn()

    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      writable: true,
      value: { writeText },
    })

    const { rerender, unmount } = render(
      <NodeInspectorDrawer
        node={NODES[0]}
        nodes={NODES}
        edges={EDGES}
        nodeTypeLabels={TYPE_LABELS}
        visibleNodeIds={new Set(["n1", "n2"])}
        embedded
        isDarkTheme
        communityInfo={COMMUNITIES[0]}
        pageRank={{ nodeId: "n1", rawScore: 0.7, normalizedScore: 1, percent: 100, isHighImpact: true }}
        onSelectNode={onSelectNode}
        onOpenWiki={onOpenWiki}
        onClose={onClose}
        onSelectCommunity={onSelectCommunity}
        onExpandNeighbors={onExpandNeighbors}
        onConnectNode={onConnectNode}
        onFindPathFromNode={onFindPathFromNode}
        onHideNode={onHideNode}
      />,
    )

    // embedded=true 不响应 Escape
    fireEvent.keyDown(document, { key: "Escape" })
    expect(onClose).not.toHaveBeenCalled()

    // 高影响力与社区按钮点击
    expect(screen.getByText("graph.nmem.highImpact")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: /林渊/ }))
    expect(onSelectCommunity).toHaveBeenCalledWith(0)

    // ActionGrid 4 个业务按钮
    fireEvent.click(screen.getByTestId("inspector-expand-btn"))
    fireEvent.click(screen.getByTestId("inspector-connect-btn"))
    fireEvent.click(screen.getByTestId("inspector-path-btn"))
    fireEvent.click(screen.getByLabelText("graph.hideThisNode"))
    expect(onExpandNeighbors).toHaveBeenCalledWith("n1")
    expect(onConnectNode).toHaveBeenCalledTimes(1)
    expect(onFindPathFromNode).toHaveBeenCalledWith("n1")
    expect(onHideNode).toHaveBeenCalledWith("n1")

    // 复制按钮：连续点击覆盖旧定时器清除 + 1500ms 后复位
    vi.useFakeTimers()
    const copyBtn = screen.getByLabelText("graph.nmem.copyLabel")
    fireEvent.click(copyBtn)
    fireEvent.click(copyBtn)
    expect(writeText).toHaveBeenCalledWith("林渊")
    act(() => {
      vi.advanceTimersByTime(1500)
    })
    vi.useRealTimers()

    // 剪贴板 Promise 拒绝分支
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      writable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error("clip rejected")) },
    })
    fireEvent.click(copyBtn)
    await waitFor(() =>
      expect(stageMocks.loggerWarn).toHaveBeenCalledWith(
        "NodeInspectorDrawer",
        "clipboard writeText rejected",
        expect.anything(),
      ),
    )

    // 剪贴板同步抛错分支
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      writable: true,
      value: {
        writeText: () => {
          throw new Error("clip sync boom")
        },
      },
    })
    fireEvent.click(copyBtn)
    expect(stageMocks.loggerWarn).toHaveBeenCalledWith(
      "NodeInspectorDrawer",
      "clipboard writeText failed",
      expect.anything(),
    )

    // 关系分组：对端缺失节点回退（ghost-out / ghost-in）与过滤提示
    const filteredBadges = screen.getAllByTestId("inspector-relation-filtered")
    expect(filteredBadges.length).toBeGreaterThanOrEqual(2)
    fireEvent.click(screen.getByRole("button", { name: /ghost-out/ }))
    expect(onSelectNode).toHaveBeenCalledWith("ghost-out")
    fireEvent.click(screen.getByRole("button", { name: /ghost-in/ }))
    expect(onSelectNode).toHaveBeenCalledWith("ghost-in")

    // 非嵌入模式 + 空类型/无路径/无关系/无 onSelectCommunity + Escape 与非 Escape 键
    rerender(
      <NodeInspectorDrawer
        node={NODES[3]}
        nodes={NODES}
        edges={EDGES}
        embedded={false}
        communityInfo={null}
        pageRank={{ nodeId: "n4", rawScore: 0.1, normalizedScore: 0.2, percent: 20, isHighImpact: false }}
        onSelectNode={onSelectNode}
        onClose={onClose}
      />,
    )
    expect(screen.getByTestId("inspector-node-type").textContent).toBe("未知类型")
    expect(screen.getByText("暂无直接关联")).toBeTruthy()
    fireEvent.keyDown(document, { key: "Enter" })
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.keyDown(document, { key: "Escape" })
    expect(onClose).toHaveBeenCalledTimes(1)

    // 卸载定时器清理（开启定时器后立即卸载）
    rerender(
      <NodeInspectorDrawer
        node={NODES[0]}
        nodes={NODES}
        edges={[]}
        onSelectNode={onSelectNode}
        onClose={onClose}
        onExpandNeighbors={onExpandNeighbors}
      />,
    )
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      writable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    })
    fireEvent.click(screen.getByLabelText("graph.nmem.copyLabel"))
    unmount()

    // node=null 渲染空
    const { container } = render(
      <NodeInspectorDrawer node={null} nodes={NODES} edges={EDGES} onSelectNode={onSelectNode} onClose={onClose} />,
    )
    expect(container.firstChild).toBeNull()
  })
})

describe("graph-interactive-filter-panel — 纯函数派生、切换胶囊与完整筛选工作台交互", () => {
  afterEach(() => {
    cleanup()
  })

  it("deriveGraphFilterComposition / countInteractiveFilters / selectVisibleRelationChips 覆盖全部边界分支", () => {
    // 1. deriveGraphFilterComposition
    const comp = deriveGraphFilterComposition({
      typeCounts: { character: 2, organization: 2, "": 1, custom: 1, zero: 0, neg: -1 },
      nodeTypeLabels: { character: "角色", other: "兜底其他" },
      edges: [
        { source: "a", target: "b", relation: "APPEARS_IN", weight: 1 },
        { source: "a", target: "c", relation: "APPEARS_IN", weight: 1 },
        { source: "b", target: "c", relation: "CUSTOM_REL", weight: 1 },
        { source: "c", target: "d", relation: "   ", weight: 1 },
        { source: "d", target: "a", weight: 1 },
      ],
      unlabeledRelationLabel: "未标注",
    })
    expect(comp.maxTypeCount).toBe(2)
    expect(comp.nodeTypes.some((item) => item.type === "zero")).toBe(false)
    expect(comp.nodeTypes.find((item) => item.type === "")?.label).toBe("兜底其他")
    expect(comp.nodeTypes.find((item) => item.type === "custom")?.color).toBe("#8c7a6b")
    expect(comp.relations.find((r) => r.key === UNLABELED_GRAPH_RELATION_KEY)?.count).toBe(2)

    const emptyComp = deriveGraphFilterComposition({
      typeCounts: { "": 1 },
      nodeTypeLabels: {},
      edges: [],
      unlabeledRelationLabel: "未标注",
    })
    expect(emptyComp.nodeTypes[0]?.label).toBe("other")
    expect(emptyComp.relations).toEqual([])

    const emptyAll = deriveGraphFilterComposition({
      typeCounts: {},
      nodeTypeLabels: {},
      edges: [],
      unlabeledRelationLabel: "未标注",
      unlabeledNodeTypeLabel: "自定义其他",
    })
    expect(emptyAll.maxTypeCount).toBe(1)

    // 2. countInteractiveFilters
    const base: GraphFilterState = { ...DEFAULT_GRAPH_FILTERS }
    expect(countInteractiveFilters(base)).toBe(0)
    const rich: GraphFilterState = {
      hiddenTypes: new Set(["character", "location"]),
      hiddenNodeIds: new Set(["n1"]),
      hiddenRelations: new Set(["HOSTILE"]),
      hideStructural: true,
      hideIsolated: true,
      maxLinks: 10,
      minLinks: 3,
    }
    expect(countInteractiveFilters(rich, { modeControlsIsolated: false })).toBe(7)
    expect(countInteractiveFilters(rich, { modeControlsIsolated: true })).toBe(6)

    // 3. selectVisibleRelationChips
    const rels: GraphRelationCompositionItem[] = Array.from({ length: 15 }, (_, i) => ({
      key: `R${i}`,
      label: `关系${i}`,
      count: 15 - i,
      ratio: 0.1,
    }))
    expect(selectVisibleRelationChips(rels, undefined, true, 12)).toEqual({
      visible: rels,
      hiddenOverflowCount: 0,
    })
    expect(selectVisibleRelationChips(rels.slice(0, 5), undefined, false, 12)).toEqual({
      visible: rels.slice(0, 5),
      hiddenOverflowCount: 0,
    })
    const noHidden = selectVisibleRelationChips(rels, undefined, false, 12)
    expect(noHidden.visible).toHaveLength(12)
    expect(noHidden.hiddenOverflowCount).toBe(3)

    // 激活隐藏数 < limit：将末尾隐藏关系浮出
    const partialHidden = selectVisibleRelationChips(rels, new Set(["R13", "R14"]), false, 12)
    expect(partialHidden.visible).toHaveLength(12)
    expect(partialHidden.visible.some((r) => r.key === "R14")).toBe(true)
    expect(partialHidden.hiddenOverflowCount).toBe(3)

    // 激活隐藏数 >= limit：展示全部已隐藏关系
    const manyHidden = new Set(rels.slice(0, 13).map((r) => r.key))
    const overflowHidden = selectVisibleRelationChips(rels, manyHidden, false, 12)
    expect(overflowHidden.visible).toHaveLength(13)
    expect(overflowHidden.hiddenOverflowCount).toBe(2)
  })

  it("GraphFilterCanvasTogglePill 覆盖 searchVisible、徽标显示与点击回调", () => {
    const onOpen = vi.fn()
    const { rerender } = render(
      <GraphFilterCanvasTogglePill
        searchVisible={false}
        filters={DEFAULT_GRAPH_FILTERS}
        displayNodeCount={10}
        displayEdgeCount={20}
        onOpen={onOpen}
      />,
    )
    const pill = screen.getByTestId("graph-filter-canvas-toggle")
    expect(pill.className).toContain("top-3")
    expect(screen.queryByTestId("graph-filter-active-badge")).toBeNull()
    fireEvent.click(pill)
    expect(onOpen).toHaveBeenCalledTimes(1)

    rerender(
      <GraphFilterCanvasTogglePill
        searchVisible
        filters={{ ...DEFAULT_GRAPH_FILTERS, hiddenTypes: new Set(["character"]), minLinks: 3 }}
        modeControlsIsolated
        displayNodeCount={5}
        displayEdgeCount={8}
        onOpen={onOpen}
      />,
    )
    expect(screen.getByTestId("graph-filter-canvas-toggle").className).toContain("top-14")
    expect(screen.getByTestId("graph-filter-active-badge").textContent).toBe("2")
  })

  it("GraphInteractiveFilterPanel 完整交互：密度档位、快捷复选框、布局预设、类型复选/仅看/全显、关系芯片/展开、上限输入与隐藏节点恢复", () => {
    const onResetFilters = vi.fn()
    const onChangeLayoutPreset = vi.fn()
    const onClose = vi.fn()

    // 14 种关系以触发 >12 折叠与展开切换
    const manyRelEdges: GraphEdge[] = Array.from({ length: 14 }, (_, i) => ({
      source: "n1",
      target: "n2",
      relation: `REL_${i}`,
      weight: 1,
    }))
    // 含重复 node id 覆盖 buildNodeByIdMap 去重分支
    const dupNodes: GraphNode[] = [...NODES, { ...NODES[0] }]

    function FilterPanelHarness({
      initialFilters = {
        ...DEFAULT_GRAPH_FILTERS,
        hiddenNodeIds: new Set(["n2", "ghost-hidden"]),
      },
      modeControlsStructural = false,
      modeControlsIsolated = false,
      searchVisible = true,
      withClose = true,
      omittedEdgeCount = 2,
      useEdges = manyRelEdges,
      useNodes = dupNodes,
      useTypeCounts = { character: 2, organization: 1, "": 1 },
    }: {
      initialFilters?: GraphFilterState
      modeControlsStructural?: boolean
      modeControlsIsolated?: boolean
      searchVisible?: boolean
      withClose?: boolean
      omittedEdgeCount?: number
      useEdges?: GraphEdge[]
      useNodes?: GraphNode[]
      useTypeCounts?: Record<string, number>
    }) {
      const [filters, setFilters] = useState<GraphFilterState>(initialFilters)
      const [layoutPreset, setLayoutPreset] = useState<GraphLayoutPresetKey>("community")
      return (
        <GraphInteractiveFilterPanel
          searchVisible={searchVisible}
          graphMode="overview"
          modeControlsStructural={modeControlsStructural}
          modeControlsIsolated={modeControlsIsolated}
          filters={filters}
          effectiveFilters={filters}
          layoutPreset={layoutPreset}
          nodeTypeLabels={TYPE_LABELS}
          typeCounts={useTypeCounts}
          nodes={useNodes}
          edges={useEdges}
          displayNodeCount={useNodes.length > 0 ? 2 : 0}
          displayEdgeCount={useEdges.length > 0 ? 4 : 0}
          totalEdgeCount={useEdges.length}
          omittedEdgeCount={omittedEdgeCount}
          onResetFilters={onResetFilters}
          onChangeFilters={setFilters}
          onChangeLayoutPreset={(p) => {
            setLayoutPreset(p)
            onChangeLayoutPreset(p)
          }}
          onClose={withClose ? onClose : undefined}
        />
      )
    }

    render(<FilterPanelHarness />)
    expect(screen.getByTestId("graph-interactive-filter-panel")).toBeTruthy()
    expect(screen.getByText("graph.focusOmitted")).toBeTruthy()

    // 关闭与重置按钮
    fireEvent.click(screen.getByTestId("graph-filter-close"))
    fireEvent.click(screen.getByRole("button", { name: "graph.reset" }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onResetFilters).toHaveBeenCalledTimes(1)

    // 密度档位切换（3 -> 5 -> all）
    fireEvent.click(screen.getByTestId("graph-density-3"))
    expect(screen.getByTestId("graph-density-3").getAttribute("aria-pressed")).toBe("true")
    fireEvent.click(screen.getByTestId("graph-density-5"))
    fireEvent.click(screen.getByTestId("graph-density-all"))
    expect(screen.getByTestId("graph-density-all").getAttribute("aria-pressed")).toBe("true")

    // 快捷复选框（hideStructural & hideIsolated）
    const checkboxes = screen.getAllByRole("checkbox")
    fireEvent.click(checkboxes[0])
    fireEvent.click(checkboxes[1])

    // 布局预设切换
    fireEvent.click(screen.getByTestId("layout-preset-compact"))
    expect(onChangeLayoutPreset).toHaveBeenCalledWith("compact")

    // 节点类型仅看（solo -> 再次 solo 恢复全部）+ 类型复选框取消/恢复 + 显示全部类型
    const soloChar = screen.getByTestId("graph-solo-type-character")
    fireEvent.click(soloChar)
    expect(screen.getByRole("button", { name: "graph.showAllTypes" })).toBeTruthy()
    // 再次点击同一 solo 恢复全部
    fireEvent.click(soloChar)
    expect(screen.queryByRole("button", { name: "graph.showAllTypes" })).toBeNull()

    // 复选框取消选中与重新选中 + 点击「显示全部类型」
    const typeSection = screen.getByTestId("graph-node-type-composition")
    const typeCheckboxes = within(typeSection).getAllByRole("checkbox")
    fireEvent.click(typeCheckboxes[0])
    expect(screen.getByRole("button", { name: "graph.showAllTypes" })).toBeTruthy()
    fireEvent.click(typeCheckboxes[0])
    fireEvent.click(typeCheckboxes[1])
    fireEvent.click(screen.getByRole("button", { name: "graph.showAllTypes" }))
    expect(screen.queryByRole("button", { name: "graph.showAllTypes" })).toBeNull()

    // 关系芯片：点击隐藏 -> 出现「显示全部关系」-> 再次点击恢复 -> 展开/折叠全部
    const chip0 = screen.getByTestId("graph-relation-chip-REL_0")
    fireEvent.click(chip0)
    expect(chip0.getAttribute("aria-pressed")).toBe("false")
    expect(screen.getByRole("button", { name: "graph.showAllRelations" })).toBeTruthy()
    // 再点一次恢复（唯一隐藏项移除后 hiddenRelations 归 undefined）
    fireEvent.click(chip0)
    expect(chip0.getAttribute("aria-pressed")).toBe("true")
    expect(screen.queryByRole("button", { name: "graph.showAllRelations" })).toBeNull()

    // 隐藏后再用「显示全部关系」按钮清空
    fireEvent.click(chip0)
    fireEvent.click(screen.getByRole("button", { name: "graph.showAllRelations" }))
    expect(screen.queryByRole("button", { name: "graph.showAllRelations" })).toBeNull()

    // 关系溢出展开与收起
    const expandBtn = screen.getByTestId("graph-relation-toggle-expand")
    expect(expandBtn.getAttribute("aria-expanded")).toBe("false")
    fireEvent.click(expandBtn)
    expect(expandBtn.getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByTestId("graph-relation-chip-REL_13")).toBeTruthy()
    fireEvent.click(expandBtn)
    expect(expandBtn.getAttribute("aria-expanded")).toBe("false")

    // 最大连接数输入：正数、负数钳位 0、清空归 undefined
    const maxInput = screen.getByPlaceholderText("graph.allPlaceholder") as HTMLInputElement
    fireEvent.change(maxInput, { target: { value: "6" } })
    expect(maxInput.value).toBe("6")
    fireEvent.change(maxInput, { target: { value: "-3" } })
    expect(maxInput.value).toBe("0")
    fireEvent.change(maxInput, { target: { value: "" } })
    expect(maxInput.value).toBe("")

    // 隐藏节点恢复（存在节点名与缺失节点 id 回退）
    expect(screen.getByTestId("graph-hidden-nodes-section")).toBeTruthy()
    fireEvent.click(screen.getByTestId("graph-restore-node-n2"))
    fireEvent.click(screen.getByTestId("graph-restore-node-ghost-hidden"))
    expect(screen.queryByTestId("graph-hidden-nodes-section")).toBeNull()

    cleanup()

    // 模式接管禁用态 + 单节点类型（隐藏仅看按钮）+ 无边/零总数 + 无 onClose
    render(
      <FilterPanelHarness
        initialFilters={DEFAULT_GRAPH_FILTERS}
        modeControlsStructural
        modeControlsIsolated
        searchVisible={false}
        withClose={false}
        omittedEdgeCount={0}
        useEdges={[]}
        useNodes={[]}
        useTypeCounts={{ character: 1 }}
      />,
    )
    expect(screen.getByTestId("graph-interactive-filter-panel").className).toContain("top-3")
    expect(screen.queryByTestId("graph-filter-close")).toBeNull()
    expect(screen.queryByTestId("graph-relation-filter-chips")).toBeNull()
    expect(screen.queryByTestId("graph-solo-type-character")).toBeNull()
    expect(screen.getAllByText(/novel\.graph\.modeControlHint/)).toHaveLength(2)
  })
})
