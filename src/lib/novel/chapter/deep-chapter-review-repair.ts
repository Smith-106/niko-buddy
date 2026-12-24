/**
 * deep-chapter-review-repair.ts — 深章阶段4-5 AI审稿、分诊返修与阶段5.7 Track B 润色循环
 *
 * 从 deep-chapter-generation.ts 抽出（P1 巨文件拆分，swarm ts-bloat-20261017 裁决）。
 * 含：MAX_GATE_RETRY 转人工、情绪熔断、平台期早退、六维评审、契约写后核对。
 */
import { formatStageThinking } from "./chapter-utils"
import { collectBlockingIssues, emptyDecisionGates } from "./deep-chapter-decision-gates"
import { parseLiteraryContractFromTaskBrief } from "../de-ai/literary-contract"
import { loadPromptOverridesStore } from "../skills/prompt-overrides-store"
import { SlopHistoryTracker } from "../kernel/plateau-stop"
import { resolveTaskExtraPrompt } from "../pipeline/task-customization"
import { resolveOptionalRoleModel } from "../tools/model-resolver"
import { resolveVoiceprintBaseline, type VoiceprintBaselineResult } from "../character/voiceprint-baseline-resolver"
import {
  hasCheckpointReview,
  MAX_GATE_RETRY,
} from "./deep-chapter-runtime-support"
import {
  buildManualHandoffResult,
  evaluateRepairCircuitBreakers,
  finalizeParetoSelection,
  generateAndSelectRevision,
  loadCharacterProperNounContext,
  recheckAfterRevisionAndGuard,
  runInitialStage4Review,
  runResettleOnlyPhase,
  runResumedStage55Review,
  tripCircuitBreaker,
  type ReviewAndRepairGenerationInput,
  type ReviewAndRepairPromptBundle,
  type ReviewAndRepairResult,
  type ReviewAndRepairRuntimeContext,
  type ReviewAndRepairStateDeltaOptions,
  type ReviewRepairRuntimeState,
  type ReviewRepairSharedContext,
  type RunReviewAndRepairParams,
} from "./deep-chapter-review-repair-helpers"
import { runTrackBLiteraryPolish } from "./deep-chapter-track-b-polish"
import { createParetoRepairTracker } from "./deep-chapter-pareto-selector"

export type {
  ReviewAndRepairGenerationInput,
  ReviewAndRepairPromptBundle,
  ReviewAndRepairResult,
  ReviewAndRepairRuntimeContext,
  ReviewAndRepairStateDeltaOptions,
  RunReviewAndRepairParams,
}

function createInitialReviewRepairState(
  draftContent: string,
  resumeCheckpoint: RunReviewAndRepairParams["generation"]["resumeCheckpoint"],
): ReviewRepairRuntimeState {
  return {
    reviewResults: hasCheckpointReview(resumeCheckpoint) ? resumeCheckpoint.reviewResults : [],
    decisionGates: resumeCheckpoint?.decisionGates ?? emptyDecisionGates(),
    retryCount: resumeCheckpoint?.retryCount ?? 0,
    manualReviewRequired: Boolean(resumeCheckpoint?.manualReviewRequired),
    reviewParseFailedFlag: false,
    semanticallyReviewedContent: undefined,
    latestDimensionResults:
      resumeCheckpoint?.dimensionResults && Object.keys(resumeCheckpoint.dimensionResults).length > 0
        ? resumeCheckpoint.dimensionResults
        : undefined,
    currentContent: draftContent,
    revised: false,
    resettled: false,
    escalateHotFixToRevise: false,
    lastRepairScope: undefined,
    latestStyleDrift: undefined,
    blockingIssues: [],
    prevCandidate: null,
    slopHistory: new SlopHistoryTracker(),
    paretoTracker: createParetoRepairTracker(),
    l9LiftReport: undefined,
  }
}

function buildReviewAndRepairResult(state: ReviewRepairRuntimeState): ReviewAndRepairResult {
  return {
    reviewResults: state.reviewResults,
    decisionGates: state.decisionGates,
    retryCount: state.retryCount,
    manualReviewRequired: state.manualReviewRequired,
    currentContent: state.currentContent,
    revised: state.revised,
    ...(state.resettled ? { resettled: true } : {}),
    manualHandoff: false,
    semanticallyReviewedContent: state.semanticallyReviewedContent,
    ...(state.latestDimensionResults ? { dimensionResults: state.latestDimensionResults } : {}),
    ...(state.lastRepairScope ? { repairScope: state.lastRepairScope } : {}),
    ...(state.latestStyleDrift ? {
      fingerprintDriftGate: state.latestStyleDrift.fingerprintDriftGate,
      styleDriftReport: state.latestStyleDrift.styleDriftReport,
      properNounInvariance: state.latestStyleDrift.properNounInvariance,
    } : {}),
    ...(state.l9LiftReport ? { l9LiftReport: state.l9LiftReport } : {}),
  }
}

/**
 * 阶段4-5：AI 审稿 + 自动返修循环 + 阶段5.7 Track B 可选文学抛光。
 * 采用具名参数对象以守卫函数签名可读性与调用点显式契约（A-22）。
 */
export async function runReviewAndRepair(
  params: RunReviewAndRepairParams,
): Promise<ReviewAndRepairResult> {
  const { generation, prompts, callbacks, stateDelta } = params
  const { input, novelConfig, contextPack, draftContent, resumeCheckpoint, writingConfig } = generation
  const { taskBrief } = prompts
  let revisionOverrideLoaded = false
  let revisionOverride: string | undefined
  let voiceprintBaselinePromise: Promise<VoiceprintBaselineResult> | null = null

  const ctx: ReviewRepairSharedContext = {
    params,
    effectiveGenre: input.genre ?? novelConfig.genre,
    polishConfig: resolveOptionalRoleModel(writingConfig, novelConfig, "polish"),
    writingTaskExtra: resolveTaskExtraPrompt(input.novelConfig, "writing"),
    chapterLiteraryContract: parseLiteraryContractFromTaskBrief(taskBrief),
    initialStateDeltaResults: stateDelta?.initialResults ?? [],
    getRevisionOverride: async () => {
      if (!revisionOverrideLoaded) {
        revisionOverrideLoaded = true
        revisionOverride = (await loadPromptOverridesStore(input.projectPath)).overrides.deepChapterRevision?.template
      }
      return revisionOverride
    },
    getVoiceprintBaseline: () => (
      voiceprintBaselinePromise ??= resolveVoiceprintBaseline({
        projectPath: input.projectPath, currentChapterNumber: input.chapterNumber, contextPack,
      })
    ),
  }

  const state = createInitialReviewRepairState(draftContent, resumeCheckpoint)

  await runInitialStage4Review(ctx, state)
  await runResumedStage55Review(ctx, state)

  state.blockingIssues = collectBlockingIssues(state.decisionGates)
  if (!state.revised && state.blockingIssues.length === 0 && novelConfig.deepChapterReview && !state.reviewParseFailedFlag && !state.manualReviewRequired) {
    callbacks.onThinking?.(formatStageThinking(
      "阶段5：无需自动返修",
      "AI审稿未发现阻断问题，跳过自动返修，进入阶段6简单审查与去AI味。",
    ))
  }
  if (state.reviewParseFailedFlag) {
    callbacks.onThinking?.(formatStageThinking(
      "阶段5：审稿解析失败转人工",
      "审查输出不可解析，跳过自动返修以保护正文，转人工处理。",
    ))
    state.manualReviewRequired = true
    return buildManualHandoffResult(state, true)
  }
  if (state.manualReviewRequired) {
    return buildManualHandoffResult(state, true)
  }

  if (novelConfig.deepChapterReview && state.blockingIssues.length > 0) {
    const resettleHandoff = await runResettleOnlyPhase(ctx, state)
    if (resettleHandoff) return resettleHandoff
  }

  const { plateauCharacterNames, knownProperNouns } = await loadCharacterProperNounContext(
    input.projectPath, input.chapterNumber, contextPack,
  )

  while (novelConfig.deepChapterReview && state.blockingIssues.length > 0 && state.retryCount <= MAX_GATE_RETRY) {
    if (params.runtime.budgetTracker?.isExceeded()) {
      const summary = params.runtime.budgetTracker.getSummary()
      finalizeParetoSelection(ctx, state, knownProperNouns)
      return tripCircuitBreaker(ctx, state, "阶段5：预算上限熔断", [
        `${summary.trippedReason ?? "已触发单章预算上限"}，停止后续自动返修迭代并保留当前最佳已审草稿。`,
      ])
    }
    const cbHandoff = await evaluateRepairCircuitBreakers(ctx, state)
    if (cbHandoff) return cbHandoff
    const stepMeta = await generateAndSelectRevision(ctx, state, knownProperNouns)
    if (stepMeta.skipStage55Recheck) continue
    const recheck = await recheckAfterRevisionAndGuard(ctx, state, stepMeta, plateauCharacterNames)
    if (recheck.handoff) return recheck.handoff
    if (recheck.shouldBreak) break
  }

  finalizeParetoSelection(ctx, state, knownProperNouns)
  if (params.runtime.budgetTracker?.isExceeded()) {
    const summary = params.runtime.budgetTracker.getSummary()
    callbacks.onThinking?.(formatStageThinking(
      "阶段5.7：预算上限熔断",
      `${summary.trippedReason ?? "已触发单章预算上限"}，已跳过可选文学抛光与 L9 自动抬分并保留当前最佳已审草稿。`,
    ))
  } else {
    await runTrackBLiteraryPolish(ctx, state, knownProperNouns, plateauCharacterNames)
  }

  return buildReviewAndRepairResult(state)
}
