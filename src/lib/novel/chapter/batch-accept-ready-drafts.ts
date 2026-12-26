// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 按章号顺序一键批量采纳全部 `ready` 达标草稿并顺序巩固记忆。
 *
 * 设计约束：
 * - 严格串行（`for ... await`），确保章号顺序与记忆/时光机快照因果顺序一致；
 * - 每章采纳前可注入 `recordGuard` 落时光机快照与不可关闭审计行；
 * - 支持 `onProgress` 进度回调与 `stopOnError`（默认 `true`，遇错即停避免后续章因果断层）。
 */

import type { ChapterDraft } from "@/lib/novel/control-plane"
import { toErrorMessage } from "@/lib/utils"

import { getDraftGateStatus, readDraftChapterNumber } from "./draft-manager"

export interface BatchAcceptProgressEvent {
  index: number
  total: number
  draftId: string
  chapterName: string
  chapterNumber: number | null
  status: "starting" | "succeeded" | "failed"
  error?: string
}

export interface BatchAcceptItemResult {
  draftId: string
  chapterName: string
  chapterNumber: number | null
  ok: boolean
  formalChapterPath?: string
  stagedSnapshotCommitted?: boolean
  error?: string
}

export interface BatchAcceptSummary {
  total: number
  succeeded: number
  failed: number
  stoppedEarly: boolean
  items: BatchAcceptItemResult[]
}

export interface BatchAcceptReadyDraftsInput {
  drafts: readonly ChapterDraft[]
  acceptOne: (draft: ChapterDraft, chapterNumber: number | null) => Promise<{
    formalChapterPath?: string
    stagedSnapshotCommitted?: boolean
  }>
  onProgress?: (event: BatchAcceptProgressEvent) => void
  stopOnError?: boolean
}

function isReadyDraft(draft: ChapterDraft): boolean {
  if (draft.status !== "draft" || draft.partial === true) return false
  if (draft.adoptionGate == null) {
    return draft.sourceConversationId === "manual"
  }
  return getDraftGateStatus(draft) === "passed"
}

/** 筛选每章最新的 `ready` 达标草稿，并严格按章号升序排序。 */
export function selectOrderedReadyDrafts(drafts: readonly ChapterDraft[]): ChapterDraft[] {
  const byChapter = new Map<string, ChapterDraft>()
  for (const draft of drafts) {
    if (!isReadyDraft(draft)) continue
    const num = readDraftChapterNumber(draft.chapterName)
    const key = num !== undefined ? `ch:${num}` : `name:${draft.chapterName.trim()}`
    const prev = byChapter.get(key)
    if (
      !prev
      || draft.createdAt > prev.createdAt
      || (draft.createdAt === prev.createdAt && (draft.revisionRound ?? 0) > (prev.revisionRound ?? 0))
    ) {
      byChapter.set(key, draft)
    }
  }
  return Array.from(byChapter.values()).sort((a, b) => {
    const na = readDraftChapterNumber(a.chapterName) ?? Number.MAX_SAFE_INTEGER
    const nb = readDraftChapterNumber(b.chapterName) ?? Number.MAX_SAFE_INTEGER
    return na - nb || a.createdAt - b.createdAt
  })
}

/** 严格按章号顺序串行采纳全部 `ready` 达标草稿。 */
export async function acceptAllReadyDraftsSequentially(
  input: BatchAcceptReadyDraftsInput,
): Promise<BatchAcceptSummary> {
  const ordered = selectOrderedReadyDrafts(input.drafts)
  const stopOnError = input.stopOnError ?? true
  const items: BatchAcceptItemResult[] = []
  let succeeded = 0
  let failed = 0
  let stoppedEarly = false

  for (let i = 0; i < ordered.length; i += 1) {
    const draft = ordered[i]!
    const chapterNumber = readDraftChapterNumber(draft.chapterName) ?? null
    input.onProgress?.({
      index: i + 1,
      total: ordered.length,
      draftId: draft.id,
      chapterName: draft.chapterName,
      chapterNumber,
      status: "starting",
    })
    try {
      const outcome = await input.acceptOne(draft, chapterNumber)
      succeeded += 1
      items.push({
        draftId: draft.id,
        chapterName: draft.chapterName,
        chapterNumber,
        ok: true,
        formalChapterPath: outcome.formalChapterPath,
        stagedSnapshotCommitted: outcome.stagedSnapshotCommitted,
      })
      input.onProgress?.({
        index: i + 1,
        total: ordered.length,
        draftId: draft.id,
        chapterName: draft.chapterName,
        chapterNumber,
        status: "succeeded",
      })
    } catch (err) {
      failed += 1
      const message = toErrorMessage(err)
      items.push({
        draftId: draft.id,
        chapterName: draft.chapterName,
        chapterNumber,
        ok: false,
        error: message,
      })
      input.onProgress?.({
        index: i + 1,
        total: ordered.length,
        draftId: draft.id,
        chapterName: draft.chapterName,
        chapterNumber,
        status: "failed",
        error: message,
      })
      if (stopOnError) {
        stoppedEarly = i + 1 < ordered.length
        break
      }
    }
  }

  return {
    total: ordered.length,
    succeeded,
    failed,
    stoppedEarly,
    items,
  }
}
