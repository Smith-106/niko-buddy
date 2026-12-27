// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { analyzeChapterMicroRhythmDeterministic, analyzeGoldenThreeDeterministic } from "./story-structure-engine"
import {
  buildBookBenchmarkMatrix,
  evaluateProjectStyleSelfCalibration,
  fuseBenchmarkToStylePreset,
  type BenchmarkBookInput,
} from "./benchmark-matrix"
import type { BookStructureProfile } from "./types"

function makeStructure(firstOffset: number, tension: number): BookStructureProfile {
  const beat = {
    ...analyzeChapterMicroRhythmDeterministic(1, "第一章", "退婚打脸！危机逼近！"),
    tensionScore: tension,
  }
  const g3 = {
    ...analyzeGoldenThreeDeterministic([{ chapterNumber: 1, body: "退婚危机", beat }]),
    firstConflictCharOffset: firstOffset,
  }
  return {
    schemaVersion: 1,
    generatedAt: 1,
    analyzedChapterRange: { start: 1, end: 1 },
    goldenThree: g3,
    chapterBeats: [beat],
    hookCounts: {
      crisis_imminent: 3,
      info_gap_reveal: 1,
      faction_pressure: 0,
      emotional_break: 0,
      profit_reversal: 0,
      mystery_seed: 2,
      other: 0,
    },
    payoffCounts: {
      face_slap: 2,
      upgrade: 1,
      harvest: 0,
      reversal: 0,
      comedy: 0,
      angst: 0,
      mystery_reveal: 0,
      none: 0,
    },
    worldviewGoldfinger: {
      highConceptPitch: "逆袭",
      goldfingerCoreRule: "推演",
      costOrCooldown: "消耗灵力",
      upgradeLoop: "循环",
      volumeArcPattern: "30章一卷",
    },
    desensitizedTemplate: {
      schemaVersion: 1,
      generatedAt: 1,
      openingBeatPattern: [],
      chapterMicroBeatCycle: [],
      volumeArcTemplate: "",
      hookDistributionGuide: "",
      antiPlagiarismNotice: "严禁抄袭",
    },
    llmEnhanced: false,
  }
}

const BOOK_A: BenchmarkBookInput = {
  bookId: "book-a",
  title: "短句快节奏样本",
  sampleText:
    "风急。门开。“滚出去吧！”他抬手甩开袖子，冷笑一声。“咋回事？行不行啊？”街口火光刺眼，脚步声急促逼近。".repeat(6),
  structureProfile: makeStructure(90, 8.2),
}

const BOOK_B: BenchmarkBookInput = {
  bookId: "book-b",
  title: "均衡对话样本",
  sampleText:
    "夜雨敲打窗棂，他推开木门。“怎么着，真打算反了？”对方冷风里站定，手按刀柄。“没准儿呢。”寒意扑面而来。".repeat(6),
  structureProfile: makeStructure(150, 7.4),
}

describe("benchmark-matrix & post-writing 24D self-calibration (Issue #58)", () => {
  it("computes P25/median/P75 envelopes across multiple books and aggregates structure patterns", () => {
    const matrix = buildBookBenchmarkMatrix([BOOK_A, BOOK_B])
    expect(matrix.bookCount).toBe(2)
    expect(matrix.styleDimensions).toHaveLength(24)
    const avgLen = matrix.styleDimensions.find((d) => d.key === "avgSentenceLength")!
    expect(avgLen.min).toBeLessThanOrEqual(avgLen.median)
    expect(avgLen.median).toBeLessThanOrEqual(avgLen.max)
    expect(matrix.structureSummary.booksWithStructure).toBe(2)
    expect(matrix.structureSummary.firstConflictMedian).toBe(120)
    expect(matrix.structureSummary.topCommonHooks[0]?.hook).toBe("crisis_imminent")
    expect(matrix.summaryMarkdown).toContain("多书横向对比矩阵")
  })

  it("fuses benchmark matrix into a desensitized original BookStyleProfile with zero source samples", () => {
    const matrix = buildBookBenchmarkMatrix([BOOK_A, BOOK_B])
    const preset = fuseBenchmarkToStylePreset(matrix, { trackLabel: "悬疑修仙爽文" })
    expect(preset.samples).toEqual([])
    expect(preset.dimensions24?.dimensionCount).toBe(24)
    expect(preset.voiceStyleGuide?.punctuationStyle).toContain("悬疑修仙爽文")
    expect(preset.constitution).not.toContain("短句快节奏样本")
    expect(preset.constitution).not.toContain("均衡对话样本")
  })

  it("detects Top 3 drifted dimensions against target preset/matrix and emits concise micro-constraints", () => {
    const matrix = buildBookBenchmarkMatrix([BOOK_A, BOOK_B])
    const preset = fuseBenchmarkToStylePreset(matrix)

    // 构造一篇严重偏离目标风格（超长书面句 + 零对白 + 高 AI 套话）的近期章节
    const driftedChapter = (
      "值得一提的是，总而言之不可否认，他在漫长而复杂且深沉无比的漫漫长夜之中陷入沉思并且五味杂陈百感交集，" +
      "仿佛在诉说着某种意义上令人震惊的宏大历史变迁与难以言喻的内心深处波动，嘴角勾起一抹眼神中闪过一丝复杂的神色。"
    ).repeat(8)

    const reportVsMatrix = evaluateProjectStyleSelfCalibration([driftedChapter], matrix, { topK: 3 })
    expect(reportVsMatrix.drifted).toBe(true)
    expect(reportVsMatrix.topDrifts.length).toBeGreaterThan(0)
    expect(reportVsMatrix.topDrifts.length).toBeLessThanOrEqual(3)
    expect(reportVsMatrix.alignmentScore).toBeLessThan(90)
    expect(reportVsMatrix.nextChapterMicroConstraints).toContain("下章定向微调")

    const reportVsPreset = evaluateProjectStyleSelfCalibration([driftedChapter], preset, { topK: 3 })
    expect(reportVsPreset.drifted).toBe(true)
    expect(reportVsPreset.topDrifts.length).toBeGreaterThan(0)

    const emptyReport = evaluateProjectStyleSelfCalibration([], preset)
    expect(emptyReport.drifted).toBe(false)
    expect(emptyReport.alignmentScore).toBe(100)
    expect(emptyReport.nextChapterMicroConstraints).toBe("")
  })
})
