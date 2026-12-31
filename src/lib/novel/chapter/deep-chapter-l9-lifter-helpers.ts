// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * deep-chapter-l9-lifter-helpers.ts — Track L9 纯函数快照、结构诊断、定向指令与验收裁决辅助模块
 */

import {
  L9_CONSISTENCY_FLOOR,
  L9_DIMENSIONS,
  applyJudgeCalibration,
  estimateJudgeCalibrationOffsets,
  type L9DimensionScores,
  type L9JudgeCalibrationOffset,
  type L9JudgeScoreSample,
} from "../governance/l9-pairwise-calibrator"
import {
  buildTrackBMultiObjectiveConstraint,
  evaluateTrackBCandidate,
  type TrackBMultiObjectivePolicy,
} from "../kernel/track-b-multi-objective"
import {
  detectChorusSing,
  detectRepeatedParagraphOpenings,
  detectSilentStretch,
  hasSevereProperNounViolation,
  verifyProperNounInvariance,
} from "../de-ai/mechanical-slop-detector"
import { buildThrillPacingRepairDirective } from "../planning/thrill-pacing-repair"
import type { DimensionReviewResult, SixReviewDimensionKey } from "../review/dimension-review-adapter"
import type { ReviewRepairSharedContext } from "./deep-chapter-review-repair-helpers"

const L9_MONOTONIC_EPSILON = 0.01

export interface TrackL9DimensionDebt {
  dimension: SixReviewDimensionKey
  score: number
  gap: number
}

export interface TrackL9Snapshot {
  rawScores: Partial<Record<SixReviewDimensionKey, number>>
  calibratedScores: Partial<Record<SixReviewDimensionKey, number>>
  assessedCount: number
  rawOverall: number | null
  calibratedOverall: number | null
  consistencyFloorMet: boolean
  targetMet: boolean
  judgeCalibrationApplied: boolean
  debts: TrackL9DimensionDebt[]
}

export interface L9StructuralDiagnosis {
  flags: string[]
  instructions: string[]
}

export interface EvaluateL9CandidateParams {
  beforeText: string
  afterText: string
  beforeSnapshot: TrackL9Snapshot
  afterSnapshot: TrackL9Snapshot
  beforeSlop: number
  afterSlop: number
  policy: TrackBMultiObjectivePolicy
  knownProperNouns: readonly string[]
  blockingCount: number
  reviewParseFailed: boolean
  prePolishSemanticallyReviewed: boolean
  postPolishSemanticCompleted: boolean
  requireMonotonicGain: boolean
  /**
   * 当基线稿已审分而新 patch 候选稿尚未执行语义复审时，是否允许跳过“缺复审即强制拒收”
   * 而继续运行确定性机械/专名护栏并返回待复审提示（默认 false，保持自动润色内环语义闭环）。
   */
  allowPendingSemanticReview?: boolean
}

export interface SameFamilySelfJudgingResult {
  readonly isSameFamily: boolean
  readonly writerFamily: string
  readonly judgeFamily: string
  readonly warning?: string
}

const SELF_JUDGE_FAMILY_PATTERNS: ReadonlyArray<{ readonly family: string; readonly re: RegExp }> = [
  { family: "claude", re: /^claude(?=[-._\s\d]|$)/ },
  { family: "gpt", re: /^(?:gpt|chatgpt|o1|o3|o4)(?=[-._\s\d]|$)/ },
  { family: "gemini", re: /^gemini(?=[-._\s\d]|$)/ },
  { family: "deepseek", re: /^deepseek(?=[-._\s\d]|$)/ },
  { family: "qwen", re: /^qwen(?=[-._\s\d]|$)/ },
  { family: "glm", re: /^(?:glm|chatglm)(?=[-._\s\d]|$)/ },
  { family: "kimi", re: /^(?:kimi|moonshot)(?=[-._\s\d]|$)/ },
  { family: "doubao", re: /^(?:doubao|skylark)(?=[-._\s\d]|$)/ },
  { family: "llama", re: /^llama(?=[-._\s\d]|$)/ },
]

function normalizeL9ModelFamily(model: string): string {
  const trimmed = model.trim().toLowerCase()
  if (!trimmed) return "unknown"
  const leaf = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed
  for (const entry of SELF_JUDGE_FAMILY_PATTERNS) {
    if (entry.re.test(leaf)) return entry.family
  }
  return "unknown"
}

/**
 * 识别写作模型与 L9 评审模型是否属于同一模型家族（同族自评偏置风险预警）。
 * 支持常见模型前缀（claude/gpt/gemini/deepseek/qwen/glm/kimi|moonshot/doubao/llama）及 `provider/model` 写法。
 */
export function detectSameFamilySelfJudging(
  writerModel: string,
  judgeModel: string,
): SameFamilySelfJudgingResult {
  const effectiveWriter = writerModel.trim()
  const effectiveJudge = judgeModel.trim() || effectiveWriter
  const writerFamily = normalizeL9ModelFamily(effectiveWriter)
  const judgeFamily = normalizeL9ModelFamily(effectiveJudge)
  const isSameFamily = writerFamily !== "unknown" && writerFamily === judgeFamily
  if (!isSameFamily) {
    return { isSameFamily: false, writerFamily, judgeFamily }
  }
  return {
    isSameFamily: true,
    writerFamily,
    judgeFamily,
    warning:
      `检测到同家族模型自评（写作=${effectiveWriter || writerFamily}，评审=${effectiveJudge || judgeFamily}，同属 ${writerFamily} 家族），`
      + "L9 主观文学分可能存在虚高偏置；建议在模型路由中配置跨家族评审模型（reviewModel）以获得无偏 L9 评分。",
  }
}

/**
 * 同族自评且未显式提供标定偏移时的保守默认标定表：
 * `applyJudgeCalibration` 采用 `score - offset` 扣减方向，故正值 `+0.1` 温和扣减主观文学四维（character/thrill/pacing/pull），
 * 保持 P0 事实门（consistency/continuity）零篡改。
 */
export function buildDefaultSelfJudgeCalibrationOffset(
  judgeModel: string,
): L9JudgeCalibrationOffset {
  return {
    judgeModel: judgeModel.trim() || "self-judge",
    dimensionOffsets: {
      character: 0.1,
      consistency: 0,
      continuity: 0,
      thrill: 0.1,
      pacing: 0.1,
      pull: 0.1,
    },
    overallOffset: 0.07,
    sampleCount: 1,
  }
}

export interface EvaluateL9CandidateDecision {
  accept: boolean
  reason: string
  fix1Violation: boolean
  pendingSemanticReview?: boolean
}

function roundScore(value: number): number {
  return Math.round(value * 100) / 100
}

function resolveJudgeOffsets(
  explicitOffsets?: readonly L9JudgeCalibrationOffset[],
  calibrationSamples?: readonly L9JudgeScoreSample[],
): readonly L9JudgeCalibrationOffset[] {
  if (explicitOffsets && explicitOffsets.length > 0) return explicitOffsets
  if (calibrationSamples && calibrationSamples.length > 0) {
    return estimateJudgeCalibrationOffsets(calibrationSamples)
  }
  return []
}

function buildCompleteScoresForCalibration(
  rawScores: Partial<Record<SixReviewDimensionKey, number>>,
  fallbackAvg: number,
): L9DimensionScores {
  const out = {} as L9DimensionScores
  for (const dim of L9_DIMENSIONS) {
    const val = rawScores[dim]
    out[dim] = typeof val === "number" && Number.isFinite(val) ? val : fallbackAvg
  }
  return out
}

function extractRawL9Scores(
  dimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> | undefined,
): { rawScores: Partial<Record<SixReviewDimensionKey, number>>; rawValues: number[] } {
  const rawScores: Partial<Record<SixReviewDimensionKey, number>> = {}
  const rawValues: number[] = []
  for (const dim of L9_DIMENSIONS) {
    const entry = dimensionResults?.[dim]
    if (!entry || entry.executionFailed === true) continue
    if (typeof entry.score === "number" && Number.isFinite(entry.score)) {
      const clamped = Math.max(0, Math.min(10, roundScore(entry.score)))
      rawScores[dim] = clamped
      rawValues.push(clamped)
    }
  }
  return { rawScores, rawValues }
}

function applyOptionalJudgeCalibration(
  rawScores: Partial<Record<SixReviewDimensionKey, number>>,
  rawAvg: number,
  rawOverall: number,
  options?: {
    judgeModel?: string
    judgeOffsets?: readonly L9JudgeCalibrationOffset[]
    calibrationSamples?: readonly L9JudgeScoreSample[]
  },
): { calibratedScores: Partial<Record<SixReviewDimensionKey, number>>; judgeCalibrationApplied: boolean } {
  const offsets = resolveJudgeOffsets(options?.judgeOffsets, options?.calibrationSamples)
  const judgeKey = options?.judgeModel?.trim() || offsets[0]?.judgeModel || ""
  const matchedOffset = offsets.find((o) => o.judgeModel === judgeKey)
  if (!matchedOffset) {
    return { calibratedScores: { ...rawScores }, judgeCalibrationApplied: false }
  }
  const sample: L9JudgeScoreSample = {
    chapterId: "runtime",
    judgeModel: matchedOffset.judgeModel,
    sampleIndex: 1,
    scores: buildCompleteScoresForCalibration(rawScores, rawAvg),
    overall: rawOverall,
  }
  const [calibrated] = applyJudgeCalibration([sample], [matchedOffset])
  if (!calibrated) {
    return { calibratedScores: { ...rawScores }, judgeCalibrationApplied: false }
  }
  const calibratedScores: Partial<Record<SixReviewDimensionKey, number>> = {}
  for (const dim of L9_DIMENSIONS) {
    if (rawScores[dim] !== undefined) {
      calibratedScores[dim] = roundScore(calibrated.scores[dim])
    }
  }
  return { calibratedScores, judgeCalibrationApplied: true }
}

function collectL9Debts(
  calibratedScores: Partial<Record<SixReviewDimensionKey, number>>,
  targetOverall: number,
): TrackL9DimensionDebt[] {
  const debts: TrackL9DimensionDebt[] = []
  for (const dim of L9_DIMENSIONS) {
    const score = calibratedScores[dim]
    if (score !== undefined && score < targetOverall) {
      debts.push({
        dimension: dim,
        score,
        gap: roundScore(targetOverall - score),
      })
    }
  }
  debts.sort((a, b) => b.gap - a.gap)
  return debts
}

/**
 * 从六维评审结果计算 Track L9 快照：提取有效分数、可选应用评委标尺校准、校验 P0 地板并排序缺口。
 */
export function computeSixDimL9Snapshot(
  dimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> | undefined,
  targetOverall: number,
  options?: {
    judgeModel?: string
    judgeOffsets?: readonly L9JudgeCalibrationOffset[]
    calibrationSamples?: readonly L9JudgeScoreSample[]
  },
): TrackL9Snapshot {
  const { rawScores, rawValues } = extractRawL9Scores(dimensionResults)
  if (rawValues.length === 0) {
    return {
      rawScores,
      calibratedScores: {},
      assessedCount: 0,
      rawOverall: null,
      calibratedOverall: null,
      consistencyFloorMet: true,
      targetMet: false,
      judgeCalibrationApplied: false,
      debts: [],
    }
  }

  const rawAvg = rawValues.reduce((sum, v) => sum + v, 0) / rawValues.length
  const rawOverall = roundScore(rawAvg)
  const { calibratedScores, judgeCalibrationApplied } = applyOptionalJudgeCalibration(
    rawScores, rawAvg, rawOverall, options,
  )

  const calValues = L9_DIMENSIONS
    .map((dim) => calibratedScores[dim])
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v))
  const calibratedOverall = calValues.length > 0
    ? roundScore(calValues.reduce((sum, v) => sum + v, 0) / calValues.length)
    : rawOverall

  const consScore = calibratedScores.consistency
  const contScore = calibratedScores.continuity
  const consistencyFloorMet =
    (consScore === undefined || consScore >= L9_CONSISTENCY_FLOOR)
    && (contScore === undefined || contScore >= L9_CONSISTENCY_FLOOR)
  const debts = collectL9Debts(calibratedScores, targetOverall)
  const targetMet =
    rawValues.length >= 4
    && consistencyFloorMet
    && calibratedOverall >= targetOverall

  return {
    rawScores,
    calibratedScores,
    assessedCount: rawValues.length,
    rawOverall,
    calibratedOverall,
    consistencyFloorMet,
    targetMet,
    judgeCalibrationApplied,
    debts,
  }
}

/**
 * 机械层结构缺口诊断（零 LLM）：检测轮唱、角色静默段与高频重复段落开头，供平台期结构手术使用。
 */
export function detectL9StructuralSignals(
  text: string,
  characterNames: readonly string[] = [],
): L9StructuralDiagnosis {
  const flags: string[] = []
  const instructions: string[] = []

  const chorusHits = detectChorusSing(text)
  if (chorusHits.length > 0) {
    const first = chorusHits[0]
    flags.push(`chorus_sing:${chorusHits.length}@p${first.para}`)
    instructions.push(
      `- 消除轮唱（命中 ${chorusHits.length} 处，首处约第 ${first.para} 段）：合并或删去连续齐声喊话，改为 1-2 个带立场分歧的具体动作与短台词。`,
    )
  }

  const silentHits = detectSilentStretch(text, characterNames)
  if (silentHits.length > 0) {
    const worst = silentHits[0]
    flags.push(`silent_stretch:p${worst.fromPara}-p${worst.toPara}`)
    instructions.push(
      `- 补足关键角色在场锚（第 ${worst.fromPara}-${worst.toPara} 段连续缺席）：插入 1-2 处自然反应/物件/视角呼应，避免群体失声。`,
    )
  }

  const openingHits = detectRepeatedParagraphOpenings(text)
  if (openingHits.length > 0) {
    const top = openingHits[0]
    flags.push(`repeated_opening:${top.opening}x${top.count}`)
    instructions.push(
      `- 打破重复段落开头（「${top.opening}」重复 ${top.count} 次）：改写段首句式，交替使用动作切入、环境反衬、对话直入。`,
    )
  }

  return { flags, instructions }
}

/**
 * 生成 Track L9 债务定向抬分指令（整合爽感/节奏专项 + 追读/人设缺口 + 结构手术 + 多目标护栏）。
 */
export function buildL9DebtTargetedDirective(params: {
  snapshot: TrackL9Snapshot
  targetOverall: number
  round: number
  maxRounds: number
  dimensionResults?: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
  literaryContract?: ReviewRepairSharedContext["chapterLiteraryContract"]
  policy: TrackBMultiObjectivePolicy
  structuralDiagnosis?: L9StructuralDiagnosis
  useStructureSurgery: boolean
}): string {
  const {
    snapshot, targetOverall, round, maxRounds, dimensionResults,
    literaryContract, policy, structuralDiagnosis, useStructureSurgery,
  } = params
  const sections: string[] = []

  const thrillPacing = buildThrillPacingRepairDirective({
    dimensionResults,
    p0Blocked: false,
    literaryContract,
    thresholds: {
      thrillTarget: Math.min(targetOverall, 9.0),
      pacingTarget: Math.min(targetOverall, 9.0),
    },
  })
  if (thrillPacing) sections.push(thrillPacing)

  const lines: string[] = [
    `【Track L9 自动抬分指令（第 ${round}/${maxRounds} 轮 · 目标均分 ${targetOverall.toFixed(1)}）】`,
    `- 当前校准均分：${snapshot.calibratedOverall !== null ? snapshot.calibratedOverall.toFixed(2) : "n/a"}（本阶段属 Track B 质量增强，productHardGate=false；严禁破坏 Consistency P0 与 Anti-AI P1）。`,
  ]
  for (const debt of snapshot.debts.slice(0, 3)) {
    if (debt.dimension === "pull") {
      lines.push(
        `- 追读力 pull（当前 ${debt.score.toFixed(1)}，差 ${debt.gap.toFixed(1)}）：在章尾最后 2-3 段落实不可逆信息差、迫近危机或具体选择钩子，避免平淡收尾。`,
      )
    } else if (debt.dimension === "character") {
      lines.push(
        `- 人设立体度 character（当前 ${debt.score.toFixed(1)}，差 ${debt.gap.toFixed(1)}）：通过潜台词、微动作与利益权衡体现人物一贯性格与声线差异，禁止工具人说教。`,
      )
    } else if (debt.dimension === "consistency" || debt.dimension === "continuity") {
      lines.push(
        `- 设定与连续性 ${debt.dimension}（当前 ${debt.score.toFixed(1)}）：优先消除细节含混与衔接断层，确保时间线、道具、伤势与人物认知 100% 闭环。`,
      )
    }
  }
  if (useStructureSurgery && structuralDiagnosis && structuralDiagnosis.instructions.length > 0) {
    lines.push("【平台期结构手术模式（单轮 <= 3 处精准手术，拒绝泛化微调）】")
    lines.push(...structuralDiagnosis.instructions.slice(0, 3))
  }
  sections.push(lines.join("\n"))
  sections.push(buildTrackBMultiObjectiveConstraint(policy))
  return sections.filter(Boolean).join("\n\n")
}

function checkProperNounAcceptance(
  beforeText: string,
  afterText: string,
  knownProperNouns: readonly string[],
): EvaluateL9CandidateDecision | null {
  if (knownProperNouns.length === 0) return null
  const nounCheck = verifyProperNounInvariance(beforeText, afterText, knownProperNouns)
  if (!hasSevereProperNounViolation(nounCheck)) return null
  return {
    accept: false,
    reason: `专名守恒违例（丢失=${nounCheck.dropped.length}，篡改=${nounCheck.altered.length}）`,
    fix1Violation: false,
  }
}

function checkMonotonicGainAcceptance(
  beforeSnapshot: TrackL9Snapshot,
  afterSnapshot: TrackL9Snapshot,
  beforeSlop: number,
  afterSlop: number,
  pendingSemanticReview: boolean,
  requireMonotonicGain: boolean,
): EvaluateL9CandidateDecision | null {
  if (
    pendingSemanticReview
    || !requireMonotonicGain
    || beforeSnapshot.calibratedOverall === null
    || afterSnapshot.calibratedOverall === null
  ) {
    return null
  }
  const gain = roundScore(afterSnapshot.calibratedOverall - beforeSnapshot.calibratedOverall)
  const equalWithBetterProfile =
    Math.abs(gain) <= L9_MONOTONIC_EPSILON
    && (afterSnapshot.debts.length < beforeSnapshot.debts.length || afterSlop < beforeSlop - 0.05)
  if (gain <= L9_MONOTONIC_EPSILON && !equalWithBetterProfile) {
    return {
      accept: false,
      reason: `未实现单调抬分（${beforeSnapshot.calibratedOverall.toFixed(2)} -> ${afterSnapshot.calibratedOverall.toFixed(2)}）`,
      fix1Violation: false,
    }
  }
  return null
}

/**
 * 候选稿验收裁决：P0/P1 绝对硬拦 → FIX-1/Slop/受保护维退化 → 专名守恒 → P0 地板 → 单调抬分增益。
 */
export function evaluateL9CandidateAcceptance(
  params: EvaluateL9CandidateParams,
): EvaluateL9CandidateDecision {
  const {
    beforeText, afterText, beforeSnapshot, afterSnapshot, beforeSlop, afterSlop,
    policy, knownProperNouns, blockingCount, reviewParseFailed,
    prePolishSemanticallyReviewed, postPolishSemanticCompleted, requireMonotonicGain,
    allowPendingSemanticReview = false,
  } = params

  if (reviewParseFailed) {
    return { accept: false, reason: "抛光后复审输出不可解析（reviewParseFailed）", fix1Violation: false }
  }
  if (blockingCount > 0) {
    return { accept: false, reason: `抛光引入 ${blockingCount} 个阻断问题（P0/P1 不可覆盖）`, fix1Violation: false }
  }
  const pendingSemanticReview = prePolishSemanticallyReviewed && !postPolishSemanticCompleted
  if (pendingSemanticReview && !allowPendingSemanticReview) {
    return { accept: false, reason: "润色后语义复核未完成，已回滚保留原已审稿", fix1Violation: false }
  }

  const trackBGuard = evaluateTrackBCandidate(
    { scores: beforeSnapshot.calibratedScores, slopPenalty: beforeSlop },
    { scores: afterSnapshot.calibratedScores, slopPenalty: afterSlop },
    afterText,
    policy,
  )
  if (!trackBGuard.accept) {
    return {
      accept: false,
      reason: `多目标护栏拒绝：${trackBGuard.reason}${trackBGuard.fix1Violation ? "（FIX-1）" : ""}`,
      fix1Violation: trackBGuard.fix1Violation,
    }
  }

  const nounReject = checkProperNounAcceptance(beforeText, afterText, knownProperNouns)
  if (nounReject) return nounReject

  if (beforeSnapshot.consistencyFloorMet && !afterSnapshot.consistencyFloorMet) {
    return {
      accept: false,
      reason: `Consistency/Continuity 跌破 ${L9_CONSISTENCY_FLOOR.toFixed(1)} 地板`,
      fix1Violation: false,
    }
  }

  const monotonicReject = checkMonotonicGainAcceptance(
    beforeSnapshot, afterSnapshot, beforeSlop, afterSlop, pendingSemanticReview, requireMonotonicGain,
  )
  if (monotonicReject) return monotonicReject

  if (pendingSemanticReview) {
    return {
      accept: true,
      pendingSemanticReview: true,
      reason: "候选稿尚未完成语义复核（机械与专名护栏未见退化），暂不触发回滚，请先完成语义复审",
      fix1Violation: false,
    }
  }

  return {
    accept: true,
    reason: trackBGuard.reason,
    fix1Violation: false,
  }
}
