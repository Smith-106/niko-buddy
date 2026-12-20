/**
 * Wave 4 (v2.5.0): 批量去AI味 — status.json de_ai_batch 字段读写与断点恢复。
 *
 * 契约（wave4-adjudication-20260819 Q4）：additive 字段 + buildNextStatus
 * overrides 线穿（ADR-31：不线穿则生命周期函数会静默丢弃该字段）；
 * 计数一律派生（queue 只存顺序、perChapter 只存状态，无双份数组）。
 */

import { logger, toErrorMessage } from "@/lib/utils"
import type { StructuralSignature } from "../planning/narrative-echo-detector"
import {
  buildNextStatus,
  loadNovelSessionStatus,
  updateNovelSessionStatus,
} from "../novel-session-status"
import {
  DE_AI_BATCH_SCHEMA,
  clampDeAiBatchConcurrency,
  isValidDeAiBatchChapterNumber,
  normalizeDeAiBatchQueue,
  type DeAiBatchState,
  type DeAiChapterState,
} from "./types"

const CHAPTER_KEY_REGEX = /^[1-9]\d*$/

function parseValidChapterKey(key: string): number | null {
  if (!CHAPTER_KEY_REGEX.test(key)) return null
  const chapterNumber = Number(key)
  return isValidDeAiBatchChapterNumber(chapterNumber) ? chapterNumber : null
}

function isQueueAlreadyNormalized(
  queue: readonly number[] | undefined,
  normalized: readonly number[],
): boolean {
  if (!Array.isArray(queue) || queue.length !== normalized.length) return false
  for (let i = 0; i < queue.length; i += 1) {
    if (queue[i] !== normalized[i]) return false
  }
  return true
}

function sanitizePerChapter(
  raw: Record<number, DeAiChapterState> | undefined,
  resetRunningToPending: boolean,
): { value: Record<number, DeAiChapterState>; changed: boolean } {
  if (!raw || typeof raw !== "object") {
    return { value: {}, changed: raw !== undefined }
  }
  const next: Record<number, DeAiChapterState> = {}
  let changed = false
  for (const [key, chapter] of Object.entries(raw)) {
    const chapterNumber = parseValidChapterKey(key)
    if (chapterNumber === null || !chapter || typeof chapter !== "object") {
      changed = true
      continue
    }
    if (resetRunningToPending && chapter.status === "running") {
      next[chapterNumber] = { ...chapter, status: "pending" }
      changed = true
    } else {
      next[chapterNumber] = chapter
    }
  }
  return { value: next, changed }
}

function sanitizeEchoSignatures(
  raw: DeAiBatchState["echoSignatures"],
): { value: DeAiBatchState["echoSignatures"]; changed: boolean } {
  if (raw === undefined) return { value: undefined, changed: false }
  if (!raw || typeof raw !== "object") return { value: undefined, changed: true }
  const next: NonNullable<DeAiBatchState["echoSignatures"]> = {}
  let changed = false
  let count = 0
  for (const [key, sig] of Object.entries(raw)) {
    const chapterNumber = parseValidChapterKey(key)
    if (chapterNumber === null || !sig || typeof sig !== "object") {
      changed = true
      continue
    }
    next[chapterNumber] = sig
    count += 1
  }
  return { value: count > 0 || !changed ? next : undefined, changed }
}

/**
 * 归一化批量去AI味状态：去重截断队列、剔除非正整数/越界 perChapter 与 echoSignatures 键、夹紧并发上限。
 * 若原状态已满足全部约束，直接返回原引用（零额外分配）。
 */
export function sanitizeDeAiBatchState(state: DeAiBatchState): DeAiBatchState {
  const concurrency = clampDeAiBatchConcurrency(state.concurrency)
  const queue = normalizeDeAiBatchQueue(state.queue)
  const queueChanged = !isQueueAlreadyNormalized(state.queue, queue)
  const perChapter = sanitizePerChapter(state.perChapter, false)
  const echoSignatures = sanitizeEchoSignatures(state.echoSignatures)
  if (
    concurrency === state.concurrency
    && !queueChanged
    && !perChapter.changed
    && !echoSignatures.changed
  ) {
    return state
  }
  const sanitized: DeAiBatchState = {
    ...state,
    concurrency,
    queue,
    perChapter: perChapter.value,
  }
  if (echoSignatures.value !== undefined) {
    sanitized.echoSignatures = echoSignatures.value
  } else if (Object.prototype.hasOwnProperty.call(sanitized, "echoSignatures")) {
    delete sanitized.echoSignatures
  }
  return sanitized
}

export async function loadDeAiBatchState(projectPath: string): Promise<DeAiBatchState | null> {
  const status = await loadNovelSessionStatus(projectPath)
  const raw = status?.de_ai_batch
  if (!raw || typeof raw !== "object") return null
  return sanitizeDeAiBatchState(raw)
}

export type DeAiBatchStateMutator = (
  current: DeAiBatchState | null,
) => DeAiBatchState | null | Promise<DeAiBatchState | null>

/**
 * 在 `session-status` 串行互斥锁（`updateNovelSessionStatus` → `withProjectLock`）内
 * 原子读取最新 `status.json` 并增量更新 `de_ai_batch` 字段，防止并发 accept/reject/discard 互相覆盖。
 *
 * - `status.json` 不存在时返回 `null`（best-effort，与 `saveDeAiBatchState` 语义一致）；
 * - `mutator` 返回 `null` 时跳过写入并返回 `null`。
 */
export async function updateDeAiBatchState(
  projectPath: string,
  mutator: DeAiBatchStateMutator,
): Promise<DeAiBatchState | null> {
  let saved: DeAiBatchState | null = null
  const updated = await updateNovelSessionStatus(projectPath, async (currentStatus) => {
    if (!currentStatus) return null
    const currentBatch = currentStatus.de_ai_batch && typeof currentStatus.de_ai_batch === "object"
      ? sanitizeDeAiBatchState(currentStatus.de_ai_batch)
      : null
    const nextState = await mutator(currentBatch)
    if (!nextState) return null
    const sanitizedNext = sanitizeDeAiBatchState(nextState)
    saved = sanitizedNext
    return buildNextStatus(currentStatus, {
      updated_at: sanitizedNext.updatedAt,
      status: currentStatus.status,
      de_ai_batch: sanitizedNext,
    })
  })
  return updated !== null ? saved : null
}

/**
 * 持久化批次状态（best-effort）：status.json 不存在（如纯导入书）时返回 false，
 * 批次继续在内存运行，仅断点恢复不可用。
 */
export async function saveDeAiBatchState(projectPath: string, state: DeAiBatchState): Promise<boolean> {
  const updated = await updateDeAiBatchState(projectPath, () => state)
  return updated !== null
}

export function createDeAiBatchState(input: {
  batchId: string
  queue: number[]
  concurrency: number
  genre?: string
  now?: () => string
}): DeAiBatchState {
  const now = input.now ?? (() => new Date().toISOString())
  const timestamp = now()
  return {
    schemaVersion: DE_AI_BATCH_SCHEMA,
    batchId: input.batchId,
    phase: "running",
    concurrency: clampDeAiBatchConcurrency(input.concurrency),
    genre: input.genre,
    startedAt: timestamp,
    updatedAt: timestamp,
    queue: normalizeDeAiBatchQueue(input.queue),
    perChapter: {},
  }
}

/**
 * 派生剩余队列：pending/failed/running（中断残留）重新入队；
 * ready/accepted/rejected/skipped 跳过。
 */
export function deriveRemainingQueue(state: DeAiBatchState): number[] {
  const perChapter = state.perChapter && typeof state.perChapter === "object" ? state.perChapter : {}
  return normalizeDeAiBatchQueue(state.queue).filter((chapterNumber) => {
    const chapter = perChapter[chapterNumber]
    if (!chapter) return true
    return chapter.status === "pending" || chapter.status === "failed" || chapter.status === "running"
  })
}

/** 恢复语义：running（中断残留）→ pending；phase → running；同步归一化队列、并发上限与 perChapter 键。 */
export function resumeDeAiBatchState(
  state: DeAiBatchState,
  now: () => string = () => new Date().toISOString(),
): DeAiBatchState {
  const perChapter = sanitizePerChapter(state.perChapter, true).value
  const echoSignatures = sanitizeEchoSignatures(state.echoSignatures).value
  const resumed: DeAiBatchState = {
    ...state,
    phase: "running",
    concurrency: clampDeAiBatchConcurrency(state.concurrency),
    queue: normalizeDeAiBatchQueue(state.queue),
    perChapter,
    updatedAt: now(),
  }
  if (echoSignatures !== undefined) {
    resumed.echoSignatures = echoSignatures
  } else if (Object.prototype.hasOwnProperty.call(resumed, "echoSignatures")) {
    delete resumed.echoSignatures
  }
  return resumed
}

function defaultResumeNowIso(): string {
  return new Date().toISOString()
}

/**
 * 存在未采纳的批量去AI味草稿且并发检测到其他批次写入时，
 * 调度器以 Fail-Closed 方式拒绝覆盖，防止静默丢失未审阅草稿（DISC-001）。
 */
export class DeAiBatchUnacceptedDraftsError extends Error {
  readonly code = "UNACCEPTED_DE_AI_BATCH_DRAFTS" as const
  readonly chapters: readonly number[]

  constructor(chapters: readonly number[]) {
    const sorted = [...new Set(chapters)].sort((a, b) => a - b)
    const preview = sorted.slice(0, 5).map((n) => `第 ${n} 章`).join("、")
    const suffix = sorted.length > 5 ? `等 ${sorted.length} 章` : `（共 ${sorted.length} 章）`
    super(
      `存在未采纳的批量去AI味草稿：${preview}${suffix}。为防止静默丢失未审阅草稿，已阻止覆盖现有批次；请先采纳、驳回或丢弃现有草稿，或显式传入 forceFresh: true 启动新批次。`,
    )
    this.name = "DeAiBatchUnacceptedDraftsError"
    this.chapters = sorted
  }
}

function collectUnacceptedDeAiChapters(state: DeAiBatchState): number[] {
  const chapters: number[] = []
  for (const [key, entry] of Object.entries(state.perChapter)) {
    if (entry.status !== "ready") continue
    const ch = Number(key)
    if (isValidDeAiBatchChapterNumber(ch)) {
      chapters.push(ch)
    }
  }
  return chapters.sort((a, b) => a - b)
}

function applyDeAiBatchPatchBatch(
  current: DeAiBatchState,
  chapterBatch: ReadonlyMap<number, DeAiChapterState>,
  echoBatch: ReadonlyMap<number, StructuralSignature>,
  now: () => string,
): DeAiBatchState | null {
  let changed = false
  let latestUpdatedAt = current.updatedAt
  const nextPerChapter: DeAiBatchState["perChapter"] = { ...current.perChapter }
  for (const [chapterNumber, chapterState] of chapterBatch.entries()) {
    if (!isValidDeAiBatchChapterNumber(chapterNumber)) continue
    const existing = current.perChapter[chapterNumber]
    // 若人工已并发采纳或驳回该章，绝不被迟到的调度器快照覆盖（DISC-001）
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

  let nextEchoSignatures = current.echoSignatures
  if (echoBatch.size > 0) {
    nextEchoSignatures = { ...(current.echoSignatures ?? {}) }
    for (const [chapterNumber, sig] of echoBatch.entries()) {
      if (!isValidDeAiBatchChapterNumber(chapterNumber)) continue
      nextEchoSignatures[chapterNumber] = sig
      changed = true
    }
  }

  if (!changed) return null
  return {
    ...current,
    perChapter: nextPerChapter,
    ...(nextEchoSignatures !== undefined ? { echoSignatures: nextEchoSignatures } : {}),
    updatedAt: latestUpdatedAt || now(),
  }
}

function reconcileFinalDeAiBatchState(input: {
  current: DeAiBatchState
  failedChapterPatches: ReadonlyMap<number, DeAiChapterState>
  failedEchoPatches: ReadonlyMap<number, StructuralSignature>
  finalPhase: DeAiBatchState["phase"]
  fallbackState: DeAiBatchState
  updatedAt: string
}): DeAiBatchState {
  const { current, failedChapterPatches, failedEchoPatches, finalPhase, fallbackState, updatedAt } = input
  const nextPerChapter: DeAiBatchState["perChapter"] = { ...current.perChapter }
  const reconcileChapter = (ch: number, candidate: DeAiChapterState): void => {
    if (!isValidDeAiBatchChapterNumber(ch)) return
    const existing = nextPerChapter[ch]
    if (existing && (existing.status === "accepted" || existing.status === "rejected")) return
    nextPerChapter[ch] = candidate
  }
  for (const [ch, st] of failedChapterPatches.entries()) {
    reconcileChapter(ch, st)
  }
  for (const [key, fallbackEntry] of Object.entries(fallbackState.perChapter)) {
    const ch = Number(key)
    if (!isValidDeAiBatchChapterNumber(ch)) continue
    const existing = nextPerChapter[ch]
    if (
      !existing
      || existing.status === "pending"
      || existing.status === "running"
      || existing.status === "failed"
    ) {
      reconcileChapter(ch, fallbackEntry)
    }
  }

  let nextEchoSignatures = current.echoSignatures
  if (failedEchoPatches.size > 0 || fallbackState.echoSignatures) {
    nextEchoSignatures = { ...(current.echoSignatures ?? {}) }
    if (fallbackState.echoSignatures) {
      for (const [key, sig] of Object.entries(fallbackState.echoSignatures)) {
        const ch = Number(key)
        if (!isValidDeAiBatchChapterNumber(ch)) continue
        if (!Object.prototype.hasOwnProperty.call(nextEchoSignatures, ch)) {
          nextEchoSignatures[ch] = sig
        }
      }
    }
    for (const [ch, sig] of failedEchoPatches.entries()) {
      if (isValidDeAiBatchChapterNumber(ch)) {
        nextEchoSignatures[ch] = sig
      }
    }
  }

  return {
    ...current,
    perChapter: nextPerChapter,
    ...(nextEchoSignatures !== undefined ? { echoSignatures: nextEchoSignatures } : {}),
    phase: finalPhase,
    updatedAt,
  }
}

async function persistResumedDeAiBatchState(input: {
  projectPath: string
  state: DeAiBatchState
  initialPhase: DeAiBatchState["phase"] | null
  concurrency: number
  now: () => string
}): Promise<DeAiBatchState> {
  const { projectPath, state, initialPhase, concurrency, now } = input
  let mutatorInvoked = false
  let blockedChapters: number[] = []
  let discardedSnapshot: DeAiBatchState | null = null
  let alreadyCompletedSnapshot: DeAiBatchState | null = null
  let blockedByConcurrentRunning = false
  let blockedByReplacedBatch = false

  const merged = await updateDeAiBatchState(projectPath, (current) => {
    mutatorInvoked = true
    if (!current || current.batchId !== state.batchId) {
      if (current && current.schemaVersion === DE_AI_BATCH_SCHEMA && current.phase === "running") {
        blockedByConcurrentRunning = true
        return null
      }
      if (current && current.schemaVersion === DE_AI_BATCH_SCHEMA && current.phase !== "idle") {
        const unaccepted = collectUnacceptedDeAiChapters(current)
        if (unaccepted.length > 0) {
          blockedChapters = unaccepted
          return null
        }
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
    const normalizedCurrent = sanitizeDeAiBatchState(current)
    if (deriveRemainingQueue(normalizedCurrent).length === 0) {
      if (normalizedCurrent.phase === "completed") {
        alreadyCompletedSnapshot = normalizedCurrent
        return null
      }
      return {
        ...normalizedCurrent,
        concurrency,
        phase: "completed",
        updatedAt: now(),
      }
    }
    return resumeDeAiBatchState({ ...normalizedCurrent, concurrency }, now)
  })

  if (discardedSnapshot) return discardedSnapshot
  if (alreadyCompletedSnapshot) return alreadyCompletedSnapshot
  if (blockedByConcurrentRunning) {
    throw new Error("批量去AI味已有运行中的并发批次，已中止本次恢复以避免覆盖状态。")
  }
  if (blockedChapters.length > 0) {
    throw new DeAiBatchUnacceptedDraftsError(blockedChapters)
  }
  if (blockedByReplacedBatch || !mutatorInvoked) {
    throw new Error("批量去AI味待续跑批次已被并发替换或清理，已中止本次恢复以避免覆盖当前状态。")
  }
  return merged ?? state
}

/** 锁内持久化批量去AI味的启动或断点续跑初始状态（DISC-001）。 */
export async function persistInitialDeAiBatchState(input: {
  projectPath: string
  state: DeAiBatchState
  canResume: boolean
  initialPhase: DeAiBatchState["phase"] | null
  initialBatchId: string | null
  forceFresh: boolean
  concurrency: number
  now: () => string
}): Promise<DeAiBatchState> {
  if (input.canResume) {
    return persistResumedDeAiBatchState(input)
  }
  if (input.state.queue.length === 0) {
    return input.state
  }
  if (!input.forceFresh) {
    let blockedByConcurrentRunning = false
    let blockedChapters: number[] = []
    const saved = await updateDeAiBatchState(input.projectPath, (current) => {
      if (current && current.schemaVersion === DE_AI_BATCH_SCHEMA) {
        if (current.phase === "running") {
          blockedByConcurrentRunning = true
          return null
        }
        if (current.phase !== "idle" && current.batchId !== input.initialBatchId) {
          const unaccepted = collectUnacceptedDeAiChapters(current)
          if (unaccepted.length > 0) {
            blockedChapters = unaccepted
            return null
          }
        }
      }
      return input.state
    })
    if (blockedByConcurrentRunning) {
      throw new Error("批量去AI味已有运行中的并发批次，已中止本次启动以避免覆盖状态。")
    }
    if (blockedChapters.length > 0) {
      throw new DeAiBatchUnacceptedDraftsError(blockedChapters)
    }
    return saved ?? input.state
  }
  const saved = await updateDeAiBatchState(input.projectPath, () => input.state)
  return saved ?? input.state
}

/**
 * 批量去AI味增量状态落盘器（DISC-001）：
 * 在 `updateDeAiBatchState` 锁内合并单章与回纹签名补丁，严格校验 batchId 与非 idle 阶段，
 * 永不覆盖人工已并发标记的 accepted / rejected 章节；瞬态写盘失败保留脏补丁供后续重放。
 */
export function createDeAiChapterStatePersister(
  projectPath: string,
  batchId: string,
  now: () => string = defaultResumeNowIso,
): {
  persistChapter: (chapterNumber: number, chapterState: DeAiChapterState) => void
  persistEchoSignature: (chapterNumber: number, signature: StructuralSignature) => void
  flush: () => Promise<void>
  flushAndFinalize: (
    finalPhase: DeAiBatchState["phase"],
    fallbackState: DeAiBatchState,
  ) => Promise<DeAiBatchState>
} {
  const pendingChapters = new Map<number, DeAiChapterState>()
  const failedChapters = new Map<number, DeAiChapterState>()
  const pendingEchos = new Map<number, StructuralSignature>()
  const failedEchos = new Map<number, StructuralSignature>()
  let inFlight: Promise<void> | null = null

  const hasPending = (): boolean => pendingChapters.size > 0 || pendingEchos.size > 0
  const hasFailed = (): boolean => failedChapters.size > 0 || failedEchos.size > 0

  const drain = async (): Promise<void> => {
    while (hasPending()) {
      const chapterBatch = new Map<number, DeAiChapterState>(failedChapters)
      for (const [ch, st] of pendingChapters.entries()) chapterBatch.set(ch, st)
      pendingChapters.clear()

      const echoBatch = new Map<number, StructuralSignature>(failedEchos)
      for (const [ch, sig] of pendingEchos.entries()) echoBatch.set(ch, sig)
      pendingEchos.clear()

      try {
        await updateDeAiBatchState(projectPath, (current) => {
          if (!current || current.batchId !== batchId || current.phase === "idle") return null
          return applyDeAiBatchPatchBatch(current, chapterBatch, echoBatch, now)
        })
        for (const ch of chapterBatch.keys()) failedChapters.delete(ch)
        for (const ch of echoBatch.keys()) failedEchos.delete(ch)
      } catch (err) {
        for (const [ch, st] of chapterBatch.entries()) {
          if (!pendingChapters.has(ch)) failedChapters.set(ch, st)
        }
        for (const [ch, sig] of echoBatch.entries()) {
          if (!pendingEchos.has(ch)) failedEchos.set(ch, sig)
        }
        logger.warn("de-ai-batch", "updateDeAiBatchState failed (retained for retry)", {
          projectPath,
          chapters: [...chapterBatch.keys()],
          error: toErrorMessage(err),
        })
        break
      }
    }
  }

  const scheduleDrain = (): void => {
    if (inFlight !== null || !hasPending()) return
    const task = drain().finally(() => {
      if (inFlight === task) inFlight = null
      if (hasPending()) scheduleDrain()
    })
    inFlight = task
  }

  const persistChapter = (chapterNumber: number, chapterState: DeAiChapterState): void => {
    pendingChapters.set(chapterNumber, chapterState)
    scheduleDrain()
  }

  const persistEchoSignature = (chapterNumber: number, signature: StructuralSignature): void => {
    pendingEchos.set(chapterNumber, signature)
    scheduleDrain()
  }

  const flush = async (): Promise<void> => {
    let retriedFailed = false
    while (inFlight !== null || hasPending() || (!retriedFailed && hasFailed())) {
      if (inFlight === null) {
        if (!hasPending() && hasFailed() && !retriedFailed) {
          retriedFailed = true
          for (const [ch, st] of failedChapters.entries()) pendingChapters.set(ch, st)
          for (const [ch, sig] of failedEchos.entries()) pendingEchos.set(ch, sig)
        }
        scheduleDrain()
      }
      await inFlight
    }
  }

  const flushAndFinalize = async (
    finalPhase: DeAiBatchState["phase"],
    fallbackState: DeAiBatchState,
  ): Promise<DeAiBatchState> => {
    await flush()
    const updatedAt = now()
    const merged = await updateDeAiBatchState(projectPath, (current) => {
      if (!current || current.batchId !== batchId || current.phase === "idle") return null
      return reconcileFinalDeAiBatchState({
        current,
        failedChapterPatches: failedChapters,
        failedEchoPatches: failedEchos,
        finalPhase,
        fallbackState,
        updatedAt,
      })
    })
    failedChapters.clear()
    failedEchos.clear()
    return merged ?? fallbackState
  }

  return { persistChapter, persistEchoSignature, flush, flushAndFinalize }
}
