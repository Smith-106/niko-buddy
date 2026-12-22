import type { LlmConfig, NovelConfig } from "@/types/app-config"
import { isRequestCancelledError, type RequestOverrides, type StreamCallbacks } from "@/lib/llm-client"
import {
  LlmRequestTraceCollector,
  buildLlmRequestCacheTrace,
  summarizeLlmSessionCacheTelemetry,
  type LlmRequestTraceStatus,
  type LlmSessionCacheTelemetry,
} from "@/lib/llm-request-trace"
import { logger, toErrorMessage } from "@/lib/utils"
import type { ContextPack } from "../context/context-engine"
import type { ChapterStyleDriftReport } from "../de-ai/style-drift-guard"
import type { FingerprintDriftGateResult } from "../adversarial/author-fingerprint"
import type { ProperNounInvarianceResult } from "../de-ai/mechanical-slop-detector"
import { isReviewParseError, type NovelReviewResult } from "../review/review-adapter"
import type { DimensionReviewResult, SixReviewDimensionKey } from "../review/dimension-review-adapter"
import { formatStageThinking } from "./chapter-utils"
import { updateNovelSessionStatus } from "../novel-session-status"
import { loadCharacterStates } from "../character/character-state"
import { isDefaultMissingFileError } from "../projection-store"
import {
  extractEmbeddedStateDeltaJson,
  runStateDeltaLightCheckOnDraft,
  markStateDegraded,
  resolveStateSettlement,
} from "../review/state-delta-light-check"
import type { PipelineTimingSummary } from "../pipeline/pipeline-concurrency"
import { buildDecisionGates, collectBlockingIssues } from "./deep-chapter-decision-gates"
import { runFullReviewWithSixDim } from "./deep-chapter-review"
import {
  USER_ABORT_MESSAGE,
  applyChapterContractCheck,
  createResumeCheckpoint,
} from "./deep-chapter-runtime-support"
import { assertNotAborted } from "./deep-chapter-utils"
import type {
  DeepChapterDecisionGates,
  DeepChapterGenerationCallbacks,
  DeepChapterGenerationDeps,
  DeepChapterGenerationInput,
  DeepChapterGenerationResult,
} from "./deep-chapter-types"
import type { TrackL9LiftReport } from "./deep-chapter-l9-lifter"

export interface Stage45OutcomeLike {
  currentContent: string
  reviewResults: NovelReviewResult[]
  revised: boolean
  decisionGates: DeepChapterDecisionGates
  retryCount: number
  manualHandoff: boolean
  manualReviewRequired: boolean
  dimensionResults?: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
  semanticallyReviewedContent?: string
  fingerprintDriftGate?: FingerprintDriftGateResult
  styleDriftReport?: ChapterStyleDriftReport
  properNounInvariance?: ProperNounInvarianceResult
  l9LiftReport?: TrackL9LiftReport
}

export interface Stage76State {
  deliveredContent: string
  finalDecisionGates: DeepChapterDecisionGates
  finalReviewResults: NovelReviewResult[]
  finalDimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> | undefined
  finalSemanticallyReviewedContent: string | undefined
}

let llmTraceRunSeq = 0

/** 生成单次深章生成流程的唯一 LLM 追踪运行 ID。 */
export function createLlmTraceRunId(chapterNumber?: number): string {
  llmTraceRunSeq += 1
  const suffix =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `deep-ch${chapterNumber ?? "?"}-${llmTraceRunSeq}-${suffix}`
}

interface StreamTraceMutableState {
  firstResponseAt: number | undefined
  inputTokens: number | undefined
  outputTokens: number | undefined
  cachedInputTokens: number | undefined
  cacheWriteInputTokens: number | undefined
  status: LlmRequestTraceStatus
}

function createWrappedStreamCallbacks(
  streamCallbacks: StreamCallbacks,
  traceState: StreamTraceMutableState,
): StreamCallbacks {
  return {
    ...streamCallbacks,
    onToken: (token) => {
      if (traceState.firstResponseAt === undefined) traceState.firstResponseAt = Date.now()
      streamCallbacks.onToken(token)
    },
    onReasoningToken: streamCallbacks.onReasoningToken
      ? (token) => {
          if (traceState.firstResponseAt === undefined) traceState.firstResponseAt = Date.now()
          streamCallbacks.onReasoningToken?.(token)
        }
      : undefined,
    onUsage: (usage) => {
      if (Number.isFinite(usage.input) && usage.input >= 0) {
        traceState.inputTokens = Math.max(traceState.inputTokens ?? 0, usage.input)
      }
      if (Number.isFinite(usage.output) && usage.output >= 0) {
        traceState.outputTokens = Math.max(traceState.outputTokens ?? 0, usage.output)
      }
      if (usage.cachedInput !== undefined && Number.isFinite(usage.cachedInput) && usage.cachedInput >= 0) {
        traceState.cachedInputTokens = Math.max(traceState.cachedInputTokens ?? 0, usage.cachedInput)
      }
      if (usage.cacheWriteInput !== undefined && Number.isFinite(usage.cacheWriteInput) && usage.cacheWriteInput >= 0) {
        traceState.cacheWriteInputTokens = Math.max(traceState.cacheWriteInputTokens ?? 0, usage.cacheWriteInput)
      }
      streamCallbacks.onUsage?.(usage)
    },
    onError: (err) => {
      traceState.status = isRequestCancelledError(err) ? "cancelled" : "error"
      streamCallbacks.onError(err)
    },
  }
}

function recordLocalFallbackTrace(
  localFallbackCollector: LlmRequestTraceCollector,
  config: LlmConfig,
  traceRunId: string | undefined,
  startedAt: number,
  traceState: StreamTraceMutableState,
): void {
  const hasUsage =
    traceState.inputTokens !== undefined
    || traceState.outputTokens !== undefined
    || traceState.cachedInputTokens !== undefined
    || traceState.cacheWriteInputTokens !== undefined
  if (!hasUsage) return
  try {
    localFallbackCollector.record(
      buildLlmRequestCacheTrace({
        config,
        ...(traceRunId ? { traceRunId } : {}),
        startedAt,
        finishedAt: Date.now(),
        ...(traceState.firstResponseAt !== undefined ? { firstResponseAt: traceState.firstResponseAt } : {}),
        usage: {
          ...(traceState.inputTokens !== undefined ? { inputTokens: traceState.inputTokens } : {}),
          ...(traceState.outputTokens !== undefined ? { outputTokens: traceState.outputTokens } : {}),
          ...(traceState.cachedInputTokens !== undefined ? { cachedInputTokens: traceState.cachedInputTokens } : {}),
          ...(traceState.cacheWriteInputTokens !== undefined
            ? { cacheWriteInputTokens: traceState.cacheWriteInputTokens }
            : {}),
        },
        status: traceState.status,
      }),
    )
  } catch (err) {
    logger.warn("deep-chapter-finalization", "append llm request cache trace failed (non-fatal)", { error: toErrorMessage(err) })
  }
}

/** 创建带请求缓存追踪拦截的依赖会话与汇总器。 */
export function createTrackedGenerationSession(
  deps: DeepChapterGenerationDeps,
  chapterNumber?: number,
): {
  llmTraceRunId: string
  trackedDeps: DeepChapterGenerationDeps
  collectRunLlmCacheTelemetry: () => LlmSessionCacheTelemetry | undefined
  unsubscribeLlmTrace: (() => void) | undefined
} {
  const snapFn = deps.getLlmRequestTraceSnapshot
  const llmTraceRunId = createLlmTraceRunId(chapterNumber)
  const subscribedCollector = new LlmRequestTraceCollector({ maxTraces: Number.POSITIVE_INFINITY })
  const localFallbackCollector = new LlmRequestTraceCollector({ maxTraces: Number.POSITIVE_INFINITY })
  let unsubscribeLlmTrace: (() => void) | undefined
  if (typeof deps.subscribeLlmRequestTrace === "function") {
    try {
      const maybeUnsub = deps.subscribeLlmRequestTrace((trace) => {
        if (trace.traceRunId === llmTraceRunId) {
          subscribedCollector.record(trace)
        }
      })
      if (typeof maybeUnsub === "function") {
        unsubscribeLlmTrace = maybeUnsub
      }
    } catch (err) {
      logger.warn("deep-chapter-finalization", "subscribeLlmRequestTrace failed (non-fatal)", { error: toErrorMessage(err) })
      unsubscribeLlmTrace = undefined
    }
  }
  const trackedDeps: DeepChapterGenerationDeps = {
    ...deps,
    streamChat: async (config, messages, streamCallbacks, chatSignal, requestOverrides) => {
      const startedAt = Date.now()
      const traceState: StreamTraceMutableState = {
        firstResponseAt: undefined,
        inputTokens: undefined,
        outputTokens: undefined,
        cachedInputTokens: undefined,
        cacheWriteInputTokens: undefined,
        status: "success",
      }
      const overridesWithTrace: RequestOverrides = requestOverrides?.traceRunId
        ? requestOverrides
        : { ...requestOverrides, traceRunId: llmTraceRunId }
      const wrappedCallbacks = createWrappedStreamCallbacks(streamCallbacks, traceState)
      try {
        await deps.streamChat(config, messages, wrappedCallbacks, chatSignal, overridesWithTrace)
      } catch (err) {
        traceState.status = err instanceof Error && isRequestCancelledError(err) ? "cancelled" : "error"
        throw err
      } finally {
        recordLocalFallbackTrace(
          localFallbackCollector,
          config,
          overridesWithTrace.traceRunId,
          startedAt,
          traceState,
        )
      }
    },
  }
  const collectRunLlmCacheTelemetry = (): LlmSessionCacheTelemetry | undefined => {
    const subscribedRequests = subscribedCollector.snapshot().requests
    // 生产主路径：优先独占采用按 llmTraceRunId 订阅到的完整 trace，不再与 localFallbackCollector 叠加，彻底杜绝双倍计数。
    if (subscribedRequests.length > 0) {
      return summarizeLlmSessionCacheTelemetry(subscribedRequests)
    }
    // 兼容分支（测试注入 getLlmRequestTraceSnapshot 且无订阅命中）：仅精确匹配 traceRunId === llmTraceRunId，禁用全局 32 环 slice 推测。
    const snapRequests =
      typeof snapFn === "function"
        ? snapFn().requests.filter((t) => t.traceRunId === llmTraceRunId)
        : []
    const localRequests = localFallbackCollector.snapshot().requests
    if (snapRequests.length > 0 && snapRequests.length >= localRequests.length) {
      return summarizeLlmSessionCacheTelemetry(snapRequests)
    }
    if (localRequests.length > 0) {
      return summarizeLlmSessionCacheTelemetry(localRequests)
    }
    return undefined
  }
  return { llmTraceRunId, trackedDeps, collectRunLlmCacheTelemetry, unsubscribeLlmTrace }
}

function rollbackStage76ToReviewed(
  stage45: Stage45OutcomeLike,
  mergedReviewResults: NovelReviewResult[],
): Stage76State {
  return {
    deliveredContent: stage45.currentContent,
    finalDecisionGates: stage45.decisionGates,
    finalReviewResults: mergedReviewResults,
    finalDimensionResults: stage45.dimensionResults,
    finalSemanticallyReviewedContent: stage45.semanticallyReviewedContent,
  }
}

function isCancellationError(err: unknown, signal?: AbortSignal): boolean {
  const isAbortError = typeof err === "object" && err !== null && (err as { name?: unknown }).name === "AbortError"
  return Boolean(
    signal?.aborted
    || isAbortError
    || (err instanceof Error && (err.message === USER_ABORT_MESSAGE || isRequestCancelledError(err))),
  )
}

export interface RunStage76Params {
  input: DeepChapterGenerationInput
  novelConfig: NovelConfig
  trackedDeps: DeepChapterGenerationDeps
  callbacks: DeepChapterGenerationCallbacks
  signal: AbortSignal | undefined
  contextPack: ContextPack
  effectiveGenre: string | undefined
  llmTraceRunId: string
  taskBrief: string
  draftContent: string
  stage45: Stage45OutcomeLike
  mergedReviewResults: NovelReviewResult[]
  thrilSoftGateReviewResults: NovelReviewResult[]
  deliveredContent: string
  partialReason: string | null
  recheckStateDelta: (content: string) => Promise<NovelReviewResult[]>
}

async function evaluateStage76PostReview(params: RunStage76Params): Promise<Stage76State> {
  const {
    input, novelConfig, trackedDeps, callbacks, signal, contextPack, effectiveGenre,
    llmTraceRunId, taskBrief, draftContent, stage45, mergedReviewResults,
    thrilSoftGateReviewResults, deliveredContent, recheckStateDelta,
  } = params
  const postStage = await runFullReviewWithSixDim(
    deliveredContent,
    input.chapterNumber,
    input.projectPath,
    trackedDeps,
    signal,
    contextPack,
    callbacks,
    effectiveGenre,
    { novelConfig, llmConfig: input.llmConfig, traceRunId: llmTraceRunId },
  )
  assertNotAborted(signal, USER_ABORT_MESSAGE)
  if (postStage.reviewParseFailed === true) {
    logger.warn("Deep Chapter", "Stage 7.6 final review parse failed; rolling back to stage 4-5 reviewed content")
    callbacks.onThinking?.(formatStageThinking(
      "阶段7.6：终稿复核回滚",
      "终稿复核输出不可解析，已自动回滚至阶段4-5已审查正文。",
    ))
    return rollbackStage76ToReviewed(stage45, mergedReviewResults)
  }
  const postSemanticCompleted = postStage.semanticReviewCompleted === true
  const postStateDelta = await recheckStateDelta(deliveredContent)
  const postReviewResults = [
    ...postStateDelta,
    ...applyChapterContractCheck(taskBrief, deliveredContent, postStage.reviewResults || []),
  ]
  const postDecisionGates = buildDecisionGates(
    postReviewResults,
    stage45.retryCount,
    undefined,
    effectiveGenre,
    postSemanticCompleted,
    { status: postStage.sixDimStatus, coreFailed: postStage.sixDimCoreFailed },
  )
  const postBlockingIssues = collectBlockingIssues(postDecisionGates)
  // R2-REV-001：collectBlockingIssues 强制执行 Consistency(P0) > Anti-AI(P1) > Quality(P2)
  // 仅 error 阻断语义，自动豁免纯 Quality warning 题材阈值升级（isNonBlockingQualityUpgrade），
  // 与 decideDraftAdoptionGate 保持同源语义，避免误回滚去 AI 味/标题成果。
  if (postBlockingIssues.length > 0) {
    logger.warn("Deep Chapter", "Stage 7.6 final review detected blocking issues; rolling back to stage 4-5 reviewed content", {
      blockingCount: postBlockingIssues.length,
      overall: postDecisionGates.overall,
    })
    callbacks.onThinking?.(formatStageThinking(
      "阶段7.6：终稿复核回滚",
      `阶段7修改引入 ${postBlockingIssues.length} 个阻断问题，已自动回滚至阶段4-5已审查正文。`,
    ))
    return rollbackStage76ToReviewed(stage45, mergedReviewResults)
  }
  if (!postSemanticCompleted && stage45.semanticallyReviewedContent === stage45.currentContent) {
    // R2-W09 防反降级回滚：阶段4-5原稿已完成语义一致性复核，但阶段7.6润色后复检未完成语义核验时，
    // 禁止用未经语义核验的润色稿覆盖已审原稿，强制回滚保留已审原稿与原门控。
    logger.warn("Deep Chapter", "Stage 7.6 final review did not complete semantic check; rolling back to stage 4-5 reviewed content")
    callbacks.onThinking?.(formatStageThinking(
      "阶段7.6：终稿复核回滚",
      "润色后语义复核未完成，已回滚保留原已审稿。",
    ))
    return rollbackStage76ToReviewed(stage45, mergedReviewResults)
  }
  const nextReviewResults = [...thrilSoftGateReviewResults, ...postReviewResults]
  const nextDimensionResults =
    Object.keys(postStage.dimensionResults).length > 0 ? postStage.dimensionResults : stage45.dimensionResults
  const nextSemanticallyReviewedContent = postSemanticCompleted ? deliveredContent : undefined
  await callbacks.onCheckpoint?.(createResumeCheckpoint(
    input,
    stage45.revised ? "after_revision" : "after_review",
    {
      taskBrief,
      draftContent,
      reviewResults: nextReviewResults,
      ...(nextDimensionResults && Object.keys(nextDimensionResults).length > 0
        ? { dimensionResults: nextDimensionResults }
        : {}),
      ...(stage45.revised ? { currentContent: deliveredContent, revisionReviewPending: false } : {}),
      decisionGates: postDecisionGates,
      retryCount: stage45.retryCount,
      ...(nextSemanticallyReviewedContent ? { semanticallyReviewedContent: nextSemanticallyReviewedContent } : {}),
    },
  ))
  callbacks.onThinking?.(formatStageThinking(
    "阶段7.6：终稿一致性复核通过",
    postSemanticCompleted
      ? "终稿复核未发现阻断问题，最终正文已通过完整语义审查。"
      : "终稿复核未发现阻断问题，但未完成全量语义审查回调（按 fail-closed 不签发 finalConsistencyReviewed）。",
  ))
  return {
    deliveredContent,
    finalDecisionGates: postDecisionGates,
    finalReviewResults: nextReviewResults,
    finalDimensionResults: nextDimensionResults,
    finalSemanticallyReviewedContent: nextSemanticallyReviewedContent,
  }
}

/** W1-02 / N-2v2 阶段7.6：当阶段7润色/规范化/标题处理改动已审正文时执行终稿一致性复核，异常或阻断时回滚。 */
export async function runStage76FinalConsistencyReview(params: RunStage76Params): Promise<Stage76State> {
  const { novelConfig, stage45, mergedReviewResults, deliveredContent, partialReason, signal, callbacks } = params
  const fallbackState: Stage76State = {
    deliveredContent,
    finalDecisionGates: stage45.decisionGates,
    finalReviewResults: mergedReviewResults,
    finalDimensionResults: stage45.dimensionResults,
    finalSemanticallyReviewedContent: stage45.semanticallyReviewedContent,
  }
  if (
    !novelConfig.deepChapterReview
    || stage45.manualReviewRequired
    || stage45.semanticallyReviewedContent === undefined
    || stage45.semanticallyReviewedContent === deliveredContent
    || partialReason !== null
    || deliveredContent.trim().length === 0
  ) {
    return fallbackState
  }
  assertNotAborted(signal, USER_ABORT_MESSAGE)
  callbacks.onThinking?.(formatStageThinking(
    "阶段7.6：终稿一致性复核",
    "检测到阶段7润色/规范化/标题处理改动了正文，正在对最终交付稿执行一致性复核。",
  ))
  try {
    return await evaluateStage76PostReview(params)
  } catch (err) {
    if (isCancellationError(err, signal)) {
      throw err
    }
    logger.warn("Deep Chapter", "Stage 7.6 final review failed; rolling back to stage 4-5 reviewed content", {
      error: toErrorMessage(err),
      parseError: isReviewParseError(err),
    })
    callbacks.onThinking?.(formatStageThinking(
      "阶段7.6：终稿复核回滚",
      `终稿复核失败（${toErrorMessage(err)}），已自动回滚至阶段4-5已审查正文。`,
    ))
    return rollbackStage76ToReviewed(stage45, mergedReviewResults)
  }
}

async function runAvoidAiAuditAndPersist(
  projectPath: string,
  deliveredContent: string,
  callbacks: DeepChapterGenerationCallbacks,
): Promise<void> {
  // 54 号设计 ⑨: avoid-ai 审计 (51 type 目录吸收, 审计型只读)。
  // final 产出后跑声纹审计, 结果经 onThinking 提示 + 日志留痕;
  // Track B soft (english-heavy 引擎对中文网文仅参考), 不设产品硬门。
  try {
    const { analyzeAvoidAiPatterns, formatAvoidAiPatternsSummary } = await import("../de-ai/avoid-ai-patterns")
    const audit = analyzeAvoidAiPatterns(deliveredContent)
    callbacks.onThinking?.(formatStageThinking(
      "阶段6.5：avoid-ai 审计",
      formatAvoidAiPatternsSummary(audit),
    ))
    // 55 号设计 W2-4 (54⑨ 收尾) / N-5a: 审计摘要持久化 (additive-optional, 仅计数/类型枚举)。
    // 写入走 updateNovelSessionStatus 锁内原子事务（收进 session-status 锁避免锁外 RMW 覆写）；失败仅 warn 不阻塞。
    try {
      const issueTypes = [...new Set(audit.issues.map((i) => i.type))]
      const summary = {
        score: audit.score,
        label: audit.label,
        issueCount: audit.issues.length,
        issueTypes,
        updatedAt: new Date().toISOString(),
      }
      await updateNovelSessionStatus(projectPath, (status) => (
        status ? { ...status, avoid_ai_summary: summary } : null
      ))
    } catch (err) {
      callbacks.onThinking?.(formatStageThinking(
        "avoid-ai 审计持久化",
        `摘要写入跳过 (非致命): ${toErrorMessage(err)}`,
      ))
    }
  } catch (err) {
    callbacks.onThinking?.(formatStageThinking(
      "avoid-ai 审计",
      `审计跳过 (非致命): ${toErrorMessage(err)}`,
    ))
  }
}

async function runNumericConsistencyAudit(
  projectPath: string,
  chapterNumber: number | undefined,
  deliveredContent: string,
  callbacks: DeepChapterGenerationCallbacks,
): Promise<void> {
  // 55 号设计 W2-5 (B-01) + R2 + G4 共享读盘器：终稿全书数值一致性检查 (warn-only)。
  try {
    const { runNumericFactCheck } = await import("../canon/numeric-fact-checker")
    const { loadProjectChaptersForFactCheck } = await import("../review/fact-check-preflight")
    const chapters = await loadProjectChaptersForFactCheck(projectPath)
    if (chapters.length === 0) return

    // R2-W05：按目标 chapterNumber 精准定位替换（存在同号则替换，不存在则追加），
    // 再按 chapterNumber 升序排序，禁止盲目覆写 chapters[last]。
    const targetChapterNumber =
      chapterNumber !== undefined && Number.isSafeInteger(chapterNumber) && chapterNumber > 0
        ? chapterNumber
        : chapters[chapters.length - 1]!.chapter + 1
    const existingIdx = chapters.findIndex((item) => item.chapter === targetChapterNumber)
    if (existingIdx >= 0) {
      chapters[existingIdx] = { chapter: targetChapterNumber, text: deliveredContent }
    } else {
      chapters.push({ chapter: targetChapterNumber, text: deliveredContent })
      chapters.sort((a, b) => a.chapter - b.chapter)
    }
    const numericFindings = runNumericFactCheck(chapters)
    if (numericFindings.length > 0) {
      callbacks.onThinking?.(formatStageThinking(
        "阶段6.6：数值一致性检查",
        `发现 ${numericFindings.length} 处数值矛盾候选 (warn-only): ${numericFindings.map((f) => f.message).join(" | ")}`,
      ))
    }
  } catch (err) {
    logger.warn("DeepChapter", `Stage 6.6 numeric fact check failed (non-fatal): ${toErrorMessage(err)}`)
  }
}

/** 交付后只读审计：avoid-ai 声纹审计 + 全书数值一致性检查（均非致命）。 */
export async function runPostDeliveryAudits(
  projectPath: string,
  chapterNumber: number | undefined,
  deliveredContent: string,
  callbacks: DeepChapterGenerationCallbacks,
): Promise<void> {
  await runAvoidAiAuditAndPersist(projectPath, deliveredContent, callbacks)
  await runNumericConsistencyAudit(projectPath, chapterNumber, deliveredContent, callbacks)
}

function pickStage45DriftFields(
  stage45: Pick<DeepChapterGenerationResult, "fingerprintDriftGate" | "styleDriftReport" | "properNounInvariance">,
): Pick<DeepChapterGenerationResult, "fingerprintDriftGate" | "styleDriftReport" | "properNounInvariance"> {
  return {
    ...(stage45.fingerprintDriftGate ? { fingerprintDriftGate: stage45.fingerprintDriftGate } : {}),
    ...(stage45.styleDriftReport ? { styleDriftReport: stage45.styleDriftReport } : {}),
    ...(stage45.properNounInvariance ? { properNounInvariance: stage45.properNounInvariance } : {}),
  }
}

export interface BuildDeepChapterResultParams {
  finalContent: string
  taskBrief: string
  draftContent: string
  reviewResults: NovelReviewResult[]
  stage45: Stage45OutcomeLike
  decisionGates: DeepChapterDecisionGates
  manualReviewRequired: boolean
  partialReason: string | null
  contextPack: ContextPack
  llmCacheTelemetry: LlmSessionCacheTelemetry | undefined
  pipelineTimings: PipelineTimingSummary | undefined
  dimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> | undefined
  finalConsistencyReviewed?: boolean
}

/** 统一构造深章生成结果（含 manualHandoff 路径与常规交付路径）。 */
export function buildDeepChapterResult(params: BuildDeepChapterResultParams): DeepChapterGenerationResult {
  const {
    finalContent,
    taskBrief,
    draftContent,
    reviewResults,
    stage45,
    decisionGates,
    manualReviewRequired,
    partialReason,
    contextPack,
    llmCacheTelemetry,
    pipelineTimings,
    dimensionResults,
    finalConsistencyReviewed,
  } = params
  return {
    finalContent,
    taskBrief,
    draftContent,
    reviewResults,
    revised: stage45.revised,
    decisionGates,
    manualReviewRequired,
    retryCount: stage45.retryCount,
    partial: partialReason !== null,
    partialReason,
    contextUsage: contextPack.contextUsage,
    ...(llmCacheTelemetry ? { llmCacheTelemetry } : {}),
    ...(finalConsistencyReviewed ? { finalConsistencyReviewed: true } : {}),
    ...(dimensionResults && Object.keys(dimensionResults).length > 0
      ? { dimensionResults }
      : {}),
    ...(pipelineTimings ? { pipelineTimings } : {}),
    ...(stage45.l9LiftReport ? { l9LiftReport: stage45.l9LiftReport } : {}),
    ...pickStage45DriftFields(stage45),
  }
}

function buildDegradedSettlementReviewResult(
  chapter: number,
  reason: string,
  outcome: string,
): NovelReviewResult {
  // REPAIR 语义（resolveStateSettlement）：正文有效、不触发重写阻断，仅以 warning 提示人工核对状态台账；
  // 真正的状态矛盾（FAIL）已由 runStateDeltaLightCheckOnDraft 按 blocksTrackA 产出 error 阻断。
  return {
    severity: "warning",
    type: "consistency_mechanical",
    message: `StateDelta 重结算后仍处于降级态（degraded，需人工确认）：${reason}`,
    evidence: `state_delta_settlement:${outcome}:degraded`,
    relatedMemory: ".novel/character-states.json",
    suggestion: "请核对本章角色状态变更（境界/伤势/位置/道具）与历史状态台账是否一致。",
    continuityMeta: {
      subtype: "state_delta_settlement_degraded",
      ref: "state-delta:settlement",
      chapter,
    },
  }
}

function formatStateDeltaThinkingContent(
  effectiveSource: string,
  settlementLines: string[],
  effectiveIssues: readonly { severity: string; message: string }[],
  blocksTrackA: boolean,
): string {
  const sourceLabel = effectiveSource === "structured"
    ? "结构化 JSON"
    : effectiveSource === "heuristic"
      ? "启发式"
      : "跳过"
  const issuesText = effectiveIssues.length === 0
    ? "无状态告警。"
    : [
        `发现 ${effectiveIssues.length} 条状态提示（${blocksTrackA ? "可阻断 Track A" : "默认 warn-only"}）：`,
        ...effectiveIssues.slice(0, 8).map((i) => `- [${i.severity}] ${i.message}`),
        effectiveIssues.length > 8 ? `…另有 ${effectiveIssues.length - 8} 条` : "",
      ].filter(Boolean).join("\n")
  return [`抽取源：${sourceLabel}`, ...settlementLines, issuesText].join("\n")
}

interface StateDeltaSettlementPass {
  effectiveIssues: ReturnType<typeof runStateDeltaLightCheckOnDraft>["issues"]
  effectiveReviewResults: NovelReviewResult[]
  effectiveSource: ReturnType<typeof runStateDeltaLightCheckOnDraft>["source"]
  settlementLine: string
}

function runStateDeltaRepairPass(
  draftContent: string,
  characters: Parameters<typeof runStateDeltaLightCheckOnDraft>[1],
  chapter: number,
  blocksTrackA: boolean,
  structuredRaw: unknown,
  initial: ReturnType<typeof runStateDeltaLightCheckOnDraft>,
  initialSettlement: ReturnType<typeof resolveStateSettlement>,
): StateDeltaSettlementPass {
  const effectiveIssues = [...initial.issues]
  const effectiveReviewResults = [...initial.reviewResults]
  const effectiveSource = initial.source
  let settlement = initialSettlement

  if (initial.source === "structured") {
    // 绝不丢弃 structuredRaw 覆盖结构化检出结果；仅用启发式做交叉增补合并，保留全部既有 issues。
    const crossCheck = runStateDeltaLightCheckOnDraft(draftContent, characters, chapter, {
      blocksTrackA,
      structuredRaw: undefined,
    })
    const seen = new Set(effectiveIssues.map((i) => `${i.code}|${i.entity ?? ""}|${i.message}`))
    crossCheck.issues.forEach((issue, idx) => {
      const key = `${issue.code}|${issue.entity ?? ""}|${issue.message}`
      if (!seen.has(key)) {
        seen.add(key)
        effectiveIssues.push(issue)
        const mapped = crossCheck.reviewResults[idx]
        if (mapped) effectiveReviewResults.push(mapped)
      }
    })
    settlement = markStateDegraded(resolveStateSettlement(initial.delta, effectiveIssues, "structured"))
  } else if (effectiveIssues.length > 0) {
    // 纯启发式存在待确认 warn 级缺漏且无 structured delta，不重复空跑相同纯函数，直接诚实标记 degraded。
    settlement = markStateDegraded(initialSettlement)
  }

  if (settlement.degraded && (effectiveIssues.length > 0 || structuredRaw != null)) {
    effectiveReviewResults.push(
      buildDegradedSettlementReviewResult(chapter, settlement.reason, settlement.outcome),
    )
  }
  const settlementLine = settlement.outcome === "FAIL"
    ? "重结算后：FAIL（交叉核验检出状态阻断冲突）"
    : settlement.degraded
      ? `重结算后：${settlement.outcome}（degraded，需人工确认）`
      : "重结算后：REPAIR（启发式零异常，未检出状态冲突）"
  return {
    effectiveIssues,
    effectiveReviewResults,
    effectiveSource,
    settlementLine,
  }
}

/**
 * Quality Foundation v1: post-draft StateDelta light-check.
 * Loads character-states, structured/heuristic extract + pure check, returns NovelReviewResult[].
 * Failures → fail-closed error when stateDeltaBlocksTrackA=true (default true in DEFAULT_NOVEL_CONFIG).
 */
export async function runPostDraftStateDeltaLightCheck(
  projectPath: string,
  draftContent: string,
  chapterNumber: number | undefined,
  novelConfig: NovelConfig,
  callbacks: DeepChapterGenerationCallbacks,
): Promise<NovelReviewResult[]> {
  if (novelConfig.stateDeltaLightCheckEnabled === false) return []
  const blocksTrackA = novelConfig.stateDeltaBlocksTrackA === true
  try {
    const store = await loadCharacterStates(projectPath)
    const chapter = chapterNumber ?? 0
    const structuredRaw = extractEmbeddedStateDeltaJson(draftContent)
    const initial = runStateDeltaLightCheckOnDraft(
      draftContent,
      store.characters ?? [],
      chapter,
      { blocksTrackA, structuredRaw },
    )
    let effectiveIssues = initial.issues
    let effectiveReviewResults = [...initial.reviewResults]
    let effectiveSource = initial.source
    const hasBlockingError = effectiveReviewResults.some((r) => r.severity === "error")
    const settlement = resolveStateSettlement(initial.delta, effectiveIssues, effectiveSource)
    const settlementLines: string[] = [`结算三态：${settlement.outcome}（${settlement.reason}）`]
    if (settlement.outcome === "REPAIR" && !hasBlockingError) {
      const repaired = runStateDeltaRepairPass(
        draftContent,
        store.characters ?? [],
        chapter,
        blocksTrackA,
        structuredRaw,
        initial,
        settlement,
      )
      effectiveIssues = repaired.effectiveIssues
      effectiveReviewResults = repaired.effectiveReviewResults
      effectiveSource = repaired.effectiveSource
      settlementLines.push(repaired.settlementLine)
    } else if (settlement.outcome === "FAIL" || hasBlockingError) {
      settlementLines.push(`FAIL 阻断语义：${blocksTrackA ? "阻断 Track A" : "warn-only（未启用阻断）"}`)
    }
    if (effectiveIssues.length > 0 || effectiveSource !== "empty") {
      callbacks.onThinking?.(formatStageThinking(
        "阶段3.7：StateDelta 轻检",
        formatStateDeltaThinkingContent(effectiveSource, settlementLines, effectiveIssues, blocksTrackA),
      ))
    }
    return effectiveReviewResults
  } catch (error) {
    const detail = toErrorMessage(error)
    logger.warn("DeepChapter", "StateDelta light-check failed", { error: detail, blocksTrackA })
    if (blocksTrackA && !isDefaultMissingFileError(error)) {
      return [{
        severity: "error",
        type: "consistency_mechanical",
        message: `StateDelta 轻检执行失败（已按 Fail-Closed 阻断 Track A）：${detail}`,
        evidence: "state_delta_light_check_failed",
        relatedMemory: ".novel/character-states.json",
        suggestion: "请检查角色状态库或 StateDelta 输入完整性后重试。",
      }]
    }
    return []
  }
}
