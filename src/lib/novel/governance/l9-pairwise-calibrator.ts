// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Track L9 跨模型判官校准与 Pairwise 胜率评估引擎。
 *
 * 解决历史 C4 / v2.7.4 跨模型面板漂移问题（如单模型家族系统性偏低 -1.2 导致的
 * maxDimDelta 放大），同时严格贯彻硬门禁优先级：
 * `Consistency(P0) > Anti-AI(P1) > Quality(P2)`。
 */

import { computeSha256HexSync } from "../tools/diagnostic-bundle"

export const L9_DIMENSIONS = [
  "consistency",
  "character",
  "continuity",
  "thrill",
  "pacing",
  "pull",
] as const

export type L9DimensionKey = (typeof L9_DIMENSIONS)[number]
export type L9DimensionScores = Record<L9DimensionKey, number>

export const L9_MIN_SAMPLES_PER_CHAPTER = 5
export const L9_MIN_DISTINCT_JUDGES = 2
export const L9_OVERALL_TARGET = 9.0
export const L9_CONSISTENCY_FLOOR = 8.0
export const L9_MAX_PAIRWISE_DELTA_MEDIAN = 0.5
export const L9_MAX_DIM_DELTA = 1.0
export const L9_MIN_KENDALL_TAU = 0.6

export interface L9JudgeScoreSample {
  chapterId: string
  judgeModel: string
  sampleIndex: number
  scores: L9DimensionScores
  overall?: number
  packHash?: string
  chapterTextHash?: string
}

export interface L9JudgeCalibrationOffset {
  judgeModel: string
  sampleCount: number
  dimensionOffsets: L9DimensionScores
  overallOffset: number
}

export interface L9JudgePairAgreement {
  judgeA: string
  judgeB: string
  sharedChapters: number
  overallMedianDelta: number
  maxDimDelta: number
  kendallTau: number
}

export interface L9CrossJudgeAgreementReport {
  judges: string[]
  pairs: L9JudgePairAgreement[]
  overallMedianDelta: number
  maxDimDelta: number
  minKendallTau: number
  passed: boolean
}

export interface L9PairwiseComparison {
  chapterA: string
  chapterB: string
  winner: "A" | "B" | "tie"
  judgeModel: string
}

export interface L9PairwiseRankingEntry {
  chapterId: string
  wins: number
  losses: number
  ties: number
  matches: number
  winRate: number
  bradleyTerryScore: number
}

export interface L9ChapterMechanicalGate {
  chapterId: string
  consistencyPassed: boolean
  antiAiPassed: boolean
  fullContextWindow: boolean
}

export interface L9ChapterEvaluation {
  chapterId: string
  sampleCount: number
  distinctJudges: number
  rawOverallMedian: number
  calibratedOverallMedian: number
  calibratedDimensions: L9DimensionScores
  consistencyPassed: boolean
  antiAiPassed: boolean
  fullContextWindow: boolean
  dimensionDebts: L9DimensionKey[]
  passed: boolean
}

export interface L9ReadinessInput {
  samples: readonly L9JudgeScoreSample[]
  mechanicalGates: readonly L9ChapterMechanicalGate[]
  anchors?: Readonly<Record<string, L9DimensionScores>>
  pairwiseComparisons?: readonly L9PairwiseComparison[]
  thresholds?: Partial<L9Thresholds>
}

export interface L9Thresholds {
  minSamplesPerChapter: number
  minDistinctJudges: number
  overallTarget: number
  consistencyFloor: number
  maxPairwiseDeltaMedian: number
  maxDimDelta: number
  minKendallTau: number
}

export interface L9ReadinessReport {
  verdict: "PASS" | "RELEASE_BLOCKED"
  blockReasons: string[]
  offsets: L9JudgeCalibrationOffset[]
  rawAgreement: L9CrossJudgeAgreementReport
  calibratedAgreement: L9CrossJudgeAgreementReport
  chapters: L9ChapterEvaluation[]
  pairwiseRanking: L9PairwiseRankingEntry[]
  bookOverallMedian: number
  measurementFingerprint: string
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}

function clampScore(value: number): number {
  if (value < 0) return 0
  if (value > 10) return 10
  return round4(value)
}

/** 计算数值数组的中位数（空数组返回 0）。 */
export function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return round4(sorted[mid])
  return round4((sorted[mid - 1] + sorted[mid]) / 2)
}

/** 计算单条样本的六维 overall 均值（优先读取显式 overall）。 */
export function resolveSampleOverall(sample: L9JudgeScoreSample): number {
  if (typeof sample.overall === "number" && Number.isFinite(sample.overall)) {
    return round4(sample.overall)
  }
  let total = 0
  for (const dim of L9_DIMENSIONS) total += sample.scores[dim]
  return round4(total / L9_DIMENSIONS.length)
}

function buildZeroScores(): L9DimensionScores {
  return { consistency: 0, character: 0, continuity: 0, thrill: 0, pacing: 0, pull: 0 }
}

/** 按 (judgeModel, chapterId) 聚合每个评委在每章上的各维度中位数与 overall 中位数。 */
function aggregateByJudgeChapter(
  samples: readonly L9JudgeScoreSample[],
): Map<string, Map<string, { dims: L9DimensionScores; overall: number }>> {
  const buckets = new Map<string, Map<string, L9JudgeScoreSample[]>>()
  for (const sample of samples) {
    let byChapter = buckets.get(sample.judgeModel)
    if (!byChapter) {
      byChapter = new Map()
      buckets.set(sample.judgeModel, byChapter)
    }
    const list = byChapter.get(sample.chapterId) ?? []
    list.push(sample)
    byChapter.set(sample.chapterId, list)
  }

  const aggregated = new Map<string, Map<string, { dims: L9DimensionScores; overall: number }>>()
  for (const [judge, byChapter] of buckets.entries()) {
    const chapterMap = new Map<string, { dims: L9DimensionScores; overall: number }>()
    for (const [chapterId, list] of byChapter.entries()) {
      const dims = buildZeroScores()
      for (const dim of L9_DIMENSIONS) {
        dims[dim] = computeMedian(list.map((item) => item.scores[dim]))
      }
      chapterMap.set(chapterId, {
        dims,
        overall: computeMedian(list.map(resolveSampleOverall)),
      })
    }
    aggregated.set(judge, chapterMap)
  }
  return aggregated
}

/**
 * 估计各判官模型相对于锚点（或跨模型中位共识）的系统性偏置。
 * offset = judgeMedian - referenceMedian，校准时用 raw - offset 抵消系统漂移。
 */
export function estimateJudgeCalibrationOffsets(
  samples: readonly L9JudgeScoreSample[],
  anchors?: Readonly<Record<string, L9DimensionScores>>,
): L9JudgeCalibrationOffset[] {
  const byJudge = aggregateByJudgeChapter(samples)
  const chapterIds = Array.from(new Set(samples.map((s) => s.chapterId))).sort()
  const referenceByChapter = new Map<string, L9DimensionScores>()

  for (const chapterId of chapterIds) {
    const anchor = anchors?.[chapterId]
    if (anchor) {
      referenceByChapter.set(chapterId, anchor)
      continue
    }
    const consensus = buildZeroScores()
    for (const dim of L9_DIMENSIONS) {
      const judgeValues: number[] = []
      for (const chapterMap of byJudge.values()) {
        const entry = chapterMap.get(chapterId)
        if (entry) judgeValues.push(entry.dims[dim])
      }
      consensus[dim] = computeMedian(judgeValues)
    }
    referenceByChapter.set(chapterId, consensus)
  }

  const judges = Array.from(byJudge.keys()).sort()
  return judges.map((judgeModel) => {
    const chapterMap = byJudge.get(judgeModel)!
    const dimensionOffsets = buildZeroScores()
    const overallResiduals: number[] = []
    for (const dim of L9_DIMENSIONS) {
      const residuals: number[] = []
      for (const [chapterId, entry] of chapterMap.entries()) {
        const ref = referenceByChapter.get(chapterId)!
        residuals.push(entry.dims[dim] - ref[dim])
      }
      dimensionOffsets[dim] = computeMedian(residuals)
    }
    for (const [chapterId, entry] of chapterMap.entries()) {
      const ref = referenceByChapter.get(chapterId)!
      const refOverall = L9_DIMENSIONS.reduce((sum, dim) => sum + ref[dim], 0) / L9_DIMENSIONS.length
      overallResiduals.push(entry.overall - refOverall)
    }
    const sampleCount = samples.filter((s) => s.judgeModel === judgeModel).length
    return {
      judgeModel,
      sampleCount,
      dimensionOffsets,
      overallOffset: computeMedian(overallResiduals),
    }
  })
}

/** 按评委系统性偏置校准样本分数，结果裁剪至 [0, 10]。 */
export function applyJudgeCalibration(
  samples: readonly L9JudgeScoreSample[],
  offsets: readonly L9JudgeCalibrationOffset[],
): L9JudgeScoreSample[] {
  const offsetMap = new Map(offsets.map((item) => [item.judgeModel, item]))
  return samples.map((sample) => {
    const offset = offsetMap.get(sample.judgeModel)
    if (!offset) return { ...sample, scores: { ...sample.scores } }
    const calibrated = buildZeroScores()
    for (const dim of L9_DIMENSIONS) {
      calibrated[dim] = clampScore(sample.scores[dim] - offset.dimensionOffsets[dim])
    }
    const avg = L9_DIMENSIONS.reduce((sum, dim) => sum + calibrated[dim], 0) / L9_DIMENSIONS.length
    return {
      ...sample,
      scores: calibrated,
      overall: clampScore(avg),
    }
  })
}

/** 计算两个排序序列的 Kendall's τ-a 相关系数（单元素或全平局返回 1）。 */
export function computeKendallTau(seriesA: readonly number[], seriesB: readonly number[]): number {
  const n = Math.min(seriesA.length, seriesB.length)
  if (n < 2) return 1
  let concordant = 0
  let discordant = 0
  let comparable = 0
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      const diffA = seriesA[i] - seriesA[j]
      const diffB = seriesB[i] - seriesB[j]
      if (Math.abs(diffA) < 1e-9 && Math.abs(diffB) < 1e-9) continue
      comparable += 1
      const prod = diffA * diffB
      if (prod > 0) concordant += 1
      else if (prod < 0) discordant += 1
    }
  }
  if (comparable === 0) return 1
  return round4((concordant - discordant) / comparable)
}

/** 计算跨模型评委一致性（pairwise Δ 中位、最大维度漂移、Kendall's τ）。 */
export function computeCrossJudgeAgreement(
  samples: readonly L9JudgeScoreSample[],
  limits?: { maxPairwiseDeltaMedian?: number; maxDimDelta?: number; minKendallTau?: number },
): L9CrossJudgeAgreementReport {
  const maxMedianLimit = limits?.maxPairwiseDeltaMedian ?? L9_MAX_PAIRWISE_DELTA_MEDIAN
  const maxDimLimit = limits?.maxDimDelta ?? L9_MAX_DIM_DELTA
  const minTauLimit = limits?.minKendallTau ?? L9_MIN_KENDALL_TAU

  const byJudge = aggregateByJudgeChapter(samples)
  const judges = Array.from(byJudge.keys()).sort()
  const pairs: L9JudgePairAgreement[] = []
  const allOverallDeltas: number[] = []
  let globalMaxDimDelta = 0
  let globalMinTau = 1

  for (let i = 0; i < judges.length; i += 1) {
    for (let j = i + 1; j < judges.length; j += 1) {
      const judgeA = judges[i]
      const judgeB = judges[j]
      const mapA = byJudge.get(judgeA)!
      const mapB = byJudge.get(judgeB)!
      const shared = Array.from(mapA.keys()).filter((ch) => mapB.has(ch)).sort()
      if (shared.length === 0) continue

      const pairOverallDeltas: number[] = []
      let pairMaxDimDelta = 0
      const seqA: number[] = []
      const seqB: number[] = []

      for (const ch of shared) {
        const entryA = mapA.get(ch)!
        const entryB = mapB.get(ch)!
        const overallDelta = Math.abs(entryA.overall - entryB.overall)
        pairOverallDeltas.push(overallDelta)
        allOverallDeltas.push(overallDelta)
        seqA.push(entryA.overall)
        seqB.push(entryB.overall)
        for (const dim of L9_DIMENSIONS) {
          const d = Math.abs(entryA.dims[dim] - entryB.dims[dim])
          if (d > pairMaxDimDelta) pairMaxDimDelta = d
          if (d > globalMaxDimDelta) globalMaxDimDelta = d
        }
      }

      const tau = computeKendallTau(seqA, seqB)
      if (tau < globalMinTau) globalMinTau = tau
      pairs.push({
        judgeA,
        judgeB,
        sharedChapters: shared.length,
        overallMedianDelta: computeMedian(pairOverallDeltas),
        maxDimDelta: round4(pairMaxDimDelta),
        kendallTau: tau,
      })
    }
  }

  const overallMedianDelta = computeMedian(allOverallDeltas)
  const maxDimDelta = round4(globalMaxDimDelta)
  const minKendallTau = round4(globalMinTau)
  const passed =
    pairs.length > 0 &&
    overallMedianDelta <= maxMedianLimit &&
    maxDimDelta <= maxDimLimit &&
    minKendallTau >= minTauLimit

  return { judges, pairs, overallMedianDelta, maxDimDelta, minKendallTau, passed }
}

/** 计算成对比较（Pairwise）胜率与 Bradley-Terry 相对强度排序。 */
export function computePairwiseWinRates(
  comparisons: readonly L9PairwiseComparison[],
): L9PairwiseRankingEntry[] {
  if (comparisons.length === 0) return []
  const ids = Array.from(
    new Set(comparisons.flatMap((item) => [item.chapterA, item.chapterB])),
  ).sort()

  const stats = new Map(ids.map((id) => [id, { wins: 0, losses: 0, ties: 0 }]))
  const matchCount = new Map<string, Map<string, number>>()
  const winPoints = new Map(ids.map((id) => [id, 0]))
  for (const id of ids) matchCount.set(id, new Map())

  for (const cmp of comparisons) {
    const a = stats.get(cmp.chapterA)!
    const b = stats.get(cmp.chapterB)!
    const aMap = matchCount.get(cmp.chapterA)!
    const bMap = matchCount.get(cmp.chapterB)!
    aMap.set(cmp.chapterB, (aMap.get(cmp.chapterB) ?? 0) + 1)
    bMap.set(cmp.chapterA, (bMap.get(cmp.chapterA) ?? 0) + 1)
    if (cmp.winner === "A") {
      a.wins += 1
      b.losses += 1
      winPoints.set(cmp.chapterA, winPoints.get(cmp.chapterA)! + 1)
    } else if (cmp.winner === "B") {
      b.wins += 1
      a.losses += 1
      winPoints.set(cmp.chapterB, winPoints.get(cmp.chapterB)! + 1)
    } else {
      a.ties += 1
      b.ties += 1
      winPoints.set(cmp.chapterA, winPoints.get(cmp.chapterA)! + 0.5)
      winPoints.set(cmp.chapterB, winPoints.get(cmp.chapterB)! + 0.5)
    }
  }

  // Bradley-Terry MM 迭代（带拉普拉斯微平滑避免全胜/全负发散）
  const strength = new Map(ids.map((id) => [id, 1]))
  for (let iter = 0; iter < 30; iter += 1) {
    const next = new Map<string, number>()
    let sum = 0
    for (const id of ids) {
      const w = winPoints.get(id)! + 0.25
      let denom = 0.5
      const opponents = matchCount.get(id)!
      for (const [opp, count] of opponents.entries()) {
        denom += count / (strength.get(id)! + strength.get(opp)!)
      }
      const val = w / denom
      next.set(id, val)
      sum += val
    }
    for (const id of ids) strength.set(id, next.get(id)! / (sum / ids.length))
  }

  return ids
    .map((chapterId) => {
      const row = stats.get(chapterId)!
      const matches = row.wins + row.losses + row.ties
      const winRate = round4((row.wins + 0.5 * row.ties) / matches)
      return {
        chapterId,
        wins: row.wins,
        losses: row.losses,
        ties: row.ties,
        matches,
        winRate,
        bradleyTerryScore: round4(strength.get(chapterId)!),
      }
    })
    .sort((a, b) => b.bradleyTerryScore - a.bradleyTerryScore || a.chapterId.localeCompare(b.chapterId))
}

function resolveThresholds(overrides?: Partial<L9Thresholds>): L9Thresholds {
  return {
    minSamplesPerChapter: overrides?.minSamplesPerChapter ?? L9_MIN_SAMPLES_PER_CHAPTER,
    minDistinctJudges: overrides?.minDistinctJudges ?? L9_MIN_DISTINCT_JUDGES,
    overallTarget: overrides?.overallTarget ?? L9_OVERALL_TARGET,
    consistencyFloor: overrides?.consistencyFloor ?? L9_CONSISTENCY_FLOOR,
    maxPairwiseDeltaMedian: overrides?.maxPairwiseDeltaMedian ?? L9_MAX_PAIRWISE_DELTA_MEDIAN,
    maxDimDelta: overrides?.maxDimDelta ?? L9_MAX_DIM_DELTA,
    minKendallTau: overrides?.minKendallTau ?? L9_MIN_KENDALL_TAU,
  }
}

/**
 * 综合评估书稿里程碑 Track L9 准入 verdict。
 * 铁律：Consistency(P0) > Anti-AI(P1) > Quality(P2)，文学分永远不得覆盖 P0/P1 失败。
 */
export function evaluateTrackL9Readiness(input: L9ReadinessInput): L9ReadinessReport {
  const cfg = resolveThresholds(input.thresholds)
  const offsets = estimateJudgeCalibrationOffsets(input.samples, input.anchors)
  const calibratedSamples = applyJudgeCalibration(input.samples, offsets)
  const rawAgreement = computeCrossJudgeAgreement(input.samples, cfg)
  const calibratedAgreement = computeCrossJudgeAgreement(calibratedSamples, cfg)
  const pairwiseRanking = computePairwiseWinRates(input.pairwiseComparisons ?? [])

  const gateByChapter = new Map(input.mechanicalGates.map((g) => [g.chapterId, g]))
  const chapterIds = Array.from(
    new Set([
      ...input.samples.map((s) => s.chapterId),
      ...input.mechanicalGates.map((g) => g.chapterId),
    ]),
  ).sort()

  const blockReasons: string[] = []
  if (chapterIds.length === 0) {
    blockReasons.push("NO_CHAPTER_SAMPLES")
  }
  if (calibratedAgreement.judges.length < cfg.minDistinctJudges) {
    blockReasons.push(
      `INSUFFICIENT_JUDGES:${calibratedAgreement.judges.length}<${cfg.minDistinctJudges}`,
    )
  } else if (!calibratedAgreement.passed) {
    blockReasons.push(
      `CALIBRATED_AGREEMENT_FAILED:medianDelta=${calibratedAgreement.overallMedianDelta},maxDimDelta=${calibratedAgreement.maxDimDelta},minTau=${calibratedAgreement.minKendallTau}`,
    )
  }

  const chapters: L9ChapterEvaluation[] = chapterIds.map((chapterId) => {
    const rawChapter = input.samples.filter((s) => s.chapterId === chapterId)
    const calChapter = calibratedSamples.filter((s) => s.chapterId === chapterId)
    const gate = gateByChapter.get(chapterId)
    const consistencyPassed = gate?.consistencyPassed ?? false
    const antiAiPassed = gate?.antiAiPassed ?? false
    const fullContextWindow = gate?.fullContextWindow ?? false
    const distinctJudges = new Set(calChapter.map((s) => s.judgeModel)).size

    const calibratedDimensions = buildZeroScores()
    for (const dim of L9_DIMENSIONS) {
      calibratedDimensions[dim] = computeMedian(calChapter.map((s) => s.scores[dim]))
    }
    const rawOverallMedian = computeMedian(rawChapter.map(resolveSampleOverall))
    const calibratedOverallMedian = computeMedian(calChapter.map(resolveSampleOverall))
    const dimensionDebts = L9_DIMENSIONS.filter((dim) => calibratedDimensions[dim] < cfg.overallTarget)

    const chapterReasons: string[] = []
    if (!consistencyPassed) chapterReasons.push(`P0_CONSISTENCY_FAILED:${chapterId}`)
    if (!antiAiPassed) chapterReasons.push(`P1_ANTI_AI_FAILED:${chapterId}`)
    if (!fullContextWindow) chapterReasons.push(`PROTOCOL_CONTEXT_WINDOW_MISSING:${chapterId}`)
    if (calChapter.length < cfg.minSamplesPerChapter) {
      chapterReasons.push(`INSUFFICIENT_SAMPLES:${chapterId}:${calChapter.length}<${cfg.minSamplesPerChapter}`)
    }
    if (distinctJudges < cfg.minDistinctJudges) {
      chapterReasons.push(`CHAPTER_INSUFFICIENT_JUDGES:${chapterId}:${distinctJudges}<${cfg.minDistinctJudges}`)
    }
    if (calibratedDimensions.consistency < cfg.consistencyFloor) {
      chapterReasons.push(`CONSISTENCY_SCORE_BELOW_FLOOR:${chapterId}:${calibratedDimensions.consistency}`)
    }
    if (calibratedOverallMedian < cfg.overallTarget) {
      chapterReasons.push(`OVERALL_BELOW_L9_TARGET:${chapterId}:${calibratedOverallMedian}`)
    }
    blockReasons.push(...chapterReasons)

    return {
      chapterId,
      sampleCount: calChapter.length,
      distinctJudges,
      rawOverallMedian,
      calibratedOverallMedian,
      calibratedDimensions,
      consistencyPassed,
      antiAiPassed,
      fullContextWindow,
      dimensionDebts,
      passed: chapterReasons.length === 0,
    }
  })

  const bookOverallMedian = computeMedian(chapters.map((c) => c.calibratedOverallMedian))
  const measurementFingerprint = computeSha256HexSync(
    JSON.stringify({
      judges: calibratedAgreement.judges,
      chapters: chapters.map((c) => ({
        chapterId: c.chapterId,
        sampleCount: c.sampleCount,
        calibratedOverallMedian: c.calibratedOverallMedian,
        consistencyPassed: c.consistencyPassed,
        antiAiPassed: c.antiAiPassed,
      })),
      hashes: input.samples.map((s) => `${s.chapterId}:${s.judgeModel}:${s.packHash ?? ""}:${s.chapterTextHash ?? ""}`),
    }),
  )

  return {
    verdict: blockReasons.length === 0 ? "PASS" : "RELEASE_BLOCKED",
    blockReasons,
    offsets,
    rawAgreement,
    calibratedAgreement,
    chapters,
    pairwiseRanking,
    bookOverallMedian,
    measurementFingerprint,
  }
}
