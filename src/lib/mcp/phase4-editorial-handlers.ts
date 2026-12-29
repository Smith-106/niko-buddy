// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * Phase 4D 人类主编终审批注与平台合规原创度护栏 MCP 桥接处理器（Issue #119）。
 *
 * 边界纪律：
 * - 严格经 `@/lib/novel/review`、`@/lib/novel/de-ai`、`@/lib/novel/chapter`、`@/lib/novel/pipeline` 领域 barrel 导入；
 * - 零 LLM、确定性输出、`expectedSha256` 锚定。
 */

import { readFile } from "@/commands/fs"
import {
  findChapterFileByNumber,
  listChapterDrafts,
  readChapterDraftById,
  readDraftChapterNumber,
} from "@/lib/novel/chapter"
import {
  attachUnitDraft,
  batchUnitsFilePath,
  createBatchUnit,
  evaluateUnitGate,
  finalizeBatchUnit,
  getBatchUnitState,
  listBatchUnits,
  recordUnitBlindReviewScorecard,
  submitUnitForBlindReview,
  validateBlindReviewScorecard,
  type BatchUnitGatePolicyInput,
  type BatchUnitStatus,
} from "@/lib/novel/control-plane"
import {
  checkComplianceAndOriginality,
  type CompliancePlatform,
} from "@/lib/novel/de-ai"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import {
  analyzeTtsReadability,
  compileEditorialPatchPlan,
  listEditorialAnnotations,
  type EditorialAnnotationFilter,
} from "@/lib/novel/review"
import { DRAFT_ID_PATTERN } from "./state-bridge-types"

const VALID_STATUSES = new Set(["open", "compiled", "resolved"])
const VALID_SEVERITIES = new Set(["p0", "p1", "p2"])
const VALID_PLATFORMS = new Set<CompliancePlatform>(["tomato", "qidian", "general"])
const VALID_BATCH_UNIT_STATUSES = new Set<BatchUnitStatus>([
  "planned",
  "drafting",
  "blind_review",
  "gated",
  "committed",
  "archived",
  "failed",
])
const VALID_BATCH_OPERATIONS = new Set([
  "create",
  "attach_draft",
  "submit_blind_review",
  "record_scorecard",
  "evaluate_gate",
  "finalize",
])
const VALID_FINALIZE_OUTCOMES = new Set(["commit", "archive", "fail"])

function assertProjectPath(projectPath: string, toolName: string): string {
  const trimmed = projectPath.trim()
  if (!trimmed) {
    throw new Error(`${toolName}: projectPath 不能为空`)
  }
  return trimmed
}

function optionalPositiveInt(payload: Record<string, unknown>, key: string, toolName: string): number | undefined {
  const val = payload[key]
  if (val === undefined || val === null) return undefined
  if (typeof val !== "number" || !Number.isInteger(val) || val < 1) {
    throw new Error(`${toolName}: ${key} 必须是 >= 1 的整数`)
  }
  return val
}

function optionalString(payload: Record<string, unknown>, key: string, toolName: string): string | undefined {
  const val = payload[key]
  if (val === undefined || val === null) return undefined
  if (typeof val !== "string") {
    throw new Error(`${toolName}: ${key} 必须是字符串`)
  }
  const trimmed = val.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function optionalStringArray(payload: Record<string, unknown>, key: string, toolName: string): string[] | undefined {
  const val = payload[key]
  if (val === undefined || val === null) return undefined
  if (!Array.isArray(val)) {
    throw new Error(`${toolName}: ${key} 必须是字符串数组`)
  }
  const items: string[] = []
  for (let i = 0; i < val.length; i += 1) {
    const raw = val[i]
    if (typeof raw !== "string" || !raw.trim()) {
      throw new Error(`${toolName}: ${key}[${i}] 必须是非空字符串`)
    }
    items.push(raw.trim())
  }
  return items
}

async function resolveTargetChapterProse(
  projectPath: string,
  payload: Record<string, unknown>,
  toolName: string,
): Promise<{ content: string; chapterNumber?: number; draftId?: string }> {
  const explicitChapter = optionalPositiveInt(payload, "chapterNumber", toolName)
  const rawInline = typeof payload.draftContent === "string"
    ? payload.draftContent
    : typeof payload.text === "string"
      ? payload.text
      : typeof payload.content === "string"
        ? payload.content
        : undefined
  if (rawInline !== undefined && rawInline.trim().length > 0) {
    return { content: rawInline, ...(explicitChapter !== undefined ? { chapterNumber: explicitChapter } : {}) }
  }

  const draftId = optionalString(payload, "draftId", toolName)
  if (draftId !== undefined) {
    if (!DRAFT_ID_PATTERN.test(draftId)) {
      throw new Error(`${toolName}: 非法 draftId：${draftId}`)
    }
    const draft = await readChapterDraftById(projectPath, draftId)
    if (!draft) {
      throw new Error(`${toolName}: 找不到草稿 ${draftId}`)
    }
    const inferredChapter = explicitChapter ?? readDraftChapterNumber(draft.chapterName)
    return {
      content: draft.content,
      draftId: draft.id,
      ...(inferredChapter !== undefined ? { chapterNumber: inferredChapter } : {}),
    }
  }

  if (explicitChapter === undefined) {
    throw new Error(`${toolName}: 必须提供 draftContent/text、draftId 或 chapterNumber 之一`)
  }

  const drafts = await listChapterDrafts(projectPath)
  const activeForChapter = drafts
    .filter((d) => d.status === "draft" && readDraftChapterNumber(d.chapterName) === explicitChapter)
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
  if (activeForChapter.length > 0) {
    const latest = activeForChapter[0]!
    return { content: latest.content, chapterNumber: explicitChapter, draftId: latest.id }
  }

  const formalPath = await findChapterFileByNumber(projectPath, explicitChapter)
  if (!formalPath) {
    throw new Error(`${toolName}: 找不到第 ${explicitChapter} 章的草稿或正式章节`)
  }
  const formalContent = await readFile(formalPath)
  return { content: formalContent, chapterNumber: explicitChapter }
}

export async function handleEditorialListAnnotations(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "editorial.list_annotations"
  const root = assertProjectPath(projectPath, toolName)
  const chapterNumber = optionalPositiveInt(payload, "chapterNumber", toolName)
  const status = optionalString(payload, "status", toolName)
  const severity = optionalString(payload, "severity", toolName)

  if (status !== undefined && !VALID_STATUSES.has(status)) {
    throw new Error(`${toolName}: 无效 status：${status}`)
  }
  if (severity !== undefined && !VALID_SEVERITIES.has(severity)) {
    throw new Error(`${toolName}: 无效 severity：${severity}`)
  }

  const filter: EditorialAnnotationFilter = {
    ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(severity !== undefined ? { severity } : {}),
  }
  const annotations = await listEditorialAnnotations(root, filter)
  return {
    ok: true,
    projectPath: root,
    total: annotations.length,
    filter,
    annotations,
    zeroLlm: true,
  }
}

export async function handleEditorialCompilePatchPlan(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "editorial.compile_patch_plan"
  const root = assertProjectPath(projectPath, toolName)
  const target = await resolveTargetChapterProse(root, payload, toolName)
  if (target.chapterNumber === undefined) {
    throw new Error(`${toolName}: 无法推断 chapterNumber，请显式传入 chapterNumber`)
  }

  const annotationIds = optionalStringArray(payload, "annotationIds", toolName)
  const includeUnreplacedAsGuidance =
    typeof payload.includeUnreplacedAsGuidance === "boolean"
      ? payload.includeUnreplacedAsGuidance
      : undefined
  const includeTtsCheck = payload.includeTtsCheck === true

  const draftSha256 = (await computeCheckpointDigest(target.content)).toLowerCase()
  const plan = await compileEditorialPatchPlan(root, {
    chapterNumber: target.chapterNumber,
    draftContent: target.content,
    draftSha256,
    ...(annotationIds !== undefined ? { annotationIds } : {}),
    ...(includeUnreplacedAsGuidance !== undefined ? { includeUnreplacedAsGuidance } : {}),
  })

  return {
    ok: true,
    projectPath: root,
    ...(target.draftId !== undefined ? { draftId: target.draftId } : {}),
    ...plan,
    ...(includeTtsCheck ? { ttsReadability: analyzeTtsReadability(target.content) } : {}),
    zeroLlm: true,
  }
}

export async function handleGateCheckComplianceAndOriginality(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "gate.check_compliance_and_originality"
  const root = assertProjectPath(projectPath, toolName)
  const target = await resolveTargetChapterProse(root, payload, toolName)

  const genre = optionalString(payload, "genre", toolName)
  const rawPlatform = optionalString(payload, "platform", toolName)
  if (rawPlatform !== undefined && !VALID_PLATFORMS.has(rawPlatform as CompliancePlatform)) {
    throw new Error(`${toolName}: 无效 platform：${rawPlatform}`)
  }
  const platform = rawPlatform as CompliancePlatform | undefined
  const customRedlines = optionalStringArray(payload, "customRedlines", toolName)
  const strictMode = typeof payload.strictMode === "boolean" ? payload.strictMode : undefined

  const report = checkComplianceAndOriginality(target.content, {
    ...(genre !== undefined ? { genre } : {}),
    ...(platform !== undefined ? { platform } : {}),
    ...(customRedlines !== undefined ? { customRedlines } : {}),
    ...(strictMode !== undefined ? { strictMode } : {}),
  })

  return {
    ok: true,
    projectPath: root,
    ...(target.chapterNumber !== undefined ? { chapterNumber: target.chapterNumber } : {}),
    ...(target.draftId !== undefined ? { draftId: target.draftId } : {}),
    ...report,
    zeroLlm: true,
  }
}

function optionalPositiveIntArray(
  payload: Record<string, unknown>,
  key: string,
  toolName: string,
): number[] | undefined {
  const val = payload[key]
  if (val === undefined || val === null) return undefined
  if (!Array.isArray(val)) {
    throw new Error(`${toolName}: ${key} 必须是正整数数组`)
  }
  const out: number[] = []
  for (let i = 0; i < val.length; i += 1) {
    const item = val[i]
    if (typeof item !== "number" || !Number.isInteger(item) || item < 1) {
      throw new Error(`${toolName}: ${key}[${i}] 必须是 >= 1 的整数`)
    }
    out.push(item)
  }
  return out
}

function requireUnitIdParam(payload: Record<string, unknown>, toolName: string): string {
  const unitId = optionalString(payload, "unitId", toolName)
  if (!unitId) {
    throw new Error(`${toolName}: 必须提供非空 unitId`)
  }
  return unitId
}

function parseOptionalPolicyInput(
  payload: Record<string, unknown>,
  toolName: string,
): BatchUnitGatePolicyInput | undefined {
  const raw = payload.policy
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${toolName}: policy 必须是对象`)
  }
  return raw as BatchUnitGatePolicyInput
}

interface TrustedBatchUnitMeta {
  callerScope?: string
  callerProfile?: string
  sessionId?: string
}

function extractTrustedBatchUnitMeta(payload: Record<string, unknown>): TrustedBatchUnitMeta {
  const callerScope =
    typeof payload._trustedCallerScope === "string" && payload._trustedCallerScope.trim()
      ? payload._trustedCallerScope.trim().toLowerCase()
      : undefined
  const callerProfile =
    typeof payload._trustedCallerProfile === "string" && payload._trustedCallerProfile.trim()
      ? payload._trustedCallerProfile.trim().toLowerCase()
      : undefined
  const sessionId =
    typeof payload._trustedSessionId === "string" && payload._trustedSessionId.trim()
      ? payload._trustedSessionId.trim()
      : undefined
  return { callerScope, callerProfile, sessionId }
}

async function runBatchCreateOperation(
  root: string,
  payload: Record<string, unknown>,
  trusted: TrustedBatchUnitMeta,
  toolName: string,
): Promise<Record<string, unknown>> {
  const writerId = optionalString(payload, "writerId", toolName)
  if (!writerId) {
    throw new Error(`${toolName}: create 必须提供 writerId`)
  }
  const clientWriterSessionId = optionalString(payload, "writerSessionId", toolName)
  if (
    trusted.sessionId
    && clientWriterSessionId
    && clientWriterSessionId.toLowerCase() !== trusted.sessionId.toLowerCase()
  ) {
    throw new Error(
      `WRITER_SESSION_MISMATCH: ${toolName}(create) 声明的 writerSessionId (${clientWriterSessionId}) 与服务端可信会话 (${trusted.sessionId}) 不一致`,
    )
  }
  const unit = await createBatchUnit(root, {
    unitId: optionalString(payload, "unitId", toolName),
    title: optionalString(payload, "title", toolName),
    startChapter: optionalPositiveInt(payload, "startChapter", toolName),
    unitSize: optionalPositiveInt(payload, "unitSize", toolName),
    chapterNumbers: optionalPositiveIntArray(payload, "chapterNumbers", toolName),
    writerId,
    writerSessionId: trusted.sessionId ?? clientWriterSessionId,
    policy: parseOptionalPolicyInput(payload, toolName),
  })
  return { ok: true, projectPath: root, operation: "create", unit, zeroLlm: true }
}

async function resolveAndVerifyAttachDraftDigest(
  root: string,
  draftId: string,
  declaredSha: string | undefined,
  toolName: string,
): Promise<{ bodySha256: string; inferredChapterNumber: number | undefined }> {
  if (!DRAFT_ID_PATTERN.test(draftId)) {
    throw new Error(`${toolName}: 非法 draftId：${draftId}`)
  }
  const draft = await readChapterDraftById(root, draftId)
  if (!draft) {
    throw new Error(`${toolName}: 找不到草稿 ${draftId}`)
  }
  const actualSha = (await computeCheckpointDigest(draft.content)).toLowerCase()
  if (declaredSha !== undefined && declaredSha.trim().toLowerCase() !== actualSha) {
    throw new Error(
      `DRAFT_SHA256_MISMATCH: ${toolName} 声明的 bodySha256 (${declaredSha.slice(0, 12)}) 与草稿 ${draftId} 磁盘正文摘要 (${actualSha.slice(0, 12)}) 不一致`,
    )
  }
  return { bodySha256: actualSha, inferredChapterNumber: readDraftChapterNumber(draft.chapterName) }
}

async function runBatchAttachDraftOperation(
  root: string,
  payload: Record<string, unknown>,
  toolName: string,
): Promise<Record<string, unknown>> {
  const unitId = requireUnitIdParam(payload, toolName)
  const draftId = optionalString(payload, "draftId", toolName)
  let chapterNumber = optionalPositiveInt(payload, "chapterNumber", toolName)
  let bodySha256 = optionalString(payload, "bodySha256", toolName)

  if (draftId !== undefined) {
    const verified = await resolveAndVerifyAttachDraftDigest(root, draftId, bodySha256, toolName)
    bodySha256 = verified.bodySha256
    chapterNumber = chapterNumber ?? verified.inferredChapterNumber
  }

  if (chapterNumber === undefined) {
    throw new Error(`${toolName}: attach_draft 必须提供 chapterNumber（或可推断章号的 draftId）`)
  }

  const mechRaw = payload.mechanicalGate
  const snapRaw = payload.snapshotStaged
  if (mechRaw !== undefined && (typeof mechRaw !== "object" || mechRaw === null || Array.isArray(mechRaw))) {
    throw new Error(`${toolName}: mechanicalGate 必须是对象`)
  }
  if (snapRaw !== undefined && (typeof snapRaw !== "object" || snapRaw === null || Array.isArray(snapRaw))) {
    throw new Error(`${toolName}: snapshotStaged 必须是对象`)
  }

  const unit = await attachUnitDraft(root, {
    unitId,
    chapterNumber,
    ...(draftId !== undefined ? { draftId } : {}),
    ...(bodySha256 !== undefined ? { bodySha256 } : {}),
    ...(payload.markPatched === true ? { markPatched: true } : {}),
    ...(mechRaw ? { mechanicalGate: mechRaw as { passed: boolean; p0Count: number; p1Count: number; blockingGate?: string } } : {}),
    ...(snapRaw ? { snapshotStaged: snapRaw as { staged: boolean; snapshotSha256?: string } } : {}),
  })
  return { ok: true, projectPath: root, operation: "attach_draft", unit, zeroLlm: true }
}

async function verifyBatchUnitDraftsAccepted(
  root: string,
  chaptersToCommit: ReadonlyArray<{ chapterNumber: number; draftId: string; bodySha256: string }>,
): Promise<Record<string, unknown>> {
  const verifiedDraftIds: string[] = []
  for (const ch of chaptersToCommit) {
    const draft = await readChapterDraftById(root, ch.draftId)
    if (!draft || draft.status !== "saved") {
      throw new Error(
        `BATCH_COMMIT_REQUIRES_ACCEPTED_DRAFTS: 第 ${ch.chapterNumber} 章草稿 ${ch.draftId} 尚未正式采纳（status=${draft?.status ?? "missing"}，需为 saved）；请先在人工确认或 Full 权限下执行 draft.accept，再闭合批次台账`,
      )
    }
    const actualSha = (await computeCheckpointDigest(draft.content)).toLowerCase()
    if (actualSha !== ch.bodySha256.toLowerCase()) {
      throw new Error(
        `DRAFT_SHA256_MISMATCH: 第 ${ch.chapterNumber} 章已采纳草稿 ${ch.draftId} 正文摘要与盲审绑定摘要不一致`,
      )
    }
    verifiedDraftIds.push(ch.draftId)
  }
  return { verifiedAcceptedCount: verifiedDraftIds.length, verifiedDraftIds }
}

async function runBatchFinalizeOperation(
  root: string,
  payload: Record<string, unknown>,
  trusted: TrustedBatchUnitMeta,
  toolName: string,
): Promise<Record<string, unknown>> {
  const unitId = requireUnitIdParam(payload, toolName)
  const outcome = optionalString(payload, "outcome", toolName)
  if (!outcome || !VALID_FINALIZE_OUTCOMES.has(outcome)) {
    throw new Error(`${toolName}: finalize 必须提供有效 outcome (commit | archive | fail)`)
  }
  // 经 Rust MCP 服务端注入 `_trustedCallerScope` 时，禁止低权限（project/auto）客户端伪造 humanAcceptAuthorized；
  // 仅当服务端授予 Full scope（且客户端未显式传 false）时放行，且一律继续经 verifyBatchUnitDraftsAccepted 核验磁盘草稿 status==="saved"。
  const humanAcceptAuthorized =
    trusted.callerScope !== undefined
      ? trusted.callerScope === "full" && payload.humanAcceptAuthorized !== false
      : payload.humanAcceptAuthorized === true
  const result = await finalizeBatchUnit(root, {
    unitId,
    outcome: outcome as "commit" | "archive" | "fail",
    humanAcceptAuthorized,
    reason: optionalString(payload, "reason", toolName),
    rollbackToGatedOnError: payload.rollbackToGatedOnError === true,
    ...(outcome === "commit"
      ? { executor: (ctx) => verifyBatchUnitDraftsAccepted(root, ctx.chaptersToCommit) }
      : {}),
  })
  return { ok: true, projectPath: root, operation: "finalize", ...result, zeroLlm: true }
}

/**
 * 3 章写审单元编排只读查询与盲审评分卡干跑校验（Issue #155.3）。
 */
export async function handleEditorialBatchUnitStatus(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "editorial.batch_unit_status"
  const root = assertProjectPath(projectPath, toolName)
  const unitId = optionalString(payload, "unitId", toolName)
  const status = optionalString(payload, "status", toolName)
  if (status !== undefined && !VALID_BATCH_UNIT_STATUSES.has(status as BatchUnitStatus)) {
    throw new Error(`${toolName}: 无效 status：${status}`)
  }
  const includeTerminal = typeof payload.includeTerminal === "boolean" ? payload.includeTerminal : true
  const storePath = batchUnitsFilePath(root)

  if (unitId !== undefined) {
    const unit = await getBatchUnitState(root, unitId)
    const rawScorecard = payload.scorecardJson !== undefined ? payload.scorecardJson : payload.scorecard
    const scorecardValidation =
      unit && rawScorecard !== undefined
        ? validateBlindReviewScorecard(rawScorecard, {
            expectedWriterId: unit.writerId,
            writerSessionId: unit.writerSessionId,
            chapters: unit.chapters.map((c) => ({
              chapterNumber: c.chapterNumber,
              draftId: c.draftId,
              bodySha256: c.bodySha256,
            })),
            policy: unit.policy,
          })
        : undefined
    return {
      ok: true,
      projectPath: root,
      storePath,
      found: unit !== null,
      unit,
      ...(scorecardValidation ? { scorecardValidation } : {}),
      zeroLlm: true,
    }
  }

  const units = await listBatchUnits(root, {
    ...(status !== undefined ? { status: status as BatchUnitStatus } : {}),
    includeTerminal,
  })
  return {
    ok: true,
    projectPath: root,
    storePath,
    total: units.length,
    units,
    zeroLlm: true,
  }
}

/**
 * 3 章写审单元状态机原子推进与冷盲审 JSON 计分卡硬门控（Issue #155.3）。
 */
export async function handleEditorialBatchUnitAction(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "editorial.batch_unit_action"
  const root = assertProjectPath(projectPath, toolName)
  const trusted = extractTrustedBatchUnitMeta(payload)
  const operation = optionalString(payload, "operation", toolName)
  if (!operation || !VALID_BATCH_OPERATIONS.has(operation)) {
    throw new Error(
      `${toolName}: operation 必须是 create | attach_draft | submit_blind_review | record_scorecard | evaluate_gate | finalize`,
    )
  }

  if (operation === "create") {
    return runBatchCreateOperation(root, payload, trusted, toolName)
  }
  if (operation === "attach_draft") {
    return runBatchAttachDraftOperation(root, payload, toolName)
  }
  if (operation === "submit_blind_review") {
    const unitId = requireUnitIdParam(payload, toolName)
    const res = await submitUnitForBlindReview(root, { unitId })
    return { ok: true, projectPath: root, operation, ...res, zeroLlm: true }
  }
  if (operation === "record_scorecard") {
    if (
      trusted.callerScope !== undefined
      && trusted.callerScope !== "project"
      && trusted.callerScope !== "auto"
      && trusted.callerScope !== "full"
    ) {
      throw new Error(
        `PROJECT_SCOPE_REQUIRED: ${toolName}(record_scorecard) 需要 project 及以上权限（当前：${trusted.callerScope}）`,
      )
    }
    if (
      trusted.callerProfile !== undefined
      && trusted.callerProfile !== "reviewer"
      && trusted.callerProfile !== "full-legacy"
    ) {
      throw new Error(
        `REVIEWER_PROFILE_REQUIRED: ${toolName}(record_scorecard) 仅允许 reviewer 或 full-legacy 角色提交冷盲审评分卡（当前：${trusted.callerProfile}）`,
      )
    }
    const unitId = requireUnitIdParam(payload, toolName)
    const res = await recordUnitBlindReviewScorecard(root, {
      unitId,
      scorecard: payload.scorecard,
      scorecardJson: typeof payload.scorecardJson === "string" ? payload.scorecardJson : undefined,
      ...(trusted.sessionId ? { trustedReviewerSessionId: trusted.sessionId } : {}),
    })
    return { ok: true, projectPath: root, operation, ...res, zeroLlm: true }
  }
  if (operation === "evaluate_gate") {
    const unitId = requireUnitIdParam(payload, toolName)
    const res = await evaluateUnitGate(root, { unitId })
    return { ok: true, projectPath: root, operation, ...res, zeroLlm: true }
  }
  return runBatchFinalizeOperation(root, payload, trusted, toolName)
}
