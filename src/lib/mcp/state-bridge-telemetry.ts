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
  PipelineTelemetryFailureCategory,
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
const INFRA_ERROR_CODE_RE =
  /^(?:[A-Z0-9_]*_)?(?:TIMEOUT|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ABORT_ERR|EBUSY|LEASE_CONFLICT|DRAFT_SHA256_MISMATCH|BRIDGE_UNLOADING|PROJECT_DRIFT|UNKNOWN_ERROR)$/i
const INFRA_ERROR_MSG_RE = /\b(?:timeout|timed out|etimedout|econnreset|econnrefused|ebusy|abort_err)\b|超时/i
const MINOR_TYPO_PATCH_MAX_EDITS = 2
const MINOR_TYPO_PATCH_MAX_CHANGED_CHARS = 12
const MINOR_TYPO_PATCH_MAX_DELTA_CHARS = 10

function computeEditSpanChars(before: string, after: string): number {
  let prefix = 0
  const minLen = Math.min(before.length, after.length)
  while (prefix < minLen && before.charCodeAt(prefix) === after.charCodeAt(prefix)) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < minLen - prefix
    && before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  ) {
    suffix += 1
  }
  return Math.max(before.length - prefix - suffix, after.length - prefix - suffix)
}

function measureMinorTypoEdit(
  rawEdit: unknown,
): { changedChars: number; deltaChars: number } | null {
  if (!isPlainRecord(rawEdit)) return null
  if (typeof rawEdit.find === "string" && typeof rawEdit.replace === "string") {
    return {
      changedChars: computeEditSpanChars(rawEdit.find, rawEdit.replace),
      deltaChars: Math.abs(rawEdit.replace.length - rawEdit.find.length),
    }
  }
  if (typeof rawEdit.oldText === "string" && typeof rawEdit.newText === "string") {
    return {
      changedChars: computeEditSpanChars(rawEdit.oldText, rawEdit.newText),
      deltaChars: Math.abs(rawEdit.newText.length - rawEdit.oldText.length),
    }
  }
  if (typeof rawEdit.replacement === "string") {
    const startLine = typeof rawEdit.startLine === "number" ? rawEdit.startLine : 0
    const endLine = typeof rawEdit.endLine === "number" ? rawEdit.endLine : startLine
    if (endLine - startLine > 1) return null
    return { changedChars: rawEdit.replacement.trim().length, deltaChars: 0 }
  }
  return null
}

function isMinorTypoEditsList(
  edits: readonly unknown[],
  val: Record<string, unknown> | undefined,
): boolean {
  if (edits.length > MINOR_TYPO_PATCH_MAX_EDITS) return false
  let totalChangedChars = 0
  let totalDeltaChars = 0
  for (const rawEdit of edits) {
    const measured = measureMinorTypoEdit(rawEdit)
    if (!measured) return false
    totalChangedChars += measured.changedChars
    totalDeltaChars += measured.deltaChars
    if (totalChangedChars > MINOR_TYPO_PATCH_MAX_CHANGED_CHARS) return false
  }
  const reportedDelta = typeof val?.deltaChars === "number" ? Math.abs(val.deltaChars) : 0
  return Math.max(totalDeltaChars, reportedDelta) <= MINOR_TYPO_PATCH_MAX_DELTA_CHARS
}

function isMinorTypoResponseFallback(val: Record<string, unknown> | undefined): boolean {
  return (
    typeof val?.editsApplied === "number"
    && val.editsApplied >= 1
    && val.editsApplied <= 2
    && typeof val.deltaChars === "number"
    && Math.abs(val.deltaChars) <= 10
  )
}

function isMinorTypoPatch(payload: StateRequestPayload, response: StateResponse): boolean {
  if (payload.op !== "draft-patch" || !response.ok) return false
  const val = isPlainRecord(response.value) ? response.value : undefined
  if (val?.ok === false || val?.rejected === true) return false
  const params = payload.params ?? {}
  const edits = Array.isArray(params.edits) ? params.edits : []
  if (edits.length > 0) {
    return isMinorTypoEditsList(edits, val)
  }
  return isMinorTypoResponseFallback(val)
}

function classifyFailureCategory(
  outcome: PipelineTelemetryOutcome,
  blockingGates: readonly string[],
  errorMessage?: string,
): PipelineTelemetryFailureCategory | undefined {
  if (outcome !== "fail") return undefined
  if (blockingGates.length > 0 && blockingGates.every((gate) => INFRA_ERROR_CODE_RE.test(gate))) {
    return "infra"
  }
  if (errorMessage && INFRA_ERROR_MSG_RE.test(errorMessage)) {
    return "infra"
  }
  return "content"
}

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
  // #207.4：写操作（如 chapter_commit_bundle）失败并回滚时，桥接层包装为 StateResponse { ok: true, value: { ok: false, ... } }，
  // 遥测必须显式识别 value.ok === false 并记为 fail，防止将失败回滚误记为 pass。
  if (val.ok === false) {
    const code = extractLeadingErrorCode(readOptionalTrimmedStr(val.error))
    const fallbackTag = val.rolledBack === true ? `${op}_rolled_back` : `${op}_failed`
    return { outcome: "fail", blockingGates: [code ?? fallbackTag] }
  }
  if (op === "gate-check-mechanical") {
    return extractMechanicalGateOutcome(val)
  }
  if (op === "draft-record-review") {
    return extractDraftReviewOutcome(val)
  }
  return { outcome: "pass", blockingGates: [] }
}

interface ResolvedBatchTelemetryItem {
  chapterNumber: number
  outcome: PipelineTelemetryOutcome
  blockingGates: string[]
  durationMs?: number
  errorMessage?: string
}

async function resolveDraftChapterById(
  draftId: string,
  projectPath: string,
  deps: StateBridgeDeps,
  fallbackListDrafts?: DraftLister,
  cachedDrafts?: { list: ChapterDraft[] | null },
): Promise<number | undefined> {
  const direct = parsePositiveChapterInt(draftId)
  if (direct !== undefined) return direct
  try {
    if (deps.readDraft) {
      const draft = await deps.readDraft(projectPath, draftId)
      return draft ? parsePositiveChapterInt(draft.chapterName) : undefined
    }
    const listFn = deps.listDrafts ?? fallbackListDrafts
    if (!listFn) return undefined
    if (cachedDrafts && cachedDrafts.list === null) {
      cachedDrafts.list = await listFn(projectPath)
    }
    const drafts = cachedDrafts?.list ?? (await listFn(projectPath))
    const draft = drafts.find((d) => d.id === draftId) ?? null
    return draft ? parsePositiveChapterInt(draft.chapterName) : undefined
  } catch (err) {
    logger.warn("mcp:state-bridge", "Failed to resolve chapterNumber via draftId for telemetry", {
      draftId,
      error: toErrorMessage(err),
    })
    return undefined
  }
}

async function resolveBatchResultItem(
  rawItem: unknown,
  op: StateOp,
  projectPath: string,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister | undefined,
  cachedDrafts: { list: ChapterDraft[] | null },
): Promise<ResolvedBatchTelemetryItem | null> {
  if (!isPlainRecord(rawItem)) return null
  let chapterNumber =
    parsePositiveChapterInt(rawItem.chapterNumber)
    ?? parsePositiveChapterInt(rawItem.chapterName)
    ?? parsePositiveChapterInt(rawItem.draftId)
  if (chapterNumber === undefined) {
    const itemDraftId = readOptionalTrimmedStr(rawItem.draftId)
    if (itemDraftId) {
      chapterNumber = await resolveDraftChapterById(
        itemDraftId,
        projectPath,
        deps,
        fallbackListDrafts,
        cachedDrafts,
      )
    }
  }
  if (chapterNumber === undefined) return null
  const itemDuration =
    typeof rawItem.durationMs === "number" && Number.isFinite(rawItem.durationMs) && rawItem.durationMs >= 0
      ? Math.round(rawItem.durationMs)
      : undefined
  if (rawItem.ok === false) {
    const errMsg = readOptionalTrimmedStr(rawItem.error)
    const code = extractLeadingErrorCode(errMsg)
    return {
      chapterNumber,
      outcome: "fail",
      blockingGates: [code ?? `${op}_failed`],
      durationMs: itemDuration,
      errorMessage: errMsg,
    }
  }
  return {
    chapterNumber,
    outcome: "pass",
    blockingGates: [],
    durationMs: itemDuration,
  }
}

async function resolveBatchFromResults(
  results: readonly unknown[],
  op: StateOp,
  projectPath: string,
  deps: StateBridgeDeps,
  durationMs: number,
  fallbackListDrafts: DraftLister | undefined,
  cachedDrafts: { list: ChapterDraft[] | null },
): Promise<ResolvedBatchTelemetryItem[] | null> {
  const resolved: ResolvedBatchTelemetryItem[] = []
  for (const rawItem of results) {
    const entry = await resolveBatchResultItem(
      rawItem,
      op,
      projectPath,
      deps,
      fallbackListDrafts,
      cachedDrafts,
    )
    if (entry) resolved.push(entry)
  }
  if (resolved.length === 0) return null
  // #217-6：批量操作耗时按涉及章节均摊，不再将整批耗时全归到 results[0].chapterNumber
  const splitDurationMs = Math.round(durationMs / resolved.length)
  return resolved.map((item) => ({
    ...item,
    durationMs: item.durationMs ?? splitDurationMs,
  }))
}

async function resolveBatchFromDraftIds(
  rawDraftIds: readonly unknown[],
  payload: StateRequestPayload,
  response: StateResponse,
  val: Record<string, unknown> | undefined,
  projectPath: string,
  deps: StateBridgeDeps,
  durationMs: number,
  fallbackListDrafts: DraftLister | undefined,
  cachedDrafts: { list: ChapterDraft[] | null },
): Promise<ResolvedBatchTelemetryItem[] | null> {
  const chapters: number[] = []
  const seen = new Set<number>()
  for (const rawId of rawDraftIds) {
    const id = readOptionalTrimmedStr(rawId)
    if (!id) continue
    const ch = await resolveDraftChapterById(id, projectPath, deps, fallbackListDrafts, cachedDrafts)
    if (ch !== undefined && !seen.has(ch)) {
      seen.add(ch)
      chapters.push(ch)
    }
  }
  if (chapters.length <= 1) return null
  const { outcome, blockingGates } = extractTelemetryOutcomeAndGates(payload.op, response)
  const splitDurationMs = Math.round(durationMs / chapters.length)
  const errorMessage = !response.ok ? response.error : readOptionalTrimmedStr(val?.error)
  return chapters.map((chapterNumber) => ({
    chapterNumber,
    outcome,
    blockingGates,
    durationMs: splitDurationMs,
    errorMessage,
  }))
}

async function resolveBatchTelemetryEntries(
  payload: StateRequestPayload,
  response: StateResponse,
  projectPath: string,
  deps: StateBridgeDeps,
  durationMs: number,
  fallbackListDrafts?: DraftLister,
): Promise<ResolvedBatchTelemetryItem[] | null> {
  const val = isPlainRecord(response.value) ? response.value : undefined
  const cachedDrafts: { list: ChapterDraft[] | null } = { list: null }

  if (val && Array.isArray(val.results) && val.results.length > 0) {
    const fromResults = await resolveBatchFromResults(
      val.results,
      payload.op,
      projectPath,
      deps,
      durationMs,
      fallbackListDrafts,
      cachedDrafts,
    )
    if (fromResults) return fromResults
  }

  const rawDraftIds = Array.isArray(payload.params?.draftIds) ? payload.params.draftIds : []
  if (rawDraftIds.length > 1) {
    return resolveBatchFromDraftIds(
      rawDraftIds,
      payload,
      response,
      val,
      projectPath,
      deps,
      durationMs,
      fallbackListDrafts,
      cachedDrafts,
    )
  }

  return null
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

  const batchEntries = await resolveBatchTelemetryEntries(
    payload,
    response,
    projectPath,
    deps,
    durationMs,
    fallbackListDrafts,
  )
  if (batchEntries && batchEntries.length > 0) {
    for (const entry of batchEntries) {
      const failureCategory = classifyFailureCategory(
        entry.outcome,
        entry.blockingGates,
        entry.errorMessage,
      )
      try {
        await recorder(projectPath, {
          chapterNumber: entry.chapterNumber,
          stage,
          outcome: entry.outcome,
          durationMs: entry.durationMs,
          blockingGates: entry.blockingGates,
          ...(failureCategory ? { failureCategory } : {}),
          actor: "mcp-bridge",
        })
      } catch (err) {
        logger.warn("mcp:state-bridge", "Failed to record batch pipeline telemetry event", {
          op: payload.op,
          stage,
          chapterNumber: entry.chapterNumber,
          error: toErrorMessage(err),
        })
      }
    }
    return
  }

  const chapterNumber = await resolveTelemetryChapterNumber(
    payload,
    response,
    projectPath,
    deps,
    fallbackListDrafts,
  )
  if (chapterNumber === undefined) return
  const { outcome, blockingGates } = extractTelemetryOutcomeAndGates(payload.op, response)
  const minorPatch = outcome === "pass" && isMinorTypoPatch(payload, response) ? true : undefined
  const val = isPlainRecord(response.value) ? response.value : undefined
  const errorMessage = !response.ok ? response.error : readOptionalTrimmedStr(val?.error)
  const failureCategory = classifyFailureCategory(outcome, blockingGates, errorMessage)
  try {
    await recorder(projectPath, {
      chapterNumber,
      stage,
      outcome,
      durationMs,
      blockingGates,
      ...(minorPatch ? { minorPatch } : {}),
      ...(failureCategory ? { failureCategory } : {}),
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
