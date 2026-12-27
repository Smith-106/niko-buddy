// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * memory-gap-helpers.ts — Wave D 正式记忆断层主动预警（纯函数、零 I/O）。
 *
 * 当已存在多份 ready 草稿（>= 2），但正式章节 / ChapterSnapshot / 情绪曲线
 * arcBeatCount 仍落后或为 0 时，主动发出高优先级 `memoryGapWarning`，
 * 提醒 LanceDB 向量索引、ChapterSnapshot 与 arcBeatCount 尚未吃进正式正文。
 */

import { getDraftGateStatus, readDraftChapterNumber } from "../chapter/draft-manager"
import type { ChapterDraft } from "../lifecycle-types"
import type { NovelSessionStatus } from "../novel-session-status"

export const MEMORY_GAP_READY_DRAFT_THRESHOLD = 2

export interface FormalMemoryGapWarning {
  severity: "high"
  code: "FORMAL_MEMORY_GAP"
  readyDraftCount: number
  finalChapterCount: number
  snapshotCount: number | null
  arcBeatCount: number | null
  affectedSystems: readonly ["lancedb_vector_index", "chapter_snapshots", "emotional_arcs"]
  message: string
  recommendedAction: string
}

export interface ReadyDraftGapStats {
  readyDraftCount: number
  readyDraftIds: string[]
  maxReadyChapterNumber: number
}

/** 统计当前处于 ready 可采纳状态的草稿（兼容 draft frontmatter gate 与 status.json）。 */
export function collectReadyDraftGapStats(
  drafts: readonly ChapterDraft[],
  status?: NovelSessionStatus | null,
): ReadyDraftGapStats {
  const readyDraftIds: string[] = []
  let maxReadyChapterNumber = 0
  for (const draft of drafts) {
    if (draft.status !== "draft" || draft.partial === true) continue
    const gateReady = getDraftGateStatus(draft) === "passed"
    const externalReady = status?.external_draft_states?.[draft.id]?.draft_status === "ready"
    const primaryReady =
      status?.draft?.draft_id === draft.id && status.draft.draft_status === "ready"
    if (!gateReady && !externalReady && !primaryReady) continue
    readyDraftIds.push(draft.id)
    const ch = readDraftChapterNumber(draft.chapterName)
    if (ch !== undefined && ch > maxReadyChapterNumber) {
      maxReadyChapterNumber = ch
    }
  }
  return {
    readyDraftCount: readyDraftIds.length,
    readyDraftIds,
    maxReadyChapterNumber,
  }
}

/**
 * 评估正式记忆断层：
 * - 仅当 `readyDraftCount >= MEMORY_GAP_READY_DRAFT_THRESHOLD`（默认 2）时检查；
 * - 若正式章为 0/落后、快照为 0/落后或情绪曲线节点为 0，输出高优先级预警。
 */
export function evaluateFormalMemoryGapWarning(input: {
  readyDraftCount: number
  finalChapterCount: number
  snapshotCount: number | null
  arcBeatCount: number | null
  maxReadyChapterNumber?: number
}): FormalMemoryGapWarning | null {
  if (input.readyDraftCount < MEMORY_GAP_READY_DRAFT_THRESHOLD) return null

  const finalCount = Math.max(0, Math.floor(input.finalChapterCount))
  const snapCount = input.snapshotCount === null ? null : Math.max(0, Math.floor(input.snapshotCount))
  const beatCount = input.arcBeatCount === null ? null : Math.max(0, Math.floor(input.arcBeatCount))
  const maxReadyCh = Math.max(0, Math.floor(input.maxReadyChapterNumber ?? 0))

  const formalLagging =
    finalCount === 0
    || finalCount < input.readyDraftCount
    || (maxReadyCh > 0 && finalCount < maxReadyCh)
  const snapshotLagging = snapCount !== null && (snapCount === 0 || snapCount < finalCount)
  const arcLagging = beatCount !== null && beatCount === 0

  if (!formalLagging && !snapshotLagging && !arcLagging) return null

  const snapLabel = snapCount === null ? "未知" : String(snapCount)
  const beatLabel = beatCount === null ? "未知" : String(beatCount)
  return {
    severity: "high",
    code: "FORMAL_MEMORY_GAP",
    readyDraftCount: input.readyDraftCount,
    finalChapterCount: finalCount,
    snapshotCount: snapCount,
    arcBeatCount: beatCount,
    affectedSystems: ["lancedb_vector_index", "chapter_snapshots", "emotional_arcs"],
    message: `检测到正式记忆断层：已有 ${input.readyDraftCount} 份 ready 草稿，但正式章（${finalCount}）、ChapterSnapshot（${snapLabel}）、情绪曲线 arcBeatCount（${beatLabel}）仍落后或为 0；LanceDB 向量索引、ChapterSnapshot 与 arcBeatCount 尚未吃进正式正文。`,
    recommendedAction:
      "请立即打开草稿抽屉执行「批量采纳达标」，并确认已完成快照与记忆回填。",
  }
}
