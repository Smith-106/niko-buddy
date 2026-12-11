/**
 * Wave 4 (v2.5.0): 批量去AI味 — status.json de_ai_batch 字段读写与断点恢复。
 *
 * 契约（wave4-adjudication-20260819 Q4）：additive 字段 + buildNextStatus
 * overrides 线穿（ADR-31：不线穿则生命周期函数会静默丢弃该字段）；
 * 计数一律派生（queue 只存顺序、perChapter 只存状态，无双份数组）。
 */

import {
  buildNextStatus,
  loadNovelSessionStatus,
  updateNovelSessionStatus,
} from "../novel-session-status"
import { DE_AI_BATCH_SCHEMA, type DeAiBatchState } from "./types"

export async function loadDeAiBatchState(projectPath: string): Promise<DeAiBatchState | null> {
  const status = await loadNovelSessionStatus(projectPath)
  return status?.de_ai_batch ?? null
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
    const nextState = await mutator(currentStatus.de_ai_batch ?? null)
    if (!nextState) return null
    saved = nextState
    return buildNextStatus(currentStatus, {
      updated_at: nextState.updatedAt,
      status: currentStatus.status,
      de_ai_batch: nextState,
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
    concurrency: input.concurrency,
    genre: input.genre,
    startedAt: timestamp,
    updatedAt: timestamp,
    queue: input.queue,
    perChapter: {},
  }
}

/**
 * 派生剩余队列：pending/failed/running（中断残留）重新入队；
 * ready/accepted/rejected/skipped 跳过。
 */
export function deriveRemainingQueue(state: DeAiBatchState): number[] {
  return state.queue.filter((chapterNumber) => {
    const chapter = state.perChapter[chapterNumber]
    if (!chapter) return true
    return chapter.status === "pending" || chapter.status === "failed" || chapter.status === "running"
  })
}

/** 恢复语义：running（中断残留）→ pending；phase → running。 */
export function resumeDeAiBatchState(
  state: DeAiBatchState,
  now: () => string = () => new Date().toISOString(),
): DeAiBatchState {
  const perChapter: DeAiBatchState["perChapter"] = {}
  for (const [key, chapter] of Object.entries(state.perChapter)) {
    perChapter[Number(key)] = chapter.status === "running"
      ? { ...chapter, status: "pending" }
      : chapter
  }
  return { ...state, phase: "running", perChapter, updatedAt: now() }
}
