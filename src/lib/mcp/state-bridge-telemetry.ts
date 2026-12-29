// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * `state-bridge` 流水线遥测埋点辅助（Issue #117）。
 *
 * 从 `state-bridge-handlers.ts` 独立拆分以保持单文件体积上限（<= 1200 行）；
 * 对 `draft -> gate -> blind_review -> patch -> commit` 五类生产 MCP 操作记录真实耗时与门控结果，
 * 遥测落盘失败只记 warn，绝不阻断主 MCP 响应。
 */

import { readDraftChapterNumber } from "@/lib/novel/chapter"
import { assertLeaseWritable, type ChapterDraft } from "@/lib/novel/control-plane"
import type {
  PipelineTelemetryOutcome,
  PipelineTelemetryStage,
} from "@/lib/novel/telemetry"
import { logger, toErrorMessage } from "@/lib/utils"

import {
  isPotentialBridgeWriteLeaseOp,
  resolveBridgeWriteLeaseResources,
  type StateBridgeDeps,
  type StateOp,
  type StateRequestPayload,
  type StateResponse,
} from "./state-bridge-types"

type DraftLister = (projectPath: string) => Promise<ChapterDraft[]>

const TELEMETRY_STAGE_BY_OP: Partial<Record<StateOp, PipelineTelemetryStage>> = {
  "draft-write": "draft",
  "gate-check-mechanical": "gate",
  "draft-record-review": "blind_review",
  "draft-patch": "patch",
  "draft-accept": "commit",
  chapter_commit_bundle: "commit",
}

const ERROR_CODE_PREFIX_RE = /^([A-Z][A-Z0-9_]{2,63})(?:[:\s(]|$)/

export function resolveBridgeTelemetryStage(op: StateOp): PipelineTelemetryStage | undefined {
  return TELEMETRY_STAGE_BY_OP[op]
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function readOptionalTrimmedStr(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function readLowerStr(value: unknown): string | undefined {
  return readOptionalTrimmedStr(value)?.toLowerCase()
}

function parsePositiveChapterInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1) return value
  if (typeof value === "string") return readDraftChapterNumber(value)
  return undefined
}

function extractFirstDraftId(
  params: Record<string, unknown>,
  responseValue: unknown,
): string | undefined {
  const fromParam = readOptionalTrimmedStr(params.draftId)
  if (fromParam) return fromParam
  if (Array.isArray(params.draftIds)) {
    for (const item of params.draftIds) {
      const candidate = readOptionalTrimmedStr(item)
      if (candidate) return candidate
    }
  }
  if (isPlainRecord(responseValue)) {
    return readOptionalTrimmedStr(responseValue.draftId)
  }
  return undefined
}

function extractTelemetryChapterNumberSync(
  payload: StateRequestPayload,
  response: StateResponse,
): number | undefined {
  const params = payload.params ?? {}
  const fromParams =
    parsePositiveChapterInt(params.chapterNumber)
    ?? parsePositiveChapterInt(params.chapter)
    ?? parsePositiveChapterInt(params.chapterName)
    ?? parsePositiveChapterInt(params.draftId)
  if (fromParams !== undefined) return fromParams

  const val = response.value
  if (!isPlainRecord(val)) return undefined
  const target = isPlainRecord(val.target) ? val.target : undefined
  const firstResult =
    Array.isArray(val.results) && isPlainRecord(val.results[0])
      ? val.results[0]
      : undefined
  return (
    parsePositiveChapterInt(val.chapterNumber)
    ?? parsePositiveChapterInt(val.chapterName)
    ?? parsePositiveChapterInt(target?.number)
    ?? parsePositiveChapterInt(target?.chapterName)
    ?? parsePositiveChapterInt(firstResult?.chapterNumber)
    ?? parsePositiveChapterInt(firstResult?.chapterName)
  )
}

async function resolveTelemetryChapterNumber(
  payload: StateRequestPayload,
  response: StateResponse,
  projectPath: string,
  deps: StateBridgeDeps,
  fallbackListDrafts?: DraftLister,
): Promise<number | undefined> {
  const direct = extractTelemetryChapterNumberSync(payload, response)
  if (direct !== undefined) return direct

  const draftId = extractFirstDraftId(payload.params ?? {}, response.value)
  if (!draftId) return undefined
  try {
    let draft: ChapterDraft | null = null
    if (deps.readDraft) {
      draft = await deps.readDraft(projectPath, draftId)
    } else if (deps.listDrafts ?? fallbackListDrafts) {
      const listFn = deps.listDrafts ?? fallbackListDrafts!
      const drafts = await listFn(projectPath)
      draft = drafts.find((d) => d.id === draftId) ?? null
    }
    return draft ? parsePositiveChapterInt(draft.chapterName) : undefined
  } catch (err) {
    logger.warn("mcp:state-bridge", "Failed to resolve chapterNumber via draftId for telemetry", {
      op: payload.op,
      draftId,
      error: toErrorMessage(err),
    })
    return undefined
  }
}

function extractLeadingErrorCode(error?: string): string | undefined {
  const trimmed = readOptionalTrimmedStr(error)
  if (!trimmed) return undefined
  return ERROR_CODE_PREFIX_RE.exec(trimmed)?.[1]
}

function collectMechanicalGateCodes(rec: Record<string, unknown>, blockingGate: string | undefined): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (code: string | undefined) => {
    if (!code || seen.has(code) || out.length >= 10) return
    seen.add(code)
    out.push(code)
  }

  if (Array.isArray(rec.blockingCodes)) {
    for (const item of rec.blockingCodes) {
      push(readOptionalTrimmedStr(item))
    }
  }
  if (Array.isArray(rec.issues)) {
    for (const issue of rec.issues) {
      if (!isPlainRecord(issue)) continue
      const isBlocking = issue.severity === "error" || issue.priority === "P0"
      if (isBlocking) {
        push(readOptionalTrimmedStr(issue.code))
      }
    }
  }
  if (blockingGate) {
    push(blockingGate)
  }
  return out
}

function extractMechanicalGateOutcome(
  rec: Record<string, unknown>,
): { outcome: PipelineTelemetryOutcome; blockingGates: string[] } {
  const summary = isPlainRecord(rec.summary) ? rec.summary : undefined
  const verdict = readLowerStr(rec.verdict) ?? readLowerStr(summary?.verdict) ?? ""
  const blockingGate =
    readOptionalTrimmedStr(rec.blockingGate) ?? readOptionalTrimmedStr(summary?.blockingGate)
  const p0ErrorCount =
    typeof summary?.p0ErrorCount === "number"
      ? summary.p0ErrorCount
      : typeof rec.p0Count === "number"
        ? rec.p0Count
        : 0
  const p1ErrorCount = typeof summary?.p1ErrorCount === "number" ? summary.p1ErrorCount : 0
  const failed =
    verdict === "fail"
    || rec.passed === false
    || p0ErrorCount > 0
    || p1ErrorCount > 0
    || blockingGate !== undefined

  if (!failed) {
    return { outcome: "pass", blockingGates: [] }
  }
  const codes = collectMechanicalGateCodes(rec, blockingGate)
  if (codes.length === 0) {
    codes.push(
      p0ErrorCount > 0
        ? "mechanical_gate_p0"
        : p1ErrorCount > 0
          ? "mechanical_gate_p1"
          : "mechanical_gate_fail",
    )
  }
  return { outcome: "fail", blockingGates: codes }
}

const DRAFT_REVIEW_FAIL_VERDICTS = new Set(["fail", "reject"])
const DRAFT_REVIEW_REWORK_VERDICTS = new Set(["rework", "revise", "manual_review"])
const DRAFT_REVIEW_REWORK_ACTIONS = new Set([
  "continue_polish",
  "batch_p2_polish_once_and_stop",
  "fix_p0_or_p1_blockers",
  "manual_decision_required",
])

function isDraftReviewHardFailure(
  rec: Record<string, unknown>,
  verdict: string,
  blockingGate: string | undefined,
): boolean {
  if (rec.passed === false || DRAFT_REVIEW_FAIL_VERDICTS.has(verdict) || blockingGate !== undefined) {
    return true
  }
  const gates = isPlainRecord(rec.gates) ? rec.gates : undefined
  return gates?.consistency === "fail" || gates?.anti_ai === "fail"
}

function extractDraftReviewOutcome(
  rec: Record<string, unknown>,
): { outcome: PipelineTelemetryOutcome; blockingGates: string[] } {
  const verdict = readLowerStr(rec.overallVerdict) ?? readLowerStr(rec.verdict) ?? ""
  const blockingGate = readOptionalTrimmedStr(rec.blockingGate)
  if (isDraftReviewHardFailure(rec, verdict, blockingGate)) {
    const gateTag = blockingGate ? `blind_review_${blockingGate}` : "blind_review_fail"
    return { outcome: "fail", blockingGates: [gateTag] }
  }

  const recommendedAction = readLowerStr(rec.recommendedAction) ?? ""
  const needsRework =
    DRAFT_REVIEW_REWORK_VERDICTS.has(verdict)
    || DRAFT_REVIEW_REWORK_ACTIONS.has(recommendedAction)
    || (verdict === "warning" && recommendedAction !== "finalize_ready")
  if (needsRework) {
    const tag =
      verdict === "manual_review" || recommendedAction === "manual_decision_required"
        ? "blind_review_manual_review"
        : "blind_review_rework"
    return { outcome: "rework", blockingGates: [tag] }
  }
  return { outcome: "pass", blockingGates: [] }
}

export function extractTelemetryOutcomeAndGates(
  op: StateOp,
  response: StateResponse,
): { outcome: PipelineTelemetryOutcome; blockingGates: string[] } {
  if (!response.ok) {
    const code = extractLeadingErrorCode(response.error)
    return { outcome: "fail", blockingGates: [code ?? op] }
  }
  const val = response.value
  if (!isPlainRecord(val)) {
    return { outcome: "pass", blockingGates: [] }
  }
  if (op === "gate-check-mechanical") {
    return extractMechanicalGateOutcome(val)
  }
  if (op === "draft-record-review") {
    return extractDraftReviewOutcome(val)
  }
  return { outcome: "pass", blockingGates: [] }
}

async function recordBridgePipelineTelemetry(
  payload: StateRequestPayload,
  response: StateResponse,
  deps: StateBridgeDeps,
  stage: PipelineTelemetryStage,
  durationMs: number,
  fallbackListDrafts?: DraftLister,
): Promise<void> {
  const recorder = deps.recordPipelineTelemetry
  if (!recorder) return
  const projectPath = (deps.readProjectPath() ?? "").trim()
  if (!projectPath) return
  const chapterNumber = await resolveTelemetryChapterNumber(
    payload,
    response,
    projectPath,
    deps,
    fallbackListDrafts,
  )
  if (chapterNumber === undefined) return
  const { outcome, blockingGates } = extractTelemetryOutcomeAndGates(payload.op, response)
  try {
    await recorder(projectPath, {
      chapterNumber,
      stage,
      outcome,
      durationMs,
      blockingGates,
      actor: "mcp-bridge",
    })
  } catch (err) {
    logger.warn("mcp:state-bridge", "Failed to record pipeline telemetry event", {
      op: payload.op,
      stage,
      chapterNumber,
      error: toErrorMessage(err),
    })
  }
}

/**
 * 在 `dispatchStateRequest` 网关层为 planning / canon 写操作执行资源租约校验（Issue #150）。
 */
export async function enforceBridgeWriteLeaseIfNeeded(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
): Promise<void> {
  const op = payload.op
  if (!isPotentialBridgeWriteLeaseOp(op)) return
  const params = payload.params
  const resources = resolveBridgeWriteLeaseResources(op, params)
  if (resources.length === 0) return
  const projectPath = (deps.readProjectPath() ?? "").trim()
  if (!projectPath) return
  const holder =
    readOptionalTrimmedStr(params?.leaseHolder)
    ?? (op === "canon.auto_supersede_plan" ? readOptionalTrimmedStr(params?.actor) : undefined)
  const etag = readOptionalTrimmedStr(params?.leaseEtag)
  const checkLease = deps.assertLeaseWritable ?? assertLeaseWritable
  for (const resource of resources) {
    const leaseRes = await checkLease(projectPath, {
      resource,
      ...(holder ? { holder } : {}),
      ...(etag ? { etag } : {}),
    })
    if (!leaseRes.ok) {
      throw new Error(
        `LEASE_CONFLICT: 资源 ${leaseRes.resource} 已被 ${leaseRes.activeLease.holder} 持有（expiresAt=${leaseRes.activeLease.expiresAt}），请先获取或释放租约`,
      )
    }
  }
}

/**
 * 包裹 `dispatchStateRequest` 的执行与遥测落盘，保证异常抛出路径（如 `LEASE_CONFLICT` /
 * `DRAFT_SHA256_MISMATCH` / `HARD_FUSE_LIMIT_EXCEEDED`）仍通过 `finally` 记录失败遥测（Issue #150）。
 */
export async function dispatchWithBridgeTelemetry(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister,
  stage: PipelineTelemetryStage,
  run: () => Promise<StateResponse>,
): Promise<StateResponse> {
  const startedAt = Date.now()
  let response: StateResponse | undefined
  let thrownErr: unknown
  let didThrow = false
  try {
    response = await run()
    return response
  } catch (err) {
    didThrow = true
    thrownErr = err
    throw err
  } finally {
    const telemetryResponse: StateResponse = didThrow
      ? { ok: false, error: toErrorMessage(thrownErr) }
      : (response ?? { ok: false, error: "unknown_error" })
    await recordBridgePipelineTelemetry(
      payload,
      telemetryResponse,
      deps,
      stage,
      Math.max(0, Date.now() - startedAt),
      fallbackListDrafts,
    )
  }
}
