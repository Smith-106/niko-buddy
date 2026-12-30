// SPDX-License-Identifier: MIT
// 审稿并发双重熔断器：90s 默认超时熔断 + maxBranchFailures=1 级联中止兄弟分支，
// 并返回脱敏耗时与熔断遥测，避免孤儿 LLM 流消耗配额。

import type { LlmConfig, NovelConfig } from "@/types/app-config"
import { logger, toErrorMessage } from "@/lib/utils"
import type { ContextPack } from "../context/context-engine"
import { isReviewParseError, type NovelReviewResult } from "../review/review-adapter"
import type { DimensionReviewResult, SixReviewDimensionKey } from "../review/dimension-review-adapter"
import type { SixDimStatus } from "./deep-chapter-decision-gates"
import type { DeepChapterGenerationDeps } from "./deep-chapter-types"
import type { WorkflowConfig } from "../control-plane/workflow-config-store"

export interface ReviewCircuitBreakerOptions {
  /** 单次审稿超时熔断阈值（毫秒），默认 90_000。 */
  timeoutMs?: number
  /** 允许失败的最大分支数，默认 1（任一分支失败即级联中止兄弟分支）。 */
  maxBranchFailures?: number
}

export interface ReviewExecutionTelemetry {
  mode: "concurrent" | "sequential"
  durationMs: number
  baseDurationMs: number
  sixDimDurationMs: number
  cancelledByCascade: boolean
  breakerTripped: boolean
  breakerReason?: string
}

const DEFAULT_REVIEW_CIRCUIT_BREAKER: Readonly<Required<ReviewCircuitBreakerOptions>> = Object.freeze({
  timeoutMs: 90_000,
  maxBranchFailures: 1,
})

export interface CircuitBreakerReviewParams {
  content: string
  chapterNumber: number | undefined
  projectPath: string
  deps: Pick<DeepChapterGenerationDeps, "reviewChapter" | "runSixDimensionReview">
  signal: AbortSignal | undefined
  contextPack: ContextPack
  priorMechanicalResults: NovelReviewResult[]
  reviewOptions: Record<string, unknown>
  runtimeConfig?: {
    novelConfig?: NovelConfig
    llmConfig?: LlmConfig
    traceRunId?: string
    circuitBreaker?: ReviewCircuitBreakerOptions
    workflowConfig?: WorkflowConfig | null
  }
  onSemanticReviewCompleted: () => void
  onParseError: (parseMessage: string) => void
  mergeSixDim: (
    outcome:
      | { kind: "success"; results: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> }
      | { kind: "failure"; error: unknown }
      | { kind: "skipped" },
    baseReviewResults: NovelReviewResult[],
  ) => {
    reviewResults: NovelReviewResult[]
    dimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
    sixDimStatus: SixDimStatus
    sixDimCoreFailed: boolean
  }
}

export interface CircuitBreakerReviewResult {
  reviewResults: NovelReviewResult[]
  dimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
  reviewParseFailed?: boolean
  semanticReviewCompleted: boolean
  sixDimStatus: SixDimStatus
  sixDimCoreFailed: boolean
  reviewTelemetry: ReviewExecutionTelemetry
}

function createLinkedAbortController(parentSignal?: AbortSignal): {
  controller: AbortController
  cleanup: () => void
} {
  const controller = new AbortController()
  if (!parentSignal) return { controller, cleanup: () => {} }
  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason)
    return { controller, cleanup: () => {} }
  }
  const onParentAbort = () => controller.abort(parentSignal.reason)
  parentSignal.addEventListener("abort", onParentAbort, { once: true })
  return {
    controller,
    cleanup: () => parentSignal.removeEventListener("abort", onParentAbort),
  }
}

async function runWithOptionalTimeout<T>(
  work: () => Promise<T>,
  timeoutMs: number | undefined,
  onTimeout: () => void,
): Promise<T> {
  if (!timeoutMs || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return work()
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          onTimeout()
          reject(new Error(`REVIEW_STAGE_TIMEOUT_${timeoutMs}ms`))
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function createBreakerWarningFinding(reason: string): NovelReviewResult {
  return {
    severity: "warning",
    type: "review_parse_failed",
    message: `审稿并发熔断触发（${reason}），已级联取消兄弟分支并转人工复核`,
    evidence: reason,
    relatedMemory: "deep-chapter-review-circuit-breaker",
    suggestion: "检查模型响应延迟或错误日志后重试审稿；正文未被自动修改。",
  }
}

async function runBaseReviewBranch(
  params: CircuitBreakerReviewParams,
  timeoutMs: number,
  signal: AbortSignal,
  hooks: {
    onSemanticDone: () => void
    onParseError: (msg: string) => void
    onTrip: (reason: string) => void
    onFailure: (reason: string) => void
  },
): Promise<{ results: NovelReviewResult[]; durationMs: number; succeeded: boolean; failed: boolean }> {
  const t0 = Date.now()
  try {
    const mergedOpts = {
      ...params.reviewOptions,
      onSemanticReviewCompleted: () => {
        hooks.onSemanticDone()
        params.onSemanticReviewCompleted()
      },
    }
    const res = await runWithOptionalTimeout(
      () => params.deps.reviewChapter(params.projectPath, params.content, params.chapterNumber, mergedOpts, signal),
      timeoutMs,
      () => hooks.onTrip(`review_timeout_${timeoutMs}ms`),
    )
    return { results: [...(res || [])], durationMs: Date.now() - t0, succeeded: true, failed: false }
  } catch (err) {
    if (isReviewParseError(err)) {
      hooks.onParseError(err.parseMessage)
      params.onParseError(err.parseMessage)
      hooks.onTrip("review_parse_failed")
    } else {
      logger.error("Deep Chapter", "Review branch failed under circuit breaker", { error: toErrorMessage(err) })
      hooks.onFailure("base_review_failed_circuit_open")
    }
    return { results: [], durationMs: Date.now() - t0, succeeded: false, failed: true }
  }
}

async function runSixDimBranch(
  params: CircuitBreakerReviewParams,
  timeoutMs: number,
  signal: AbortSignal,
  hooks: {
    onTrip: (reason: string) => void
  },
): Promise<{
  outcome:
    | { kind: "success"; results: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> }
    | { kind: "failure"; error: unknown }
    | { kind: "skipped" }
  durationMs: number
}> {
  const runSixDim = params.deps.runSixDimensionReview
  if (!runSixDim) return { outcome: { kind: "skipped" }, durationMs: 0 }
  const t0 = Date.now()
  try {
    const res = await runWithOptionalTimeout(
      () => runSixDim({
        projectPath: params.projectPath,
        chapterContent: params.content,
        chapterNumber: params.chapterNumber,
        signal,
        priorReviewResults: params.priorMechanicalResults,
        contextPack: params.contextPack,
        ...(params.runtimeConfig?.novelConfig ? { novelConfig: params.runtimeConfig.novelConfig } : {}),
        ...(params.runtimeConfig?.llmConfig ? { llmConfig: params.runtimeConfig.llmConfig } : {}),
        ...(params.runtimeConfig?.traceRunId ? { traceRunId: params.runtimeConfig.traceRunId } : {}),
        ...(params.runtimeConfig?.workflowConfig !== undefined ? { workflowConfig: params.runtimeConfig.workflowConfig } : {}),
      }),
      timeoutMs,
      () => hooks.onTrip(`six_dim_timeout_${timeoutMs}ms`),
    )
    return {
      outcome: {
        kind: "success",
        results: res as Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>,
      },
      durationMs: Date.now() - t0,
    }
  } catch (err) {
    // BZ-05：非阻断 6 维评估失败不得级联取消 P0 一致性主审（超时熔断仍在上方回调保留）。
    logger.warn("Deep Chapter", "6-dim branch failed under circuit breaker (non-blocking)", { error: toErrorMessage(err) })
    return { outcome: { kind: "failure", error: err }, durationMs: Date.now() - t0 }
  }
}

export async function runReviewWithCircuitBreaker(
  params: CircuitBreakerReviewParams,
): Promise<CircuitBreakerReviewResult> {
  const startedAt = Date.now()
  const opts = params.runtimeConfig?.circuitBreaker
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_REVIEW_CIRCUIT_BREAKER.timeoutMs
  const maxBranchFailures = Math.max(1, opts?.maxBranchFailures ?? DEFAULT_REVIEW_CIRCUIT_BREAKER.maxBranchFailures)
  const { controller, cleanup } = createLinkedAbortController(params.signal)

  let branchFailures = 0
  let breakerTripped = false
  let breakerReason: string | undefined
  let cancelledByCascade = false
  let semanticDone = false
  let parseErrorMsg: string | undefined

  const tripBreaker = (reason: string) => {
    if (breakerTripped) return
    breakerTripped = true
    breakerReason = reason
    cancelledByCascade = true
    controller.abort(new Error(reason))
  }
  const recordBranchFailure = (reason: string) => {
    branchFailures += 1
    if (branchFailures >= maxBranchFailures) tripBreaker(reason)
  }

  try {
    const [baseRes, sixDimRes] = await Promise.all([
      runBaseReviewBranch(params, timeoutMs, controller.signal, {
        onSemanticDone: () => { semanticDone = true },
        onParseError: (msg) => { parseErrorMsg = msg },
        onTrip: tripBreaker,
        onFailure: recordBranchFailure,
      }),
      runSixDimBranch(params, timeoutMs, controller.signal, {
        onTrip: tripBreaker,
      }),
    ])
    const reviewTelemetry: ReviewExecutionTelemetry = {
      mode: "concurrent",
      durationMs: Date.now() - startedAt,
      baseDurationMs: baseRes.durationMs,
      sixDimDurationMs: sixDimRes.durationMs,
      cancelledByCascade,
      breakerTripped,
      ...(breakerReason ? { breakerReason } : {}),
    }

    if (parseErrorMsg !== undefined) {
      return {
        reviewResults: [
          ...params.priorMechanicalResults,
          {
            severity: "warning",
            type: "review_parse_failed",
            message: "审查输出解析失败（重试耗尽），已跳过自动修订以避免误改正文",
            evidence: parseErrorMsg,
            relatedMemory: "review-adapter",
            suggestion: "换用更强模型或检查结构化输出格式后重跑审稿；正文未做任何自动改动。",
          },
        ],
        dimensionResults: {},
        reviewParseFailed: true,
        semanticReviewCompleted: false,
        sixDimStatus: "skipped",
        sixDimCoreFailed: false,
        reviewTelemetry,
      }
    }

    // BZ-05：基于显式 baseRes.succeeded / failed 判断，绝不把 0 缺陷正常通过误判为主审失败。
    if (breakerTripped && (!baseRes.succeeded || baseRes.failed)) {
      const merged = params.mergeSixDim(sixDimRes.outcome, [
        ...params.priorMechanicalResults,
        createBreakerWarningFinding(breakerReason ?? "review_circuit_breaker_open"),
      ])
      return {
        reviewResults: merged.reviewResults,
        dimensionResults: merged.dimensionResults,
        reviewParseFailed: true,
        semanticReviewCompleted: false,
        sixDimStatus: merged.sixDimStatus,
        sixDimCoreFailed: merged.sixDimCoreFailed,
        reviewTelemetry,
      }
    }

    const merged = params.mergeSixDim(sixDimRes.outcome, baseRes.results)
    return {
      reviewResults: merged.reviewResults,
      dimensionResults: merged.dimensionResults,
      semanticReviewCompleted: semanticDone,
      sixDimStatus: merged.sixDimStatus,
      sixDimCoreFailed: merged.sixDimCoreFailed,
      reviewTelemetry,
    }
  } finally {
    cleanup()
  }
}
