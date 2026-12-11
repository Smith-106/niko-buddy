// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { CommunityInfo, GraphEdge, GraphNode } from "@/lib/wiki-graph"
import { GraphRightWorkbench, type GraphRightTab } from "./graph-right-workbench"

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}))

const NODES: GraphNode[] = [
  { id: "a", label: "陈砚", path: "/book/wiki/characters/a.md", type: "character", community: 0, linkCount: 5 },
  { id: "b", label: "苏晚", path: "/book/wiki/characters/b.md", type: "character", community: 0, linkCount: 3 },
]
const EDGES: GraphEdge[] = [{ source: "a", target: "b", relation: "COOPERATES", weight: 2 }]
const COMMUNITIES: CommunityInfo[] = [{ id: 0, nodeCount: 2, cohesion: 0.9, topNodes: ["陈砚", "苏晚"] }]

function WorkbenchHarness({
  initialOpen = true,
  initialTab = "algo",
}: {
  initialOpen?: boolean
  initialTab?: GraphRightTab
}) {
  const [open, setOpen] = useState(initialOpen)
  const [activeTab, setActiveTab] = useState<GraphRightTab>(initialTab)
  return (
    <div>
      <button type="button" data-testid="toggle-open" onClick={() => setOpen((v) => !v)}>
        toggle
      </button>
      <GraphRightWorkbench
        open={open}
        activeTab={activeTab}
        projectPath="/book"
        inspectorNode={null}
        selectedNodeIds={[]}
        nodes={NODES}
        edges={EDGES}
        communities={COMMUNITIES}
        nodeTypeLabels={{ character: "角色" }}
        visibleNodeIds={new Set(["a", "b"])}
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
        onChangeTab={setActiveTab}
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
      />
    </div>
  )
}

describe("GraphRightWorkbench — DISC-015 WAI-ARIA Tabs", () => {
  afterEach(() => {
    cleanup()
  })

  it("提供 tablist/tabpanel 确定性关联、roving tabIndex 与 ArrowLeft/ArrowRight/Home/End 键盘导航", () => {
    render(<WorkbenchHarness initialOpen initialTab="algo" />)

    const tablist = screen.getByRole("tablist")
    expect(tablist.getAttribute("aria-orientation")).toBe("horizontal")
    expect(tablist.getAttribute("aria-label")).toBe("graph.nmem.workbenchTabsAria")

    const algoTab = screen.getByTestId("graph-tab-algo")
    const inspectionTab = screen.getByTestId("graph-tab-inspection")
    const algoPanel = screen.getByRole("tabpanel")

    expect(algoTab.id).toBeTruthy()
    expect(algoTab.getAttribute("aria-selected")).toBe("true")
    expect(algoTab.getAttribute("tabindex")).toBe("0")
    expect(algoTab.getAttribute("aria-controls")).toBe(algoPanel.id)
    expect(algoPanel.getAttribute("aria-labelledby")).toBe(algoTab.id)

    expect(inspectionTab.getAttribute("aria-selected")).toBe("false")
    expect(inspectionTab.getAttribute("tabindex")).toBe("-1")
    expect(inspectionTab.getAttribute("aria-controls")).toBeNull()

    // ArrowRight -> inspection
    algoTab.focus()
    fireEvent.keyDown(algoTab, { key: "ArrowRight" })
    expect(document.activeElement).toBe(inspectionTab)
    expect(inspectionTab.getAttribute("aria-selected")).toBe("true")
    expect(inspectionTab.getAttribute("tabindex")).toBe("0")
    expect(algoTab.getAttribute("tabindex")).toBe("-1")
    const inspectionPanel = screen.getByRole("tabpanel")
    expect(inspectionTab.getAttribute("aria-controls")).toBe(inspectionPanel.id)
    expect(inspectionPanel.getAttribute("aria-labelledby")).toBe(inspectionTab.id)
    expect(screen.getByTestId("graph-inspection-empty")).toBeTruthy()

    // ArrowLeft -> algo
    fireEvent.keyDown(inspectionTab, { key: "ArrowLeft" })
    expect(document.activeElement).toBe(algoTab)
    expect(algoTab.getAttribute("aria-selected")).toBe("true")
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(algoTab.id)

    // End -> inspection, Home -> algo
    fireEvent.keyDown(algoTab, { key: "End" })
    expect(document.activeElement).toBe(inspectionTab)
    expect(inspectionTab.getAttribute("aria-selected")).toBe("true")

    fireEvent.keyDown(inspectionTab, { key: "Home" })
    expect(document.activeElement).toBe(algoTab)
    expect(algoTab.getAttribute("aria-selected")).toBe("true")
  })

  it("open 从 false 切换为 true 时正常挂载且不触发 Hook 顺序异常", () => {
    render(<WorkbenchHarness initialOpen={false} initialTab="algo" />)
    expect(screen.queryByTestId("graph-right-workbench")).toBeNull()

    fireEvent.click(screen.getByTestId("toggle-open"))
    expect(screen.getByTestId("graph-right-workbench")).toBeTruthy()
    expect(screen.getByRole("tabpanel")).toBeTruthy()
  })
})
