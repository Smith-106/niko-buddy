// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * promotion-bridge-jsonl.ts — 晋升桥 JSONL 审计日志、冲突日志与重试队列追加辅助模块
 * （从 `promotion-bridge.ts` 拆分，零行为变更）。
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { isMissingFile } from "../chapter/chapter-ingest-utils"
import { withProjectLock } from "../novel-locks"
import type {
  PromoteInput,
  PromotionChannel,
  PromotionEventType,
  PromotionRetryEntry,
} from "./promotion-bridge"

const PROMOTION_RETRY_BASE_MS = 30_000
const PROMOTION_RETRY_MAX_MS = 30 * 60_000

export function computePromotionRetryBackoffMs(attempts: number): number {
  const power = Math.max(0, Math.floor(attempts) - 1)
  return Math.min(PROMOTION_RETRY_BASE_MS * Math.pow(2, power), PROMOTION_RETRY_MAX_MS)
}

/**
 * 晋升幂等键（R-3 可重放复合键）。
 * `${channel}:${chapterId}:${entity}:${revision}` —— 与 ingest 内容哈希
 * （去重语义）显式区分（C-3，见模块头定义文档）。
 */
export function computePromotionReplayKey(
  channel: PromotionChannel,
  chapterId: string,
  entity: string,
  revision: number,
): string {
  return `${channel}:${chapterId}:${entity}:${revision}`
}

/** 晋升事件日志路径（append-only 审计，BND-PRM-09）。 */
export function promotionEventsPath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.novel/promotion-events.jsonl`
}

/** 冲突仲裁日志路径（BND-CON-02，报告工件非真相文件）。 */
export function foldConflictsPath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.novel/fold-conflicts.jsonl`
}

/** 晋升重试队列路径（C-12：独立队列，键语义与 canon-pending 不同）。 */
export function promotionRetryPath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.novel/promotion-retry.jsonl`
}

/** JSONL 审计/冲突/重试日志最大保留行数（#139.P2b：有界尾窗，防 O(N²) 全量读写写放大）。 */
export const MAX_PROMOTION_JSONL_LINES = 2000

/** 批量追加多行到 JSONL（短锁防并发丢行；有界尾窗裁剪防写放大；非真 ENOENT 异常 fail-closed 上抛）。 */
async function appendJsonlBatch(path: string, lines: readonly unknown[]): Promise<void> {
  if (lines.length === 0) return
  const normPath = normalizePath(path)
  await withProjectLock(`promotion-jsonl:${normPath}`, async () => {
    const dir = normPath.slice(0, normPath.lastIndexOf("/"))
    await createDirectory(dir)
    let existing = ""
    try {
      existing = await readFile(normPath)
    } catch (err) {
      if (!(await isMissingFile(normPath, err))) {
        throw err
      }
    }
    const existingLines = existing ? existing.split("\n").filter((l) => l.length > 0) : []
    const newLines = lines.map((line) => JSON.stringify(line))
    const merged = [...existingLines, ...newLines]
    const bounded =
      merged.length > MAX_PROMOTION_JSONL_LINES
        ? merged.slice(-MAX_PROMOTION_JSONL_LINES)
        : merged
    await writeFileAtomic(normPath, `${bounded.join("\n")}\n`)
  })
}

/** 追加一行到 JSONL（复用 appendJsonlBatch 短锁与 fail-closed 语义）。 */
async function appendJsonl(path: string, line: unknown): Promise<void> {
  await appendJsonlBatch(path, [line])
}

export type PromotionAuditEvent = {
  type: PromotionEventType
  replayKey: string
  channel: PromotionChannel
  detail?: string
  ts: string
}

/** 批量追加晋升事件（单次原子落盘；写失败 warn 不阻断晋升主路径）。 */
export async function appendPromotionEventsBatch(
  projectPath: string,
  events: readonly PromotionAuditEvent[],
): Promise<void> {
  if (events.length === 0) return
  try {
    await appendJsonlBatch(promotionEventsPath(projectPath), events)
  } catch (err) {
    logger.warn("promotion-bridge", `event batch append failed (non-fatal): ${toErrorMessage(err)}`)
  }
}

/** 追加晋升事件（append-only；写失败 warn 不阻断晋升主路径——事件层允许间隙）。 */
export async function appendPromotionEvent(
  projectPath: string,
  event: PromotionAuditEvent,
): Promise<void> {
  try {
    await appendJsonl(promotionEventsPath(projectPath), event)
  } catch (err) {
    logger.warn("promotion-bridge", `event append failed (non-fatal): ${toErrorMessage(err)}`)
  }
}

/** 追加冲突仲裁日志（BND-CON-02；报告工件，可删重建）。 */
export async function appendFoldConflictLog(
  projectPath: string,
  conflict: {
    ts: string
    source: "pre-write-gate" | "promotion-gate"
    chapter: string
    subject: string
    shouldSide: string
    actualSide: string
    resolution: "actual-first"
    note?: string
  },
): Promise<void> {
  try {
    await appendJsonl(foldConflictsPath(projectPath), conflict)
  } catch (err) {
    logger.warn("promotion-bridge", `fold-conflict log append failed (non-fatal): ${toErrorMessage(err)}`)
  }
}

function buildPromotionRetryEntry(
  input: PromoteInput,
  reason: string,
  now: number,
): PromotionRetryEntry {
  const entity = input.entity ?? input.chapterId
  return {
    replayKey: computePromotionReplayKey(input.channel, input.chapterId, entity, input.revision),
    channel: input.channel,
    chapterId: input.chapterId,
    chapterNumber: input.chapterNumber,
    revision: input.revision,
    entity: input.entity,
    input: {
      ...input,
      projectPath: normalizePath(input.projectPath),
      ...(input.gateContext ? { gateContext: { ...input.gateContext } } : {}),
      ...(input.trustSource ? { trustSource: { ...input.trustSource } } : {}),
    },
    reason,
    attempts: 1,
    nextRetryAt: now + computePromotionRetryBackoffMs(1),
    enqueuedAt: now,
  }
}

/** 批量入重试队列（单次原子落盘，仅瞬态 IO 失败入队）。 */
export async function enqueuePromotionRetriesBatch(
  projectPath: string,
  entries: ReadonlyArray<{ input: PromoteInput; reason: string }>,
  now: number = Date.now(),
): Promise<void> {
  if (entries.length === 0) return
  try {
    const lines = entries.map((item) => buildPromotionRetryEntry(item.input, item.reason, now))
    await appendJsonlBatch(promotionRetryPath(projectPath), lines)
  } catch (err) {
    logger.warn("promotion-bridge", `retry batch enqueue failed (non-fatal): ${toErrorMessage(err)}`)
  }
}

/** 入重试队列（C-12 / R3-M01：仅瞬态 IO 失败入队，携带完整 PromoteInput 载荷供重放）。 */
export async function enqueuePromotionRetry(
  projectPath: string,
  input: PromoteInput,
  reason: string,
  now: number = Date.now(),
): Promise<void> {
  try {
    await appendJsonl(promotionRetryPath(projectPath), buildPromotionRetryEntry(input, reason, now))
  } catch (err) {
    logger.warn("promotion-bridge", `retry enqueue failed (non-fatal): ${toErrorMessage(err)}`)
  }
}
