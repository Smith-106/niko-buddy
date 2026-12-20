// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 整书质量门优化 — `.novel/status.json` 的 `book_optimization` 读写与断点恢复。
 *
 * 契约：
 * - 统一走 `updateNovelSessionStatus` 串行锁与 `buildNextStatus` 线穿（ADR-31）；
 * - 若为新导入旧书且尚无 `status.json`，初始化合法空闲基线后写入 `book_optimization`，
 *   确保旧书场景同样具备崩溃恢复能力且不制造悬挂草稿假象。
 */

import { emptyDecisionGates } from "../chapter/deep-chapter-decision-gates"
import {
  buildNextStatus,
  createNovelSessionId,
  loadNovelSessionStatus,
  updateNovelSessionStatus,
  type NovelSessionStatus,
} from "../novel-session-status"
import {
  BOOK_OPTIMIZATION_SCHEMA,
  normalizeBookOptimizationPolicy,
  normalizeBookOptimizationQueue,
  type BookOptimizationPolicy,
  type BookOptimizationState,
} from "./types"

function createBootstrapSessionStatus(now: string): NovelSessionStatus {
  return {
    schema_version: "1",
    session_id: createNovelSessionId(),
    source: "deep_chapter_generation",
    created_at: now,
    updated_at: now,
    status: "idle",
    active_step_index: null,
    current_task: {
      task_id: "book-optimization-bootstrap",
      conversation_id: "book-optimization-bootstrap",
      user_request: "book-optimization",
      checkpoint_stage: "started",
      status: "idle",
    },
    draft: {
      draft_id: "book-optimization-bootstrap",
      file_path: "",
      draft_status: "superseded",
      updated_at: now,
    },
    decision_gates: emptyDecisionGates(),
    evidence_refs: [],
  }
}

export async function loadBookOptimizationState(
  projectPath: string,
): Promise<BookOptimizationState | null> {
  const status = await loadNovelSessionStatus(projectPath)
  return status?.book_optimization ?? null
}

export type BookOptimizationStateMutator = (
  current: BookOptimizationState | null,
) => BookOptimizationState | null | Promise<BookOptimizationState | null>

/**
 * 在 `session-status` 串行互斥锁内原子读取并增量合并 `status.json` 的 `book_optimization` 字段。
 *
 * - `mutator` 在锁内接收最新持久化快照（不存在时为 `null`）；返回 `null` 则跳过写入；
 * - 若为新导入旧书尚无 `status.json`，初始化合法空闲基线后写入 `book_optimization`。
 */
export async function updateBookOptimizationState(
  projectPath: string,
  mutator: BookOptimizationStateMutator,
): Promise<BookOptimizationState | null> {
  let saved: BookOptimizationState | null = null
  const updated = await updateNovelSessionStatus(projectPath, async (currentStatus) => {
    const nextState = await mutator(currentStatus?.book_optimization ?? null)
    if (!nextState) return null
    saved = nextState
    const base = currentStatus ?? createBootstrapSessionStatus(nextState.updatedAt)
    return buildNextStatus(base, {
      updated_at: nextState.updatedAt,
      status: base.status,
      book_optimization: nextState,
    })
  })
  return updated !== null ? saved : null
}

/** 原子持久化整书优化批次状态至 `.novel/status.json`。 */
export async function saveBookOptimizationState(
  projectPath: string,
  state: BookOptimizationState,
): Promise<boolean> {
  const updated = await updateBookOptimizationState(projectPath, () => state)
  return updated !== null
}

export function createBookOptimizationState(input: {
  batchId: string
  queue: number[]
  policy: BookOptimizationPolicy
  now?: () => string
}): BookOptimizationState {
  const timestamp = (input.now ?? (() => new Date().toISOString()))()
  return {
    schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
    batchId: input.batchId,
    phase: "running",
    policy: normalizeBookOptimizationPolicy(input.policy),
    startedAt: timestamp,
    updatedAt: timestamp,
    queue: normalizeBookOptimizationQueue(input.queue),
    perChapter: {},
  }
}

/**
 * 派生断点恢复队列：仅 `pending` / `failed` / `running`（中断残留）重新入队；
 * `passed` / `ready` / `manual_review` / `accepted` / `rejected` / `skipped` 均跳过。
 */
export function deriveRemainingOptimizationQueue(state: BookOptimizationState): number[] {
  return normalizeBookOptimizationQueue(state.queue).filter((chapterNumber) => {
    const chapter = state.perChapter[chapterNumber]
    if (!chapter) return true
    return chapter.status === "pending" || chapter.status === "failed" || chapter.status === "running"
  })
}

/** 将中断残留的 `running` 章节复位为 `pending`，重新归一化策略与队列边界并重启批次为 `running`。 */
export function resumeBookOptimizationState(
  state: BookOptimizationState,
  now: () => string = () => new Date().toISOString(),
): BookOptimizationState {
  const perChapter: BookOptimizationState["perChapter"] = {}
  for (const [key, chapter] of Object.entries(state.perChapter)) {
    perChapter[Number(key)] =
      chapter.status === "running" ? { ...chapter, status: "pending" } : chapter
  }
  return {
    ...state,
    phase: "running",
    policy: normalizeBookOptimizationPolicy(state.policy),
    queue: normalizeBookOptimizationQueue(state.queue),
    perChapter,
    updatedAt: now(),
  }
}
