// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import type { ComponentType, ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, configure } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import type { Foreshadowing, ForeshadowingStatus, ForeshadowingStore } from "@/lib/novel/memory"
import type { FileNode } from "@/types/wiki"
import type { VisualThemePalette } from "@/lib/visual-theme-palette"
import {
  FORESHADOWING_GANTT_MAX_ROWS,
  FORESHADOWING_MAX_CHAPTER,
  bucketForeshadowings,
  createEmptyFormDraft,
  foreshadowingToFormDraft,
} from "./foreshadowing-helpers"
import {
  MAX_LEAVES_PER_BRANCH_CANVAS,
  MAX_VOLUME_PRESETS,
  applyForeshadowingFlowSelection,
  buildChapterWindowPresets,
  buildForeshadowingChainIndex,
  buildForeshadowingChainModel,
  buildForeshadowingFlowGraph,
  buildForeshadowingFlowGraphBase,
  buildForeshadowingTreeModel,
  filterForeshadowingChainModel,
  resolveForeshadowingWatermark,
  resolveOverflowPinnedItemId,
  type ForeshadowingTreeFlowNode,
} from "./foreshadowing-visual-model"

configure({ asyncUtilTimeout: 10000 })

interface MockReactFlowProps {
  readonly nodes: readonly ForeshadowingTreeFlowNode[]
  readonly edges: readonly { id: string }[]
  readonly className?: string
  readonly onNodeClick?: (event: unknown, node: ForeshadowingTreeFlowNode) => void
  readonly nodeTypes?: Record<string, ComponentType<{ data: unknown }>>
  readonly children?: ReactNode
}

const mocks = vi.hoisted(() => ({
  project: { id: "p1", name: "测试小说", path: "C:/proj" } as { id: string; name: string; path: string } | null,
  fileTree: [] as FileNode[],
  dataVersion: 0,
  setSelectedFile: vi.fn(),
  setActiveView: vi.fn(),
  bumpDataVersion: vi.fn(),
  findChapterFileByNumber: vi.fn(async (_p: string, ch: number): Promise<string | null> => `C:/proj/wiki/chapters/${String(ch).padStart(3, "0")}.md`),
  loadCharacterStates: vi.fn(async () => ({ characters: [] as Array<{ characterName: string }>, lastUpdated: "" })),
  listEntityFiles: vi.fn(async () => [] as Array<{ name: string; path: string }>),
  readFile: vi.fn(async (_filePath: string) => ""),
  loadForeshadowingTracker: vi.fn(async (): Promise<ForeshadowingStore> => ({ items: [], lastUpdated: "" })),
  saveForeshadowingTracker: vi.fn(async () => undefined),
  fitView: vi.fn(async () => true),
  isDark: false,
  capturedFlowProps: [] as MockReactFlowProps[],
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && "chapter" in opts ? `${key}:${String(opts["chapter"])}` : key,
  }),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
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
  return {
    ...actual,
    useWikiStore: (selector: (s: typeof fakeStore) => unknown) => selector(fakeStore),
  }
})

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    findChapterFileByNumber: (p: string, ch: number) => mocks.findChapterFileByNumber(p, ch),
  }
})

vi.mock("@/lib/novel/character", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/character")>()
  return {
    ...actual,
    loadCharacterStates: () => mocks.loadCharacterStates(),
  }
})

vi.mock("@/lib/novel/kernel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/kernel")>()
  return {
    ...actual,
    listEntityFiles: () => mocks.listEntityFiles(),
  }
})

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadForeshadowingTracker: () => mocks.loadForeshadowingTracker(),
    saveForeshadowingTracker: () => mocks.saveForeshadowingTracker(),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: (filePath: string) => mocks.readFile(filePath),
  }
})

vi.mock("@/lib/visual-theme-palette", () => ({
  useVisualThemePalette: (): VisualThemePalette => ({
    isDark: mocks.isDark,
    primary: "#6366f1",
    primaryForeground: "#ffffff",
    foreground: "#111827",
    mutedForeground: "#6b7280",
    card: "#f9fafb",
    border: "#e5e7eb",
    info: "#3b82f6",
    destructive: "#ef4444",
    success: "#10b981",
    warning: "#f59e0b",
    accent: "#3b82f6",
  }),
}))

vi.mock("@xyflow/react", () => ({
  ReactFlow: (props: MockReactFlowProps) => {
    mocks.capturedFlowProps.push(props)
    return (
      <div data-testid="mock-xyflow" className={props.className}>
        {props.nodes.map((node) => {
          const Comp = props.nodeTypes?.[node.type ?? ""]
          return (
            <div
              key={node.id}
              data-testid={`flow-node-${node.id}`}
              onClick={() => props.onNodeClick?.({}, node)}
            >
              {Comp ? <Comp data={node.data} /> : null}
            </div>
          )
        })}
        {props.children}
      </div>
    )
  },
  Background: () => <div data-testid="mock-bg" />,
  Controls: () => <div data-testid="mock-controls" />,
  MiniMap: ({ maskColor }: { maskColor?: string }) => <div data-testid="mock-minimap" data-mask={maskColor} />,
  Handle: () => null,
  Position: { Left: "left", Right: "right" },
  MarkerType: { ArrowClosed: "arrowclosed" },
  useReactFlow: () => ({ fitView: mocks.fitView }),
}))

import { ForeshadowingPlotTreeCanvas } from "./foreshadowing-plot-tree-canvas"
import { ForeshadowingStudioView } from "./foreshadowing-studio-view"
import {
  ForeshadowingCard,
  ForeshadowingEditorForm,
  ForeshadowingFilterBar,
  ForeshadowingGanttChart,
  ForeshadowingStatusSection,
} from "./foreshadowing-widgets"

setupDomGlobals()

function makeItem(overrides: Partial<Foreshadowing> & { id: string; name: string }): Foreshadowing {
  return {
    description: "",
    status: "planted",
    plantedChapter: 1,
    advancedChapters: [],
    relatedCharacters: [],
    relatedEvents: [],
    notes: "",
    ...overrides,
  }
}

const RICH_ITEMS: Foreshadowing[] = [
  makeItem({
    id: "f-crit",
    name: "道契司违约仲裁协议",
    description: "白瞳、周恒、沈听寒、天枢风控均卷入其中的核心条款",
    status: "planted",
    plantedChapter: 1,
    notes: "重点追踪",
  }),
  makeItem({
    id: "f-warn",
    name: "道契司秘密档案 AlphaCore",
    description: "第10章提及的旧档案",
    status: "advanced",
    plantedChapter: 10,
    advancedChapters: [25, 60],
    relatedCharacters: ["白瞳"],
  }),
  makeItem({
    id: "f-norm",
    name: "AlphaCore 近期线索",
    description: "最近章节埋设",
    status: "planted",
    plantedChapter: 165,
    relatedCharacters: ["周恒"],
  }),
  makeItem({
    id: "f-adv-norm",
    name: "近期推进伏笔",
    description: "刚推进",
    status: "advanced",
    plantedChapter: 120,
    advancedChapters: [168],
    relatedCharacters: ["沈听寒"],
  }),
  makeItem({
    id: "f-res",
    name: "已回收旧契约",
    description: "旧案完结",
    status: "resolved",
    plantedChapter: 16,
    advancedChapters: [42, 95, 145],
    resolvedChapter: 140,
    relatedCharacters: ["周恒"],
    relatedEvents: ["灵脉仲裁案", "灵脉仲裁案"],
  }),
  makeItem({
    id: "f-res-no-ch",
    name: "无回收章号的已回收伏笔",
    description: "回收章号缺省回退",
    status: "resolved",
    plantedChapter: 20,
    advancedChapters: [30],
    relatedCharacters: [],
  }),
  makeItem({
    id: "f-abn",
    name: "废弃旧支线",
    description: "已弃用",
    status: "abandoned",
    plantedChapter: 8,
    advancedChapters: [12],
  }),
  makeItem({
    id: "f-abn-empty",
    name: "无推进废弃",
    description: "已弃用2",
    status: "abandoned",
    plantedChapter: 14,
  }),
]

describe("foreshadowing-visual-model 全分支覆盖", () => {
  it("resolveForeshadowingWatermark 与 buildChapterWindowPresets 覆盖各跨度区间与非法边界", () => {
    expect(resolveForeshadowingWatermark([], 0)).toBe(1)
    expect(resolveForeshadowingWatermark([], Number.NaN)).toBe(1)
    expect(resolveForeshadowingWatermark([], 9999999)).toBe(FORESHADOWING_MAX_CHAPTER)
    expect(resolveForeshadowingWatermark(null, 15.8)).toBe(15)

    // <= 40: 仅 all
    expect(buildChapterWindowPresets(0, 30)).toEqual([{ id: "all", start: 1, end: 30, kind: "all" }])
    // 41..120: step 30 + recent-30
    const mid = buildChapterWindowPresets(1, 100)
    expect(mid.some((p) => p.id === "vol-1-30")).toBe(true)
    expect(mid.some((p) => p.id === "recent-30" && p.start === 71 && p.end === 100)).toBe(true)
    // 121..240: step 50
    const long = buildChapterWindowPresets(1, 180)
    expect(long.some((p) => p.id === "vol-1-50")).toBe(true)
    // > 240: step 60
    const epic = buildChapterWindowPresets(1, 300)
    expect(epic.some((p) => p.id === "vol-1-60")).toBe(true)
    // 超大章号钳位
    const huge = buildChapterWindowPresets(Number.NaN, 1e9)
    expect(huge.filter((p) => p.kind === "volume").length).toBeLessThanOrEqual(MAX_VOLUME_PRESETS)
  })

  it("buildForeshadowingChainIndex / filterForeshadowingChainModel 覆盖空输入、实体推断上限、主题聚簇、全状态筛选、窗口交叉与三种排序", () => {
    const emptyIdx = buildForeshadowingChainIndex({ items: [] })
    expect(emptyIdx.allRows).toEqual([])
    expect(emptyIdx.minChapter).toBe(1)
    expect(emptyIdx.maxChapter).toBe(1)

    const items = [
      ...RICH_ITEMS,
      makeItem({
        id: "f-dirty-adv",
        name: "脏推进数组",
        description: "包含重复/非法章号",
        status: "advanced",
        plantedChapter: 10,
        advancedChapters: [5, 25, 25, -2, Number.NaN],
        relatedCharacters: ["白瞳", "白瞳", " "],
      }),
      makeItem({
        id: "f-unknown-latin",
        name: "unknown 第 12 章 超长连续中文词组测试",
        description: undefined as unknown as string,
        status: "planted",
        plantedChapter: Number.NaN,
      }),
    ]
    const index = buildForeshadowingChainIndex({
      items,
      anchor: 172,
      knownEntities: ["白瞳", "周恒", "沈听寒", "天枢风控", "A", " "],
      themeStopWords: ["", "测试", "Protocol"],
    })

    // f-crit 实体推断触发 >=3 上限截断
    const critRow = index.allRows.find((r) => r.item.id === "f-crit")
    expect(critRow?.inferredCharacters).toHaveLength(3)
    // f-warn & f-norm 共享 AlphaCore 英文主题词
    expect(index.allRows.find((r) => r.item.id === "f-norm")?.inferredThemes).toContain("AlphaCore")
    // f-res-no-ch 无 resolvedChapter 回退至 lastAdvanced(30)
    expect(index.allRows.find((r) => r.item.id === "f-res-no-ch")?.endChapter).toBe(30)
    // f-abn 含推进章时 abandoned milestone 落在 12；f-abn-empty 落在 14
    const abnMilestones = index.allRows.find((r) => r.item.id === "f-abn")?.milestones ?? []
    const abnEmptyMilestones = index.allRows.find((r) => r.item.id === "f-abn-empty")?.milestones ?? []
    expect(abnMilestones[abnMilestones.length - 1]).toEqual({ kind: "abandoned", chapter: 12 })
    expect(abnEmptyMilestones[abnEmptyMilestones.length - 1]).toEqual({ kind: "abandoned", chapter: 14 })

    // 全部 statusFilter 分支 + unknown windowId 回退 + 非 all 窗口交叉筛选（含 abandoned 排除 & milestone 命中）
    expect(filterForeshadowingChainModel({ index, statusFilter: "open" }).rows.length).toBeGreaterThan(0)
    expect(filterForeshadowingChainModel({ index, statusFilter: "critical" }).rows.length).toBeGreaterThan(0)
    expect(filterForeshadowingChainModel({ index, statusFilter: "warning" }).rows.length).toBeGreaterThan(0)
    expect(filterForeshadowingChainModel({ index, statusFilter: "resolved" }).rows).toHaveLength(2)
    expect(filterForeshadowingChainModel({ index, statusFilter: "abandoned" }).rows).toHaveLength(2)
    expect(filterForeshadowingChainModel({ index, windowId: "missing-preset" }).viewStartChapter).toBe(index.minChapter)

    const volWin = index.presets.find((p) => p.kind === "volume" && p.start > 50)
    expect(volWin).toBeDefined()
    const inVol = filterForeshadowingChainModel({ index, windowId: volWin!.id })
    expect(inVol.rows.some((r) => r.item.id === "f-abn")).toBe(false)
    expect(inVol.rows.some((r) => r.item.id === "f-res")).toBe(true)

    // 三种排序：urgency / planted / recent + characterFilter + searchQuery
    const byUrgency = filterForeshadowingChainModel({ index, sortBy: "urgency" }).rows
    const byPlanted = filterForeshadowingChainModel({ index, sortBy: "planted" }).rows
    const byRecent = filterForeshadowingChainModel({ index, sortBy: "recent" }).rows
    expect(byUrgency[0]?.debtLevel).toBe("critical")
    expect(byPlanted[0]?.startChapter).toBeLessThanOrEqual(byPlanted[byPlanted.length - 1]!.startChapter)
    expect(byRecent[0]?.lastActiveChapter).toBeGreaterThanOrEqual(byRecent[byRecent.length - 1]!.lastActiveChapter)

    const byCharAndSearch = buildForeshadowingChainModel({
      items,
      anchor: 172,
      knownEntities: ["周恒"],
      characterFilter: "周恒",
      searchQuery: "灵脉仲裁案",
    })
    expect(byCharAndSearch.rows.map((r) => r.item.id)).toEqual(["f-res"])
  })

  it("buildForeshadowingTreeModel 与 Flow 图谱覆盖空树、仅回退枝干、三档卷步长、溢出置顶与 8 里程碑截断", () => {
    const emptyTree = buildForeshadowingTreeModel({
      rows: [],
      groupBy: "character",
      maxChapter: 10,
      fallbackLabel: "未归类",
      formatVolumeLabel: (i, s, e) => `V${i}:${s}-${e}`,
    })
    expect(emptyTree.branches).toEqual([])
    const emptyBase = buildForeshadowingFlowGraphBase({
      tree: emptyTree,
      expandedBranchIds: new Set(),
      rootTitle: "Root",
      totalOpen: 0,
      totalResolved: 0,
      totalCritical: 0,
    })
    expect(emptyBase.nodes).toEqual([])
    expect(applyForeshadowingFlowSelection(emptyBase, "any").nodes).toEqual([])

    // 仅包含 fallback 分支 -> defaultExpandedIds 命中兜底 branches[0]
    const fallbackChain = buildForeshadowingChainModel({
      items: [makeItem({ id: "solo", name: "无人物无主题单条", plantedChapter: 5 })],
      anchor: 10,
    })
    const fallbackTree = buildForeshadowingTreeModel({
      rows: fallbackChain.rows,
      groupBy: "character",
      maxChapter: 10,
      fallbackLabel: "未归类",
      formatVolumeLabel: (i, s, e) => `V${i}:${s}-${e}`,
    })
    expect(fallbackTree.defaultExpandedIds).toEqual(["char:__fallback__"])

    // 三档 volumeStep: <=90 (20), 91..240 (30), >240 (50)
    const volSmall = buildForeshadowingTreeModel({
      rows: fallbackChain.rows,
      groupBy: "volume",
      maxChapter: 50,
      fallbackLabel: "未归类",
      formatVolumeLabel: (i, s, e) => `V${i}:${s}-${e}`,
    })
    expect(volSmall.branches[0]?.label).toBe("V1:1-20")
    const volEpic = buildForeshadowingTreeModel({
      rows: fallbackChain.rows,
      groupBy: "volume",
      maxChapter: 300,
      fallbackLabel: "未归类",
      formatVolumeLabel: (i, s, e) => `V${i}:${s}-${e}`,
    })
    expect(volEpic.branches[0]?.label).toBe("V1:1-50")

    // 溢出分支 + 另一分支 + >8 里程碑截断（ov-1 为 warning 排首位，确保落在前 18 可见叶中）
    const overflowItems: Foreshadowing[] = [
      ...Array.from({ length: MAX_LEAVES_PER_BRANCH_CANVAS + 4 }, (_, idx) =>
        makeItem({
          id: `ov-${idx + 1}`,
          name: `主枝线索-${idx + 1}`,
          status: idx === 0 ? "advanced" : "planted",
          plantedChapter: idx === 0 ? 1 : 39,
          advancedChapters: idx === 0 ? [2, 3, 4, 5, 6, 7, 8, 9, 10] : [],
          relatedCharacters: ["甲主"],
        }),
      ),
      makeItem({ id: "other-1", name: "乙枝线索", plantedChapter: 5, relatedCharacters: ["乙配"] }),
    ]
    const ovChain = buildForeshadowingChainModel({ items: overflowItems, anchor: 40 })
    const ovTree = buildForeshadowingTreeModel({
      rows: ovChain.rows,
      groupBy: "character",
      maxChapter: 40,
      fallbackLabel: "未归类",
      formatVolumeLabel: (i, s, e) => `V${i}:${s}-${e}`,
    })
    const mainBranchId = ovTree.branches[0]!.id
    const otherBranchId = ovTree.branches[1]!.id

    // resolveOverflowPinnedItemId：null / 折叠态 / 前18内 / 超出18
    expect(resolveOverflowPinnedItemId(ovTree, new Set([mainBranchId]), null)).toBeNull()
    expect(resolveOverflowPinnedItemId(ovTree, new Set(), "ov-21")).toBeNull()
    expect(resolveOverflowPinnedItemId(ovTree, new Set([mainBranchId]), ovTree.branches[0]!.rows[0]!.item.id)).toBeNull()
    const tailId = ovTree.branches[0]!.rows[MAX_LEAVES_PER_BRANCH_CANVAS + 2]!.item.id
    expect(resolveOverflowPinnedItemId(ovTree, new Set([mainBranchId]), tailId)).toBe(tailId)

    // selectVisibleBranchRows: pinnedItemId 属于别的分支时返回 sliced
    const graphPinnedOther = buildForeshadowingFlowGraphBase({
      tree: ovTree,
      expandedBranchIds: new Set([mainBranchId, otherBranchId]),
      pinnedItemId: "other-1",
      rootTitle: "全书",
      totalOpen: ovChain.counts.open,
      totalResolved: 0,
      totalCritical: ovChain.counts.critical,
    })
    expect(graphPinnedOther.nodes.filter((n) => n.type === "overflowNode")).toHaveLength(1)

    // applyForeshadowingFlowSelection：未选中 / >8 里程碑截断到 8
    const unselected = applyForeshadowingFlowSelection(graphPinnedOther, null)
    expect(unselected.milestoneCount).toBe(0)
    const manyMs = applyForeshadowingFlowSelection(graphPinnedOther, "ov-1")
    expect(manyMs.milestoneCount).toBe(8)

    // buildForeshadowingFlowGraph 便捷包装 + pinnedItemId=null + theme 分组（含 fallback）+ 负数水位钳制
    expect(resolveForeshadowingWatermark([], -5)).toBe(1)
    const graphNoPin = buildForeshadowingFlowGraphBase({
      tree: ovTree,
      expandedBranchIds: new Set([mainBranchId]),
      pinnedItemId: null,
      rootTitle: "全书",
      totalOpen: ovChain.counts.open,
      totalResolved: 0,
      totalCritical: ovChain.counts.critical,
    })
    expect(graphNoPin.nodes.filter((n) => n.type === "overflowNode")).toHaveLength(1)

    const themeChain = buildForeshadowingChainModel({
      items: [
        makeItem({ id: "t-1", name: "星门契约线索", description: "星门秘密", status: "planted", plantedChapter: 2 }),
        makeItem({ id: "t-2", name: "星门残片", description: "星门线索", status: "planted", plantedChapter: 4 }),
        makeItem({ id: "t-3", name: "？", description: "", status: "planted", plantedChapter: 6 }),
      ],
      anchor: 10,
    })
    const themeTree = buildForeshadowingTreeModel({
      rows: themeChain.rows,
      groupBy: "theme",
      maxChapter: 10,
      fallbackLabel: "未归类主题",
      formatVolumeLabel: (i, s, e) => `V${i}:${s}-${e}`,
    })
    expect(themeTree.branches.some((b) => b.isFallback)).toBe(true)
    expect(themeTree.branches.some((b) => !b.isFallback)).toBe(true)

    const wrapped = buildForeshadowingFlowGraph({
      tree: ovTree,
      expandedBranchIds: new Set([mainBranchId]),
      selectedItemId: tailId,
      rootTitle: "全书",
      totalOpen: ovChain.counts.open,
      totalResolved: 0,
      totalCritical: ovChain.counts.critical,
    })
    expect(wrapped.nodes.some((n) => n.id === `leaf::${tailId}`)).toBe(true)
  })
})

describe("ForeshadowingPlotTreeCanvas 全节点类型、点击回调、暗黑主题与 AutoFit 覆盖", () => {
  const originalRaf = window.requestAnimationFrame
  const originalCancelRaf = window.cancelAnimationFrame

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isDark = false
    mocks.capturedFlowProps.length = 0
    window.requestAnimationFrame = (cb: FrameRequestCallback): number => {
      cb(0)
      return 42
    }
    window.cancelAnimationFrame = vi.fn()
  })

  afterEach(() => {
    cleanup()
    window.requestAnimationFrame = originalRaf
    window.cancelAnimationFrame = originalCancelRaf
  })

  it("渲染 5 种节点（全 debtLevel 与全 milestoneKind）、处理节点点击、切换明暗主题与 fitView 异常兜底", async () => {
    const chain = buildForeshadowingChainModel({ items: RICH_ITEMS, anchor: 172, knownEntities: ["白瞳", "周恒", "沈听寒"] })
    const tree = buildForeshadowingTreeModel({
      rows: chain.rows,
      groupBy: "character",
      maxChapter: 172,
      fallbackLabel: "未归类",
      formatVolumeLabel: (i, s, e) => `V${i}:${s}-${e}`,
    })
    const onToggleBranch = vi.fn()
    const onSelectItem = vi.fn()
    const onJumpToChapter = vi.fn()

    // 仅展开含 f-warn 的分支，以同时渲染 expanded 与 collapsed 分支
    const warnBranch = tree.branches.find((b) => b.rows.some((r) => r.item.id === "f-warn"))!
    const partialExpanded = new Set([warnBranch.id])
    const allExpanded = new Set(tree.branches.map((b) => b.id))

    const { rerender, unmount } = render(
      <ForeshadowingPlotTreeCanvas
        tall
        tree={tree}
        expandedBranchIds={partialExpanded}
        selectedItemId="f-warn"
        totalOpen={chain.counts.open}
        totalResolved={chain.counts.resolved}
        totalCritical={chain.counts.critical}
        onToggleBranch={onToggleBranch}
        onSelectItem={onSelectItem}
        onJumpToChapter={onJumpToChapter}
      />,
    )

    expect(screen.getByTestId("foreshadowing-tree-canvas").className).toContain("h-[540px]")
    expect(screen.getByTestId("mock-xyflow").className).toContain("light")

    // 点击 rootNode（无回调）、branchNode、leafNode、milestoneNode(非 overdue & overdue)
    fireEvent.click(screen.getByTestId("flow-node-root"))
    fireEvent.click(screen.getByTestId(`flow-node-branch::${tree.branches[0]!.id}`))
    expect(onToggleBranch).toHaveBeenCalledWith(tree.branches[0]!.id)

    fireEvent.click(screen.getByTestId("flow-node-leaf::f-warn"))
    expect(onSelectItem).toHaveBeenCalledWith("f-warn")

    // f-warn 里程碑: planted:10, advanced:25, advanced:60, overdue:172
    fireEvent.click(screen.getByTestId("flow-node-ms::f-warn::0"))
    expect(onJumpToChapter).toHaveBeenCalledWith(10)
    onJumpToChapter.mockClear()
    fireEvent.click(screen.getByTestId("flow-node-ms::f-warn::3"))
    expect(onJumpToChapter).not.toHaveBeenCalled()

    // 切换暗黑主题 + 展开全部分支（渲染 resolved / abandoned / normal 全部叶子与 resolved milestone）+ fitView 抛错捕获
    mocks.isDark = true
    mocks.fitView.mockRejectedValueOnce(new Error("viewport not ready"))
    rerender(
      <ForeshadowingPlotTreeCanvas
        tall={false}
        tree={tree}
        expandedBranchIds={allExpanded}
        selectedItemId="f-res"
        totalOpen={chain.counts.open}
        totalResolved={chain.counts.resolved}
        totalCritical={chain.counts.critical}
        onToggleBranch={onToggleBranch}
        onSelectItem={onSelectItem}
      />,
    )

    expect(screen.getByTestId("foreshadowing-tree-canvas").className).toContain("h-[380px]")
    expect(screen.getByTestId("mock-xyflow").className).toContain("dark")
    expect(screen.getByTestId("mock-minimap").getAttribute("data-mask")).toContain("rgba(15,23,42")

    // 不传 onJumpToChapter 点击 milestone 不报错
    fireEvent.click(screen.getByTestId("flow-node-ms::f-res::0"))

    // 选中 abandoned 伏笔以渲染 abandoned milestone
    rerender(
      <ForeshadowingPlotTreeCanvas
        tall={false}
        tree={tree}
        expandedBranchIds={allExpanded}
        selectedItemId="f-abn"
        totalOpen={chain.counts.open}
        totalResolved={chain.counts.resolved}
        totalCritical={chain.counts.critical}
        onToggleBranch={onToggleBranch}
        onSelectItem={onSelectItem}
      />,
    )
    expect(screen.getByTestId("flow-node-ms::f-abn::1")).toBeTruthy()

    // 1. 取消选中（milestoneEdges 为空，命中 styledBaseEdges 早返回与 milestoneKey 空串分支）
    rerender(
      <ForeshadowingPlotTreeCanvas
        tall={false}
        tree={tree}
        expandedBranchIds={allExpanded}
        selectedItemId={null}
        totalOpen={chain.counts.open}
        totalResolved={chain.counts.resolved}
        totalCritical={chain.counts.critical}
        onToggleBranch={onToggleBranch}
        onSelectItem={onSelectItem}
      />,
    )

    // 2. fitKey 不变但 fitView 引用变化，命中 FlowViewportAutoFit prevKeyRef === fitKey 早返回
    const freshFitView = vi.fn(async () => true)
    mocks.fitView = freshFitView
    rerender(
      <ForeshadowingPlotTreeCanvas
        tall
        tree={tree}
        expandedBranchIds={allExpanded}
        selectedItemId={null}
        totalOpen={chain.counts.open}
        totalResolved={chain.counts.resolved}
        totalCritical={chain.counts.critical}
        onToggleBranch={onToggleBranch}
        onSelectItem={onSelectItem}
      />,
    )
    expect(freshFitView).not.toHaveBeenCalled()

    // 3. 超过 18 条叶子的溢出分支，渲染 OverflowTreeNode 与 BranchTreeNode hiddenCount 徽章
    const overflowItems = Array.from({ length: MAX_LEAVES_PER_BRANCH_CANVAS + 3 }, (_, i) =>
      makeItem({
        id: `canvas-ov-${i}`,
        name: `溢出伏笔-${i}`,
        status: "planted",
        plantedChapter: 35,
        relatedCharacters: ["白瞳"],
      }),
    )
    const ovChain = buildForeshadowingChainModel({ items: overflowItems, anchor: 40, knownEntities: ["白瞳"] })
    const ovTree = buildForeshadowingTreeModel({
      rows: ovChain.rows,
      groupBy: "character",
      maxChapter: 40,
      fallbackLabel: "未归类",
      formatVolumeLabel: (i, s, e) => `V${i}:${s}-${e}`,
    })
    const ovBranchId = ovTree.branches[0]!.id
    rerender(
      <ForeshadowingPlotTreeCanvas
        tall
        tree={ovTree}
        expandedBranchIds={new Set([ovBranchId])}
        selectedItemId={null}
        totalOpen={ovChain.counts.open}
        totalResolved={0}
        totalCritical={0}
        onToggleBranch={onToggleBranch}
        onSelectItem={onSelectItem}
      />,
    )
    expect(screen.getByTestId(`overflow-node-${ovBranchId}`)).toBeTruthy()
    expect(screen.getByTestId(`branch-overflow-badge-${ovBranchId}`)).toBeTruthy()
    unmount()
  })
})

describe("ForeshadowingStudioView 全量分支覆盖（实体发现/清理/新建/编辑/废弃/错误重试）", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.project = { id: "p1", name: "测试小说", path: "C:/proj" }
    mocks.fileTree = []
    mocks.dataVersion = 0
    mocks.findChapterFileByNumber.mockImplementation(async (_p: string, ch: number) => `C:/proj/wiki/chapters/${String(ch).padStart(3, "0")}.md`)
    mocks.loadCharacterStates.mockResolvedValue({ characters: [], lastUpdated: "" })
    mocks.listEntityFiles.mockResolvedValue([])
    mocks.readFile.mockResolvedValue("")
    mocks.loadForeshadowingTracker.mockResolvedValue({
      items: RICH_ITEMS.map((i) => ({ ...i, advancedChapters: [...i.advancedChapters] })),
      lastUpdated: "2026-12-11T00:00:00Z",
    })
    mocks.saveForeshadowingTracker.mockResolvedValue(undefined)
  })

  afterEach(() => cleanup())

  it("空 fileTree 回退 listEntityFiles、读取扁平实体（array/tags/无标题/非人物/读错）、默认 loader/saver 与完整 CRUD + 清理面板", async () => {
    mocks.loadCharacterStates.mockResolvedValueOnce({
      characters: [{ characterName: "沈听寒" }, { characterName: "A" }],
      lastUpdated: "",
    })
    mocks.listEntityFiles.mockResolvedValueOnce([
      { name: "白瞳.md", path: "C:/proj/wiki/entities/characters/白瞳.md" },
      { name: "index.md", path: "C:/proj/wiki/entities/characters/index.md" },
      { name: "x.md", path: "C:/proj/wiki/entities/x.md" },
      { name: "天枢.md", path: "C:/proj/wiki/entities/天枢.md" },
      { name: "无标题实体.md", path: "C:/proj/wiki/entities/无标题实体.md" },
      { name: "城北.md", path: "C:/proj/wiki/entities/城北.md" },
      { name: "无头.md", path: "C:/proj/wiki/entities/无头.md" },
      { name: "坏文件.md", path: "C:/proj/wiki/entities/坏文件.md" },
      { name: "001.md", path: "C:/proj/wiki/chapters/001.md" },
    ])
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("天枢.md")) return "---\nentity_subtype:\n  - organization\ntitle: 天枢风控\n---\nbody"
      if (p.endsWith("无标题实体.md")) return "---\ntags:\n  - character\n---\nbody"
      if (p.endsWith("城北.md")) return "---\ntype: location\ntitle: 城北\n---\nbody"
      if (p.endsWith("无头.md")) return "纯正文无 frontmatter"
      if (p.endsWith("坏文件.md")) throw new Error("read fail")
      return ""
    })

    // 构造含噪声与陈旧条目的 store 以覆盖 cleanupNoiseCount / cleanupStaleCount
    mocks.loadForeshadowingTracker.mockResolvedValue({
      items: [
        ...RICH_ITEMS.map((i) => ({ ...i, advancedChapters: [...i.advancedChapters] })),
        makeItem({ id: "f-noise", name: "？", description: "测试", status: "planted", plantedChapter: 1 }),
      ],
      lastUpdated: "2026-12-11T00:00:00Z",
    })

    render(<ForeshadowingStudioView />)

    await waitFor(() => expect(screen.getByTestId("foreshadowing-studio-kpis")).toBeTruthy())
    expect(mocks.listEntityFiles).toHaveBeenCalledTimes(1)

    // 筛选栏：搜索 + 角色过滤 + 状态过滤
    fireEvent.change(screen.getByTestId("studio-search-input"), { target: { value: "仲裁" } })
    fireEvent.change(screen.getByTestId("studio-search-input"), { target: { value: "" } })
    fireEvent.change(screen.getByTestId("studio-character-select"), { target: { value: "白瞳" } })
    fireEvent.change(screen.getByTestId("studio-character-select"), { target: { value: "" } })
    fireEvent.click(screen.getByTestId("studio-status-open"))
    fireEvent.click(screen.getByTestId("studio-status-all"))

    // 清理面板打开与关闭
    fireEvent.click(screen.getByTestId("studio-cleanup-btn"))
    expect(screen.getByTestId("foreshadowing-cleanup-panel")).toBeTruthy()
    fireEvent.click(screen.getByTestId("foreshadowing-cleanup-close"))
    expect(screen.queryByTestId("foreshadowing-cleanup-panel")).toBeNull()

    // 新建表单：打开 -> 取消 -> 再打开 -> 填写并提交
    fireEvent.click(screen.getByTestId("studio-add-btn"))
    expect(screen.getByTestId("foreshadowing-editor-form")).toBeTruthy()
    fireEvent.click(screen.getByTestId("foreshadowing-form-cancel"))
    expect(screen.queryByTestId("foreshadowing-editor-form")).toBeNull()

    fireEvent.click(screen.getByTestId("studio-add-btn"))
    fireEvent.change(screen.getByTestId("foreshadowing-form-name"), { target: { value: "新建终极伏笔" } })
    fireEvent.submit(screen.getByTestId("foreshadowing-editor-form"))
    await waitFor(() => expect(mocks.saveForeshadowingTracker).toHaveBeenCalledTimes(1))

    // 选中 f-crit -> 推进 -> 跳章（成功 / 未找到 / 抛错）-> 回收 -> 打开编辑并成功提交 -> 标记废弃
    fireEvent.click(screen.getByText("道契司违约仲裁协议"))
    await waitFor(() => expect(screen.getByTestId("foreshadowing-studio-inspector")).toBeTruthy())

    fireEvent.click(screen.getByTestId("inspector-advance-btn"))
    await waitFor(() => expect(mocks.saveForeshadowingTracker).toHaveBeenCalledTimes(2))

    // 章节跳转：找到文件 / 返回 null / 抛错捕获
    fireEvent.click(screen.getByTestId("inspector-jump-ch-1"))
    await waitFor(() => {
      expect(mocks.setSelectedFile).toHaveBeenCalledWith("C:/proj/wiki/chapters/001.md")
      expect(mocks.setActiveView).toHaveBeenCalledWith("wiki")
    })
    mocks.findChapterFileByNumber.mockResolvedValueOnce(null)
    fireEvent.click(screen.getByTestId("inspector-jump-ch-1"))
    await waitFor(() => expect(mocks.findChapterFileByNumber).toHaveBeenCalledTimes(2))

    mocks.findChapterFileByNumber.mockRejectedValueOnce(new Error("chapter jump boom"))
    fireEvent.click(screen.getByTestId("inspector-jump-ch-1"))
    await waitFor(() => expect(screen.getByTestId("foreshadowing-save-error")).toBeTruthy())

    fireEvent.click(screen.getByTestId("inspector-edit-btn"))
    fireEvent.change(screen.getByTestId("foreshadowing-form-notes"), { target: { value: "已更新备注" } })
    fireEvent.submit(screen.getByTestId("foreshadowing-editor-form"))
    await waitFor(() => expect(mocks.saveForeshadowingTracker).toHaveBeenCalledTimes(3))

    fireEvent.click(screen.getByTestId("inspector-resolve-btn"))
    await waitFor(() => expect(mocks.saveForeshadowingTracker).toHaveBeenCalledTimes(4))

    // 选中 f-warn -> 废弃 -> 再选中 f-norm -> 删除（清空选中态）
    fireEvent.click(screen.getByText("道契司秘密档案 AlphaCore"))
    fireEvent.click(screen.getByTestId("inspector-abandon-btn"))
    await waitFor(() => expect(mocks.saveForeshadowingTracker).toHaveBeenCalledTimes(5))

    fireEvent.click(screen.getByText("AlphaCore 近期线索"))
    fireEvent.click(screen.getByTestId("inspector-delete-btn"))
    await waitFor(() => {
      expect(mocks.saveForeshadowingTracker).toHaveBeenCalledTimes(6)
      expect(screen.queryByTestId("foreshadowing-studio-inspector")).toBeNull()
    })

    // 切到剧情树视图再切到清单视图并选中条目、关闭检查器
    fireEvent.click(screen.getByTestId("studio-tab-tree"))
    await waitFor(() => expect(screen.getByTestId("foreshadowing-tree-canvas")).toBeTruthy())
    fireEvent.click(screen.getByTestId("studio-tab-list"))
    expect(screen.getByTestId("foreshadowing-studio-list")).toBeTruthy()
    fireEvent.click(screen.getByText("道契司违约仲裁协议"))
    const inspector = screen.getByTestId("foreshadowing-studio-inspector")
    const closeBtn = inspector.querySelector("button[aria-label]")
    if (closeBtn) fireEvent.click(closeBtn)
  })

  it("覆盖 fileTree 嵌套解析、graphLoader 失败、loadCharacterStates/listEntityFiles 失败、加载失败重试与切项目重置", async () => {
    mocks.fileTree = [
      {
        name: "wiki",
        path: "C:/proj/wiki",
        is_dir: true,
        children: [
          { name: "emptyDir", path: "C:/proj/wiki/emptyDir", is_dir: true },
          { name: "readme.txt", path: "C:/proj/wiki/readme.txt", is_dir: false },
          { name: "c.md", path: "C:/proj/wiki/entities/characters/x.md", is_dir: false },
          { name: "ch.md", path: "C:/proj/wiki/entities/characters/甲角色.md", is_dir: false },
          { name: "fl.md", path: "C:/proj/wiki/entities/乙扁平.md", is_dir: false },
        ],
      },
    ]
    mocks.loadCharacterStates.mockRejectedValueOnce(new Error("states err"))
    mocks.readFile.mockResolvedValueOnce("---\ntype: character\ntitle: 乙扁平\n---\n")

    const loader = vi
      .fn<(p: string) => Promise<ForeshadowingStore>>()
      .mockRejectedValueOnce(new Error("tracker load boom"))
      .mockResolvedValue({ items: RICH_ITEMS.slice(0, 2), lastUpdated: "" })
    const graphLoader = vi.fn(async () => {
      throw new Error("graph boom")
    })

    const { rerender } = render(<ForeshadowingStudioView loader={loader} graphLoader={graphLoader} />)

    await waitFor(() => expect(screen.getByTestId("foreshadowing-load-error")).toBeTruthy())
    // 点击重试 -> 加载成功
    fireEvent.click(screen.getByTestId("foreshadowing-retry-btn"))
    await waitFor(() => expect(screen.getByTestId("foreshadowing-studio-kpis")).toBeTruthy())

    // 移除 graphLoader 走 lightweight + 切项目路径触发 resetUi 与 listEntityFiles 异常分支
    mocks.fileTree = []
    mocks.loadCharacterStates.mockRejectedValueOnce(new Error("states err 2"))
    mocks.listEntityFiles.mockRejectedValueOnce(new Error("list err"))
    mocks.project = { id: "p2", name: "第二本", path: "C:/proj2" }
    rerender(<ForeshadowingStudioView loader={loader} />)
    await waitFor(() => expect(loader).toHaveBeenCalledWith("C:/proj2"))

    // 切到空项目
    mocks.project = null
    rerender(<ForeshadowingStudioView loader={loader} />)
    expect(screen.getByTestId("foreshadowing-studio-no-project")).toBeTruthy()
  })

  it("覆盖 graphLoader 成功提取人物/组织、编辑目标消失 notFound 校验与跨项目陈旧跳章丢弃", async () => {
    const graphLoader = vi.fn(async () => ({
      nodes: [
        { label: "沈听寒", type: "character" },
        { label: "天枢阁", type: "organization" },
        { label: "甲", type: "character" },
        { label: "法宝", type: "item" },
      ],
    }))
    const loader = vi
      .fn<(p: string) => Promise<ForeshadowingStore>>()
      .mockResolvedValueOnce({ items: [RICH_ITEMS[0]!], lastUpdated: "2026-12-11T00:00:00Z" })
      .mockResolvedValueOnce({ items: [], lastUpdated: "2026-12-11T00:00:01Z" })
      .mockResolvedValue({ items: [RICH_ITEMS[0]!], lastUpdated: "2026-12-11T00:00:02Z" })

    const { rerender, unmount } = render(<ForeshadowingStudioView loader={loader} graphLoader={graphLoader} />)
    await waitFor(() => expect(screen.getByTestId("foreshadowing-studio-kpis")).toBeTruthy())
    expect(graphLoader).toHaveBeenCalledWith("C:/proj")

    // 打开编辑表单后外部刷新使目标条目消失 -> 提交命中 !editingItem notFound 分支
    fireEvent.click(screen.getByText("道契司违约仲裁协议"))
    fireEvent.click(screen.getByTestId("inspector-edit-btn"))
    expect(screen.getByTestId("foreshadowing-editor-form")).toBeTruthy()

    mocks.dataVersion = 9
    rerender(<ForeshadowingStudioView loader={loader} graphLoader={graphLoader} />)
    await waitFor(() => expect(loader).toHaveBeenCalledTimes(2))

    fireEvent.change(screen.getByTestId("foreshadowing-form-name"), { target: { value: "幽灵条目" } })
    await act(async () => {
      fireEvent.submit(screen.getByTestId("foreshadowing-editor-form"))
    })
    await waitFor(() => {
      expect(screen.queryByTestId("foreshadowing-editor-form")).toBeNull()
      expect(screen.getByTestId("foreshadowing-save-error")).toBeTruthy()
    })
    unmount()

    // 悬空跳章在切换项目后才返回/报错 -> 被 activeProjectPathRef 守卫丢弃
    const jumpLoader = vi.fn(async () => ({ items: [RICH_ITEMS[0]!], lastUpdated: "2026-12-11T00:00:02Z" }))
    const second = render(<ForeshadowingStudioView loader={jumpLoader} graphLoader={graphLoader} />)
    await waitFor(() => expect(screen.getByText("道契司违约仲裁协议")).toBeTruthy())

    let resolveJump!: (p: string | null) => void
    let rejectJump!: (e: Error) => void
    mocks.findChapterFileByNumber
      .mockImplementationOnce(() => new Promise((r) => { resolveJump = r }))
      .mockImplementationOnce(() => new Promise((_r, rej) => { rejectJump = rej }))

    fireEvent.click(screen.getByText("道契司违约仲裁协议"))
    fireEvent.click(screen.getByTestId("inspector-jump-ch-1"))
    fireEvent.click(screen.getByTestId("inspector-jump-ch-1"))

    mocks.project = { id: "p3", name: "第三本", path: "C:/proj3" }
    second.rerender(<ForeshadowingStudioView loader={jumpLoader} graphLoader={graphLoader} />)
    await act(async () => {
      resolveJump("C:/proj/wiki/chapters/001.md")
      rejectJump(new Error("stale jump error"))
      await Promise.resolve()
    })
    expect(mocks.setSelectedFile).not.toHaveBeenCalled()
    second.unmount()
  })
})

describe("foreshadowing-widgets 全组件与分支覆盖", () => {
  afterEach(() => cleanup())

  it("ForeshadowingFilterBar 渲染四档并响应点击", () => {
    const onSelect = vi.fn()
    const buckets = bucketForeshadowings(RICH_ITEMS)
    render(
      <ForeshadowingFilterBar activeFilter="unresolved" buckets={buckets} onSelectFilter={onSelect} />,
    )
    fireEvent.click(screen.getByTestId("foreshadowing-filter-all"))
    fireEvent.click(screen.getByTestId("foreshadowing-filter-resolved"))
    fireEvent.click(screen.getByTestId("foreshadowing-filter-abandoned"))
    expect(onSelect).toHaveBeenNthCalledWith(1, "all")
    expect(onSelect).toHaveBeenNthCalledWith(2, "resolved")
    expect(onSelect).toHaveBeenNthCalledWith(3, "abandoned")
  })

  it("ForeshadowingEditorForm 覆盖校验错误清除、全部字段输入、resolved/abandoned 锁定、saving 状态与 resetKey 重置", async () => {
    const onSubmit = vi.fn(async () => true)
    const onCancel = vi.fn()

    const { rerender } = render(
      <ForeshadowingEditorForm
        mode="create"
        initialDraft={createEmptyFormDraft(10)}
        resetKey="create-1"
        existingItems={RICH_ITEMS}
        saving={false}
        onSubmit={onSubmit}
        onCancel={onCancel}
      />,
    )

    // 空名称提交触发校验错误
    fireEvent.submit(screen.getByTestId("foreshadowing-editor-form"))
    expect(screen.getByTestId("foreshadowing-form-error")).toBeTruthy()
    expect(onSubmit).not.toHaveBeenCalled()

    // 依次触发每个输入字段的 formError 清除分支
    fireEvent.change(screen.getByTestId("foreshadowing-form-name"), { target: { value: " " } })
    expect(screen.queryByTestId("foreshadowing-form-error")).toBeNull()

    fireEvent.submit(screen.getByTestId("foreshadowing-editor-form"))
    fireEvent.change(screen.getByTestId("foreshadowing-form-status"), { target: { value: "resolved" } })
    expect(screen.queryByTestId("foreshadowing-form-error")).toBeNull()

    fireEvent.submit(screen.getByTestId("foreshadowing-editor-form"))
    fireEvent.change(screen.getByTestId("foreshadowing-form-planted-chapter"), { target: { value: "2" } })
    expect(screen.queryByTestId("foreshadowing-form-error")).toBeNull()

    fireEvent.submit(screen.getByTestId("foreshadowing-editor-form"))
    fireEvent.change(screen.getByTestId("foreshadowing-form-resolved-chapter"), { target: { value: "12" } })
    expect(screen.queryByTestId("foreshadowing-form-error")).toBeNull()

    fireEvent.submit(screen.getByTestId("foreshadowing-editor-form"))
    fireEvent.change(screen.getByTestId("foreshadowing-form-advanced-chapters"), { target: { value: "5, 8" } })
    expect(screen.queryByTestId("foreshadowing-form-error")).toBeNull()

    fireEvent.submit(screen.getByTestId("foreshadowing-editor-form"))
    fireEvent.change(screen.getByTestId("foreshadowing-form-description"), { target: { value: "描述" } })
    expect(screen.queryByTestId("foreshadowing-form-error")).toBeNull()

    fireEvent.submit(screen.getByTestId("foreshadowing-editor-form"))
    fireEvent.change(screen.getByTestId("foreshadowing-form-notes"), { target: { value: "备注" } })
    expect(screen.queryByTestId("foreshadowing-form-error")).toBeNull()

    fireEvent.change(screen.getByTestId("foreshadowing-form-related-characters"), { target: { value: "白瞳" } })
    fireEvent.change(screen.getByTestId("foreshadowing-form-related-events"), { target: { value: "大事件" } })

    // 切回非 resolved 清空 resolvedChapter，再设回 resolved 并提交有效表单
    fireEvent.change(screen.getByTestId("foreshadowing-form-status"), { target: { value: "advanced" } })
    expect((screen.getByTestId("foreshadowing-form-resolved-chapter") as HTMLInputElement).value).toBe("")
    fireEvent.change(screen.getByTestId("foreshadowing-form-name"), { target: { value: "完整新伏笔" } })
    await act(async () => {
      fireEvent.submit(screen.getByTestId("foreshadowing-editor-form"))
    })
    expect(onSubmit).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("foreshadowing-form-cancel"))
    expect(onCancel).toHaveBeenCalledTimes(1)

    // edit + abandoned 锁定 + saving=true + resetKey 切换
    rerender(
      <ForeshadowingEditorForm
        mode="edit"
        initialDraft={foreshadowingToFormDraft(RICH_ITEMS[6]!)}
        resetKey="edit-abn"
        existingItems={RICH_ITEMS}
        editingId="f-abn"
        currentStatus="abandoned"
        saving
        onSubmit={onSubmit}
        onCancel={onCancel}
      />,
    )
    expect((screen.getByTestId("foreshadowing-form-status") as HTMLSelectElement).disabled).toBe(true)
    expect(screen.getByTestId("foreshadowing-form-submit").textContent).toContain("novel.foreshadowing.saving")
  })

  it("ForeshadowingGanttChart 覆盖全部状态色阶、推进点与 >60 行截断提示", () => {
    const bulk: Foreshadowing[] = [
      ...RICH_ITEMS,
      ...Array.from({ length: FORESHADOWING_GANTT_MAX_ROWS }, (_, i) =>
        makeItem({
          id: `g-${i}`,
          name: `甘特条目-${i}`,
          status: i % 2 === 0 ? "planted" : "advanced",
          plantedChapter: 165,
          advancedChapters: i === 1 ? (undefined as unknown as number[]) : [],
        }),
      ),
    ]
    render(<ForeshadowingGanttChart items={bulk} />)
    expect(screen.getByTestId("foreshadowing-gantt")).toBeTruthy()
    expect(screen.getByTestId("foreshadowing-gantt-row-f-crit").getAttribute("data-overdue")).toBe("critical")
    expect(screen.getByTestId("foreshadowing-gantt-row-f-warn").getAttribute("data-overdue")).toBe("warning")
    expect(screen.getByTestId("foreshadowing-gantt-row-f-res")).toBeTruthy()
    expect(screen.getByTestId("foreshadowing-gantt-row-f-abn")).toBeTruthy()
    expect(screen.getByTestId("foreshadowing-gantt-row-f-norm")).toBeTruthy()
    expect(screen.getByTestId("foreshadowing-gantt-row-f-adv-norm")).toBeTruthy()
    expect(document.body.textContent).toContain(`…还有${bulk.length - FORESHADOWING_GANTT_MAX_ROWS}条`)
  })

  it("ForeshadowingCard 与 ForeshadowingStatusSection 覆盖全状态卡片、未知状态兜底、原位编辑与空/缺章分组", async () => {
    const onOpenChapter = vi.fn()
    const onStartEdit = vi.fn()
    const onCancelEdit = vi.fn()
    const onSubmitEdit = vi.fn(async () => true)
    const onResolve = vi.fn(async () => undefined)
    const onAbandon = vi.fn(async () => undefined)
    const onDelete = vi.fn(async () => undefined)

    const unknownItem = makeItem({
      id: "f-weird",
      name: "未知状态卡片",
      status: "legacy_unknown" as unknown as ForeshadowingStatus,
      plantedChapter: 3,
      relatedCharacters: ["白瞳"],
      relatedEvents: ["旧案"],
      advancedChapters: [4],
      description: "详细描述",
      notes: "内部备注",
    })
    const sparseCard = {
      id: "f-sparse",
      name: "稀疏卡片",
      description: "",
      status: "resolved" as const,
      plantedChapter: 1,
      resolvedChapter: 5,
      notes: "",
    } as unknown as Foreshadowing

    render(
      <>
        <ForeshadowingStatusSection
          title="未解决"
          headingClassName="text-warning"
          count={3}
          groups={[
            { chapter: 3, items: [unknownItem, RICH_ITEMS[6]!] },
            { chapter: undefined, items: [sparseCard] },
            { chapter: 9, items: undefined as unknown as Foreshadowing[] },
          ]}
          chapterLabelKey="novel.foreshadowing.plantedAt"
          openChapterKey="novel.foreshadowing.openChapter"
          sectionTestId="sec-unresolved"
          saving={false}
          editingItemId="f-weird"
          existingItems={[unknownItem, RICH_ITEMS[6]!, sparseCard]}
          onOpenChapter={onOpenChapter}
          onStartEdit={onStartEdit}
          onCancelEdit={onCancelEdit}
          onSubmitEdit={onSubmitEdit}
          onResolve={onResolve}
          onAbandon={onAbandon}
          onDelete={onDelete}
        />
        <ForeshadowingCard
          item={RICH_ITEMS[1]!}
          saving={false}
          isEditing={false}
          existingItems={RICH_ITEMS}
          initialEditDraft={foreshadowingToFormDraft(RICH_ITEMS[1]!)}
          onStartEdit={onStartEdit}
          onCancelEdit={onCancelEdit}
          onSubmitEdit={onSubmitEdit}
          onResolve={onResolve}
          onAbandon={onAbandon}
          onDelete={onDelete}
        />
      </>,
    )

    // 点击有效章号头与 undefined 章号头
    fireEvent.click(screen.getByLabelText("novel.foreshadowing.plantedAt:3"))
    expect(onOpenChapter).toHaveBeenCalledWith(3)
    onOpenChapter.mockClear()
    fireEvent.click(screen.getByLabelText("novel.foreshadowing.plantedAt:?"))
    expect(onOpenChapter).not.toHaveBeenCalled()

    // 卡片操作按钮：edit / resolve / abandon / delete
    fireEvent.click(screen.getByTestId("foreshadowing-edit-f-warn"))
    expect(onStartEdit).toHaveBeenCalledWith(RICH_ITEMS[1])
    fireEvent.click(screen.getByTestId("foreshadowing-resolve-f-warn"))
    expect(onResolve).toHaveBeenCalledWith("f-warn")
    fireEvent.click(screen.getByTestId("foreshadowing-abandon-f-warn"))
    expect(onAbandon).toHaveBeenCalledWith("f-warn")
    fireEvent.click(screen.getByTestId("foreshadowing-delete-f-warn"))
    expect(onDelete).toHaveBeenCalledWith("f-warn")

    // 原位编辑表单提交
    await act(async () => {
      fireEvent.submit(screen.getByTestId("foreshadowing-editor-form"))
    })
    expect(onSubmitEdit).toHaveBeenCalledWith("f-weird", expect.anything())
  })

  it("高缩放 layoutScale=1.3 按比例扩展节点间距且窗口 ResizeObserver 触发自适应 fitView", async () => {
    const chain = buildForeshadowingChainModel({ items: RICH_ITEMS, knownEntities: ["林渊", "苏青"] })
    const tree = buildForeshadowingTreeModel({
      rows: chain.rows,
      groupBy: "character",
      maxChapter: chain.maxChapter,
      fallbackLabel: "未归类",
      formatVolumeLabel: (idx, start, end) => `第${idx}卷(${start}-${end})`,
    })
    const expanded = new Set(tree.branches.map((b) => b.id))

    const normal = buildForeshadowingFlowGraph({
      tree,
      expandedBranchIds: expanded,
      selectedItemId: "f-warn",
      rootTitle: "主脉",
      totalOpen: chain.counts.open,
      totalResolved: chain.counts.resolved,
      totalCritical: chain.counts.critical,
      layoutScale: 1,
    })
    const scaled = buildForeshadowingFlowGraph({
      tree,
      expandedBranchIds: expanded,
      selectedItemId: "f-warn",
      rootTitle: "主脉",
      totalOpen: chain.counts.open,
      totalResolved: chain.counts.resolved,
      totalCritical: chain.counts.critical,
      layoutScale: 1.3,
    })

    const normalBranch = normal.nodes.find((n) => n.type === "branchNode")!
    const scaledBranch = scaled.nodes.find((n) => n.type === "branchNode")!
    const normalLeaf = normal.nodes.find((n) => n.type === "leafNode")!
    const scaledLeaf = scaled.nodes.find((n) => n.type === "leafNode")!
    expect(scaledBranch.position.x).toBeGreaterThan(normalBranch.position.x)
    expect(scaledLeaf.position.x).toBeGreaterThan(normalLeaf.position.x)

    let resizeCb: ResizeObserverCallback | null = null
    class TrackingResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCb = cb
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    const origRO = globalThis.ResizeObserver
    const origRaf = window.requestAnimationFrame
    vi.stubGlobal("ResizeObserver", TrackingResizeObserver)
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    }

    try {
      mocks.fitView.mockClear()
      render(
        <ForeshadowingPlotTreeCanvas
          tall
          tree={tree}
          expandedBranchIds={expanded}
          selectedItemId="f-warn"
          totalOpen={chain.counts.open}
          totalResolved={chain.counts.resolved}
          totalCritical={chain.counts.critical}
          onToggleBranch={vi.fn()}
          onSelectItem={vi.fn()}
        />,
      )

      expect(screen.getByTestId("foreshadowing-tree-canvas").className).toContain("100dvh")
      const fireResize = (width: number, height: number) => {
        resizeCb?.(
          [{ contentRect: { width, height } } as ResizeObserverEntry],
          {} as ResizeObserver,
        )
      }
      fireResize(0, 0)
      fireResize(1200, 540)
      fireResize(1202, 541)
      expect(mocks.fitView).toHaveBeenCalledTimes(0)
      fireResize(1880, 920)
      expect(mocks.fitView).toHaveBeenCalledTimes(1)
    } finally {
      window.requestAnimationFrame = origRaf
      if (origRO === undefined) Reflect.deleteProperty(globalThis, "ResizeObserver")
      else vi.stubGlobal("ResizeObserver", origRO)
    }
  })
})
