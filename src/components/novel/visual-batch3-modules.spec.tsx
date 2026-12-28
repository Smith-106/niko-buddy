// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 第三批可视化模块单测：
 * 1. 工作台全书写作节奏热力日历（deriveWorkbenchRhythmData + WorkbenchRhythmPanel）
 * 2. 剧情图谱交互筛选面板（minLinks / hiddenRelations / 节点类型单选聚焦 / 关系芯片 / 画布胶囊）
 * 3. 诊断与预算归因成本漏斗图（deriveDiagnosticsVisualData + DiagnosticsVisualCockpit）
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { renderToStaticMarkup } from "react-dom/server"
import { fireEvent, render, screen } from "@/test-helpers/component-test-utils"
import {
  DEFAULT_GRAPH_FILTERS,
  UNLABELED_GRAPH_RELATION_KEY,
  applyGraphFilters,
  hasActiveGraphFilters,
  type GraphFilterState,
} from "@/lib/graph-filters"
import { DEFAULT_LAYOUT_PRESET } from "@/lib/graph-layout"
import type { GraphEdge, GraphNode } from "@/lib/wiki-graph"
import type { RunEvent } from "@/lib/novel/pipeline"
import type { NovelSessionStatus } from "@/lib/novel/control-plane"
import {
  WorkbenchRhythmPanel,
  deriveWorkbenchRhythmData,
} from "@/components/layout/workbench-rhythm-panel"
import {
  GraphFilterCanvasTogglePill,
  GraphInteractiveFilterPanel,
  countInteractiveFilters,
  deriveGraphFilterComposition,
  selectVisibleRelationChips,
} from "@/components/graph/graph-interactive-filter-panel"

afterEach(() => cleanup())

function makeEvent(overrides: Partial<RunEvent> & { seq: number; kind: RunEvent["kind"] }): RunEvent {
  return {
    eventId: `${overrides.kind}:${overrides.seq}:test`,
    ts: "2026-12-10T10:00:00.000Z",
    actor: "writer",
    evidenceRefs: [],
    ...overrides,
  }
}

describe("Workstream A: 工作台节奏热力日历", () => {
  it("准确派生章节体量、门控状态与 28 天运行节律（零造数）", () => {
    const status = {
      schema_version: "1",
      book_optimization: {
        perChapter: {
          1: {
            status: "accepted",
            attempts: 1,
            retriesUsed: 0,
            after: { overallPassed: true, sixDimMedian: 9.2 },
          },
          2: {
            status: "manual_review",
            attempts: 2,
            retriesUsed: 1,
            after: { overallPassed: false, sixDimMedian: 7.4 },
          },
        },
      },
    } as unknown as NovelSessionStatus

    const data = deriveWorkbenchRhythmData({
      chapters: [
        {
          filePath: "/proj/wiki/chapters/002-storm.md",
          fileName: "002-storm.md",
          content: "---\ntitle: 风起\n---\n# 第二章 风起青萍\n" + "正文".repeat(1600),
        },
        {
          filePath: "/proj/wiki/chapters/001-start.md",
          fileName: "001-start.md",
          content: "# 第一章 初见\n" + "文字".repeat(1000),
        },
        {
          filePath: "/proj/wiki/chapters/index.md",
          fileName: "index.md",
          content: "# 索引",
        },
      ],
      status,
      ledgerEvents: [
        makeEvent({ seq: 0, kind: "generate", ts: "2026-12-08T08:00:00.000Z" }),
        makeEvent({ seq: 1, kind: "gate-run", ts: "2026-12-10T09:00:00.000Z" }),
        makeEvent({ seq: 2, kind: "accept", ts: "2026-12-10T09:30:00.000Z" }),
      ],
      anchorDateIso: "2026-12-10T12:00:00.000Z",
    })

    expect(data.totalChapters).toBe(2)
    expect(data.chapters.map((c) => c.chapterNumber)).toEqual([1, 2])
    expect(data.chapters[0].title).toBe("第一章 初见")
    expect(data.chapters[0].gateState).toBe("pass")
    expect(data.chapters[0].score).toBe(9.2)
    expect(data.chapters[1].gateState).toBe("repair")
    expect(data.passedChapters).toBe(1)
    expect(data.repairChapters).toBe(1)
    expect(data.hasDailyActivity).toBe(true)
    expect(data.dailyActivity).toHaveLength(28)
    expect(data.activeDaysCount).toBe(2)
    expect(data.totalEventsIn28Days).toBe(3)
  })

  it("点击章节格触发精确路径跳转，无事件时诚实展示空态，SSR 安全", () => {
    const onSelectChapter = vi.fn()
    const data = deriveWorkbenchRhythmData({
      chapters: [
        { filePath: "/proj/wiki/chapters/001.md", fileName: "001.md", content: "# 第一章 启程\n" + "墨".repeat(1500) },
      ],
      status: null,
      ledgerEvents: [],
    })

    const ssrHtml = renderToStaticMarkup(
      <WorkbenchRhythmPanel projectPath="/proj" initialData={data} onSelectChapter={onSelectChapter} />,
    )
    expect(ssrHtml).toContain("workbench-rhythm-panel")
    expect(ssrHtml).toContain("workbench-rhythm-daily-empty")

    render(<WorkbenchRhythmPanel projectPath="/proj" initialData={data} onSelectChapter={onSelectChapter} />)
    const tiles = screen.getAllByTestId("workbench-rhythm-tile")
    expect(tiles).toHaveLength(1)
    fireEvent.click(tiles[0])
    expect(onSelectChapter).toHaveBeenCalledWith("/proj/wiki/chapters/001.md")
  })

  it("严格遵守 Draft-first 与 R-04：ready/rejected/pending 不得误标 pass，英文前缀词边界解析正确", () => {
    const status = {
      schema_version: "1",
      book_optimization: {
        perChapter: {
          5: { status: "ready", attempts: 1, retriesUsed: 0, after: { overallPassed: true, sixDimMedian: 9.3 } },
          6: { status: "rejected", attempts: 1, retriesUsed: 0, after: { overallPassed: true, sixDimMedian: 9.1 } },
          7: { status: "pending", attempts: 0, retriesUsed: 0 },
          12: { status: "passed", attempts: 1, retriesUsed: 0, after: { overallPassed: true, sixDimMedian: 9.5 } },
        },
      },
    } as unknown as NovelSessionStatus

    const data = deriveWorkbenchRhythmData({
      chapters: [
        { filePath: "/p/arc1-ch05.md", fileName: "arc1-ch05.md", content: "# 第五章" },
        { filePath: "/p/sec01-c06.md", fileName: "sec01-c06.md", content: "# 第六章" },
        { filePath: "/p/007.md", fileName: "007.md", content: "# 第七章" },
        { filePath: "/p/topic3-chapter12.md", fileName: "topic3-chapter12.md", content: "# 第十二章" },
      ],
      status,
      ledgerEvents: [],
      totalBookChapters: 80,
    })

    expect(data.chapters.map((c) => c.chapterNumber)).toEqual([5, 6, 7, 12])
    expect(data.chapters.map((c) => c.gateState)).toEqual(["draft", "repair", "none", "pass"])
    expect(data.totalBookChapters).toBe(80)
  })
})

describe("Workstream B: 剧情图谱交互筛选面板", () => {
  const sampleNodes: GraphNode[] = [
    { id: "c1", label: "陆沉", type: "character", path: "/p/wiki/characters/c1.md", linkCount: 5, community: 0 },
    { id: "c2", label: "沈青", type: "character", path: "/p/wiki/characters/c2.md", linkCount: 3, community: 0 },
    { id: "l1", label: "云渊城", type: "location", path: "/p/wiki/locations/l1.md", linkCount: 1, community: 1 },
  ]
  const sampleEdges: GraphEdge[] = [
    { source: "c1", target: "c2", weight: 2, relation: "CONFLICTS_WITH" },
    { source: "c1", target: "l1", weight: 1, relation: "APPEARS_IN" },
    { source: "c2", target: "l1", weight: 1 },
  ]

  it("applyGraphFilters 支持 minLinks 与 hiddenRelations（含普通关联边）", () => {
    const hubOnly = applyGraphFilters(sampleNodes, sampleEdges, {
      ...DEFAULT_GRAPH_FILTERS,
      hideStructural: false,
      minLinks: 3,
    })
    expect(hubOnly.nodes.map((n) => n.id)).toEqual(["c1", "c2"])
    expect(hubOnly.edges).toHaveLength(1)

    const relFiltered = applyGraphFilters(sampleNodes, sampleEdges, {
      ...DEFAULT_GRAPH_FILTERS,
      hideStructural: false,
      hiddenRelations: new Set(["CONFLICTS_WITH", UNLABELED_GRAPH_RELATION_KEY]),
    })
    expect(relFiltered.edges).toHaveLength(1)
    expect(relFiltered.edges[0].relation).toBe("APPEARS_IN")

    expect(
      hasActiveGraphFilters({
        ...DEFAULT_GRAPH_FILTERS,
        hideStructural: false,
        minLinks: 3,
      }),
    ).toBe(true)
    expect(
      hasActiveGraphFilters({
        ...DEFAULT_GRAPH_FILTERS,
        hideStructural: false,
        hiddenRelations: new Set(["APPEARS_IN"]),
      }),
    ).toBe(true)
  })

  it("交互筛选面板支持单选「仅看」类型、关系芯片切换与枢纽档位，胶囊显示生效计数", () => {
    const comp = deriveGraphFilterComposition({
      typeCounts: { character: 2, location: 1 },
      nodeTypeLabels: { character: "人物", location: "地点" },
      edges: sampleEdges,
      unlabeledRelationLabel: "普通关联",
    })
    expect(comp.nodeTypes[0].type).toBe("character")
    expect(comp.relations).toHaveLength(3)

    let currentFilters: GraphFilterState = {
      ...DEFAULT_GRAPH_FILTERS,
      hiddenTypes: new Set(),
      hiddenNodeIds: new Set(),
    }
    const setFilters = vi.fn((updater: GraphFilterState | ((prev: GraphFilterState) => GraphFilterState)) => {
      currentFilters = typeof updater === "function" ? updater(currentFilters) : updater
    })

    render(
      <GraphInteractiveFilterPanel
        searchVisible
        graphMode="overview"
        modeControlsStructural={false}
        modeControlsIsolated={false}
        filters={currentFilters}
        effectiveFilters={currentFilters}
        layoutPreset={DEFAULT_LAYOUT_PRESET}
        nodeTypeLabels={{ character: "人物", location: "地点" }}
        typeCounts={{ character: 2, location: 1 }}
        nodes={sampleNodes}
        edges={sampleEdges}
        displayNodeCount={3}
        displayEdgeCount={3}
        totalEdgeCount={3}
        omittedEdgeCount={0}
        onResetFilters={vi.fn()}
        onChangeFilters={setFilters}
        onChangeLayoutPreset={vi.fn()}
        onClose={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId("graph-solo-type-character"))
    expect([...currentFilters.hiddenTypes]).toEqual(["location"])

    fireEvent.click(screen.getByTestId("graph-relation-chip-CONFLICTS_WITH"))
    expect([...(currentFilters.hiddenRelations ?? [])]).toEqual(["CONFLICTS_WITH"])

    fireEvent.click(screen.getByTestId("graph-density-3"))
    expect(currentFilters.minLinks).toBe(3)
    expect(countInteractiveFilters(currentFilters)).toBe(3)
    expect(
      countInteractiveFilters({ ...currentFilters, hideIsolated: true }, { modeControlsIsolated: true }),
    ).toBe(3)

    cleanup()
    const onOpen = vi.fn()
    render(
      <GraphFilterCanvasTogglePill
        searchVisible
        filters={currentFilters}
        displayNodeCount={2}
        displayEdgeCount={1}
        onOpen={onOpen}
      />,
    )
    expect(screen.getByTestId("graph-filter-active-badge").textContent).toBe("3")
    fireEvent.click(screen.getByTestId("graph-filter-canvas-toggle"))
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it("REV2-054: 未标注节点类型以安全兜底标签进入筛选芯片；超过 12 条关系可交互展开/收起且已隐藏关系永不被截断", () => {
    // 1. 未在 nodeTypeLabels 登记的自定义类型与空类型不应被 deriveGraphFilterComposition 丢弃
    const compWithUnlabeled = deriveGraphFilterComposition({
      typeCounts: { character: 3, artifact: 2, "": 1 },
      nodeTypeLabels: { character: "人物", other: "其他" },
      edges: sampleEdges,
      unlabeledRelationLabel: "普通关联",
      unlabeledNodeTypeLabel: "其他",
    })
    expect(compWithUnlabeled.nodeTypes.map((n) => n.type)).toEqual(["character", "artifact", ""])
    expect(compWithUnlabeled.nodeTypes.find((n) => n.type === "artifact")?.label).toBe("artifact")
    expect(compWithUnlabeled.nodeTypes.find((n) => n.type === "")?.label).toBe("其他")

    // 2. 构造 15 种关系类型，验证折叠态交互展开按钮与激活隐藏关系优先浮出
    const manyEdges: GraphEdge[] = Array.from({ length: 15 }, (_, idx) => ({
      source: "c1",
      target: "c2",
      weight: 1,
      relation: `REL_${String(idx + 1).padStart(2, "0")}`,
    }))
    // 让 REL_01..REL_12 频次高于 REL_13..REL_15，保证 REL_15 在自然排序下位于索引 14
    for (let i = 0; i < 12; i += 1) {
      manyEdges.push({
        source: "c1",
        target: "l1",
        weight: 1,
        relation: `REL_${String(i + 1).padStart(2, "0")}`,
      })
    }

    const manyComp = deriveGraphFilterComposition({
      typeCounts: { character: 2, location: 1 },
      nodeTypeLabels: { character: "人物", location: "地点" },
      edges: manyEdges,
      unlabeledRelationLabel: "普通关联",
    })
    expect(manyComp.relations).toHaveLength(15)
    const collapsedWithHiddenTail = selectVisibleRelationChips(
      manyComp.relations,
      new Set(["REL_15"]),
      false,
    )
    expect(collapsedWithHiddenTail.visible).toHaveLength(12)
    expect(collapsedWithHiddenTail.visible.some((r) => r.key === "REL_15")).toBe(true)
    expect(collapsedWithHiddenTail.hiddenOverflowCount).toBe(3)

    let currentFilters: GraphFilterState = {
      ...DEFAULT_GRAPH_FILTERS,
      hiddenTypes: new Set(),
      hiddenNodeIds: new Set(),
    }
    const setFilters = vi.fn((updater: GraphFilterState | ((prev: GraphFilterState) => GraphFilterState)) => {
      currentFilters = typeof updater === "function" ? updater(currentFilters) : updater
    })

    const renderPanel = () => (
      <GraphInteractiveFilterPanel
        searchVisible
        graphMode="overview"
        modeControlsStructural={false}
        modeControlsIsolated={false}
        filters={currentFilters}
        effectiveFilters={currentFilters}
        layoutPreset={DEFAULT_LAYOUT_PRESET}
        nodeTypeLabels={{ character: "人物", location: "地点", other: "其他" }}
        typeCounts={{ character: 2, location: 1, artifact: 1 }}
        nodes={sampleNodes}
        edges={manyEdges}
        displayNodeCount={3}
        displayEdgeCount={manyEdges.length}
        totalEdgeCount={manyEdges.length}
        omittedEdgeCount={0}
        onResetFilters={vi.fn()}
        onChangeFilters={setFilters}
        onChangeLayoutPreset={vi.fn()}
        onClose={vi.fn()}
      />
    )

    const { rerender } = render(renderPanel())

    // 未标注类型 artifact 出现在节点类型筛选区
    expect(screen.getByTestId("graph-solo-type-artifact")).toBeInTheDocument()

    // 初始折叠：显示 12 个关系芯片，REL_15 尚未显示，存在可交互展开按钮
    expect(screen.queryByTestId("graph-relation-chip-REL_15")).toBeNull()
    const expandBtn = screen.getByTestId("graph-relation-toggle-expand")
    expect(expandBtn.tagName).toBe("BUTTON")
    expect(expandBtn).toHaveAttribute("aria-expanded", "false")

    // 点击展开 -> 全部 15 条可见
    fireEvent.click(expandBtn)
    expect(expandBtn).toHaveAttribute("aria-expanded", "true")
    const rel15Chip = screen.getByTestId("graph-relation-chip-REL_15")
    expect(rel15Chip).toBeInTheDocument()

    // 隐藏第 15 条关系后收起列表：REL_15 仍须留在折叠前 12 切片中，用户可再次点回恢复
    fireEvent.click(rel15Chip)
    expect(currentFilters.hiddenRelations?.has("REL_15")).toBe(true)
    rerender(renderPanel())

    fireEvent.click(screen.getByTestId("graph-relation-toggle-expand"))
    expect(screen.getByTestId("graph-relation-toggle-expand")).toHaveAttribute("aria-expanded", "false")
    const surfacedChip = screen.getByTestId("graph-relation-chip-REL_15")
    expect(surfacedChip).toHaveAttribute("aria-pressed", "false")

    // 在折叠态直接点击 REL_15 取消隐藏
    fireEvent.click(surfacedChip)
    expect(currentFilters.hiddenRelations).toBeUndefined()
  })

  it("REV2-060: 隐藏节点列表通过 Map O(H+N) 查表解析标签，不再执行 O(H×N) 的 nodes.find 扫描", () => {
    const manyNodes: GraphNode[] = Array.from({ length: 400 }, (_, idx) => ({
      id: `node-${idx}`,
      label: `节点_${idx}`,
      type: idx % 2 === 0 ? "character" : "location",
      path: `/p/wiki/nodes/node-${idx}.md`,
      linkCount: 2,
      community: 0,
    }))
    // 附带一个同 id 尾节点，验证 Map 构造保持首个匹配语义
    manyNodes.push({
      id: "node-0",
      label: "重复尾节点",
      type: "character",
      path: "/p/wiki/nodes/node-0-dup.md",
      linkCount: 1,
      community: 0,
    })

    const findSpy = vi.spyOn(manyNodes, "find")
    const initialHidden = new Set<string>([
      "node-0",
      "node-199",
      "node-399",
      "missing-node-id",
    ])
    let currentFilters: GraphFilterState = {
      ...DEFAULT_GRAPH_FILTERS,
      hiddenTypes: new Set(),
      hiddenNodeIds: initialHidden,
    }
    const setFilters = vi.fn((updater: GraphFilterState | ((prev: GraphFilterState) => GraphFilterState)) => {
      currentFilters = typeof updater === "function" ? updater(currentFilters) : updater
    })

    const renderPanel = () => (
      <GraphInteractiveFilterPanel
        searchVisible={false}
        graphMode="overview"
        modeControlsStructural={false}
        modeControlsIsolated={false}
        filters={currentFilters}
        effectiveFilters={currentFilters}
        layoutPreset={DEFAULT_LAYOUT_PRESET}
        nodeTypeLabels={{ character: "人物", location: "地点" }}
        typeCounts={{ character: 201, location: 200 }}
        nodes={manyNodes}
        edges={sampleEdges}
        displayNodeCount={397}
        displayEdgeCount={3}
        totalEdgeCount={3}
        omittedEdgeCount={0}
        onResetFilters={vi.fn()}
        onChangeFilters={setFilters}
        onChangeLayoutPreset={vi.fn()}
        onClose={vi.fn()}
      />
    )

    const { rerender } = render(renderPanel())

    expect(findSpy).not.toHaveBeenCalled()
    const hiddenSection = screen.getByTestId("graph-hidden-nodes-section")
    expect(hiddenSection.textContent).toContain("节点_0")
    expect(hiddenSection.textContent).not.toContain("重复尾节点")
    expect(hiddenSection.textContent).toContain("节点_199")
    expect(hiddenSection.textContent).toContain("节点_399")
    expect(hiddenSection.textContent).toContain("missing-node-id")

    // 恢复其中一个隐藏节点并重渲染：仍然零 nodes.find 调用，且对应 id 正确移除
    fireEvent.click(screen.getByTestId("graph-restore-node-node-199"))
    expect(currentFilters.hiddenNodeIds.has("node-199")).toBe(false)
    expect(currentFilters.hiddenNodeIds.has("node-399")).toBe(true)

    rerender(renderPanel())
    expect(findSpy).not.toHaveBeenCalled()
    expect(screen.getByTestId("graph-hidden-nodes-section").textContent).not.toContain("节点_199")
    expect(screen.getByTestId("graph-hidden-nodes-section").textContent).toContain("节点_399")
  })
})
