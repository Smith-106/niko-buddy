/**
 * deep-chapter-review-repair-helpers.ts — 阶段4-5/5.7 审稿返修与抛光辅助实现
 *
 * 从 deep-chapter-review-repair.ts 拆分出阶段子过程与参数契约，使主入口函数保持在
 * 150 行阈值以内（A-22）。
 */
import { buildPoolBCacheKey } from "@/lib/prompt-cache-key"
import { isRequestCancelledError } from "@/lib/llm-client"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  evaluateFingerprintDriftGate,
  extractAuthorFingerprint,
  type FingerprintDriftGateResult,
} from "../adversarial/author-fingerprint"
import { triageInterventionScope, type ArbiterInterventionScope } from "../review/arbiter-triage"
import { detectRegression, scoreCandidate, type CandidateVersion } from "../kernel/candidate-selector"
import { createDefaultStructureThrilPacingPlan } from "./chapter-structure-plan"
import { formatStageThinking } from "./chapter-utils"
import { appendRewriteRateASample } from "../character/character-cognition"
import { loadCharacterStates } from "../character/character-state"
import { isDefaultMissingFileError } from "../projection-store"
import type { ContextPack } from "../context/context-engine"
import { partitionProperNounCharacters } from "../de-ai/de-ai-preserve-lock"
import { checkContinuityCritical } from "./deep-chapter-continuity"
import {
  buildDecisionGates,
  collectBlockingIssues,
  collectLiteraryPolishIssues,
  collectRepairIssues,
  emptyDecisionGates,
  partitionBlockingIssuesByScope,
  type DeepChapterDecisionGates,
} from "./deep-chapter-decision-gates"
import type {
  DeepChapterGenerationCallbacks,
  DeepChapterGenerationDeps,
  DeepChapterGenerationInput,
  DeepChapterGenerationResumeCheckpoint,
} from "./deep-chapter-generation"
import { buildDeepChapterRevisionPrompt, type ChapterLengthSpec } from "./deep-chapter-prompts"
import { runFullReviewWithSixDim } from "./deep-chapter-review"
import {
  EMOTION_CB_THRESHOLD,
  MAX_GATE_RETRY,
  USER_ABORT_MESSAGE,
  applyChapterContractCheck,
  collectModelText,
  createResumeCheckpoint,
  evaluateResidualPolicyForInput,
  hasCheckpointReview,
  hasCheckpointRevision,
  hasResidualOptIn,
  resolveStructurePlanForResidual,
} from "./deep-chapter-runtime-support"
import {
  assertNotAborted,
  countChapterChars,
  formatReviewIssueList,
  formatReviewThinking,
} from "./deep-chapter-utils"
import type { DimensionReviewResult, SixReviewDimensionKey } from "../review/dimension-review-adapter"
import { detectStage6MetaCommentaryLeak } from "../review/document-quality-gate"
import { checkEmotionCircuitBreaker, loadEmotionLedger } from "../planning/emotion-ledger"
import { parseLiteraryContractFromTaskBrief } from "../de-ai/literary-contract"
import {
  countEchoFamily,
  detectChorusSing,
  detectSilentStretch,
  verifyProperNounInvariance,
  type ProperNounInvarianceResult,
} from "../de-ai/mechanical-slop-detector"
import { getNovelRoleTemperature } from "../tools/model-resolver"
import { emitPipelineStageEvent } from "../pipeline/pipeline-event-recorder"
import { DEFAULT_PLATEAU_CONFIG, SlopHistoryTracker, recommendPostPlateauAction } from "../kernel/plateau-stop"
import { resolveReviewGateKey, type NovelReviewResult } from "../review/review-adapter"
import { evaluateRevisionVerdictGuard } from "../review/revision-verdict-guard"
import { buildStructureFirstRewriteConstraint } from "./structure-first-rewrite"
import { checkChapterStyleDrift, type ChapterStyleDriftReport } from "../de-ai/style-drift-guard"
import { buildThrillPacingRepairDirective } from "../planning/thrill-pacing-repair"
import {
  buildTrackBMultiObjectiveConstraint,
  createDefaultTrackBMultiObjectivePolicy,
  shouldAcceptTrackBPolishText,
  type TrackBMultiObjectivePolicy,
} from "../kernel/track-b-multi-objective"
import { checkVoiceprintConvergence } from "../character/voiceprint-alignment"
import type { VoiceprintBaselineResult } from "../character/voiceprint-baseline-resolver"
import type { WatchdogState } from "../kernel/watchdog"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import {
  evaluateRevisionTrajectory,
  recordParetoCandidate,
  selectParetoBestSnapshot,
  shouldRollbackOnBlockingIncrease,
  type ParetoRepairTracker,
} from "./deep-chapter-pareto-selector"

export interface ReviewAndRepairGenerationInput {
  input: DeepChapterGenerationInput
  novelConfig: NovelConfig
  writingConfig: LlmConfig
  contextPack: ContextPack
  draftContent: string
  resumeCheckpoint?: DeepChapterGenerationResumeCheckpoint
}

export interface ReviewAndRepairPromptBundle {
  outlinePrompt: string
  contextPrompt: string
  taskBrief: string
  lengthSpec: ChapterLengthSpec
  cachePrefix?: string
  canonPoolText?: string
}

export interface ReviewAndRepairRuntimeContext {
  deps: DeepChapterGenerationDeps
  signal?: AbortSignal
  notePartial: (reason: string) => void
  watchdog?: WatchdogState
  traceRunId?: string
}

export interface ReviewAndRepairStateDeltaOptions {
  initialResults?: NovelReviewResult[]
  recheck?: (content: string) => Promise<NovelReviewResult[]>
}

export interface RunReviewAndRepairParams {
  generation: ReviewAndRepairGenerationInput
  prompts: ReviewAndRepairPromptBundle
  runtime: ReviewAndRepairRuntimeContext
  callbacks: DeepChapterGenerationCallbacks
  stateDelta?: ReviewAndRepairStateDeltaOptions
}

/** 阶段4-5 审稿、返修与抛光产出（manualHandoff=true 时由编排器构造人工接管返回）。 */
export interface ReviewAndRepairResult {
  reviewResults: NovelReviewResult[]
  decisionGates: DeepChapterDecisionGates
  retryCount: number
  manualReviewRequired: boolean
  currentContent: string
  revised: boolean
  /** S1-C: 阶段5前置单轮机械重结算（resettle_only）已执行并刷新状态轻检/连续性结果。 */
  resettled?: boolean
  manualHandoff: boolean
  semanticallyReviewedContent?: string
  dimensionResults?: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
  repairScope?: ArbiterInterventionScope
  fingerprintDriftGate?: FingerprintDriftGateResult
  styleDriftReport?: ChapterStyleDriftReport
  properNounInvariance?: ProperNounInvarianceResult
}

export interface PostRewriteDriftBundle {
  fingerprintDriftGate: FingerprintDriftGateResult
  styleDriftReport: ChapterStyleDriftReport
  properNounInvariance: ProperNounInvarianceResult
}

export interface RevisionSnapshot {
  currentContent: string
  revised: boolean
  reviewResults: NovelReviewResult[]
  decisionGates: DeepChapterDecisionGates
  semanticallyReviewedContent: string | undefined
  prevCandidate: CandidateVersion | null
  latestDimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> | undefined
}

export interface ReviewRepairRuntimeState {
  reviewResults: NovelReviewResult[]
  decisionGates: DeepChapterDecisionGates
  retryCount: number
  manualReviewRequired: boolean
  reviewParseFailedFlag: boolean
  semanticallyReviewedContent: string | undefined
  latestDimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> | undefined
  currentContent: string
  revised: boolean
  resettled?: boolean
  lastRepairScope: ArbiterInterventionScope | undefined
  latestStyleDrift: PostRewriteDriftBundle | undefined
  blockingIssues: NovelReviewResult[]
  prevCandidate: CandidateVersion | null
  slopHistory: SlopHistoryTracker
  paretoTracker: ParetoRepairTracker
}

export interface ReviewRepairSharedContext {
  params: RunReviewAndRepairParams
  effectiveGenre: string | undefined
  polishConfig: LlmConfig
  writingTaskExtra: string
  chapterLiteraryContract: ReturnType<typeof parseLiteraryContractFromTaskBrief>
  initialStateDeltaResults: NovelReviewResult[]
  getRevisionOverride: () => Promise<string | undefined>
  getVoiceprintBaseline: () => Promise<VoiceprintBaselineResult>
}

function collectPlateauStructuralFlags(content: string, characterNames: readonly string[]): string[] {
  const flags: string[] = []
  try {
    const chorus = detectChorusSing(content)
    if (chorus.length > 0) {
      flags.push(`轮唱×${chorus.length}（第${chorus.map((c) => `${c.para}段${c.shouts}连`).join("、")}）`)
    }
    const quotes = content.match(/\u201c[^\u201d]{2,12}\u201d/g) ?? []
    const freq = new Map<string, number>()
    for (const q of quotes) freq.set(q, (freq.get(q) ?? 0) + 1)
    const echoFams = [...freq.entries()].filter(([, n]) => n >= 3).map(([q]) => q)
    const echo = countEchoFamily(content, echoFams)
    if (echo.length > 0) {
      flags.push(`复读家族×${echo.length}（${echo.map((e) => `${e.family}×${e.count}`).join("、")}）`)
    }
    const silent = detectSilentStretch(content, characterNames)
    if (silent.length > 0) {
      flags.push(`静默段×${silent.length}（第${silent.map((s) => `${s.fromPara}-${s.toPara}段`).join("、")}）`)
    }
  } catch (err) {
    logger.warn("DeepChapterReviewRepair", "collectPlateauStructuralFlags failed; degrading to empty flags", {
      error: toErrorMessage(err),
    })
    return []
  }
  return flags
}

function resolveStage5TriagePrompt(
  basePrompt: string,
  thrillPacing: string,
  issues: readonly NovelReviewResult[],
  currentContent: string,
): { scope: ArbiterInterventionScope; prompt: string; stageLabel: string } {
  const totalParagraphs = currentContent.split(/\n+/).filter((p) => p.trim().length > 0).length
  const triage = triageInterventionScope({ issues, totalParagraphs })
  if (triage.scope === "hot_fix" && triage.directive) {
    return {
      scope: "hot_fix",
      prompt: [basePrompt, triage.directive, thrillPacing].filter(Boolean).join("\n\n"),
      stageLabel: "阶段5：自动返修（局部热修 hot_fix）",
    }
  }
  return {
    scope: "revise",
    prompt: thrillPacing ? `${basePrompt}\n\n${thrillPacing}` : basePrompt,
    stageLabel: "阶段5：自动返修",
  }
}

export function evaluatePostRewriteStyleDrift(params: {
  baselineText?: string
  voiceprintBaseline?: VoiceprintBaselineResult
  beforeText: string
  afterText: string
  iteration: number
  callbacks: DeepChapterGenerationCallbacks
  knownNouns?: readonly string[]
  stageLabel?: string
}): PostRewriteDriftBundle {
  let fingerprintDriftGate: FingerprintDriftGateResult
  if (params.voiceprintBaseline?.coldStart) {
    const gap = params.voiceprintBaseline.coldStartGap
    params.callbacks.onThinking?.(formatStageThinking(
      "阶段5：声纹对齐检查",
      `coldStartGap (${gap?.ref ?? "voiceprint_baseline"}: ${gap?.reason ?? "cold_start_no_accepted_chapters"})：跳过跨章声纹比较（非阻断），仅执行同章文风漂移与专名守恒检查。`,
    ))
    fingerprintDriftGate = {
      passed: true, severity: "none", overallDrift: 0, driftedMetrics: [],
      summary: "冷启动无已定稿前章/风格样本，跳过跨章声纹漂移门控（非阻断）",
    }
  } else {
    const baseline = params.voiceprintBaseline?.baselineFingerprint
      ?? extractAuthorFingerprint(params.voiceprintBaseline?.baselineText ?? params.baselineText ?? "")
    const voiceprint = checkVoiceprintConvergence({
      baseline, beforeRewrite: params.beforeText, afterRewrite: params.afterText, iteration: params.iteration,
    })
    if (!voiceprint.converged) {
      params.callbacks.onThinking?.(formatStageThinking(
        "阶段5：声纹对齐检查",
        [
          `返修后声纹未收敛：风格漂移 ${voiceprint.driftVsBaseline.toFixed(3)}（默认阈值 0.3），改写偏差 ${voiceprint.driftVsBefore.toFixed(3)}。`,
          voiceprint.recommendation === "manual" ? "已达返修上限，建议人工复核声纹漂移。" : "继续返修以收敛声纹。",
        ].join("\n"),
      ))
    }
    fingerprintDriftGate = evaluateFingerprintDriftGate(baseline, params.afterText)
  }
  const styleDriftReport = checkChapterStyleDrift(params.beforeText, params.afterText)
  const properNounInvariance = verifyProperNounInvariance(params.beforeText, params.afterText, params.knownNouns ?? [])
  if (!fingerprintDriftGate.passed || styleDriftReport.drifted || !properNounInvariance.invariant) {
    const notes = [
      !fingerprintDriftGate.passed ? fingerprintDriftGate.summary : "",
      styleDriftReport.drifted ? styleDriftReport.summary : "",
      !properNounInvariance.invariant ? properNounInvariance.summary : "",
    ].filter(Boolean)
    params.callbacks.onThinking?.(formatStageThinking(params.stageLabel ?? "阶段5：声纹与文风漂移检查", notes.join("\n")))
  }
  return { fingerprintDriftGate, styleDriftReport, properNounInvariance }
}

export function buildManualHandoffResult(
  state: ReviewRepairRuntimeState,
  includeUndefinedSemantic = false,
): ReviewAndRepairResult {
  const {
    reviewResults, decisionGates, retryCount, currentContent, revised, resettled,
    latestDimensionResults, lastRepairScope, latestStyleDrift,
  } = state
  return {
    reviewResults, decisionGates, retryCount, manualReviewRequired: true, currentContent, revised, manualHandoff: true,
    ...(resettled ? { resettled: true } : {}),
    ...(includeUndefinedSemantic ? { semanticallyReviewedContent: undefined } : {}),
    ...(latestDimensionResults ? { dimensionResults: latestDimensionResults } : {}),
    ...(lastRepairScope ? { repairScope: lastRepairScope } : {}),
    ...(latestStyleDrift ? { fingerprintDriftGate: latestStyleDrift.fingerprintDriftGate, styleDriftReport: latestStyleDrift.styleDriftReport, properNounInvariance: latestStyleDrift.properNounInvariance } : {}),
  }
}

function mergeDimensionResultsIntoState(
  state: ReviewRepairRuntimeState,
  next?: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>,
): void {
  if (next && Object.keys(next).length > 0) {
    state.latestDimensionResults = next
  }
}

export async function loadCharacterProperNounContext(
  projectPath: string,
  chapterNumber: number | undefined,
  contextPack: ContextPack,
): Promise<{ plateauCharacterNames: string[]; knownProperNouns: string[] }> {
  let plateauCharacterNames: string[] = []
  let activeCharacterNames: string[] = []
  let deceasedCharacterNames: string[] = []
  let characterStatesUnreliable = false
  try {
    const charStore = await loadCharacterStates(projectPath)
    const chars = charStore.characters ?? []
    plateauCharacterNames = chars.map((c) => c.characterName).filter((n) => n.length > 0)
    ;({ activeNames: activeCharacterNames, deceasedNames: deceasedCharacterNames } =
      partitionProperNounCharacters(chars, chapterNumber))
  } catch (err) {
    if (!isDefaultMissingFileError(err)) {
      characterStatesUnreliable = true
      logger.error("DeepChapterReviewRepair", "loadCharacterProperNounContext failed (non-ENOENT); withholding unverified activeEntities from proper-noun lock", {
        projectPath,
        chapterNumber,
        error: toErrorMessage(err),
      })
    } else {
      logger.warn("DeepChapterReviewRepair", "loadCharacterProperNounContext missing character-states; degrading to activeEntities only", {
        projectPath,
        chapterNumber,
        error: toErrorMessage(err),
      })
    }
    plateauCharacterNames = []
  }
  const deceasedSet = new Set(deceasedCharacterNames)
  const entityNames = !characterStatesUnreliable && Array.isArray(contextPack.activeEntities)
    ? contextPack.activeEntities.map((e) => (e?.name ?? "").trim()).filter((n) => n.length > 0 && !deceasedSet.has(n))
    : []
  const knownProperNouns = [...new Set([...activeCharacterNames, ...entityNames].map((n) => n.trim()).filter((n) => n.length > 0))]
  return { plateauCharacterNames, knownProperNouns }
}

function recordStateAsParetoCandidate(
  state: ReviewRepairRuntimeState,
  id: string,
  label: string,
): void {
  const blockingCount = collectBlockingIssues(state.decisionGates).length
  const warningCount = state.reviewResults.filter((item) => item.severity === "warning").length
  recordParetoCandidate(state.paretoTracker, {
    id,
    label,
    round: state.retryCount,
    content: state.currentContent,
    revised: state.revised,
    reviewResults: [...state.reviewResults],
    decisionGates: state.decisionGates,
    dimensionResults: state.latestDimensionResults,
    semanticallyReviewedContent: state.semanticallyReviewedContent,
    blockingCount,
    warningCount,
    slopPenalty: scoreCandidate(state.currentContent),
  })
}

function restoreRevisionSnapshot(
  state: ReviewRepairRuntimeState,
  snap: RevisionSnapshot,
): void {
  state.currentContent = snap.currentContent
  state.revised = snap.revised
  state.reviewResults = snap.reviewResults
  state.decisionGates = snap.decisionGates
  state.semanticallyReviewedContent = snap.semanticallyReviewedContent
  state.prevCandidate = snap.prevCandidate
  state.latestDimensionResults = snap.latestDimensionResults
}

function buildReviewRuntimeConfig(
  novelConfig: NovelConfig,
  input: DeepChapterGenerationInput,
  traceRunId: string | undefined,
) {
  return {
    novelConfig,
    llmConfig: input.llmConfig,
    ...(traceRunId ? { traceRunId } : {}),
    ...(input.reviewCircuitBreaker ? { circuitBreaker: input.reviewCircuitBreaker } : {}),
  }
}

function shouldEarlyStopOnTrajectory(
  ctx: ReviewRepairSharedContext,
  state: ReviewRepairRuntimeState,
  plateauEligible: boolean,
): { stop: boolean; reason?: string } {
  const flag = ctx.params.generation.input.revisionPlateauEarlyStop
  if (plateauEligible && flag !== false) {
    return { stop: true, reason: "plateau" }
  }
  const trajectory = evaluateRevisionTrajectory(state.paretoTracker.trajectory)
  if (flag === true && trajectory.stopRecommended && trajectory.status !== "regression") {
    return { stop: true, reason: trajectory.reason }
  }
  return { stop: false }
}

/** 阶段5.8：若收集到 >=2 个满足硬约束的候选稿，则执行五维帕累托非支配择优并原子恢复快照。 */
export function finalizeParetoSelection(
  ctx: ReviewRepairSharedContext,
  state: ReviewRepairRuntimeState,
  knownProperNouns: readonly string[],
): void {
  if (state.manualReviewRequired) return
  const picked = selectParetoBestSnapshot({
    tracker: state.paretoTracker,
    baselineText: ctx.params.generation.draftContent,
    currentContent: state.currentContent,
    currentBlockingCount: collectBlockingIssues(state.decisionGates).length,
    protectedProperNouns: knownProperNouns,
  })
  if (!picked) return
  const snap = picked.snapshot
  state.currentContent = snap.content
  state.revised = snap.revised
  state.reviewResults = snap.reviewResults
  state.decisionGates = snap.decisionGates
  state.latestDimensionResults = snap.dimensionResults
  state.semanticallyReviewedContent = snap.semanticallyReviewedContent
  state.blockingIssues = collectBlockingIssues(state.decisionGates)
  ctx.params.callbacks.onThinking?.(formatStageThinking("阶段5.8：五维帕累托择优", picked.reason))
}

export async function runInitialStage4Review(
  ctx: ReviewRepairSharedContext,
  state: ReviewRepairRuntimeState,
): Promise<void> {
  const { generation, prompts, runtime, callbacks } = ctx.params
  const { input, novelConfig, contextPack, draftContent, resumeCheckpoint } = generation
  const { taskBrief } = prompts
  const { deps, signal, traceRunId } = runtime
  if (hasCheckpointReview(resumeCheckpoint) || hasCheckpointRevision(resumeCheckpoint)) return

  if (!novelConfig.deepChapterReview) {
    if (ctx.initialStateDeltaResults.length > 0) {
      state.reviewResults = [...ctx.initialStateDeltaResults]
      state.decisionGates = buildDecisionGates(state.reviewResults, state.retryCount, undefined, ctx.effectiveGenre, false)
    }
    callbacks.onThinking?.(formatStageThinking(
      "阶段4-5：已跳过审稿与返修",
      "已按设置关闭 AI 审稿，初稿将直接进入阶段6简单审查与去AI味。",
    ))
    return
  }

  callbacks.onThinking?.(formatStageThinking(
    "阶段4：AI审稿",
    "正在检查正文完整性、剧情连续性、是否被截断以及是否存在阻断问题。",
  ))
  const stage4 = await runFullReviewWithSixDim(
    draftContent, input.chapterNumber, input.projectPath, deps, signal, contextPack, callbacks, ctx.effectiveGenre,
    buildReviewRuntimeConfig(novelConfig, input, traceRunId),
  )
  const stage4ParseFailed = stage4.reviewParseFailed === true
  const stage4SemanticCompleted = !stage4ParseFailed && stage4.semanticReviewCompleted === true
  mergeDimensionResultsIntoState(state, stage4.dimensionResults)
  state.semanticallyReviewedContent = stage4SemanticCompleted ? draftContent : undefined
  state.reviewResults = [...ctx.initialStateDeltaResults, ...applyChapterContractCheck(taskBrief, draftContent, stage4.reviewResults)]
  state.reviewParseFailedFlag = state.reviewParseFailedFlag || stage4ParseFailed
  state.decisionGates = buildDecisionGates(
    state.reviewResults, state.retryCount, stage4ParseFailed ? true : undefined, ctx.effectiveGenre, stage4SemanticCompleted,
    { status: stage4.sixDimStatus, coreFailed: stage4.sixDimCoreFailed },
  )
  assertNotAborted(signal, USER_ABORT_MESSAGE)
  recordStateAsParetoCandidate(state, "draft", "初稿")
  callbacks.onThinking?.(formatReviewThinking(state.reviewResults))

  const totalFindings = state.reviewResults.length
  const errorFindings = state.reviewResults.filter((item) => item.severity === "error").length
  await appendRewriteRateASample(input.projectPath, {
    variant: novelConfig.sceneBreakdownEnabled ? "enabled" : "disabled",
    rewriteRate: totalFindings > 0 ? errorFindings / totalFindings : 0,
    chapterId: String(input.chapterNumber ?? ""),
    timestamp: new Date().toISOString(),
  })
  await callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_review", {
    taskBrief,
    draftContent,
    reviewResults: state.reviewResults,
    dimensionResults: stage4.dimensionResults,
    decisionGates: state.decisionGates,
    retryCount: state.retryCount,
    ...(stage4ParseFailed ? { manualReviewRequired: true } : {}),
    ...(state.semanticallyReviewedContent ? { semanticallyReviewedContent: state.semanticallyReviewedContent } : {}),
  }))
}

export async function runResumedStage55Review(
  ctx: ReviewRepairSharedContext,
  state: ReviewRepairRuntimeState,
): Promise<void> {
  const { generation, prompts, runtime, callbacks, stateDelta } = ctx.params
  const { input, novelConfig, contextPack, draftContent, resumeCheckpoint } = generation
  const { taskBrief } = prompts
  const { deps, signal, traceRunId } = runtime
  const recheckStateDelta = stateDelta?.recheck
  const needsRevisionReview = hasCheckpointRevision(resumeCheckpoint)
    && resumeCheckpoint.stage === "after_revision"
    && resumeCheckpoint.revisionReviewPending !== false
    && !(resumeCheckpoint.manualReviewRequired === true && resumeCheckpoint.decisionGates?.overall !== "pending")

  if (hasCheckpointReview(resumeCheckpoint) && !needsRevisionReview && state.decisionGates.overall === "pending") {
    const checkpointCurrentContent = hasCheckpointRevision(resumeCheckpoint) ? resumeCheckpoint.currentContent : draftContent
    const checkpointSemanticReviewed = !state.manualReviewRequired
      && typeof resumeCheckpoint.semanticallyReviewedContent === "string"
      && resumeCheckpoint.semanticallyReviewedContent === checkpointCurrentContent
    state.decisionGates = buildDecisionGates(state.reviewResults, state.retryCount, state.manualReviewRequired, ctx.effectiveGenre, checkpointSemanticReviewed)
  }

  if (hasCheckpointRevision(resumeCheckpoint)) {
    state.currentContent = resumeCheckpoint.currentContent
    state.revised = true
    if (novelConfig.deepChapterReview && needsRevisionReview) {
      callbacks.onThinking?.(formatStageThinking("阶段5.5：返修后复审", "正在恢复返修后的完整门控审查，确认上次中断前的返修结果。"))
      const stage55 = await runFullReviewWithSixDim(
        state.currentContent, input.chapterNumber, input.projectPath, deps, signal, contextPack, callbacks, ctx.effectiveGenre,
        buildReviewRuntimeConfig(novelConfig, input, traceRunId),
      )
      const stage55ParseFailed = stage55.reviewParseFailed === true
      const stage55SemanticCompleted = !stage55ParseFailed && stage55.semanticReviewCompleted === true
      mergeDimensionResultsIntoState(state, stage55.dimensionResults)
      state.semanticallyReviewedContent = stage55SemanticCompleted ? state.currentContent : undefined
      const stage55StateDelta = recheckStateDelta ? await recheckStateDelta(state.currentContent) : []
      state.reviewResults = [...stage55StateDelta, ...applyChapterContractCheck(taskBrief, state.currentContent, stage55.reviewResults)]
      state.reviewParseFailedFlag = state.reviewParseFailedFlag || stage55ParseFailed
      state.manualReviewRequired = stage55ParseFailed
      state.decisionGates = buildDecisionGates(
        state.reviewResults, state.retryCount, stage55ParseFailed ? true : false, ctx.effectiveGenre, stage55SemanticCompleted,
        { status: stage55.sixDimStatus, coreFailed: stage55.sixDimCoreFailed },
      )
      assertNotAborted(signal, USER_ABORT_MESSAGE)
      await callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_revision", {
        taskBrief,
        draftContent,
        reviewResults: state.reviewResults,
        dimensionResults: stage55.dimensionResults,
        currentContent: state.currentContent,
        revisionReviewPending: stage55ParseFailed,
        decisionGates: state.decisionGates,
        retryCount: state.retryCount,
        ...(stage55ParseFailed ? { manualReviewRequired: true } : {}),
        ...(state.semanticallyReviewedContent ? { semanticallyReviewedContent: state.semanticallyReviewedContent } : {}),
      }))
    }
  }

  if (
    hasCheckpointReview(resumeCheckpoint)
    && !needsRevisionReview
    && !state.manualReviewRequired
    && typeof resumeCheckpoint.semanticallyReviewedContent === "string"
    && resumeCheckpoint.semanticallyReviewedContent === state.currentContent
  ) {
    state.semanticallyReviewedContent = resumeCheckpoint.semanticallyReviewedContent
  }
}

async function tripCircuitBreaker(
  ctx: ReviewRepairSharedContext,
  state: ReviewRepairRuntimeState,
  title: string,
  bodyLines: string[],
): Promise<ReviewAndRepairResult> {
  const { generation, prompts, callbacks } = ctx.params
  const { input, draftContent } = generation
  const { taskBrief } = prompts
  const sixDimMeta = {
    status: state.decisionGates.six_dim_status,
    coreFailed: state.decisionGates.six_dim_core_failed,
  }
  state.manualReviewRequired = true
  state.decisionGates = buildDecisionGates(
    state.reviewResults,
    state.retryCount,
    true,
    ctx.effectiveGenre,
    state.semanticallyReviewedContent !== undefined,
    sixDimMeta,
  )
  callbacks.onThinking?.(formatStageThinking(title, bodyLines.join("\n")))
  const base = {
    taskBrief,
    draftContent,
    reviewResults: state.reviewResults,
    ...(state.latestDimensionResults ? { dimensionResults: state.latestDimensionResults } : {}),
    currentContent: state.currentContent,
    decisionGates: state.decisionGates,
    retryCount: state.retryCount,
    manualReviewRequired: true,
  }
  const checkpoint = state.revised
    ? createResumeCheckpoint(input, "after_revision", { ...base, revisionReviewPending: false })
    : createResumeCheckpoint(input, "after_review", base)
  await callbacks.onCheckpoint?.(checkpoint)
  return buildManualHandoffResult(state)
}

/**
 * S1-C: 有界单轮机械重结算（`audit-taxonomy.ts` `RepairScope === "resettle_only"`）。
 * 仅在 LLM 返修循环前最多执行一次，绝不修改 `state.currentContent`，仅刷新机械态结果并保留
 * 已有 LLM 语义 findings；若 P0 `resettle_only` 阻断仍未解除（或连续性机械 critical 触发），
 * 严格遵循 `Consistency(P0) > Anti-AI(P1)` 立即零重写转人工。
 */
export async function runResettleOnlyPhase(
  ctx: ReviewRepairSharedContext,
  state: ReviewRepairRuntimeState,
): Promise<ReviewAndRepairResult | null> {
  const initialP0Resettle = partitionBlockingIssuesByScope(state.decisionGates, ctx.effectiveGenre)
    .resettle
    .filter((item) => resolveReviewGateKey(item.type) === "consistency")
  if (initialP0Resettle.length === 0) return null

  const { generation, prompts, runtime, callbacks, stateDelta } = ctx.params
  const { input, draftContent } = generation
  const { taskBrief } = prompts
  const { signal } = runtime
  callbacks.onThinking?.(formatStageThinking("阶段5：机械重结算（resettle_only）", [
    `检测到 ${initialP0Resettle.length} 条 P0 resettle_only 阻断项，执行单轮有界机械重结算（不修改正文、零 LLM 重写）。`,
    "", formatReviewIssueList(initialP0Resettle),
  ].join("\n")))

  const recheckedStateDelta = stateDelta?.recheck ? await stateDelta.recheck(state.currentContent) : undefined
  const continuityCritical = await checkContinuityCritical(input.projectPath, input.chapterNumber, state.currentContent)
  assertNotAborted(signal, USER_ABORT_MESSAGE)

  const preservedFindings = recheckedStateDelta !== undefined
    ? state.reviewResults.filter((item) => item.type !== "state_delta_light_check")
    : [...state.reviewResults]
  const nextReviewResults: NovelReviewResult[] = [...(recheckedStateDelta ?? []), ...preservedFindings]
  if (
    continuityCritical.tripped
    && !nextReviewResults.some(
      (item) => item.type === "consistency_mechanical" && item.severity === "error" && item.message === continuityCritical.reason,
    )
  ) {
    nextReviewResults.push({
      severity: "error",
      type: "consistency_mechanical",
      message: continuityCritical.reason,
      evidence: continuityCritical.degraded ? "continuity_critical_degraded" : "continuity_critical_tripped",
      relatedMemory: "continuity-engine",
      suggestion: "请人工核对连续性机械关键阻断并修正状态或正文，避免自动重写加深不一致。",
    })
  }

  const sixDimMeta = { status: state.decisionGates.six_dim_status, coreFailed: state.decisionGates.six_dim_core_failed }
  state.resettled = true
  state.reviewResults = nextReviewResults
  state.decisionGates = buildDecisionGates(
    state.reviewResults, state.retryCount, state.manualReviewRequired ? true : undefined,
    ctx.effectiveGenre, state.semanticallyReviewedContent !== undefined, sixDimMeta,
  )
  state.blockingIssues = collectBlockingIssues(state.decisionGates)

  const remainingP0Resettle = partitionBlockingIssuesByScope(state.decisionGates, ctx.effectiveGenre)
    .resettle
    .filter((item) => resolveReviewGateKey(item.type) === "consistency")
  if (remainingP0Resettle.length > 0 || continuityCritical.tripped) {
    return tripCircuitBreaker(ctx, state, "阶段5：resettle_only 机械重结算未解除转人工", [
      ...(continuityCritical.tripped ? [continuityCritical.reason, ""] : []),
      "P0 一致性 resettle_only 阻断经单轮机械重结算仍未解除，遵循 Consistency(P0) > Anti-AI(P1) 立即转人工（零 LLM 正文重写）。",
      "", formatReviewIssueList(remainingP0Resettle.length > 0 ? remainingP0Resettle : state.blockingIssues),
    ])
  }

  callbacks.onThinking?.(formatStageThinking(
    "阶段5：机械重结算通过",
    state.blockingIssues.length === 0
      ? "单轮机械重结算已消除 P0 resettle_only 阻断项，未修改正文且跳过 LLM 自动返修。"
      : `单轮机械重结算已消除 P0 resettle_only 阻断项，剩余 ${state.blockingIssues.length} 条可重写阻断项进入常规返修循环。`,
  ))
  const ckptBase = {
    taskBrief, draftContent, reviewResults: state.reviewResults,
    ...(state.latestDimensionResults ? { dimensionResults: state.latestDimensionResults } : {}),
    decisionGates: state.decisionGates, retryCount: state.retryCount,
    ...(state.semanticallyReviewedContent ? { semanticallyReviewedContent: state.semanticallyReviewedContent } : {}),
  }
  await callbacks.onCheckpoint?.(
    state.revised
      ? createResumeCheckpoint(input, "after_revision", { ...ckptBase, currentContent: state.currentContent, revisionReviewPending: false })
      : createResumeCheckpoint(input, "after_review", ckptBase),
  )
  return null
}

export async function evaluateRepairCircuitBreakers(
  ctx: ReviewRepairSharedContext,
  state: ReviewRepairRuntimeState,
): Promise<ReviewAndRepairResult | null> {
  const { input } = ctx.params.generation
  if (state.retryCount > 0) {
    try {
      const emotionStore = await loadEmotionLedger(input.projectPath)
      const cb = checkEmotionCircuitBreaker(emotionStore, EMOTION_CB_THRESHOLD)
      if (cb.tripped) {
        return tripCircuitBreaker(ctx, state, "阶段5.5：情绪债务熔断转人工", [
          cb.reason, "", "角色情绪债务已达熔断阈值，继续自动返修将加深角色状态不一致，已转人工处理。", "",
          formatReviewIssueList(state.blockingIssues),
        ])
      }
    } catch (err) {
      const detail = toErrorMessage(err)
      if (!isDefaultMissingFileError(err)) {
        // DEF-031: emotion-ledger.json 损坏或不可读时按 Fail-Closed 触发熔断转人工，禁止放行返修。
        logger.error("emotion-ledger", "failed to load emotion ledger (fail-closed circuit breaker)", {
          projectPath: input.projectPath,
          error: detail,
        })
        return tripCircuitBreaker(ctx, state, "阶段5.5：情绪账本读取异常熔断转人工", [
          `情绪账本加载失败（${detail}），无法验证角色情绪债务熔断阈值，已按 Fail-Closed 转人工处理。`, "",
          formatReviewIssueList(state.blockingIssues),
        ])
      }
      logger.warn("emotion-ledger", "emotion ledger missing (ENOENT), continuing standard repair", {
        projectPath: input.projectPath,
        error: detail,
      })
    }
    const continuityCritical = await checkContinuityCritical(input.projectPath, input.chapterNumber, state.currentContent)
    if (continuityCritical.tripped) {
      logger.warn("continuity-engine", "critical continuity findings, manual handoff: " + continuityCritical.reason)
      return tripCircuitBreaker(ctx, state, "阶段5.5：连续性机械 critical 转人工", [
        continuityCritical.reason, "", "检测到确定性连续性机械 critical (死亡角色活跃态/伏笔逾期未回收), 继续 LLM 重写将加深不一致, 已转人工处理。", "",
        formatReviewIssueList(state.blockingIssues),
      ])
    }
  }
  if (state.retryCount >= MAX_GATE_RETRY) {
    return tripCircuitBreaker(ctx, state, "阶段5.5：转人工处理", [
      `阻断问题在 ${state.retryCount} 次自动返修后仍未解除，已转人工处理。`, "",
      formatReviewIssueList(state.blockingIssues), "",
      "当前草稿与 gate 结果将保留在运行态真源中，等待人工继续处理。",
    ])
  }
  return null
}

export async function generateAndSelectRevision(
  ctx: ReviewRepairSharedContext,
  state: ReviewRepairRuntimeState,
  knownProperNouns: readonly string[],
): Promise<{ revisionSnapshot: RevisionSnapshot; revisionAdopted: boolean; plateauEligible: boolean }> {
  const { generation, prompts, runtime, callbacks } = ctx.params
  const { input, draftContent } = generation
  const { outlinePrompt, contextPrompt, taskBrief, lengthSpec, cachePrefix, canonPoolText } = prompts
  const { deps, signal, notePartial, watchdog } = runtime
  const nextRetryCount = state.retryCount + 1
  const repairIssues = collectRepairIssues(state.decisionGates, ctx.effectiveGenre)
  const revisionIssues = [
    ...state.blockingIssues,
    ...repairIssues.filter((i) => state.blockingIssues.every((b) => b.message !== i.message)),
  ]
  const stage5ThrillPacing = buildThrillPacingRepairDirective({
    dimensionResults: state.latestDimensionResults,
    p0Blocked: state.decisionGates.consistency.status === "failed",
    literaryContract: ctx.chapterLiteraryContract,
  })
  const stage5BasePrompt = buildDeepChapterRevisionPrompt(
    outlinePrompt, contextPrompt, taskBrief, state.currentContent, revisionIssues,
    input.userRequest, input.chapterNumber, input.goldenThreeChapter, ctx.writingTaskExtra,
    input.novelConfig.autoGenerateChapterTitle, await ctx.getRevisionOverride(),
  )
  const stage5Triage = resolveStage5TriagePrompt(stage5BasePrompt, stage5ThrillPacing, revisionIssues, state.currentContent)
  state.lastRepairScope = stage5Triage.scope
  const revisedContent = await collectModelText(
    ctx.polishConfig, [{ role: "user", content: stage5Triage.prompt }], deps, signal,
    (partial) => callbacks.onThinking?.(formatStageThinking(stage5Triage.stageLabel, partial)),
    { max_tokens: lengthSpec.maxOutputTokens, temperature: getNovelRoleTemperature("polish"), promptCacheKey: buildPoolBCacheKey(input.projectPath), workspaceRole: "writing" },
    cachePrefix, notePartial, undefined, watchdog, canonPoolText,
  )
  assertNotAborted(signal, USER_ABORT_MESSAGE)
  await emitPipelineStageEvent({
    projectPath: input.projectPath, kind: "retry", actor: "reviser", chapterId: input.chapterNumber,
    modulePath: "src/lib/novel/chapter/deep-chapter-review-repair.ts", detail: `自动返修第 ${nextRetryCount} 次`,
    payload: { retryCount: nextRetryCount, blockingCount: state.blockingIssues.length },
  })
  callbacks.onThinking?.(formatStageThinking(stage5Triage.stageLabel, [
    `检测到 ${state.blockingIssues.length} 个阻断问题，已执行第 ${nextRetryCount} 次${state.lastRepairScope === "hot_fix" ? "局部热修 (hot_fix)" : "自动返修"}。`,
    "", formatReviewIssueList(state.blockingIssues), "", `返修后正文约 ${countChapterChars(revisedContent)} 字。`,
  ].join("\n")))

  const prevCandidate: CandidateVersion = state.prevCandidate ?? {
    content: state.currentContent,
    slopPenalty: scoreCandidate(state.currentContent),
    retryCount: state.retryCount,
  }
  state.prevCandidate = prevCandidate
  const revisionSnapshot: RevisionSnapshot = {
    currentContent: state.currentContent, revised: state.revised, reviewResults: state.reviewResults,
    decisionGates: state.decisionGates, semanticallyReviewedContent: state.semanticallyReviewedContent,
    prevCandidate: state.prevCandidate, latestDimensionResults: state.latestDimensionResults,
  }
  state.latestStyleDrift = evaluatePostRewriteStyleDrift({
    voiceprintBaseline: await ctx.getVoiceprintBaseline(), beforeText: state.currentContent, afterText: revisedContent,
    iteration: state.retryCount, callbacks, knownNouns: knownProperNouns,
  })
  const currCandidate: CandidateVersion = { content: revisedContent, slopPenalty: scoreCandidate(revisedContent), retryCount: nextRetryCount }
  const selection = detectRegression(prevCandidate, currCandidate)
  const revisionAdopted = !selection.regressed
  if (selection.regressed) {
    state.currentContent = selection.keep.content
    callbacks.onThinking?.(formatStageThinking("阶段5：返修退化回退", [selection.reason, "", "已回退前版草稿, retryCount 仍计数以防无限循环。"].join("\n")))
  } else {
    state.currentContent = revisedContent
    state.prevCandidate = currCandidate
  }
  state.revised = true
  state.slopHistory.push(scoreCandidate(revisedContent))
  const plateau = state.slopHistory.evaluate(DEFAULT_PLATEAU_CONFIG)
  const plateauEligible = plateau.plateau && state.retryCount < MAX_GATE_RETRY
  state.retryCount = nextRetryCount
  await callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_revision", {
    taskBrief, draftContent, reviewResults: [], currentContent: state.currentContent,
    revisionReviewPending: true, decisionGates: emptyDecisionGates(), retryCount: state.retryCount,
  }))
  return { revisionSnapshot, revisionAdopted, plateauEligible }
}

function logPlateauEarlyStop(
  callbacks: DeepChapterGenerationCallbacks,
  state: ReviewRepairRuntimeState,
  plateauCharacterNames: readonly string[],
): void {
  const structuralFlags = collectPlateauStructuralFlags(state.currentContent, plateauCharacterNames)
  const postAction = recommendPostPlateauAction(state.slopHistory.getHistory(), structuralFlags)
  if (postAction === "diagnose-structure") {
    callbacks.onThinking?.(formatStageThinking(
      "阶段5：返修平台期——建议转结构手术",
      [
        `连续 ${DEFAULT_PLATEAU_CONFIG.window} 轮返修 slop 分变化 < ${DEFAULT_PLATEAU_CONFIG.epsilon}，已进入平台期。`,
        `机械层检出结构信号：${structuralFlags.join("；")}。`,
        "建议停微改、转诊断驱动的结构手术（轮唱并段/复读台词动作化/静默段补在场锚，单轮≤3 处、可回滚），本轮仍接受当前稿。",
      ].join("\n"),
    ))
  } else {
    callbacks.onThinking?.(formatStageThinking(
      "阶段5：返修平台期提前停止",
      [
        `连续 ${DEFAULT_PLATEAU_CONFIG.window} 轮返修 slop 分变化 < ${DEFAULT_PLATEAU_CONFIG.epsilon}，已进入平台期，提前接受当前稿。`,
        "", formatReviewIssueList(state.blockingIssues),
      ].join("\n"),
    ))
  }
}

function applyRevisionRollbackGuard(
  state: ReviewRepairRuntimeState,
  snap: RevisionSnapshot,
  stage5SemanticCompleted: boolean,
  callbacks: DeepChapterGenerationCallbacks,
): boolean {
  const prevBlocking = collectBlockingIssues(snap.decisionGates).length
  const nextBlocking = collectBlockingIssues(state.decisionGates).length
  if (state.latestStyleDrift) {
    const guard = evaluateRevisionVerdictGuard(
      { gates: snap.decisionGates, blockingCount: prevBlocking, properNounInvariant: true, metaLeakDetected: detectStage6MetaCommentaryLeak(snap.currentContent).leaked },
      { gates: state.decisionGates, blockingCount: nextBlocking, properNounInvariant: state.latestStyleDrift.properNounInvariance.invariant, metaLeakDetected: detectStage6MetaCommentaryLeak(state.currentContent).leaked },
      { afterParseFailed: false, afterSemanticCompleted: stage5SemanticCompleted },
    )
    if (guard.worsened) {
      restoreRevisionSnapshot(state, snap)
      callbacks.onThinking?.(formatStageThinking("阶段5.5：返修裁决退化回退", `${guard.reason}（${guard.violatedTier ?? "P0"}），已回滚至修前版本并保留 retryCount=${state.retryCount}。`))
      return true
    }
  }
  if (shouldRollbackOnBlockingIncrease(prevBlocking, nextBlocking)) {
    restoreRevisionSnapshot(state, snap)
    callbacks.onThinking?.(formatStageThinking(
      "阶段5.5：返修阻塞数上升回退",
      `返修后阻塞问题数上升（${prevBlocking} -> ${nextBlocking}），已回滚至修前版本并保留 retryCount=${state.retryCount}。`,
    ))
    return true
  }
  return false
}

export async function recheckAfterRevisionAndGuard(
  ctx: ReviewRepairSharedContext,
  state: ReviewRepairRuntimeState,
  stepMeta: { revisionSnapshot: RevisionSnapshot; revisionAdopted: boolean; plateauEligible: boolean },
  plateauCharacterNames: readonly string[],
): Promise<{ handoff?: ReviewAndRepairResult; shouldBreak: boolean }> {
  const { generation, prompts, runtime, callbacks, stateDelta } = ctx.params
  const { input, novelConfig, contextPack, draftContent } = generation
  const { taskBrief } = prompts
  const { deps, signal, traceRunId } = runtime
  const recheckStateDelta = stateDelta?.recheck
  callbacks.onThinking?.(formatStageThinking("阶段5.5：返修后复审", "正在对返修后的正文重新运行完整门控审查，确认阻断问题是否已经解除。"))
  const stage5 = await runFullReviewWithSixDim(
    state.currentContent, input.chapterNumber, input.projectPath, deps, signal, contextPack, callbacks, ctx.effectiveGenre,
    buildReviewRuntimeConfig(novelConfig, input, traceRunId),
  )
  mergeDimensionResultsIntoState(state, stage5.dimensionResults)
  const stage5StateDelta = recheckStateDelta ? await recheckStateDelta(state.currentContent) : []
  state.reviewResults = [...stage5StateDelta, ...applyChapterContractCheck(taskBrief, state.currentContent, stage5.reviewResults)]
  assertNotAborted(signal, USER_ABORT_MESSAGE)

  if (stage5.reviewParseFailed === true) {
    state.semanticallyReviewedContent = undefined
    state.manualReviewRequired = true
    state.decisionGates = buildDecisionGates(state.reviewResults, state.retryCount, true, ctx.effectiveGenre, false)
    callbacks.onThinking?.(formatStageThinking("阶段5.5：返修复审解析失败转人工", "返修后复审输出不可解析，禁止自动放行并转人工处理。"))
    await callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_revision", {
      taskBrief, draftContent, reviewResults: state.reviewResults, dimensionResults: stage5.dimensionResults,
      currentContent: state.currentContent, revisionReviewPending: true, decisionGates: state.decisionGates,
      retryCount: state.retryCount, manualReviewRequired: true,
    }))
    return { handoff: buildManualHandoffResult(state, true), shouldBreak: false }
  }

  const stage5SemanticCompleted = stage5.semanticReviewCompleted === true
  state.semanticallyReviewedContent = stage5SemanticCompleted ? state.currentContent : undefined
  state.decisionGates = buildDecisionGates(
    state.reviewResults, state.retryCount, undefined, ctx.effectiveGenre, stage5SemanticCompleted,
    { status: stage5.sixDimStatus, coreFailed: stage5.sixDimCoreFailed },
  )
  const verdictRolledBack = stepMeta.revisionAdopted
    ? applyRevisionRollbackGuard(state, stepMeta.revisionSnapshot, stage5SemanticCompleted, callbacks)
    : false
  state.blockingIssues = collectBlockingIssues(state.decisionGates)
  recordStateAsParetoCandidate(state, `rev-${state.retryCount}`, `返修轮${state.retryCount}`)
  await callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_revision", {
    taskBrief, draftContent, reviewResults: state.reviewResults,
    dimensionResults: verdictRolledBack ? state.latestDimensionResults : (state.latestDimensionResults ?? stage5.dimensionResults),
    currentContent: state.currentContent, revisionReviewPending: false, decisionGates: state.decisionGates,
    retryCount: state.retryCount,
    ...(state.semanticallyReviewedContent ? { semanticallyReviewedContent: state.semanticallyReviewedContent } : {}),
  }))

  const trajectoryDecision = shouldEarlyStopOnTrajectory(ctx, state, stepMeta.plateauEligible)
  if (trajectoryDecision.stop && state.blockingIssues.length === 0) {
    logPlateauEarlyStop(callbacks, state, plateauCharacterNames)
    return { shouldBreak: true }
  }
  callbacks.onThinking?.(formatStageThinking(
    "阶段5.5：返修后复审",
    state.blockingIssues.length === 0
      ? "返修后复审未发现新的阻断问题，进入阶段6。"
      : [`返修后复审仍发现 ${state.blockingIssues.length} 个阻断问题。`, "", formatReviewIssueList(state.blockingIssues), "", `当前自动返修次数：${state.retryCount}/${MAX_GATE_RETRY}。`].join("\n"),
  ))
  return { shouldBreak: false }
}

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
