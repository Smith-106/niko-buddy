// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("./sigma-graph-views", () => ({
  COMMUNITY_COLORS: ["#3b82f6", "#ef4444"],
}))

import { GraphLegend, type GraphLegendProps } from "./graph-legend"

afterEach(cleanup)

function makeProps(overrides: Partial<GraphLegendProps> = {}): GraphLegendProps {
  return {
    colorMode: "type",
    displayMode: "graph",
    novelMode: true,
    nodeTypeLabels: { character: "角色", entity: "实体" },
    typeCounts: { character: 2, location: 1, entity: 3, concept: 1 },
    communities: [],
    displayNodes: [],
    highlightedNodes: new Set(),
    hiddenTypes: new Set(["location"]),
    orphanHighlight: false,
    orphanNodeIds: [],
    legendCollapsed: false,
    onToggleOrphan: vi.fn(),
    onShowAllTypes: vi.fn(),
    onToggleCollapsed: vi.fn(),
    onToggleType: vi.fn(),
    onSelectCommunity: vi.fn(),
    ...overrides,
  }
}

describe("GraphLegend novelMode 分组与标签回退覆盖", () => {
  it("渲染小说节点与基础节点分组，缺省 nodeTypeLabels 时回退到原始类型名并响应 hover/双击", () => {
    const onToggleType = vi.fn()
    render(<GraphLegend {...makeProps({ onToggleType })} />)

    expect(screen.getByText("角色")).toBeTruthy()
    expect(screen.getByText("location")).toBeTruthy()
    expect(screen.getByText("实体")).toBeTruthy()
    expect(screen.getByText("concept")).toBeTruthy()

    const charRow = screen.getByText("角色").parentElement!
    fireEvent.mouseEnter(charRow)
    expect(screen.getByText("角色").className).toContain("font-medium")
    fireEvent.mouseLeave(charRow)
    fireEvent.doubleClick(charRow)
    expect(onToggleType).toHaveBeenCalledWith("character")

    cleanup()
    const empty = render(<GraphLegend {...makeProps({ typeCounts: {} })} />)
    expect(empty.queryByText("角色")).toBeNull()
  })

  it("非 novelMode 下渲染可见节点类型并支持隐藏态样式与双击切换", () => {
    const onToggleType = vi.fn()
    render(
      <GraphLegend
        {...makeProps({
          novelMode: false,
          nodeTypeLabels: { entity: "实体", concept: "概念", source: "素材" },
          typeCounts: { entity: 2, concept: 1 },
          hiddenTypes: new Set(["concept"]),
          onToggleType,
        })}
      />,
    )

    expect(screen.getByText("实体")).toBeTruthy()
    expect(screen.getByText("概念")).toBeTruthy()
    expect(screen.queryByText("素材")).toBeNull()

    const conceptRow = screen.getByText("概念").parentElement!
    fireEvent.mouseEnter(conceptRow)
    expect(screen.getByText("概念").className).toContain("font-medium")
    fireEvent.mouseLeave(conceptRow)
    fireEvent.doubleClick(conceptRow)
    expect(onToggleType).toHaveBeenCalledWith("concept")
  })
})
