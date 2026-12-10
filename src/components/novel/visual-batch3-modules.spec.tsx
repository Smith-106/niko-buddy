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
import { pickContrastTextColor } from "@/lib/visual-theme-palette"
import type { GraphEdge, GraphNode } from "@/lib/wiki-graph"
import type { HealthReport } from "@/lib/diagnostics/health-check"
import type { RunEvent, RunEventLedger } from "@/lib/novel/pipeline"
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
} from "@/components/graph/graph-interactive-filter-panel"
import {
  DiagnosticsVisualCockpit,
  deriveDiagnosticsVisualData,
} from "./diagnostics-visual-cockpit"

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

function makeSampleHealthReport(): HealthReport {
  return {
    checkedAt: "2026-12-10T12:00:00.000Z",
    projectPath: "C:/books/demo",
    overall: "degraded",
    items: [
      {
        id: "fs",
        status: "healthy",
        objectName: "项目结构",
        evidenceSource: "fs",
        checkedAt: "2026-12-10T12:00:00.000Z",
        userImpact: "完整",
        suggestedAction: "无",
        autoRecoverable: false,
        recoveries: [],
      },
      {
        id: "fts",
        status: "degraded",
        objectName: "全文索引",
        evidenceSource: "fts",
        checkedAt: "2026-12-10T12:00:00.000Z",
        userImpact: "已回退扫描",
        suggestedAction: "重建索引",
        autoRecoverable: true,
        recoveries: [],
      },
      {
        id: "run",
        status: "attention_required",
        objectName: "写作会话",
        evidenceSource: "status",
        checkedAt: "2026-12-10T12:00:00.000Z",
        userImpact: "需恢复",
        suggestedAction: "继续会话",
        autoRecoverable: true,
        recoveries: [],
      },
    ],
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
})

describe("Workstream C: 诊断与预算归因成本漏斗图", () => {
  it("严格遵循 R-04 三态统计门控通过/失败，并按阶段/角色/模型正确聚合预算归因", () => {
    const ledger: RunEventLedger = {
      schemaVersion: "run-event-ledger/1.0",
      events: [
        makeEvent({
          seq: 0,
          kind: "retrieval",
          actor: "system",
          budgetCost: { tokens: 1200, calls: 1, wallclockMs: 420 },
        }),
        makeEvent({
          seq: 1,
          kind: "generate",
          actor: "writer",
          modelId: "claude-sonnet-4",
          budgetCost: { tokens: 8500, calls: 1, wallclockMs: 4100 },
        }),
        makeEvent({
          seq: 2,
          kind: "gate-run",
          actor: "critic",
          modelId: "claude-haiku-4",
          payload: { gate: "consistency", status: "fail", llmMediated: false },
          budgetCost: { tokens: 1500, calls: 1, wallclockMs: 900 },
        }),
        makeEvent({
          seq: 3,
          kind: "retry",
          actor: "reviser",
          modelId: "claude-sonnet-4",
          budgetCost: { tokens: 5200, calls: 1, wallclockMs: 2800 },
        }),
        makeEvent({
          seq: 4,
          kind: "gate-run",
          actor: "critic",
          modelId: "claude-haiku-4",
          payload: { gate: "consistency", status: "pass", llmMediated: false },
          budgetCost: { tokens: 1100, calls: 1, wallclockMs: 650 },
        }),
        makeEvent({
          seq: 5,
          kind: "accept",
          actor: "user",
        }),
      ],
    }

    const report = makeSampleHealthReport()
    const data = deriveDiagnosticsVisualData(report, ledger)

    expect(data.health.total).toBe(3)
    expect(data.health.healthy).toBe(1)
    expect(data.health.healthyRatio).toBe(33)
    expect(data.gateRunCount).toBe(2)
    expect(data.gatePassCount).toBe(1)
    expect(data.gateFailCount).toBe(1)
    expect(data.retryCount).toBe(1)
    expect(data.totalTokens).toBe(17500)
    expect(data.totalCalls).toBe(5)
    expect(data.byModel[0].key).toBe("claude-sonnet-4")
    expect(data.byModel[0].tokens).toBe(13700)
    expect(data.byActor[0].key).toBe("writer")

    const ssrHtml = renderToStaticMarkup(<DiagnosticsVisualCockpit report={report} ledger={ledger} />)
    expect(ssrHtml).toContain("diagnostics-visual-cockpit")
    expect(ssrHtml).toContain("17,500")

    render(<DiagnosticsVisualCockpit report={report} ledger={ledger} />)
    fireEvent.click(screen.getByTestId("diagnostics-attribution-tab-model"))
    expect(screen.getByText("claude-sonnet-4")).toBeTruthy()
    fireEvent.click(screen.getByTestId("diagnostics-attribution-tab-actor"))
    expect(screen.getByText("写手 Writer")).toBeTruthy()
  })

  it("账本为空时诚实展示零造数空态说明，空 budgetCost 过滤且对比度算法兼容亮暗主题", () => {
    const report = makeSampleHealthReport()
    render(<DiagnosticsVisualCockpit report={report} ledger={null} />)
    expect(screen.getByTestId("diagnostics-budget-empty")).toBeTruthy()

    // 暗色主题下浅灰填充 (#e5e5e5) 必须选用深色文字，亮色深赤褐 (#a84432) 选用浅色文字
    expect(pickContrastTextColor("#e5e5e5")).toBe("#1c1917")
    expect(pickContrastTextColor("#a84432")).toBe("#faf6ee")

    // 空 budgetCost: {} 不应产出全 0 柱；仅 wallclockMs > 0 时按耗时归因
    const emptyCostLedger: RunEventLedger = {
      schemaVersion: "run-event-ledger/1.0",
      events: [
        makeEvent({ seq: 0, kind: "generate", actor: "writer", budgetCost: {} }),
        makeEvent({ seq: 1, kind: "retrieval", actor: "system", budgetCost: { wallclockMs: 1200 } }),
      ],
    }
    const derived = deriveDiagnosticsVisualData({ ...report, items: [] }, emptyCostLedger)
    expect(derived.health.total).toBe(0)
    expect(derived.byKind).toHaveLength(1)
    expect(derived.byKind[0].key).toBe("retrieval")
    expect(derived.byKind[0].sharePct).toBe(100)
  })
})
