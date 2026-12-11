// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 伏笔剧情树 ReactFlow 画布专项回归测试：
 * - REV2-037：fitViewOptions / proOptions / onNodeClick 引用稳定，切换选中项时不重建未改动节点
 * - REV2-047：单分支超过 MAX_LEAVES_PER_BRANCH_CANVAS (18) 时必含选中项并渲染 +N 溢出徽章与溢出节点
 * - REV2-048：groupBy、展开分支集、里程碑可见性变更时触发 useReactFlow().fitView
 */

import type { ComponentType, ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { render, screen, setupDomGlobals } from "@/test-helpers/component-test-utils"
import type { Foreshadowing } from "@/lib/novel/memory"
import {
  MAX_LEAVES_PER_BRANCH_CANVAS,
  buildForeshadowingChainModel,
  buildForeshadowingTreeModel,
  type ForeshadowingTreeFlowNode,
} from "./foreshadowing-visual-model"

interface CapturedReactFlowProps {
  readonly nodes: readonly ForeshadowingTreeFlowNode[]
  readonly fitViewOptions?: unknown
  readonly proOptions?: unknown
  readonly onNodeClick?: unknown
  readonly nodeTypes?: Record<string, ComponentType<{ data: unknown }>>
  readonly children?: ReactNode
}

const flowMocks = vi.hoisted(() => ({
  fitView: vi.fn(async () => true),
  capturedProps: [] as CapturedReactFlowProps[],
}))

vi.mock("@xyflow/react", () => ({
  ReactFlow: (props: CapturedReactFlowProps) => {
    flowMocks.capturedProps.push(props)
    const BranchComp = props.nodeTypes?.branchNode
    const OverflowComp = props.nodeTypes?.overflowNode
    return (
      <div data-testid="mock-react-flow">
        {props.nodes.map((node) => {
          if (node.type === "branchNode" && BranchComp) {
            return <BranchComp key={node.id} data={node.data} />
          }
          if (node.type === "overflowNode" && OverflowComp) {
            return <OverflowComp key={node.id} data={node.data} />
          }
          return null
        })}
        {props.children}
      </div>
    )
  },
  Background: () => null,
  Controls: () => null,
  MiniMap: () => null,
  Handle: () => null,
  Position: { Left: "left", Right: "right" },
  MarkerType: { ArrowClosed: "arrowclosed" },
  useReactFlow: () => ({ fitView: flowMocks.fitView }),
}))

import { ForeshadowingPlotTreeCanvas } from "./foreshadowing-plot-tree-canvas"

setupDomGlobals()

function buildItems(count: number, character = "沈听寒"): Foreshadowing[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `fs_${idx + 1}`,
    name: `伏笔线索-${idx + 1}`,
    description: `${character}在第 ${idx + 1} 章触发的线索`,
    status: idx % 3 === 0 ? "advanced" : "planted",
    plantedChapter: idx + 1,
    advancedChapters: idx % 3 === 0 ? [idx + 2] : [],
    relatedCharacters: [character],
    relatedEvents: [],
    notes: "",
  }))
}

describe("ForeshadowingPlotTreeCanvas 回归测试", () => {
  const originalRaf = window.requestAnimationFrame
  const originalCancelRaf = window.cancelAnimationFrame

  beforeEach(() => {
    flowMocks.fitView.mockClear()
    flowMocks.capturedProps.length = 0
    window.requestAnimationFrame = (cb: FrameRequestCallback): number => {
      cb(0)
      return 1
    }
    window.cancelAnimationFrame = () => undefined
  })

  afterEach(() => {
    cleanup()
    window.requestAnimationFrame = originalRaf
    window.cancelAnimationFrame = originalCancelRaf
  })

  it("REV2-037: fitViewOptions/proOptions/onNodeClick 稳定且切换选中项时不重建未改动节点对象", () => {
    const items = buildItems(4)
    const chain = buildForeshadowingChainModel({ items, anchor: 30 })
    const tree = buildForeshadowingTreeModel({
      rows: chain.rows,
      groupBy: "character",
      maxChapter: 30,
      fallbackLabel: "未归类",
      formatVolumeLabel: (i, s, e) => `第${i}卷 (${s}-${e})`,
    })
    const expanded = new Set(tree.branches.map((b) => b.id))
    const onToggleBranch = vi.fn()
    const onSelectItem = vi.fn()
    const onJumpToChapter = vi.fn()

    const { rerender } = render(
      <ForeshadowingPlotTreeCanvas
        tall={false}
        tree={tree}
        expandedBranchIds={expanded}
        selectedItemId="fs_1"
        totalOpen={chain.counts.open}
        totalResolved={chain.counts.resolved}
        totalCritical={chain.counts.critical}
        onToggleBranch={onToggleBranch}
        onSelectItem={onSelectItem}
        onJumpToChapter={onJumpToChapter}
      />,
    )

    rerender(
      <ForeshadowingPlotTreeCanvas
        tall={false}
        tree={tree}
        expandedBranchIds={expanded}
        selectedItemId="fs_2"
        totalOpen={chain.counts.open}
        totalResolved={chain.counts.resolved}
        totalCritical={chain.counts.critical}
        onToggleBranch={onToggleBranch}
        onSelectItem={onSelectItem}
        onJumpToChapter={onJumpToChapter}
      />,
    )

    expect(flowMocks.capturedProps.length).toBeGreaterThanOrEqual(2)
    const first = flowMocks.capturedProps[0]
    const second = flowMocks.capturedProps[flowMocks.capturedProps.length - 1]
    expect(second.fitViewOptions).toBe(first.fitViewOptions)
    expect(second.proOptions).toBe(first.proOptions)
    expect(second.onNodeClick).toBe(first.onNodeClick)

    const findNode = (props: CapturedReactFlowProps, id: string) =>
      props.nodes.find((node) => node.id === id)
    // 根节点、分支节点与未涉及的叶子节点保持严格引用同一性
    expect(findNode(second, "root")).toBe(findNode(first, "root"))
    expect(findNode(second, `branch::${tree.branches[0].id}`)).toBe(
      findNode(first, `branch::${tree.branches[0].id}`),
    )
    expect(findNode(second, "leaf::fs_3")).toBe(findNode(first, "leaf::fs_3"))
    expect(findNode(second, "leaf::fs_4")).toBe(findNode(first, "leaf::fs_4"))
    // 仅新旧选中节点状态切换
    expect(findNode(second, "leaf::fs_1")).not.toBe(findNode(first, "leaf::fs_1"))
    expect(findNode(second, "leaf::fs_2")).not.toBe(findNode(first, "leaf::fs_2"))
  })

  it("REV2-047: 分支超过 18 条叶子时必含 selectedItemId 并展示 +N 溢出徽章与溢出节点", () => {
    const total = MAX_LEAVES_PER_BRANCH_CANVAS + 7
    const items = buildItems(total)
    const chain = buildForeshadowingChainModel({ items, anchor: 40 })
    const tree = buildForeshadowingTreeModel({
      rows: chain.rows,
      groupBy: "character",
      maxChapter: 40,
      fallbackLabel: "未归类",
      formatVolumeLabel: (i, s, e) => `第${i}卷 (${s}-${e})`,
    })
    const branch = tree.branches[0]
    const expanded = new Set([branch.id])
    const tailRow = branch.rows[branch.rows.length - 1]

    render(
      <ForeshadowingPlotTreeCanvas
        tall={false}
        tree={tree}
        expandedBranchIds={expanded}
        selectedItemId={tailRow.item.id}
        totalOpen={chain.counts.open}
        totalResolved={chain.counts.resolved}
        totalCritical={chain.counts.critical}
        onToggleBranch={vi.fn()}
        onSelectItem={vi.fn()}
      />,
    )

    const latest = flowMocks.capturedProps[flowMocks.capturedProps.length - 1]
    const leafNodes = latest.nodes.filter((n) => n.type === "leafNode")
    expect(leafNodes).toHaveLength(MAX_LEAVES_PER_BRANCH_CANVAS)
    expect(leafNodes.some((n) => n.id === `leaf::${tailRow.item.id}`)).toBe(true)

    const overflowBadge = screen.getByTestId(`branch-overflow-badge-${branch.id}`)
    expect(overflowBadge.textContent).toBe("+7")

    const overflowNode = screen.getByTestId(`overflow-node-${branch.id}`)
    expect(overflowNode.textContent).toContain("+7")
  })

  it("REV2-048: groupBy、展开分支集或里程碑可见性变更时调用 fitView", () => {
    const items = [...buildItems(2, "沈听寒"), ...buildItems(2, "周恒").map((item, i) => ({
      ...item,
      id: `zh_${i + 1}`,
      plantedChapter: 35 + i,
    }))]
    const chain = buildForeshadowingChainModel({ items, anchor: 50 })
    const charTree = buildForeshadowingTreeModel({
      rows: chain.rows,
      groupBy: "character",
      maxChapter: 50,
      fallbackLabel: "未归类",
      formatVolumeLabel: (i, s, e) => `第${i}卷 (${s}-${e})`,
    })
    const volTree = buildForeshadowingTreeModel({
      rows: chain.rows,
      groupBy: "volume",
      maxChapter: 50,
      fallbackLabel: "未归类",
      formatVolumeLabel: (i, s, e) => `第${i}卷 (${s}-${e})`,
    })
    const expandedOne = new Set([charTree.branches[0].id])
    const expandedTwo = new Set(charTree.branches.map((b) => b.id))

    const { rerender } = render(
      <ForeshadowingPlotTreeCanvas
        tall={false}
        tree={charTree}
        expandedBranchIds={expandedOne}
        selectedItemId={null}
        totalOpen={chain.counts.open}
        totalResolved={chain.counts.resolved}
        totalCritical={chain.counts.critical}
        onToggleBranch={vi.fn()}
        onSelectItem={vi.fn()}
      />,
    )
    expect(flowMocks.fitView).toHaveBeenCalledTimes(0)

    // 1. 展开分支集合变更
    rerender(
      <ForeshadowingPlotTreeCanvas
        tall={false}
        tree={charTree}
        expandedBranchIds={expandedTwo}
        selectedItemId={null}
        totalOpen={chain.counts.open}
        totalResolved={chain.counts.resolved}
        totalCritical={chain.counts.critical}
        onToggleBranch={vi.fn()}
        onSelectItem={vi.fn()}
      />,
    )
    expect(flowMocks.fitView).toHaveBeenCalledTimes(1)

    // 2. 选中叶子展示里程碑节点（里程碑可见性变更）
    rerender(
      <ForeshadowingPlotTreeCanvas
        tall={false}
        tree={charTree}
        expandedBranchIds={expandedTwo}
        selectedItemId="fs_1"
        totalOpen={chain.counts.open}
        totalResolved={chain.counts.resolved}
        totalCritical={chain.counts.critical}
        onToggleBranch={vi.fn()}
        onSelectItem={vi.fn()}
      />,
    )
    expect(flowMocks.fitView).toHaveBeenCalledTimes(2)

    // 3. groupBy 变更（character -> volume）
    rerender(
      <ForeshadowingPlotTreeCanvas
        tall={false}
        tree={volTree}
        expandedBranchIds={new Set(volTree.branches.map((b) => b.id))}
        selectedItemId="fs_1"
        totalOpen={chain.counts.open}
        totalResolved={chain.counts.resolved}
        totalCritical={chain.counts.critical}
        onToggleBranch={vi.fn()}
        onSelectItem={vi.fn()}
      />,
    )
    expect(flowMocks.fitView).toHaveBeenCalledTimes(3)
  })
})
