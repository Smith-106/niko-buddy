// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  auditBookChapterTitles,
  auditChapterTitle,
} from "./chapter-title-audit"

describe("auditChapterTitle", () => {
  it("scores strong commercial web-novel titles (12-28 chars with multi-hooks) as S/A and OK", () => {
    const res = auditChapterTitle({
      chapterNumber: 48,
      title: "第48章：我当场甩出退婚书，真相曝光后全场跪地求饶！",
      filePath: "QM/chapters/048.md",
    })

    expect(res.filePath).toBe("QM/chapters/048.md")
    expect(res.normalizedTitle).toBe("我当场甩出退婚书，真相曝光后全场跪地求饶！")
    expect(res.lengthGrade).toBe("optimal")
    expect(res.isOldLiteraryStyle).toBe(false)
    expect(res.matchedHooks.action.length).toBeGreaterThan(0)
    expect(res.matchedHooks.conflict.length).toBeGreaterThan(0)
    expect(res.matchedHooks.suspense.length).toBeGreaterThan(0)
    expect(res.matchedHooks.rhetorical.length).toBeGreaterThan(0)
    expect(res.hookCategoryCount).toBe(4)
    expect(res.hookDensity).toBe(1)
    expect(res.score).toBe(100)
    expect(res.grade).toBe("S")
    expect(res.priority).toBe("OK")
    expect(res.issues).toEqual([])
  })

  it("classifies every length band accurately including empty, critically_short, short, long, critically_long", () => {
    const empty = auditChapterTitle({ chapterNumber: 1, title: "第1章   " })
    expect(empty.lengthGrade).toBe("empty")
    expect(empty.priority).toBe("P0")
    expect(empty.grade).toBe("D")
    expect(empty.issues.some((i) => i.code === "TITLE_EMPTY")).toBe(true)

    const critShort = auditChapterTitle({ chapterNumber: 2, title: "开局打脸" })
    expect(critShort.lengthGrade).toBe("critically_short")
    expect(critShort.priority).toBe("P0")
    expect(critShort.issues.some((i) => i.code === "TITLE_TOO_SHORT_SEVERE")).toBe(true)

    const short = auditChapterTitle({ chapterNumber: 3, title: "主角当场反杀众人傻眼" })
    expect(short.lengthGrade).toBe("short")
    expect(short.priority).toBe("P1")
    expect(short.issues.some((i) => i.code === "TITLE_TOO_SHORT")).toBe(true)

    const longTitle = auditChapterTitle({
      chapterNumber: 4,
      title: "我当场甩出证据曝光真相后，所有轻视我的长老全都跪地求饶哭着后悔！",
    })
    expect(longTitle.lengthGrade).toBe("long")
    expect(longTitle.priority).toBe("P2")
    expect(longTitle.issues.some((i) => i.code === "TITLE_TOO_LONG")).toBe(true)

    const critLong = auditChapterTitle({
      chapterNumber: 5,
      title: "当我当场甩出三份铁证彻底曝光幕后黑手真实身份后，整个宗门上下所有长老和弟子竟然全都傻眼跪地痛哭求饶！",
    })
    expect(critLong.lengthGrade).toBe("critically_long")
    expect(critLong.priority).toBe("P1")
    expect(critLong.issues.some((i) => i.code === "TITLE_TOO_LONG_SEVERE")).toBe(true)
  })

  it("flags old-style seven-char parallelism, symmetric couplets, classical 4-6 char imagery, and placeholders", () => {
    const sevenChar = auditChapterTitle({ chapterNumber: 10, title: "第十章 寒梅映雪剑如霜" })
    expect(sevenChar.isOldLiteraryStyle).toBe(true)
    expect(sevenChar.priority).toBe("P0")
    expect(sevenChar.issues.some((i) => i.code === "OLD_LITERARY_STYLE")).toBe(true)

    const couplet = auditChapterTitle({ chapterNumber: 11, title: "孤影寒灯，夜雨惊鸿" })
    expect(couplet.isOldLiteraryStyle).toBe(true)
    expect(couplet.priority).toBe("P0")

    const shortImagery = auditChapterTitle({ chapterNumber: 12, title: "雨夜孤灯" })
    expect(shortImagery.isOldLiteraryStyle).toBe(true)

    const placeholder = auditChapterTitle({ chapterNumber: 13, title: "过渡" })
    expect(placeholder.priority).toBe("P0")
    expect(placeholder.issues.some((i) => i.code === "GENERIC_PLACEHOLDER_TITLE")).toBe(true)
  })

  it("flags zero-hook flat titles and single-hook weak variety titles", () => {
    const zeroHook = auditChapterTitle({
      chapterNumber: 20,
      title: "今天上午大家一起坐在院子里吃早饭聊天",
    })
    expect(zeroHook.totalHookHits).toBe(0)
    expect(zeroHook.issues.some((i) => i.code === "LOW_HOOK_DENSITY")).toBe(true)
    expect(zeroHook.priority).toBe("P1")

    const singleHook = auditChapterTitle({
      chapterNumber: 21,
      title: "今天上午大家一起坐在院子里喝茶，竟然下雨",
    })
    expect(singleHook.hookCategoryCount).toBe(1)
    expect(singleHook.totalHookHits).toBe(1)
    expect(singleHook.issues.some((i) => i.code === "WEAK_HOOK_VARIETY")).toBe(true)
  })
})

describe("auditBookChapterTitles", () => {
  it("aggregates metrics and prioritizes P0 > P1 > P2 > OK with lowest score first", () => {
    const report = auditBookChapterTitles([
      { chapterNumber: 3, title: "我直接踹开大殿曝光真相，全场傻眼求饶！" },
      { chapterNumber: 1, title: "雪夜归人泪满襟" },
      { chapterNumber: 2, title: "今天大家坐在屋子里讨论明天的采购安排" },
      { chapterNumber: 4, title: "我当场掏出底牌，把这群白眼狼彻底打脸镇压后，大家一起吃饭聊天看看风景！" },
    ])

    expect(report.totalChapters).toBe(4)
    expect(report.oldLiteraryCount).toBe(1)
    expect(report.zeroHookCount).toBe(2)
    expect(report.optimalLengthCount).toBe(2)
    expect(report.optimalLengthRatio).toBe(0.5)
    expect(report.results.map((r) => r.chapterNumber)).toEqual([1, 2, 3, 4])
    expect(report.prioritizedQueue[0]?.chapterNumber).toBe(1)
    expect(report.prioritizedQueue[0]?.priority).toBe("P0")
    expect(report.prioritizedQueue[report.prioritizedQueue.length - 1]?.chapterNumber).toBe(3)
    expect(report.prioritizedQueue[report.prioritizedQueue.length - 1]?.priority).toBe("OK")

    const topTwo = auditBookChapterTitles(
      [
        { chapterNumber: 1, title: "雪夜归人泪满襟" },
        { chapterNumber: 2, title: "今天大家坐在屋子里讨论明天的采购安排" },
        { chapterNumber: 3, title: "我直接踹开大殿曝光真相，全场傻眼求饶！" },
      ],
      { topLimit: 2 },
    )
    expect(topTwo.prioritizedQueue).toHaveLength(2)

    const emptyReport = auditBookChapterTitles([])
    expect(emptyReport.totalChapters).toBe(0)
    expect(emptyReport.averageScore).toBe(0)
    expect(emptyReport.optimalLengthRatio).toBe(0)

    // Same priority + different score & same priority + identical score tie-break by chapterNumber
    const tieReport = auditBookChapterTitles([
      { chapterNumber: 8, title: "雪夜归人泪满襟" },
      { chapterNumber: 5, title: "寒梅映雪剑如霜" },
      { chapterNumber: 2, title: "无题" },
      { chapterNumber: 9, title: "今天上午大家一起坐在院子里吃早饭聊天" },
      { chapterNumber: 4, title: "今天上午大家一起坐在院子里吃早饭聊天" },
    ])
    const p0Chapters = tieReport.prioritizedQueue.filter((i) => i.priority === "P0").map((i) => i.chapterNumber)
    expect(p0Chapters).toEqual([5, 8, 2])
    const p1Chapters = tieReport.prioritizedQueue.filter((i) => i.priority === "P1").map((i) => i.chapterNumber)
    expect(p1Chapters).toEqual([4, 9])
  })
})
