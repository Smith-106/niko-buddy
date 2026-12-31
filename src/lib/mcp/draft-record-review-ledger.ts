// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * draft-record-review-ledger.ts — `draft.record_review` 的写审异构模型硬闸与
 * `.novel/review-ledger.json` 单写者追加辅助（Issue #213）。
 *
 * 严格经 `@/lib/novel/*` 领域 barrel 导入；零 silent catch；单函数 <= 120 行。
 */

import {
  appendReviewLedgerEntry,
  buildLatestReviewPointer,
  evaluateHeterogeneousModelGate,
  normalizeModelFamily,
  normalizeModelIdentity,
  type HeterogeneousModelGateResult,
  type LatestReviewPointer,
  type ReviewCaliber,
} from "@/lib/novel/control-plane"
import type { DeepChapterGateVerdict } from "@/lib/novel/chapter"
import type { SixReviewDimensionKey } from "@/lib/novel/review"
import { logger, toErrorMessage } from "@/lib/utils"
import type { DraftReviewGates } from "./draft-record-review-helpers"
import { readOptionalBoolParam, readOptionalNonEmptyTextParam } from "./workflow-draft-shared"

const REVIEW_CALIBER_VALUES = [
  "cold_blind_hetero",
  "chief_editor",
  "self_check",
] as const

const REVIEW_CALIBER_SET: ReadonlySet<string> = new Set(REVIEW_CALIBER_VALUES)

export interface ParsedDraftReviewLedgerMeta {
  writerModel?: string
  reviewerModel?: string
  reviewCaliber?: ReviewCaliber
  requireHeterogeneousModel?: boolean
  campaignId?: string
}

export function isReviewCaliber(value: unknown): value is ReviewCaliber {
  return typeof value === "string" && REVIEW_CALIBER_SET.has(value)
}

export function parseDraftReviewLedgerMeta(
  params: Record<string, unknown>,
  toolName: string,
): ParsedDraftReviewLedgerMeta {
  const writerModel = readOptionalNonEmptyTextParam(params, "writerModel", 128, true, toolName)
  const reviewerModel = readOptionalNonEmptyTextParam(params, "reviewerModel", 128, true, toolName)
  const campaignId = readOptionalNonEmptyTextParam(params, "campaignId", 128, true, toolName)
  const requireHeterogeneousModel = readOptionalBoolParam(
    params,
    "requireHeterogeneousModel",
    toolName,
  )

  let reviewCaliber: ReviewCaliber | undefined
  if (params.reviewCaliber !== undefined && params.reviewCaliber !== null) {
    if (!isReviewCaliber(params.reviewCaliber)) {
      throw new Error(
        `${toolName} 的 reviewCaliber 必须是 ${REVIEW_CALIBER_VALUES.join(" | ")}`,
      )
    }
    reviewCaliber = params.reviewCaliber
  }

  return {
    ...(writerModel !== undefined ? { writerModel } : {}),
    ...(reviewerModel !== undefined ? { reviewerModel } : {}),
    ...(reviewCaliber !== undefined ? { reviewCaliber } : {}),
    ...(requireHeterogeneousModel !== undefined ? { requireHeterogeneousModel } : {}),
    ...(campaignId !== undefined ? { campaignId } : {}),
  }
}

/**
 * 评估写审异构模型硬闸：
 * - 显式经 `normalizeModelIdentity` / `normalizeModelFamily` 归一化写手与审稿模型；
 * - 仅当 `requireHeterogeneousModel === true` 时强阻断（保持既有单模型调用向后兼容）；
 * - 若 `!gate.ok`，立即抛出携带 `gate.code` 的错误阻断后续状态写入。
 */
export function enforceDraftReviewHeterogeneousGate(
  meta: ParsedDraftReviewLedgerMeta,
): HeterogeneousModelGateResult | undefined {
  const hasModelOrCaliber =
    meta.writerModel !== undefined
    || meta.reviewerModel !== undefined
    || meta.reviewCaliber !== undefined
    || meta.requireHeterogeneousModel !== undefined
  if (!hasModelOrCaliber) return undefined

  const writerIdentity = normalizeModelIdentity(meta.writerModel)
  const reviewerIdentity = normalizeModelIdentity(meta.reviewerModel)
  const writerFamily = normalizeModelFamily(writerIdentity.normalized)
  const reviewerFamily = normalizeModelFamily(reviewerIdentity.normalized)
  const gate = evaluateHeterogeneousModelGate({
    writerModel: writerIdentity.normalized || undefined,
    reviewerModel: reviewerIdentity.normalized || undefined,
    reviewCaliber: meta.reviewCaliber,
    requireHeterogeneousModel: meta.requireHeterogeneousModel === true,
  })
  if (!gate.ok) {
    logger.warn("mcp:draft-record-review", "Heterogeneous model gate blocked review", {
      code: gate.code,
      writerFamily,
      reviewerFamily,
      reviewCaliber: meta.reviewCaliber,
    })
    throw new Error(`${gate.code}: ${gate.reason}`)
  }
  return gate
}

export interface PersistDraftReviewLedgerInput {
  projectPath: string
  draftId: string
  draftChapterNumber: number | undefined
  bodySha256: string
  recordedAt: string
  meta: ParsedDraftReviewLedgerMeta
  overallScore: number | null
  dimensionScores: Partial<Record<SixReviewDimensionKey, number>> | null
  effectiveGates: DraftReviewGates
  overallVerdict: DeepChapterGateVerdict
  mechanicalP0Count: number
  mechanicalP1Count: number
  appendReviewLedger?: typeof appendReviewLedgerEntry
  skipReviewLedgerPersistence?: boolean
  hasListDraftsOverride: boolean
  hasReadDraftOverride: boolean
}

function toNumericDimensions(
  dimensionScores: Partial<Record<SixReviewDimensionKey, number>> | null,
): Record<string, number> {
  const out: Record<string, number> = {}
  if (!dimensionScores) return out
  for (const [key, val] of Object.entries(dimensionScores)) {
    if (typeof val === "number" && Number.isFinite(val)) {
      out[key] = val
    }
  }
  return out
}

function hasExplicitLedgerSignals(meta: ParsedDraftReviewLedgerMeta): boolean {
  return (
    meta.writerModel !== undefined
    || meta.reviewerModel !== undefined
    || meta.reviewCaliber !== undefined
    || meta.campaignId !== undefined
    || meta.requireHeterogeneousModel !== undefined
  )
}

function shouldSkipReviewLedgerPersistence(
  input: PersistDraftReviewLedgerInput,
  hasExplicitSignals: boolean,
): boolean {
  if (input.skipReviewLedgerPersistence !== undefined) {
    return input.skipReviewLedgerPersistence
  }
  const isPureMockUnitCall =
    input.appendReviewLedger === undefined
    && input.hasListDraftsOverride
    && !input.hasReadDraftOverride
  return !hasExplicitSignals && isPureMockUnitCall
}

function buildReviewLedgerAppendPayload(
  input: PersistDraftReviewLedgerInput,
  chapterNumber: number,
  dimensions: Record<string, number>,
): Parameters<typeof appendReviewLedgerEntry>[1] {
  const { meta } = input
  const reviewCaliber: ReviewCaliber =
    meta.reviewCaliber ?? (meta.requireHeterogeneousModel === true ? "cold_blind_hetero" : "self_check")
  const p0Count =
    input.effectiveGates.consistency === "fail" ? Math.max(1, input.mechanicalP0Count) : 0
  const p1Count =
    input.effectiveGates.anti_ai === "fail" ? Math.max(1, input.mechanicalP1Count) : 0
  const overallScoreForLedger =
    input.overallScore !== null
      ? input.overallScore
      : Object.keys(dimensions).length > 0
        ? undefined
        : 0

  return {
    chapterNumber,
    draftId: input.draftId,
    bodySha256: input.bodySha256,
    writerModel: meta.writerModel,
    reviewerModel: meta.reviewerModel,
    reviewCaliber,
    dimensions,
    ...(overallScoreForLedger !== undefined ? { overallScore: overallScoreForLedger } : {}),
    p0Count,
    p1Count,
    verdict: input.overallVerdict,
    ...(meta.campaignId !== undefined ? { campaignId: meta.campaignId } : {}),
    recordedAt: input.recordedAt,
    requireHeterogeneousModel: meta.requireHeterogeneousModel === true,
  }
}

/**
 * best-effort 追加 `.novel/review-ledger.json` 并经 `buildLatestReviewPointer` 构造瘦身指针：
 * - 在未注入 `appendReviewLedger` 的纯 mock 单测（仅注入 `listDrafts` 且未显式传模型/口径）跳过磁盘写入；
 * - 若底层文件系统不可用，经 `logger.warn` 降级返回 `undefined`，绝不炸毁已完成写入的审阅结果。
 */
export async function persistDraftReviewLedgerBestEffort(
  input: PersistDraftReviewLedgerInput,
): Promise<LatestReviewPointer | undefined> {
  const hasExplicitSignals = hasExplicitLedgerSignals(input.meta)
  const dimensions = toNumericDimensions(input.dimensionScores)
  const hasScoreSignals = input.overallScore !== null || Object.keys(dimensions).length > 0
  if (!hasExplicitSignals && !hasScoreSignals) return undefined
  if (shouldSkipReviewLedgerPersistence(input, hasExplicitSignals)) return undefined

  const chapterNumber = input.draftChapterNumber
  if (chapterNumber === undefined || !Number.isInteger(chapterNumber) || chapterNumber < 1) {
    logger.warn("mcp:draft-record-review", "Skip review-ledger append: missing valid chapterNumber", {
      draftId: input.draftId,
    })
    return undefined
  }

  const appendFn = input.appendReviewLedger ?? appendReviewLedgerEntry
  try {
    const payload = buildReviewLedgerAppendPayload(input, chapterNumber, dimensions)
    const appended = await appendFn(input.projectPath, payload)
    return buildLatestReviewPointer(appended.entry)
  } catch (err) {
    logger.warn("mcp:draft-record-review", "appendReviewLedgerEntry failed (best-effort degraded)", {
      projectPath: input.projectPath,
      draftId: input.draftId,
      error: toErrorMessage(err),
    })
    return undefined
  }
}
