// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * deep-chapter-l9-lifter.ts — 阶段 5.7 Track L9 自动抬分闭环引擎
 *
 * 在 Track A（Consistency P0 / Anti-AI P1）全绿的前提下，对未达 L9 目标（默认 overall >= 9.0）
 * 的草稿执行有界多轮定向抬分：
 *   1. 六维校准快照（接入 l9-pairwise-calibrator 评委偏置校准 + P0 >= 8.0 地板校验）；
 *   2. 债务定向指令（爽感/节奏/追读/人设缺口 + Track B 多目标保护 + FIX-1 禁剧透）；
 *   3. 平台期自动检测与结构手术切换（轮唱/角色静默段/重复开头信号）；
 *   4. 严格不覆盖 P0/P1 铁律与单调择优回滚（`productHardGate: false`，Draft-first 边界）。
 */

import { buildPoolBCacheKey } from "@/lib/prompt-cache-key"
import { isRequestCancelledError } from "@/lib/llm-client"
import {
  clampL9MaxLiftRounds,
  clampL9TargetOverall,
} from "@/lib/novel-config-defaults"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  L9_CONSISTENCY_FLOOR,
  L9_DIMENSIONS,
  applyJudgeCalibration,
  computeMedian,
  estimateJudgeCalibrationOffsets,
  type L9DimensionScores,
  type L9JudgeCalibrationOffset,
  type L9JudgeScoreSample,
} from "../governance/l9-pairwise-calibrator"
import { scoreCandidate } from "../kernel/candidate-selector"
import {
  detectPlateau,
  recommendPostPlateauAction,
  type PostPlateauAction,
} from "../kernel/plateau-stop"
import {
  buildTrackBMultiObjectiveConstraint,
  createDefaultTrackBMultiObjectivePolicy,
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
import { getNovelRoleTemperature } from "../tools/model-resolver"
import { createDefaultStructureThrilPacingPlan } from "./chapter-structure-plan"
import { formatStageThinking } from "./chapter-utils"
import {
  buildDecisionGates,
  collectBlockingIssues,
  collectLiteraryPolishIssues,
} from "./deep-chapter-decision-gates"
import { buildDeepChapterRevisionPrompt } from "./deep-chapter-prompts"
import { runFullReviewWithSixDim } from "./deep-chapter-review"
import {
  evaluatePostRewriteStyleDrift,
  mergeDimensionResultsIntoState,
  type ReviewRepairRuntimeState,
  type ReviewRepairSharedContext,
} from "./deep-chapter-review-repair-helpers"
import {
  USER_ABORT_MESSAGE,
  applyChapterContractCheck,
  collectModelText,
  createResumeCheckpoint,
  evaluateResidualPolicyForInput,
  hasResidualOptIn,
  resolveStructurePlanForResidual,
} from "./deep-chapter-runtime-support"
import { assertNotAborted, formatReviewIssueList } from "./deep-chapter-utils"
import { buildStructureFirstRewriteConstraint } from "./structure-first-rewrite"

const L9_PLATEAU_CONFIG = { window: 2, epsilon: 0.15 } as const
const L9_MONOTONIC_EPSILON = 0.01

export type TrackL9LiftStoppedReason =
  | "target_met"
  | "plateau"
  | "max_rounds"
  | "no_debt"
  | "gate_blocked"
  | "empty_output"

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

export interface TrackL9LiftRoundTrace {
  round: number
  accepted: boolean
  overallBefore: number | null
  overallAfter: number | null
  calibratedOverallAfter: number | null
  targetedDimensions: SixReviewDimensionKey[]
  blockingCount: number
  structuralAction?: PostPlateauAction
  rollbackReason?: string
}

export interface TrackL9LiftReport {
  enabled: boolean
  mode: "auto_lift" | "legacy_single_pass"
  targetOverall: number
  maxRounds: number
  roundsExecuted: number
  acceptedRounds: number
  rolledBackRounds: number
  initialOverall: number | null
  finalOverall: number | null
  calibratedFinalOverall: number | null
  bestRound: number
  targetMet: boolean
  stoppedReason: TrackL9LiftStoppedReason
  remainingDebts: TrackL9DimensionDebt[]
  judgeCalibrationApplied: boolean
  productHardGate: false
  rounds: TrackL9LiftRoundTrace[]
}

export interface L9StructuralDiagnosis {
  flags: string[]
  instructions: string[]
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
  const offsets = resolveJudgeOffsets(options?.judgeOffsets, options?.calibrationSamples)
  const judgeKey = options?.judgeModel?.trim() || offsets[0]?.judgeModel || ""
  const matchedOffset = offsets.find((o) => o.judgeModel === judgeKey)

  let calibratedScores: Partial<Record<SixReviewDimensionKey, number>> = { ...rawScores }
  let judgeCalibrationApplied = false
  if (matchedOffset) {
    const sample: L9JudgeScoreSample = {
      chapterId: "runtime",
      judgeModel: matchedOffset.judgeModel,
      sampleIndex: 1,
      scores: buildCompleteScoresForCalibration(rawScores, rawAvg),
      overall: rawOverall,
    }
    const [calibrated] = applyJudgeCalibration([sample], [matchedOffset])
    if (calibrated) {
      calibratedScores = {}
      for (const dim of L9_DIMENSIONS) {
        if (rawScores[dim] !== undefined) {
          calibratedScores[dim] = roundScore(calibrated.scores[dim])
        }
      }
      judgeCalibrationApplied = true
    }
  }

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

  const targetMet =
    rawValues.length >= 4
    && consistencyFloorMet
    && calibratedOverall !== null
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
}

export interface EvaluateL9CandidateDecision {
  accept: boolean
  reason: string
  fix1Violation: boolean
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
  } = params

  if (reviewParseFailed) {
    return { accept: false, reason: "抛光后复审输出不可解析（reviewParseFailed）", fix1Violation: false }
  }
  if (blockingCount > 0) {
    return { accept: false, reason: `抛光引入 ${blockingCount} 个阻断问题（P0/P1 不可覆盖）`, fix1Violation: false }
  }
  if (prePolishSemanticallyReviewed && !postPolishSemanticCompleted) {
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

  if (knownProperNouns.length > 0) {
    const nounCheck = verifyProperNounInvariance(beforeText, afterText, knownProperNouns)
    if (hasSevereProperNounViolation(nounCheck)) {
      return {
        accept: false,
        reason: `专名守恒违例（丢失=${nounCheck.dropped.length}，篡改=${nounCheck.altered.length}）`,
        fix1Violation: false,
      }
    }
  }

  if (beforeSnapshot.consistencyFloorMet && !afterSnapshot.consistencyFloorMet) {
    return {
      accept: false,
      reason: `Consistency/Continuity 跌破 ${L9_CONSISTENCY_FLOOR.toFixed(1)} 地板`,
      fix1Violation: false,
    }
  }

  if (
    requireMonotonicGain
    && beforeSnapshot.calibratedOverall !== null
    && afterSnapshot.calibratedOverall !== null
  ) {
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
  }

  return {
    accept: true,
    reason: trackBGuard.reason,
    fix1Violation: false,
  }
}

interface L9BestSnapshot {
  round: number
  content: string
  revised: boolean
  reviewResults: ReviewRepairRuntimeState["reviewResults"]
  decisionGates: ReviewRepairRuntimeState["decisionGates"]
  dimensionResults: ReviewRepairRuntimeState["latestDimensionResults"]
  semanticallyReviewedContent: string | undefined
  l9Snapshot: TrackL9Snapshot
  slopPenalty: number
}

function captureBestSnapshot(
  state: ReviewRepairRuntimeState,
  l9Snapshot: TrackL9Snapshot,
  round: number,
): L9BestSnapshot {
  return {
    round,
    content: state.currentContent,
    revised: state.revised,
    reviewResults: state.reviewResults,
    decisionGates: state.decisionGates,
    dimensionResults: state.latestDimensionResults,
    semanticallyReviewedContent: state.semanticallyReviewedContent,
    l9Snapshot,
    slopPenalty: scoreCandidate(state.currentContent),
  }
}

function restoreBestSnapshot(
  state: ReviewRepairRuntimeState,
  best: L9BestSnapshot,
): void {
  state.currentContent = best.content
  state.revised = best.revised
  state.reviewResults = best.reviewResults
  state.decisionGates = best.decisionGates
  state.latestDimensionResults = best.dimensionResults
  state.semanticallyReviewedContent = best.semanticallyReviewedContent
}

function buildFinalReport(params: {
  mode: "auto_lift" | "legacy_single_pass"
  targetOverall: number
  maxRounds: number
  initialSnapshot: TrackL9Snapshot
  best: L9BestSnapshot
  rounds: TrackL9LiftRoundTrace[]
  stoppedReason: TrackL9LiftStoppedReason
}): TrackL9LiftReport {
  const { mode, targetOverall, maxRounds, initialSnapshot, best, rounds, stoppedReason } = params
  const acceptedRounds = rounds.filter((r) => r.accepted).length
  const rolledBackRounds = rounds.length - acceptedRounds
  return {
    enabled: true,
    mode,
    targetOverall,
    maxRounds,
    roundsExecuted: rounds.length,
    acceptedRounds,
    rolledBackRounds,
    initialOverall: initialSnapshot.calibratedOverall,
    finalOverall: best.l9Snapshot.rawOverall,
    calibratedFinalOverall: best.l9Snapshot.calibratedOverall,
    bestRound: best.round,
    targetMet: best.l9Snapshot.targetMet,
    stoppedReason,
    remainingDebts: best.l9Snapshot.debts,
    judgeCalibrationApplied:
      initialSnapshot.judgeCalibrationApplied || best.l9Snapshot.judgeCalibrationApplied,
    productHardGate: false,
    rounds,
  }
}

interface SingleL9RoundParams {
  ctx: ReviewRepairSharedContext
  state: ReviewRepairRuntimeState
  best: L9BestSnapshot
  round: number
  maxRounds: number
  targetOverall: number
  autoLiftMode: boolean
  residualOptIn: boolean
  literaryIssues: ReturnType<typeof collectLiteraryPolishIssues>
  trackBPolicy: TrackBMultiObjectivePolicy
  knownProperNouns: readonly string[]
  useStructureSurgery: boolean
  structuralAction: PostPlateauAction | undefined
  structuralDiagnosis: L9StructuralDiagnosis
}

interface SingleL9RoundOutcome {
  trace: TrackL9LiftRoundTrace
  nextBest: L9BestSnapshot
  emptyOutput: boolean
}

function buildRollbackOutcome(
  best: L9BestSnapshot,
  round: number,
  targetedDimensions: SixReviewDimensionKey[],
  structuralAction: PostPlateauAction | undefined,
  rollbackReason: string,
  extra?: { overallAfter?: number | null; calibratedOverallAfter?: number | null; blockingCount?: number; emptyOutput?: boolean },
): SingleL9RoundOutcome {
  return {
    trace: {
      round,
      accepted: false,
      overallBefore: best.l9Snapshot.calibratedOverall,
      overallAfter: extra?.overallAfter ?? null,
      calibratedOverallAfter: extra?.calibratedOverallAfter ?? null,
      targetedDimensions,
      blockingCount: extra?.blockingCount ?? 0,
      ...(structuralAction ? { structuralAction } : {}),
      rollbackReason,
    },
    nextBest: best,
    emptyOutput: extra?.emptyOutput ?? false,
  }
}

async function generateL9RoundDraft(params: SingleL9RoundParams): Promise<string> {
  const {
    ctx, best, round, maxRounds, targetOverall, autoLiftMode, residualOptIn,
    literaryIssues, trackBPolicy, useStructureSurgery, structuralDiagnosis,
  } = params
  const { generation, prompts, runtime, callbacks } = ctx.params
  const { input } = generation
  const { outlinePrompt, contextPrompt, taskBrief, lengthSpec, cachePrefix, canonPoolText } = prompts
  const { deps, signal, notePartial, watchdog } = runtime

  let residualConstraint = ""
  if (residualOptIn) {
    const residualDecision = evaluateResidualPolicyForInput(input)
    const residualPlan = resolveStructurePlanForResidual(input)
      ?? (residualDecision ? createDefaultStructureThrilPacingPlan(input.chapterNumber) : undefined)
    residualConstraint = buildStructureFirstRewriteConstraint(residualPlan ?? null, residualDecision)
  }

  const basePrompt = buildDeepChapterRevisionPrompt(
    outlinePrompt, contextPrompt, taskBrief, best.content, literaryIssues,
    input.userRequest, input.chapterNumber, input.goldenThreeChapter, undefined,
    input.novelConfig.autoGenerateChapterTitle, await ctx.getRevisionOverride(),
  )
  const directive = autoLiftMode
    ? buildL9DebtTargetedDirective({
        snapshot: best.l9Snapshot,
        targetOverall,
        round,
        maxRounds,
        dimensionResults: best.dimensionResults,
        literaryContract: ctx.chapterLiteraryContract,
        policy: trackBPolicy,
        structuralDiagnosis,
        useStructureSurgery,
      })
    : [
        buildTrackBMultiObjectiveConstraint(trackBPolicy),
        buildThrillPacingRepairDirective({
          dimensionResults: best.dimensionResults,
          p0Blocked: false,
          literaryContract: ctx.chapterLiteraryContract,
        }),
      ].filter(Boolean).join("\n\n")

  const promptContent = `${basePrompt}${residualConstraint}${ctx.writingTaskExtra}\n\n${directive}`
  const stageLabel = autoLiftMode
    ? `阶段5.7：Track L9 自动抬分（第 ${round}/${maxRounds} 轮）`
    : "阶段5.7：Track B 文学抛光"

  const polishedContent = await collectModelText(
    ctx.polishConfig,
    [{ role: "user", content: promptContent }],
    deps,
    signal,
    (partial) => callbacks.onThinking?.(formatStageThinking(stageLabel, partial)),
    {
      max_tokens: lengthSpec.maxOutputTokens,
      temperature: getNovelRoleTemperature("polish"),
      promptCacheKey: buildPoolBCacheKey(input.projectPath),
      workspaceRole: "writing",
    },
    cachePrefix,
    notePartial,
    undefined,
    watchdog,
    canonPoolText,
  )
  assertNotAborted(signal, USER_ABORT_MESSAGE)
  return polishedContent
}

async function commitAcceptedL9Round(params: {
  ctx: ReviewRepairSharedContext
  state: ReviewRepairRuntimeState
  best: L9BestSnapshot
  round: number
  polishedContent: string
  nextReviewResults: ReviewRepairRuntimeState["reviewResults"]
  nextDecisionGates: ReviewRepairRuntimeState["decisionGates"]
  stage57DimensionResults: ReviewRepairRuntimeState["latestDimensionResults"]
  stage57SemanticCompleted: boolean
  afterSnapshot: TrackL9Snapshot
  knownProperNouns: readonly string[]
  acceptReason: string
}): Promise<L9BestSnapshot> {
  const {
    ctx, state, best, round, polishedContent, nextReviewResults, nextDecisionGates,
    stage57DimensionResults, stage57SemanticCompleted, afterSnapshot, knownProperNouns, acceptReason,
  } = params
  const { generation, prompts, callbacks } = ctx.params
  const { input, draftContent } = generation
  const { taskBrief } = prompts

  state.currentContent = polishedContent
  state.revised = true
  state.reviewResults = nextReviewResults
  state.decisionGates = nextDecisionGates
  mergeDimensionResultsIntoState(state, stage57DimensionResults)
  state.semanticallyReviewedContent = stage57SemanticCompleted ? state.currentContent : undefined
  state.latestStyleDrift = evaluatePostRewriteStyleDrift({
    voiceprintBaseline: await ctx.getVoiceprintBaseline(),
    beforeText: best.content,
    afterText: polishedContent,
    iteration: state.retryCount + round,
    callbacks,
    knownNouns: knownProperNouns,
    stageLabel: "阶段5.7：声纹与文风漂移检查",
  })
  const nextBest = captureBestSnapshot(state, afterSnapshot, round)
  callbacks.onThinking?.(formatStageThinking("阶段5.7：Track B 多目标通过", acceptReason))
  await callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_revision", {
    taskBrief,
    draftContent,
    reviewResults: state.reviewResults,
    dimensionResults: state.latestDimensionResults ?? stage57DimensionResults,
    currentContent: state.currentContent,
    revisionReviewPending: false,
    decisionGates: state.decisionGates,
    retryCount: state.retryCount,
    ...(state.semanticallyReviewedContent ? { semanticallyReviewedContent: state.semanticallyReviewedContent } : {}),
  }))
  return nextBest
}

async function runSingleL9Round(params: SingleL9RoundParams): Promise<SingleL9RoundOutcome> {
  const {
    ctx, state, best, round, targetOverall, autoLiftMode,
    trackBPolicy, knownProperNouns, structuralAction,
  } = params
  const { generation, prompts, runtime, callbacks, stateDelta } = ctx.params
  const { input, novelConfig, contextPack } = generation
  const { taskBrief } = prompts
  const { deps, signal, traceRunId } = runtime
  const targetedDimensions = best.l9Snapshot.debts.slice(0, 3).map((d) => d.dimension)

  const polishedContent = await generateL9RoundDraft(params)
  if (!polishedContent.trim()) {
    return buildRollbackOutcome(best, round, targetedDimensions, structuralAction, "抛光返回空正文", {
      overallAfter: best.l9Snapshot.rawOverall,
      calibratedOverallAfter: best.l9Snapshot.calibratedOverall,
      emptyOutput: true,
    })
  }

  const afterSlop = scoreCandidate(polishedContent)
  const preCheck = evaluateTrackBCandidate(
    { scores: {}, slopPenalty: best.slopPenalty },
    { scores: {}, slopPenalty: afterSlop },
    polishedContent,
    trackBPolicy,
  )
  if (!preCheck.accept) {
    const reason = `多目标护栏拒绝：${preCheck.reason}${preCheck.fix1Violation ? "（FIX-1）" : ""}`
    callbacks.onThinking?.(formatStageThinking("阶段5.7：文学抛光回退", `${reason}。已回退门控绿稿。`))
    return buildRollbackOutcome(best, round, targetedDimensions, structuralAction, reason)
  }

  try {
    const stage57 = await runFullReviewWithSixDim(
      polishedContent, input.chapterNumber, input.projectPath, deps, signal, contextPack, callbacks, ctx.effectiveGenre,
      { novelConfig, llmConfig: input.llmConfig, ...(traceRunId ? { traceRunId } : {}) },
    )
    assertNotAborted(signal, USER_ABORT_MESSAGE)
    const prePolishSemanticallyReviewed =
      best.semanticallyReviewedContent !== undefined && best.semanticallyReviewedContent === best.content
    const stage57SemanticCompleted = stage57.semanticReviewCompleted === true
    const stage57StateDelta = stateDelta?.recheck ? await stateDelta.recheck(polishedContent) : []
    const nextReviewResults = [
      ...stage57StateDelta,
      ...applyChapterContractCheck(taskBrief, polishedContent, stage57.reviewResults),
    ]
    const nextDecisionGates = buildDecisionGates(
      nextReviewResults, state.retryCount, undefined, ctx.effectiveGenre, stage57SemanticCompleted,
      { status: stage57.sixDimStatus, coreFailed: stage57.sixDimCoreFailed },
    )
    const nextBlockingIssues = collectBlockingIssues(nextDecisionGates)
    const afterSnapshot = computeSixDimL9Snapshot(
      stage57.dimensionResults ?? best.dimensionResults,
      targetOverall,
      {
        judgeModel: novelConfig.reviewModel || input.llmConfig.model,
        judgeOffsets: input.l9JudgeCalibrationOffsets,
      },
    )
    const decision = evaluateL9CandidateAcceptance({
      beforeText: best.content,
      afterText: polishedContent,
      beforeSnapshot: best.l9Snapshot,
      afterSnapshot,
      beforeSlop: best.slopPenalty,
      afterSlop,
      policy: trackBPolicy,
      knownProperNouns,
      blockingCount: nextBlockingIssues.length,
      reviewParseFailed: stage57.reviewParseFailed === true,
      prePolishSemanticallyReviewed,
      postPolishSemanticCompleted: stage57SemanticCompleted,
      requireMonotonicGain: autoLiftMode,
    })

    if (!decision.accept) {
      restoreBestSnapshot(state, best)
      callbacks.onThinking?.(formatStageThinking("阶段5.7：文学抛光回退", `${decision.reason}。已完整回滚至门控绿稿。`))
      return buildRollbackOutcome(best, round, targetedDimensions, structuralAction, decision.reason, {
        overallAfter: afterSnapshot.rawOverall,
        calibratedOverallAfter: afterSnapshot.calibratedOverall,
        blockingCount: nextBlockingIssues.length,
      })
    }

    const nextBest = await commitAcceptedL9Round({
      ctx, state, best, round, polishedContent, nextReviewResults, nextDecisionGates,
      stage57DimensionResults: stage57.dimensionResults,
      stage57SemanticCompleted,
      afterSnapshot,
      knownProperNouns,
      acceptReason: decision.reason,
    })
    return {
      trace: {
        round,
        accepted: true,
        overallBefore: best.l9Snapshot.calibratedOverall,
        overallAfter: afterSnapshot.rawOverall,
        calibratedOverallAfter: afterSnapshot.calibratedOverall,
        targetedDimensions,
        blockingCount: 0,
        ...(structuralAction ? { structuralAction } : {}),
      },
      nextBest,
      emptyOutput: false,
    }
  } catch (err) {
    const isAbortError = typeof err === "object" && err !== null && (err as { name?: unknown }).name === "AbortError"
    if (signal?.aborted || isAbortError || (err instanceof Error && (err.message === USER_ABORT_MESSAGE || isRequestCancelledError(err)))) {
      throw err
    }
    logger.warn("Deep Chapter", "Stage 5.7 polish re-review failed; rolling back to pre-polish gated draft", { error: toErrorMessage(err) })
    restoreBestSnapshot(state, best)
    const reason = `抛光后复审异常（${toErrorMessage(err)}）`
    callbacks.onThinking?.(formatStageThinking("阶段5.7：文学抛光回退", `${reason}。已完整回滚至门控绿稿。`))
    return buildRollbackOutcome(best, round, targetedDimensions, structuralAction, reason)
  }
}

function announceL9Start(params: {
  callbacks: ReviewRepairSharedContext["params"]["callbacks"]
  input: ReviewRepairSharedContext["params"]["generation"]["input"]
  autoLiftMode: boolean
  residualOptIn: boolean
  maxRounds: number
  targetOverall: number
  initialSnapshot: TrackL9Snapshot
  literaryIssues: ReturnType<typeof collectLiteraryPolishIssues>
}): void {
  const { callbacks, input, autoLiftMode, residualOptIn, maxRounds, targetOverall, initialSnapshot, literaryIssues } = params
  callbacks.onThinking?.(formatStageThinking(
    autoLiftMode
      ? "阶段5.7：Track L9 自动抬分"
      : residualOptIn && literaryIssues.length === 0
        ? "阶段5.7：Residual structure 抛光"
        : "阶段5.7：Track B 文学抛光",
    autoLiftMode
      ? [
          `门控已绿；启动有界 Track L9 自动抬分（至多 ${maxRounds} 轮，目标均分 ${targetOverall.toFixed(1)}，productHardGate=false）。`,
          `初始均分=${initialSnapshot.calibratedOverall?.toFixed(2) ?? "n/a"}，待抬维度=${initialSnapshot.debts.map((d) => `${d.dimension}(${d.score.toFixed(1)})`).join(" / ") || "综合润色"}`,
        ].join("\n")
      : residualOptIn && literaryIssues.length === 0
        ? [
            "门控已绿；residual campaign opt-in：至多 1 次 structure_thril_pacing 抛光（不挡交付；productHardGate=false）。",
            `residualOverallMedian=${input.residualOverallMedian ?? "n/a"} mode=${input.residualRewriteMode ?? "structure_thril_pacing"}`,
          ].join("\n")
        : [
            `门控已绿；对 ${literaryIssues.length} 条 thril/节奏/追读相关提示做至多 1 次可选抛光（不挡交付）。`,
            residualOptIn ? "（同时启用 residual structure-first 约束）" : "",
            "",
            formatReviewIssueList(literaryIssues),
          ].filter(Boolean).join("\n"),
  ))
}

/**
 * 阶段 5.7 主编排入口：支持传统单轮文学抛光与多轮 Track L9 自动抬分闭环。
 */
export async function runTrackL9AutoLifter(
  ctx: ReviewRepairSharedContext,
  state: ReviewRepairRuntimeState,
  knownProperNouns: readonly string[],
  characterNames: readonly string[] = [],
): Promise<TrackL9LiftReport | undefined> {
  const { generation, callbacks } = ctx.params
  const { input, novelConfig } = generation
  const residualOptIn = hasResidualOptIn(input)
  const autoLiftMode = input.l9AutoLift === true || novelConfig.l9AutoLiftEnabled === true
  const legacyPolishEnabled = novelConfig.literaryPolishAfterGate === true

  if (!novelConfig.deepChapterReview || (!autoLiftMode && !legacyPolishEnabled && !residualOptIn)) {
    return undefined
  }
  if (state.manualReviewRequired || collectBlockingIssues(state.decisionGates).length > 0) {
    return undefined
  }

  const targetOverall = clampL9TargetOverall(input.l9TargetOverall ?? novelConfig.l9TargetOverall)
  const maxRounds = autoLiftMode
    ? clampL9MaxLiftRounds(input.l9MaxLiftRounds ?? novelConfig.l9MaxLiftRounds)
    : 1
  const mode: "auto_lift" | "legacy_single_pass" = autoLiftMode ? "auto_lift" : "legacy_single_pass"
  const literaryIssues = collectLiteraryPolishIssues(state.decisionGates)
  const initialSnapshot = computeSixDimL9Snapshot(state.latestDimensionResults, targetOverall, {
    judgeModel: novelConfig.reviewModel || input.llmConfig.model,
    judgeOffsets: input.l9JudgeCalibrationOffsets,
  })
  if (!autoLiftMode && literaryIssues.length === 0 && !residualOptIn) {
    return undefined
  }

  let best = captureBestSnapshot(state, initialSnapshot, 0)
  if (autoLiftMode && initialSnapshot.targetMet) {
    const report = buildFinalReport({
      mode, targetOverall, maxRounds, initialSnapshot, best, rounds: [], stoppedReason: "target_met",
    })
    state.l9LiftReport = report
    callbacks.onThinking?.(formatStageThinking(
      "阶段5.7：Track L9 已达标",
      `当前校准均分 ${initialSnapshot.calibratedOverall?.toFixed(2) ?? "n/a"} >= 目标 ${targetOverall.toFixed(1)}，无需额外抬分（productHardGate=false）。`,
    ))
    return report
  }

  announceL9Start({ callbacks, input, autoLiftMode, residualOptIn, maxRounds, targetOverall, initialSnapshot, literaryIssues })
  const trackBPolicy = createDefaultTrackBMultiObjectivePolicy({ maxPasses: maxRounds })
  const overallHistory: number[] =
    initialSnapshot.calibratedOverall !== null ? [initialSnapshot.calibratedOverall] : []
  const rounds: TrackL9LiftRoundTrace[] = []
  let stoppedReason: TrackL9LiftStoppedReason = "max_rounds"
  let surgeryUsed = false

  for (let round = 1; round <= maxRounds; round += 1) {
    const structuralDiagnosis = detectL9StructuralSignals(
      best.content,
      characterNames.length > 0 ? characterNames : knownProperNouns,
    )
    let structuralAction: PostPlateauAction | undefined
    let useStructureSurgery = false
    if (autoLiftMode && round > 1 && overallHistory.length >= L9_PLATEAU_CONFIG.window + 1) {
      const plateau = detectPlateau(overallHistory, L9_PLATEAU_CONFIG)
      if (plateau.plateau) {
        structuralAction = recommendPostPlateauAction(
          overallHistory,
          surgeryUsed ? [] : structuralDiagnosis.flags,
          L9_PLATEAU_CONFIG,
        )
        if (structuralAction === "keep-current") {
          stoppedReason = "plateau"
          break
        }
        if (structuralAction === "diagnose-structure") {
          useStructureSurgery = true
          surgeryUsed = true
        }
      }
    }

    const outcome = await runSingleL9Round({
      ctx, state, best, round, maxRounds, targetOverall, autoLiftMode, residualOptIn,
      literaryIssues, trackBPolicy, knownProperNouns,
      useStructureSurgery, structuralAction, structuralDiagnosis,
    })
    rounds.push(outcome.trace)
    best = outcome.nextBest
    if (outcome.emptyOutput) {
      stoppedReason = "empty_output"
      break
    }
    if (outcome.trace.calibratedOverallAfter !== null) {
      overallHistory.push(outcome.trace.calibratedOverallAfter)
    } else if (best.l9Snapshot.calibratedOverall !== null) {
      overallHistory.push(best.l9Snapshot.calibratedOverall)
    }
    if (best.l9Snapshot.targetMet) {
      stoppedReason = "target_met"
      break
    }
    if (autoLiftMode && outcome.trace.blockingCount > 0 && round === maxRounds) {
      stoppedReason = "gate_blocked"
    }
  }

  const report = buildFinalReport({
    mode, targetOverall, maxRounds, initialSnapshot, best, rounds, stoppedReason,
  })
  state.l9LiftReport = report
  if (autoLiftMode) {
    const medianTrace = computeMedian(
      rounds
        .map((r) => r.calibratedOverallAfter)
        .filter((v): v is number => typeof v === "number" && Number.isFinite(v)),
    )
    callbacks.onThinking?.(formatStageThinking(
      "阶段5.7：Track L9 抬分收口",
      `结束原因=${report.stoppedReason} · 轮次=${report.roundsExecuted}/${maxRounds}（采纳=${report.acceptedRounds}，回滚=${report.rolledBackRounds}）· 均分 ${report.initialOverall?.toFixed(2) ?? "n/a"} -> ${report.calibratedFinalOverall?.toFixed(2) ?? "n/a"}（轮次中位=${medianTrace.toFixed(2)}，targetMet=${report.targetMet}）`,
    ))
  }
  return report
}
