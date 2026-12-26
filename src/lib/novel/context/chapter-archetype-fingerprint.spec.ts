// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  extractChapterArchetypeFingerprints,
  formatArchetypeFingerprintPromptSection,
} from "./chapter-archetype-fingerprint"

describe("chapter-archetype-fingerprint", () => {
  it("严格排除当前章与未来章，仅取近 3-5 章窗口并检出高频复用原型", () => {
    const report = extractChapterArchetypeFingerprints(
      [
        { chapterNumber: 1, text: "暴雨敲打青石屋檐，冷风顺着门缝钻入。他冷笑一声，转身看着门外问：你还要装多久？" },
        { chapterNumber: 2, text: "夜色压低了长街，细雨斜斜落下。她面无表情收起折扇，轻声问：账册呢？" },
        { chapterNumber: 3, text: "“你来晚了。”他把茶盏推到桌心。两人对视片刻，门口突然传来刀光。" },
        { chapterNumber: 4, text: "晨光微寒，雾气尚未散尽。他嘴角抽了抽，反手把门闩落锁，转身问：谁在外面？" },
        // 以下必须被严格排除
        { chapterNumber: 5, text: "“绝不能泄漏当前章。”" },
        { chapterNumber: 6, text: "“绝不能泄漏未来章。”" },
      ],
      5,
      5,
    )
    expect(report).not.toBeNull()
    expect(report?.windowChapters).toEqual([1, 2, 3, 4])
    expect(report?.overusedOpeningArchetypes).toContain("environment_weather")
    expect(report?.overusedEndingArchetypes).toContain("cliffhanger_question")
    expect(report?.overusedComedyArchetypes).toContain("deadpan_banter")
    expect(report?.avoidHints.length).toBeGreaterThanOrEqual(3)

    const formatted = formatArchetypeFingerprintPromptSection(report)
    expect(formatted).toContain("第 1 章")
    expect(formatted).toContain("防复用提醒：")
    expect(formatted).not.toContain("当前章")
  })

  it("首章或无前章返回 null 且格式化为空串，窗口大小钳制在 3-5", () => {
    expect(extractChapterArchetypeFingerprints([], 1)).toBeNull()
    expect(extractChapterArchetypeFingerprints([{ chapterNumber: 1, text: "测试" }], 1)).toBeNull()
    expect(formatArchetypeFingerprintPromptSection(null)).toBe("")

    const many = Array.from({ length: 8 }, (_, idx) => ({
      chapterNumber: idx + 1,
      text: "猛地踹开木门，他冲进院子，转身离开。",
    }))
    const winSmall = extractChapterArchetypeFingerprints(many, 9, 1)
    expect(winSmall?.windowChapters).toEqual([6, 7, 8])
    const winLarge = extractChapterArchetypeFingerprints(many, 9, 20)
    expect(winLarge?.windowChapters).toEqual([4, 5, 6, 7, 8])
  })

  it("覆盖全部开场/收尾/笑点原型分类、非中文文本与无防复用提醒分支", () => {
    expect(extractChapterArchetypeFingerprints([{ chapterNumber: 1, text: "  " }], 2)).toBeNull()
    expect(extractChapterArchetypeFingerprints([], Number.NaN)).toBeNull()
    expect(formatArchetypeFingerprintPromptSection({
      windowChapters: [],
      fingerprints: [],
      overusedOpeningArchetypes: [],
      overusedEndingArchetypes: [],
      overusedComedyArchetypes: [],
      avoidHints: [],
    })).toBe("")

    const report = extractChapterArchetypeFingerprints(
      [
        { chapterNumber: 1, text: "次日清早，街市静悄悄的。他一时弄错以为是乌龙，心中明白这一切才开始。" },
        { chapterNumber: 2, text: "他心想或许终究如此。她苦笑认命自嘲，长街尽头灯火渐暗。" },
        { chapterNumber: 3, text: "大宣三年春，众人安坐堂上。他踩空绊倒，笑着说了句“明天再聊。”" },
        { chapterNumber: 4, text: "12345 !!! ???" },
      ],
      5,
      5,
    )
    expect(report?.fingerprints.map((f) => f.openingArchetype)).toEqual([
      "time_transition",
      "inner_monologue",
      "exposition_open",
      "exposition_open",
    ])
    expect(report?.fingerprints.map((f) => f.endingArchetype)).toEqual([
      "summary_reflection",
      "scenery_fade",
      "dialogue_stinger",
      "cliffhanger_question",
    ])
    expect(report?.fingerprints.map((f) => f.comedyArchetype)).toEqual([
      "misunderstanding_reversal",
      "self_deprecation",
      "physical_slapstick",
      "none",
    ])
    expect(report?.fingerprints[3]?.openingLead3).toBe("")

    const noHintReport = extractChapterArchetypeFingerprints(
      [
        { chapterNumber: 1, text: "“来吧。”他转身关上门闩。" },
        { chapterNumber: 2, text: "大宣历元年，窗外蝉鸣渐歇。" },
      ],
      3,
      3,
    )
    expect(noHintReport?.avoidHints).toEqual([])
    const formatted = formatArchetypeFingerprintPromptSection(noHintReport)
    expect(formatted).not.toContain("防复用提醒：")

    const nonHanziFormatted = formatArchetypeFingerprintPromptSection(
      extractChapterArchetypeFingerprints([{ chapterNumber: 1, text: "12345 !!!" }], 2, 3),
    )
    expect(nonHanziFormatted).toContain("开场=说明性铺陈起手｜")
  })
})
