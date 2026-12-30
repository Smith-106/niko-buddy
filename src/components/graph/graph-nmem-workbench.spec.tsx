// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react"
import type { CommunityInfo, GraphEdge, GraphNode } from "@/lib/wiki-graph"
import { computePageRank, findShortestPath } from "@/lib/graph-algorithms"

const connectWriterMock = vi.hoisted(() => ({
  connectGraphNodesInWiki: vi.fn(),
}))

vi.mock("@/lib/graph-relation-writer", () => connectWriterMock)

import { GraphTopSearchBar, GraphFrostedCanvasBar } from "./graph-top-toolbar"
import { GraphRightWorkbench } from "./graph-right-workbench"
import { GraphHoverCardLive, createGraphHoverChannel } from "./graph-hover-card"

const NODES: GraphNode[] = [
  { id: "a", label: "林渊", path: "wiki/characters/a.md", type: "character", community: 0, linkCount: 5 },
  { id: "b", label: "苏晚", path: "wiki/characters/b.md", type: "character", community: 0, linkCount: 3 },
  { id: "c", label: "黑曜阁", path: "wiki/factions/c.md", type: "faction", community: 1, linkCount: 2 },
]

const EDGES: GraphEdge[] = [
  { source: "a", target: "b", relation: "COOPERATES", weight: 2 },
  { source: "b", target: "c", relation: "HOSTILE", weight: 1 },
]

const COMMUNITIES: CommunityInfo[] = [
  { id: 0, nodeCount: 2, cohesion: 0.9, topNodes: ["林渊", "苏晚"] },
  { id: 1, nodeCount: 1, cohesion: 1, topNodes: ["黑曜阁"] },
]

const TYPE_LABELS: Record<string, string> = {
  character: "人物",
  faction: "势力",
}

describe("nmem Knowledge Graph Workbench UI", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
  })

  it("renders GraphTopSearchBar with Depth 1-5 controls and Full/Focus toggle", () => {
    const onSelectDepth = vi.fn()
    const onEnableFocus = vi.fn()
    const onShowFullGraph = vi.fn()
    const onToggleRightPanel = vi.fn()

    render(
      <GraphTopSearchBar
        searchVisible
        timelineNodes={NODES}
        displayNodeCount={3}
        displayEdgeCount={2}
        totalNodeCount={3}
        totalEdgeCount={2}
        focusActive={false}
        focusDepth={1}
        rightPanelOpen
        onSearchSelectNode={vi.fn()}
        onSelectDepth={onSelectDepth}
        onEnableFocus={onEnableFocus}
        onShowFullGraph={onShowFullGraph}
        onToggleRightPanel={onToggleRightPanel}
      />,
    )

    expect(screen.getByTestId("graph-nmem-search-bar")).toBeTruthy()
    expect(screen.getByTestId("graph-focus-depth-5")).toBeTruthy()
    fireEvent.click(screen.getByTestId("graph-focus-depth-4"))
    expect(onEnableFocus).toHaveBeenCalledTimes(1)
    expect(onSelectDepth).toHaveBeenCalledWith(4)

    fireEvent.click(screen.getByTestId("graph-right-panel-toggle"))
    expect(onToggleRightPanel).toHaveBeenCalledTimes(1)
  })

  it("handles frosted canvas bar actions (bubbles, lasso, expand, step-back, clear path)", () => {
    const onStepBack = vi.fn()
    const onToggleBubbles = vi.fn()
    const onChangeInteractionMode = vi.fn()
    const onExpandSelectedNeighbors = vi.fn()
    const onClearPath = vi.fn()

    render(
      <GraphFrostedCanvasBar
        focusActive
        focusNode={NODES[0]}
        canStepBack
        selectedMultiCount={2}
        showBubbles={false}
        interactionMode="pointer"
        hasActivePath
        hasSelectedNode
        isFullscreen={false}
        onStepBack={onStepBack}
        onClearMultiSelect={vi.fn()}
        onClearPath={onClearPath}
        onToggleBubbles={onToggleBubbles}
        onChangeInteractionMode={onChangeInteractionMode}
        onExpandSelectedNeighbors={onExpandSelectedNeighbors}
        onRecenterCamera={vi.fn()}
        onToggleFullscreen={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId("graph-trail-back-btn"))
    fireEvent.click(screen.getByTestId("graph-toggle-bubbles-btn"))
    fireEvent.click(screen.getByTestId("graph-mode-lasso-btn"))
    fireEvent.click(screen.getByTestId("graph-expand-neighbors-btn"))
    fireEvent.click(screen.getByTestId("graph-clear-path-btn"))

    expect(onStepBack).toHaveBeenCalledTimes(1)
    expect(onToggleBubbles).toHaveBeenCalledTimes(1)
    expect(onChangeInteractionMode).toHaveBeenCalledWith("lasso")
    expect(onExpandSelectedNeighbors).toHaveBeenCalledTimes(1)
    expect(onClearPath).toHaveBeenCalledTimes(1)
  })

  it("runs Graph Algo controls (Louvain, PageRank, Shortest Path) inside GraphRightWorkbench", () => {
    const onComputeClustering = vi.fn()
    const onComputePageRank = vi.fn()
    const onComputeShortestPath = vi.fn()
    const onSelectCommunityCluster = vi.fn()
    const pr = computePageRank(NODES, EDGES)
    const path = findShortestPath(NODES, EDGES, "a", "c")

    render(
      <GraphRightWorkbench
        open
        activeTab="algo"
        projectPath="/book"
        inspectorNode={null}
        selectedNodeIds={[]}
        nodes={NODES}
        edges={EDGES}
        communities={COMMUNITIES}
        nodeTypeLabels={TYPE_LABELS}
        visibleNodeIds={new Set(["a", "b", "c"])}
        pageRankResult={pr}
        louvainResolution={1.2}
        hasCustomClustering
        showBubbles
        colorByCommunity
        activeCommunityId={null}
        scaleByPageRank
        pathStartId="a"
        pathEndId="c"
        shortestPath={path}
        surprisingConns={[]}
        knowledgeGaps={[]}
        connectModalOpen={false}
        onChangeTab={vi.fn()}
        onSelectNode={vi.fn()}
        onOpenWiki={vi.fn()}
        onCloseInspector={vi.fn()}
        onExpandNeighbors={vi.fn()}
        onOpenConnectModal={vi.fn()}
        onCloseConnectModal={vi.fn()}
        onConnectedRelation={vi.fn()}
        onFindPathFromNode={vi.fn()}
        onFindPathBetweenSelected={vi.fn()}
        onClearMultiSelect={vi.fn()}
        onSelectCommunityCluster={onSelectCommunityCluster}
        onChangeResolution={vi.fn()}
        onComputeClustering={onComputeClustering}
        onClearClustering={vi.fn()}
        onToggleShowBubbles={vi.fn()}
        onToggleColorByCommunity={vi.fn()}
        onComputePageRank={onComputePageRank}
        onClearPageRank={vi.fn()}
        onToggleScaleByPageRank={vi.fn()}
        onChangePathStart={vi.fn()}
        onChangePathEnd={vi.fn()}
        onComputeShortestPath={onComputeShortestPath}
        onClearShortestPath={vi.fn()}
        onHighlightNodeIds={vi.fn()}
        onHideNode={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId("graph-algo-advanced-toggle"))
    fireEvent.click(screen.getByTestId("graph-algo-compute-clustering"))
    fireEvent.click(screen.getByTestId("graph-algo-cluster-0"))
    fireEvent.click(screen.getByTestId("graph-algo-compute-pagerank"))
    fireEvent.click(screen.getByTestId("graph-path-find-btn"))

    expect(onComputeClustering).toHaveBeenCalledTimes(1)
    expect(onSelectCommunityCluster).toHaveBeenCalledWith(0)
    expect(onComputePageRank).toHaveBeenCalledTimes(1)
    expect(onComputeShortestPath).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("graph-path-result")).toBeTruthy()
  })

  it("renders multi-select shared neighbors and supports Connect Modal submission", async () => {
    const onFindPathBetweenSelected = vi.fn()
    const onConnectedRelation = vi.fn()
    connectWriterMock.connectGraphNodesInWiki.mockResolvedValue({
      path: "/book/wiki/characters/a.md",
      createdFile: false,
      alreadyExists: false,
      relationLine: "- [[黑曜阁]] — 合作",
    })

    const { rerender } = render(
      <GraphRightWorkbench
        open
        activeTab="inspection"
        projectPath="/book"
        inspectorNode={null}
        selectedNodeIds={["a", "c"]}
        nodes={NODES}
        edges={EDGES}
        communities={COMMUNITIES}
        nodeTypeLabels={TYPE_LABELS}
        visibleNodeIds={new Set(["a", "b", "c"])}
        pageRankResult={null}
        louvainResolution={1.0}
        hasCustomClustering={false}
        showBubbles={false}
        colorByCommunity={false}
        activeCommunityId={null}
        scaleByPageRank={false}
        pathStartId=""
        pathEndId=""
        shortestPath={null}
        surprisingConns={[]}
        knowledgeGaps={[]}
        connectModalOpen={false}
        onChangeTab={vi.fn()}
        onSelectNode={vi.fn()}
        onOpenWiki={vi.fn()}
        onCloseInspector={vi.fn()}
        onExpandNeighbors={vi.fn()}
        onOpenConnectModal={vi.fn()}
        onCloseConnectModal={vi.fn()}
        onConnectedRelation={onConnectedRelation}
        onFindPathFromNode={vi.fn()}
        onFindPathBetweenSelected={onFindPathBetweenSelected}
        onClearMultiSelect={vi.fn()}
        onSelectCommunityCluster={vi.fn()}
        onChangeResolution={vi.fn()}
        onComputeClustering={vi.fn()}
        onClearClustering={vi.fn()}
        onToggleShowBubbles={vi.fn()}
        onToggleColorByCommunity={vi.fn()}
        onComputePageRank={vi.fn()}
        onClearPageRank={vi.fn()}
        onToggleScaleByPageRank={vi.fn()}
        onChangePathStart={vi.fn()}
        onChangePathEnd={vi.fn()}
        onComputeShortestPath={vi.fn()}
        onClearShortestPath={vi.fn()}
        onHighlightNodeIds={vi.fn()}
        onHideNode={vi.fn()}
      />,
    )

    expect(screen.getByTestId("graph-multiselect-inspector")).toBeTruthy()
    expect(screen.getByText("苏晚")).toBeTruthy()
    fireEvent.click(screen.getByTestId("graph-multiselect-shortest-path-btn"))
    expect(onFindPathBetweenSelected).toHaveBeenCalledWith("a", "c")

    rerender(
      <GraphRightWorkbench
        open
        activeTab="inspection"
        projectPath="/book"
        inspectorNode={NODES[0]}
        selectedNodeIds={[]}
        nodes={NODES}
        edges={EDGES}
        communities={COMMUNITIES}
        nodeTypeLabels={TYPE_LABELS}
        visibleNodeIds={new Set(["a", "b", "c"])}
        pageRankResult={null}
        louvainResolution={1.0}
        hasCustomClustering={false}
        showBubbles={false}
        colorByCommunity={false}
        activeCommunityId={null}
        scaleByPageRank={false}
        pathStartId=""
        pathEndId=""
        shortestPath={null}
        surprisingConns={[]}
        knowledgeGaps={[]}
        connectModalOpen
        onChangeTab={vi.fn()}
        onSelectNode={vi.fn()}
        onOpenWiki={vi.fn()}
        onCloseInspector={vi.fn()}
        onExpandNeighbors={vi.fn()}
        onOpenConnectModal={vi.fn()}
        onCloseConnectModal={vi.fn()}
        onConnectedRelation={onConnectedRelation}
        onFindPathFromNode={vi.fn()}
        onFindPathBetweenSelected={onFindPathBetweenSelected}
        onClearMultiSelect={vi.fn()}
        onSelectCommunityCluster={vi.fn()}
        onChangeResolution={vi.fn()}
        onComputeClustering={vi.fn()}
        onClearClustering={vi.fn()}
        onToggleShowBubbles={vi.fn()}
        onToggleColorByCommunity={vi.fn()}
        onComputePageRank={vi.fn()}
        onClearPageRank={vi.fn()}
        onToggleScaleByPageRank={vi.fn()}
        onChangePathStart={vi.fn()}
        onChangePathEnd={vi.fn()}
        onComputeShortestPath={vi.fn()}
        onClearShortestPath={vi.fn()}
        onHighlightNodeIds={vi.fn()}
        onHideNode={vi.fn()}
      />,
    )

    expect(screen.getByTestId("graph-connect-modal").getAttribute("role")).toBe("region")
    fireEvent.click(screen.getByTestId("graph-connect-candidate-c"))
    fireEvent.change(screen.getByTestId("graph-connect-relation-select"), { target: { value: "ENEMY_OF" } })
    fireEvent.click(screen.getByTestId("graph-connect-submit-btn"))

    await waitFor(() => {
      expect(connectWriterMock.connectGraphNodesInWiki).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: "/book",
          sourceNode: NODES[0],
          targetNode: NODES[2],
          relation: "ENEMY_OF",
        }),
      )
      expect(onConnectedRelation).toHaveBeenCalledTimes(1)
    })
  })

  it("renders GraphHoverCardLive with PageRank High Impact and hop metadata", () => {
    const channel = createGraphHoverChannel()
    const customPageRank = {
      entries: new Map([
        ["a", { nodeId: "a", rawScore: 0.42, normalizedScore: 1, percent: 100, isHighImpact: true }],
      ]),
      ranked: [{ nodeId: "a", rawScore: 0.42, normalizedScore: 1, percent: 100, isHighImpact: true }],
    }
    const fiveEdges: GraphEdge[] = [
      ...EDGES,
      { source: "a", target: "c", relation: "COOPERATES", weight: 1 },
      { source: "c", target: "a", relation: "HOSTILE", weight: 1 },
      { source: "a", target: "b", relation: "RIVAL", weight: 1 },
      { source: "b", target: "a", relation: "ALLY", weight: 1 },
    ]
    render(
      <GraphHoverCardLive
        channel={channel}
        suppressed={false}
        displayNodes={NODES}
        allEdges={fiveEdges}
        nodeTypeLabels={TYPE_LABELS}
        communities={COMMUNITIES}
        pageRankResult={customPageRank}
        focusActive
        hopsMap={new Map([["a", 2]])}
      />,
    )
    act(() => {
      channel.emit("a")
    })
    const card = screen.getByTestId("graph-hover-card")
    expect(card).toBeTruthy()
    expect(card.getAttribute("role")).toBe("tooltip")
    expect(card.getAttribute("aria-live")).toBe("polite")
    expect(screen.getAllByText("林渊").length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText("100%")).toBeTruthy()
    expect(screen.getByText("5")).toBeTruthy()
  })

  it("dismisses GraphHoverCardLive on Escape, outside mousedown, and dismiss button click", () => {
    const channel = createGraphHoverChannel()
    render(
      <GraphHoverCardLive
        channel={channel}
        suppressed={false}
        displayNodes={NODES}
        allEdges={[...EDGES, { source: "a", target: "a", relation: "SELF", weight: 1 }]}
        nodeTypeLabels={TYPE_LABELS}
        communities={COMMUNITIES}
        pageRankResult={computePageRank(NODES, EDGES)}
        focusActive={false}
        hopsMap={new Map()}
      />,
    )
    act(() => {
      channel.emit("a")
    })
    const card = screen.getByTestId("graph-hover-card")
    expect(card).toBeTruthy()
    // 点击卡片内部不关闭
    fireEvent.mouseDown(card)
    expect(screen.getByTestId("graph-hover-card")).toBeTruthy()
    // Escape 关闭
    fireEvent.keyDown(window, { key: "Enter" })
    expect(screen.getByTestId("graph-hover-card")).toBeTruthy()
    fireEvent.keyDown(window, { key: "Escape" })
    expect(screen.queryByTestId("graph-hover-card")).toBeNull()

    // 再次唤出并通过点击空白关闭
    act(() => {
      channel.emit("b")
    })
    expect(screen.getByTestId("graph-hover-card")).toBeTruthy()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByTestId("graph-hover-card")).toBeNull()

    // 再次唤出并通过关闭按钮关闭
    act(() => {
      channel.emit("a")
    })
    fireEvent.click(screen.getByTestId("graph-hover-card-dismiss"))
    expect(screen.queryByTestId("graph-hover-card")).toBeNull()
  })

  it("handles unknown node type, missing community, null pageRank, zero hops, isolated node, and suppressed mode", () => {
    const channel = createGraphHoverChannel()
    const customNodes: GraphNode[] = [
      { id: "iso", label: "孤岛节点", type: "custom_unknown", community: 99, path: "wiki/iso.md", linkCount: 0 },
    ]
    const { rerender } = render(
      <GraphHoverCardLive
        channel={channel}
        suppressed={false}
        isDarkTheme
        displayNodes={customNodes}
        allEdges={[]}
        nodeTypeLabels={{}}
        communities={[]}
        pageRankResult={null}
        focusActive
        hopsMap={new Map([["iso", 0]])}
      />,
    )
    act(() => {
      channel.emit("missing-id")
    })
    expect(screen.queryByTestId("graph-hover-card")).toBeNull()

    act(() => {
      channel.emit("iso")
    })
    expect(screen.getByTestId("graph-hover-card")).toBeTruthy()
    expect(screen.getByText("custom_unknown")).toBeTruthy()
    expect(screen.getByText("0")).toBeTruthy()

    rerender(
      <GraphHoverCardLive
        channel={channel}
        suppressed
        isDarkTheme
        displayNodes={customNodes}
        allEdges={[]}
        nodeTypeLabels={{}}
        communities={[]}
        pageRankResult={null}
        focusActive
        hopsMap={new Map([["iso", 0]])}
      />,
    )
    expect(screen.queryByTestId("graph-hover-card")).toBeNull()
  })

  it("updates GraphHoverCardLive through isolated hoverChannel without parent rerenders", () => {
    const channel = createGraphHoverChannel()
    render(
      <GraphHoverCardLive
        channel={channel}
        suppressed={false}
        displayNodes={NODES}
        allEdges={EDGES}
        nodeTypeLabels={TYPE_LABELS}
        communities={COMMUNITIES}
        pageRankResult={computePageRank(NODES, EDGES)}
        focusActive
        hopsMap={new Map([["a", 0], ["b", 1]])}
      />,
    )
    expect(screen.queryByTestId("graph-hover-card")).toBeNull()
    act(() => {
      channel.emit("b")
    })
    expect(screen.getByTestId("graph-hover-card")).toBeTruthy()
    expect(screen.getByText("苏晚")).toBeTruthy()
    act(() => {
      channel.emit(null)
    })
    expect(screen.queryByTestId("graph-hover-card")).toBeNull()
  })
})
