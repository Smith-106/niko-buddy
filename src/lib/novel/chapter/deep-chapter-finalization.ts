import type { LlmConfig, NovelConfig } from "@/types/app-config"
import { isRequestCancelledError, type ChatMessage, type RequestOverrides, type StreamCallbacks } from "@/lib/llm-client"
import fastDiff from "fast-diff"
import { computeMyersDiff } from "@/lib/myers-diff"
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
import { verifyProperNounInvariance, type ProperNounInvarianceResult } from "../de-ai/mechanical-slop-detector"
import { checkSemanticPreservation } from "../de-ai/de-ai-semantic-preservation"
import {
  detectGarbledTextFault,
  detectStage6MetaCommentaryLeak,
  runDocumentQualityGate,
} from "../review/document-quality-gate"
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
import {
  ChapterBudgetTracker,
  DEFAULT_CHAPTER_BUDGET_LIMITS,
  type ChapterBudgetLimits,
  type ChapterBudgetSummary,
} from "./chapter-budget-guard"
import { buildDecisionGates, collectBlockingIssues } from "./deep-chapter-decision-gates"
import { runFullReviewWithSixDim } from "./deep-chapter-review"
import { loadCharacterProperNounContextDetailed } from "./deep-chapter-review-repair-helpers"
import {
  USER_ABORT_MESSAGE,
  applyChapterContractCheck,
  createResumeCheckpoint,
} from "./deep-chapter-runtime-support"
import { assertNotAborted, isStateDeltaLightCheckFinding } from "./deep-chapter-utils"
import type {
  DeepChapterDecisionGates,
  DeepChapterGenerationCallbacks,
  DeepChapterGenerationDeps,
  DeepChapterGenerationInput,
  DeepChapterGenerationResult,
} from "./deep-chapter-types"
import type { TrackL9LiftReport } from "./deep-chapter-l9-lifter"
import { runPostDraftLightCheckHook, type PostDraftHookWorkflowConfig } from "./deep-chapter-finalization-hooks"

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
  outputChars: number
  status: LlmRequestTraceStatus
}

function measureChatMessagesChars(messages: readonly ChatMessage[]): number {
  let total = 0
  for (const msg of messages) {
    if (typeof msg.content === "string") {
      total += msg.content.length
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block && block.type === "text" && typeof block.text === "string") {
          total += block.text.length
        }
      }
    }
    if (typeof msg.reasoning_content === "string") {
      total += msg.reasoning_content.length
    }
  }
  return total
}

function createWrappedStreamCallbacks(
  streamCallbacks: StreamCallbacks,
  traceState: StreamTraceMutableState,
): StreamCallbacks {
  return {
    ...streamCallbacks,
    onToken: (token) => {
      if (traceState.firstResponseAt === undefined) traceState.firstResponseAt = Date.now()
      traceState.outputChars += token.length
      streamCallbacks.onToken(token)
    },
    onReasoningToken: streamCallbacks.onReasoningToken
      ? (token) => {
          if (traceState.firstResponseAt === undefined) traceState.firstResponseAt = Date.now()
          traceState.outputChars += token.length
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

function createTraceCreditPool() {
  const byModel = new Map<string, number>()
  let activeCalls = 0
  const keyOf = (provider: string, model: string): string => `${provider}::${model}`
  return {
    enterCall() { activeCalls += 1 },
    credit(provider: string, model: string) {
      if (activeCalls <= 0) return
      const k = keyOf(provider, model)
      byModel.set(k, (byModel.get(k) ?? 0) + 1)
    },
    consumeOnExit(provider: string, model: string): boolean {
      const key = keyOf(provider, model)
      let matched = false
      const exact = byModel.get(key) ?? 0
      if (exact > 0) {
        byModel.set(key, exact - 1)
        matched = true
      } else {
        for (const [k, count] of byModel) {
          if (count > 0) { byModel.set(k, count - 1); matched = true; break }
        }
      }
      activeCalls = Math.max(0, activeCalls - 1)
      if (activeCalls === 0) byModel.clear()
      return matched
    },
  }
}

/** 创建带请求缓存追踪与硬预算统计拦截的依赖会话与汇总器。 */
export function createTrackedGenerationSession(
  deps: DeepChapterGenerationDeps,
  chapterNumber?: number,
  budgetLimits?: ChapterBudgetLimits,
): {
  llmTraceRunId: string
  trackedDeps: DeepChapterGenerationDeps
  budgetTracker: ChapterBudgetTracker
  collectRunLlmCacheTelemetry: () => LlmSessionCacheTelemetry | undefined
  unsubscribeLlmTrace: (() => void) | undefined
} {
  const snapFn = deps.getLlmRequestTraceSnapshot
  const llmTraceRunId = createLlmTraceRunId(chapterNumber)
  const budgetTracker = new ChapterBudgetTracker(budgetLimits ?? DEFAULT_CHAPTER_BUDGET_LIMITS)
  const subscribedCollector = new LlmRequestTraceCollector({ maxTraces: Number.POSITIVE_INFINITY })
  const localFallbackCollector = new LlmRequestTraceCollector({ maxTraces: Number.POSITIVE_INFINITY })
  // BZ-04 / STD-007：按 provider::model 信用池去重计次，支持并发与乱序完成且不双计。
  const traceCredits = createTraceCreditPool()
  let unsubscribeLlmTrace: (() => void) | undefined
  if (typeof deps.subscribeLlmRequestTrace === "function") {
    try {
      const maybeUnsub = deps.subscribeLlmRequestTrace((trace) => {
        if (trace.traceRunId === llmTraceRunId) {
          subscribedCollector.record(trace)
          traceCredits.credit(trace.provider, trace.model)
          budgetTracker.recordCall({
            inputTokens: trace.inputTokens ?? trace.prefixEstimatedTokens,
            outputTokens: trace.outputTokens,
          })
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
      const inputChars = measureChatMessagesChars(messages)
      const traceState: StreamTraceMutableState = {
        firstResponseAt: undefined,
        inputTokens: undefined,
        outputTokens: undefined,
        cachedInputTokens: undefined,
        cacheWriteInputTokens: undefined,
        outputChars: 0,
        status: "success",
      }
      const overridesWithTrace: RequestOverrides = requestOverrides?.traceRunId
        ? requestOverrides
        : { ...requestOverrides, traceRunId: llmTraceRunId }
      const wrappedCallbacks = createWrappedStreamCallbacks(streamCallbacks, traceState)
      traceCredits.enterCall()
      try {
        await deps.streamChat(config, messages, wrappedCallbacks, chatSignal, overridesWithTrace)
      } catch (err) {
        traceState.status = err instanceof Error && isRequestCancelledError(err) ? "cancelled" : "error"
        throw err
      } finally {
        const matchedSubscribedTrace = traceCredits.consumeOnExit(config.provider, config.model)
        if (!matchedSubscribedTrace) {
          budgetTracker.recordCall({
            inputTokens: traceState.inputTokens,
            outputTokens: traceState.outputTokens,
            fallbackInputChars: inputChars,
            fallbackOutputChars: traceState.outputChars,
          })
        }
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
  return { llmTraceRunId, trackedDeps, budgetTracker, collectRunLlmCacheTelemetry, unsubscribeLlmTrace }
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
  budgetTracker?: ChapterBudgetTracker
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
    { novelConfig, llmConfig: input.llmConfig, traceRunId: llmTraceRunId, ...(input.workflowConfig !== undefined ? { workflowConfig: input.workflowConfig } : {}) },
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

type Stage7ChangeScopeKind = "title_or_whitespace_only" | "minor_cosmetic" | "substantive"

interface Stage7ChangeScopeAnalysis {
  scope: Stage7ChangeScopeKind
  changeRatio: number
  changedParagraphCount: number
  totalParagraphs: number
  mechanicalP0Violations: string[]
}

const STAGE7_LEADING_H1_RE = /^#[ \t]+[^\n]*(?:\n+|$)/
const STAGE7_LEADING_CHAPTER_LABEL_RE = /^第\s*[0-9一二三四五六七八九十百千零〇两]+\s*章(?:[：:\s][^\n]{0,40})?(?:\n+|$)/
const STAGE7_MINOR_COSMETIC_MIN_CHARS = 600
const STAGE7_MINOR_COSMETIC_MIN_PARAGRAPHS = 4
const STAGE7_MINOR_COSMETIC_MAX_RATIO = 0.01
const STAGE7_MINOR_COSMETIC_MAX_NON_PUNCT_CHARS = 12
const STAGE7_MINOR_COSMETIC_MAX_CHANGED_PARAGRAPHS = 2
const STAGE7_PUNCT_OR_SPACE_RE = /[\s\u3000，,。\.！？!?；;：:、…—·\-()（）【】\[\]「」『』“”"'《》<>]/g
const STAGE7_CLAUSE_PUNCT_RE = /[，,。\.！？!?；;：:]/
const STAGE7_NUMERAL_RE = /[0-9０-９零〇一二两三四五六七八九十百千万亿半]/
const STAGE7_SUBSTANTIVE_EDIT_RE =
  /(?:杀|斩|死|亡|灭|诛|活|生|救|放|逃|俘|捕|擒|降|叛|盟|战|胜|败|伤|残|废|毒|治|愈|醒|昏|毁|断|碎|破|裂|封|解|夺|赠|予|失|得|丢|捡|偷|买|卖|借|还|婚|嫁|娶|离|孕|产|拜|逐|升|跌|落|突|晋|阶|层|境|期|重|品|级|榜|宗|门|派|宫|阁|殿|府|城|州|界|国|朝|军|营|卫|长|老|主|王|帝|尊|圣|仙|魔|妖|鬼|神|剑|刀|枪|鼎|炉|丹|药|符|阵|印|令|玉|碑|诀|功|法|术|道|魂|脉|骨|血|命|契|约|誓|仇|恩|爱|恨|信|疑|谎|真|假|对|错|是|非|有|无|能|否|敢|肯|愿|必|须|绝|永|未|没|不|别|勿|禁|许|准|早|晚|先|后|前|昨|今|明|年|月|日|天|时|刻|辰|秒|分|里|丈|尺|寸|斤|钱|银|金|灵|币|元|块|[A-Z][a-zA-Z0-9_-]*)/

function stripLeadingTitleHeading(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").trimStart()
  if (STAGE7_LEADING_H1_RE.test(normalized)) {
    return normalized.replace(STAGE7_LEADING_H1_RE, "").trimStart()
  }
  if (STAGE7_LEADING_CHAPTER_LABEL_RE.test(normalized)) {
    return normalized.replace(STAGE7_LEADING_CHAPTER_LABEL_RE, "").trimStart()
  }
  return normalized
}

function splitNormalizedBodyParagraphs(bodyText: string): string[] {
  return bodyText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\u3000]+/g, " ").trim())
    .filter((line) => line.length > 0)
}

function tokenHasSubstantiveRisk(raw: string, nonPunct: string, isUnpaired: boolean): boolean {
  if (!nonPunct) return false
  if (STAGE7_NUMERAL_RE.test(nonPunct) || STAGE7_SUBSTANTIVE_EDIT_RE.test(nonPunct)) return true
  if (STAGE7_CLAUSE_PUNCT_RE.test(raw)) return true
  return isUnpaired && nonPunct.length >= 4
}

function inspectSingleParagraphDiff(
  beforeLine: string,
  afterLine: string,
): { changedChars: number; changedNonPunctChars: number; hasSubstantiveToken: boolean } {
  if (beforeLine === afterLine) {
    return { changedChars: 0, changedNonPunctChars: 0, hasSubstantiveToken: false }
  }
  const chunks = fastDiff(beforeLine, afterLine)
  let changedChars = 0
  let changedNonPunctChars = 0
  let hasSubstantiveToken = false
  for (let i = 0; i < chunks.length; i += 1) {
    const [op, text] = chunks[i]!
    if (op === fastDiff.EQUAL) continue
    const next = chunks[i + 1]
    if (op === fastDiff.DELETE && next?.[0] === fastDiff.INSERT) {
      const insText = next[1]
      const delNonPunct = text.replace(STAGE7_PUNCT_OR_SPACE_RE, "")
      const insNonPunct = insText.replace(STAGE7_PUNCT_OR_SPACE_RE, "")
      changedChars += Math.max(text.length, insText.length)
      changedNonPunctChars += Math.max(delNonPunct.length, insNonPunct.length)
      if (tokenHasSubstantiveRisk(text, delNonPunct, false) || tokenHasSubstantiveRisk(insText, insNonPunct, false)) {
        hasSubstantiveToken = true
      }
      i += 1
      continue
    }
    const nonPunct = text.replace(STAGE7_PUNCT_OR_SPACE_RE, "")
    changedChars += text.length
    changedNonPunctChars += nonPunct.length
    if (tokenHasSubstantiveRisk(text, nonPunct, true)) {
      hasSubstantiveToken = true
    }
  }
  return { changedChars, changedNonPunctChars, hasSubstantiveToken }
}

function measureParagraphDiffTokens(
  beforeLines: readonly string[],
  afterLines: readonly string[],
): { changedChars: number; changedNonPunctChars: number; changedParagraphCount: number; hasSubstantiveToken: boolean } {
  const diff = computeMyersDiff(beforeLines.join("\n"), afterLines.join("\n"))
  let changedChars = 0
  let changedNonPunctChars = 0
  let changedParagraphCount = 0
  let hasSubstantiveToken = false
  for (let i = 0; i < diff.length; i += 1) {
    const hunk = diff[i]!
    if (hunk.type === "equal") continue
    const next = diff[i + 1]
    if (hunk.type === "delete" && next?.type === "insert") {
      const delLines = hunk.text.split("\n")
      const insLines = next.text.split("\n")
      if (delLines.length !== insLines.length) hasSubstantiveToken = true
      const pairCount = Math.min(delLines.length, insLines.length)
      changedParagraphCount += Math.max(delLines.length, insLines.length)
      for (let p = 0; p < pairCount; p += 1) {
        const res = inspectSingleParagraphDiff(delLines[p]!, insLines[p]!)
        changedChars += res.changedChars
        changedNonPunctChars += res.changedNonPunctChars
        if (res.hasSubstantiveToken) hasSubstantiveToken = true
      }
      for (let p = pairCount; p < delLines.length; p += 1) {
        changedChars += delLines[p]!.length
        changedNonPunctChars += delLines[p]!.replace(STAGE7_PUNCT_OR_SPACE_RE, "").length
      }
      for (let p = pairCount; p < insLines.length; p += 1) {
        changedChars += insLines[p]!.length
        changedNonPunctChars += insLines[p]!.replace(STAGE7_PUNCT_OR_SPACE_RE, "").length
      }
      i += 1
      continue
    }
    const lines = hunk.text.split("\n")
    hasSubstantiveToken = true
    changedParagraphCount += lines.length
    for (const line of lines) {
      changedChars += line.length
      changedNonPunctChars += line.replace(STAGE7_PUNCT_OR_SPACE_RE, "").length
    }
  }
  return { changedChars, changedNonPunctChars, changedParagraphCount, hasSubstantiveToken }
}

function collectStage7MechanicalChecks(
  beforeReviewed: string,
  afterDelivered: string,
  knownProperNouns?: readonly string[],
): { mechanicalP0Violations: string[]; semanticViolationCount: number } {
  const violations: string[] = []
  const nouns = knownProperNouns ?? []
  const properNounCheck = verifyProperNounInvariance(beforeReviewed, afterDelivered, nouns)
  if (!properNounCheck.invariant) {
    violations.push(`proper_noun_violation:${properNounCheck.summary}`)
  }
  const semanticPreservation = checkSemanticPreservation(beforeReviewed, afterDelivered, {
    characterNames: nouns,
  })
  if (semanticPreservation.hasP0Block) {
    const kinds = [...new Set(semanticPreservation.violations.filter((v) => v.severity === "p0_block").map((v) => v.kind))]
    violations.push(`semantic_preservation_violation:${kinds.join(",")}`)
  }
  const metaLeak = detectStage6MetaCommentaryLeak(afterDelivered)
  if (metaLeak.leaked) {
    violations.push(`meta_commentary_leak:${metaLeak.matchedPatterns.join(",")}`)
  }
  const qualityGate = runDocumentQualityGate(afterDelivered)
  if (qualityGate.cleanedText.trim().length === 0) {
    violations.push("empty_cleaned_text")
  }
  if (qualityGate.watermarkRemovedCount > 0) {
    violations.push(`watermark_detected:${qualityGate.watermarkRemovedCount}`)
  }
  if (qualityGate.invisibleCharsStripped > 0) {
    violations.push(`invisible_bypass_chars:${qualityGate.invisibleCharsStripped}`)
  }
  if (detectGarbledTextFault(afterDelivered)) {
    violations.push("garbled_text_fault")
  }
  return {
    mechanicalP0Violations: violations,
    semanticViolationCount: semanticPreservation.violations.length,
  }
}

/** 确定性评估阶段7改动范围与机械 P0 完整性（零 LLM），用于阶段7.6 差异分级快速通道。 */
function classifyStage7ChangeScope(
  beforeReviewed: string,
  afterDelivered: string,
  knownProperNouns?: readonly string[],
  properNounGuardReliable = true,
): Stage7ChangeScopeAnalysis {
  const { mechanicalP0Violations, semanticViolationCount } = collectStage7MechanicalChecks(
    beforeReviewed,
    afterDelivered,
    knownProperNouns,
  )
  const bodyBefore = stripLeadingTitleHeading(beforeReviewed)
  const bodyAfter = stripLeadingTitleHeading(afterDelivered)
  const beforeLines = splitNormalizedBodyParagraphs(bodyBefore)
  const afterLines = splitNormalizedBodyParagraphs(bodyAfter)
  const totalParagraphs = Math.max(beforeLines.length, afterLines.length)

  if (beforeLines.length > 0 && afterLines.length > 0 && beforeLines.join("\n") === afterLines.join("\n")) {
    return {
      scope: "title_or_whitespace_only",
      changeRatio: 0,
      changedParagraphCount: 0,
      totalParagraphs,
      mechanicalP0Violations,
    }
  }

  const { changedChars, changedNonPunctChars, changedParagraphCount, hasSubstantiveToken } =
    measureParagraphDiffTokens(beforeLines, afterLines)
  const totalChars = Math.max(1, bodyBefore.length, bodyAfter.length)
  const changeRatio = changedChars / totalChars
  const nouns = knownProperNouns ?? []
  const nounGuardSatisfied = properNounGuardReliable && (changedNonPunctChars === 0 || nouns.length > 0)
  const isMinorCosmetic =
    nounGuardSatisfied
    && semanticViolationCount === 0
    && !hasSubstantiveToken
    && bodyBefore.length >= STAGE7_MINOR_COSMETIC_MIN_CHARS
    && bodyAfter.length >= STAGE7_MINOR_COSMETIC_MIN_CHARS
    && totalParagraphs >= STAGE7_MINOR_COSMETIC_MIN_PARAGRAPHS
    && changedNonPunctChars <= STAGE7_MINOR_COSMETIC_MAX_NON_PUNCT_CHARS
    && changeRatio <= STAGE7_MINOR_COSMETIC_MAX_RATIO
    && changedParagraphCount <= STAGE7_MINOR_COSMETIC_MAX_CHANGED_PARAGRAPHS

  return {
    scope: isMinorCosmetic ? "minor_cosmetic" : "substantive",
    changeRatio,
    changedParagraphCount,
    totalParagraphs,
    mechanicalP0Violations,
  }
}

async function tryFastPassStage76(params: RunStage76Params): Promise<Stage76State | null> {
  const {
    input, contextPack, effectiveGenre, taskBrief, draftContent, stage45,
    mergedReviewResults, deliveredContent, recheckStateDelta, callbacks, signal,
  } = params
  if (stage45.semanticallyReviewedContent !== stage45.currentContent) {
    return null
  }
  const { knownProperNouns, characterStatesReliable } = await loadCharacterProperNounContextDetailed(
    input.projectPath,
    input.chapterNumber,
    contextPack,
  )
  const analysis = classifyStage7ChangeScope(
    stage45.currentContent,
    deliveredContent,
    knownProperNouns,
    characterStatesReliable,
  )
  if (analysis.scope === "substantive") {
    return null
  }

  if (analysis.mechanicalP0Violations.length > 0) {
    logger.warn("Deep Chapter", "Stage 7.6 fast-pass detected mechanical P0 violation; rolling back to stage 4-5 reviewed content", {
      scope: analysis.scope,
      violations: analysis.mechanicalP0Violations,
    })
    callbacks.onThinking?.(formatStageThinking(
      "阶段7.6：终稿复核回滚",
      `快速差异复核检出机械 P0 异常（${analysis.mechanicalP0Violations.join("; ")}），已自动回滚至阶段4-5已审查正文。`,
    ))
    return rollbackStage76ToReviewed(stage45, mergedReviewResults)
  }

  const postStateDelta = await recheckStateDelta(deliveredContent)
  assertNotAborted(signal, USER_ABORT_MESSAGE)
  const fastPassFindings = [
    ...postStateDelta,
    ...applyChapterContractCheck(taskBrief, deliveredContent, []),
  ]
  const fastPassCheckGates = buildDecisionGates(
    fastPassFindings,
    stage45.retryCount,
    undefined,
    effectiveGenre,
    true,
  )
  const blocking = collectBlockingIssues(fastPassCheckGates)
  if (blocking.length > 0) {
    logger.warn("Deep Chapter", "Stage 7.6 fast-pass detected state-delta or contract blocking issues; rolling back", {
      scope: analysis.scope,
      blockingCount: blocking.length,
    })
    callbacks.onThinking?.(formatStageThinking(
      "阶段7.6：终稿复核回滚",
      `快速差异复核检出 ${blocking.length} 个状态/契约阻断问题，已自动回滚至阶段4-5已审查正文。`,
    ))
    return rollbackStage76ToReviewed(stage45, mergedReviewResults)
  }

  const preservedResults = mergedReviewResults.filter(
    (item) => !isStateDeltaLightCheckFinding(item) && item.type !== "contract",
  )
  const finalReviewResults =
    fastPassFindings.length > 0 || preservedResults.length !== mergedReviewResults.length
      ? [...preservedResults, ...fastPassFindings]
      : mergedReviewResults
  const finalDecisionGates =
    fastPassFindings.length > 0 || preservedResults.length !== mergedReviewResults.length
      ? buildDecisionGates(
          finalReviewResults,
          stage45.retryCount,
          undefined,
          effectiveGenre,
          true,
          {
            status: stage45.decisionGates.six_dim_status,
            coreFailed: stage45.decisionGates.six_dim_core_failed,
          },
        )
      : stage45.decisionGates

  await callbacks.onCheckpoint?.(createResumeCheckpoint(
    input,
    stage45.revised ? "after_revision" : "after_review",
    {
      taskBrief,
      draftContent,
      reviewResults: finalReviewResults,
      ...(stage45.dimensionResults && Object.keys(stage45.dimensionResults).length > 0
        ? { dimensionResults: stage45.dimensionResults }
        : {}),
      ...(stage45.revised ? { currentContent: deliveredContent, revisionReviewPending: false } : {}),
      decisionGates: finalDecisionGates,
      retryCount: stage45.retryCount,
      semanticallyReviewedContent: deliveredContent,
    },
  ))
  const passDetail = analysis.scope === "title_or_whitespace_only"
    ? "阶段7.6：机械+差异快速复核通过（仅标题/空白微调，省去重复 6 维 LLM 复审）"
    : `阶段7.6：机械+差异快速复核通过（局部微调 ${(analysis.changeRatio * 100).toFixed(2)}%，涉及 ${analysis.changedParagraphCount} 段，省去重复 6 维 LLM 复审）`
  callbacks.onThinking?.(formatStageThinking("阶段7.6：终稿一致性复核通过", passDetail))
  return {
    deliveredContent,
    finalDecisionGates,
    finalReviewResults,
    finalDimensionResults: stage45.dimensionResults,
    finalSemanticallyReviewedContent: deliveredContent,
  }
}

/** W1-02 / N-2v2 阶段7.6：当阶段7润色/规范化/标题处理改动已审正文时执行终稿一致性复核，轻改动走零 LLM 机械快审，异常或阻断时回滚。 */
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
  try {
    const fastPassResult = await tryFastPassStage76(params)
    if (fastPassResult) {
      return fastPassResult
    }
    if (params.budgetTracker?.isExceeded()) {
      callbacks.onThinking?.(formatStageThinking(
        "阶段7.6：预算上限熔断回滚",
        `${params.budgetTracker.getSummary().trippedReason ?? "已触发单章预算上限"}，跳过 LLM 终稿复核并安全回滚至阶段4-5已审查正文。`,
      ))
      return rollbackStage76ToReviewed(stage45, mergedReviewResults)
    }
    callbacks.onThinking?.(formatStageThinking(
      "阶段7.6：终稿一致性复核",
      "检测到阶段7润色/规范化/标题处理改动了正文，正在对最终交付稿执行一致性复核。",
    ))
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
  budgetSummary?: ChapterBudgetSummary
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
    budgetSummary,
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
    ...(budgetSummary ? { budgetSummary } : {}),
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
    return { effectiveIssues, effectiveReviewResults, effectiveSource, settlementLine }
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
  workflowConfig?: PostDraftHookWorkflowConfig,
): Promise<NovelReviewResult[]> {
  if (novelConfig.stateDeltaLightCheckEnabled === false) return []
  await runPostDraftLightCheckHook({ projectPath, chapterNumber, draftContent, workflowConfig, callbacks })
  const blocksTrackA = novelConfig.stateDeltaBlocksTrackA === true
  try {
    const store = await loadCharacterStates(projectPath)
    const chapter = chapterNumber ?? 0
    const structuredRaw = extractEmbeddedStateDeltaJson(draftContent)
    const initial = runStateDeltaLightCheckOnDraft(draftContent, store.characters ?? [], chapter, { blocksTrackA, structuredRaw })
    let effectiveIssues = initial.issues
    let effectiveReviewResults = [...initial.reviewResults]
    let effectiveSource = initial.source
    const hasBlockingError = effectiveReviewResults.some((r) => r.severity === "error")
    const settlement = resolveStateSettlement(initial.delta, effectiveIssues, effectiveSource)
    const settlementLines: string[] = [`结算三态：${settlement.outcome}（${settlement.reason}）`]
    if (settlement.outcome === "REPAIR" && !hasBlockingError) {
      const repaired = runStateDeltaRepairPass(
        draftContent, store.characters ?? [], chapter, blocksTrackA, structuredRaw, initial, settlement,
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
