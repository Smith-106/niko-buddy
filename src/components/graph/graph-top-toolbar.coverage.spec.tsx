// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import type { GraphNode } from "@/lib/wiki-graph"
import { GraphFrostedCanvasBar, GraphTopSearchBar } from "./graph-top-toolbar"

vi.mock("./graph-node-search", () => ({
  GraphNodeSearch: () => <div data-testid="mock-graph-node-search" />,
}))

const NODE: GraphNode = {
  id: "n1",
  label: "林凡",
  type: "character",
  path: "/wiki/n1.md",
  linkCount: 3,
  community: 0,
}

describe("graph-top-toolbar coverage", () => {
  it("covers GraphTopSearchBar searchVisible, focusActive, depth buttons, and rightPanelOpen toggles", () => {
    const onEnableFocus = vi.fn()
    const onSelectDepth = vi.fn()
    const onShowFullGraph = vi.fn()
    const onToggleRightPanel = vi.fn()

    const { rerender } = render(
      <GraphTopSearchBar
        searchVisible={false}
        timelineNodes={[]}
        displayNodeCount={0}
        displayEdgeCount={0}
        totalNodeCount={0}
        totalEdgeCount={0}
        focusActive={false}
        focusDepth={1}
        rightPanelOpen={false}
        onSearchSelectNode={vi.fn()}
        onSelectDepth={onSelectDepth}
        onEnableFocus={onEnableFocus}
        onShowFullGraph={onShowFullGraph}
        onToggleRightPanel={onToggleRightPanel}
      />,
    )
    expect(screen.queryByTestId("graph-depth-selector")).toBeNull()

    rerender(
      <GraphTopSearchBar
        searchVisible={true}
        timelineNodes={[NODE]}
        displayNodeCount={1}
        displayEdgeCount={0}
        totalNodeCount={1}
        totalEdgeCount={0}
        focusActive={false}
        focusDepth={1}
        rightPanelOpen={false}
        onSearchSelectNode={vi.fn()}
        onSelectDepth={onSelectDepth}
        onEnableFocus={onEnableFocus}
        onShowFullGraph={onShowFullGraph}
        onToggleRightPanel={onToggleRightPanel}
      />,
    )
    fireEvent.click(screen.getByTestId("graph-focus-depth-3"))
    expect(onEnableFocus).toHaveBeenCalledTimes(1)
    expect(onSelectDepth).toHaveBeenCalledWith(3)
    fireEvent.click(screen.getByTestId("graph-show-full-btn"))
    expect(onEnableFocus).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByTestId("graph-right-panel-toggle"))
    expect(onToggleRightPanel).toHaveBeenCalledTimes(1)

    rerender(
      <GraphTopSearchBar
        searchVisible={true}
        timelineNodes={[NODE]}
        displayNodeCount={1}
        displayEdgeCount={0}
        totalNodeCount={1}
        totalEdgeCount={0}
        focusActive={true}
        focusDepth={2}
        rightPanelOpen={true}
        onSearchSelectNode={vi.fn()}
        onSelectDepth={onSelectDepth}
        onEnableFocus={onEnableFocus}
        onShowFullGraph={onShowFullGraph}
        onToggleRightPanel={onToggleRightPanel}
      />,
    )
    fireEvent.click(screen.getByTestId("graph-focus-depth-1"))
    expect(onSelectDepth).toHaveBeenCalledWith(1)
    fireEvent.click(screen.getByTestId("graph-show-full-btn"))
    expect(onShowFullGraph).toHaveBeenCalledTimes(1)
  })

  it("covers GraphFrostedCanvasBar all modes, badges, lasso/pointer toggle, and fullscreen toggle", () => {
    const onChangeInteractionMode = vi.fn()
    const onStepBack = vi.fn()
    const onClearMultiSelect = vi.fn()
    const onClearPath = vi.fn()
    const onToggleBubbles = vi.fn()
    const onExpandSelectedNeighbors = vi.fn()
    const onRecenterCamera = vi.fn()
    const onToggleFullscreen = vi.fn()

    const { rerender } = render(
      <GraphFrostedCanvasBar
        focusActive={true}
        focusNode={NODE}
        canStepBack={true}
        selectedMultiCount={3}
        showBubbles={true}
        interactionMode="lasso"
        hasActivePath={true}
        hasSelectedNode={true}
        isFullscreen={true}
        onStepBack={onStepBack}
        onClearMultiSelect={onClearMultiSelect}
        onClearPath={onClearPath}
        onToggleBubbles={onToggleBubbles}
        onChangeInteractionMode={onChangeInteractionMode}
        onExpandSelectedNeighbors={onExpandSelectedNeighbors}
        onRecenterCamera={onRecenterCamera}
        onToggleFullscreen={onToggleFullscreen}
      />,
    )
    fireEvent.click(screen.getByTestId("graph-trail-back-btn"))
    expect(onStepBack).toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("graph-clear-path-btn"))
    expect(onClearPath).toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("graph-mode-lasso-btn"))
    expect(onChangeInteractionMode).toHaveBeenCalledWith("pointer")
    fireEvent.click(screen.getByTestId("graph-mode-pointer-btn"))
    expect(onChangeInteractionMode).toHaveBeenCalledWith("pointer")
    fireEvent.click(screen.getByTestId("graph-toggle-bubbles-btn"))
    expect(onToggleBubbles).toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("graph-expand-neighbors-btn"))
    expect(onExpandSelectedNeighbors).toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("graph-recenter-btn"))
    expect(onRecenterCamera).toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("graph-fullscreen-btn"))
    expect(onToggleFullscreen).toHaveBeenCalled()

    rerender(
      <GraphFrostedCanvasBar
        focusActive={false}
        focusNode={null}
        canStepBack={false}
        selectedMultiCount={0}
        showBubbles={false}
        interactionMode="pointer"
        hasActivePath={false}
        hasSelectedNode={false}
        isFullscreen={false}
        onStepBack={onStepBack}
        onClearMultiSelect={onClearMultiSelect}
        onClearPath={onClearPath}
        onToggleBubbles={onToggleBubbles}
        onChangeInteractionMode={onChangeInteractionMode}
        onExpandSelectedNeighbors={onExpandSelectedNeighbors}
        onRecenterCamera={onRecenterCamera}
        onToggleFullscreen={onToggleFullscreen}
      />,
    )
    fireEvent.click(screen.getByTestId("graph-mode-lasso-btn"))
    expect(onChangeInteractionMode).toHaveBeenCalledWith("lasso")
  })
})
