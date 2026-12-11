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
import { cleanup, configure } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import {
  analyzeForeshadowingDebt,
  type Foreshadowing,
  type ForeshadowingStore,
} from "@/lib/novel/memory"
import type { FileNode } from "@/types/wiki"
import {
  buildChapterWindowPresets,
  buildForeshadowingChainModel,
  buildForeshadowingFlowGraph,
  buildForeshadowingTreeModel,
} from "./foreshadowing-visual-model"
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
})
