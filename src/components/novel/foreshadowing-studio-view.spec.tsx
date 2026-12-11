// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 伏笔脉络可视化与工作台全链路测试：
 * - `foreshadowing-visual-model.ts`：里程碑链、分卷滑窗、实体推断、人物/卷段/主题三聚类与思维导图布局
 * - `ForeshadowingTimelineChain`：窗口切换、排序、分页展开与内联跳章详情
 * - `ForeshadowingPlotTree`：三种聚类方式、画布/目录树双形态与折叠/展开控制
 * - `ForeshadowingStudioView`：加载、搜索筛选、右侧详情检查器、一键推进/回收/废弃/跳章与新建表单
 */

import fs from "node:fs"
import path from "node:path"
import zhLocale from "@/i18n/zh.json"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, configure, renderHook } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import {
  analyzeForeshadowingDebt,
  type Foreshadowing,
  type ForeshadowingStore,
} from "@/lib/novel/memory"
import type { FileNode } from "@/types/wiki"
import { FORESHADOWING_MAX_CHAPTER } from "./foreshadowing-helpers"
import {
  MAX_LEAVES_PER_BRANCH_CANVAS,
  MAX_VOLUME_PRESETS,
  buildChapterWindowPresets,
  buildForeshadowingChainIndex,
  buildForeshadowingChainModel,
  buildForeshadowingFlowGraph,
  buildForeshadowingTreeModel,
  filterForeshadowingChainModel,
  resolveForeshadowingWatermark,
  type BranchTreeNodeData,
  type OverflowTreeNodeData,
} from "./foreshadowing-visual-model"
import { useForeshadowingStoreSync } from "./use-foreshadowing-panel-state"
import { ForeshadowingTimelineChain } from "./foreshadowing-timeline-chain"
import { ForeshadowingPlotTree } from "./foreshadowing-plot-tree"
import { ForeshadowingStudioView } from "./foreshadowing-studio-view"
import { StatusDashboardDetailCards } from "./status-dashboard-visuals"

configure({ asyncUtilTimeout: 15000 })
vi.setConfig({ testTimeout: 30_000 })

const mocks = vi.hoisted(() => ({
  project: { id: "p1", name: "测试小说", path: "C:/proj" } as { id: string; name: string; path: string } | null,
  fileTree: [] as FileNode[],
  dataVersion: 0,
  setSelectedFile: vi.fn(),
  setActiveView: vi.fn(),
  bumpDataVersion: vi.fn(),
  findChapterFileByNumber: vi.fn(async (_path: string, ch: number) => `C:/proj/wiki/chapters/${String(ch).padStart(3, "0")}.md`),
  loadCharacterStates: vi.fn(async () => ({ characters: [] as Array<{ characterName: string }>, lastUpdated: "" })),
  listEntityFiles: vi.fn(async () => [] as Array<{ name: string; path: string }>),
  readFile: vi.fn(async (_filePath: string) => ""),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: (selector: (s: typeof fakeStore) => unknown) => selector(fakeStore),
  }
})

const fakeStore = {
  get project() {
    return mocks.project
  },
  get fileTree() {
    return mocks.fileTree
  },
  get dataVersion() {
    return mocks.dataVersion
  },
  setSelectedFile: mocks.setSelectedFile,
  setActiveView: mocks.setActiveView,
  bumpDataVersion: mocks.bumpDataVersion,
}

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => undefined },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      let node: unknown = zhLocale
      for (const part of key.split(".")) {
        if (node == null || typeof node !== "object") {
          node = undefined
          break
        }
        node = (node as Record<string, unknown>)[part]
      }
      let text = typeof node === "string" ? node : (typeof opts?.["defaultValue"] === "string" ? String(opts["defaultValue"]) : key)
      if (opts) {
        for (const [k, v] of Object.entries(opts)) {
          if (k === "defaultValue") continue
          text = text.split(`{{${k}}}`).join(String(v)).split(`{{ ${k} }}`).join(String(v))
        }
      }
      return text
    },
  }),
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    findChapterFileByNumber: mocks.findChapterFileByNumber,
  }
})

vi.mock("@/lib/novel/character", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/character")>()
  return {
    ...actual,
    loadCharacterStates: mocks.loadCharacterStates,
  }
})

vi.mock("@/lib/novel/kernel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/kernel")>()
  return {
    ...actual,
    listEntityFiles: mocks.listEntityFiles,
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: mocks.readFile,
  }
})

const SAMPLE_ITEMS: Foreshadowing[] = [
  {
    id: "f1",
    name: "道契司仲裁条款",
    description: "白瞳签约时隐藏的底层违约惩罚机制",
    status: "planted",
    plantedChapter: 1,
    advancedChapters: [],
    relatedCharacters: [],
    relatedEvents: [],
    notes: "需在第二卷揭晓仲裁主体",
  },
  {
    id: "f2",
    name: "道契司七日仲裁倒计时",
    description: "天枢风控启动的倒计时协议",
    status: "advanced",
    plantedChapter: 10,
    advancedChapters: [25, 60],
    relatedCharacters: ["白瞳"],
    relatedEvents: [],
    notes: "第 60 章再次触发警报",
  },
  {
    id: "f3",
    name: "周恒身份与第三道锁",
    description: "周恒与甲方本尊之间的隐秘关联",
    status: "resolved",
    plantedChapter: 16,
    advancedChapters: [42, 95],
    resolvedChapter: 140,
    relatedCharacters: ["周恒"],
    relatedEvents: ["灵脉仲裁案"],
    notes: "已在第 140 章揭晓",
  },
  {
    id: "f4",
    name: "城北旧灵脉档案库异动",
    description: "封存原始合同的废弃灵脉节点",
    status: "advanced",
    plantedChapter: 112,
    advancedChapters: [168],
    relatedCharacters: ["白瞳"],
    relatedEvents: [],
    notes: "",
  },
  {
    id: "f5",
    name: "旧版作废灵契",
    description: "前期废弃设定",
    status: "abandoned",
    plantedChapter: 8,
    advancedChapters: [],
    relatedCharacters: [],
    relatedEvents: [],
    notes: "",
  },
]

describe("foreshadowing-visual-model 纯数据引擎", () => {
  it("计算里程碑链、实体回退推断、自适应分卷滑窗与多维筛选", () => {
    const presets = buildChapterWindowPresets(1, 172)
    expect(presets[0]?.kind).toBe("all")
    expect(presets.some((p) => p.kind === "volume")).toBe(true)
    expect(presets.some((p) => p.kind === "recent" && p.start === 143 && p.end === 172)).toBe(true)

    const model = buildForeshadowingChainModel({
      items: SAMPLE_ITEMS,
      anchor: 172,
      knownEntities: ["白瞳", "周恒", "天枢风控"],
      themeStopWords: ["条款", "机制"],
      sortBy: "urgency",
    })

    expect(model.counts).toEqual({
      total: 5,
      open: 3,
      critical: 1,
      warning: 1,
      resolved: 1,
      abandoned: 1,
    })

    // f1 无显式 relatedCharacters，应从 description/name 推断出 "白瞳"
    const f1 = model.allRows.find((r) => r.item.id === "f1")
    expect(f1?.debtLevel).toBe("critical")
    expect(f1?.inferredCharacters).toContain("白瞳")
    expect(f1?.milestones.map((m) => m.kind)).toEqual(["planted", "overdue"])

    // f2 含两次推进，应按时间排序画出 planted -> advanced(25) -> advanced(60) -> overdue
    const f2 = model.allRows.find((r) => r.item.id === "f2")
    expect(f2?.debtLevel).toBe("warning")
    expect(f2?.milestones.map((m) => `${m.kind}:${m.chapter}`)).toEqual([
      "planted:10",
      "advanced:25",
      "advanced:60",
      "overdue:172",
    ])

    // f3 已回收，不含 overdue 节点
    const f3 = model.allRows.find((r) => r.item.id === "f3")
    expect(f3?.debtLevel).toBe("resolved")
    expect(f3?.milestones.map((m) => `${m.kind}:${m.chapter}`)).toEqual([
      "planted:16",
      "advanced:42",
      "advanced:95",
      "resolved:140",
    ])

    // 按人物与搜索过滤
    const filtered = buildForeshadowingChainModel({
      items: SAMPLE_ITEMS,
      anchor: 172,
      knownEntities: ["白瞳", "周恒"],
      characterFilter: "周恒",
      searchQuery: "第三道锁",
    })
    expect(filtered.rows.map((r) => r.item.id)).toEqual(["f3"])
  })

  it("支持按人物 / 按卷段 / 按事件主题三种聚类，并生成带选中里程碑展开的 Flow 图谱", () => {
    const chain = buildForeshadowingChainModel({
      items: SAMPLE_ITEMS,
      anchor: 172,
      knownEntities: ["白瞳", "周恒"],
    })

    const byChar = buildForeshadowingTreeModel({
      rows: chain.rows,
      groupBy: "character",
      maxChapter: 172,
      fallbackLabel: "未归属",
      formatVolumeLabel: (i, s, e) => `卷${i}(${s}-${e})`,
    })
    expect(byChar.branches[0]?.label).toBe("白瞳")
    expect(byChar.branches[0]?.rows.length).toBe(3)

    const byVol = buildForeshadowingTreeModel({
      rows: chain.rows,
      groupBy: "volume",
      maxChapter: 172,
      fallbackLabel: "未归属",
      formatVolumeLabel: (i, s, e) => `卷${i}(${s}-${e})`,
    })
    expect(byVol.branches.length).toBeGreaterThanOrEqual(2)
    expect(byVol.branches[0]?.minChapter).toBe(1)

    const byTheme = buildForeshadowingTreeModel({
      rows: chain.rows,
      groupBy: "theme",
      maxChapter: 172,
      fallbackLabel: "独立伏笔",
      formatVolumeLabel: (i, s, e) => `卷${i}(${s}-${e})`,
    })
    // "道契司" 出现于 f1/f2，应聚簇为同一主题枝干；"灵脉仲裁案" 来自 f3.relatedEvents
    const labels = byTheme.branches.map((b) => b.label)
    expect(labels.some((l) => l.includes("道契司"))).toBe(true)
    expect(labels).toContain("灵脉仲裁案")

    const graph = buildForeshadowingFlowGraph({
      tree: byChar,
      expandedBranchIds: new Set(byChar.defaultExpandedIds),
      selectedItemId: "f2",
      rootTitle: "全书伏笔",
      totalOpen: 3,
      totalResolved: 1,
      totalCritical: 1,
    })
    expect(graph.nodes.some((n) => n.type === "rootNode")).toBe(true)
    expect(graph.nodes.some((n) => n.type === "branchNode")).toBe(true)
    expect(graph.nodes.some((n) => n.type === "leafNode" && n.id === "leaf::f2")).toBe(true)
    expect(graph.nodes.filter((n) => n.type === "milestoneNode").length).toBe(4)
  })
})

describe("ForeshadowingTimelineChain 与 ForeshadowingPlotTree 交互", () => {
  beforeEach(() => setupDomGlobals())
  afterEach(cleanup)

  it("时间链条支持点击展开内联详情、章节跳链、排序与滑窗切换", () => {
    const model = buildForeshadowingChainModel({
      items: SAMPLE_ITEMS,
      anchor: 172,
      knownEntities: ["白瞳", "周恒"],
    })
    const onWindowChange = vi.fn()
    const onSortChange = vi.fn()
    const onJump = vi.fn()

    render(
      <ForeshadowingTimelineChain
        rows={model.rows}
        viewStartChapter={1}
        viewEndChapter={172}
        watermark={172}
        presets={model.presets}
        activeWindowId="all"
        onWindowChange={onWindowChange}
        sortBy="urgency"
        onSortChange={onSortChange}
        onJumpToChapter={onJump}
        showInlineDetail
      />,
    )

    fireEvent.click(screen.getByTestId("timeline-window-recent-30"))
    expect(onWindowChange).toHaveBeenCalledWith("recent-30")

    fireEvent.click(screen.getByTestId("timeline-sort-planted"))
    expect(onSortChange).toHaveBeenCalledWith("planted")

    fireEvent.click(screen.getByText("道契司七日仲裁倒计时"))
    expect(screen.getByTestId("timeline-inline-detail-f2")).toBeTruthy()
    fireEvent.click(screen.getByText("第 25 章推进"))
    expect(onJump).toHaveBeenCalledWith(25)
  })

  it("剧情伏笔树支持人物/卷段/主题切换与全部展开/折叠", () => {
    const model = buildForeshadowingChainModel({
      items: SAMPLE_ITEMS,
      anchor: 172,
      knownEntities: ["白瞳", "周恒"],
    })
    const onSelect = vi.fn()
    render(
      <ForeshadowingPlotTree
        rows={model.rows}
        maxChapter={172}
        totalOpen={model.counts.open}
        totalResolved={model.counts.resolved}
        totalCritical={model.counts.critical}
        defaultDisplayMode="outline"
        onSelectItem={onSelect}
      />,
    )

    expect(screen.getByTestId("foreshadowing-tree-outline")).toBeTruthy()
    fireEvent.click(screen.getByTestId("plot-tree-group-volume"))
    expect(screen.getByTestId("plot-tree-group-volume").getAttribute("aria-pressed")).toBe("true")
    fireEvent.click(screen.getByTestId("plot-tree-collapse-all"))
    fireEvent.click(screen.getByTestId("plot-tree-expand-all"))
    fireEvent.click(screen.getByText("道契司仲裁条款"))
    expect(onSelect).toHaveBeenCalledWith("f1")
  })

  it("REV2-062: 筛选/滑窗/排序变更重置 visibleLimit（含 A→B→A），且 rows.length <= initialVisibleCount 时不渲染空操作收起按钮", () => {
    const manyItems: Foreshadowing[] = Array.from({ length: 30 }, (_, idx) => ({
      id: `bulk-${idx + 1}`,
      name: `长线伏笔-${idx + 1}`,
      description: `第 ${idx + 1} 条测试伏笔`,
      status: idx < 3 ? "resolved" : "planted",
      plantedChapter: idx + 1,
      advancedChapters: [],
      resolvedChapter: idx < 3 ? idx + 10 : undefined,
      relatedCharacters: idx % 2 === 0 ? ["白瞳"] : ["周恒"],
      relatedEvents: [],
      notes: "",
    }))

    const fullModel = buildForeshadowingChainModel({
      items: manyItems,
      anchor: 100,
      knownEntities: ["白瞳", "周恒"],
      sortBy: "urgency",
    })
    const shortRows = fullModel.rows.slice(0, 3)
    const plantedSortModel = buildForeshadowingChainModel({
      items: manyItems,
      anchor: 100,
      knownEntities: ["白瞳", "周恒"],
      sortBy: "planted",
    })

    const { rerender } = render(
      <ForeshadowingTimelineChain
        rows={fullModel.rows}
        viewStartChapter={1}
        viewEndChapter={100}
        watermark={100}
        presets={fullModel.presets}
        activeWindowId="all"
        onWindowChange={vi.fn()}
        sortBy="urgency"
        onSortChange={vi.fn()}
        initialVisibleCount={4}
      />,
    )

    // 初始仅展示 4 条，且未展开时不得渲染收起按钮
    expect(screen.getAllByTestId(/^timeline-chain-row-/)).toHaveLength(4)
    expect(screen.queryByTestId("timeline-collapse-list")).toBeNull()

    // 展开一次：4 + 24 = 28 条，此时 rows.length(30) > 4 且 visibleLimit(28) > 4，显示收起按钮
    fireEvent.click(screen.getByTestId("timeline-load-more"))
    expect(screen.getAllByTestId(/^timeline-chain-row-/)).toHaveLength(28)
    expect(screen.getByTestId("timeline-collapse-list")).toBeTruthy()

    // 仅变更 selectedItemId（行集合/滑窗/排序未变）：不误重置 visibleLimit
    rerender(
      <ForeshadowingTimelineChain
        rows={fullModel.rows}
        viewStartChapter={1}
        viewEndChapter={100}
        watermark={100}
        presets={fullModel.presets}
        activeWindowId="all"
        onWindowChange={vi.fn()}
        sortBy="urgency"
        onSortChange={vi.fn()}
        selectedItemId="bulk-20"
        initialVisibleCount={4}
      />,
    )
    expect(screen.getAllByTestId(/^timeline-chain-row-/)).toHaveLength(28)

    // 1) 筛选缩小至 3 条（<= initialVisibleCount=4）：重置 visibleLimit 且严禁渲染空操作收起按钮
    rerender(
      <ForeshadowingTimelineChain
        rows={shortRows}
        viewStartChapter={1}
        viewEndChapter={100}
        watermark={100}
        presets={fullModel.presets}
        activeWindowId="all"
        onWindowChange={vi.fn()}
        sortBy="urgency"
        onSortChange={vi.fn()}
        initialVisibleCount={4}
      />,
    )
    expect(screen.getAllByTestId(/^timeline-chain-row-/)).toHaveLength(3)
    expect(screen.queryByTestId("timeline-collapse-list")).toBeNull()
    expect(screen.queryByTestId("timeline-load-more")).toBeNull()

    // 2) 清空筛选切回完整 30 条（A -> B -> A）：不得复活旧 visibleLimit=28，必须回到 4 条
    rerender(
      <ForeshadowingTimelineChain
        rows={fullModel.rows}
        viewStartChapter={1}
        viewEndChapter={100}
        watermark={100}
        presets={fullModel.presets}
        activeWindowId="all"
        onWindowChange={vi.fn()}
        sortBy="urgency"
        onSortChange={vi.fn()}
        initialVisibleCount={4}
      />,
    )
    expect(screen.getAllByTestId(/^timeline-chain-row-/)).toHaveLength(4)
    expect(screen.queryByTestId("timeline-collapse-list")).toBeNull()

    // 3) 展开后再切换滑窗 activeWindowId -> 重置回 4 条
    fireEvent.click(screen.getByTestId("timeline-load-more"))
    expect(screen.getAllByTestId(/^timeline-chain-row-/)).toHaveLength(28)
    rerender(
      <ForeshadowingTimelineChain
        rows={fullModel.rows}
        viewStartChapter={71}
        viewEndChapter={100}
        watermark={100}
        presets={fullModel.presets}
        activeWindowId="recent-30"
        onWindowChange={vi.fn()}
        sortBy="urgency"
        onSortChange={vi.fn()}
        initialVisibleCount={4}
      />,
    )
    expect(screen.getAllByTestId(/^timeline-chain-row-/)).toHaveLength(4)
    expect(screen.queryByTestId("timeline-collapse-list")).toBeNull()

    // 4) 展开后再切换排序 sortBy -> 重置回 4 条；再展开点击收起按钮 -> 收回至 4 条并隐藏收起按钮
    fireEvent.click(screen.getByTestId("timeline-load-more"))
    expect(screen.getAllByTestId(/^timeline-chain-row-/)).toHaveLength(28)
    rerender(
      <ForeshadowingTimelineChain
        rows={plantedSortModel.rows}
        viewStartChapter={71}
        viewEndChapter={100}
        watermark={100}
        presets={fullModel.presets}
        activeWindowId="recent-30"
        onWindowChange={vi.fn()}
        sortBy="planted"
        onSortChange={vi.fn()}
        initialVisibleCount={4}
      />,
    )
    expect(screen.getAllByTestId(/^timeline-chain-row-/)).toHaveLength(4)

    fireEvent.click(screen.getByTestId("timeline-load-more"))
    expect(screen.getAllByTestId(/^timeline-chain-row-/)).toHaveLength(28)
    fireEvent.click(screen.getByTestId("timeline-collapse-list"))
    expect(screen.getAllByTestId(/^timeline-chain-row-/)).toHaveLength(4)
    expect(screen.queryByTestId("timeline-collapse-list")).toBeNull()
  })
})

describe("ForeshadowingStudioView 全屏工作台", () => {
  beforeEach(() => {
    setupDomGlobals()
    vi.clearAllMocks()
    mocks.project = { id: "p1", name: "测试小说", path: "C:/proj" }
    mocks.fileTree = []
    mocks.dataVersion = 0
    mocks.loadCharacterStates.mockResolvedValue({ characters: [], lastUpdated: "" })
    mocks.listEntityFiles.mockResolvedValue([])
    mocks.readFile.mockResolvedValue("")
  })
  afterEach(cleanup)

  it("支持三视图切换、筛选、一键推进、标记回收与章节跳转", async () => {
    const savedStores: ForeshadowingStore[] = []
    const loader = vi.fn(async (): Promise<ForeshadowingStore> => ({
      items: SAMPLE_ITEMS.map((item) => ({ ...item, advancedChapters: [...item.advancedChapters] })),
      lastUpdated: "2026-12-11T00:00:00Z",
    }))
    const saver = vi.fn(async (_path: string, next: ForeshadowingStore) => {
      savedStores.push(next)
    })
    const graphLoader = vi.fn(async () => ({
      nodes: [
        { label: "白瞳", type: "character" },
        { label: "周恒", type: "character" },
      ],
    }))

    render(<ForeshadowingStudioView loader={loader} saver={saver} graphLoader={graphLoader} />)

    await waitFor(() => expect(screen.getByTestId("foreshadowing-studio-kpis")).toBeTruthy())
    expect(screen.getByTestId("foreshadowing-timeline-chain")).toBeTruthy()

    // 切换至剧情树与清单
    fireEvent.click(screen.getByTestId("studio-tab-tree"))
    expect(screen.getByTestId("foreshadowing-plot-tree")).toBeTruthy()
    fireEvent.click(screen.getByTestId("studio-tab-list"))
    expect(screen.getByTestId("foreshadowing-studio-list")).toBeTruthy()

    // 切回时间链条并选中 f1 打开右侧检查器
    fireEvent.click(screen.getByTestId("studio-tab-timeline"))
    fireEvent.click(screen.getByText("道契司仲裁条款"))
    await waitFor(() => expect(screen.getByTestId("foreshadowing-studio-inspector")).toBeTruthy())

    // 点击章节里程碑跳转正文
    fireEvent.click(screen.getByTestId("inspector-jump-ch-1"))
    await waitFor(() => expect(mocks.setSelectedFile).toHaveBeenCalledWith("C:/proj/wiki/chapters/001.md"))
    expect(mocks.setActiveView).toHaveBeenCalledWith("wiki")

    // 一键记为当前章节推进
    fireEvent.click(screen.getByTestId("inspector-advance-btn"))
    await waitFor(() => expect(saver).toHaveBeenCalled())
    const updatedF1 = savedStores[savedStores.length - 1]?.items.find((i) => i.id === "f1")
    expect(updatedF1?.status).toBe("advanced")
    expect(updatedF1?.advancedChapters.length).toBeGreaterThan(0)

    // 标记已回收
    fireEvent.click(screen.getByTestId("inspector-resolve-btn"))
    await waitFor(() => expect(saver).toHaveBeenCalledTimes(2))
    expect(savedStores[savedStores.length - 1]?.items.find((i) => i.id === "f1")?.status).toBe("resolved")
  })

  it("未打开项目时显示空项目提示", () => {
    mocks.project = null
    render(<ForeshadowingStudioView />)
    expect(screen.getByTestId("foreshadowing-studio-no-project")).toBeTruthy()
  })

  it("状态总览伏笔卡支持「剧情树 / 时间链条 / 清单」三视图切换与一键进入工作台", () => {
    const onOpenStudio = vi.fn()
    const t = (key: string, opts?: Record<string, unknown>) => {
      let node: unknown = zhLocale
      for (const part of key.split(".")) {
        if (node == null || typeof node !== "object") {
          node = undefined
          break
        }
        node = (node as Record<string, unknown>)[part]
      }
      let text = typeof node === "string" ? node : key
      if (opts) {
        for (const [k, v] of Object.entries(opts)) {
          text = text.split(`{{${k}}}`).join(String(v)).split(`{{ ${k} }}`).join(String(v))
        }
      }
      return text
    }

    render(
      <StatusDashboardDetailCards
        fullCounts={{ character: 2, chapter: 172 }}
        edgeGroups={{ APPEARS_IN: 3 }}
        edgeCount={3}
        characterRows={{ matched: [], unmodeledCount: 0 }}
        foreshadowingView={{
          statusCounts: { planted: 1, advanced: 2, resolved: 1 },
          debt: { debtScore: 0, criticalCount: 1, warningCount: 1, totalUnresolved: 3 },
          visible: SAMPLE_ITEMS,
          hiddenCount: 0,
          total: SAMPLE_ITEMS.length,
        }}
        foreshadowingItems={SAMPLE_ITEMS}
        anchor={172}
        knownEntities={["白瞳", "周恒"]}
        onOpenForeshadowingStudio={onOpenStudio}
        canonFacts={[]}
        canonCapped={false}
        canonCap={500}
        canonJoin={{ ruleCount: 0, timelineCount: 0 }}
        tauriHost={false}
        emptyText="暂无数据。"
        t={t as never}
      />,
    )

    // 默认展示剧情树 + 健康分口径修正为 "健康分：0/100"
    expect(screen.getByTestId("foreshadowing-plot-tree")).toBeTruthy()
    expect(document.body.textContent).toContain("健康分：0/100")

    // 切换至时间链条与清单
    fireEvent.click(screen.getByTestId("dashboard-foreshadowing-tab-timeline"))
    expect(screen.getByTestId("foreshadowing-timeline-chain")).toBeTruthy()
    fireEvent.click(screen.getByTestId("dashboard-foreshadowing-tab-list"))
    expect(screen.getByText("道契司仲裁条款（第1章）")).toBeTruthy()

    // 一键跳转伏笔脉络工作台
    fireEvent.click(screen.getByTestId("dashboard-open-foreshadowing-studio"))
    expect(onOpenStudio).toHaveBeenCalledTimes(1)

    // REV2-006: dashboard-card-foreshadowing 内无重复 sr-only 计数播报
    const foreshadowCard = screen.getByTestId("dashboard-card-foreshadowing")
    expect(foreshadowCard.querySelectorAll(".sr-only")).toHaveLength(0)
  })

  it("REV2-005: 债务分级与里程碑单一真源一致（含空 advancedChapters 与同章推进），工作台 KPI 与筛选栏零矛盾", async () => {
    const edgeItems: Foreshadowing[] = [
      {
        id: "adv-empty",
        name: "无推进记录的推进态伏笔",
        description: "测试边界",
        status: "advanced",
        plantedChapter: 1,
        advancedChapters: [],
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
      {
        id: "adv-same-ch",
        name: "同章埋设并推进伏笔",
        description: "测试同章保留",
        status: "advanced",
        plantedChapter: 2,
        advancedChapters: [2],
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
      {
        id: "planted-crit",
        name: "久未推进埋设伏笔",
        description: "应判定严重",
        status: "planted",
        plantedChapter: 3,
        advancedChapters: [],
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
      {
        id: "anchor-item",
        name: "最新章伏笔",
        description: "拉高水位到第 20 章",
        status: "planted",
        plantedChapter: 20,
        advancedChapters: [],
        relatedCharacters: [],
        relatedEvents: [],
        notes: "",
      },
    ]

    const domainDebt = analyzeForeshadowingDebt({ items: edgeItems, lastUpdated: "" }, 20)
    const chainModel = buildForeshadowingChainModel({ items: edgeItems, anchor: 20 })
    expect(chainModel.counts.critical).toBe(domainDebt.criticalCount)
    expect(chainModel.counts.warning).toBe(domainDebt.warningCount)
    expect(chainModel.allRows.find((r) => r.item.id === "adv-empty")?.debtLevel).toBe("normal")

    const sameChRow = chainModel.allRows.find((r) => r.item.id === "adv-same-ch")
    expect(sameChRow?.debtLevel).toBe("warning")
    expect(sameChRow?.milestones.map((m) => `${m.kind}:${m.chapter}`)).toEqual([
      "planted:2",
      "advanced:2",
      "overdue:20",
    ])

    const loader = vi.fn(async (): Promise<ForeshadowingStore> => ({ items: edgeItems, lastUpdated: "" }))
    const saver = vi.fn(async () => undefined)
    const graphLoader = vi.fn(async () => ({ nodes: [] }))
    render(<ForeshadowingStudioView loader={loader} saver={saver} graphLoader={graphLoader} />)

    await waitFor(() => expect(screen.getByTestId("foreshadowing-studio-kpis")).toBeTruthy())
    expect(screen.getByTestId("studio-status-critical").textContent).toContain(`(${domainDebt.criticalCount})`)
    expect(screen.getByTestId("studio-status-warning").textContent).toContain(`(${domainDebt.warningCount})`)
    const kpiNumbers = Array.from(screen.getByTestId("foreshadowing-studio-kpis").querySelectorAll("p")).map(
      (el) => el.textContent,
    )
    expect(kpiNumbers[2]).toBe(String(domainDebt.criticalCount))
    expect(kpiNumbers[3]).toBe(String(domainDebt.warningCount))
  })

  it("REV2-009: 编辑中的伏笔被并发删除后提交不会回退成新建重复条目", async () => {
    let remoteItems: Foreshadowing[] = SAMPLE_ITEMS.slice(0, 2).map((item) => ({
      ...item,
      advancedChapters: [...item.advancedChapters],
    }))
    const loader = vi.fn(async (): Promise<ForeshadowingStore> => ({
      items: remoteItems,
      lastUpdated: "2026-12-11T00:00:00Z",
    }))
    const saver = vi.fn(async () => undefined)
    const graphLoader = vi.fn(async () => ({ nodes: [] }))

    const { rerender } = render(
      <ForeshadowingStudioView loader={loader} saver={saver} graphLoader={graphLoader} />,
    )

    await waitFor(() => expect(screen.getByText("道契司仲裁条款")).toBeTruthy())
    fireEvent.click(screen.getByText("道契司仲裁条款"))
    await waitFor(() => expect(screen.getByTestId("inspector-edit-btn")).toBeTruthy())
    fireEvent.click(screen.getByTestId("inspector-edit-btn"))
    await waitFor(() => expect(screen.getByTestId("foreshadowing-editor-form")).toBeTruthy())

    // 模拟并发删除 f1 并通过 dataVersion 触发重载
    remoteItems = [remoteItems[1]]
    mocks.dataVersion = 1
    rerender(<ForeshadowingStudioView loader={loader} saver={saver} graphLoader={graphLoader} />)
    await waitFor(() => expect(loader).toHaveBeenCalledTimes(2))

    // 提交已失效的编辑表单：应报错并关闭表单，绝不能调 saver 新建重复条目
    fireEvent.submit(screen.getByTestId("foreshadowing-editor-form"))
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(zhLocale.novel.foreshadowing.validation.notFound),
    )
    expect(saver).not.toHaveBeenCalled()
    expect(screen.queryByTestId("foreshadowing-editor-form")).toBeNull()
  })

  it("REV2-019: ForeshadowingPlotTree 大纲模式零静态 @xyflow/react 依赖且按需懒加载画布", async () => {
    const plotTreeSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/novel/foreshadowing-plot-tree.tsx"),
      "utf-8",
    )
    expect(plotTreeSource).not.toMatch(/from\s+["']@xyflow\/react/)
    expect(plotTreeSource).not.toMatch(/import\s+["']@xyflow\/react/)
    expect(plotTreeSource).not.toContain("useVisualThemePalette")
    expect(plotTreeSource).not.toContain("buildForeshadowingFlowGraph")
    expect(plotTreeSource).toContain("lazy(() => import(\"./foreshadowing-plot-tree-canvas\"))")

    const canvasSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/novel/foreshadowing-plot-tree-canvas.tsx"),
      "utf-8",
    )
    expect(canvasSource).toMatch(/from\s+["']@xyflow\/react["']/)
    expect(canvasSource).toContain("useVisualThemePalette")
    expect(canvasSource).toContain("buildForeshadowingFlowGraph")

    const model = buildForeshadowingChainModel({ items: SAMPLE_ITEMS, anchor: 172 })
    const savedRO = globalThis.ResizeObserver
    try {
      class StubResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
      vi.stubGlobal("ResizeObserver", StubResizeObserver)
      render(
        <ForeshadowingPlotTree
          rows={model.rows}
          maxChapter={172}
          totalOpen={model.counts.open}
          totalResolved={model.counts.resolved}
          totalCritical={model.counts.critical}
          defaultDisplayMode="outline"
        />,
      )
      expect(screen.getByTestId("foreshadowing-tree-outline")).toBeTruthy()
      expect(screen.queryByTestId("foreshadowing-tree-canvas")).toBeNull()

      // 切换至画布模式后按需挂载懒加载的 ReactFlow 画布
      fireEvent.click(screen.getByTestId("plot-tree-mode-canvas"))
      await waitFor(() => expect(screen.getByTestId("foreshadowing-tree-canvas")).toBeTruthy())
    } finally {
      if (savedRO === undefined) vi.unstubAllGlobals()
      else vi.stubGlobal("ResizeObserver", savedRO)
    }
  })

  it("REV2-021: 不静态依赖 buildWikiGraph，默认轻量读取实体且不随伏笔 CRUD dataVersion 重复扫描", async () => {
    const studioSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/novel/foreshadowing-studio-view.tsx"),
      "utf-8",
    )
    expect(studioSource).not.toContain("buildWikiGraph")
    expect(studioSource).not.toContain("@/lib/wiki-graph")

    mocks.fileTree = [
      {
        name: "wiki",
        path: "C:/proj/wiki",
        is_dir: true,
        children: [
          {
            name: "chapters",
            path: "C:/proj/wiki/chapters",
            is_dir: true,
            children: [
              { name: "001.md", path: "C:/proj/wiki/chapters/001.md", is_dir: false },
            ],
          },
          {
            name: "entities",
            path: "C:/proj/wiki/entities",
            is_dir: true,
            children: [
              {
                name: "characters",
                path: "C:/proj/wiki/entities/characters",
                is_dir: true,
                children: [
                  { name: "白瞳.md", path: "C:/proj/wiki/entities/characters/白瞳.md", is_dir: false },
                ],
              },
              {
                name: "organizations",
                path: "C:/proj/wiki/entities/organizations",
                is_dir: true,
                children: [
                  { name: "天枢风控.md", path: "C:/proj/wiki/entities/organizations/天枢风控.md", is_dir: false },
                ],
              },
              { name: "周恒.md", path: "C:/proj/wiki/entities/周恒.md", is_dir: false },
            ],
          },
        ],
      },
    ]
    mocks.readFile.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("周恒.md")) {
        return "---\ntype: character\ntitle: 周恒\n---\n人物说明"
      }
      return ""
    })
    mocks.loadCharacterStates.mockResolvedValue({
      characters: [{ characterName: "沈听寒" }],
      lastUpdated: "",
    })

    const loader = vi.fn(async (): Promise<ForeshadowingStore> => ({
      items: SAMPLE_ITEMS.map((item) => ({ ...item, advancedChapters: [...item.advancedChapters] })),
      lastUpdated: "",
    }))
    const saver = vi.fn(async () => undefined)

    const { rerender } = render(<ForeshadowingStudioView loader={loader} saver={saver} />)
    await waitFor(() => expect(screen.getByTestId("studio-character-select")).toBeTruthy())

    // 应仅读取扁平实体页，绝不读 chapters/*.md 或已归类 characters/*.md
    expect(mocks.readFile).toHaveBeenCalledTimes(1)
    expect(mocks.readFile).toHaveBeenCalledWith("C:/proj/wiki/entities/周恒.md")
    expect(mocks.loadCharacterStates).toHaveBeenCalledTimes(1)
    const selectText = screen.getByTestId("studio-character-select").textContent ?? ""
    expect(selectText).toContain("白瞳")
    expect(selectText).toContain("周恒")

    // 伏笔 CRUD 导致 dataVersion 递增时，不应重复扫描实体文件
    mocks.dataVersion = 1
    rerender(<ForeshadowingStudioView loader={loader} saver={saver} />)
    await waitFor(() => expect(loader).toHaveBeenCalledTimes(2))
    expect(mocks.readFile).toHaveBeenCalledTimes(1)
    expect(mocks.loadCharacterStates).toHaveBeenCalledTimes(1)
  })

  it("REV2-026: 异常超大章号 1e9 在水位、时间链与滑窗分卷预设中严格 O(1) 有界钳位", () => {
    const presets = buildChapterWindowPresets(1, 1e9)
    const volumePresets = presets.filter((p) => p.id.startsWith("vol-"))
    expect(volumePresets.length).toBeLessThanOrEqual(MAX_VOLUME_PRESETS)
    expect(volumePresets[volumePresets.length - 1]?.end).toBe(FORESHADOWING_MAX_CHAPTER)

    const corrupted: Foreshadowing = {
      id: "corrupt-1",
      name: "异常超大章号伏笔",
      description: "测试 CWE-400 防护",
      status: "advanced",
      plantedChapter: 1e9,
      advancedChapters: [2e9, -10, 5],
      relatedCharacters: [],
      relatedEvents: [],
      notes: "",
    }
    expect(resolveForeshadowingWatermark([corrupted])).toBe(FORESHADOWING_MAX_CHAPTER)
    const chain = buildForeshadowingChainModel({ items: [corrupted] })
    expect(chain.watermark).toBe(FORESHADOWING_MAX_CHAPTER)
    expect(chain.maxChapter).toBe(FORESHADOWING_MAX_CHAPTER)
    expect(chain.rows[0]?.milestones.every((m) => m.chapter <= FORESHADOWING_MAX_CHAPTER)).toBe(true)
  })

  it("REV2-030: 工作室视图切换满足 WAI-ARIA tablist/tabpanel 契约与键盘方向键/Home/End 导航", async () => {
    const loader = vi.fn(async (): Promise<ForeshadowingStore> => ({
      items: SAMPLE_ITEMS.map((item) => ({ ...item, advancedChapters: [...item.advancedChapters] })),
      lastUpdated: "2026-12-11T00:00:00Z",
    }))
    const saver = vi.fn(async () => undefined)
    const graphLoader = vi.fn(async () => ({ nodes: [] }))

    render(<ForeshadowingStudioView loader={loader} saver={saver} graphLoader={graphLoader} />)
    await waitFor(() => expect(screen.getByTestId("studio-tab-timeline")).toBeTruthy())

    const tabTimeline = screen.getByTestId("studio-tab-timeline")
    const tabTree = screen.getByTestId("studio-tab-tree")
    const tabList = screen.getByTestId("studio-tab-list")
    const panel = screen.getByRole("tabpanel")

    expect(tabTimeline.getAttribute("role")).toBe("tab")
    expect(tabTimeline.getAttribute("aria-selected")).toBe("true")
    expect(tabTimeline.getAttribute("tabindex")).toBe("0")
    expect(tabTree.getAttribute("tabindex")).toBe("-1")
    expect(panel.id).toBe(tabTimeline.getAttribute("aria-controls"))
    expect(panel.getAttribute("aria-labelledby")).toBe(tabTimeline.id)

    // ArrowRight -> tree
    fireEvent.keyDown(tabTimeline, { key: "ArrowRight" })
    expect(tabTree.getAttribute("aria-selected")).toBe("true")
    expect(tabTree.getAttribute("tabindex")).toBe("0")
    expect(document.activeElement).toBe(tabTree)
    expect(screen.getByRole("tabpanel").id).toBe(tabTree.getAttribute("aria-controls"))

    // End -> list
    fireEvent.keyDown(tabTree, { key: "End" })
    expect(tabList.getAttribute("aria-selected")).toBe("true")
    expect(document.activeElement).toBe(tabList)
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(tabList.id)

    // ArrowRight wraps -> timeline
    fireEvent.keyDown(tabList, { key: "ArrowRight" })
    expect(tabTimeline.getAttribute("aria-selected")).toBe("true")
    expect(document.activeElement).toBe(tabTimeline)

    // ArrowLeft wraps -> list, Home -> timeline
    fireEvent.keyDown(tabTimeline, { key: "ArrowLeft" })
    expect(tabList.getAttribute("aria-selected")).toBe("true")
    fireEvent.keyDown(tabList, { key: "Home" })
    expect(tabTimeline.getAttribute("aria-selected")).toBe("true")
  })

  it("REV2-033 & REV2-037: 视图无内联状态转移且链式索引支持二阶段零重复索引筛选", () => {
    const studioSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/novel/foreshadowing-studio-view.tsx"),
      "utf-8",
    )
    expect(studioSource).not.toContain("advanceForeshadowingAtChapter")
    expect(studioSource.split("\n").length).toBeLessThan(1200)

    const index = buildForeshadowingChainIndex({ items: SAMPLE_ITEMS, anchor: 172 })
    const m1 = filterForeshadowingChainModel({ index, searchQuery: "仲裁条款", sortBy: "urgency" })
    const m2 = filterForeshadowingChainModel({ index, statusFilter: "resolved", sortBy: "planted" })
    expect(m1.allRows).toBe(index.allRows)
    expect(m2.allRows).toBe(index.allRows)
    expect(m1.rows.map((r) => r.item.id)).toEqual(["f1"])
    expect(m2.rows.map((r) => r.item.id)).toEqual(["f3"])
  })

  it("REV2-044: 删除失败时保留当前选中项与检查器，成功后才清空选中状态", async () => {
    let shouldFail = true
    const loader = vi.fn(async (): Promise<ForeshadowingStore> => ({
      items: SAMPLE_ITEMS.slice(0, 2).map((item) => ({ ...item, advancedChapters: [...item.advancedChapters] })),
      lastUpdated: "2026-12-11T00:00:00Z",
    }))
    const saver = vi.fn(async () => {
      if (shouldFail) throw new Error("disk-write-denied")
    })
    const graphLoader = vi.fn(async () => ({ nodes: [] }))

    render(<ForeshadowingStudioView loader={loader} saver={saver} graphLoader={graphLoader} />)
    await waitFor(() => expect(screen.getByText("道契司仲裁条款")).toBeTruthy())

    fireEvent.click(screen.getByText("道契司仲裁条款"))
    await waitFor(() => expect(screen.getByTestId("inspector-delete-btn")).toBeTruthy())

    // 首次删除失败：检查器与选中态仍保留，并呈现错误告警
    fireEvent.click(screen.getByTestId("inspector-delete-btn"))
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("disk-write-denied"))
    expect(screen.getByTestId("foreshadowing-studio-inspector")).toBeTruthy()
    expect(screen.getByTestId("inspector-delete-btn")).toBeTruthy()

    // 重试成功：选中态被清空，检查器关闭
    shouldFail = false
    fireEvent.click(screen.getByTestId("inspector-delete-btn"))
    await waitFor(() => expect(screen.queryByTestId("foreshadowing-studio-inspector")).toBeNull())
  })

  it("REV2-045: 跳章查找异常被安全捕获并展示错误提示而非未处理 Promise 拒绝", async () => {
    mocks.findChapterFileByNumber.mockRejectedValueOnce(new Error("chapter-index-io-error"))
    const loader = vi.fn(async (): Promise<ForeshadowingStore> => ({
      items: SAMPLE_ITEMS.slice(0, 1).map((item) => ({ ...item, advancedChapters: [...item.advancedChapters] })),
      lastUpdated: "2026-12-11T00:00:00Z",
    }))
    const saver = vi.fn(async () => undefined)
    const graphLoader = vi.fn(async () => ({ nodes: [] }))

    render(<ForeshadowingStudioView loader={loader} saver={saver} graphLoader={graphLoader} />)
    await waitFor(() => expect(screen.getByText("道契司仲裁条款")).toBeTruthy())

    fireEvent.click(screen.getByText("道契司仲裁条款"))
    await waitFor(() => expect(screen.getByTestId("inspector-jump-ch-1")).toBeTruthy())
    fireEvent.click(screen.getByTestId("inspector-jump-ch-1"))

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("chapter-index-io-error"))
    expect(mocks.setSelectedFile).not.toHaveBeenCalled()
  })

  it("REV2-046 & REV2-047: 默认展开严格受 3 分支或叶子预算约束，且超 18 叶子分支必含选中项并输出溢出节点", () => {
    // REV2-046 case A: 10 个单条小分支 -> 最多默认展开 3 个
    const smallBranchItems: Foreshadowing[] = Array.from({ length: 10 }, (_, idx) => ({
      id: `small_${idx + 1}`,
      name: `小分支线索-${idx + 1}`,
      description: "测试分支数量上限",
      status: "planted",
      plantedChapter: idx + 1,
      advancedChapters: [],
      relatedCharacters: [`人物${idx + 1}`],
      relatedEvents: [],
      notes: "",
    }))
    const smallChain = buildForeshadowingChainModel({ items: smallBranchItems, anchor: 30 })
    const smallTree = buildForeshadowingTreeModel({
      rows: smallChain.rows,
      groupBy: "character",
      maxChapter: 30,
      fallbackLabel: "未归类",
      formatVolumeLabel: (i, s, e) => `第${i}卷 (${s}-${e})`,
    })
    expect(smallTree.defaultExpandedIds).toHaveLength(3)

    // REV2-046 case B: 首个大分支 25 条（耗尽 leafBudget <= 0）+ 3 个小分支 -> 仅展开 1 个分支
    const bigBranchItems: Foreshadowing[] = [
      ...Array.from({ length: 25 }, (_, idx) => ({
        id: `big_${idx + 1}`,
        name: `主线大分支-${idx + 1}`,
        description: "耗尽默认叶子预算",
        status: "planted" as const,
        plantedChapter: idx + 1,
        advancedChapters: [],
        relatedCharacters: ["主角甲"],
        relatedEvents: [],
        notes: "",
      })),
      ...Array.from({ length: 3 }, (_, idx) => ({
        id: `extra_${idx + 1}`,
        name: `附加分支-${idx + 1}`,
        description: "不应默认展开",
        status: "planted" as const,
        plantedChapter: 30 + idx,
        advancedChapters: [],
        relatedCharacters: [`配角${idx + 1}`],
        relatedEvents: [],
        notes: "",
      })),
    ]
    const bigChain = buildForeshadowingChainModel({ items: bigBranchItems, anchor: 40 })
    const bigTree = buildForeshadowingTreeModel({
      rows: bigChain.rows,
      groupBy: "character",
      maxChapter: 40,
      fallbackLabel: "未归类",
      formatVolumeLabel: (i, s, e) => `第${i}卷 (${s}-${e})`,
    })
    expect(bigTree.defaultExpandedIds).toHaveLength(1)

    // REV2-047: 25 条叶子的分支选中第 22 条，渲染画布必含该选中项并输出 +7 溢出元数据与 overflowNode
    const bigBranch = bigTree.branches[0]
    const targetRow = bigBranch.rows[21]
    const graph = buildForeshadowingFlowGraph({
      tree: bigTree,
      expandedBranchIds: new Set([bigBranch.id]),
      selectedItemId: targetRow.item.id,
      rootTitle: "全书伏笔",
      totalOpen: bigChain.counts.open,
      totalResolved: bigChain.counts.resolved,
      totalCritical: bigChain.counts.critical,
    })
    const leafNodes = graph.nodes.filter((n) => n.type === "leafNode")
    expect(leafNodes).toHaveLength(MAX_LEAVES_PER_BRANCH_CANVAS)
    expect(leafNodes.some((n) => n.id === `leaf::${targetRow.item.id}`)).toBe(true)

    const branchNode = graph.nodes.find((n) => n.id === `branch::${bigBranch.id}`)
    expect((branchNode?.data as BranchTreeNodeData | undefined)?.hiddenCount).toBe(7)
    const overflowNode = graph.nodes.find((n) => n.id === `overflow::${bigBranch.id}`)
    expect(overflowNode?.type).toBe("overflowNode")
    expect(overflowNode?.data as OverflowTreeNodeData).toMatchObject({
      branchId: bigBranch.id,
      hiddenCount: 7,
      visibleCount: MAX_LEAVES_PER_BRANCH_CANVAS,
      totalCount: 25,
    })
  })

  it("REV2-048: ForeshadowingPlotTree 连续快速点击分支开关不受陈旧闭包影响", () => {
    const model = buildForeshadowingChainModel({ items: SAMPLE_ITEMS, anchor: 172 })
    const tree = buildForeshadowingTreeModel({
      rows: model.rows,
      groupBy: "character",
      maxChapter: 172,
      fallbackLabel: "未归类",
      formatVolumeLabel: (i, s, e) => `第${i}卷 (${s}-${e})`,
    })
    const firstBranchId = tree.branches[0].id

    render(
      <ForeshadowingPlotTree
        rows={model.rows}
        maxChapter={172}
        totalOpen={model.counts.open}
        totalResolved={model.counts.resolved}
        totalCritical={model.counts.critical}
        defaultDisplayMode="outline"
      />,
    )

    const branchContainer = screen.getByTestId(`plot-tree-branch-${firstBranchId}`)
    const toggleBtn = branchContainer.querySelector("button[aria-expanded]") as HTMLButtonElement
    expect(toggleBtn).toBeTruthy()
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true")
    // 连续三次点击：true -> false -> true -> false
    fireEvent.click(toggleBtn)
    fireEvent.click(toggleBtn)
    fireEvent.click(toggleBtn)
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false")
    fireEvent.click(toggleBtn)
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true")
  })

  it("REV2-049: 并发守卫阻止在途重载覆盖用户写入、等待重载合入外部变更并拦截陈旧数组覆盖", async () => {
    const itemA: Foreshadowing = { ...SAMPLE_ITEMS[0], advancedChapters: [] }
    const itemB: Foreshadowing = { ...SAMPLE_ITEMS[1], advancedChapters: [] }
    const itemExternal: Foreshadowing = { ...SAMPLE_ITEMS[2], id: "ext-1", name: "外部磁盘新增" }

    const reloadRef: { current: ((store: ForeshadowingStore) => void) | null } = { current: null }
    let loadCount = 0
    const loader = vi.fn((_projectPath: string) => {
      loadCount += 1
      if (loadCount === 1) {
        return Promise.resolve<ForeshadowingStore>({ items: [itemA], lastUpdated: "t1" })
      }
      return new Promise<ForeshadowingStore>((resolve) => {
        reloadRef.current = resolve
      })
    })
    const saveRef: { current: (() => void) | null } = { current: null }
    const savedSnapshots: ForeshadowingStore[] = []
    const saver = vi.fn((_projectPath: string, nextStore: ForeshadowingStore) => {
      savedSnapshots.push(nextStore)
      if (savedSnapshots.length === 2) {
        return new Promise<void>((resolve) => {
          saveRef.current = resolve
        })
      }
      return Promise.resolve()
    })

    const { result, rerender } = renderHook(
      ({ dataVersion }: { dataVersion: number }) =>
        useForeshadowingStoreSync({
          projectPath: "C:/proj",
          dataVersion,
          loader,
          saver,
          onResetUi: () => undefined,
        }),
      { initialProps: { dataVersion: 0 } },
    )
    await waitFor(() => expect(result.current.store?.items.map((i) => i.id)).toEqual([itemA.id]))

    // 场景 1：后台重载在途（磁盘含外部新增 ext-1），用户触发函数式更新 -> 应等待重载完成并在最新快照上合并，绝不丢弃 ext-1
    rerender({ dataVersion: 1 })
    expect(loader).toHaveBeenCalledTimes(2)
    let mergePromise!: Promise<boolean>
    act(() => {
      mergePromise = result.current.persistItems((latest) => [...latest, itemB])
    })
    expect(saver).not.toHaveBeenCalled()

    await act(async () => {
      reloadRef.current?.({ items: [itemA, itemExternal], lastUpdated: "t2" })
      const ok = await mergePromise
      expect(ok).toBe(true)
    })
    expect(savedSnapshots[0]?.items.map((i) => i.id)).toEqual([itemA.id, itemExternal.id, itemB.id])

    // 场景 2：用户保存进行中时发生并发重载，且重载晚于写入完成返回旧快照 -> 绝不能覆盖用户已落盘状态
    let slowSavePromise!: Promise<boolean>
    act(() => {
      slowSavePromise = result.current.persistItems((latest) =>
        latest.map((item) => (item.id === itemA.id ? { ...item, status: "resolved", resolvedChapter: 50 } : item)),
      )
    })
    rerender({ dataVersion: 2 })
    expect(loader).toHaveBeenCalledTimes(3)
    const resolveStaleReload = reloadRef.current
    await act(async () => {
      saveRef.current?.()
      expect(await slowSavePromise).toBe(true)
      resolveStaleReload?.({ items: [itemA], lastUpdated: "stale" })
      await Promise.resolve()
    })
    expect(result.current.store?.items.find((i) => i.id === itemA.id)?.status).toBe("resolved")
    expect(result.current.store?.items).toHaveLength(3)

    // 场景 3：传入陈旧普通数组并在后台重载落地后版本已前进 -> 拦截写入避免覆盖外部变更
    rerender({ dataVersion: 3 })
    const resolveReload4 = reloadRef.current
    let staleArrayPromise!: Promise<boolean>
    act(() => {
      staleArrayPromise = result.current.persistItems([itemA])
    })
    await act(async () => {
      resolveReload4?.({ items: [itemA, itemExternal], lastUpdated: "t4" })
      expect(await staleArrayPromise).toBe(false)
    })
    expect(saver).toHaveBeenCalledTimes(2)
    expect(result.current.store?.items.map((i) => i.id)).toEqual([itemA.id, itemExternal.id])
  })
})
