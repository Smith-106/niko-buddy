// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * draft-concurrency-helpers.ts — Wave D 同章并发写冲突防护与预警（纯函数）。
 *
 * 目标：基于 `expectedSha256` 乐观锁与活跃草稿时间戳，在 `chapter.write` /
 * `draft.patch` / `workflow.next` 暴露同章并发写入冲突预警，防止多写手互相覆盖。
 */

import { externalDraftTargetKey } from "@/lib/novel/chapter"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import { SHA256_HEX_PATTERN } from "./workflow-draft-shared"

/** 默认活跃并发窗口（15 分钟）：窗口内存在同章活跃草稿时抬升为高风险覆写预警。 */
const ACTIVE_CONCURRENCY_WINDOW_MS = 15 * 60 * 1000

export type ConcurrencyWarningCode =
  | "CONCURRENT_ACTIVE_DRAFTS"
  | "RECENT_SIBLING_OVERWRITE_RISK"
  | "STALE_BASE_DRAFT"

export interface SameChapterConcurrencyWarning {
  detected: true
  code: ConcurrencyWarningCode
  severity: "warning"
  targetKey: string
  activeDraftCount: number
  latestDraftId: string
  latestDraftCreatedAt: number
  latestBodySha256: string
  siblingDraftIds: string[]
  elapsedSinceLatestMs: number
  message: string
  recommendedAction: string
}

export function normalizeOptionalExpectedSha256(
  raw: unknown,
  toolName: string,
): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "string") {
    throw new Error(`DRAFT_SHA256_INVALID: ${toolName} 的 expectedSha256 必须是字符串`)
  }
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return undefined
  if (!SHA256_HEX_PATTERN.test(trimmed)) {
    throw new Error(
      `DRAFT_SHA256_INVALID: ${toolName} 的 expectedSha256 必须是合法的 64 位十六进制 SHA-256`,
    )
  }
  return trimmed
}

/** 筛选同章活跃草稿（`status === "draft"`）并按新到旧确定性排序。 */
function findActiveChapterDraftsForTarget(
  drafts: readonly ChapterDraft[],
  projectPath: string,
  targetKey: string,
): ChapterDraft[] {
  if (!Array.isArray(drafts)) return []
  return drafts
    .filter((d) => d.status === "draft" && externalDraftTargetKey(projectPath, d.chapterName) === targetKey)
    .sort(
      (a, b) =>
        b.createdAt - a.createdAt
        || (b.revisionRound ?? 0) - (a.revisionRound ?? 0)
        || b.id.localeCompare(a.id),
    )
}

export interface ChapterWriteConcurrencyOutcome {
  conflictError: string | null
  warning: SameChapterConcurrencyWarning | null
  latestDraftId: string | null
  latestBodySha256: string | null
  activeDraftCount: number
}

/**
 * `chapter.write` 写前同章并发检测：
 * - 若显式传入 `expectedSha256` 且与最新活跃草稿不符，返回 `conflictError`（强拦截）；
 * - 若未传入 `expectedSha256` 但同章已有活跃草稿，返回预警对象（不阻断单写手）；
 * - 若传入匹配且存在多份同章活跃副本，仍返回 `CONCURRENT_ACTIVE_DRAFTS` 预警提示清理。
 */
export async function assessChapterWriteConcurrency(input: {
  projectPath: string
  targetKey: string
  drafts: readonly ChapterDraft[]
  expectedSha256?: string
  nowMs?: number
}): Promise<ChapterWriteConcurrencyOutcome> {
  const sameTarget = findActiveChapterDraftsForTarget(
    input.drafts,
    input.projectPath,
    input.targetKey,
  )
  if (sameTarget.length === 0) {
    return {
      conflictError: null,
      warning: null,
      latestDraftId: null,
      latestBodySha256: null,
      activeDraftCount: 0,
    }
  }

  const nowMs = input.nowMs ?? Date.now()
  const latest = sameTarget[0]!
  const latestSha = (await computeCheckpointDigest(latest.content)).toLowerCase()
  const elapsedMs = Math.max(0, nowMs - latest.createdAt)
  const siblingIds = sameTarget.map((d) => d.id)

  if (input.expectedSha256 !== undefined && latestSha !== input.expectedSha256) {
    return {
      conflictError: `DRAFT_CONCURRENT_WRITE_CONFLICT: 目标章节（${input.targetKey}）已存在较新活跃草稿 ${latest.id}（sha256=${latestSha}，createdAt=${latest.createdAt}），与传入 expectedSha256=${input.expectedSha256} 不一致，已阻止盲写覆盖。请先读取最新草稿或改用 draft.patch 基于最新 sha256 修订。`,
      warning: null,
      latestDraftId: latest.id,
      latestBodySha256: latestSha,
      activeDraftCount: sameTarget.length,
    }
  }

  const inActiveWindow = elapsedMs <= ACTIVE_CONCURRENCY_WINDOW_MS
  const shouldWarn = input.expectedSha256 === undefined || sameTarget.length >= 2
  if (!shouldWarn) {
    return {
      conflictError: null,
      warning: null,
      latestDraftId: latest.id,
      latestBodySha256: latestSha,
      activeDraftCount: sameTarget.length,
    }
  }

  const code: ConcurrencyWarningCode =
    input.expectedSha256 === undefined && inActiveWindow
      ? "RECENT_SIBLING_OVERWRITE_RISK"
      : "CONCURRENT_ACTIVE_DRAFTS"
  const ageMin = Math.round(elapsedMs / 60_000)
  const message =
    code === "RECENT_SIBLING_OVERWRITE_RISK"
      ? `检测到同章（${input.targetKey}）最近 ${ageMin} 分钟内已有活跃草稿 ${latest.id}（共 ${sameTarget.length} 份），且本次未携带 expectedSha256；请确认不存在多写手并发改写同一章。`
      : `检测到同章（${input.targetKey}）存在 ${sameTarget.length} 份活跃草稿（最新：${latest.id}），建议写前携带 expectedSha256=${latestSha.slice(0, 12)} 并归档旧副本。`

  return {
    conflictError: null,
    warning: {
      detected: true,
      code,
      severity: "warning",
      targetKey: input.targetKey,
      activeDraftCount: sameTarget.length,
      latestDraftId: latest.id,
      latestDraftCreatedAt: latest.createdAt,
      latestBodySha256: latestSha,
      siblingDraftIds: siblingIds,
      elapsedSinceLatestMs: elapsedMs,
      message,
      recommendedAction:
        "先调用 workflow.next / draft.read 核对最新草稿 bodySha256 与时间戳，写盘时传入 expectedSha256 或及时归档同章陈旧草稿。",
    },
    latestDraftId: latest.id,
    latestBodySha256: latestSha,
    activeDraftCount: sameTarget.length,
  }
}

/** `draft.patch` 并发检测：若所基于的 parent 不是同章最新活跃草稿，发出 STALE_BASE_DRAFT 预警。 */
export async function assessDraftPatchConcurrency(input: {
  projectPath: string
  targetKey: string
  parent: ChapterDraft
  drafts: readonly ChapterDraft[]
  nowMs?: number
}): Promise<SameChapterConcurrencyWarning | null> {
  const sameTarget = findActiveChapterDraftsForTarget(
    input.drafts,
    input.projectPath,
    input.targetKey,
  )
  if (sameTarget.length <= 1) return null

  const nowMs = input.nowMs ?? Date.now()
  const latest = sameTarget[0]!
  const latestSha = (await computeCheckpointDigest(latest.content)).toLowerCase()
  const elapsedMs = Math.max(0, nowMs - latest.createdAt)
  const isStaleBase = latest.id !== input.parent.id
  const siblingIds = sameTarget.filter((d) => d.id !== input.parent.id).map((d) => d.id)

  if (!isStaleBase && elapsedMs > ACTIVE_CONCURRENCY_WINDOW_MS) {
    return null
  }

  const code: ConcurrencyWarningCode = isStaleBase
    ? "STALE_BASE_DRAFT"
    : "RECENT_SIBLING_OVERWRITE_RISK"
  const message = isStaleBase
    ? `本次 draft.patch 基于较早草稿 ${input.parent.id}，但同章（${input.targetKey}）已存在更新活跃草稿 ${latest.id}（共 ${sameTarget.length} 份），可能造成并发覆盖冲突。`
    : `同章（${input.targetKey}）存在 ${sameTarget.length} 份活跃草稿且最近有并行写入（最新：${latest.id}），请确认未出现多写手竞争。`

  return {
    detected: true,
    code,
    severity: "warning",
    targetKey: input.targetKey,
    activeDraftCount: sameTarget.length,
    latestDraftId: latest.id,
    latestDraftCreatedAt: latest.createdAt,
    latestBodySha256: latestSha,
    siblingDraftIds: siblingIds,
    elapsedSinceLatestMs: elapsedMs,
    message,
    recommendedAction: isStaleBase
      ? `请核对 ${latest.id}（sha256=${latestSha.slice(0, 12)}）内容后决定合并或归档旧副本，避免覆盖最新进展。`
      : "请及时归档同章被替代的陈旧草稿，保持单章唯一活跃草稿头。",
  }
}

export interface WorkflowNextConcurrencySummary {
  activeDraftSha256: string | null
  activeDraftCreatedAt: number | null
  sameChapterActiveDraftCount: number
  concurrencyWarning: SameChapterConcurrencyWarning | null
}

/** `workflow.next` 只读并发状态摘要。 */
export async function assessWorkflowNextConcurrency(input: {
  projectPath: string
  activeDraft?: ChapterDraft
  activeDrafts: readonly ChapterDraft[]
  nowMs?: number
}): Promise<WorkflowNextConcurrencySummary> {
  if (!input.activeDraft) {
    return {
      activeDraftSha256: null,
      activeDraftCreatedAt: null,
      sameChapterActiveDraftCount: 0,
      concurrencyWarning: null,
    }
  }
  const targetKey = externalDraftTargetKey(input.projectPath, input.activeDraft.chapterName)
  const sameTarget = findActiveChapterDraftsForTarget(
    input.activeDrafts,
    input.projectPath,
    targetKey,
  )
  const activeSha = (await computeCheckpointDigest(input.activeDraft.content)).toLowerCase()
  if (sameTarget.length < 2) {
    return {
      activeDraftSha256: activeSha,
      activeDraftCreatedAt: input.activeDraft.createdAt,
      sameChapterActiveDraftCount: sameTarget.length || 1,
      concurrencyWarning: null,
    }
  }

  const nowMs = input.nowMs ?? Date.now()
  const latest = sameTarget[0]!
  const latestSha =
    latest.id === input.activeDraft.id
      ? activeSha
      : (await computeCheckpointDigest(latest.content)).toLowerCase()
  const elapsedMs = Math.max(0, nowMs - latest.createdAt)
  const isRecent = elapsedMs <= ACTIVE_CONCURRENCY_WINDOW_MS

  return {
    activeDraftSha256: activeSha,
    activeDraftCreatedAt: input.activeDraft.createdAt,
    sameChapterActiveDraftCount: sameTarget.length,
    concurrencyWarning: {
      detected: true,
      code: isRecent ? "RECENT_SIBLING_OVERWRITE_RISK" : "CONCURRENT_ACTIVE_DRAFTS",
      severity: "warning",
      targetKey,
      activeDraftCount: sameTarget.length,
      latestDraftId: latest.id,
      latestDraftCreatedAt: latest.createdAt,
      latestBodySha256: latestSha,
      siblingDraftIds: sameTarget.map((d) => d.id),
      elapsedSinceLatestMs: elapsedMs,
      message: `同章（${targetKey}）存在 ${sameTarget.length} 份活跃草稿（最新：${latest.id}），存在并发写入互相覆盖风险。`,
      recommendedAction: `继续写入或修订前务必携带 expectedSha256=${latestSha}，并归档已失效的同章副本。`,
    },
  }
}
