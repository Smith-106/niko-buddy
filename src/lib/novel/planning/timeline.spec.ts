import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  normalizePath: vi.fn((p: string) => p),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: (...args: unknown[]) => mocks.readFile(...args),
      writeFileAtomic: (...args: unknown[]) => mocks.writeFileAtomic(...args),
  }
})

vi.mock("@/lib/path-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/path-utils")>()
  return {
    ...actual,
      normalizePath: (p: string) => mocks.normalizePath(p),
  }
})

import {
  deleteTimelineEntry,
  formatTimelineFileForContext,
  getTimelineEvents,
  loadTimeline,
  mergeSnapshotTimeline,
  removeChapterTimelineEvents,
  saveTimelineCalendar,
  upsertTimelineEntry,
} from "./timeline"

describe("timeline", () => {
  beforeEach(() => {
    mocks.readFile.mockReset()
    mocks.writeFileAtomic.mockReset()
  })

  it("loads an existing timeline file", async () => {
    mocks.readFile.mockResolvedValueOnce(JSON.stringify({
      version: 1,
      entries: [{ chapterNumber: 2, event: "事件B" }],
      serial: 1,
      updatedAt: "2026-01-01",
    }))

    const tl = await loadTimeline("E:/Novel")
    expect(tl.version).toBe(1)
    expect(tl.entries).toEqual([{ chapterNumber: 2, event: "事件B" }])
    expect(mocks.normalizePath).toHaveBeenCalledWith("E:/Novel")
  })

  it("returns an empty structure when the file is missing", async () => {
    const err: NodeJS.ErrnoException = new Error("ENOENT")
    err.code = "ENOENT"
    mocks.readFile.mockRejectedValueOnce(err)
    expect(await loadTimeline("E:/Novel")).toEqual({ version: 1, entries: [], serial: 0, updatedAt: "" })
  })

  it.each([
    new Error("EACCES: permission denied"),
    new Error("INVALID_UTF8: invalid data"),
    new Error("Failed to read exact UTF-8 from 'E:/not found/.novel/timeline.json': Access is denied. (os error 5)"),
  ])(
    "merge rejects on real read failure (%s) and writes nothing",
    async (readError) => {
      mocks.readFile.mockRejectedValueOnce(readError)
      await expect(mergeSnapshotTimeline("E:/Novel", 1, ["新事件"])).rejects.toBe(readError)
      expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
    },
  )

  it.each([
    "not json",
    JSON.stringify({ version: 2, entries: [] }),
    JSON.stringify({ version: 1, entries: [null], serial: 1, updatedAt: "" }),
  ])("merge rejects on invalid timeline document and writes nothing", async (rawDoc) => {
    mocks.readFile.mockResolvedValueOnce(rawDoc)
    await expect(mergeSnapshotTimeline("E:/Novel", 1, ["新事件"])).rejects.toThrow()
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("mergeSnapshotTimeline no-ops on empty events", async () => {
    await mergeSnapshotTimeline("E:/Novel", 1, [])
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("mergeSnapshotTimeline appends and dedupes events, bumping serial", async () => {
    mocks.readFile.mockResolvedValueOnce(JSON.stringify({
      version: 1,
      entries: [{ chapterNumber: 1, event: "既有事件" }],
      serial: 5,
      updatedAt: "",
    }))

    await mergeSnapshotTimeline("E:/Novel", 1, ["既有事件", "新事件", "新事件"])

    expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1)
    const [path, content] = mocks.writeFileAtomic.mock.calls[0] as [string, string]
    expect(path).toContain(".novel/timeline.json")
    const written = JSON.parse(content)
    expect(written.serial).toBe(6)
    expect(written.entries).toEqual([
      { chapterNumber: 1, event: "既有事件" },
      { chapterNumber: 1, event: "新事件" },
    ])
    expect(written.updatedAt).toBeTruthy()
  })

  it("getTimelineEvents sorts by chapter number", async () => {
    mocks.readFile.mockResolvedValueOnce(JSON.stringify({
      version: 1,
      entries: [
        { chapterNumber: 3, event: "三" },
        { chapterNumber: 1, event: "一" },
        { chapterNumber: 2, event: "二" },
      ],
      serial: 0,
      updatedAt: "",
    }))

    const events = await getTimelineEvents("E:/Novel")
    expect(events.map((e) => e.chapterNumber)).toEqual([1, 2, 3])
  })

  it("does not write when appending would overflow the timeline serial", async () => {
    mocks.readFile.mockResolvedValueOnce(JSON.stringify({ version: 1, entries: [], serial: Number.MAX_SAFE_INTEGER, updatedAt: "" }))
    await expect(mergeSnapshotTimeline("E:/Novel", 1, ["new event"])).rejects.toThrow("Timeline serial is exhausted")
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("serializes concurrent merges — both events land", async () => {
    let raw = JSON.stringify({ version: 1, entries: [], serial: 0, updatedAt: "" })
    mocks.readFile.mockImplementation(async () => raw)
    mocks.writeFileAtomic.mockImplementation(async (_path: string, value: string) => { raw = value })
    await Promise.all([
      mergeSnapshotTimeline("E:/Novel", 1, ["A"]),
      mergeSnapshotTimeline("E:/Novel", 2, ["B"]),
    ])
    const written = JSON.parse(raw)
    expect(written.entries).toEqual([
      { chapterNumber: 1, event: "A" },
      { chapterNumber: 2, event: "B" },
    ])
  })

  it("R2-M03 removeChapterTimelineEvents removes target chapter events under lock and no-ops when absent", async () => {
    mocks.readFile.mockResolvedValueOnce(JSON.stringify({
      version: 1,
      entries: [
        { chapterNumber: 1, event: "第一章" },
        { chapterNumber: 2, event: "第二章A" },
        { chapterNumber: 2, event: "第二章B" },
        { chapterNumber: 3, event: "第三章" },
      ],
      serial: 4,
      updatedAt: "2026-01-01",
    }))

    await expect(removeChapterTimelineEvents("E:/Novel", 2)).resolves.toBe(true)
    expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1)
    const written = JSON.parse(mocks.writeFileAtomic.mock.calls[0]![1] as string)
    expect(written.serial).toBe(5)
    expect(written.entries).toEqual([
      { chapterNumber: 1, event: "第一章" },
      { chapterNumber: 3, event: "第三章" },
    ])

    // 无该章或文件缺失时零写盘返回 false
    mocks.writeFileAtomic.mockClear()
    const enoent = Object.assign(new Error("ENOENT"), { code: "ENOENT" })
    mocks.readFile.mockRejectedValueOnce(enoent)
    await expect(removeChapterTimelineEvents("E:/Novel", 99)).resolves.toBe(false)
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("saveTimelineCalendar persists custom calendar config & sorted anchors and supports clearing", async () => {
    mocks.readFile.mockResolvedValueOnce(JSON.stringify({
      version: 1,
      entries: [{ chapterNumber: 1, event: "开篇" }],
      serial: 2,
      updatedAt: "2026-01-01",
    }))

    const saved = await saveTimelineCalendar("E:/Novel", {
      calendarName: "天启历",
      epochLabel: "天启元年",
      chapterUnitLabel: "年",
      anchors: [
        { chapterNumber: 10, calendarDate: "天启四年·冬", era: "乱世篇" },
        { chapterNumber: 1, calendarDate: "天启三年·秋", era: "起势篇" },
      ],
    })

    expect(saved.serial).toBe(3)
    expect(saved.calendar?.calendarName).toBe("天启历")
    expect(saved.calendar?.anchors.map((a) => a.chapterNumber)).toEqual([1, 10])
    expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1)

    // 传入 null 清除历法配置
    mocks.readFile.mockResolvedValueOnce(mocks.writeFileAtomic.mock.calls[0]![1] as string)
    const cleared = await saveTimelineCalendar("E:/Novel", null)
    expect(cleared.calendar).toBeUndefined()
    expect(cleared.serial).toBe(4)
  })

  it("upsertTimelineEntry & deleteTimelineEntry maintain metadata fields and bump serial", async () => {
    let raw = JSON.stringify({ version: 1, entries: [], serial: 0, updatedAt: "" })
    mocks.readFile.mockImplementation(async () => raw)
    mocks.writeFileAtomic.mockImplementation(async (_path: string, value: string) => { raw = value })

    await upsertTimelineEntry("E:/Novel", {
      chapterNumber: 5,
      event: "城北签约",
      calendarLabel: "天启三年·冬",
      era: "起势篇",
      importance: "turning_point",
    })
    // 同章同事件更新元数据不重复插入
    const updated = await upsertTimelineEntry("E:/Novel", {
      chapterNumber: 5,
      event: "城北签约",
      calendarLabel: "天启三年·腊月",
      era: "起势篇",
      importance: "major",
    })
    expect(updated.entries).toHaveLength(1)
    expect(updated.entries[0]).toEqual({
      chapterNumber: 5,
      event: "城北签约",
      calendarLabel: "天启三年·腊月",
      era: "起势篇",
      importance: "major",
    })
    expect(updated.serial).toBe(2)

    await expect(deleteTimelineEntry("E:/Novel", 5, "城北签约")).resolves.toBe(true)
    expect(JSON.parse(raw).entries).toEqual([])
    await expect(deleteTimelineEntry("E:/Novel", 5, "不存在")).resolves.toBe(false)
  })

  it("rejects corrupt calendar or invalid importance fail-closed without writing", async () => {
    mocks.readFile.mockResolvedValueOnce(JSON.stringify({
      version: 1,
      entries: [{ chapterNumber: 1, event: "事件", importance: "invalid_level" }],
      serial: 1,
      updatedAt: "",
    }))
    await expect(loadTimeline("E:/Novel")).rejects.toThrow()

    mocks.readFile.mockResolvedValueOnce(JSON.stringify({
      version: 1,
      entries: [],
      serial: 1,
      updatedAt: "",
      calendar: { calendarName: "", anchors: "bad" },
    }))
    await expect(loadTimeline("E:/Novel")).rejects.toThrow()
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -3])(
    "upsertTimelineEntry rejects invalid chapterNumber (%s) without writing",
    async (badChapter) => {
      await expect(
        upsertTimelineEntry("E:/Novel", { chapterNumber: badChapter, event: "非法章号事件" }),
      ).rejects.toThrow("positive safe integer")
      expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
    },
  )

  it("upsertTimelineEntry with originalMatch deduplicates when moved onto an existing key", async () => {
    let raw = JSON.stringify({
      version: 1,
      entries: [
        { chapterNumber: 1, event: "事件A" },
        { chapterNumber: 2, event: "事件B" },
      ],
      serial: 1,
      updatedAt: "",
    })
    mocks.readFile.mockImplementation(async () => raw)
    mocks.writeFileAtomic.mockImplementation(async (_path: string, value: string) => { raw = value })

    const updated = await upsertTimelineEntry(
      "E:/Novel",
      { chapterNumber: 2, event: "事件B", importance: "turning_point" },
      { chapterNumber: 1, event: "事件A" },
    )
    expect(updated.entries).toEqual([
      { chapterNumber: 2, event: "事件B", importance: "turning_point" },
    ])
  })

  it("Wave P0: formatTimelineFileForContext 渲染历法纪元与章号过滤后的转折/重大/近期事件", () => {
    const text = formatTimelineFileForContext(
      {
        version: 1,
        serial: 2,
        updatedAt: "2026-12-11T00:00:00.000Z",
        calendar: {
          calendarName: "大胤纪年",
          epochLabel: "元丰元年",
          chapterUnitLabel: "章",
          anchors: [{ chapterNumber: 1, calendarDate: "元丰元年春", era: "元丰", note: "新帝登基" }],
        },
        entries: [
          { chapterNumber: 1, calendarLabel: "元丰元年春", event: "主角拜入青云宗", importance: "turning_point" },
          { chapterNumber: 3, event: "秘境开启", importance: "major" },
          { chapterNumber: 8, event: "未来事件不应剧透", importance: "turning_point" },
        ],
      },
      5,
    )
    expect(text).toContain("历法：大胤纪年")
    expect(text).toContain("元丰元年")
    expect(text).toContain("主角拜入青云宗")
    expect(text).toContain("秘境开启")
    expect(text).not.toContain("未来事件不应剧透")
  })

  it("Wave A: upsertTimelineEntry uses (chapterNumber, eventKey) idempotent primary key", async () => {
    let raw = JSON.stringify({
      version: 1,
      entries: [
        { chapterNumber: 5, eventKey: "sect-exam", event: "初版宗门大比" },
      ],
      serial: 1,
      updatedAt: "",
    })
    mocks.readFile.mockImplementation(async () => raw)
    mocks.writeFileAtomic.mockImplementation(async (_path: string, value: string) => { raw = value })

    const updated = await upsertTimelineEntry("E:/Novel", {
      chapterNumber: 5,
      eventKey: "sect-exam",
      event: "修订后宗门大比决赛",
      importance: "turning_point",
    })
    expect(updated.entries).toHaveLength(1)
    expect(updated.entries[0]).toMatchObject({
      chapterNumber: 5,
      eventKey: "sect-exam",
      event: "修订后宗门大比决赛",
      importance: "turning_point",
    })

    const secondChapter = await upsertTimelineEntry("E:/Novel", {
      chapterNumber: 6,
      eventKey: "sect-exam",
      event: "次章大比余波",
    })
    expect(secondChapter.entries).toHaveLength(2)
  })

  it("#139.5: mergeSnapshotTimeline 对同章改写复述事件幂等合并，dedupeTimelineEntries 一次性清理历史双写", async () => {
    const { dedupeTimelineEntries } = await import("./timeline")
    let raw = JSON.stringify({
      version: 1,
      entries: [
        { chapterNumber: 5, event: "林逸在青云宗大殿击败赵无极夺得外门第一" },
      ],
      serial: 1,
      updatedAt: "",
    })
    mocks.readFile.mockImplementation(async () => raw)
    mocks.writeFileAtomic.mockImplementation(async (_path: string, value: string) => { raw = value })

    await mergeSnapshotTimeline("E:/Novel", 5, ["林逸在青云宗大殿战胜赵无极获得外门第一"])
    const written = JSON.parse(raw)
    expect(written.entries).toHaveLength(1)
    expect(written.entries[0].event).toBe("林逸在青云宗大殿战胜赵无极获得外门第一")

    const deduped = dedupeTimelineEntries([
      { chapterNumber: 5, event: "林逸在青云宗大殿击败赵无极夺得外门第一" },
      { chapterNumber: 5, event: "林逸在青云宗大殿战胜赵无极获得外门第一名" },
      { chapterNumber: 6, event: "宗门开启寒渊秘境试炼" },
    ])
    expect(deduped).toHaveLength(2)
  })

  it("#139.5: dedupeTimelineStore 合并同章近似复述并递增 serial，无重复时不写盘", async () => {
    const { dedupeTimelineStore } = await import("./timeline")
    const longestEvent = "林逸在青云宗大殿以一剑击败赵无极夺得外门第一名并获赐灵剑"
    let raw = JSON.stringify({
      version: 1,
      entries: [
        { chapterNumber: 5, event: "林逸在青云宗大殿击败赵无极夺得外门第一" },
        { chapterNumber: 5, event: longestEvent },
        { chapterNumber: 5, event: "林逸在青云宗大殿战胜赵无极夺得外门第一名" },
        { chapterNumber: 6, event: "宗门开启寒渊秘境试炼" },
      ],
      serial: 3,
      updatedAt: "2026-01-01",
    })
    mocks.readFile.mockImplementation(async () => raw)
    mocks.writeFileAtomic.mockImplementation(async (_path: string, value: string) => {
      raw = value
    })

    const first = await dedupeTimelineStore("E:/Novel")
    expect(first).toEqual({ beforeCount: 4, afterCount: 2, removedCount: 2 })
    expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1)
    const written = JSON.parse(raw)
    expect(written.serial).toBe(4)
    expect(written.entries).toHaveLength(2)
    expect(written.entries[0]).toMatchObject({ chapterNumber: 5, event: longestEvent })
    expect(written.entries[1]).toMatchObject({ chapterNumber: 6, event: "宗门开启寒渊秘境试炼" })

    mocks.writeFileAtomic.mockClear()
    const second = await dedupeTimelineStore("E:/Novel")
    expect(second).toEqual({ beforeCount: 2, afterCount: 2, removedCount: 0 })
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
  })
})
