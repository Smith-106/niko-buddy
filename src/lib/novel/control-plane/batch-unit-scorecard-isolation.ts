// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 盲审评分卡隔离校验与写审分离（含异构模型门控）辅助模块。
 *
 * 从 `batch-unit-orchestrator.ts` 拆分，确保单文件不超过行数棘轮上限，
 * 同时保持冷盲审上下文隔离、会话分离与异构模型家族校验逻辑集中可维护。
 */

import type { ValidateScorecardContext } from "./batch-unit-orchestrator"
import { evaluateHeterogeneousModelGate } from "./review-ledger"

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/

export interface ParsedIsolationMeta {
  reviewerId: string
  writerId: string
  reviewerSessionId?: string
  writerModel?: string
  reviewerModel?: string
}

function addFailure(codes: string[], reasons: string[], code: string, reason: string): void {
  if (!codes.includes(code)) codes.push(code)
  reasons.push(reason)
}

function checkWriterReviewerSeparation(
  reviewerId: string,
  writerId: string,
  reviewerSessionId: string | undefined,
  ctx: ValidateScorecardContext,
  codes: string[],
  reasons: string[],
  writerModel?: string,
  reviewerModel?: string,
): void {
  const normRev = reviewerId.toLowerCase()
  const normWriter = writerId.toLowerCase()
  const expectedWriter = ctx.expectedWriterId?.trim().toLowerCase()
  if (normRev && normWriter && normRev === normWriter) {
    addFailure(codes, reasons, "WRITER_REVIEWER_SELF_REVIEW", "禁止写审同体：reviewerId 不得与 writerId 相同")
  }
  if (expectedWriter && normRev && normRev === expectedWriter) {
    addFailure(codes, reasons, "WRITER_REVIEWER_SELF_REVIEW", "禁止写审同体：reviewerId 不得等于单元写手 writerId")
  }
  if (expectedWriter && normWriter && normWriter !== expectedWriter) {
    addFailure(codes, reasons, "WRITER_ID_MISMATCH", `评分卡 writerId (${writerId}) 与单元写手不匹配`)
  }
  const writerSession = ctx.writerSessionId?.trim().toLowerCase()
  if (writerSession) {
    if (!reviewerSessionId) {
      addFailure(codes, reasons, "MISSING_REVIEWER_SESSION_ID", "单元已绑定 writerSessionId，盲审评分卡必须提供独立的 reviewerSessionId，禁止省略会话 ID 伪造 blindIsolated")
      addFailure(codes, reasons, "BLIND_ISOLATION_VIOLATED", "缺少独立审校会话 ID，无法证明冷盲审上下文隔离")
    } else if (writerSession === reviewerSessionId.toLowerCase()) {
      addFailure(codes, reasons, "SAME_SESSION_SELF_REVIEW", "禁止同会话自审：reviewerSessionId 不得与 writerSessionId 相同")
      addFailure(codes, reasons, "BLIND_ISOLATION_VIOLATED", "审校会话与写手会话一致，违反冷盲审上下文隔离")
    }
  }
  if (ctx.policy.requireHeterogeneousModel === true) {
    const hetero = evaluateHeterogeneousModelGate({ writerModel, reviewerModel, requireHeterogeneousModel: true })
    if (!hetero.ok) {
      addFailure(codes, reasons, hetero.code, hetero.reason)
    }
  }
}

function readTrimmedOptional(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function resolveReviewerSessionId(
  obj: Record<string, unknown>,
  ctx: ValidateScorecardContext,
  codes: string[],
  reasons: string[],
): string | undefined {
  const clientSessionId = readTrimmedOptional(obj.reviewerSessionId)
  const trustedSessionId = readTrimmedOptional(ctx.trustedReviewerSessionId)
  if (trustedSessionId && clientSessionId && clientSessionId.toLowerCase() !== trustedSessionId.toLowerCase()) {
    addFailure(codes, reasons, "REVIEWER_SESSION_MISMATCH", `评分卡声明的 reviewerSessionId (${clientSessionId}) 与服务端可信会话 (${trustedSessionId}) 不一致`)
    addFailure(codes, reasons, "BLIND_ISOLATION_VIOLATED", "服务端可信会话与评分卡会话声明冲突，拒绝盲审隔离认证")
  }
  return trustedSessionId ?? clientSessionId
}

function validateIsolationFields(
  obj: Record<string, unknown>,
  reviewerId: string,
  writerId: string,
  codes: string[],
  reasons: string[],
): void {
  if (!reviewerId || CONTROL_CHARS_RE.test(reviewerId)) {
    addFailure(codes, reasons, "MISSING_REVIEWER_ID", "盲审评分卡缺少有效的 reviewerId")
  }
  if (!writerId || CONTROL_CHARS_RE.test(writerId)) {
    addFailure(codes, reasons, "MISSING_WRITER_ID", "盲审评分卡缺少有效的 writerId")
  }
  if (obj.reviewerRole !== "blind_reviewer") {
    addFailure(codes, reasons, "INVALID_REVIEWER_ROLE", "reviewerRole 必须严格为 \"blind_reviewer\"")
  }
  if (obj.blindIsolated !== true) {
    addFailure(codes, reasons, "BLIND_ISOLATION_VIOLATED", "blindIsolated 必须为 true（冷盲审上下文隔离）")
  }
}

export function validateScorecardIsolation(
  obj: Record<string, unknown>,
  ctx: ValidateScorecardContext,
  codes: string[],
  reasons: string[],
): ParsedIsolationMeta | null {
  const reviewerId = readTrimmedOptional(obj.reviewerId) ?? ""
  const writerId = readTrimmedOptional(obj.writerId) ?? ""
  const writerModel = readTrimmedOptional(obj.writerModel) ?? readTrimmedOptional(ctx.writerModel)
  const reviewerModel = readTrimmedOptional(obj.reviewerModel)
  const reviewerSessionId = resolveReviewerSessionId(obj, ctx, codes, reasons)
  validateIsolationFields(obj, reviewerId, writerId, codes, reasons)
  checkWriterReviewerSeparation(reviewerId, writerId, reviewerSessionId, ctx, codes, reasons, writerModel, reviewerModel)
  if (!reviewerId || !writerId) return null
  return {
    reviewerId,
    writerId,
    ...(reviewerSessionId ? { reviewerSessionId } : {}),
    ...(writerModel ? { writerModel } : {}),
    ...(reviewerModel ? { reviewerModel } : {}),
  }
}
