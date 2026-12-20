// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, within } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import type { SubplotBoardStore } from "@/lib/novel/canon"
import type { OutlineModel } from "@/lib/novel/director"
import type { Foreshadowing } from "@/lib/novel/memory"
import {
  appendSubplotProgressInStore,
  buildStorylineKpis,
  computeSwimlaneSpan,
  deleteSubplotFromStore,
  deriveMainArcTracks,
  deriveSubplotTracks,
  filterStorylineTracks,
  splitStorylineCharacters,
  updateSubplotStatusInStore,
  upsertSubplotInStore,
  type StorylineTrackItem,
} from "./storyline-studio-model"

const mocks = vi.hoisted(() => ({
  project: { name: "测试长篇", path: "/book" } as { name: string; path: string } | null,
  dataVersion: 1,
  setActiveView: vi.fn(),
  setSelectedFile: vi.fn(),
  bumpDataVersion: vi.fn(),
  findChapterFileByNumber: vi.fn(async (_p: string, n: number): Promise<string | null> => `/book/wiki/chapters/ch${n}.md`),
  loadSubplotBoard: vi.fn(async (): Promise<SubplotBoardStore> => ({ lastUpdated: "2026-12-10", items: [] })),
  saveSubplotBoard: vi.fn(async (_p: string, _s: SubplotBoardStore): Promise<void> => undefined),
  loadOutlineModel: vi.fn(async (): Promise<{ model: OutlineModel | null }> => ({ model: null })),
  loadForeshadowingTracker: vi.fn(async (): Promise<{ items: Foreshadowing[] }> => ({ items: [] })),
  listSnapshots: vi.fn(async (): Promise<number[]> => []),
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (sel: (s: {
    project: { name: string; path: string } | null
    dataVersion: number
    setActiveView: typeof mocks.setActiveView
    setSelectedFile: typeof mocks.setSelectedFile
    bumpDataVersion: typeof mocks.bumpDataVersion
  }) => unknown) =>
    sel({
      project: mocks.project,
      dataVersion: mocks.dataVersion,
      setActiveView: mocks.setActiveView,
      setSelectedFile: mocks.setSelectedFile,
      bumpDataVersion: mocks.bumpDataVersion,
    }),
}))

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    loadSubplotBoard: () => mocks.loadSubplotBoard(),
    saveSubplotBoard: (p: string, s: SubplotBoardStore) => mocks.saveSubplotBoard(p, s),
  }
})
vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    findChapterFileByNumber: (p: string, n: number) => mocks.findChapterFileByNumber(p, n),
    listSnapshots: () => mocks.listSnapshots(),
  }
})
vi.mock("@/lib/novel/director", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/director")>()
  return {
    ...actual,
    loadOutlineModel: () => mocks.loadOutlineModel(),
  }
})
vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadForeshadowingTracker: () => mocks.loadForeshadowingTracker(),
  }
})

import { StorylineStudioView } from "./storyline-studio-view"
import { StorylineInspectorDrawer, StorylineKpiBar, StorylineStageBoard, StorylineSwimlaneBoard } from "./storyline-studio-panels"

setupDomGlobals()

function makeForeshadowings(): Foreshadowing[] {
  return [
    {
      id: "f-1",
      name: "母亲遗嘱残页",
      description: "林渊在城北档案室找到的契约编号",
      status: "planted",
      plantedChapter: 2,
      advancedChapters: [],
      relatedCharacters: ["林渊"],
      relatedEvents: [],
      notes: "",
    },
    {
      id: "f-2",
      name: "天枢风控密令",
      description: "周恒暗中签发的追讨协议",
      status: "advanced",
      plantedChapter: 4,
      advancedChapters: [7],
      relatedCharacters: ["周恒"],
      relatedEvents: [],
      notes: "",
    },
  ]
}

function makeRichOutline(): OutlineModel {
  return {
    schemaVersion: 2,
    updatedAt: "2026-12-10",
    volumes: [
      {
        number: 2,
        title: "第二卷 暗流",
        arc: "",
        chapters: [
          {
            id: "v02c015",
            volume: 2,
            chapter: 15,
            title: "",
            pov: "林渊",
            arc: "",
            entities: ["林渊"],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "", scenes: [], emotion: "" },
            updatedAt: "2026-12-10",
          },
        ],
      },
      {
        number: 3,
        title: "",
        arc: "",
        chapters: [],
      },
      {
        number: 4,
        title: "",
        arc: "",
        chapters: [
          {
            id: "v04c025",
            volume: 4,
            chapter: 25,
            title: "终局章",
            pov: "林渊",
            arc: "",
            entities: ["A", "B", "C", "D", "E", "F", "G", "H", "I", ""],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "", scenes: [], emotion: "" },
            updatedAt: "2026-12-10",
          },
        ],
      },
      {
        number: 1,
        title: "第一卷 潜龙",
        arc: "立稳根基",
        chapters: [
          {
            id: "v01c008",
            volume: 1,
            chapter: 8,
            title: "破局",
            pov: "林渊",
            arc: "立稳根基",
            entities: ["林渊", "周恒"],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "反制风控", scenes: [], emotion: "" },
            updatedAt: "2026-12-10",
          },
          {
            id: "v01c001",
            volume: 1,
            chapter: 1,
            title: "签约",
            pov: "林渊",
            arc: "立稳根基",
            entities: ["林渊"],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "签下第一份契约", scenes: [], emotion: "" },
            updatedAt: "2026-12-10",
          },
          {
            id: "v01c004",
            volume: 1,
            chapter: 4,
            title: "试探",
            pov: "林渊",
            arc: "立稳根基",
            entities: ["周恒"],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: { goal: "探查档案库", scenes: [], emotion: "" },
            updatedAt: "2026-12-10",
          },
        ],
      },
    ],
  }
}

function makeRichSubplotStore(): SubplotBoardStore {
  return {
    lastUpdated: "2026-12-10",
    items: [
      {
        id: "sp-proposed",
        title: "待启秘境线",
        summary: "",
        status: "proposed",
        startChapter: 5,
        relatedCharacters: ["沈听寒"],
        progress: [],
        notes: "待开卷铺垫",
      },
      {
        id: "sp-dormant",
        title: "母亲遗嘱谜团",
        summary: "寻找档案库原始签约记录",
        status: "active",
        startChapter: 2,
        lastSeenChapter: 3,
        targetResolutionChapter: 20,
        relatedCharacters: ["林渊"],
        progress: ["第3章获得线索", "Ch.4 发现旧印章", "#0 无效章号", "无章号记录"],
        notes: "关键家族伏笔",
      },
      {
        id: "sp-overdue",
        title: "旧债追讨线",
        summary: "天枢风控讨债倒计时",
        status: "active",
        startChapter: 4,
        lastSeenChapter: 10,
        targetResolutionChapter: 10,
        relatedCharacters: ["周恒"],
        progress: ["Ch.5 首次谈判", "Ch.6 续签", "Ch.7 违约", "Ch.8 查封", "Ch.9 交涉", "Ch.10 决裂"],
        notes: "",
      },
      {
        id: "sp-paused",
        title: "暂缓暗线",
        summary: "海外商会调查",
        status: "paused",
        startChapter: 6,
        relatedCharacters: ["林渊"],
        progress: ["Ch.7 收到密函"],
        notes: "",
      },
      {
        id: "sp-resolved",
        title: "城北矿脉案",
        summary: "已完结支线",
        status: "resolved",
        startChapter: 1,
        lastSeenChapter: 9,
        resolvedChapter: 9,
        relatedCharacters: ["林渊", "周恒"],
        progress: ["第9章彻底清算"],
        notes: "",
      },
      {
        id: "sp-abandoned",
        title: "废弃支线",
        summary: "不再推进",
        status: "paused",
        abandoned: true,
        startChapter: 3,
        relatedCharacters: [],
        progress: [],
        notes: "",
      },
    ],
  }
}

describe("storyline-studio-model 完整分支覆盖", () => {
  it("splitStorylineCharacters 支持多语言分隔符与大小写去重", () => {
    expect(splitStorylineCharacters("林渊, 周恒; 林渊、沈听寒，Alice；alice\n\r  ")).toEqual([
      "林渊",
      "周恒",
      "沈听寒",
      "Alice",
    ])
    expect(splitStorylineCharacters("   , ; ")).toEqual([])
  })

  it("deriveMainArcTracks 覆盖空大纲、空卷、未开始/进行中/已完结水位、标题与里程碑兜底", () => {
    expect(deriveMainArcTracks(null, [], 10)).toEqual([])
    expect(deriveMainArcTracks({ schemaVersion: 2, updatedAt: "", volumes: [] }, [], 10)).toEqual([])

    const outline = makeRichOutline()
    const fs = makeForeshadowings()

    // watermark = 0 -> 全部 proposed, covered = 0
    const atZero = deriveMainArcTracks(outline, fs, 0)
    expect(atZero).toHaveLength(3)
    expect(atZero[0]?.status).toBe("proposed")
    expect(atZero[0]?.progressPct).toBe(0)
    expect(atZero[0]?.milestones.map((m) => m.kind)).toEqual(["start", "progress", "target"])
    expect(atZero[1]?.title).toBe("第二卷 暗流")
    expect(atZero[1]?.milestones[0]?.text).toBe("#15")
    expect(atZero[2]?.title).toBe("V4")
    expect(atZero[2]?.milestones[0]?.text).toBe("终局章")
    expect(atZero[2]?.relatedCharacters).toHaveLength(8)

    // watermark = 10 -> V1 resolved (100%), V2 proposed, V4 proposed
    const atTen = deriveMainArcTracks(outline, fs, 10)
    expect(atTen[0]?.status).toBe("resolved")
    expect(atTen[0]?.health).toBe("resolved")
    expect(atTen[0]?.resolvedChapter).toBe(8)
    expect(atTen[0]?.progressPct).toBe(100)
    expect(atTen[0]?.linkedForeshadowingCount).toBe(2)

    // watermark = 4 -> V1 active (50%)
    const atFour = deriveMainArcTracks(outline, fs, 4)
    expect(atFour[0]?.status).toBe("active")
    expect(atFour[0]?.health).toBe("healthy")
    expect(atFour[0]?.resolvedChapter).toBeUndefined()
    expect(atFour[0]?.progressPct).toBe(50)
  })

  it("deriveSubplotTracks 覆盖全部健康态、进度计算分支、空章号与关联伏笔计数", () => {
    const store = makeRichSubplotStore()
    store.items.push(
      {
        id: "sp-short-name",
        title: "X",
        summary: "单字标题测试",
        status: "active",
        startChapter: 0,
        relatedCharacters: ["Y"],
        progress: ["Ch.99999999999999999999999999 溢出章号"],
        notes: "",
      },
      {
        id: "sp-healthy-active",
        title: "常规推进支线",
        summary: "有目标章",
        status: "active",
        startChapter: 10,
        lastSeenChapter: 12,
        targetResolutionChapter: 30,
        relatedCharacters: ["林渊"],
        progress: [],
        notes: "",
      },
      {
        id: "sp-dormant-no-lastseen",
        title: "无 lastSeen 休眠支线",
        summary: "回退 startChapter",
        status: "active",
        startChapter: 1,
        relatedCharacters: [],
        progress: [],
        notes: "",
      },
    )

    const tracks = deriveSubplotTracks(store, makeForeshadowings(), 14, 8)
    const byId = new Map(tracks.map((t) => [t.id, t]))

    expect(byId.get("sp-proposed")?.progressPct).toBe(10)
    expect(byId.get("sp-proposed")?.milestones[0]?.text).toBe("待启秘境线")
    expect(byId.get("sp-dormant")?.health).toBe("dormant")
    expect(byId.get("sp-dormant")?.progressPct).toBe(15)
    expect(byId.get("sp-dormant")?.linkedForeshadowingCount).toBe(1)
    expect(byId.get("sp-overdue")?.health).toBe("overdue")
    expect(byId.get("sp-overdue")?.progressPct).toBe(95)
    expect(byId.get("sp-paused")?.health).toBe("healthy")
    expect(byId.get("sp-paused")?.progressPct).toBe(35)
    expect(byId.get("sp-resolved")?.health).toBe("resolved")
    expect(byId.get("sp-resolved")?.progressPct).toBe(100)
    expect(byId.get("sp-resolved")?.milestones.some((m) => m.kind === "resolved")).toBe(true)
    expect(byId.get("sp-abandoned")?.health).toBe("abandoned")
    expect(byId.get("sp-short-name")?.linkedForeshadowingCount).toBe(0)
    expect(byId.get("sp-short-name")?.chapterPoints).toEqual([])
    expect(byId.get("sp-short-name")?.lastChapter).toBe(0)
    expect(byId.get("sp-healthy-active")?.health).toBe("healthy")
    expect(byId.get("sp-dormant-no-lastseen")?.health).toBe("dormant")
  })

  it("buildStorylineKpis / filterStorylineTracks / computeSwimlaneSpan 覆盖全部筛选与边界条件", () => {
    expect(buildStorylineKpis([])).toEqual({
      totalTracks: 0,
      mainArcCount: 0,
      subplotCount: 0,
      activeCount: 0,
      alertCount: 0,
      resolvedCount: 0,
      completionPct: 0,
    })
    expect(computeSwimlaneSpan([], 0)).toEqual({ minChapter: 1, maxChapter: 10 })

    const mainTracks = deriveMainArcTracks(makeRichOutline(), makeForeshadowings(), 12)
    const subTracks = deriveSubplotTracks(makeRichSubplotStore(), makeForeshadowings(), 12)
    const all = [...mainTracks, ...subTracks]

    const kpis = buildStorylineKpis(all)
    expect(kpis.mainArcCount).toBe(3)
    expect(kpis.subplotCount).toBe(6)
    expect(kpis.alertCount).toBe(2)
    expect(kpis.resolvedCount).toBe(2)

    expect(
      filterStorylineTracks(all, {
        search: "",
        kindFilter: "main_arc",
        statusFilter: "all",
        characterFilter: "",
        onlyAlerts: false,
      }),
    ).toHaveLength(3)

    expect(
      filterStorylineTracks(all, {
        search: "",
        kindFilter: "subplot",
        statusFilter: "paused",
        characterFilter: "",
        onlyAlerts: false,
      }),
    ).toHaveLength(2)

    expect(
      filterStorylineTracks(all, {
        search: "",
        kindFilter: "all",
        statusFilter: "all",
        characterFilter: "",
        onlyAlerts: true,
      }).map((t) => t.id),
    ).toEqual(["sp-dormant", "sp-overdue"])

    expect(
      filterStorylineTracks(all, {
        search: "",
        kindFilter: "all",
        statusFilter: "all",
        characterFilter: "周恒",
        onlyAlerts: false,
      }).length,
    ).toBeGreaterThanOrEqual(2)

    expect(
      filterStorylineTracks(all, {
        search: "关键家族伏笔",
        kindFilter: "all",
        statusFilter: "all",
        characterFilter: "",
        onlyAlerts: false,
      }).map((t) => t.id),
    ).toEqual(["sp-dormant"])

    const singleTrackSpan = computeSwimlaneSpan(
      [
        {
          ...subTracks[0]!,
          startChapter: 5,
          lastChapter: 5,
          targetResolutionChapter: undefined,
        },
      ],
      0,
    )
    expect(singleTrackSpan).toEqual({ minChapter: 5, maxChapter: 6 })
    expect(computeSwimlaneSpan(all, 12).maxChapter).toBeGreaterThanOrEqual(25)
  })

  it("不可变 store CRUD：upsert / appendProgress / updateStatus / delete 全部边界分支", () => {
    const base = makeRichSubplotStore()

    // 新建带自定义 id 且非法 startChapter -> 回退 1；target 无效被忽略；abandoned=true 保留
    const created = upsertSubplotInStore(
      base,
      {
        id: "custom-new-id",
        title: "  自定义新支线  ",
        status: "resolved",
        startChapter: Number.NaN,
        targetResolutionChapter: -3,
        resolvedChapter: 18,
        relatedCharacters: ["林渊"],
        summary: " 摘要 ",
        notes: " 笔记 ",
        abandoned: true,
      },
      "2026-12-11",
    )
    expect(created.savedId).toBe("custom-new-id")
    const createdItem = created.nextStore.items.find((i) => i.id === "custom-new-id")
    expect(createdItem?.startChapter).toBe(1)
    expect(createdItem?.targetResolutionChapter).toBeUndefined()
    expect(createdItem?.resolvedChapter).toBe(18)
    expect(createdItem?.abandoned).toBe(true)

    // 更新已有条目：abandoned 显式改 false，target 有效，startChapter 0 回退已有值
    const updated = upsertSubplotInStore(
      created.nextStore,
      {
        id: "sp-abandoned",
        title: "重启支线",
        status: "active",
        startChapter: 0,
        targetResolutionChapter: 30,
        relatedCharacters: ["周恒"],
        summary: "恢复推进",
        notes: "",
        abandoned: false,
      },
      "2026-12-12",
    )
    const reactivated = updated.nextStore.items.find((i) => i.id === "sp-abandoned")
    expect(reactivated?.startChapter).toBe(3)
    expect(reactivated?.targetResolutionChapter).toBe(30)
    expect(reactivated?.abandoned).toBeUndefined()

    // appendSubplotProgressInStore：空白返回原引用；无章号不加 Ch. 前缀；proposed 晋升 active
    expect(appendSubplotProgressInStore(updated.nextStore, "sp-proposed", "   ", 10, "2026-12-12")).toBe(
      updated.nextStore,
    )
    const noChProgress = appendSubplotProgressInStore(
      updated.nextStore,
      "sp-proposed",
      "无章号推进日志",
      undefined,
      "2026-12-12",
    )
    const propItem = noChProgress.items.find((i) => i.id === "sp-proposed")
    expect(propItem?.status).toBe("active")
    expect(propItem?.progress).toEqual(["无章号推进日志"])
    expect(propItem?.lastSeenChapter).toBeUndefined()

    const withChProgress = appendSubplotProgressInStore(
      noChProgress,
      "sp-proposed",
      "有章号推进",
      14,
      "2026-12-12",
    )
    expect(withChProgress.items.find((i) => i.id === "sp-proposed")?.lastSeenChapter).toBe(14)

    // updateSubplotStatusInStore：resolved 使用显式章号、无显式章号回退链、切回非 resolved 清除 resolvedChapter
    const resolvedWithCh = updateSubplotStatusInStore(withChProgress, "sp-paused", "resolved", 16, "2026-12-12")
    expect(resolvedWithCh.items.find((i) => i.id === "sp-paused")?.resolvedChapter).toBe(16)

    const resolvedFallback = updateSubplotStatusInStore(withChProgress, "sp-paused", "resolved", undefined, "2026-12-12")
    expect(resolvedFallback.items.find((i) => i.id === "sp-paused")?.resolvedChapter).toBe(6)

    const reopened = updateSubplotStatusInStore(resolvedWithCh, "sp-paused", "active", undefined, "2026-12-12")
    expect(reopened.items.find((i) => i.id === "sp-paused")?.resolvedChapter).toBeUndefined()

    // deleteSubplotFromStore
    const afterDelete = deleteSubplotFromStore(reopened, "sp-paused", "2026-12-12")
    expect(afterDelete.items.some((i) => i.id === "sp-paused")).toBe(false)
  })
})

describe("StorylineStudioView 与面板全交互分支覆盖", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.project = { name: "测试长篇", path: "/book" }
    mocks.dataVersion = 1
    mocks.findChapterFileByNumber.mockImplementation(async (_p: string, n: number) => `/book/wiki/chapters/ch${n}.md`)
    mocks.loadSubplotBoard.mockResolvedValue(makeRichSubplotStore())
    mocks.saveSubplotBoard.mockResolvedValue(undefined)
    mocks.loadOutlineModel.mockResolvedValue({ model: makeRichOutline() })
    mocks.loadForeshadowingTracker.mockResolvedValue({ items: makeForeshadowings() })
    mocks.listSnapshots.mockResolvedValue([2, 12, 6])
  })

  afterEach(() => cleanup())

  it("使用默认 loaders/savers 加载并覆盖搜索、类型筛选、仅预警、空泳道、刷新、主线只读检查器、编辑/删除与阶段看板快捷状态", async () => {
    render(<StorylineStudioView />)

    await waitFor(() => {
      expect(screen.getByTestId("storyline-swimlane-board")).toBeTruthy()
    })

    // 刷新按钮触发重载
    fireEvent.click(screen.getByTestId("storyline-refresh-btn"))
    await waitFor(() => expect(mocks.loadSubplotBoard).toHaveBeenCalledTimes(2))

    // 筛选：仅主线 -> 仅支线 -> 全部
    fireEvent.change(screen.getByTestId("storyline-kind-filter"), { target: { value: "main_arc" } })
    expect(screen.getByTestId("storyline-lane-main-arc-v1")).toBeTruthy()
    expect(screen.queryByTestId("storyline-lane-sp-dormant")).toBeNull()

    fireEvent.change(screen.getByTestId("storyline-kind-filter"), { target: { value: "subplot" } })
    expect(screen.queryByTestId("storyline-lane-main-arc-v1")).toBeNull()
    expect(screen.getByTestId("storyline-lane-sp-dormant")).toBeTruthy()

    // 仅预警开关
    fireEvent.click(screen.getByTestId("storyline-alert-toggle"))
    expect(screen.getByTestId("storyline-alert-toggle").getAttribute("aria-pressed")).toBe("true")
    expect(screen.queryByTestId("storyline-lane-sp-paused")).toBeNull()
    expect(screen.getByTestId("storyline-lane-sp-dormant")).toBeTruthy()

    // 搜索过滤到空泳道
    fireEvent.change(screen.getByTestId("storyline-search"), { target: { value: "不存在的关键字XYZ" } })
    expect(screen.getByTestId("storyline-swimlane-empty")).toBeTruthy()

    // 重置筛选
    fireEvent.change(screen.getByTestId("storyline-search"), { target: { value: "" } })
    fireEvent.click(screen.getByTestId("storyline-alert-toggle"))
    fireEvent.change(screen.getByTestId("storyline-kind-filter"), { target: { value: "all" } })

    // 选中主线卷弧 -> 只读检查器 + 跳章（含异常捕获分支）
    fireEvent.click(screen.getByTestId("storyline-select-main-arc-v1"))
    expect(screen.getByTestId("storyline-inspector")).toBeTruthy()
    expect(screen.getByText("visualStudio.storyline.mainArcTitle")).toBeTruthy()
    fireEvent.click(within(screen.getByTestId("storyline-inspector")).getByText("Ch.1"))
    await waitFor(() => expect(mocks.setSelectedFile).toHaveBeenCalledWith("/book/wiki/chapters/ch1.md"))

    mocks.findChapterFileByNumber.mockRejectedValueOnce(new Error("fs read failed"))
    fireEvent.click(within(screen.getByTestId("storyline-inspector")).getByText("Ch.4"))
    await waitFor(() => expect(screen.getByTestId("storyline-status-notice")).toBeTruthy())

    mocks.findChapterFileByNumber.mockResolvedValueOnce(null)
    fireEvent.click(within(screen.getByTestId("storyline-inspector")).getByText("Ch.4"))
    await waitFor(() => expect(screen.getByTestId("storyline-status-notice")).toBeTruthy())

    // 关闭检查器
    fireEvent.click(screen.getByText("visualStudio.storyline.closeInspector"))
    expect(screen.queryByTestId("storyline-inspector")).toBeNull()

    // 切换四阶段看板后再切回泳道，随后再切看板：激活 proposed 支线、完结 paused 支线、保存报错捕获
    fireEvent.click(screen.getByTestId("storyline-mode-board"))
    expect(screen.getByTestId("storyline-stage-board")).toBeTruthy()
    fireEvent.click(screen.getByTestId("storyline-mode-swimlane"))
    expect(screen.getByTestId("storyline-swimlane-board")).toBeTruthy()
    fireEvent.click(screen.getByTestId("storyline-mode-board"))

    mocks.saveSubplotBoard.mockRejectedValueOnce(new Error("disk save err"))
    fireEvent.click(screen.getByTestId("storyline-resolve-sp-proposed"))
    await waitFor(() => expect(screen.getByTestId("storyline-error-alert")).toBeTruthy())

    fireEvent.click(screen.getByTestId("storyline-resolve-sp-proposed"))
    await waitFor(() => expect(mocks.saveSubplotBoard).toHaveBeenCalledTimes(2))

    fireEvent.click(screen.getByTestId("storyline-resolve-sp-paused"))
    await waitFor(() => expect(mocks.saveSubplotBoard).toHaveBeenCalledTimes(3))

    // 点击新建支线按钮打开空白编辑器并成功创建
    fireEvent.click(screen.getByTestId("storyline-new-btn"))
    expect(screen.getByTestId("storyline-inspector")).toBeTruthy()
    fireEvent.change(screen.getByTestId("storyline-input-title"), { target: { value: "全新创建支线" } })
    fireEvent.click(screen.getByTestId("storyline-save-btn"))
    await waitFor(() => expect(mocks.saveSubplotBoard).toHaveBeenCalledTimes(4))

    // 点击卡片打开编辑表单，填写所有字段（状态=resolved、无效 start/target、角色、摘要、笔记）并提交
    fireEvent.click(screen.getByText("母亲遗嘱谜团"))
    expect(screen.getByTestId("storyline-inspector")).toBeTruthy()
    fireEvent.change(screen.getByTestId("storyline-input-status"), { target: { value: "resolved" } })
    fireEvent.change(screen.getByTestId("storyline-input-start"), { target: { value: "0" } })
    fireEvent.change(screen.getByTestId("storyline-input-target"), { target: { value: "25" } })
    fireEvent.change(screen.getByTestId("storyline-input-characters"), { target: { value: "林渊, 沈听寒" } })
    fireEvent.change(screen.getByTestId("storyline-input-summary"), { target: { value: "完整查清遗嘱" } })
    const textareas = screen.getByTestId("storyline-inspector").querySelectorAll("textarea")
    fireEvent.change(textareas[1]!, { target: { value: "已回收全部线索" } })
    fireEvent.submit(screen.getByTestId("storyline-inspector").querySelector("form")!)
    await waitFor(() => expect(mocks.saveSubplotBoard).toHaveBeenCalledTimes(5))

    // 追加无章号里程碑（输入 0 -> chapter undefined）
    fireEvent.change(screen.getByTestId("storyline-milestone-chapter"), { target: { value: "0" } })
    fireEvent.change(screen.getByTestId("storyline-milestone-input"), { target: { value: "终局补注" } })
    fireEvent.click(screen.getByTestId("storyline-milestone-add"))
    await waitFor(() => expect(mocks.saveSubplotBoard).toHaveBeenCalledTimes(6))

    // 删除支线（成功关闭检查器）
    fireEvent.click(screen.getByTestId("storyline-delete-btn"))
    await waitFor(() => {
      expect(mocks.saveSubplotBoard).toHaveBeenCalledTimes(7)
      expect(screen.queryByTestId("storyline-inspector")).toBeNull()
    })
  })

  it("覆盖部分次要加载器失败、切换项目重置、陈旧请求丢弃、卸载守卫与 0 水位快捷状态", async () => {
    let resolveDelayedSub!: (s: SubplotBoardStore) => void
    let resolveDelayedSave!: () => void
    let resolveDelayedJump!: (p: string | null) => void

    const subplotLoader = vi
      .fn<(p: string) => Promise<SubplotBoardStore>>()
      .mockResolvedValueOnce(makeRichSubplotStore())
      .mockImplementationOnce(() => new Promise((r) => { resolveDelayedSub = r }))
    const subplotSaver = vi.fn(
      () => new Promise<void>((r) => { resolveDelayedSave = r }),
    )
    const outlineLoader = vi.fn(async () => {
      throw new Error("outline missing")
    })
    const foreshadowLoader = vi.fn(async () => {
      throw new Error("foreshadow missing")
    })
    const snapshotLoader = vi.fn(async () => {
      throw new Error("snapshots missing")
    })

    const { rerender, unmount } = render(
      <StorylineStudioView
        subplotLoader={subplotLoader}
        subplotSaver={subplotSaver}
        outlineLoader={outlineLoader}
        foreshadowLoader={foreshadowLoader}
        snapshotLoader={snapshotLoader}
      />,
    )

    await waitFor(() => expect(screen.getByTestId("storyline-lane-sp-proposed")).toBeTruthy())

    // 触发一次悬空保存 + 悬空跳章，在完成前切换项目路径
    mocks.findChapterFileByNumber.mockImplementationOnce(
      () => new Promise((r) => { resolveDelayedJump = r }),
    )
    fireEvent.click(screen.getByTestId("storyline-dot-sp-proposed-5"))
    fireEvent.click(screen.getByTestId("storyline-mode-board"))
    fireEvent.click(screen.getByTestId("storyline-resolve-sp-proposed"))

    mocks.project = { name: "第二本书", path: "/book-2" }
    rerender(
      <StorylineStudioView
        subplotLoader={subplotLoader}
        subplotSaver={subplotSaver}
        outlineLoader={outlineLoader}
        foreshadowLoader={foreshadowLoader}
        snapshotLoader={snapshotLoader}
      />,
    )

    // 旧保存/旧跳章返回 -> 因 projectEpoch 已变更应被丢弃
    await act(async () => {
      resolveDelayedSave()
      resolveDelayedJump("/book/wiki/chapters/ch5.md")
      await Promise.resolve()
    })
    expect(mocks.setSelectedFile).not.toHaveBeenCalled()
    expect(mocks.bumpDataVersion).not.toHaveBeenCalled()

    // 切到无项目 -> 展示空态并取消加载
    mocks.project = null
    rerender(
      <StorylineStudioView
        subplotLoader={subplotLoader}
        subplotSaver={subplotSaver}
        outlineLoader={outlineLoader}
        foreshadowLoader={foreshadowLoader}
        snapshotLoader={snapshotLoader}
      />,
    )
    expect(screen.getByTestId("storyline-no-project")).toBeTruthy()

    // 迟到的 book-2 加载返回 -> 因已切空项目应被忽略
    await act(async () => {
      resolveDelayedSub(makeRichSubplotStore())
      await Promise.resolve()
    })
    unmount()

    // subplotLoader 加载失败 -> 显示 loadError alert 并禁用新建按钮
    mocks.project = { name: "坏书", path: "/book-err" }
    const failingLoader = vi.fn(async () => {
      throw new Error("subplot store corrupt")
    })
    render(<StorylineStudioView subplotLoader={failingLoader} />)
    await waitFor(() => expect(screen.getByTestId("storyline-error-alert")).toBeTruthy())
    expect(screen.getByTestId("storyline-error-alert").textContent).toContain("visualStudio.storyline.loadError")
    expect((screen.getByTestId("storyline-new-btn") as HTMLButtonElement).disabled).toBe(true)
  })

  it("直接单测 StorylineKpiBar / StorylineStageBoard / StorylineInspectorDrawer 边缘渲染分支", () => {
    render(
      <StorylineKpiBar
        kpis={{
          totalTracks: 2,
          mainArcCount: 1,
          subplotCount: 1,
          activeCount: 1,
          alertCount: 0,
          resolvedCount: 1,
          completionPct: 50,
        }}
      />,
    )
    expect(screen.getByTestId("storyline-kpis")).toBeTruthy()
    cleanup()

    const onSave = vi.fn(() => true)
    const onAppend = vi.fn(() => false)
    const onDelete = vi.fn(() => true)
    const onQuick = vi.fn()
    const onSelect = vi.fn()
    const onOpen = vi.fn()

    const healthyTrack: StorylineTrackItem = {
      id: "sp-h",
      kind: "subplot",
      title: "健康支线",
      status: "active",
      abandoned: false,
      health: "healthy",
      startChapter: 2,
      lastChapter: 4,
      relatedCharacters: [],
      summary: "",
      notes: "",
      milestones: [],
      chapterPoints: [2, 4],
      linkedForeshadowingCount: 0,
      progressPct: 35,
      editable: true,
    }

    render(
      <>
        <StorylineSwimlaneBoard
          tracks={[healthyTrack]}
          watermark={0}
          selectedId="sp-h"
          onSelectTrack={onSelect}
          onOpenChapter={onOpen}
        />
        <StorylineStageBoard
          tracks={[healthyTrack]}
          selectedId="sp-h"
          saving={false}
          onSelectTrack={onSelect}
          onQuickStatus={onQuick}
        />
        <StorylineInspectorDrawer
          track={null}
          watermark={0}
          saving={false}
          onSaveSubplot={onSave}
          onAppendProgress={onAppend}
          onDeleteSubplot={onDelete}
          onOpenChapter={onOpen}
          onClose={vi.fn()}
        />
      </>,
    )

    // 空标题表单直接提交被守卫拦截
    const form = screen.getByTestId("storyline-inspector").querySelector("form")!
    fireEvent.submit(form)
    expect(onSave).not.toHaveBeenCalled()

    // 填写标题与非法 targetChapter (NaN/0) -> safeTarget undefined
    fireEvent.change(screen.getByTestId("storyline-input-title"), { target: { value: "新线" } })
    fireEvent.change(screen.getByTestId("storyline-input-start"), { target: { value: "abc" } })
    fireEvent.change(screen.getByTestId("storyline-input-target"), { target: { value: "0" } })
    fireEvent.change(screen.getByTestId("storyline-input-status"), { target: { value: "resolved" } })
    fireEvent.submit(form)
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "新线",
        startChapter: 1,
        targetResolutionChapter: undefined,
        resolvedChapter: 1,
      }),
    )

    cleanup()
    // 渲染无 rawSubplot 的可编辑 track 以覆盖 progress ?? [] 与无预警徽章分支
    render(
      <StorylineInspectorDrawer
        track={healthyTrack}
        watermark={4}
        saving={false}
        onSaveSubplot={onSave}
        onAppendProgress={onAppend}
        onDeleteSubplot={onDelete}
        onOpenChapter={onOpen}
        onClose={vi.fn()}
      />,
    )
    expect(screen.getByTestId("storyline-inspector")).toBeTruthy()
  })
})
