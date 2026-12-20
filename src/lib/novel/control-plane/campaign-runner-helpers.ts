// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 预演式批量战役单章执行与巡航仲裁辅助模块。
 */

import type { LlmConfig, NovelConfig } from "@/types/app-config"
import { logger, toErrorMessage } from "@/lib/utils"
import { countChapterBodyWords } from "@/lib/chapter-word-count"
import type { OutlineModel } from "../planning/outline-model"
import type {
  CampaignChapterResult,
  CampaignOverlappedDraft,
  CampaignReport,
  CampaignRunOptions,
} from "./campaign-runner"
import type { PausedChapterDecision } from "../kernel/cruise-wiring"
import { decideDraftAdoptionGate } from "../chapter/deep-chapter-decision-gates"
import { runDeepChapterGeneration } from "../chapter/deep-chapter-generation"
import { digestManagedDraftBody } from "../novel-session-status"
import type { PipelineTimingCollector } from "../pipeline/pipeline-concurrency"

/** 统计章节正文字数（统一复用 chapter-word-count 单源口径）。 */
export function countWords(text: string): number {
  return countChapterBodyWords(text)
}

/** `campaign-runner` 注入给单章辅助流程的回调函数集合，避免模块环依赖。 */
export interface CampaignChapterExecutionDeps {
  batchAccept: (
    projectPath: string,
    chapterResults: CampaignChapterResult[],
    options?: {
      autoIngest?: boolean
      llmConfig?: LlmConfig
      novelConfig?: NovelConfig
      incubationSkeletons?: ReadonlyMap<string, string>
    },
  ) => Promise<{ acceptedCount: number; ingestedCount: number }>
  persistPendingDraft: (
    pp: string,
    chapterNumber: number,
    genResult: CampaignOverlappedDraft["genResult"],
    attemptStatus: CampaignChapterResult["status"],
    reviewedBodySha256?: string,
  ) => Promise<{ draftId?: string; draftPath?: string }>
  recordStageMetric: (
    pp: string,
    chapterNumber: number,
    result: CampaignChapterResult,
    t0: number,
  ) => Promise<void>
  resolveArbitration: (
    chapterNum: number,
    current: number,
    total: number,
    activeResult: CampaignChapterResult,
    arbitrationProvider: CampaignRunOptions["arbitrationProvider"],
    onProgress: CampaignRunOptions["onProgress"],
  ) => Promise<PausedChapterDecision | null>
  describePause: (result: CampaignChapterResult) => string
}

/** 单章执行上下文参数。 */
export interface ExecuteCampaignChapterParams {
  pp: string
  currentChapterNum: number
  current: number
  total: number
  requestText: string
  llmConfig: LlmConfig
  novelConfig: NovelConfig
  genre?: string
  dismantlingDirective?: string
  dismantlingStructureDirective?: string
  canAutoAccept: boolean
  incubationSkeletons?: ReadonlyMap<string, string>
  enableTimingTrace?: boolean
  timing: PipelineTimingCollector
  onProgress?: CampaignRunOptions["onProgress"]
  signal?: AbortSignal
  onWordsCounted: (words: number) => void
}

async function tryAutoAcceptCampaignChapter(
  params: ExecuteCampaignChapterParams,
  genResult: CampaignOverlappedDraft["genResult"],
  finalTxt: string,
  words: number,
  reviewedBodySha256: string,
  batchAccept: CampaignChapterExecutionDeps["batchAccept"],
): Promise<{ isAutoAccepted: boolean; isAutoIngested: boolean }> {
  const { pp, currentChapterNum, current, total, llmConfig, novelConfig, incubationSkeletons, onProgress } = params
  onProgress?.({
    stage: "auto-accepting",
    current,
    total,
    message: `[第 ${currentChapterNum} 章] 门控全绿，全自动巡航正在提交晋升并摄取事实库...`,
  })
  try {
    const acceptRes = await batchAccept(
      pp,
      [
        {
          chapterNumber: currentChapterNum,
          content: finalTxt,
          taskBrief: genResult.taskBrief,
          draftContent: genResult.draftContent,
          reviewResults: genResult.reviewResults,
          decisionGates: genResult.decisionGates,
          reviewedBodySha256,
          revised: genResult.revised,
          wordCount: words,
          status: "ready",
        },
      ],
      { autoIngest: true, llmConfig, novelConfig, incubationSkeletons },
    )
    return { isAutoAccepted: acceptRes.acceptedCount > 0, isAutoIngested: acceptRes.ingestedCount > 0 }
  } catch (acceptErr) {
    console.warn(`[campaign-runner] 第 ${currentChapterNum} 章全自动巡航晋升失败:`, acceptErr)
    return { isAutoAccepted: false, isAutoIngested: false }
  }
}

/**
 * 执行单章深度生成、门控状态映射、可选巡航自动晋升及待审草稿持久化。
 */
async function executeCampaignChapterAttempt(
  params: ExecuteCampaignChapterParams,
  deps: Pick<CampaignChapterExecutionDeps, "batchAccept" | "persistPendingDraft">,
): Promise<CampaignChapterResult> {
  const { pp, currentChapterNum, current, total, requestText, llmConfig, novelConfig } = params
  const effectiveGenre = params.genre ?? novelConfig.genre
  const genResult = await runDeepChapterGeneration(
    {
      projectPath: pp,
      userRequest: requestText,
      chapterNumber: currentChapterNum,
      ...(effectiveGenre ? { genre: effectiveGenre } : {}),
      llmConfig,
      novelConfig,
      dismantlingStructureDirective: params.dismantlingStructureDirective,
      dismantlingReferenceDirective: params.dismantlingDirective,
      ...(params.enableTimingTrace ? { enableTimingTrace: true, timingCollector: params.timing } : {}),
    },
    {
      onThinking: (thinking) => {
        params.onProgress?.({
          stage: "thinking",
          current,
          total,
          message: `[第 ${currentChapterNum} 章] ${thinking.slice(0, 80)}`,
        })
      },
    },
    undefined,
    params.signal,
  )

  const finalTxt = genResult.finalContent
  const words = countWords(finalTxt)
  params.onWordsCounted(words)

  const attemptStatus: CampaignChapterResult["status"] = genResult.manualReviewRequired
    ? "blocked"
    : genResult.partial
      ? "partial"
      : "ready"
  const reviewedBodySha256 =
    attemptStatus === "ready"
    && finalTxt.trim().length > 0
    && decideDraftAdoptionGate(genResult.decisionGates, { reviewed: genResult.finalConsistencyReviewed === true }) === "passed"
      ? await digestManagedDraftBody(currentChapterNum, finalTxt)
      : undefined

  const { isAutoAccepted, isAutoIngested } =
    params.canAutoAccept && reviewedBodySha256
      ? await tryAutoAcceptCampaignChapter(params, genResult, finalTxt, words, reviewedBodySha256, deps.batchAccept)
      : { isAutoAccepted: false, isAutoIngested: false }

  const { draftId, draftPath } = isAutoAccepted
    ? {}
    : await deps.persistPendingDraft(pp, currentChapterNum, genResult, attemptStatus, reviewedBodySha256)

  const realTokenCost =
    genResult.llmCacheTelemetry
    && Number.isFinite(genResult.llmCacheTelemetry.totalTokens)
    && genResult.llmCacheTelemetry.totalTokens > 0
      ? genResult.llmCacheTelemetry.totalTokens
      : undefined

  return {
    chapterNumber: currentChapterNum,
    content: finalTxt,
    taskBrief: genResult.taskBrief,
    draftContent: genResult.draftContent,
    decisionGates: genResult.decisionGates,
    reviewedBodySha256,
    reviewResults: genResult.reviewResults,
    revised: genResult.revised,
    wordCount: words,
    ...(realTokenCost !== undefined ? { tokenCost: realTokenCost } : {}),
    ...(genResult.llmCacheTelemetry ? { llmCacheTelemetry: genResult.llmCacheTelemetry } : {}),
    status: attemptStatus,
    autoAccepted: isAutoAccepted,
    autoIngested: isAutoIngested,
    ...(draftId ? { draftId } : {}),
    ...(draftPath ? { draftPath } : {}),
  }
}

/** 巡航拦截与仲裁分支结果。 */
export interface CruiseArbitrationOutcome {
  action: "proceed" | "continue" | "break"
  activeResult: CampaignChapterResult
  stageMetricRecorded: boolean
}

/**
 * 处理巡航未放行章节的仲裁 retry / skip 与安全挂起逻辑。
 */
async function handleCampaignPauseOrArbitration(
  params: {
    pp: string
    currentChapterNum: number
    current: number
    total: number
    chapterT0: number
    canAutoAccept: boolean
    retriedOnce: boolean
    activeResult: CampaignChapterResult
    results: CampaignChapterResult[]
    arbitrationProvider?: CampaignRunOptions["arbitrationProvider"]
    onChapterComplete?: CampaignRunOptions["onChapterComplete"]
    onProgress?: CampaignRunOptions["onProgress"]
    retryAttempt: (revisedBrief: string) => Promise<CampaignChapterResult>
  },
  deps: Pick<CampaignChapterExecutionDeps, "resolveArbitration" | "recordStageMetric" | "describePause">,
): Promise<CruiseArbitrationOutcome> {
  const { pp, currentChapterNum, current, total, chapterT0, canAutoAccept, results, onChapterComplete, onProgress } = params
  let { activeResult } = params
  let retrySucceeded = false

  if (activeResult.status !== "ready") {
    const decision = await deps.resolveArbitration(
      currentChapterNum, current, total, activeResult, params.arbitrationProvider, onProgress,
    )
    if (decision?.disposition === "retry" && decision.taskBrief !== undefined && !params.retriedOnce) {
      onProgress?.({ stage: "arbitration-retry", current, total, message: `[第 ${currentChapterNum} 章] 仲裁指令 retry，正在用修订任务书重跑本章...` })
      const retryResult = await params.retryAttempt(decision.taskBrief)
      results[results.length - 1] = retryResult
      onChapterComplete?.(currentChapterNum, retryResult)
      await deps.recordStageMetric(pp, currentChapterNum, retryResult, chapterT0)
      if (retryResult.status === "ready" && (!canAutoAccept || retryResult.autoAccepted === true)) {
        activeResult = retryResult
        retrySucceeded = true
      } else {
        onProgress?.({ stage: "cruise-paused", current, total, message: `[第 ${currentChapterNum} 章] 重跑后：${deps.describePause(retryResult)}，全自动巡航已安全挂起并等待人工审阅。` })
        return { action: "break", activeResult, stageMetricRecorded: true }
      }
    }
    if (!retrySucceeded && decision?.disposition === "skip") {
      const skippedResult: CampaignChapterResult = { ...activeResult, skipped: true, autoAccepted: false }
      results[results.length - 1] = skippedResult
      onChapterComplete?.(currentChapterNum, skippedResult)
      await deps.recordStageMetric(pp, currentChapterNum, skippedResult, chapterT0)
      onProgress?.({ stage: "arbitration-skip", current, total, message: `[第 ${currentChapterNum} 章] 仲裁指令 skip，本章已标记跳过，全自动巡航继续推进下一章。` })
      return { action: "continue", activeResult, stageMetricRecorded: true }
    }
  }

  if (!retrySucceeded) {
    onProgress?.({
      stage: "cruise-paused",
      current,
      total,
      message: `[第 ${currentChapterNum} 章] ${deps.describePause(activeResult)}，全自动巡航已安全挂起并等待人工审阅。`,
    })
    await deps.recordStageMetric(pp, currentChapterNum, activeResult, chapterT0)
    return { action: "break", activeResult, stageMetricRecorded: true }
  }

  return { action: "proceed", activeResult, stageMetricRecorded: true }
}

/** 构造异常失败章结果。 */
function buildFailedCampaignResult(chapterNumber: number, err: unknown): CampaignChapterResult {
  return {
    chapterNumber,
    content: "",
    taskBrief: "",
    draftContent: "",
    reviewResults: [],
    revised: false,
    wordCount: 0,
    status: "failed",
    error: toErrorMessage(err),
  }
}

/** 汇总战役结束报告与通过率指标。 */
export function buildCampaignFinalReport(params: {
  pp: string
  startChapter: number
  endChapter: number
  total: number
  totalWords: number
  startTime: string
  endTime: string
  canAutoAccept: boolean
  results: CampaignChapterResult[]
  arcSettlementChapters: number[]
  timing: PipelineTimingCollector
}): { allPassed: boolean; report: CampaignReport } {
  const { results, total, canAutoAccept } = params
  const readyCount = results.filter((r) => r.status === "ready").length
  const failedCount = results.filter((r) => r.status === "failed" || r.status === "blocked").length
  const allPassed =
    failedCount === 0
    && readyCount === total
    && (!canAutoAccept || results.every((result) => result.autoAccepted === true))

  return {
    allPassed,
    report: {
      projectPath: params.pp,
      startChapter: params.startChapter,
      endChapter: params.endChapter,
      totalChapters: total,
      completedChapters: results.length,
      totalWords: params.totalWords,
      startTime: params.startTime,
      endTime: params.endTime,
      results,
      arcSettlementTriggered: params.arcSettlementChapters.length > 0,
      arcSettlementChapters: params.arcSettlementChapters,
      ...(params.timing.isEnabled() ? { pipelineTimings: params.timing.snapshot() } : {}),
      summary: { allPassed, readyCount, failedCount },
    },
  }
}

/** 巡航未开启 confirmAutoAccept 时发出只写草稿降级提示。 */
export function notifyCruiseDraftOnlyMode(
  pp: string,
  startChapter: number,
  total: number,
  onProgress?: CampaignRunOptions["onProgress"],
): void {
  logger.warn(
    "campaign-runner",
    "cruiseMode requested without confirmAutoAccept; keeping campaign drafts in ready state",
    { projectPath: pp, startChapter, chapterCount: total },
  )
  onProgress?.({
    stage: "cruise-draft-only",
    current: 0,
    total,
    message: "已开启巡航但未提供 confirmAutoAccept 二次确认，Draft-first 边界已降级为草稿模式：通过门控的章节仅保持 ready 待审态，不自动写入正式章节。",
  })
}

/** 执行单轮战役章迭代（含生成、仲裁/挂起、前情记忆更新与异常兜底）。 */
export async function runCampaignChapterIteration(
  params: {
    pp: string
    idx: number
    currentChapterNum: number
    endChapter: number
    total: number
    previousDraftSummary: string
    options: CampaignRunOptions
    llmConfig: LlmConfig
    novelConfig: NovelConfig
    cruiseMode: boolean
    canAutoAccept: boolean
    outlineModel: OutlineModel | null
    arcSettlementChapters: number[]
    results: CampaignChapterResult[]
    timing: PipelineTimingCollector
    onWordsCounted: (words: number) => void
  },
  deps: CampaignChapterExecutionDeps & {
    resolveInputs: (
      pp: string,
      currentChapterNum: number,
      endChapter: number,
      previousDraftSummary: string,
      opts: CampaignRunOptions,
    ) => Promise<{ userRequest: string; dismantlingDirective?: string; dismantlingStructureDirective?: string }>
    loadLatestSummary: (pp: string) => Promise<string>
    buildCarryover: (input: { chapterNumber: number; content: string; segmentSummary?: string }) => string
    evaluateArcSettlement: (
      pp: string,
      chapterNum: number,
      current: number,
      total: number,
      result: CampaignChapterResult,
      outlineModel: OutlineModel | null,
      explicitArcEnds: readonly number[] | undefined,
      arcSettlementChapters: number[],
      onProgress: CampaignRunOptions["onProgress"],
    ) => Promise<void>
    recordHit: (hit: { path: string; at: number; ok: boolean; detail: string }) => void
  },
): Promise<{ control: "next" | "break"; previousDraftSummary: string }> {
  const { pp, idx, currentChapterNum, endChapter, total, options, llmConfig, novelConfig, cruiseMode, canAutoAccept, results } = params
  let { previousDraftSummary } = params
  const { onChapterStart, onChapterComplete, onProgress, signal, arbitrationProvider, incubationSkeletons, arcEndChapters } = options

  onChapterStart?.(currentChapterNum, idx + 1, total)
  onProgress?.({
    stage: "generating",
    current: idx + 1,
    total,
    message: `正在调度生成第 ${currentChapterNum} 章 (${idx + 1}/${total})...`,
  })
  const chapterT0 = Date.now()
  const { userRequest, dismantlingDirective, dismantlingStructureDirective } = await deps.resolveInputs(
    pp, currentChapterNum, endChapter, previousDraftSummary, options,
  )
  const attemptChapter = (requestText: string): Promise<CampaignChapterResult> =>
    executeCampaignChapterAttempt(
      {
        pp,
        currentChapterNum,
        current: idx + 1,
        total,
        requestText,
        llmConfig,
        novelConfig,
        genre: options.genre,
        dismantlingDirective,
        dismantlingStructureDirective,
        canAutoAccept,
        incubationSkeletons,
        enableTimingTrace: options.enableTimingTrace,
        timing: params.timing,
        onProgress,
        signal,
        onWordsCounted: params.onWordsCounted,
      },
      { batchAccept: deps.batchAccept, persistPendingDraft: deps.persistPendingDraft },
    )

  try {
    let activeResult = await attemptChapter(userRequest)
    let stageMetricRecorded = false
    deps.recordHit({
      path: "src/lib/novel/control-plane/campaign-runner.ts",
      at: Date.now(),
      ok: activeResult.status === "ready",
      detail: `巡航第${currentChapterNum}章 ${activeResult.status}`,
    })
    results.push(activeResult)
    onChapterComplete?.(currentChapterNum, activeResult)

    if (
      (canAutoAccept && (activeResult.status !== "ready" || activeResult.autoAccepted !== true))
      || (cruiseMode && !canAutoAccept && activeResult.status !== "ready")
    ) {
      const outcome = await handleCampaignPauseOrArbitration(
        {
          pp,
          currentChapterNum,
          current: idx + 1,
          total,
          chapterT0,
          canAutoAccept,
          retriedOnce: false,
          activeResult,
          results,
          arbitrationProvider,
          onChapterComplete,
          onProgress,
          retryAttempt: attemptChapter,
        },
        deps,
      )
      activeResult = outcome.activeResult
      stageMetricRecorded = outcome.stageMetricRecorded
      if (outcome.action === "continue") return { control: "next", previousDraftSummary }
      if (outcome.action === "break") return { control: "break", previousDraftSummary }
    }

    if (!stageMetricRecorded) {
      await deps.recordStageMetric(pp, currentChapterNum, activeResult, chapterT0)
    }
    const latestSegmentSummary = await deps.loadLatestSummary(pp)
    previousDraftSummary = deps.buildCarryover({
      chapterNumber: currentChapterNum,
      content: activeResult.content,
      segmentSummary: latestSegmentSummary,
    })
    await deps.evaluateArcSettlement(
      pp, currentChapterNum, idx + 1, total, activeResult, params.outlineModel, arcEndChapters, params.arcSettlementChapters, onProgress,
    )
  } catch (err) {
    const failedResult = buildFailedCampaignResult(currentChapterNum, err)
    results.push(failedResult)
    onChapterComplete?.(currentChapterNum, failedResult)
    await deps.recordStageMetric(pp, currentChapterNum, failedResult, chapterT0)
    if (signal?.aborted || cruiseMode) return { control: "break", previousDraftSummary }
  }
  return { control: "next", previousDraftSummary }
}
