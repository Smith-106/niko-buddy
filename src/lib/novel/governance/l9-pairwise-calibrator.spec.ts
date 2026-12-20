// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  L9_DIMENSIONS,
  applyJudgeCalibration,
  computeCrossJudgeAgreement,
  computeKendallTau,
  computeMedian,
  computePairwiseWinRates,
  estimateJudgeCalibrationOffsets,
  evaluateTrackL9Readiness,
  resolveSampleOverall,
  type L9ChapterMechanicalGate,
  type L9DimensionScores,
  type L9JudgeScoreSample,
} from "./l9-pairwise-calibrator"

function makeScores(base: number, overrides?: Partial<L9DimensionScores>): L9DimensionScores {
  return {
    consistency: base,
    character: base,
    continuity: base,
    thrill: base,
    pacing: base,
    pull: base,
    ...overrides,
  }
}

function buildMultiJudgeDataset(opts?: {
  judgeBShift?: number
  samplesPerJudge?: number
  chapterBases?: Record<string, number>
}): { samples: L9JudgeScoreSample[]; gates: L9ChapterMechanicalGate[] } {
  const shift = opts?.judgeBShift ?? -1.2
  const perJudge = opts?.samplesPerJudge ?? 3
  const chapterBases = opts?.chapterBases ?? { ch01: 9.1, ch02: 9.25, ch03: 9.4 }
  const samples: L9JudgeScoreSample[] = []
  const gates: L9ChapterMechanicalGate[] = []

  for (const [chapterId, base] of Object.entries(chapterBases)) {
    gates.push({
      chapterId,
      consistencyPassed: true,
      antiAiPassed: true,
      fullContextWindow: true,
    })
    for (let i = 0; i < perJudge; i += 1) {
      samples.push({
        chapterId,
        judgeModel: "kiro-sonnet-5.5",
        sampleIndex: i,
        scores: makeScores(base),
        packHash: `pack-${chapterId}`,
        chapterTextHash: `text-${chapterId}`,
      })
      samples.push({
        chapterId,
        judgeModel: "deepseek-v4-pro",
        sampleIndex: i,
        scores: makeScores(base + shift),
        packHash: `pack-${chapterId}`,
        chapterTextHash: `text-${chapterId}`,
      })
    }
  }
  return { samples, gates }
}

describe("l9-pairwise-calibrator", () => {
  it("computes medians, sample overall and Kendall tau across edge cases", () => {
    expect(computeMedian([])).toBe(0)
    expect(computeMedian([9.2])).toBe(9.2)
    expect(computeMedian([8.0, 9.0, 9.5, 10.0])).toBe(9.25)
    expect(resolveSampleOverall({ chapterId: "c1", judgeModel: "m1", sampleIndex: 0, scores: makeScores(9), overall: 9.3 })).toBe(9.3)
    expect(resolveSampleOverall({ chapterId: "c1", judgeModel: "m1", sampleIndex: 0, scores: makeScores(8.4) })).toBe(8.4)
    expect(computeKendallTau([1], [1])).toBe(1)
    expect(computeKendallTau([9, 9], [9, 9])).toBe(1)
    expect(computeKendallTau([8.1, 8.5, 9.2], [7.0, 7.4, 8.1])).toBe(1)
    expect(computeKendallTau([8.1, 8.5, 9.2], [9.2, 8.5, 8.1])).toBe(-1)
  })

  it("removes systematic -1.2 cross-model bias via anchor calibration and passes L9 readiness", () => {
    const { samples, gates } = buildMultiJudgeDataset({ judgeBShift: -1.2, samplesPerJudge: 3 })
    const anchors = {
      ch01: makeScores(9.1),
      ch02: makeScores(9.25),
      ch03: makeScores(9.4),
    }

    const report = evaluateTrackL9Readiness({
      samples,
      mechanicalGates: gates,
      anchors,
      pairwiseComparisons: [
        { chapterA: "ch03", chapterB: "ch01", winner: "A", judgeModel: "kiro-sonnet-5.5" },
        { chapterA: "ch03", chapterB: "ch02", winner: "A", judgeModel: "deepseek-v4-pro" },
        { chapterA: "ch02", chapterB: "ch01", winner: "A", judgeModel: "kiro-sonnet-5.5" },
        { chapterA: "ch02", chapterB: "ch01", winner: "tie", judgeModel: "deepseek-v4-pro" },
        { chapterA: "ch01", chapterB: "ch03", winner: "B", judgeModel: "deepseek-v4-pro" },
      ],
    })

    // 原始跨模型未校准前应因 1.2 系统漂移而失败
    expect(report.rawAgreement.passed).toBe(false)
    expect(report.rawAgreement.overallMedianDelta).toBeCloseTo(1.2, 3)

    // 锚点校准后系统漂移被精确剥离，进入 PASS
    expect(report.calibratedAgreement.passed).toBe(true)
    expect(report.calibratedAgreement.overallMedianDelta).toBe(0)
    expect(report.calibratedAgreement.maxDimDelta).toBe(0)
    expect(report.calibratedAgreement.minKendallTau).toBe(1)
    expect(report.verdict).toBe("PASS")
    expect(report.blockReasons).toEqual([])
    expect(report.bookOverallMedian).toBeGreaterThanOrEqual(9.0)
    expect(report.measurementFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(report.pairwiseRanking[0].chapterId).toBe("ch03")
    expect(report.pairwiseRanking[2].chapterId).toBe("ch01")
  })

  it("enforces P0 Consistency > P1 Anti-AI > P2 Quality even when literary overall is 9.6", () => {
    const { samples, gates } = buildMultiJudgeDataset({
      judgeBShift: 0,
      samplesPerJudge: 3,
      chapterBases: { ch01: 9.6, ch02: 9.6 },
    })
    gates[0].consistencyPassed = false
    gates[1].antiAiPassed = false
    gates[1].fullContextWindow = false

    const report = evaluateTrackL9Readiness({ samples, mechanicalGates: gates })
    expect(report.verdict).toBe("RELEASE_BLOCKED")
    expect(report.bookOverallMedian).toBe(9.6)
    expect(report.blockReasons).toContain("P0_CONSISTENCY_FAILED:ch01")
    expect(report.blockReasons).toContain("P1_ANTI_AI_FAILED:ch02")
    expect(report.blockReasons).toContain("PROTOCOL_CONTEXT_WINDOW_MISSING:ch02")
    expect(report.chapters.every((c) => !c.passed)).toBe(true)
  })

  it("blocks L9 on N<5 samples, single judge, low consistency floor, or low overall", () => {
    const { samples, gates } = buildMultiJudgeDataset({
      judgeBShift: 0,
      samplesPerJudge: 2,
      chapterBases: { ch01: 8.6 },
    })
    // 故意把 ch01 consistency 拉低到 7.5
    for (const s of samples) s.scores.consistency = 7.5

    const report = evaluateTrackL9Readiness({ samples, mechanicalGates: gates })
    expect(report.verdict).toBe("RELEASE_BLOCKED")
    expect(report.blockReasons.some((r) => r.startsWith("INSUFFICIENT_SAMPLES:ch01:4<5"))).toBe(true)
    expect(report.blockReasons.some((r) => r.startsWith("CONSISTENCY_SCORE_BELOW_FLOOR:ch01:7.5"))).toBe(true)
    expect(report.blockReasons.some((r) => r.startsWith("OVERALL_BELOW_L9_TARGET:ch01:"))).toBe(true)
    expect(report.chapters[0].dimensionDebts).toEqual([...L9_DIMENSIONS])

    // 空样本与单评委检查
    const empty = evaluateTrackL9Readiness({ samples: [], mechanicalGates: [] })
    expect(empty.verdict).toBe("RELEASE_BLOCKED")
    expect(empty.blockReasons).toContain("NO_CHAPTER_SAMPLES")
    expect(empty.blockReasons).toContain("INSUFFICIENT_JUDGES:0<2")
  })

  it("handles clamping, unknown judge passthrough, disjoint judge chapters and reversed rank failure", () => {
    const samples: L9JudgeScoreSample[] = [
      { chapterId: "ch01", judgeModel: "j1", sampleIndex: 0, scores: makeScores(10) },
      { chapterId: "ch02", judgeModel: "j1", sampleIndex: 0, scores: makeScores(9.0) },
      { chapterId: "ch01", judgeModel: "j2", sampleIndex: 0, scores: makeScores(8.8) },
      { chapterId: "ch02", judgeModel: "j2", sampleIndex: 0, scores: makeScores(9.8) },
      { chapterId: "ch03", judgeModel: "j3", sampleIndex: 0, scores: makeScores(9.2) },
    ]
    const offsets = estimateJudgeCalibrationOffsets(samples)
    // 含极端负/正偏移测试 clampScore 上下界，及未命中 offset 的原样透传
    const clamped = applyJudgeCalibration(
      [
        { chapterId: "c", judgeModel: "j1", sampleIndex: 0, scores: makeScores(0.1) },
        { chapterId: "c", judgeModel: "j2", sampleIndex: 0, scores: makeScores(9.9) },
        { chapterId: "c", judgeModel: "unknown", sampleIndex: 0, scores: makeScores(8.0) },
      ],
      [
        { ...offsets[0], judgeModel: "j1", dimensionOffsets: makeScores(5), overallOffset: 5 },
        { ...offsets[1], judgeModel: "j2", dimensionOffsets: makeScores(-5), overallOffset: -5 },
      ],
    )
    expect(clamped[0].scores.consistency).toBe(0)
    expect(clamped[1].scores.consistency).toBe(10)
    expect(clamped[2].scores.consistency).toBe(8)

    // 逆序评委 Kendall tau = -1 必拦
    const agreement = computeCrossJudgeAgreement(samples)
    expect(agreement.minKendallTau).toBe(-1)
    expect(agreement.passed).toBe(false)

    // 单评委 + 无共享章节
    const report = evaluateTrackL9Readiness({
      samples,
      mechanicalGates: [{ chapterId: "ch01", consistencyPassed: true, antiAiPassed: true, fullContextWindow: true }],
    })
    expect(report.verdict).toBe("RELEASE_BLOCKED")
    expect(report.blockReasons.some((r) => r.startsWith("CALIBRATED_AGREEMENT_FAILED:"))).toBe(true)
    expect(report.blockReasons.some((r) => r.startsWith("CHAPTER_INSUFFICIENT_JUDGES:ch03:1<2"))).toBe(true)

    expect(computePairwiseWinRates([])).toEqual([])
  })
})
