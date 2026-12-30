// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  DROPOFF_POISON_KINDS,
  READER_GENRE_PRESET_IDS,
  detectDropoffPoisonPoints,
  getReaderGenrePreset,
  simulateReaderPatienceCurve,
  type ReaderPatienceChapterInput,
} from "./reader-patience-simulator"

function buildSuppressChapter(chapterNumber: number): ReaderPatienceChapterInput {
  return {
    chapterNumber,
    title: `憋屈第${chapterNumber}章`,
    tone: "suppress",
    hasSubstantiveDelta: false,
    text: [
      "大殿之上，众人嗤笑不断，林舟遭人当众羞辱，被迫跪下赔罪，屈辱与绝望几乎将他吞没。",
      "长老冷哼一声，又将他的名额无情夺走，他咬牙隐忍却无力反抗，只能在嘲弄声中惨笑退场。",
      "「滚吧，废物。」门外的讥讽刺入耳膜，他重伤吐血，窝囊地倒在雨夜阶下。",
    ].join("\n"),
  }
}

function buildThrillReleaseChapter(chapterNumber: number): ReaderPatienceChapterInput {
  return {
    chapterNumber,
    title: `反杀第${chapterNumber}章`,
    tone: "climax",
    hasActionFight: true,
    hasSubstantiveDelta: true,
    thrillScore: 0.92,
    text: [
      "「今日这笔账，该连本带利清算了！」林舟拔剑暴起，剑气纵横三丈。",
      "长老骇然失色，来不及格挡便被一剑斩断护身法器，全场哗然震惊。",
      "林舟当众突破晋级，强势反杀强敌，夺回宗门秘宝，彻底逆转局势破局登顶。",
      "「还有谁不服？」他环视阶下，众人失声惊呼，大胜而归。",
    ].join("\n"),
  }
}

function buildLongNoDialogueChapter(chapterNumber: number): ReaderPatienceChapterInput {
  const longPara =
    "秋雨顺着青砖檐角缓缓滑落，街市早已被薄雾遮掩，远处城楼的铜钟在潮湿空气里沉沉回响，石板路上只余零星车辙印记与被风吹散的枯叶。"
    + "巡夜的更夫提着昏黄灯笼穿过长巷，影子在斑驳墙面拉得很长，巷尾的茶肆早已熄了炭火，木门紧闭，唯有一只瘦猫蹲在门槛上盯着雨幕发呆。"
    + "江面上的乌篷船随着水波轻轻摇晃，船夫裹紧蓑衣伏在篷内打盹，岸边芦苇沙沙作响，几盏孤灯在水面拉出细碎倒影，夜色越发深沉静谧。"
    + "城西粮仓外的围墙高耸阴冷，墙头瓦片渗出墨色水痕，远处巡防营的马蹄声由远及近又很快消散在拐角，整座古城仿佛陷入漫长无声的沉睡。"
    + "书院后山的松林被山风吹得起伏不定，湿冷的雾气顺着石阶一路漫进荒废已久的偏殿，香炉里积着厚厚一层冷灰，供桌边沿的漆皮早已剥落大半。"
    + "林舟独自站在回廊尽头望着漆黑天幕，耳畔只有雨滴敲打瓦片的单调声响，整整半个时辰过去，四周依然没有半点人声与动静，沉闷得令人喘不过气。"
  return {
    chapterNumber,
    title: `长段无对话第${chapterNumber}章`,
    tone: "neutral",
    text: `${longPara}\n\n${longPara}`,
  }
}

function buildHighAiSlopChapter(chapterNumber: number): ReaderPatienceChapterInput {
  return {
    chapterNumber,
    title: `高频AI腔第${chapterNumber}章`,
    tone: "neutral",
    text: [
      "归根结底，这一切不仅意味着局势的深刻变化，而且象征着前所未有的转折。总而言之，他心中不禁五味杂陈，宛如一幅错综复杂的画卷在眼前缓缓展开。",
      "值得注意的是，在这一刻空气仿佛凝固了一般，某种难以言喻的情绪在他心底油然而生。综上所述，这不仅是一次史无前例的考验，更是一场发人深省的蜕变。",
      "换言之，由此可见命运的齿轮已经悄然转动，综上所述，他深吸一口气，心中暗自下定决心，这无疑是一个划时代的里程碑。",
      "总而言之，值得注意的是，归根结底一切终究是水落石出，不由得令人感慨万千，宛如一场无声的风暴悄然席卷而来。",
    ].join("\n"),
  }
}

function buildExpositionWallChapter(chapterNumber: number): ReaderPatienceChapterInput {
  return {
    chapterNumber,
    title: `说明文灌输第${chapterNumber}章`,
    tone: "neutral",
    text: [
      "所谓灵脉体系，本质上起源于上古时期的灵气划分，按照帝国法则通常分为九大阶层，每一阶层意味着截然不同的权限与资源配额，换言之这是整个大陆等级森严的核心机制。",
      "简而言之，根据圣院机制与古籍记载，修行原理分为以下三个阶段，一方面取决于先天灵根纯度，另一方面取决于法阵结构上的能量传导效率，综上所述其制度设计极为严密。",
      "众所周知，北境联盟的军政制度同样历史悠久，指的是由四大世家共同执掌的议事体系，也就是说任何法令在原则上都必须经过三层审核机制方能生效，由此可见其权力结构极为稳固。",
      "总而言之，这些繁复的体系与法则共同构成了大陆运转的底层原理，换言之任何企图违背制度的行为都将面临法则反噬，这正是古籍反复强调的根本规律。",
    ].join("\n"),
  }
}

describe("reader-patience-simulator — 零 LLM 确定性读者耐心曲线与弃书毒点引擎 (#133.2)", () => {
  it("连续压抑超窗持续扣分并触发 consecutive_suppression 毒点，随后爽点章显著回血", () => {
    const chapters: ReaderPatienceChapterInput[] = [
      buildSuppressChapter(1),
      buildSuppressChapter(2),
      buildSuppressChapter(3),
      buildSuppressChapter(4),
      buildThrillReleaseChapter(5),
    ]

    const report = simulateReaderPatienceCurve(chapters, { preset: "balanced_commercial" })
    expect(report.points).toHaveLength(5)

    // 前 4 章连续压抑，耐心余额单调递减
    expect(report.points[0]!.patienceAfter).toBeLessThan(report.initialPatience)
    expect(report.points[1]!.patienceAfter).toBeLessThan(report.points[0]!.patienceAfter)
    expect(report.points[2]!.patienceAfter).toBeLessThan(report.points[1]!.patienceAfter)
    expect(report.points[3]!.patienceAfter).toBeLessThan(report.points[2]!.patienceAfter)

    // 第 3/4 章超过 2.5 章压抑窗，应检出 consecutive_suppression 毒点
    const suppressionPoisons = report.poisonPoints.filter((p) => p.kind === "consecutive_suppression")
    expect(suppressionPoisons.length).toBeGreaterThanOrEqual(2)
    expect(suppressionPoisons.some((p) => p.chapterNumber === 3)).toBe(true)
    expect(suppressionPoisons.some((p) => p.chapterNumber === 4)).toBe(true)

    // 第 5 章高潮反杀显著回血，且总分钳制在 [0, 100]
    const ch4 = report.points[3]!
    const ch5 = report.points[4]!
    expect(ch5.thrillRecovery).toBeGreaterThan(10)
    expect(ch5.patienceAfter).toBeGreaterThan(ch4.patienceAfter)
    for (const pt of report.points) {
      expect(pt.patienceAfter).toBeGreaterThanOrEqual(0)
      expect(pt.patienceAfter).toBeLessThanOrEqual(100)
    }
  })

  it("检出长段无对话、高频 AI 腔与说明文连续段三类文本毒点切片，并附带段落范围与摘录", () => {
    const chapters: ReaderPatienceChapterInput[] = [
      buildLongNoDialogueChapter(1),
      buildHighAiSlopChapter(2),
      buildExpositionWallChapter(3),
    ]

    const poisons = detectDropoffPoisonPoints(chapters, { preset: "balanced_commercial" })
    const kinds = new Set(poisons.map((p) => p.kind))
    expect(kinds.has("long_no_dialogue")).toBe(true)
    expect(kinds.has("high_ai_slop")).toBe(true)
    expect(kinds.has("exposition_wall")).toBe(true)

    for (const item of poisons) {
      expect(item.excerpt.length).toBeGreaterThan(10)
      expect(item.paragraphRange).not.toBeNull()
      expect(item.patienceImpact).toBeGreaterThan(0)
      expect(DROPOFF_POISON_KINDS).toContain(item.kind)
    }
  })

  it("品类敏感度预设切实影响阈值与扣分：快节奏爽文比慢热群像对压抑/无对话更敏感", () => {
    const chapters: ReaderPatienceChapterInput[] = [
      buildSuppressChapter(1),
      buildSuppressChapter(2),
      buildSuppressChapter(3),
      buildLongNoDialogueChapter(4),
    ]

    const fastReport = simulateReaderPatienceCurve(chapters, { preset: "fast_paced_shuangwen" })
    const slowReport = simulateReaderPatienceCurve(chapters, { preset: "literary_slowburn" })

    expect(fastReport.presetId).toBe("fast_paced_shuangwen")
    expect(slowReport.presetId).toBe("literary_slowburn")
    expect(fastReport.summary.endPatience).toBeLessThan(slowReport.summary.endPatience)
    expect(fastReport.summary.totalPoisonCount).toBeGreaterThanOrEqual(slowReport.summary.totalPoisonCount)
    expect(READER_GENRE_PRESET_IDS).toHaveLength(4)
    expect(getReaderGenrePreset("mystery_suspense").id).toBe("mystery_suspense")
  })

  it("100% 确定性可复现，且严格锁定 P2 非阻断分级（永不覆盖 P0 Consistency / P1 Anti-AI）", () => {
    const chapters: ReaderPatienceChapterInput[] = [
      buildSuppressChapter(1),
      buildHighAiSlopChapter(2),
      buildExpositionWallChapter(3),
      buildThrillReleaseChapter(4),
    ]

    const first = simulateReaderPatienceCurve(chapters, { preset: "balanced_commercial" })
    const second = simulateReaderPatienceCurve(chapters, { preset: "balanced_commercial" })
    expect(second).toEqual(first)

    expect(first.gatePolicy).toEqual({
      priority: "P2",
      overridesConsistencyP0: false,
      overridesAntiAiP1: false,
      deterministic: true,
      zeroLlm: true,
    })
    for (const p of first.poisonPoints) {
      expect(p.priority).toBe("P2")
      expect(p.blocksConsistencyGate).toBe(false)
      expect(p.blocksAntiAiGate).toBe(false)
    }
  })

  it("空章节列表优雅返回健康空态，且源码零静态导入 canon 或网络请求", () => {
    const empty = simulateReaderPatienceCurve([], { preset: "balanced_commercial" })
    expect(empty.points).toEqual([])
    expect(empty.poisonPoints).toEqual([])
    expect(empty.summary.chapterCount).toBe(0)
    expect(empty.summary.dropoffRiskLevel).toBe("healthy")

    const source = readFileSync(resolve(__dirname, "./reader-patience-simulator.ts"), "utf8")
    expect(source).not.toMatch(/from\s+["'][^"']*\/canon(?:\/|["'])/)
    expect(source).not.toMatch(/\bfetch\s*\(/)
  })
})
