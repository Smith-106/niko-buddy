// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { GraphInsightsPanel } from "./graph-insights-panel"
import type { KnowledgeGap, SurprisingConnection } from "@/lib/graph-insights"
import type { GraphNode } from "@/lib/wiki-graph"

afterEach(() => {
  cleanup()
})

function makeNode(id: string, label: string): GraphNode {
  return {
    id,
    label,
    type: "character",
    path: `wiki/${id}.md`,
    linkCount: 2,
    community: 0,
  }
}

describe("GraphInsightsPanel", () => {
  const connActive: SurprisingConnection = {
    source: makeNode("n1", "沈砚"),
    target: makeNode("n2", "陆离"),
    score: 0.92,
    reasons: ["共同出处", "同社区桥梁"],
    key: "n1::n2",
  }
  const connDismissed: SurprisingConnection = {
    source: makeNode("n3", "顾青"),
    target: makeNode("n4", "苏晴"),
    score: 0.81,
    reasons: ["隐藏线索"],
    key: "n3::n4",
  }
  const gapActive: KnowledgeGap = {
    type: "isolated-node",
    title: "孤立设定节点",
    description: "未建立双向链接",
    nodeIds: ["n1", "n2"],
    suggestion: "补充与主线角色的关联",
  }
  const gapInactive: KnowledgeGap = {
    type: "bridge-node",
    title: "脆弱桥接点",
    description: "仅单线连接两个阵营",
    nodeIds: ["n5"],
    suggestion: "增加交叉事件",
  }

  it("过滤已忽略洞察，支持关闭、忽略连接与切换高亮状态（含知识缺口）", () => {
    const onClose = vi.fn()
    const onDismissConnection = vi.fn()
    const onHighlightNodes = vi.fn()

    render(
      <GraphInsightsPanel
        surprisingConns={[connActive, connDismissed]}
        knowledgeGaps={[gapActive, gapInactive]}
        dismissedInsights={new Set(["n3::n4"])}
        highlightedNodes={new Set(["n1", "n2"])}
        onClose={onClose}
        onDismissConnection={onDismissConnection}
        onHighlightNodes={onHighlightNodes}
      />,
    )

    // 已忽略连接不渲染
    expect(screen.queryByText(/顾青/)).toBeNull()
    expect(screen.getByText(/沈砚 ↔ 陆离/)).toBeTruthy()
    expect(screen.getByText("共同出处")).toBeTruthy()

    // 关闭面板 + 忽略激活连接（两个按钮均带 dismissInsight aria-label）
    const dismissButtons = screen.getAllByRole("button", { name: /忽略|关闭|dismiss/i })
    expect(dismissButtons.length).toBeGreaterThanOrEqual(2)
    fireEvent.click(dismissButtons[0])
    expect(onClose).toHaveBeenCalledTimes(1)

    fireEvent.click(dismissButtons[1])
    expect(onDismissConnection).toHaveBeenCalledWith("n1::n2", true)

    // 点击已高亮连接 -> 清空高亮
    fireEvent.click(screen.getByText(/沈砚 ↔ 陆离/))
    expect(onHighlightNodes).toHaveBeenLastCalledWith(new Set())

    // 点击已高亮缺口 -> 清空高亮；点击未高亮缺口 -> 选中其 nodeIds
    fireEvent.click(screen.getByText("孤立设定节点"))
    expect(onHighlightNodes).toHaveBeenLastCalledWith(new Set())

    fireEvent.click(screen.getByText("脆弱桥接点"))
    expect(onHighlightNodes).toHaveBeenLastCalledWith(new Set(["n5"]))
  })

  it("未高亮连接点击后选中对应节点集合", () => {
    const onHighlightNodes = vi.fn()
    render(
      <GraphInsightsPanel
        surprisingConns={[connActive]}
        knowledgeGaps={[]}
        dismissedInsights={new Set()}
        highlightedNodes={new Set()}
        onClose={vi.fn()}
        onDismissConnection={vi.fn()}
        onHighlightNodes={onHighlightNodes}
      />,
    )
    fireEvent.click(screen.getByText(/沈砚 ↔ 陆离/))
    expect(onHighlightNodes).toHaveBeenCalledWith(new Set(["n1", "n2"]))
  })
})
