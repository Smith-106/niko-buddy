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
import { computeMedian } from "../governance/l9-pairwise-calibrator"
import { scoreCandidate } from "../kernel/candidate-selector"
import {
  detectPlateau,
  recommendPostPlateauAction,
  type PostPlateauAction,
} from "../kernel/plateau-stop"
import {
  buildTrackBMultiObjectiveConstraint,
  createDefaultTrackBMultiObjectivePolicy,
  shouldAcceptTrackBPolishText,
  type TrackBMultiObjectivePolicy,
} from "../kernel/track-b-multi-objective"
import { buildThrillPacingRepairDirective } from "../planning/thrill-pacing-repair"
import type { SixReviewDimensionKey } from "../review/dimension-review-adapter"
import { runNovelSkillHooks } from "../skills/novel-skill-hooks"
import { getNovelRoleTemperature } from "../tools/model-resolver"
import { STAGE6_RESERVED_CALLS } from "./chapter-budget-guard"

export interface SameModelFamilyWarning {
  readonly writerFamily: string
  readonly matchedModels: readonly string[]
  readonly allSameFamily: boolean
  readonly message: string
}

const MODEL_FAMILY_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["claude", /(?:^|[/:_\-\s])(claude|anthropic)(?:$|[/:_\-\s0-9])/i],
  ["gpt", /(?:^|[/:_\-\s])(gpt|chatgpt|openai|o1|o3|o4)(?:$|[/:_\-\s0-9])/i],
  ["deepseek", /(?:^|[/:_\-\s])deepseek(?:$|[/:_\-\s0-9])/i],
  ["gemini", /(?:^|[/:_\-\s])gemini(?:$|[/:_\-\s0-9])/i],
  ["qwen", /(?:^|[/:_\-\s])(qwen|qwq)(?:$|[/:_\-\s0-9])/i],
  ["glm", /(?:^|[/:_\-\s])(glm|chatglm|zhipu)(?:$|[/:_\-\s0-9])/i],
  ["kimi", /(?:^|[/:_\-\s])(kimi|moonshot)(?:$|[/:_\-\s0-9])/i],
  ["minimax", /(?:^|[/:_\-\s])(minimax|abab)(?:$|[/:_\-\s0-9])/i],
  ["llama", /(?:^|[/:_\-\s])llama(?:$|[/:_\-\s0-9])/i],
  ["mistral", /(?:^|[/:_\-\s])(mistral|mixtral|codestral)(?:$|[/:_\-\s0-9])/i],
  ["grok", /(?:^|[/:_\-\s])grok(?:$|[/:_\-\s0-9])/i],
  ["doubao", /(?:^|[/:_\-\s])(doubao|seed)(?:$|[/:_\-\s0-9])/i],
]

function normalizeModelFamily(modelName: string | undefined | null): string | null {
  const trimmed = modelName?.trim()
  if (!trimmed) return null
  for (const [family, re] of MODEL_FAMILY_PATTERNS) {
    if (re.test(trimmed)) return family
  }
  return null
}

function detectSameModelFamilyWarning(
  writerModel: string | undefined | null,
  reviewModels: readonly (string | undefined | null)[],
): SameModelFamilyWarning | null {
  const writerFamily = normalizeModelFamily(writerModel)
  if (!writerFamily) return null
  const validReviewModels = reviewModels
    .map((m) => m?.trim() ?? "")
    .filter((m) => m.length > 0)
  if (validReviewModels.length === 0) return null
  const matchedModels = validReviewModels.filter((m) => normalizeModelFamily(m) === writerFamily)
  if (matchedModels.length === 0) return null
  const allSameFamily = matchedModels.length === validReviewModels.length
  const message = allSameFamily
    ? `写作模型与全部审阅模型同属 ${writerFamily} 家族（${matchedModels.join("、")}），可能存在同族自评盲区，建议配置跨家族审阅模型。`
    : `部分审阅模型（${matchedModels.join("、")}）与写作模型同属 ${writerFamily} 家族，建议优先引入跨家族评审席位。`
  return { writerFamily, matchedModels, allSameFamily, message }
}
import { createDefaultStructureThrilPacingPlan } from "./chapter-structure-plan"
import { formatStageThinking } from "./chapter-utils"
import {
  buildDecisionGates,
  collectBlockingIssues,
  collectLiteraryPolishIssues,
} from "./deep-chapter-decision-gates"
import {
  buildDefaultSelfJudgeCalibrationOffset,
  buildL9DebtTargetedDirective,
  computeSixDimL9Snapshot,
  detectL9StructuralSignals,
  detectSameFamilySelfJudging,
  evaluateL9CandidateAcceptance,
  type EvaluateL9CandidateDecision,
  type EvaluateL9CandidateParams,
  type L9StructuralDiagnosis,
  type TrackL9DimensionDebt,
  type TrackL9Snapshot,
} from "./deep-chapter-l9-lifter-helpers"
import type { L9JudgeCalibrationOffset } from "../governance/l9-pairwise-calibrator"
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

export type {
  EvaluateL9CandidateDecision,
  EvaluateL9CandidateParams,
  L9StructuralDiagnosis,
  TrackL9DimensionDebt,
  TrackL9Snapshot,
}

export type TrackL9LiftStoppedReason =
  | "target_met"
  | "plateau"
  | "max_rounds"
  | "no_debt"
  | "gate_blocked"
  | "empty_output"
  | "budget_exceeded"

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
  /** W1-4 additive: 写审同家族非阻断提醒 */
  sameModelFamilyWarning?: SameModelFamilyWarning
  /** Wave 6 additive: 同家族自评偏置风险文本告警 */
  readonly selfJudgingWarning?: string
  /** Wave 6 additive: 是否应用了评委校准偏置（含显式标定表或保守同族自评偏置保护） */
  readonly calibrationApplied?: boolean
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
  sameModelFamilyWarning?: SameModelFamilyWarning
  selfJudgingWarning?: string
}): TrackL9LiftReport {
  const {
    mode,
    targetOverall,
    maxRounds,
    initialSnapshot,
    best,
    rounds,
    stoppedReason,
    sameModelFamilyWarning,
    selfJudgingWarning,
  } = params
  const acceptedRounds = rounds.filter((r) => r.accepted).length
  const rolledBackRounds = rounds.length - acceptedRounds
  const calibrationApplied =
    initialSnapshot.judgeCalibrationApplied || best.l9Snapshot.judgeCalibrationApplied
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
    judgeCalibrationApplied: calibrationApplied,
    calibrationApplied,
    productHardGate: false,
    rounds,
    ...(sameModelFamilyWarning ? { sameModelFamilyWarning } : {}),
    ...(selfJudgingWarning ? { selfJudgingWarning } : {}),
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
  effectiveJudgeOffsets?: readonly L9JudgeCalibrationOffset[]
  polishHookFragments?: string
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

  const hookSuffix = params.polishHookFragments ? `\n\n${params.polishHookFragments}` : ""
  const promptContent = `${basePrompt}${residualConstraint}${ctx.writingTaskExtra}\n\n${directive}${hookSuffix}`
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
  const preCheck = shouldAcceptTrackBPolishText({
    beforeText: best.content,
    afterText: polishedContent,
    beforeSlop: best.slopPenalty,
    afterSlop,
    policy: trackBPolicy,
  })
  if (!preCheck.accept) {
    const reason = `多目标护栏拒绝：${preCheck.reason}${preCheck.fix1Violation ? "（FIX-1）" : ""}`
    callbacks.onThinking?.(formatStageThinking("阶段5.7：文学抛光回退", `${reason}。已回退门控绿稿。`))
    return buildRollbackOutcome(best, round, targetedDimensions, structuralAction, reason)
  }

  try {
    const stage57 = await runFullReviewWithSixDim(
      polishedContent, input.chapterNumber, input.projectPath, deps, signal, contextPack, callbacks, ctx.effectiveGenre,
      {
        novelConfig,
        llmConfig: input.llmConfig,
        ...(traceRunId ? { traceRunId } : {}),
        workflowConfig: input.workflowConfig,
      },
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
        judgeModel: novelConfig.reviewModel || novelConfig.taskModels?.review || input.llmConfig.model,
        judgeOffsets: params.effectiveJudgeOffsets,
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

function resolveL9PlateauStep(params: {
  autoLiftMode: boolean
  round: number
  overallHistory: readonly number[]
  surgeryUsed: boolean
  structuralDiagnosis: L9StructuralDiagnosis
}): {
  stopForPlateau: boolean
  structuralAction: PostPlateauAction | undefined
  useStructureSurgery: boolean
  surgeryUsed: boolean
} {
  const { autoLiftMode, round, overallHistory, surgeryUsed, structuralDiagnosis } = params
  if (!autoLiftMode || round <= 1 || overallHistory.length < L9_PLATEAU_CONFIG.window + 1) {
    return { stopForPlateau: false, structuralAction: undefined, useStructureSurgery: false, surgeryUsed }
  }
  const plateau = detectPlateau(overallHistory, L9_PLATEAU_CONFIG)
  if (!plateau.plateau) {
    return { stopForPlateau: false, structuralAction: undefined, useStructureSurgery: false, surgeryUsed }
  }
  const structuralAction = recommendPostPlateauAction(
    overallHistory,
    surgeryUsed ? [] : structuralDiagnosis.flags,
    L9_PLATEAU_CONFIG,
  )
  if (structuralAction === "keep-current") {
    return { stopForPlateau: true, structuralAction, useStructureSurgery: false, surgeryUsed }
  }
  if (structuralAction === "diagnose-structure") {
    return { stopForPlateau: false, structuralAction, useStructureSurgery: true, surgeryUsed: true }
  }
  return { stopForPlateau: false, structuralAction, useStructureSurgery: false, surgeryUsed }
}

function appendL9OverallHistory(
  overallHistory: number[],
  trace: TrackL9LiftRoundTrace,
  best: L9BestSnapshot,
): void {
  const nextVal = trace.calibratedOverallAfter ?? best.l9Snapshot.calibratedOverall
  if (nextVal !== null) overallHistory.push(nextVal)
}

function emitL9SummaryThinking(
  callbacks: ReviewRepairSharedContext["params"]["callbacks"],
  report: TrackL9LiftReport,
  maxRounds: number,
  rounds: readonly TrackL9LiftRoundTrace[],
): void {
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

function shouldSkipL9Lifter(
  novelConfig: ReviewRepairSharedContext["params"]["generation"]["novelConfig"],
  state: ReviewRepairRuntimeState,
  autoLiftMode: boolean,
  legacyPolishEnabled: boolean,
  residualOptIn: boolean,
): boolean {
  if (!novelConfig.deepChapterReview) return true
  if (!autoLiftMode && !legacyPolishEnabled && !residualOptIn) return true
  return state.manualReviewRequired || collectBlockingIssues(state.decisionGates).length > 0
}

async function executeTrackL9LiftLoop(params: {
  ctx: ReviewRepairSharedContext
  state: ReviewRepairRuntimeState
  initialBest: L9BestSnapshot
  maxRounds: number
  targetOverall: number
  autoLiftMode: boolean
  residualOptIn: boolean
  literaryIssues: ReturnType<typeof collectLiteraryPolishIssues>
  knownProperNouns: readonly string[]
  namesForDiagnosis: readonly string[]
  effectiveJudgeOffsets?: readonly L9JudgeCalibrationOffset[]
  polishHookFragments?: string
}): Promise<{ best: L9BestSnapshot; rounds: TrackL9LiftRoundTrace[]; stoppedReason: TrackL9LiftStoppedReason }> {
  const {
    ctx, state, maxRounds, targetOverall, autoLiftMode, residualOptIn,
    literaryIssues, knownProperNouns, namesForDiagnosis, effectiveJudgeOffsets, polishHookFragments,
  } = params
  let best = params.initialBest
  const trackBPolicy = createDefaultTrackBMultiObjectivePolicy({ maxPasses: maxRounds })
  const overallHistory: number[] =
    best.l9Snapshot.calibratedOverall !== null ? [best.l9Snapshot.calibratedOverall] : []
  const rounds: TrackL9LiftRoundTrace[] = []
  let stoppedReason: TrackL9LiftStoppedReason = "max_rounds"
  let surgeryUsed = false

  for (let round = 1; round <= maxRounds; round += 1) {
    const tracker = ctx.params.runtime.budgetTracker
    if (tracker?.isExceededWithReserve(STAGE6_RESERVED_CALLS)) {
      const summary = tracker.getSummary()
      const detail = summary.tripped
        ? (summary.trippedReason ?? "已触发单章预算上限")
        : `剩余调用额度已进入阶段6保底预留区（${summary.llmCalls}/${summary.limitCalls ?? "?"}，为终稿润色与标题预留 ${STAGE6_RESERVED_CALLS} 次调用）`
      ctx.params.callbacks.onThinking?.(formatStageThinking(
        "阶段5.7：预算上限熔断",
        `${detail}，在第 ${round}/${maxRounds} 轮前停止 Track L9 自动抬分并保留当前最佳草稿。`,
      ))
      restoreBestSnapshot(state, best)
      stoppedReason = "budget_exceeded"
      break
    }
    const structuralDiagnosis = detectL9StructuralSignals(best.content, namesForDiagnosis)
    const plateauStep = resolveL9PlateauStep({
      autoLiftMode, round, overallHistory, surgeryUsed, structuralDiagnosis,
    })
    surgeryUsed = plateauStep.surgeryUsed
    if (plateauStep.stopForPlateau) {
      stoppedReason = "plateau"
      break
    }

    const outcome = await runSingleL9Round({
      ctx, state, best, round, maxRounds, targetOverall, autoLiftMode, residualOptIn,
      literaryIssues, trackBPolicy, knownProperNouns,
      useStructureSurgery: plateauStep.useStructureSurgery,
      structuralAction: plateauStep.structuralAction,
      structuralDiagnosis,
      effectiveJudgeOffsets,
      polishHookFragments,
    })
    rounds.push(outcome.trace)
    best = outcome.nextBest
    if (outcome.emptyOutput) {
      stoppedReason = "empty_output"
      break
    }
    appendL9OverallHistory(overallHistory, outcome.trace, best)
    if (best.l9Snapshot.targetMet) {
      stoppedReason = "target_met"
      break
    }
    if (autoLiftMode && outcome.trace.blockingCount > 0 && round === maxRounds) {
      stoppedReason = "gate_blocked"
    }
  }

  return { best, rounds, stoppedReason }
}

function resolveL9SelfJudgingSetup(
  writerModelName: string,
  reviewModelName: string,
  explicitOffsets?: readonly L9JudgeCalibrationOffset[],
): {
  effectiveJudgeOffsets: readonly L9JudgeCalibrationOffset[] | undefined
  hasExplicitOffsets: boolean
  sameModelFamilyWarning: NonNullable<ReturnType<typeof detectSameModelFamilyWarning>> | undefined
  selfJudgingWarning: string | undefined
} {
  const selfJudging = detectSameFamilySelfJudging(writerModelName, reviewModelName)
  const hasExplicitOffsets = Boolean(explicitOffsets && explicitOffsets.length > 0)
  const effectiveJudgeOffsets = hasExplicitOffsets
    ? explicitOffsets
    : selfJudging.isSameFamily
      ? [buildDefaultSelfJudgeCalibrationOffset(reviewModelName)]
      : undefined
  return {
    effectiveJudgeOffsets,
    hasExplicitOffsets,
    sameModelFamilyWarning: detectSameModelFamilyWarning(writerModelName, [reviewModelName]) ?? undefined,
    selfJudgingWarning: selfJudging.warning,
  }
}

function announceL9SelfJudgingWarning(
  callbacks: ReviewRepairSharedContext["params"]["callbacks"],
  setup: ReturnType<typeof resolveL9SelfJudgingSetup>,
): void {
  if (setup.selfJudgingWarning) {
    const calibrationNote = setup.hasExplicitOffsets
      ? ""
      : "（已启用保守自评偏置保护：主观文学四维校准 -0.10，P0 事实维保持不变）"
    callbacks.onThinking?.(
      formatStageThinking("阶段5.7：同族评审提示", `${setup.selfJudgingWarning}${calibrationNote}`),
    )
    return
  }
  if (setup.sameModelFamilyWarning) {
    callbacks.onThinking?.(formatStageThinking("阶段5.7：同族评审提示", setup.sameModelFamilyWarning.message))
  }
}

async function loadPostGateLiteraryPolishHookFragments(
  input: ReviewRepairSharedContext["params"]["generation"]["input"],
): Promise<string> {
  try {
    const hookCtx = await runNovelSkillHooks("post_gate_literary_polish", {
      projectPath: input.projectPath,
      chapterNumber: input.chapterNumber,
      ...(input.workflowConfig !== undefined ? { workflowConfig: input.workflowConfig } : {}),
    })
    const fragments = hookCtx.bag.promptFragments.filter((frag) => frag.trim().length > 0)
    if (fragments.length === 0) return ""
    return ["## Track B skill hooks (post_gate_literary_polish · soft)", ...fragments].join("\n")
  } catch (error) {
    logger.warn("Deep Chapter", "post_gate_literary_polish skill hooks soft-failed", {
      error: toErrorMessage(error),
    })
    return ""
  }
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

  if (shouldSkipL9Lifter(novelConfig, state, autoLiftMode, legacyPolishEnabled, residualOptIn)) {
    return undefined
  }

  const targetOverall = clampL9TargetOverall(input.l9TargetOverall ?? novelConfig.l9TargetOverall)
  const maxRounds = autoLiftMode
    ? clampL9MaxLiftRounds(input.l9MaxLiftRounds ?? novelConfig.l9MaxLiftRounds)
    : 1
  const mode: "auto_lift" | "legacy_single_pass" = autoLiftMode ? "auto_lift" : "legacy_single_pass"
  const literaryIssues = collectLiteraryPolishIssues(state.decisionGates)
  const writerModelName = input.llmConfig.model
  const reviewModelName = novelConfig.reviewModel || novelConfig.taskModels?.review || input.llmConfig.model
  const selfJudgingSetup = resolveL9SelfJudgingSetup(writerModelName, reviewModelName, input.l9JudgeCalibrationOffsets)
  const { effectiveJudgeOffsets, sameModelFamilyWarning, selfJudgingWarning } = selfJudgingSetup

  const initialSnapshot = computeSixDimL9Snapshot(state.latestDimensionResults, targetOverall, {
    judgeModel: reviewModelName,
    judgeOffsets: effectiveJudgeOffsets,
  })
  if (!autoLiftMode && literaryIssues.length === 0 && !residualOptIn) {
    return undefined
  }

  announceL9SelfJudgingWarning(callbacks, selfJudgingSetup)

  const initialBest = captureBestSnapshot(state, initialSnapshot, 0)
  if (autoLiftMode && initialSnapshot.targetMet) {
    const report = buildFinalReport({
      mode, targetOverall, maxRounds, initialSnapshot, best: initialBest, rounds: [], stoppedReason: "target_met",
      sameModelFamilyWarning,
      selfJudgingWarning,
    })
    state.l9LiftReport = report
    callbacks.onThinking?.(formatStageThinking(
      "阶段5.7：Track L9 已达标",
      `当前校准均分 ${initialSnapshot.calibratedOverall?.toFixed(2) ?? "n/a"} >= 目标 ${targetOverall.toFixed(1)}，无需额外抬分（productHardGate=false）。`,
    ))
    return report
  }

  announceL9Start({ callbacks, input, autoLiftMode, residualOptIn, maxRounds, targetOverall, initialSnapshot, literaryIssues })
  const polishHookFragments = await loadPostGateLiteraryPolishHookFragments(input)
  const namesForDiagnosis = characterNames.length > 0 ? characterNames : knownProperNouns
  const { best, rounds, stoppedReason } = await executeTrackL9LiftLoop({
    ctx, state, initialBest, maxRounds, targetOverall, autoLiftMode, residualOptIn,
    literaryIssues, knownProperNouns, namesForDiagnosis, effectiveJudgeOffsets, polishHookFragments,
  })

  const report = buildFinalReport({
    mode, targetOverall, maxRounds, initialSnapshot, best, rounds, stoppedReason,
    sameModelFamilyWarning,
    selfJudgingWarning,
  })
  state.l9LiftReport = report
  if (autoLiftMode) emitL9SummaryThinking(callbacks, report, maxRounds, rounds)
  return report
}
