// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import type { BookRules, WorldBlueprint } from "@/lib/novel/canon"
import type { StoryCalendarConfig, TimelineEntry, TimelineFile } from "@/lib/novel/memory"
import {
  buildChronicleStoryEvents,
  filterChronicleStoryEvents,
  resolveCalendarForChapter,
  upsertCalendarAnchor,
} from "./story-chronicle-model"

let mockProject: { name: string; path: string } | null = { name: "测试长篇", path: "/book" }
const setActiveView = vi.fn()
const setSelectedFile = vi.fn()
const bumpDataVersion = vi.fn()
const findChapterFileByNumberMock = vi.fn(async (_p: string, n: number) => `/book/wiki/chapters/ch${n}.md`)

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (sel: (s: unknown) => unknown) =>
    sel({
      project: mockProject,
      dataVersion: 1,
      setActiveView,
      setSelectedFile,
      bumpDataVersion,
    }),
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    findChapterFileByNumber: (...args: [string, number]) => findChapterFileByNumberMock(...args),
  }
})

import { StoryChronicleView } from "./story-chronicle-view"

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
        { chapterNumber: 1, calendarDate: "天启三年·秋", era: "起势篇" },
      ],
    },
    entries: [
      { chapterNumber: 1, event: "城北签约", importance: "major" },
      { chapterNumber: 4, event: "道契司突袭档案库", importance: "turning_point" },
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
      conflicts: [
        "黑潮爆发：下层租客发起反契联盟",
      ],
    },
  }
}

function makeRules(): BookRules {
  return {
    version: "1.0",
    prohibitions: [],
    allowedDeviations: [],
    eraConstraints: {
      enabled: true,
      period: "近未来灵脉都市",
      region: "东海特区",
      anachronismTerms: [],
    },
  }
}

describe("story-chronicle-model 诚实历法解析与过滤", () => {
  it("区分精确章锚点与沿用前锚点，绝不编造虚构日期", () => {
    const tl = makeTimelineFile()
    const ch1 = resolveCalendarForChapter(1, {}, tl.calendar)
    const ch4 = resolveCalendarForChapter(4, {}, tl.calendar)
    expect(ch1?.exact).toBe(true)
    expect(ch1?.label).toBe("天启三年·秋")
    expect(ch4?.exact).toBe(false)
    expect(ch4?.anchorChapter).toBe(1)
    expect(ch4?.label).toBe("天启三年·秋")

    const events = buildChronicleStoryEvents(tl.entries, tl.calendar)
    const turningOnly = filterChronicleStoryEvents(events, {
      search: "",
      importance: "turning_point",
      rangeFrom: "",
      rangeTo: "",
      era: "",
    })
    expect(turningOnly).toHaveLength(1)
    expect(turningOnly[0]?.chapterNumber).toBe(4)

    const nextCal = upsertCalendarAnchor(tl.calendar!, {
      chapterNumber: 4,
      calendarDate: "天启三年·冬",
      era: "暗战篇",
    })
    expect(nextCal.anchors.map((a) => a.chapterNumber)).toEqual([1, 4])

    // 非法章号（NaN / Infinity / <= 0）被静默拒绝，不污染锚点表
    expect(upsertCalendarAnchor(nextCal, { chapterNumber: Number.NaN, calendarDate: "X" })).toBe(nextCal)
    expect(upsertCalendarAnchor(nextCal, { chapterNumber: Number.POSITIVE_INFINITY, calendarDate: "X" })).toBe(nextCal)
    expect(upsertCalendarAnchor(nextCal, { chapterNumber: 0, calendarDate: "X" })).toBe(nextCal)
  })
})

describe("StoryChronicleView 双轨故事年表工作室", () => {
  beforeEach(() => {
    mockProject = { name: "测试长篇", path: "/book" }
    setActiveView.mockClear()
    setSelectedFile.mockClear()
    bumpDataVersion.mockClear()
    findChapterFileByNumberMock.mockClear()
  })
  afterEach(() => cleanup())

  it("无项目时显示诚实空态", () => {
    mockProject = null
    render(<StoryChronicleView />)
    expect(screen.getByTestId("chronicle-no-project")).toBeTruthy()
  })

  it("同时展示上轨世界纪元与下轨故事事件，支持历法配置保存、快捷增删事件与直跳源章", async () => {
    let currentTl = makeTimelineFile()
    const timelineLoader = vi.fn(async () => currentTl)
    const calendarSaver = vi.fn(async (_p: string, cal: StoryCalendarConfig | null) => {
      currentTl = { ...currentTl, calendar: cal ?? undefined, serial: currentTl.serial + 1 }
      return currentTl
    })
    const entryUpserter = vi.fn(async (_p: string, entry: TimelineEntry) => {
      currentTl = {
        ...currentTl,
        entries: [...currentTl.entries, entry],
        serial: currentTl.serial + 1,
      }
      return currentTl
    })
    const entryDeleter = vi.fn(async (_p: string, ch: number, ev: string) => {
      currentTl = {
        ...currentTl,
        entries: currentTl.entries.filter((e) => !(e.chapterNumber === ch && e.event === ev)),
      }
      return true
    })

    render(
      <StoryChronicleView
        timelineLoader={timelineLoader}
        calendarSaver={calendarSaver}
        entryUpserter={entryUpserter}
        entryDeleter={entryDeleter}
        worldLoader={vi.fn(async () => makeBlueprint())}
        rulesLoader={vi.fn(async () => makeRules())}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId("chronicle-world-track")).toBeTruthy()
      expect(screen.getByTestId("chronicle-story-track")).toBeTruthy()
      expect(screen.getByTestId("chronicle-world-event-history-0")).toBeTruthy()
      expect(screen.getByTestId("chronicle-world-event-conflict-0")).toBeTruthy()
    })

    // 纪元筛选过滤上轨世界事件
    fireEvent.change(screen.getByTestId("chronicle-era-filter"), { target: { value: "天启元年" } })
    expect(screen.getByTestId("chronicle-world-event-history-0")).toBeTruthy()
    expect(screen.queryByTestId("chronicle-world-event-conflict-0")).toBeNull()
    fireEvent.change(screen.getByTestId("chronicle-era-filter"), { target: { value: "" } })

    // 双轨切换：仅剧情轨隐藏世界轨
    fireEvent.click(screen.getByTestId("chronicle-track-story"))
    expect(screen.queryByTestId("chronicle-world-track")).toBeNull()
    fireEvent.click(screen.getByTestId("chronicle-track-dual"))
    expect(screen.getByTestId("chronicle-world-track")).toBeTruthy()

    // 打开历法锚点面板并保存
    fireEvent.click(screen.getByTestId("chronicle-calendar-toggle"))
    expect(screen.getByTestId("chronicle-calendar-editor")).toBeTruthy()
    fireEvent.change(screen.getByTestId("chronicle-anchor-chapter"), { target: { value: "4" } })
    fireEvent.change(screen.getByTestId("chronicle-anchor-date"), { target: { value: "天启三年·冬" } })
    fireEvent.click(screen.getByTestId("chronicle-anchor-add"))
    fireEvent.click(screen.getByTestId("chronicle-calendar-save"))
    await waitFor(() => {
      expect(calendarSaver).toHaveBeenCalledTimes(1)
      expect(bumpDataVersion).toHaveBeenCalled()
    })

    // 快捷添加新事件
    fireEvent.change(screen.getByTestId("chronicle-event-chapter"), { target: { value: "6" } })
    fireEvent.change(screen.getByTestId("chronicle-event-text"), { target: { value: "觉醒第二道灵脉" } })
    fireEvent.click(screen.getByTestId("chronicle-event-submit"))
    await waitFor(() => {
      expect(entryUpserter).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId("chronicle-story-item-6")).toBeTruthy()
    })

    // 点击事件章号直跳源章正文
    fireEvent.click(screen.getByTestId("chronicle-jump-ch-4"))
    await waitFor(() => {
      expect(setSelectedFile).toHaveBeenCalledWith("/book/wiki/chapters/ch4.md")
      expect(setActiveView).toHaveBeenCalledWith("wiki")
    })

    // 删除事件
    fireEvent.click(screen.getByTestId("chronicle-delete-1"))
    await waitFor(() => {
      expect(entryDeleter).toHaveBeenCalledWith("/book", 1, "城北签约")
    })
  })

  it("时间线损坏时 fail-closed 展示 alert 并锁定写入，写入失败不清空事件表单，缺章跳转给出提示", async () => {
    const failingUpserter = vi.fn(async () => {
      throw new Error("write failed")
    })
    const { unmount } = render(
      <StoryChronicleView
        timelineLoader={vi.fn(async () => makeTimelineFile())}
        entryUpserter={failingUpserter}
        worldLoader={vi.fn(async () => makeBlueprint())}
        rulesLoader={vi.fn(async () => makeRules())}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId("chronicle-story-item-1")).toBeTruthy()
    })

    const textInput = screen.getByTestId("chronicle-event-text") as HTMLInputElement
    fireEvent.change(textInput, { target: { value: "写入失败不应清空" } })
    fireEvent.click(screen.getByTestId("chronicle-event-submit"))
    await waitFor(() => {
      expect(screen.getByTestId("chronicle-error-alert")).toBeTruthy()
    })
    expect(textInput.value).toBe("写入失败不应清空")

    findChapterFileByNumberMock.mockResolvedValueOnce(null as unknown as string)
    fireEvent.click(screen.getByTestId("chronicle-jump-ch-4"))
    await waitFor(() => {
      expect(screen.getByTestId("chronicle-status-notice")).toBeTruthy()
    })
    unmount()

    // 损坏 timeline.json 加载失败时展示 alert 并锁定写入提交
    render(
      <StoryChronicleView
        timelineLoader={vi.fn(async () => {
          throw new Error("Invalid timeline document")
        })}
        worldLoader={vi.fn(async () => null)}
        rulesLoader={vi.fn(async () => null)}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId("chronicle-error-alert")).toBeTruthy()
    })
    fireEvent.change(screen.getByTestId("chronicle-event-text"), { target: { value: "锁写测试" } })
    expect((screen.getByTestId("chronicle-event-submit") as HTMLButtonElement).disabled).toBe(true)
  })
})
