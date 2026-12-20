// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 整书质量门优化 — Stage 2 逐章评估-定向返修-复审调度器。
 *
 * 严格约束：
 * 1. 所有候选产出先写 `.novel/book-optimization-drafts/{n}.json`，绝不直写 `wiki/chapters/*.md`；
 * 2. 遵循 `Consistency(P0) > Anti-AI(P1) > Quality(P2)`；每次返修后必经退化守卫与全量复审；
 * 3. `consistency_repair` 模式强制串行并把前序章节修订摘要注入后续章节。
 */

import { readFile } from "@/commands/fs"
import { isRequestCancelledError } from "@/lib/llm-client"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  bookRulesToPromptFragment,
  loadBookRulesReadOnly,
  type BookRules,
} from "../planning/book-rules"
import { findChapterFileByNumber } from "../chapter/chapter-utils"
import { loadUnifiedDeAiSkillPrompt } from "../de-ai/de-ai-adapter"
import { isTransientLlmError, runBatch, runWithBackoff } from "../de-ai-batch/concurrency"
import { formatDualPassPromptFragment, runDeAiDualPass } from "../de-ai/de-ai-dual-pass"
import { buildPreserveDirective, lockProtectedSpans } from "../de-ai/de-ai-preserve-lock"
import { clearBookOptimizationDrafts, listBookOptimizationDrafts, saveBookOptimizationDraft } from "./drafts"
import {
  buildOptimizationRevisionBrief,
  compareOptimizationSnapshots,
  selectOptimizationQueue,
} from "./policy-evaluator"
import { runBookOptimizationPreflight } from "./preflight"
import {
  createBookOptimizationState,
  deriveRemainingOptimizationQueue,
  loadBookOptimizationState,
  resumeBookOptimizationState,
  saveBookOptimizationState,
  updateBookOptimizationState,
} from "./resume"
import {
  buildOptimizationSummary,
  countByStatus,
  countSettled,
  defaultEvaluateChapter,
  defaultNow,
  defaultReviseChapter,
  extractBodyAndTitle,
  generateBatchId,
  type BookOptimizationRunOptions,
  type ChapterEvaluationContext,
  type ChapterEvaluationOutput,
  type ChapterRevisionContext,
} from "./scheduler-eval"
import {
  BOOK_OPTIMIZATION_SCHEMA,
  normalizeBookOptimizationPolicy,
  normalizeBookOptimizationQueue,
  type BookOptimizationChapterState,
  type BookOptimizationChapterStatus,
  type BookOptimizationDraftArtifact,
  type BookOptimizationGateSnapshot,
  type BookOptimizationPolicy,
  type BookOptimizationState,
  type BookOptimizationSummary,
} from "./types"

export type {
  BookOptimizationDeps,
  BookOptimizationRunOptions,
  ChapterEvaluationContext,
  ChapterEvaluationOutput,
  ChapterRevisionContext,
} from "./scheduler-eval"
export {
  acceptBookOptimizationDrafts,
  discardBookOptimizationBatch,
  rejectBookOptimizationDraft,
  type AcceptBookOptimizationOptions,
} from "./scheduler-accept"

interface ChapterWorkerRuntime {
  projectPath: string
  policy: BookOptimizationPolicy
  options: BookOptimizationRunOptions
  state: BookOptimizationState
  bookRules: BookRules | null
  bookRulesHint?: string
  customDeAiSkill?: string
  findChapter: typeof findChapterFileByNumber
  readText: typeof readFile
  evaluate: (ctx: ChapterEvaluationContext) => Promise<ChapterEvaluationOutput>
  revise: (ctx: ChapterRevisionContext) => Promise<string>
  now: () => string
  priorRepairSummaries: string[]
  isPaused: () => boolean
  requestPause: () => void
  updateChapter: (chapterNumber: number, patch: Partial<BookOptimizationChapterState>) => void
  flushPersist: () => Promise<void>
  emitProgress: (
    current: { chapterNumber: number; status: BookOptimizationChapterStatus; message?: string } | null,
  ) => void
}

interface RevisionLoopOutcome {
  aborted: boolean
  bestContent: string
  bestSnapshot: BookOptimizationGateSnapshot
  retriesUsed: number
  degradedRollbackCount: number
  bestPreserveMissing: string[]
  repairNotes: string[]
}

function isAbortError(error: unknown): boolean {
  if (error instanceof Error && isRequestCancelledError(error)) return true
  return error instanceof Error && error.name === "AbortError"
}

function lastItem<T>(arr: readonly T[]): T | undefined {
  return arr.length > 0 ? arr[arr.length - 1] : undefined
}

interface RevisionRoundResult {
  action: "continue" | "stop" | "abort"
  accepted?: boolean
  candidate?: string
  snapshot?: BookOptimizationGateSnapshot
  preserveMissing?: string[]
  degraded?: boolean
  note?: string
}

async function executeSingleRevisionRound(
  rt: ChapterWorkerRuntime,
  chapterNumber: number,
  round: number,
  bestContent: string,
  bestSnapshot: BookOptimizationGateSnapshot,
  beforeEval: ChapterEvaluationOutput,
): Promise<RevisionRoundResult> {
  rt.emitProgress({
    chapterNumber,
    status: "running",
    message: `第 ${chapterNumber} 章第 ${round}/${rt.policy.maxRetriesPerChapter} 轮定向返修`,
  })

  const strictFactLock = rt.policy.p0.factLockMode === "strict"
  const lock = strictFactLock ? lockProtectedSpans(bestContent) : null
  const dualPassHint =
    rt.policy.p1.mode !== "off"
      ? formatDualPassPromptFragment(runDeAiDualPass(bestContent), [])
      : undefined
  const preserveDirective = lock ? buildPreserveDirective(lock.spans) : undefined
  const brief = buildOptimizationRevisionBrief({
    chapterNumber,
    policy: rt.policy,
    snapshot: bestSnapshot,
    preserveDirective,
    dualPassHint,
    bookRulesHint: rt.bookRulesHint,
    priorRepairSummaries:
      rt.policy.p0.factLockMode === "consistency_repair" ? rt.priorRepairSummaries : undefined,
  })

  let rewrittenRaw: string
  try {
    rewrittenRaw = await runWithBackoff(
      () =>
        rt.revise({
          projectPath: rt.projectPath,
          chapterNumber,
          content: lock ? lock.maskedText : bestContent,
          brief,
          policy: rt.policy,
          llmConfig: rt.options.llmConfig,
          customDeAiSkill: rt.customDeAiSkill,
          signal: rt.options.signal,
        }),
      {
        shouldRetry: (error: unknown) => !rt.options.signal?.aborted && !isAbortError(error) && isTransientLlmError(error),
      },
    )
  } catch (err) {
    if (isAbortError(err) || rt.options.signal?.aborted) {
      return { action: "abort" }
    }
    return { action: "stop", note: `第 ${round} 轮返修调用失败：${toErrorMessage(err)}` }
  }

  const candidate = lock ? lock.restore(rewrittenRaw) : rewrittenRaw
  const restoreCheck = lock ? lock.verify(candidate) : { ok: true, missing: [] as string[] }
  const properNounInvariant = lock ? restoreCheck.missing.length === 0 : true

  let afterEval: ChapterEvaluationOutput
  try {
    afterEval = await runWithBackoff(
      () =>
        rt.evaluate({
          projectPath: rt.projectPath,
          chapterNumber,
          content: candidate,
          policy: rt.policy,
          llmConfig: rt.options.llmConfig,
          novelConfig: rt.options.novelConfig,
          bookRules: rt.bookRules,
          contextPack: beforeEval.contextPack,
          signal: rt.options.signal,
        }),
      {
        shouldRetry: (error: unknown) => !rt.options.signal?.aborted && !isAbortError(error) && isTransientLlmError(error),
      },
    )
  } catch (err) {
    if (isAbortError(err) || rt.options.signal?.aborted) {
      return { action: "abort" }
    }
    return { action: "stop", note: `第 ${round} 轮复审失败，保留前版最佳稿：${toErrorMessage(err)}` }
  }

  const comparison = compareOptimizationSnapshots(bestSnapshot, afterEval.snapshot, rt.policy, {
    properNounInvariant,
    afterParseFailed: afterEval.reviewParseFailed,
  })

  if (comparison.worsened) {
    return {
      action: "stop",
      degraded: true,
      note: `第 ${round} 轮触发退化守卫回退：${comparison.reason}`,
    }
  }

  const accepted = !comparison.worsened && (comparison.improved || afterEval.snapshot.overallPassed)
  return {
    action: afterEval.snapshot.overallPassed || comparison.plateau ? "stop" : "continue",
    accepted,
    ...(accepted
      ? {
          candidate,
          snapshot: afterEval.snapshot,
          preserveMissing: restoreCheck.missing,
        }
      : {}),
    note: `第 ${round} 轮：${comparison.reason}`,
  }
}

async function runChapterRevisionLoop(
  rt: ChapterWorkerRuntime,
  chapterNumber: number,
  originalBody: string,
  beforeEval: ChapterEvaluationOutput,
): Promise<RevisionLoopOutcome> {
  let bestContent = originalBody
  let bestSnapshot = beforeEval.snapshot
  let retriesUsed = 0
  let degradedRollbackCount = 0
  let bestPreserveMissing: string[] = []
  const repairNotes: string[] = []

  for (let round = 1; round <= rt.policy.maxRetriesPerChapter; round++) {
    if (rt.options.signal?.aborted) {
      return {
        aborted: true,
        bestContent,
        bestSnapshot,
        retriesUsed,
        degradedRollbackCount,
        bestPreserveMissing,
        repairNotes,
      }
    }
    retriesUsed = round
    const result = await executeSingleRevisionRound(
      rt,
      chapterNumber,
      round,
      bestContent,
      bestSnapshot,
      beforeEval,
    )
    if (result.action === "abort") {
      return {
        aborted: true,
        bestContent,
        bestSnapshot,
        retriesUsed,
        degradedRollbackCount,
        bestPreserveMissing,
        repairNotes,
      }
    }
    if (result.note) repairNotes.push(result.note)
    if (result.degraded) degradedRollbackCount += 1
    if (result.accepted && result.candidate !== undefined && result.snapshot !== undefined) {
      bestContent = result.candidate
      bestSnapshot = result.snapshot
      bestPreserveMissing = result.preserveMissing ?? []
    }
    if (result.action === "stop") break
  }

  return {
    aborted: false,
    bestContent,
    bestSnapshot,
    retriesUsed,
    degradedRollbackCount,
    bestPreserveMissing,
    repairNotes,
  }
}

async function optimizeSingleChapterCore(
  rt: ChapterWorkerRuntime,
  chapterNumber: number,
): Promise<void> {
  const filePath = await rt.findChapter(rt.projectPath, chapterNumber)
  if (!filePath) {
    rt.updateChapter(chapterNumber, { status: "skipped", lastError: "未找到章节文件" })
    rt.emitProgress({ chapterNumber, status: "skipped", message: "未找到章节文件" })
    return
  }

  let rawMarkdown: string
  try {
    rawMarkdown = await rt.readText(filePath)
  } catch (err) {
    rt.updateChapter(chapterNumber, { status: "failed", lastError: toErrorMessage(err) })
    rt.emitProgress({ chapterNumber, status: "failed", message: toErrorMessage(err) })
    return
  }

  const { body: originalBody, title } = extractBodyAndTitle(rawMarkdown, `第 ${chapterNumber} 章`)
  if (!originalBody.trim()) {
    rt.updateChapter(chapterNumber, { status: "skipped", lastError: "章节正文为空" })
    rt.emitProgress({ chapterNumber, status: "skipped", message: "章节正文为空" })
    return
  }

  let beforeEval: ChapterEvaluationOutput
  try {
    beforeEval = await runWithBackoff(
      () =>
        rt.evaluate({
          projectPath: rt.projectPath,
          chapterNumber,
          content: originalBody,
          policy: rt.policy,
          llmConfig: rt.options.llmConfig,
          novelConfig: rt.options.novelConfig,
          bookRules: rt.bookRules,
          signal: rt.options.signal,
        }),
      {
        shouldRetry: (error: unknown) => !rt.options.signal?.aborted && !isAbortError(error) && isTransientLlmError(error),
      },
    )
  } catch (err) {
    if (isAbortError(err) || rt.options.signal?.aborted) {
      rt.updateChapter(chapterNumber, { status: "pending" })
      return
    }
    rt.updateChapter(chapterNumber, { status: "failed", lastError: toErrorMessage(err) })
    rt.emitProgress({ chapterNumber, status: "failed", message: toErrorMessage(err) })
    return
  }

  const before = beforeEval.snapshot
  if (before.overallPassed) {
    rt.updateChapter(chapterNumber, {
      status: "passed",
      retriesUsed: 0,
      before,
      after: before,
    })
    rt.emitProgress({ chapterNumber, status: "passed", message: `第 ${chapterNumber} 章已通过全部质量门` })
    return
  }

  const loop = await runChapterRevisionLoop(rt, chapterNumber, originalBody, beforeEval)
  if (loop.aborted) {
    rt.updateChapter(chapterNumber, { status: "pending", before })
    return
  }

  const finalStatus: "ready" | "manual_review" = loop.bestSnapshot.overallPassed
    ? "ready"
    : "manual_review"
  const timestamp = rt.now()
  const artifact: BookOptimizationDraftArtifact = {
    schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
    batchId: rt.state.batchId,
    chapterNumber,
    sourcePath: filePath,
    title,
    originalContent: rawMarkdown,
    candidateContent: loop.bestContent,
    before,
    after: loop.bestSnapshot,
    retriesUsed: loop.retriesUsed,
    status: finalStatus,
    degradedRollbackCount: loop.degradedRollbackCount,
    preserveMissing: loop.bestPreserveMissing,
    repairNotes: loop.repairNotes,
    createdAt: timestamp,
    updatedAt: timestamp,
  }
  let draftPath: string
  try {
    draftPath = await saveBookOptimizationDraft(rt.projectPath, artifact)
  } catch (err) {
    const message = toErrorMessage(err)
    logger.warn("book-optimization", "saveBookOptimizationDraft failed", {
      chapterNumber,
      error: message,
    })
    rt.updateChapter(chapterNumber, { status: "failed", lastError: message, before })
    rt.emitProgress({ chapterNumber, status: "failed", message })
    return
  }
  rt.updateChapter(chapterNumber, {
    status: finalStatus,
    retriesUsed: loop.retriesUsed,
    before,
    after: loop.bestSnapshot,
    draftPath,
    degradedRollbackCount: loop.degradedRollbackCount,
    preserveMissing: loop.bestPreserveMissing,
  })
  rt.emitProgress({
    chapterNumber,
    status: finalStatus,
    message:
      finalStatus === "ready"
        ? `第 ${chapterNumber} 章已达标并落草稿区`
        : `第 ${chapterNumber} 章未完全达标，已保留最佳稿待人工审阅`,
  })

  if (rt.policy.p0.factLockMode === "consistency_repair" && loop.bestContent !== originalBody) {
    const note = `第 ${chapterNumber} 章（${title}）已执行一致性修订（${lastItem(loop.repairNotes) ?? "已更新草稿"}）`
    rt.priorRepairSummaries.push(note)
  }

  if (finalStatus === "manual_review" && rt.policy.onGateFailure === "pause_batch") {
    rt.requestPause()
  }
}

async function optimizeSingleChapter(
  rt: ChapterWorkerRuntime,
  chapterNumber: number,
): Promise<void> {
  if (rt.options.signal?.aborted || rt.isPaused()) return
  const prevAttempts = rt.state.perChapter[chapterNumber]?.attempts ?? 0
  rt.updateChapter(chapterNumber, {
    status: "running",
    attempts: prevAttempts + 1,
    lastError: undefined,
  })
  rt.emitProgress({ chapterNumber, status: "running", message: `正在评估第 ${chapterNumber} 章质量门` })

  try {
    await optimizeSingleChapterCore(rt, chapterNumber)
  } catch (err) {
    if (isAbortError(err) || rt.options.signal?.aborted) {
      rt.updateChapter(chapterNumber, { status: "pending" })
      return
    }
    const message = toErrorMessage(err)
    logger.error("book-optimization", "optimizeSingleChapter threw unexpectedly", {
      chapterNumber,
      error: message,
    })
    rt.updateChapter(chapterNumber, { status: "failed", lastError: message })
    rt.emitProgress({ chapterNumber, status: "failed", message })
  } finally {
    await rt.flushPersist()
  }
}

async function loadBookOptimizationRulesFailClosed(
  projectPath: string,
  loadRules: typeof loadBookRulesReadOnly,
  readText: typeof readFile,
): Promise<BookRules | null> {
  const result = await loadRules(projectPath, readText, { failOnCorrupt: true })
  if (result.loadError) {
    throw new Error(`书籍规则加载失败（Fail-Closed）：${result.loadError}`)
  }
  if (result.schemaErrors && result.schemaErrors.length > 0) {
    const detail = result.schemaErrors.map((e) => `${e.path}: ${e.message}`).join("；")
    throw new Error(`书籍规则 Schema 校验失败（Fail-Closed）：${detail}`)
  }
  return result.loaded ? result.rules : null
}

async function restorePriorRepairSummaries(
  projectPath: string,
  batchId: string,
): Promise<string[]> {
  const drafts = await listBookOptimizationDrafts(projectPath, batchId).catch((err) => {
    logger.warn("book-optimization", "restorePriorRepairSummaries failed, degrading to empty", {
      projectPath,
      error: toErrorMessage(err),
    })
    return []
  })
  return drafts
    .filter((item) => {
      if (item.batchId !== batchId || item.repairNotes.length === 0) return false
      const originalBody = extractBodyAndTitle(item.originalContent, `第 ${item.chapterNumber} 章`).body
      return item.candidateContent.trim() !== originalBody.trim()
    })
    .sort((a, b) => a.chapterNumber - b.chapterNumber)
    .map(
      (item) =>
        `第 ${item.chapterNumber} 章（${item.title}）已执行一致性修订（${lastItem(item.repairNotes) ?? "已更新草稿"}）`,
    )
}

/**
 * 存在未采纳的整书优化草稿时，若未显式传入 `forceFresh: true` 且当前批次不可续跑，
 * 调度器以 Fail-Closed 方式拒绝新建批次，防止静默清空作者尚未审阅的草稿（REV2-001 / CWE-459）。
 */
export class BookOptimizationUnacceptedDraftsError extends Error {
  readonly code = "UNACCEPTED_BOOK_OPTIMIZATION_DRAFTS" as const
  readonly chapters: readonly number[]

  constructor(chapters: readonly number[]) {
    const sorted = [...new Set(chapters)].sort((a, b) => a - b)
    const preview = sorted.slice(0, 5).map((n) => `第 ${n} 章`).join("、")
    const suffix = sorted.length > 5 ? `等 ${sorted.length} 章` : `（共 ${sorted.length} 章）`
    super(
      `存在未采纳的整书优化草稿：${preview}${suffix}。为防止静默丢失未审阅草稿，已阻止新建批次；请先采纳、驳回或丢弃现有草稿，或显式传入 forceFresh: true 启动新批次。`,
    )
    this.name = "BookOptimizationUnacceptedDraftsError"
    this.chapters = sorted
  }
}

function collectUnacceptedChaptersFromState(state: BookOptimizationState): number[] {
  const chapters: number[] = []
  for (const [key, entry] of Object.entries(state.perChapter)) {
    if (entry.status !== "ready" && entry.status !== "manual_review") continue
    const ch = Number(key)
    if (Number.isSafeInteger(ch) && ch > 0) {
      chapters.push(ch)
    }
  }
  return chapters.sort((a, b) => a - b)
}

async function detectUnacceptedDraftChapters(
  projectPath: string,
  existing: BookOptimizationState | null,
): Promise<number[]> {
  if (existing !== null && existing.schemaVersion === BOOK_OPTIMIZATION_SCHEMA) {
    if (existing.phase === "idle") {
      return []
    }
    const chapters = new Set<number>(collectUnacceptedChaptersFromState(existing))
    const diskDrafts = await listBookOptimizationDrafts(projectPath, existing.batchId)
    for (const draft of diskDrafts) {
      const entry = existing.perChapter[draft.chapterNumber]
      if (entry?.status === "accepted" || entry?.status === "rejected") {
        continue
      }
      chapters.add(draft.chapterNumber)
    }
    return [...chapters].sort((a, b) => a - b)
  }

  // 无有效 status.json 批次状态时，若草稿目录仍残留合法草稿工件，同样保守阻止静默清空。
  const diskDrafts = await listBookOptimizationDrafts(projectPath)
  return [...new Set(diskDrafts.map((draft) => draft.chapterNumber))].sort((a, b) => a - b)
}

function sanitizeBookOptimizationBatchState(state: BookOptimizationState): BookOptimizationState {
  return {
    ...state,
    policy: normalizeBookOptimizationPolicy(state.policy),
    queue: normalizeBookOptimizationQueue(state.queue),
  }
}

async function resolveInitialBatchState(input: {
  projectPath: string
  policy: BookOptimizationPolicy
  admitted: number[]
  forceFresh: boolean
  now: () => string
}): Promise<{
  state: BookOptimizationState
  canResume: boolean
  initialPhase: BookOptimizationState["phase"] | null
}> {
  const existing = input.forceFresh ? null : await loadBookOptimizationState(input.projectPath)
  const canResume =
    existing !== null
    && existing.schemaVersion === BOOK_OPTIMIZATION_SCHEMA
    && existing.phase !== "idle"
    && deriveRemainingOptimizationQueue(existing).length > 0

  if (!canResume && !input.forceFresh) {
    const unacceptedChapters = await detectUnacceptedDraftChapters(input.projectPath, existing)
    if (unacceptedChapters.length > 0) {
      throw new BookOptimizationUnacceptedDraftsError(unacceptedChapters)
    }
  }

  const state: BookOptimizationState = canResume
    ? resumeBookOptimizationState(existing, input.now)
    : createBookOptimizationState({
        batchId: generateBatchId(),
        queue: input.admitted,
        policy: input.policy,
        now: input.now,
      })

  return { state, canResume, initialPhase: existing?.phase ?? null }
}

async function persistResumedBatchState(
  projectPath: string,
  state: BookOptimizationState,
  initialPhase: BookOptimizationState["phase"] | null,
  now: () => string,
): Promise<BookOptimizationState> {
  let blockedChapters: number[] = []
  let discardedSnapshot: BookOptimizationState | null = null
  let alreadyCompletedSnapshot: BookOptimizationState | null = null
  let blockedByConcurrentRunning = false
  let blockedByReplacedBatch = false
  const merged = await updateBookOptimizationState(projectPath, async (current) => {
    if (!current || current.batchId !== state.batchId) {
      if (current && current.schemaVersion === BOOK_OPTIMIZATION_SCHEMA && current.phase === "running") {
        blockedByConcurrentRunning = true
        return null
      }
      const unaccepted = await detectUnacceptedDraftChapters(projectPath, current)
      if (unaccepted.length > 0) {
        blockedChapters = unaccepted
        return null
      }
      // 续跑目标批次已被并发替换或清理，绝不回写锁前旧快照复活过期批次。
      blockedByReplacedBatch = true
      return null
    }
    if (current.phase === "idle") {
      discardedSnapshot = current
      return null
    }
    // 非崩溃恢复路径（锁前并非 running）若在持锁时发现同批次已被并发拉起运行，拒绝重入并保护在途章节。
    if (initialPhase !== "running" && current.phase === "running") {
      blockedByConcurrentRunning = true
      return null
    }
    const normalizedCurrent = sanitizeBookOptimizationBatchState(current)
    if (deriveRemainingOptimizationQueue(normalizedCurrent).length === 0) {
      if (normalizedCurrent.phase === "completed") {
        alreadyCompletedSnapshot = normalizedCurrent
        return null
      }
      return {
        ...normalizedCurrent,
        phase: "completed",
        updatedAt: now(),
      }
    }
    return resumeBookOptimizationState(current, now)
  })
  if (discardedSnapshot) {
    return discardedSnapshot
  }
  if (alreadyCompletedSnapshot) {
    return alreadyCompletedSnapshot
  }
  if (blockedByConcurrentRunning) {
    throw new Error("整书优化已有运行中的并发批次，已中止本次恢复以避免覆盖状态。")
  }
  if (blockedChapters.length > 0) {
    throw new BookOptimizationUnacceptedDraftsError(blockedChapters)
  }
  if (blockedByReplacedBatch) {
    throw new Error("整书优化待续跑批次已被并发替换或清理，已中止本次恢复以避免覆盖当前状态。")
  }
  return merged ?? state
}

async function persistInitialBatchState(
  projectPath: string,
  state: BookOptimizationState,
  canResume: boolean,
  initialPhase: BookOptimizationState["phase"] | null,
  forceFresh: boolean,
  now: () => string,
): Promise<BookOptimizationState> {
  if (canResume) {
    return persistResumedBatchState(projectPath, state, initialPhase, now)
  }

  // 防御性守卫：空队列批次绝不清理既有草稿，也绝不覆写 status.json。
  if (state.queue.length === 0) {
    return state
  }

  if (!forceFresh) {
    let blockedChapters: number[] = []
    const saved = await updateBookOptimizationState(projectPath, async (current) => {
      const unaccepted = await detectUnacceptedDraftChapters(projectPath, current)
      if (unaccepted.length > 0) {
        blockedChapters = unaccepted
        return null
      }
      return state
    })
    if (blockedChapters.length > 0) {
      throw new BookOptimizationUnacceptedDraftsError(blockedChapters)
    }
    if (saved !== null) {
      await clearBookOptimizationDrafts(projectPath)
      return saved
    }
    return state
  }

  const saved = await saveBookOptimizationState(projectPath, state)
  if (saved) {
    await clearBookOptimizationDrafts(projectPath)
  }
  return state
}

export function createChapterStatePersister(
  projectPath: string,
  batchId: string,
  now: () => string,
): {
  persistChapter: (chapterNumber: number, chapterState: BookOptimizationChapterState) => void
  flush: () => Promise<void>
  flushAndFinalize: (
    finalPhase: BookOptimizationState["phase"],
    fallbackState: BookOptimizationState,
  ) => Promise<BookOptimizationState>
} {
  const pendingPatches = new Map<number, BookOptimizationChapterState>()
  const failedPatches = new Map<number, BookOptimizationChapterState>()
  let inFlight: Promise<void> | null = null

  const drain = async (): Promise<void> => {
    while (pendingPatches.size > 0) {
      const batch = new Map<number, BookOptimizationChapterState>(failedPatches)
      for (const [ch, st] of pendingPatches.entries()) {
        batch.set(ch, st)
      }
      pendingPatches.clear()
      try {
        await updateBookOptimizationState(projectPath, (current) => {
          if (!current || current.batchId !== batchId || current.phase === "idle") return null
          let changed = false
          let latestUpdatedAt = current.updatedAt
          const nextPerChapter = { ...current.perChapter }
          for (const [chapterNumber, chapterState] of batch.entries()) {
            const existing = current.perChapter[chapterNumber]
            // 若人工已并发采纳或驳回该章，绝不被迟到的调度器快照覆盖
            if (existing && (existing.status === "accepted" || existing.status === "rejected")) {
              continue
            }
            nextPerChapter[chapterNumber] = chapterState
            changed = true
            const ts = chapterState.updatedAt ?? now()
            if (!latestUpdatedAt || ts > latestUpdatedAt) {
              latestUpdatedAt = ts
            }
          }
          if (!changed) return null
          return {
            ...current,
            perChapter: nextPerChapter,
            updatedAt: latestUpdatedAt || now(),
          }
        })
        for (const chapterNumber of batch.keys()) {
          failedPatches.delete(chapterNumber)
        }
      } catch (err) {
        for (const [chapterNumber, chapterState] of batch.entries()) {
          if (!pendingPatches.has(chapterNumber)) {
            failedPatches.set(chapterNumber, chapterState)
          }
        }
        logger.warn("book-optimization", "updateBookOptimizationState failed (retained for retry)", {
          projectPath,
          chapters: [...batch.keys()],
          error: toErrorMessage(err),
        })
        break
      }
    }
  }

  const scheduleDrain = (): void => {
    if (inFlight !== null || pendingPatches.size === 0) return
    const task = drain().finally(() => {
      if (inFlight === task) {
        inFlight = null
      }
      if (pendingPatches.size > 0) {
        scheduleDrain()
      }
    })
    inFlight = task
  }

  const persistChapter = (chapterNumber: number, chapterState: BookOptimizationChapterState): void => {
    pendingPatches.set(chapterNumber, chapterState)
    scheduleDrain()
  }

  const flush = async (): Promise<void> => {
    let retriedFailed = false
    while (inFlight !== null || pendingPatches.size > 0 || (!retriedFailed && failedPatches.size > 0)) {
      if (inFlight === null) {
        if (pendingPatches.size === 0 && failedPatches.size > 0 && !retriedFailed) {
          retriedFailed = true
          for (const [ch, st] of failedPatches.entries()) {
            pendingPatches.set(ch, st)
          }
        }
        scheduleDrain()
      }
      await inFlight
    }
  }

  const flushAndFinalize = async (
    finalPhase: BookOptimizationState["phase"],
    fallbackState: BookOptimizationState,
  ): Promise<BookOptimizationState> => {
    await flush()
    const updatedAt = now()
    const merged = await updateBookOptimizationState(projectPath, (current) => {
      if (!current || current.batchId !== batchId || current.phase === "idle") return null
      const nextPerChapter = { ...current.perChapter }
      const reconcileChapter = (ch: number, candidate: BookOptimizationChapterState): void => {
        const existing = nextPerChapter[ch]
        if (existing && (existing.status === "accepted" || existing.status === "rejected")) return
        nextPerChapter[ch] = candidate
      }
      for (const [ch, st] of failedPatches.entries()) {
        reconcileChapter(ch, st)
      }
      for (const [key, fallbackEntry] of Object.entries(fallbackState.perChapter)) {
        const ch = Number(key)
        const existing = nextPerChapter[ch]
        if (
          !existing ||
          existing.status === "pending" ||
          existing.status === "running"
        ) {
          reconcileChapter(ch, fallbackEntry)
        }
      }
      return {
        ...current,
        perChapter: nextPerChapter,
        phase: finalPhase,
        updatedAt,
      }
    })
    failedPatches.clear()
    return merged ?? fallbackState
  }
  return { persistChapter, flush, flushAndFinalize }
}

/**
 * 执行整书质量门优化批次（支持断点续跑、预算硬顶、Draft-first 与退化守卫）。
 */
export async function runBookOptimization(
  projectPath: string,
  options: BookOptimizationRunOptions,
): Promise<BookOptimizationSummary> {
  const deps = options.deps ?? {}
  const now = deps.now ?? defaultNow
  const startedAt = now()
  const startedMs = Date.now()
  const policy = normalizeBookOptimizationPolicy(options.policy)

  const runPreflight = deps.runPreflight ?? runBookOptimizationPreflight
  const preflight = options.preflight ?? (await runPreflight(projectPath, policy))
  const selection = selectOptimizationQueue(preflight, policy)
  const skippedByBudget = selection.skippedByBudget.length

  const forceFresh = options.forceFresh === true
  const resolved = await resolveInitialBatchState({
    projectPath,
    policy,
    admitted: selection.admitted,
    forceFresh,
    now,
  })
  let state = sanitizeBookOptimizationBatchState(resolved.state)
  const { canResume, initialPhase } = resolved
  const initialPolicy = state.policy

  const remaining = deriveRemainingOptimizationQueue(state)
  if (remaining.length === 0) {
    state.phase = "completed"
    state.updatedAt = now()
    return buildOptimizationSummary(state, skippedByBudget, startedAt, startedMs, now)
  }

  const loadRules = deps.loadBookRulesReadOnly ?? loadBookRulesReadOnly
  const [bookRules, customDeAiSkill, priorRepairSummaries] = await Promise.all([
    loadBookOptimizationRulesFailClosed(projectPath, loadRules, deps.readFile ?? readFile),
    initialPolicy.p1.useDeAiSkill
      ? loadUnifiedDeAiSkillPrompt(projectPath, "整书优化去AI味", undefined).catch((err) => {
          logger.warn("book-optimization", "loadUnifiedDeAiSkillPrompt failed, degrading to null", {
            projectPath,
            error: toErrorMessage(err),
          })
          return null
        })
      : Promise.resolve(null),
    canResume && initialPolicy.p0.factLockMode === "consistency_repair"
      ? restorePriorRepairSummaries(projectPath, state.batchId)
      : Promise.resolve([]),
  ])

  state = sanitizeBookOptimizationBatchState(
    await persistInitialBatchState(projectPath, state, canResume, initialPhase, forceFresh, now),
  )
  const activePolicy = state.policy
  const effectiveRemaining = deriveRemainingOptimizationQueue(state)
  if (state.phase === "idle" || effectiveRemaining.length === 0) {
    return buildOptimizationSummary(state, skippedByBudget, startedAt, startedMs, now)
  }
  const persister = createChapterStatePersister(projectPath, state.batchId, now)

  let pauseRequested = false
  const rt: ChapterWorkerRuntime = {
    projectPath,
    policy: activePolicy,
    options,
    state,
    bookRules,
    bookRulesHint: bookRules ? bookRulesToPromptFragment(bookRules) : undefined,
    customDeAiSkill: customDeAiSkill ?? undefined,
    findChapter: deps.findChapterFileByNumber ?? findChapterFileByNumber,
    readText: deps.readFile ?? readFile,
    evaluate: deps.evaluateChapter ?? defaultEvaluateChapter,
    revise: deps.reviseChapter ?? defaultReviseChapter,
    now,
    priorRepairSummaries,
    isPaused: () => pauseRequested,
    requestPause: () => {
      pauseRequested = true
    },
    updateChapter: (chapterNumber, patch) => {
      const prev = state.perChapter[chapterNumber] ?? {
        status: "pending" as const,
        attempts: 0,
        retriesUsed: 0,
      }
      const timestamp = now()
      const nextChapter: BookOptimizationChapterState = {
        ...prev,
        ...patch,
        updatedAt: timestamp,
      }
      state.perChapter[chapterNumber] = nextChapter
      state.updatedAt = timestamp
      persister.persistChapter(chapterNumber, nextChapter)
    },
    flushPersist: () => persister.flush(),
    emitProgress: (current) => {
      if (!options.onProgress) return
      try {
        options.onProgress({
          phase: state.phase,
          done: countSettled(state),
          total: state.queue.length,
          passed: countByStatus(state, ["passed"]),
          ready: countByStatus(state, ["ready", "accepted"]),
          manualReview: countByStatus(state, ["manual_review"]),
          failed: countByStatus(state, ["failed"]),
          skipped: countByStatus(state, ["skipped"]),
          current,
          updatedAt: now(),
        })
      } catch (err) {
        logger.warn("book-optimization", "onProgress callback threw (non-fatal)", {
          error: toErrorMessage(err),
        })
      }
    },
  }

  const concurrency =
    activePolicy.p0.factLockMode === "consistency_repair" || activePolicy.executionOrder === "serial"
      ? 1
      : activePolicy.concurrency
  await runBatch(
    effectiveRemaining,
    (chapterNumber) => optimizeSingleChapter(rt, chapterNumber),
    {
      concurrency,
      signal: options.signal,
      onWorkerError: (chapterNumber, err) => {
        const message = toErrorMessage(err)
        rt.updateChapter(chapterNumber, { status: "failed", lastError: message })
        rt.emitProgress({ chapterNumber, status: "failed", message })
      },
    },
  )

  const finalPhase: BookOptimizationState["phase"] =
    options.signal?.aborted || pauseRequested ? "paused" : "completed"
  state.phase = finalPhase
  state.updatedAt = now()
  const finalState = await persister.flushAndFinalize(finalPhase, state)
  rt.emitProgress(null)
  return buildOptimizationSummary(finalState, skippedByBudget, startedAt, startedMs, now)
}
