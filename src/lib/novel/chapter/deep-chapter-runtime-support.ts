/**
 * deep-chapter-runtime-support.ts — 深章流水线运行时支撑层（纯搬迁，零逻辑变更）
 *
 * 从 deep-chapter-generation.ts 抽出（P1 巨文件拆分，swarm ts-bloat-20261017 裁决）。
 * 承载：流式节流常量、门/情绪熔断阈值、残差策略判定、checkpoint 谓词与工厂、
 * 契约写后核对、collectModelText、safeBuildChapterContextPack。
 *
 * 纪律：只做同实现搬迁，任何逻辑改动都会破坏本承诺。
 */
import {
  createDefaultStructureThrilPacingPlan,
} from "./chapter-structure-plan"
import type {
  ChapterStructurePlan,
} from "./chapter-structure-plan"
import {
} from "./chapter-utils"
import {
  createEmptyContextPackWithGap,
} from "../context/context-engine"
import type {
  BuildContextOptions,
  ContextPack,
} from "../context/context-engine"
import {
  applyCachePrefix,
  relocateCanonPoolToSystem,
} from "./deep-chapter-resolve"
import {
  checkChapterContract,
  parseChapterContractSection,
} from "./deep-chapter-task-brief"
import {
  assertNotAborted,
  createRepeatedTailDetector,
} from "./deep-chapter-utils"
import {
  RESIDUAL_OVERALL_MEDIAN_THRESHOLD,
  evaluateResidualRewritePolicy,
} from "./residual-rewrite-policy"
import type {
  ResidualRewritePolicyDecision,
} from "./residual-rewrite-policy"
import type {
  NovelReviewResult,
} from "../review/review-adapter"
import {
  feedToken,
} from "../kernel/watchdog"
import type {
  WatchdogState,
} from "../kernel/watchdog"
import {
  DEFAULT_LLM_REQUEST_TIMEOUT_MS,
  combineAbortSignals,
  isRequestCancelledError,
  isTransportInactivityError,
} from "@/lib/llm-client"
import type {
  ChatMessage,
  RequestOverrides,
} from "@/lib/llm-client"
import { logger, toErrorMessage } from "@/lib/utils"
import type { LlmConfig } from "@/types/app-config"
import type {
  DeepChapterGenerationDeps,
  DeepChapterGenerationInput,
  DeepChapterGenerationResumeCheckpoint,
} from "./deep-chapter-generation"
import type { DeepChapterGenerationResumeStage } from "./deep-chapter-types"

const REPEAT_CHECK_MIN_CHARS = 600
/**
 * ISS-20260709-045 类型化 partial 状态（接 CORR-107 语义，不变语义只换承载）。
 *
 * 改前：`deep-chapter-generation.ts` 内三个散装闭包变量
 * `partialReason: string | null`（首因保留）+ `clearPartial`（成功清除）+
 * `draftStageHadPartial: boolean`（draft 阶段污染标记），经 `notePartial` /
 * `onPartial` / `onCompleteClearPartial` 回调层层 threading。
 * 改后：同一语义收拢为一个状态对象 + 四个纯函数；generation 层保留同名薄闭包
 * （委托给本模块函数）供既有调用点（runSceneBreakdownStage/generateDraft/
 * collectModelText 回调位）零改动消费。语义逐项等价：
 * - first-wins：`notePartialState` 仅在 reason === null 时写入；
 * - 成功清除：`clearPartialState` 置 null（collectModelText 完整成功经
 *   onCompleteClearPartial 调用；编排层 draft 完整成功幂等补清）；
 * - draft 污染标记：`noteDraftPartialState` 置 draftStageHadPartial = true。
 */
export interface PartialState {
  /** 首个 partial 原因；null = 当前无 partial（完整成功后被清除）。 */
  reason: string | null
  /** draft 阶段是否出现过 partial（编排层成功点判定用）。 */
  draftStageHadPartial: boolean
}

export function createPartialState(): PartialState {
  return { reason: null, draftStageHadPartial: false }
}

/** 首因保留：已有 reason 时忽略后来者（CORR-107 first-wins）。 */
export function notePartialState(state: PartialState, reason: string): void {
  if (state.reason === null) state.reason = reason
}

/** 成功清除：完整成功 supersede 早期 partial（CORR-107 成功清除）。 */
export function clearPartialState(state: PartialState): void {
  state.reason = null
}

/** draft 阶段 partial：记首因 + 立 draft 污染标记。 */
export function noteDraftPartialState(state: PartialState, reason: string): void {
  state.draftStageHadPartial = true
  notePartialState(state, reason)
}
const REPEAT_WINDOW_CHARS = 120
const REPEAT_HIT_LIMIT = 3
// F-4/F-12: throttle onUpdate so it does not pass the entire growing content /
// reasoningBuffer string to the caller on every single token. Without this,
// each token triggers an O(content-length) callback (formatStageThinking trims
// + slices + UI state write), making streaming O(N²) in draft length under
// --include-partial-messages where every token is a separate event. Flush only
// when at least this many new chars have accumulated; a final flush is always
// emitted before collectModelText returns so the caller never sees a stale
// truncated view on completion / cutoff / partial-preserve.
const ONUPDATE_FLUSH_CHARS = 256
// CORR-101 (documented constraint): findRepeatedTailStart detects a 3x-repeated
// loop ONLY when the repeated block's period is a divisor of REPEAT_WINDOW_CHARS
// (120) — it anchors on the last 120 chars of the compacted draft and counts
// exact 120-char matches. A loop whose unique-cycle length is not a 120-divisor
// (e.g. a 180-char cycle repeated 3x) is silently missed because its last-120
// window differs from the first cycle's last-120 window. This is a known
// precision limitation of the tail-anchored detector, not a bug. Sliding
// multiple window sizes (40/80/120) or a suffix-array approach would widen
// coverage but risks false positives on legitimate prose; deferred.
export const MAX_GATE_RETRY = 3
// A19 emotion-ledger pilot: 情绪债务熔断阈值。任一角色 netValue 低于此值即触发
// Circuit Breaker (长期承压, ADR-17 fix-loop 配套)。-0.6 为 Niko Buddy 设计阈值
// (NovelForge-v5 EmotionTracker 的 net_debt 为 0-100+ 量纲, 无可直接对照的
// Circuit Breaker 阈值; -0.6 基于 Niko Buddy 的 -1.0~1.0 netValue 量纲经验设定:
// 三轴负偏 + history 负累积达此深度时角色状态已不可逆, 对应 NovelForge-v5
// CAUTIOUS 状态类比)。
export const EMOTION_CB_THRESHOLD = -0.6
export const MAX_TASK_BRIEF_REPAIR_ATTEMPTS = 2
export const USER_ABORT_MESSAGE = "已停止生成"


/** True when caller opted into residual campaign fields (any residual hook present). */
export function hasResidualOptIn(input: DeepChapterGenerationInput): boolean {
  return (
    input.residualOverallMedian != null
    || input.residualRewriteMode != null
    || input.chapterStructurePlan != null
    || input.residualLengthPreserving != null
  )
}

/**
 * Resolve structure plan for residual inject:
 * - explicit chapterStructurePlan wins
 * - residual_high + no plan → createDefaultStructureThrilPacingPlan(chapterNumber)
 * - no residual opt-in → undefined (fail-open)
 */
export function resolveStructurePlanForResidual(
  input: DeepChapterGenerationInput,
): ChapterStructurePlan | undefined {
  if (input.chapterStructurePlan) return input.chapterStructurePlan
  if (!hasResidualOptIn(input)) return undefined
  const median = input.residualOverallMedian
  if (median != null && Number.isFinite(median) && median >= RESIDUAL_OVERALL_MEDIAN_THRESHOLD) {
    return createDefaultStructureThrilPacingPlan(input.chapterNumber)
  }
  return undefined
}

/**
 * Residual policy decision when residual fields present; null when fail-open omit.
 */
export function evaluateResidualPolicyForInput(
  input: DeepChapterGenerationInput,
): ResidualRewritePolicyDecision | null {
  if (!hasResidualOptIn(input)) return null
  if (input.residualOverallMedian == null || !Number.isFinite(input.residualOverallMedian)) {
    return null
  }
  return evaluateResidualRewritePolicy({
    residualOverallMedian: input.residualOverallMedian,
    mode: input.residualRewriteMode ?? "structure_thril_pacing",
    lengthPreserving: input.residualLengthPreserving ?? true,
  })
}


export function createResumeCheckpoint(
  input: DeepChapterGenerationInput,
  stage: DeepChapterGenerationResumeStage,
  data: Partial<DeepChapterGenerationResumeCheckpoint> = {},
): DeepChapterGenerationResumeCheckpoint {
  const originalRequest = input.resumeCheckpoint?.originalRequest?.trim() || input.userRequest.trim()
  return {
    version: 1,
    originalRequest,
    chapterNumber: input.resumeCheckpoint?.chapterNumber ?? input.chapterNumber,
    stage,
    ...data,
  }
}

export function checkpointStageAtLeast(
  checkpoint: DeepChapterGenerationResumeCheckpoint | null | undefined,
  target: DeepChapterGenerationResumeStage,
): boolean {
  if (!checkpoint) return false
  const order: DeepChapterGenerationResumeStage[] = [
    "after_context",
    "after_scene_breakdown",
    "after_task_brief",
    "after_draft",
    "after_review",
    "after_revision",
  ]
  return order.indexOf(checkpoint.stage) >= order.indexOf(target)
}

export function hasCheckpointTaskBrief(
  checkpoint?: DeepChapterGenerationResumeCheckpoint | null,
): checkpoint is DeepChapterGenerationResumeCheckpoint & { taskBrief: string } {
  return Boolean(checkpoint?.taskBrief?.trim()) && checkpointStageAtLeast(checkpoint, "after_task_brief")
}

export function hasCheckpointDraft(
  checkpoint?: DeepChapterGenerationResumeCheckpoint | null,
): checkpoint is DeepChapterGenerationResumeCheckpoint & { taskBrief: string, draftContent: string } {
  return hasCheckpointTaskBrief(checkpoint) && Boolean(checkpoint.draftContent?.trim()) && checkpointStageAtLeast(checkpoint, "after_draft")
}

export function hasCheckpointReview(
  checkpoint?: DeepChapterGenerationResumeCheckpoint | null,
): checkpoint is DeepChapterGenerationResumeCheckpoint & { taskBrief: string, draftContent: string, reviewResults: NovelReviewResult[] } {
  return hasCheckpointDraft(checkpoint)
    && Array.isArray(checkpoint.reviewResults)
    && checkpointStageAtLeast(checkpoint, "after_review")
    && !(checkpoint.stage === "after_revision" && checkpoint.revisionReviewPending === true)
}

export function hasCheckpointRevision(
  checkpoint?: DeepChapterGenerationResumeCheckpoint | null,
): checkpoint is DeepChapterGenerationResumeCheckpoint & { taskBrief: string, draftContent: string, reviewResults: NovelReviewResult[], currentContent: string } {
  return hasCheckpointDraft(checkpoint)
    && Array.isArray(checkpoint.reviewResults)
    && typeof checkpoint.currentContent === "string"
    && Boolean(checkpoint.currentContent.trim())
    && (checkpoint.stage === "after_revision" || checkpoint.currentContent !== checkpoint.draftContent)
}

// ── §GAP-88-01 章节契约写后核对（ainovel chapter_contract 模式）──────────
// 解析任务书契约段并机械核对正文，findings (type="contract") 并入
// reviewResults → CORR108_LEGACY_CONSISTENCY_REVIEW_TYPES 归 consistency 门。
// 零 LLM。transitional 由契约段 `过渡章：是` 自声明透传（DEBT-89b 已关闭；
// 缺省非过渡=保守 warning，避免漏报）。契约缺段
// （parse null）如实跳过、不伪造 findings（IC-02 不静默降级：无契约=无约束，
// 而非 pass）。stage4/55/5/57 四个审查点统一经此 helper，防 ARCH-001 式漂移。
export function applyChapterContractCheck(
  taskBrief: string,
  content: string,
  reviewResults: NovelReviewResult[],
): NovelReviewResult[] {
  const contract = parseChapterContractSection(taskBrief)
  if (!contract) return reviewResults
  // DEBT-89b 关闭：transitional 不再恒 false——由契约段 `过渡章：是` 自声明
  // 透传；trade_off 转 info 级 finding 并入（人类/复审可见，IC-02 不静默），
  // info 级不进 error 门（passed 语义不变：仅 error 阻断）。stage4/55/5/57
  // 四个审查点统一经此 helper，调用方零改动。
  const check = checkChapterContract(contract, content, { transitional: contract.transitional })
  const tradeOffFindings: NovelReviewResult[] = check.tradeOffs.map((t) => ({
    severity: "info" as const,
    type: "contract",
    message: `章节契约（过渡章取舍）：${t}`,
    evidence: "",
    relatedMemory: "chapter_contract.transitional",
    suggestion: "过渡章方向提示取舍已记录；如下章仍未承接则补强。",
  }))
  if (check.findings.length === 0 && tradeOffFindings.length === 0) return reviewResults
  return [...reviewResults, ...check.findings, ...tradeOffFindings]
}

export async function collectModelText(
  config: LlmConfig,
  messages: ChatMessage[],
  deps: DeepChapterGenerationDeps,
  signal?: AbortSignal,
  onUpdate?: (content: string) => void,
  requestOverrides?: RequestOverrides,
  cachePrefix?: string,
  onPartial?: (reason: string) => void,
  // CORR-107 fix: when this collectModelText call completes WITHOUT taking the
  // transport-inactivity partial-preserve branch (i.e. a full successful
  // generation), the caller clears any earlier partialReason set by a prior
  // stage — so a recovered draft (initial partial + successful expansion) is
  // not falsely marked partial. Without this, the 'first partial reason wins,
  // never cleared' policy produces false-positive partial flags on recovered
  // drafts, routing a complete chapter to pause instead of complete.
  onCompleteClearPartial?: () => void,
  /**
   * DEBT-20260822-t34-wiring: watchdog 注入点（可选，additive）。
   * 缺省 undefined → onToken 中不喂入 watchdog（现状字节级不变）。
   */
  watchdog?: WatchdogState, canonPoolText?: string,
): Promise<string> {
  let content = ""
  let reasoningBuffer = ""
  let streamError: Error | null = null
  let cutoffReason: string | null = null
  // Repeat-detection only needs to re-run once enough new content has arrived
  // to change the trailing window (REPEAT_WINDOW_CHARS). Without this gate the
  // per-token findRepeatedTailStart call did 3 full passes over the entire
  // growing draft on every text_delta, making collectModelText O(n^2) in draft
  // length — pathological under --include-partial-messages where every token is
  // a separate stream event. The tail changes meaningfully only after
  // REPEAT_WINDOW_CHARS new chars, so gating on that drops per-token cost to
  // O(1) amortized and the whole-draft cost to O(n).
  // ISS-20260709-047: compact 改增量缓冲（createRepeatedTailDetector）——改前每次
  // check 都从整串重建 compact（两次全串 regex），现 detector 跨 token 复用缓冲，
  // push 只处理新增 token（O(new)），check 计数流程与旧函数逐字一致。
  let lastRepeatCheckLen = 0
  const repeatDetector = createRepeatedTailDetector({
    minChars: REPEAT_CHECK_MIN_CHARS,
    windowChars: REPEAT_WINDOW_CHARS,
    hitLimit: REPEAT_HIT_LIMIT,
  })
  // F-4/F-12: throttle onUpdate flushes. Track how much content/reasoning we
  // have already pushed so we only invoke onUpdate (which re-formats the whole
  // string on the caller side) when enough new chars accumulated. A final flush
  // before return / cutoff / partial-preserve guarantees the caller never ends
  // on a stale truncated view.
  let lastPushedContentLen = 0
  let lastPushedReasoningLen = 0
  const flushContent = () => {
    if (content.length > lastPushedContentLen) {
      lastPushedContentLen = content.length
      onUpdate?.(content)
    }
  }
  const flushReasoning = () => {
    if (!content && reasoningBuffer.length > lastPushedReasoningLen) {
      lastPushedReasoningLen = reasoningBuffer.length
      onUpdate?.(reasoningBuffer)
    }
  }
  const streamController = new AbortController()
  const combinedSignal = combineAbortSignals(signal, streamController.signal, AbortSignal.timeout(DEFAULT_LLM_REQUEST_TIMEOUT_MS))
  const stopStream = (reason: string) => {
    if (cutoffReason) return
    cutoffReason = reason
    streamController.abort()
  }

  assertNotAborted(signal, USER_ABORT_MESSAGE)

  const relocated = relocateCanonPoolToSystem(messages, cachePrefix, canonPoolText)
  await deps.streamChat(config, applyCachePrefix(relocated.messages, relocated.cachePrefix), {
      onToken: (token) => {
        if (signal?.aborted) {
          stopStream(USER_ABORT_MESSAGE)
          return
        }
        // DEBT-20260822-t34-wiring: watchdog feed on each token
        if (watchdog) {
          feedToken(watchdog, Date.now())
        }
        content += token
        // ISS-20260709-047: 增量喂入检测器（O(token)），不再每次重建整串 compact。
        repeatDetector.push(token)
        // Only re-scan for repeated tail when the content has grown by at least
        // REPEAT_WINDOW_CHARS since the last check; the trailing window cannot
        // form a new 3x repeat until that much new content arrives.
        if (content.length - lastRepeatCheckLen >= REPEAT_WINDOW_CHARS) {
          lastRepeatCheckLen = content.length
          const loopStart = repeatDetector.check()
          if (loopStart !== null) {
            content = content.slice(0, loopStart).trimEnd()
            // 内容被截断：检测器缓冲与新 content 同步（重建，避免悬空映射）。
            repeatDetector.reset()
            repeatDetector.push(content)
            // Reset the flush tracker: content shrank, so the next flush must
            // emit even if length compares as "not greater" than the old value.
            lastPushedContentLen = 0
            onUpdate?.(`${content}\n\n（已检测到模型重复输出，已自动停止重复内容。）`)
            stopStream("检测到模型重复输出，已自动停止重复内容。")
            return
          }
        }
        // F-4: flush only every ONUPDATE_FLUSH_CHARS to keep streaming O(n).
        if (content.length - lastPushedContentLen >= ONUPDATE_FLUSH_CHARS) {
          flushContent()
        }
      },
      onReasoningToken: (token) => {
        if (signal?.aborted) {
          stopStream(USER_ABORT_MESSAGE)
          return
        }
        // 推理 token 只用于进度显示，不计入最终 content
        reasoningBuffer += token
        // F-12: throttle reasoningBuffer flushes the same way as content.
        if (!content && reasoningBuffer.length - lastPushedReasoningLen >= ONUPDATE_FLUSH_CHARS) {
          flushReasoning()
        }
      },
      onDone: () => {},
      onError: (error) => {
        streamError = error
      },
    },
    combinedSignal,
    {
      ...requestOverrides,
      reasoning: requestOverrides?.reasoning ?? config.reasoning,
    },
  )

  // `streamError` is assigned inside the `onError` callback above, so TS
  // control-flow treats it as `null` here. Read it through a closure accessor
  // so the real `Error | null` type survives for the recoverability check.
  const readStreamError = (): Error | null => streamError

  if (signal?.aborted) throw new Error(USER_ABORT_MESSAGE)
  // Transport inactivity/timeout errors are recoverable when the model already
  // streamed real partial content: the transport simply lost patience before
  // the next token arrived. Discarding that content would force a full stage-3
  // re-run from an empty draft, which is the documented `after_task_brief`
  // stall mechanism. Preserve the partial text so the caller can checkpoint it
  // as a pausable partial draft and `continue-unfinished` can resume from real
  // progress instead of from zero. Genuine hangs (no content at all) and
  // deterministic errors (auth/config/cancellation) still throw so the chat
  // panel pause path records the failure.
  //
  // `streamError` is assigned inside the `onError` callback, so TS control-flow
  // treats it as `null` here; read it through an accessor to defeat that
  // narrowing and recover the real `Error | null` type.
  const errorNow = readStreamError()
  const partialContent = content.trim()
  let tookPartialPreserve = false
  if (errorNow && !(cutoffReason && isRequestCancelledError(errorNow))) {
    if (partialContent && isTransportInactivityError(errorNow)) {
      // Surface partiality to the caller so the orchestration layer can route
      // this draft to the pause / continue-unfinished path instead of the
      // complete->ready->writeback path. Without this signal the truncated
      // draft would be persisted as a completed, ready chapter (Draft-first
      // boundary violation). See DeepChapterGenerationResult.partial.
      onPartial?.(errorNow.message)
      // Final flush of the partial content (tracker reset so it emits even if
      // length did not grow past the throttle threshold since the last push).
      lastPushedContentLen = 0
      onUpdate?.(`${partialContent}\n\n（${errorNow.message}，已保留已生成的部分正文以便继续未完成。）`)
      tookPartialPreserve = true
    } else {
      throw errorNow
    }
  }
  // F-4 regression guard (S_CONFIRM): the partial-preserve path already
  // emitted its final annotated view at :1678, so neither the cutoff flush nor
  // the normal-completion flush must run afterward — otherwise flushContent()
  // would overwrite the partial-preserve annotation with a bare content frame
  // (last-onUpdate-wins), hiding the partial signal from the caller's UI.
  if (!tookPartialPreserve) {
    if (cutoffReason) {
      // Final flush on cutoff (tracker reset to emit the cutoff-annotated view).
      lastPushedContentLen = 0
      onUpdate?.(`${content.trim()}\n\n（${cutoffReason}）`)
    } else {
      // F-4: final flush of the complete content so the caller's last onUpdate
      // reflects the full draft, not a throttle-stale truncated view.
      flushContent()
      flushReasoning()
    }
  }
  // CORR-107: a full successful generation (no partial-preserve branch taken)
  // supersedes any earlier partialReason set by a prior stage — clear it so a
  // recovered draft is not falsely marked partial.
  if (!tookPartialPreserve) {
    onCompleteClearPartial?.()
  }
  return content.trim()
}











export async function safeBuildChapterContextPack(
  deps: DeepChapterGenerationDeps,
  projectPath: string,
  userRequest: string,
  chapterNumber?: number,
  options?: {
    buildOptions?: BuildContextOptions
    onThinking?: (msg: string) => void
  },
): Promise<ContextPack> {
  try {
    return await deps.buildContextPack(projectPath, userRequest, chapterNumber, {
      novelMode: true,
      ...options?.buildOptions,
    })
  } catch (err) {
    logger.error("Deep Chapter", "Context pack assembly failed (continuing with empty context)", { error: toErrorMessage(err) })
    options?.onThinking?.("上下文包构建失败，已降级为空包并强制转人工复核（禁止静默自动采纳）")
    return createEmptyContextPackWithGap(userRequest, "context_pack_build", "datasource_error")
  }
}

/** UI 阶段短标签统一出口——checkpoint_stage raw 值 → 中文短标签（未知值标「未知阶段」不隐藏）。
 * B2 回退说明：曾委托 stage-vocabulary.checkpointStageShortLabel，现就地内联，不依赖 untracked。
 * 调用方（chat 面板/诊断面）展示恢复阶段时走此函数。 */
type CanonicalStageInline =
  | "context"
  | "scene_breakdown"
  | "task_brief"
  | "draft"
  | "review"
  | "revision"
  | "done"

/** after_* → 规范阶段共享表。
 * B2 说明：曾委托 stage-vocabulary canonic 映射，该模块系他人 P5 untracked（CI 缺失）
 * 已回退为本文件内联表，行为等价。 */
const AFTER_STAGE_TO_CANONICAL: Record<DeepChapterGenerationResumeStage, CanonicalStageInline> = {
  after_context: "context",
  after_scene_breakdown: "scene_breakdown",
  after_task_brief: "task_brief",
  after_draft: "draft",
  after_review: "review",
  after_revision: "revision",
}

const CANONICAL_SHORT_LABELS_INLINE: Record<CanonicalStageInline, string> = {
  context: "上下文",
  scene_breakdown: "场景拆解",
  task_brief: "任务简报",
  draft: "草稿",
  review: "审稿",
  revision: "修订",
  done: "完成",
}

function checkpointStageShortLabelInline(stage: string): string {
  // 显式区分规范阶段、after_* 恢复阶段与 started/completed 端点，并用自有属性检查防止原型链属性误命中。
  if (Object.prototype.hasOwnProperty.call(CANONICAL_SHORT_LABELS_INLINE, stage)) {
    return CANONICAL_SHORT_LABELS_INLINE[stage as CanonicalStageInline]
  }
  if (Object.prototype.hasOwnProperty.call(AFTER_STAGE_TO_CANONICAL, stage)) {
    return CANONICAL_SHORT_LABELS_INLINE[AFTER_STAGE_TO_CANONICAL[stage as DeepChapterGenerationResumeStage]]
  }
  if (stage === "started") return CANONICAL_SHORT_LABELS_INLINE.context
  if (stage === "completed") return CANONICAL_SHORT_LABELS_INLINE.done
  return stage.trim().length > 0 ? `未知阶段(${stage.slice(0, 24)})` : "上下文"
}

export function stageShortLabelForDisplay(
  stage: DeepChapterGenerationResumeStage | "started" | "completed" | string | null | undefined,
): string {
  if (stage === null || stage === undefined) return "上下文"
  return checkpointStageShortLabelInline(String(stage))
}

export interface DeepChapterObservabilitySink {
  setMetricsFilePath: (path: string) => void
  setContinuityMetricsFilePath: (path: string) => void
  getMetricsTraceId: () => string
  setMetricsTraceId: (id: string) => void
  getLogTraceId: () => string
  setLogTraceId: (id: string) => void
}

/**
 * 为单次深章生成绑定可观测性输出路径与 runTraceId，并返回幂等 restore 函数。
 * restore 仅在全局 traceId 仍等于本次 runTraceId 时回退先前值，避免覆盖并发或后续任务的 traceId。
 */
export function bindDeepChapterObservability(
  projectPath: string,
  chapterNumber: number | undefined,
  sink: DeepChapterObservabilitySink,
): { runTraceId: string; restoreTrace: () => void } {
  const normalizedRoot = projectPath.replace(/\\/g, "/")
  sink.setMetricsFilePath(`${normalizedRoot}/.novel/metrics.jsonl`)
  sink.setContinuityMetricsFilePath(`${normalizedRoot}/.novel/continuity-metrics.jsonl`)
  const prevMetricsTraceId = sink.getMetricsTraceId()
  const prevLogTraceId = sink.getLogTraceId()
  const runTraceId = `ch${chapterNumber ?? "?"}`
  sink.setMetricsTraceId(runTraceId)
  sink.setLogTraceId(runTraceId)
  let restored = false
  const restoreTrace = () => {
    if (restored) return
    restored = true
    if (sink.getMetricsTraceId() === runTraceId) sink.setMetricsTraceId(prevMetricsTraceId)
    if (sink.getLogTraceId() === runTraceId) sink.setLogTraceId(prevLogTraceId)
  }
  return { runTraceId, restoreTrace }
}
