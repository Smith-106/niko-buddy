/**
 * deep-chapter-track-b-polish.ts — 阶段5.7 Track B 可选文学抛光与多目标护栏回滚
 *
 * 从 deep-chapter-review-repair-helpers.ts 拆出以保持 helpers 模块低于 1200 行阈值（C-02）。
 */
import { buildPoolBCacheKey } from "@/lib/prompt-cache-key"
import { isRequestCancelledError } from "@/lib/llm-client"
import { logger, toErrorMessage } from "@/lib/utils"
import { scoreCandidate } from "../kernel/candidate-selector"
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
  USER_ABORT_MESSAGE,
  applyChapterContractCheck,
  collectModelText,
  createResumeCheckpoint,
  evaluateResidualPolicyForInput,
  hasResidualOptIn,
  resolveStructurePlanForResidual,
} from "./deep-chapter-runtime-support"
import {
  assertNotAborted,
  formatReviewIssueList,
} from "./deep-chapter-utils"
import { getNovelRoleTemperature } from "../tools/model-resolver"
import { buildStructureFirstRewriteConstraint } from "./structure-first-rewrite"
import { buildThrillPacingRepairDirective } from "../planning/thrill-pacing-repair"
import {
  buildTrackBMultiObjectiveConstraint,
  createDefaultTrackBMultiObjectivePolicy,
  shouldAcceptTrackBPolishText,
  type TrackBMultiObjectivePolicy,
} from "../kernel/track-b-multi-objective"
import {
  evaluatePostRewriteStyleDrift,
  mergeDimensionResultsIntoState,
  type ReviewRepairRuntimeState,
  type ReviewRepairSharedContext,
} from "./deep-chapter-review-repair-helpers"

async function applyTrackBPolishCandidate(
  ctx: ReviewRepairSharedContext,
  state: ReviewRepairRuntimeState,
  polishedContent: string,
  trackBPolicy: TrackBMultiObjectivePolicy,
  knownProperNouns: readonly string[],
): Promise<void> {
  const { generation, prompts, runtime, callbacks, stateDelta } = ctx.params
  const { input, novelConfig, contextPack, draftContent } = generation
  const { taskBrief } = prompts
  const { deps, signal, traceRunId } = runtime
  const recheckStateDelta = stateDelta?.recheck
  const guard = shouldAcceptTrackBPolishText({
    beforeText: state.currentContent, afterText: polishedContent,
    beforeSlop: scoreCandidate(state.currentContent), afterSlop: scoreCandidate(polishedContent), policy: trackBPolicy,
  })
  if (!guard.accept) {
    callbacks.onThinking?.(formatStageThinking("阶段5.7：文学抛光回退", `多目标护栏拒绝：${guard.reason}${guard.fix1Violation ? "（FIX-1）" : ""}。已回退门控绿稿。`))
    return
  }

  const snapshot = {
    currentContent: state.currentContent, revised: state.revised, reviewResults: state.reviewResults,
    decisionGates: state.decisionGates, semanticallyReviewedContent: state.semanticallyReviewedContent,
  }
  const rollbackPolish = (reason: string) => {
    state.currentContent = snapshot.currentContent
    state.revised = snapshot.revised
    state.reviewResults = snapshot.reviewResults
    state.decisionGates = snapshot.decisionGates
    state.semanticallyReviewedContent = snapshot.semanticallyReviewedContent
    callbacks.onThinking?.(formatStageThinking("阶段5.7：文学抛光回退", `${reason}。已完整回滚至门控绿稿。`))
  }
  try {
    const stage57 = await runFullReviewWithSixDim(
      polishedContent, input.chapterNumber, input.projectPath, deps, signal, contextPack, callbacks, ctx.effectiveGenre,
      { novelConfig, llmConfig: input.llmConfig, ...(traceRunId ? { traceRunId } : {}) },
    )
    assertNotAborted(signal, USER_ABORT_MESSAGE)
    const prePolishSemanticallyReviewed =
      snapshot.semanticallyReviewedContent !== undefined && snapshot.semanticallyReviewedContent === snapshot.currentContent
    if (stage57.reviewParseFailed === true) {
      rollbackPolish("抛光后复审输出不可解析（reviewParseFailed）")
      return
    }
    const stage57SemanticCompleted = stage57.semanticReviewCompleted === true
    const stage57StateDelta = recheckStateDelta ? await recheckStateDelta(polishedContent) : []
    const nextReviewResults = [...stage57StateDelta, ...applyChapterContractCheck(taskBrief, polishedContent, stage57.reviewResults)]
    const nextDecisionGates = buildDecisionGates(
      nextReviewResults, state.retryCount, undefined, ctx.effectiveGenre, stage57SemanticCompleted,
      { status: stage57.sixDimStatus, coreFailed: stage57.sixDimCoreFailed },
    )
    const nextBlockingIssues = collectBlockingIssues(nextDecisionGates)
    if (nextBlockingIssues.length > 0) {
      rollbackPolish(`抛光引入 ${nextBlockingIssues.length} 个阻断问题`)
      return
    }
    if (prePolishSemanticallyReviewed && !stage57SemanticCompleted) {
      logger.warn("Deep Chapter", "Stage 5.7 polish re-review did not complete semantic check; rolling back to pre-polish reviewed content")
      rollbackPolish("润色后语义复核未完成，已回滚保留原已审稿")
      return
    }
    state.currentContent = polishedContent
    state.revised = true
    state.reviewResults = nextReviewResults
    state.decisionGates = nextDecisionGates
    mergeDimensionResultsIntoState(state, stage57.dimensionResults)
    state.semanticallyReviewedContent = stage57SemanticCompleted ? state.currentContent : undefined
    state.latestStyleDrift = evaluatePostRewriteStyleDrift({
      voiceprintBaseline: await ctx.getVoiceprintBaseline(), beforeText: snapshot.currentContent, afterText: polishedContent,
      iteration: state.retryCount, callbacks, knownNouns: knownProperNouns, stageLabel: "阶段5.7：声纹与文风漂移检查",
    })
    callbacks.onThinking?.(formatStageThinking("阶段5.7：Track B 多目标通过", guard.reason))
    await callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_revision", {
      taskBrief, draftContent, reviewResults: state.reviewResults,
      dimensionResults: state.latestDimensionResults ?? stage57.dimensionResults,
      currentContent: state.currentContent, revisionReviewPending: false, decisionGates: state.decisionGates,
      retryCount: state.retryCount,
      ...(state.semanticallyReviewedContent ? { semanticallyReviewedContent: state.semanticallyReviewedContent } : {}),
    }))
  } catch (err) {
    const isAbortError = typeof err === "object" && err !== null && (err as { name?: unknown }).name === "AbortError"
    if (signal?.aborted || isAbortError || (err instanceof Error && (err.message === USER_ABORT_MESSAGE || isRequestCancelledError(err)))) {
      throw err
    }
    logger.warn("Deep Chapter", "Stage 5.7 polish re-review failed; rolling back to pre-polish gated draft", { error: toErrorMessage(err) })
    rollbackPolish(`抛光后复审异常（${toErrorMessage(err)}）`)
  }
}

export async function runTrackBLiteraryPolish(
  ctx: ReviewRepairSharedContext,
  state: ReviewRepairRuntimeState,
  knownProperNouns: readonly string[],
): Promise<void> {
  const { generation, prompts, runtime, callbacks } = ctx.params
  const { input, novelConfig } = generation
  const { outlinePrompt, contextPrompt, taskBrief, lengthSpec, cachePrefix, canonPoolText } = prompts
  const { deps, signal, notePartial, watchdog } = runtime
  const residualOptIn = hasResidualOptIn(input)
  if (!novelConfig.deepChapterReview || (!novelConfig.literaryPolishAfterGate && !residualOptIn) || state.manualReviewRequired || collectBlockingIssues(state.decisionGates).length > 0) {
    return
  }
  const literaryIssues = collectLiteraryPolishIssues(state.decisionGates)
  if (literaryIssues.length === 0 && !residualOptIn) return

  callbacks.onThinking?.(formatStageThinking(
    residualOptIn && literaryIssues.length === 0 ? "阶段5.7：Residual structure 抛光" : "阶段5.7：Track B 文学抛光",
    residualOptIn && literaryIssues.length === 0
      ? ["门控已绿；residual campaign opt-in：至多 1 次 structure_thril_pacing 抛光（不挡交付；productHardGate=false）。", `residualOverallMedian=${input.residualOverallMedian ?? "n/a"} mode=${input.residualRewriteMode ?? "structure_thril_pacing"}`].join("\n")
      : [`门控已绿；对 ${literaryIssues.length} 条 thril/节奏/追读相关提示做至多 1 次可选抛光（不挡交付）。`, residualOptIn ? "（同时启用 residual structure-first 约束）" : "", "", formatReviewIssueList(literaryIssues)].filter(Boolean).join("\n"),
  ))
  const trackBPolicy = createDefaultTrackBMultiObjectivePolicy()
  const trackBConstraint = buildTrackBMultiObjectiveConstraint(trackBPolicy)
  let residualConstraint = ""
  if (residualOptIn) {
    const residualDecision = evaluateResidualPolicyForInput(input)
    const residualPlanForPolish = resolveStructurePlanForResidual(input)
      ?? (residualDecision ? createDefaultStructureThrilPacingPlan(input.chapterNumber) : undefined)
    residualConstraint = buildStructureFirstRewriteConstraint(residualPlanForPolish ?? null, residualDecision)
  }
  const stage57ThrillPacing = buildThrillPacingRepairDirective({
    dimensionResults: state.latestDimensionResults, p0Blocked: false, literaryContract: ctx.chapterLiteraryContract,
  })
  const stage57Prompt = buildDeepChapterRevisionPrompt(
    outlinePrompt, contextPrompt, taskBrief, state.currentContent, literaryIssues,
    input.userRequest, input.chapterNumber, input.goldenThreeChapter, undefined,
    input.novelConfig.autoGenerateChapterTitle, await ctx.getRevisionOverride(),
  ) + trackBConstraint + residualConstraint + ctx.writingTaskExtra
  const polishedContent = await collectModelText(
    ctx.polishConfig, [{ role: "user", content: stage57ThrillPacing ? `${stage57Prompt}\n\n${stage57ThrillPacing}` : stage57Prompt }],
    deps, signal, (partial) => callbacks.onThinking?.(formatStageThinking("阶段5.7：Track B 文学抛光", partial)),
    { max_tokens: lengthSpec.maxOutputTokens, temperature: getNovelRoleTemperature("polish"), promptCacheKey: buildPoolBCacheKey(input.projectPath), workspaceRole: "writing" },
    cachePrefix, notePartial, undefined, watchdog, canonPoolText,
  )
  assertNotAborted(signal, USER_ABORT_MESSAGE)
  if (!polishedContent.trim()) return

  await applyTrackBPolishCandidate(ctx, state, polishedContent, trackBPolicy, knownProperNouns)
}
