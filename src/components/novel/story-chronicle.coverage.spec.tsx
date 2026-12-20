// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import type { BookRules, WorldBlueprint } from "@/lib/novel/canon"
import type { StoryCalendarConfig, TimelineEntry, TimelineFile } from "@/lib/novel/memory"
import type { WorldTimelineEvent } from "./world-history-timeline"
import {
  buildChronicleKpis,
  buildChronicleStoryEvents,
  collectDistinctEras,
  createDefaultCalendarConfig,
  filterChronicleStoryEvents,
  filterChronicleWorldEvents,
  removeCalendarAnchor,
  resolveCalendarForChapter,
  upsertCalendarAnchor,
} from "./story-chronicle-model"

const mocks = vi.hoisted(() => ({
  project: { name: "测试长篇", path: "/book" } as { name: string; path: string } | null,
  dataVersion: 1,
  setActiveView: vi.fn(),
  setSelectedFile: vi.fn(),
  bumpDataVersion: vi.fn(),
  findChapterFileByNumber: vi.fn(async (_p: string, n: number): Promise<string | null> => `/book/wiki/chapters/ch${n}.md`),
  loadTimeline: vi.fn(async (): Promise<TimelineFile> => ({ version: 1, entries: [], serial: 0, updatedAt: "" })),
  saveTimelineCalendar: vi.fn(async (_p: string, cal: StoryCalendarConfig | null): Promise<TimelineFile> => ({
    version: 1,
    entries: [],
    serial: 1,
    updatedAt: "2026-12-11",
    calendar: cal ?? undefined,
  })),
  upsertTimelineEntry: vi.fn(async (_p: string, entry: TimelineEntry): Promise<TimelineFile> => ({
    version: 1,
    entries: [entry],
    serial: 1,
    updatedAt: "2026-12-11",
  })),
  deleteTimelineEntry: vi.fn(async (): Promise<boolean> => true),
  loadWorldBlueprint: vi.fn(async (): Promise<WorldBlueprint | null> => null),
  loadBookRulesReadOnly: vi.fn(async (): Promise<{ loaded: boolean; rules: BookRules }> => ({
    loaded: false,
    rules: { version: "1.0", prohibitions: [], allowedDeviations: [] },
  })),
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
    loadWorldBlueprint: () => mocks.loadWorldBlueprint(),
    loadBookRulesReadOnly: () => mocks.loadBookRulesReadOnly(),
  }
})
vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    findChapterFileByNumber: (p: string, n: number) => mocks.findChapterFileByNumber(p, n),
  }
})
vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadTimeline: () => mocks.loadTimeline(),
    saveTimelineCalendar: (p: string, c: StoryCalendarConfig | null) => mocks.saveTimelineCalendar(p, c),
    upsertTimelineEntry: (p: string, e: TimelineEntry) => mocks.upsertTimelineEntry(p, e),
    deleteTimelineEntry: () => mocks.deleteTimelineEntry(),
  }
})

import { StoryChronicleView } from "./story-chronicle-view"
import {
  ChronicleCalendarEditor,
  ChronicleEventQuickAddForm,
  ChronicleStoryTrackSection,
  ChronicleWorldTrackSection,
} from "./story-chronicle-panels"

setupDomGlobals()

function makeTimelineFile(): TimelineFile {
  return {
    version: 1,
    serial: 2,
    updatedAt: "2026-12-10",
    calendar: {
      calendarName: "天启历",
      epochLabel: "天启元年",
      chapterUnitLabel: "年",
      anchors: [
        { chapterNumber: 5, calendarDate: "天启四年·春", era: "暗战篇" },
        { chapterNumber: 2, calendarDate: "天启三年·秋", era: "起势篇" },
      ],
    },
    entries: [
      { chapterNumber: 4, event: "道契司突袭档案库", importance: "turning_point" },
      { chapterNumber: 2, event: "城北签约", importance: "major" },
      { chapterNumber: 1, event: "序章雨夜", importance: "minor", calendarLabel: "前传·雨夜", era: "序幕" },
      { chapterNumber: 7, event: "日常巡检" },
    ],
  }
}

function makeBlueprint(): WorldBlueprint {
  return {
    version: "1.0",
    worldType: "urban_cultivation",
    layers: {
      history: [
        "天启元年：灵脉枯竭引发道契司成立",
        "天启二年：十大商会瓜分灵脉矿区",
      ],
      conflicts: ["黑潮爆发：下层租客发起反契联盟"],
    },
  }
}

function makeRules(withRegion = true): BookRules {
  return {
    version: "1.0",
    prohibitions: [],
    allowedDeviations: [],
    eraConstraints: {
      enabled: true,
      period: "近未来灵脉都市",
      ...(withRegion ? { region: "东海特区" } : {}),
      anachronismTerms: [],
    },
  }
}

describe("story-chronicle-model 全分支纯函数测试", () => {
  it("createDefaultCalendarConfig 与 resolveCalendarForChapter 覆盖显式标签/无锚点/锚点前/精确命中/沿用前锚点", () => {
    expect(createDefaultCalendarConfig()).toEqual({
      calendarName: "",
      epochLabel: "",
      chapterUnitLabel: "",
      anchors: [],
    })

    // 1. 显式 calendarLabel（带与不带 era）
    expect(resolveCalendarForChapter(3, { calendarLabel: "  天启三年冬 ", era: " 冬篇 " })).toEqual({
      label: "天启三年冬",
      era: "冬篇",
      exact: true,
      anchorChapter: 3,
    })
    expect(resolveCalendarForChapter(3, { calendarLabel: "天启三年冬" })).toEqual({
      label: "天启三年冬",
      exact: true,
      anchorChapter: 3,
    })

    // 2. 无 calendar 或空 anchors
    expect(resolveCalendarForChapter(3, {})).toBeNull()
    expect(resolveCalendarForChapter(3, { era: "远古纪" }, createDefaultCalendarConfig())).toEqual({
      label: "远古纪",
      era: "远古纪",
      exact: true,
    })

    const cal: StoryCalendarConfig = {
      calendarName: "天启历",
      epochLabel: "元年",
      chapterUnitLabel: "年",
      anchors: [
        { chapterNumber: 10, calendarDate: "天启十年" },
        { chapterNumber: 3, calendarDate: "天启三年", era: "起势" },
      ],
    }

    // 3. 早于最早锚点（带与不带 explicitEra）
    expect(resolveCalendarForChapter(1, {}, cal)).toBeNull()
    expect(resolveCalendarForChapter(1, { era: "前史" }, cal)).toEqual({
      label: "前史",
      era: "前史",
      exact: true,
    })

    // 4. 精确命中与沿用前锚点（触发 sorted 提前 break）
    expect(resolveCalendarForChapter(3, {}, cal)).toEqual({
      label: "天启三年",
      era: "起势",
      exact: true,
      anchorChapter: 3,
    })
    expect(resolveCalendarForChapter(6, {}, cal)).toEqual({
      label: "天启三年",
      era: "起势",
      exact: false,
      anchorChapter: 3,
    })
    expect(resolveCalendarForChapter(12, {}, cal)).toEqual({
      label: "天启十年",
      exact: false,
      anchorChapter: 10,
    })
  })

  it("buildChronicleStoryEvents / filter / collectDistinctEras / KPI / anchor CRUD 全覆盖", () => {
    const tl = makeTimelineFile()
    const storyEvents = buildChronicleStoryEvents(tl.entries, tl.calendar)
    expect(storyEvents.map((e) => e.chapterNumber)).toEqual([1, 2, 4, 7])
    expect(storyEvents[3]?.importance).toBe("minor")

    const worldEvents: WorldTimelineEvent[] = [
      { id: "h0", kind: "history", era: "天启元年", title: "道契司成立", detail: "灵脉枯竭" },
      { id: "c0", kind: "conflict", era: "黑潮爆发", title: "反契联盟", detail: "下层抗争" },
    ]

    expect(filterChronicleWorldEvents(worldEvents, "", "")).toHaveLength(2)
    expect(filterChronicleWorldEvents(worldEvents, "", "天启元年")).toHaveLength(1)
    expect(filterChronicleWorldEvents(worldEvents, "抗争", "")).toHaveLength(1)
    expect(filterChronicleWorldEvents(worldEvents, "无匹配", "")).toHaveLength(0)

    // filterChronicleStoryEvents: rangeFrom/rangeTo 含 NaN、importance 各档、era、search
    expect(
      filterChronicleStoryEvents(storyEvents, {
        search: "",
        importance: "major_plus",
        rangeFrom: "abc",
        rangeTo: "xyz",
        era: "",
      }).map((e) => e.chapterNumber),
    ).toEqual([2, 4])

    expect(
      filterChronicleStoryEvents(storyEvents, {
        search: "",
        importance: "all",
        rangeFrom: "2",
        rangeTo: "4",
        era: "起势篇",
      }).map((e) => e.chapterNumber),
    ).toEqual([2, 4])

    expect(
      filterChronicleStoryEvents(storyEvents, {
        search: "天启四年",
        importance: "all",
        rangeFrom: "",
        rangeTo: "",
        era: "",
      }).map((e) => e.chapterNumber),
    ).toEqual([7])

    // 含 calendar === null 的条目经过 eraFilter & searchFilter
    const noCalEvents = buildChronicleStoryEvents([{ chapterNumber: 1, event: "独立事件" }])
    expect(
      filterChronicleStoryEvents(noCalEvents, {
        search: "",
        importance: "all",
        rangeFrom: "",
        rangeTo: "",
        era: "起势篇",
      }),
    ).toEqual([])
    expect(
      filterChronicleStoryEvents(noCalEvents, {
        search: "独立",
        importance: "all",
        rangeFrom: "",
        rangeTo: "",
        era: "",
      }),
    ).toHaveLength(1)

    // collectDistinctEras 去重与空值忽略
    const eras = collectDistinctEras(
      [...worldEvents, { id: "h1", kind: "history", era: "  ", title: "空纪元", detail: "" }, { id: "h2", kind: "history", era: "天启元年", title: "重复", detail: "" }],
      storyEvents,
      tl.calendar,
    )
    expect(eras).toEqual(["天启元年", "黑潮爆发", "暗战篇", "起势篇", "序幕"])
    expect(collectDistinctEras([], noCalEvents, undefined)).toEqual([])

    // KPI（有/无 calendar）
    expect(buildChronicleKpis(worldEvents, storyEvents, tl.calendar)).toEqual({
      worldEventsCount: 2,
      storyEventsCount: 4,
      turningPointCount: 1,
      anchorCount: 2,
      coveredChapters: 4,
    })
    expect(buildChronicleKpis([], noCalEvents, undefined).anchorCount).toBe(0)

    // upsertCalendarAnchor（替换已有、新增带 note/era、非法输入拒绝）与 removeCalendarAnchor
    const baseCal = tl.calendar!
    expect(upsertCalendarAnchor(baseCal, { chapterNumber: 1, calendarDate: "   " })).toBe(baseCal)
    const updated = upsertCalendarAnchor(baseCal, {
      chapterNumber: 2,
      calendarDate: "天启三年·深秋",
      era: "起势篇II",
      note: "修正节点",
    })
    expect(updated.anchors.find((a) => a.chapterNumber === 2)).toEqual({
      chapterNumber: 2,
      calendarDate: "天启三年·深秋",
      era: "起势篇II",
      note: "修正节点",
    })
    const removed = removeCalendarAnchor(updated, 2)
    expect(removed.anchors.map((a) => a.chapterNumber)).toEqual([5])
  })
})

describe("StoryChronicleView 与子面板全交互覆盖", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.project = { name: "测试长篇", path: "/book" }
    mocks.dataVersion = 1
    mocks.findChapterFileByNumber.mockImplementation(async (_p: string, n: number) => `/book/wiki/chapters/ch${n}.md`)
    mocks.loadTimeline.mockResolvedValue(makeTimelineFile())
    mocks.saveTimelineCalendar.mockImplementation(async (_p: string, cal: StoryCalendarConfig | null) => ({
      ...makeTimelineFile(),
      calendar: cal ?? undefined,
      serial: 3,
    }))
    mocks.upsertTimelineEntry.mockImplementation(async (_p: string, entry: TimelineEntry) => ({
      ...makeTimelineFile(),
      entries: [...makeTimelineFile().entries, entry],
      serial: 4,
    }))
    mocks.deleteTimelineEntry.mockResolvedValue(true)
    mocks.loadWorldBlueprint.mockResolvedValue(makeBlueprint())
    mocks.loadBookRulesReadOnly.mockResolvedValue({ loaded: true, rules: makeRules(true) })
  })

  afterEach(() => cleanup())

  it("默认 loaders 全链路：筛选工具栏、轨道切换、世界库跳转、历法增删保存/关闭、快捷添加与删除、刷新", async () => {
    render(<StoryChronicleView />)

    await waitFor(() => {
      expect(screen.getByTestId("chronicle-world-track")).toBeTruthy()
      expect(screen.getByTestId("chronicle-story-track")).toBeTruthy()
    })

    // 刷新
    fireEvent.click(screen.getByTestId("chronicle-refresh"))
    await waitFor(() => expect(mocks.loadTimeline).toHaveBeenCalledTimes(2))

    // 跳转世界观库
    fireEvent.click(screen.getByText("visualStudio.chronicle.openWorldLibrary"))
    expect(mocks.setActiveView).toHaveBeenCalledWith("worldLibrary")

    // 工具栏全部筛选器：track world/story/dual, search, importance, rangeFrom/To
    fireEvent.click(screen.getByTestId("chronicle-track-world"))
    expect(screen.queryByTestId("chronicle-story-track")).toBeNull()
    fireEvent.click(screen.getByTestId("chronicle-track-story"))
    expect(screen.queryByTestId("chronicle-world-track")).toBeNull()
    fireEvent.click(screen.getByTestId("chronicle-track-dual"))
    expect(screen.getByTestId("chronicle-story-track")).toBeTruthy()
    expect(screen.getByTestId("chronicle-world-track")).toBeTruthy()

    // 纪元下拉筛选
    fireEvent.change(screen.getByTestId("chronicle-era-filter"), { target: { value: "天启纪" } })
    fireEvent.change(screen.getByTestId("chronicle-era-filter"), { target: { value: "" } })

    fireEvent.change(screen.getByTestId("chronicle-importance-filter"), { target: { value: "turning_point" } })
    expect(screen.getByTestId("chronicle-story-item-4")).toBeTruthy()
    expect(screen.queryByTestId("chronicle-story-item-2")).toBeNull()
    fireEvent.change(screen.getByTestId("chronicle-importance-filter"), { target: { value: "all" } })

    fireEvent.change(screen.getByTestId("chronicle-range-from"), { target: { value: "2" } })
    fireEvent.change(screen.getByTestId("chronicle-range-to"), { target: { value: "5" } })
    expect(screen.getByTestId("chronicle-story-item-2")).toBeTruthy()
    expect(screen.queryByTestId("chronicle-story-item-7")).toBeNull()
    fireEvent.change(screen.getByTestId("chronicle-range-from"), { target: { value: "" } })
    fireEvent.change(screen.getByTestId("chronicle-range-to"), { target: { value: "" } })

    fireEvent.change(screen.getByTestId("chronicle-search"), { target: { value: "不存在的事件ZZZ" } })
    expect(screen.getByTestId("chronicle-story-empty")).toBeTruthy()
    fireEvent.change(screen.getByTestId("chronicle-search"), { target: { value: "" } })

    // 历法编辑器：改名/纪元/单位、无效锚点拦截、新增带纪元锚点、删除锚点、关闭、重开保存失败与成功
    fireEvent.click(screen.getByTestId("chronicle-calendar-toggle"))
    fireEvent.change(screen.getByTestId("chronicle-cal-name"), { target: { value: "新天启历" } })
    fireEvent.change(screen.getByTestId("chronicle-cal-epoch"), { target: { value: "新元年" } })
    fireEvent.change(screen.getByTestId("chronicle-cal-unit"), { target: { value: "季" } })
    fireEvent.change(screen.getByTestId("chronicle-anchor-chapter"), { target: { value: "0" } })
    fireEvent.change(screen.getByTestId("chronicle-anchor-date"), { target: { value: "无效" } })
    fireEvent.click(screen.getByTestId("chronicle-anchor-add"))

    fireEvent.change(screen.getByTestId("chronicle-anchor-chapter"), { target: { value: "9" } })
    fireEvent.change(screen.getByTestId("chronicle-anchor-date"), { target: { value: "天启五年" } })
    fireEvent.change(screen.getByTestId("chronicle-anchor-era"), { target: { value: "决战篇" } })
    fireEvent.click(screen.getByTestId("chronicle-anchor-add"))

    // 删除某个锚点
    const removeButtons = screen.getAllByLabelText("visualStudio.chronicle.removeAnchorAria")
    fireEvent.click(removeButtons[0]!)

    // 保存失败 -> 显示错误 alert
    mocks.saveTimelineCalendar.mockRejectedValueOnce(new Error("calendar disk err"))
    fireEvent.click(screen.getByTestId("chronicle-calendar-save"))
    await waitFor(() => expect(screen.getByTestId("chronicle-error-alert")).toBeTruthy())

    // 关闭面板后再打开并成功保存
    fireEvent.click(screen.getByText("visualStudio.chronicle.closePanel"))
    expect(screen.queryByTestId("chronicle-calendar-editor")).toBeNull()
    fireEvent.click(screen.getByTestId("chronicle-calendar-toggle"))
    fireEvent.click(screen.getByTestId("chronicle-calendar-save"))
    await waitFor(() => expect(screen.queryByTestId("chronicle-calendar-editor")).toBeNull())

    // 快捷表单提交失败（显示 alert）与成功
    fireEvent.change(screen.getByTestId("chronicle-event-chapter"), { target: { value: "8" } })
    fireEvent.change(screen.getByTestId("chronicle-event-text"), { target: { value: "突破封印" } })
    fireEvent.change(screen.getByTestId("chronicle-event-date"), { target: { value: "天启四年·冬" } })
    fireEvent.change(screen.getByTestId("chronicle-event-importance"), { target: { value: "turning_point" } })
    mocks.upsertTimelineEntry.mockRejectedValueOnce(new Error("upsert disk err"))
    fireEvent.click(screen.getByTestId("chronicle-event-submit"))
    await waitFor(() => expect(screen.getByTestId("chronicle-error-alert")).toBeTruthy())

    fireEvent.click(screen.getByTestId("chronicle-event-submit"))
    await waitFor(() => expect(mocks.upsertTimelineEntry).toHaveBeenCalledTimes(2))

    // 跳章成功、返回 null 提示、异常捕获分支
    mocks.findChapterFileByNumber.mockResolvedValueOnce("/book/wiki/chapters/004.md")
    fireEvent.click(screen.getByTestId("chronicle-jump-ch-4"))
    await waitFor(() => {
      expect(mocks.setSelectedFile).toHaveBeenCalledWith("/book/wiki/chapters/004.md")
      expect(mocks.setActiveView).toHaveBeenCalledWith("wiki")
    })

    mocks.findChapterFileByNumber.mockResolvedValueOnce(null)
    fireEvent.click(screen.getByTestId("chronicle-jump-ch-4"))
    await waitFor(() => expect(screen.getByTestId("chronicle-status-notice")).toBeTruthy())

    mocks.findChapterFileByNumber.mockRejectedValueOnce(new Error("chapter lookup boom"))
    fireEvent.click(screen.getByTestId("chronicle-jump-ch-4"))
    await waitFor(() => expect(screen.getByTestId("chronicle-status-notice")).toBeTruthy())

    // 删除返回 false（不移除）、删除报错（显示 alert）、删除返回 true
    mocks.deleteTimelineEntry.mockResolvedValueOnce(false)
    fireEvent.click(screen.getByTestId("chronicle-delete-4"))
    await waitFor(() => expect(mocks.deleteTimelineEntry).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId("chronicle-story-item-4")).toBeTruthy()

    mocks.deleteTimelineEntry.mockRejectedValueOnce(new Error("delete err"))
    fireEvent.click(screen.getByTestId("chronicle-delete-4"))
    await waitFor(() => expect(screen.getByTestId("chronicle-error-alert")).toBeTruthy())

    mocks.deleteTimelineEntry.mockResolvedValueOnce(true)
    fireEvent.click(screen.getByTestId("chronicle-delete-4"))
    await waitFor(() => expect(screen.queryByTestId("chronicle-story-item-4")).toBeNull())
  })

  it("覆盖 rules loaded=false、切换项目重置、陈旧请求丢弃与空项目切换", async () => {
    let resolveDelayedCal!: (tl: TimelineFile) => void
    let resolveDelayedAdd!: (tl: TimelineFile) => void
    let resolveDelayedDel!: (removed: boolean) => void
    let resolveDelayedJump!: (p: string | null) => void
    let resolveDelayedLoad!: (tl: TimelineFile) => void

    mocks.loadBookRulesReadOnly.mockResolvedValue({
      loaded: false,
      rules: { version: "1.0", prohibitions: [], allowedDeviations: [] },
    })
    mocks.loadWorldBlueprint.mockRejectedValue(new Error("world missing"))

    const timelineLoader = vi
      .fn<(p: string) => Promise<TimelineFile>>()
      .mockResolvedValueOnce(makeTimelineFile())
      .mockResolvedValueOnce(makeTimelineFile())
      .mockResolvedValueOnce(makeTimelineFile())
      .mockResolvedValueOnce(makeTimelineFile())
      .mockResolvedValueOnce(makeTimelineFile())
      .mockImplementationOnce(() => new Promise((r) => { resolveDelayedLoad = r }))
    const calendarSaver = vi.fn(() => new Promise<TimelineFile>((r) => { resolveDelayedCal = r }))
    const entryUpserter = vi.fn(() => new Promise<TimelineFile>((r) => { resolveDelayedAdd = r }))
    const entryDeleter = vi.fn(() => new Promise<boolean>((r) => { resolveDelayedDel = r }))

    // 1. 悬空保存历法 + 悬空跳章，在完成前切到 /book-2
    const first = render(
      <StoryChronicleView
        timelineLoader={timelineLoader}
        calendarSaver={calendarSaver}
        entryUpserter={entryUpserter}
        entryDeleter={entryDeleter}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("chronicle-story-item-2")).toBeTruthy())
    fireEvent.click(screen.getByTestId("chronicle-calendar-toggle"))
    fireEvent.click(screen.getByTestId("chronicle-calendar-save"))
    mocks.findChapterFileByNumber.mockImplementationOnce(
      () => new Promise((r) => { resolveDelayedJump = r }),
    )
    fireEvent.click(screen.getByTestId("chronicle-jump-ch-2"))

    mocks.project = { name: "第二本书", path: "/book-2" }
    first.rerender(
      <StoryChronicleView
        timelineLoader={timelineLoader}
        calendarSaver={calendarSaver}
        entryUpserter={entryUpserter}
        entryDeleter={entryDeleter}
      />,
    )
    await act(async () => {
      resolveDelayedCal(makeTimelineFile())
      resolveDelayedJump("/book/wiki/chapters/ch2.md")
      await Promise.resolve()
    })
    first.unmount()

    // 2. 在 /book-2 触发悬空添加事件，在完成前切到 /book-3
    const second = render(
      <StoryChronicleView
        timelineLoader={timelineLoader}
        calendarSaver={calendarSaver}
        entryUpserter={entryUpserter}
        entryDeleter={entryDeleter}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("chronicle-story-item-2")).toBeTruthy())
    fireEvent.change(screen.getByTestId("chronicle-event-text"), { target: { value: "悬空事件" } })
    fireEvent.click(screen.getByTestId("chronicle-event-submit"))

    mocks.project = { name: "第三本书", path: "/book-3" }
    second.rerender(
      <StoryChronicleView
        timelineLoader={timelineLoader}
        calendarSaver={calendarSaver}
        entryUpserter={entryUpserter}
        entryDeleter={entryDeleter}
      />,
    )
    await act(async () => {
      resolveDelayedAdd(makeTimelineFile())
      await Promise.resolve()
    })
    second.unmount()

    // 3. 在 /book-3 触发悬空删除事件，在完成前切到 /book-4
    const third = render(
      <StoryChronicleView
        timelineLoader={timelineLoader}
        calendarSaver={calendarSaver}
        entryUpserter={entryUpserter}
        entryDeleter={entryDeleter}
      />,
    )
    await waitFor(() => expect(screen.getByTestId("chronicle-story-item-2")).toBeTruthy())
    fireEvent.click(screen.getByTestId("chronicle-delete-2"))

    mocks.project = { name: "第四本书", path: "/book-4" }
    third.rerender(
      <StoryChronicleView
        timelineLoader={timelineLoader}
        calendarSaver={calendarSaver}
        entryUpserter={entryUpserter}
        entryDeleter={entryDeleter}
      />,
    )
    await act(async () => {
      resolveDelayedDel(true)
      await Promise.resolve()
    })

    expect(mocks.bumpDataVersion).not.toHaveBeenCalled()
    expect(mocks.setSelectedFile).not.toHaveBeenCalled()

    // 切换到无项目
    mocks.project = null
    third.rerender(
      <StoryChronicleView
        timelineLoader={timelineLoader}
        calendarSaver={calendarSaver}
        entryUpserter={entryUpserter}
        entryDeleter={entryDeleter}
      />,
    )
    expect(screen.getByTestId("chronicle-no-project")).toBeTruthy()

    await act(async () => {
      resolveDelayedLoad(makeTimelineFile())
      await Promise.resolve()
    })
    third.unmount()

    // 4. timelineLoader 加载失败 -> 展示 loadError alert 并锁定写入
    mocks.project = { name: "错误书", path: "/book-err" }
    const failingLoader = vi.fn(async () => {
      throw new Error("timeline corrupt")
    })
    render(<StoryChronicleView timelineLoader={failingLoader} />)
    await waitFor(() => expect(screen.getByTestId("chronicle-error-alert")).toBeTruthy())
    expect(screen.getByTestId("chronicle-error-alert").textContent).toContain("visualStudio.chronicle.loadError")
  })

  it("直接单测子面板边缘分支：无 region、无 calendar、非法章号提交与锁写拦截", () => {
    const onSaveCal = vi.fn(() => true)
    const onAdd = vi.fn(() => true)

    render(
      <>
        <ChronicleCalendarEditor
          calendar={undefined}
          saving={false}
          onSaveCalendar={onSaveCal}
          onClose={vi.fn()}
        />
        <ChronicleWorldTrackSection
          events={[]}
          eraConstraints={makeRules(false).eraConstraints}
          onOpenWorldLibrary={vi.fn()}
        />
        <ChronicleEventQuickAddForm saving={false} writeDisabled onAddEvent={onAdd} />
        <ChronicleStoryTrackSection
          events={[]}
          saving={false}
          onAddEvent={onAdd}
          onDeleteEvent={vi.fn(() => true)}
          onOpenChapter={vi.fn()}
        />
      </>,
    )

    // 无 calendar 时初始 anchors 为空；添加一个无 era 的锚点
    fireEvent.change(screen.getByTestId("chronicle-anchor-chapter"), { target: { value: "3" } })
    fireEvent.change(screen.getByTestId("chronicle-anchor-date"), { target: { value: "元年秋" } })
    fireEvent.click(screen.getByTestId("chronicle-anchor-add"))
    expect(screen.getByText("元年秋")).toBeTruthy()

    // writeDisabled=true 时提交表单被拦截
    const forms = screen.getAllByTestId("chronicle-add-event-form")
    fireEvent.submit(forms[0]!)
    expect(onAdd).not.toHaveBeenCalled()

    // 非法章号 0 时提交表单被拦截
    const chapterInputs = screen.getAllByTestId("chronicle-event-chapter")
    const textInputs = screen.getAllByTestId("chronicle-event-text")
    fireEvent.change(chapterInputs[1]!, { target: { value: "0" } })
    fireEvent.change(textInputs[1]!, { target: { value: "无效章" } })
    fireEvent.submit(forms[1]!)
    expect(onAdd).not.toHaveBeenCalled()
  })
})
