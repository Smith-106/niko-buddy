// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import type { CharacterState } from "../character/character-state"
import {
  recordCharacterStateChapterSnapshot,
  resolveCharacterStateAsOf,
} from "../character/character-state-slice"
import type { TimelineFile } from "./timeline"
import {
  deriveStoryClockSummary,
  parseChapterTimelineMeta,
  shouldBlockMainlineHeadWrite,
} from "./story-timeline-axis"

function makeCharacter(overrides: Partial<CharacterState> = {}): CharacterState {
  return {
    characterName: "林砚",
    currentLocation: "京城",
    status: "完好",
    equipment: ["玄铁剑"],
    abilities: ["御剑"],
    relationships: {},
    lastUpdatedChapter: 10,
    lastUpdatedAt: "2026-12-20T00:00:00Z",
    isAlive: true,
    ...overrides,
  }
}

describe("story-timeline-axis (#174 双时间轴元模型与只读故事时钟)", () => {
  it("parseChapterTimelineMeta 正确解析 timelineMode / storyDayOffset / 中文别名并在缺省时退化为 mainline", () => {
    expect(parseChapterTimelineMeta(undefined)).toEqual({
      timelineMode: "mainline",
      isExplicitMode: false,
      blocksMainlineHeadWrite: false,
    })

    expect(
      parseChapterTimelineMeta({
        timelineMode: "flashback",
        storyDayOffset: -1095,
        storyDateLabel: "天元元年冬",
      }),
    ).toEqual({
      timelineMode: "flashback",
      storyDayOffset: -1095,
      storyDateLabel: "天元元年冬",
      isExplicitMode: true,
      blocksMainlineHeadWrite: true,
    })

    const markdown = [
      "---",
      "title: \"第十一章 往事\"",
      "timeline_mode: 番外",
      "story_day_offset: -30",
      "story_date_label: '仲秋初五'",
      "---",
      "正文内容",
    ].join("\n")
    expect(parseChapterTimelineMeta(markdown)).toEqual({
      timelineMode: "sidestory",
      storyDayOffset: -30,
      storyDateLabel: "仲秋初五",
      isExplicitMode: true,
      blocksMainlineHeadWrite: true,
    })

    expect(parseChapterTimelineMeta({ timelineMode: "interlude", storyDayOffset: 0 })).toEqual({
      timelineMode: "interlude",
      storyDayOffset: 0,
      isExplicitMode: true,
      blocksMainlineHeadWrite: false,
    })

    expect(parseChapterTimelineMeta({ timelineMode: "unknown-mode", storyDayOffset: "not-a-num" })).toEqual({
      timelineMode: "mainline",
      isExplicitMode: false,
      blocksMainlineHeadWrite: false,
    })
  })

  it("shouldBlockMainlineHeadWrite 仅对 flashback 与 sidestory 返回 true", () => {
    expect(shouldBlockMainlineHeadWrite("flashback")).toBe(true)
    expect(shouldBlockMainlineHeadWrite("sidestory")).toBe(true)
    expect(shouldBlockMainlineHeadWrite("mainline")).toBe(false)
    expect(shouldBlockMainlineHeadWrite("interlude")).toBe(false)
    expect(shouldBlockMainlineHeadWrite(undefined)).toBe(false)
    expect(shouldBlockMainlineHeadWrite(null)).toBe(false)
  })

  it("character-state-slice skipHeadUpdate=true 时仅追加切片快照，严禁覆写主线 head（flashback/sidestory 隔离）", () => {
    const ch10Mainline = recordCharacterStateChapterSnapshot(
      undefined,
      makeCharacter({
        currentLocation: "京城皇宫",
        status: "金丹圆满",
        equipment: ["青霜剑"],
        isAlive: true,
        lastUpdatedChapter: 10,
      }),
      10,
      { note: "主线第10章" },
    ).state

    // 第 11 章为回忆章（flashback）：角色当年在外门重伤濒死
    const flashbackInput = makeCharacter({
      currentLocation: "青云外门",
      status: "重伤昏迷",
      equipment: ["木剑"],
      isAlive: false,
      deathChapter: 11,
      lastUpdatedChapter: 11,
    })
    const blocked = shouldBlockMainlineHeadWrite("flashback")
    expect(blocked).toBe(true)

    const result = recordCharacterStateChapterSnapshot(ch10Mainline, flashbackInput, 11, {
      skipHeadUpdate: blocked,
      note: "flashback",
    })

    // 主线 head 纹丝不动
    expect(result.state.currentLocation).toBe("京城皇宫")
    expect(result.state.status).toBe("金丹圆满")
    expect(result.state.equipment).toEqual(["青霜剑"])
    expect(result.state.isAlive).toBe(true)
    expect(result.state.deathChapter).toBeUndefined()
    expect(result.state.lastUpdatedChapter).toBe(10)

    // 但第 11 章切片快照依然被忠实记录，供历史/回忆回查
    expect(result.state.chapterSnapshots?.["10"]?.currentLocation).toBe("京城皇宫")
    expect(result.state.chapterSnapshots?.["11"]?.currentLocation).toBe("青云外门")
    expect(result.state.chapterSnapshots?.["11"]?.note).toBe("flashback")
    expect(resolveCharacterStateAsOf(result.state, 10)?.currentLocation).toBe("京城皇宫")
  })

  it("character-state-slice skipHeadUpdate=false（mainline/interlude）正常推进主线 head", () => {
    const ch10Mainline = recordCharacterStateChapterSnapshot(
      undefined,
      makeCharacter({ currentLocation: "京城", status: "完好", lastUpdatedChapter: 10 }),
      10,
    ).state
    const ch11Interlude = makeCharacter({ currentLocation: "边关", status: "备战", lastUpdatedChapter: 11 })
    const res = recordCharacterStateChapterSnapshot(ch10Mainline, ch11Interlude, 11, {
      skipHeadUpdate: shouldBlockMainlineHeadWrite("interlude"),
    })
    expect(res.state.currentLocation).toBe("边关")
    expect(res.state.status).toBe("备战")
    expect(res.state.lastUpdatedChapter).toBe(11)
  })

  it("deriveStoryClockSummary 复用 .novel/timeline.json StoryCalendarConfig 派生季节、气候提示、年龄与临期约定倒计时", () => {
    const timelineFile: TimelineFile = {
      version: 1,
      serial: 3,
      updatedAt: "2026-12-20",
      calendar: {
        calendarName: "大宣纪年",
        epochLabel: "天元历",
        chapterUnitLabel: "章",
        anchors: [
          { chapterNumber: 1, calendarDate: "天元三年春三月", era: "天元三年" },
          { chapterNumber: 10, calendarDate: "天元三年仲秋十五", era: "天元三年" },
        ],
      },
      entries: [
        { chapterNumber: 10, event: "抵京入宫", importance: "minor" },
        { chapterNumber: 12, event: "宗门大比期限", calendarLabel: "天元三年九月初一", importance: "major" },
        { chapterNumber: 18, event: "北境决战", importance: "turning_point" },
      ],
    }

    const summary = deriveStoryClockSummary({
      currentChapter: 10,
      chapterFrontmatter: { timelineMode: "mainline", storyDayOffset: 0 },
      timelineFile,
      currentStoryYear: 1020,
      currentStoryDay: 210,
      characterAges: [
        { characterName: "林砚", birthStoryYear: 1002 },
        { characterName: "苏青", baseAge: 19 },
      ],
      deadlines: [
        { id: "pact-1", title: "三年之约", targetStoryDay: 215, targetDateLabel: "仲秋二十" },
      ],
    })

    expect(summary.hasCalendarConfig).toBe(true)
    expect(summary.calendarName).toBe("大宣纪年")
    expect(summary.eraLabel).toBe("天元三年")
    expect(summary.calendarDateLabel).toBe("天元三年仲秋十五")
    expect(summary.season).toBe("autumn")
    expect(summary.seasonLabel).toBe("秋季")
    expect(summary.climateHint).toContain("秋季")
    expect(summary.meta.blocksMainlineHeadWrite).toBe(false)
    expect(summary.derivedAges).toEqual([
      { characterName: "林砚", age: 18, source: "birth_story_year" },
      { characterName: "苏青", age: 19, source: "base_age_offset" },
    ])
    expect(summary.countdowns.map((c) => c.id)).toEqual([
      "pact-1",
      "tl:ch12:宗门大比期限",
      "tl:ch18:北境决战",
    ])
    expect(summary.countdowns[0]).toMatchObject({
      remainingValue: 5,
      unit: "days",
      urgency: "imminent",
    })
    expect(summary.countdowns[1]).toMatchObject({
      remainingValue: 2,
      unit: "chapters",
      urgency: "imminent",
    })
  })

  it("未配置历法的旧项目 100% 优雅降级为 mainline 与纯章号显示", () => {
    const summary = deriveStoryClockSummary({
      currentChapter: 7,
      timelineFile: null,
    })
    expect(summary.hasCalendarConfig).toBe(false)
    expect(summary.calendarDateLabel).toBe("第 7 章")
    expect(summary.season).toBeNull()
    expect(summary.climateHint).toBeNull()
    expect(summary.meta.timelineMode).toBe("mainline")
    expect(summary.meta.isExplicitMode).toBe(false)
    expect(summary.meta.blocksMainlineHeadWrite).toBe(false)
    expect(summary.countdowns).toEqual([])
  })

  it("护栏自检：character-state-slice.ts 与 chapter-ingest.ts 零新增静态导入 story-timeline-axis", () => {
    const sliceSrc = readFileSync(
      resolve(process.cwd(), "src/lib/novel/character/character-state-slice.ts"),
      "utf8",
    )
    const ingestSrc = readFileSync(
      resolve(process.cwd(), "src/lib/novel/chapter/chapter-ingest.ts"),
      "utf8",
    )
    expect(sliceSrc).not.toContain("story-timeline-axis")
    expect(ingestSrc).not.toContain("story-timeline-axis")
    expect(sliceSrc).toContain("skipHeadUpdate?: boolean")
    expect(ingestSrc).toContain('timelineMode?: "mainline" | "flashback" | "interlude" | "sidestory"')
  })

  it("Issue #208-2: 回忆/番外模式下优先按 storyDateLabel 与 storyDayOffset 推导季节，不被主线 matchedSeasonAnchor 覆盖", () => {
    const mainlineSummerAnchor = [
      {
        chapter: 50,
        seasonAnchor: {
          season: "summer" as const,
          dayIndex: 135,
          label: "景和三年盛夏",
        },
      },
    ]

    // 1) 回忆章带 storyDateLabel="三年前腊月" -> 应判 winter，而非主线 summer
    const flashbackByLabel = deriveStoryClockSummary({
      currentChapter: 51,
      chapterFrontmatter: {
        timelineMode: "flashback",
        storyDateLabel: "三年前腊月",
      },
      seasonAnchors: mainlineSummerAnchor,
    })
    expect(flashbackByLabel.meta.blocksMainlineHeadWrite).toBe(true)
    expect(flashbackByLabel.season).toBe("winter")

    // 2) 番外章带 storyDayOffset=-100（day 135 - 100 = 35 -> spring）-> 应判 spring，而非主线 summer
    const sidestoryByOffset = deriveStoryClockSummary({
      currentChapter: 51,
      chapterFrontmatter: {
        timelineMode: "sidestory",
        storyDayOffset: -100,
      },
      seasonAnchors: mainlineSummerAnchor,
    })
    expect(sidestoryByOffset.meta.blocksMainlineHeadWrite).toBe(true)
    expect(sidestoryByOffset.effectiveStoryDay).toBe(35)
    expect(sidestoryByOffset.season).toBe("spring")
  })
})
