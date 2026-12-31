// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * draft-record-review-tool.ts — `draft.record_review` 审阅门控写回工具实现。
 *
 * 严守 `Consistency(P0) > Anti-AI(P1) > Quality(P2)` 与 `status.json` 唯一真源：
 * 仅可将匹配草稿从 `"pending"` 升至 `"ready"`，绝不写入 `"accepted"`，
 * 绝不在 `status.json` 未初始化时另建第二份状态文件。
 */

import { readFile } from "@/commands/fs"
import { loadBookRulesReadOnly } from "@/lib/novel/canon"
import { externalDraftTargetKey, listChapterDrafts, readChapterDraftById, readDraftChapterNumber, recordDraftAdoptionGate, type DeepChapterDecisionGates, type DeepChapterGateVerdict } from "@/lib/novel/chapter"
import { DRAFTS_DIR, buildNextStatus, createNovelSessionId, isActiveChatDeepChapterSession, updateNovelSessionStatus, type appendReviewLedgerEntry, type ChapterDraft, type ExternalDraftReviewRoundEntry, type ExternalDraftStatusEntry, type HeterogeneousModelGateResult, type LatestReviewPointer, type NovelDraftStatus, type NovelSessionStatus, type NovelSessionStatusMutator } from "@/lib/novel/control-plane"
import { logger, toErrorMessage } from "@/lib/utils"
import { evaluateDraftAutoArm } from "@/lib/novel/director"
import { applyDraftAutoArmPatch, assertAutoArmPatchNeverAccepts, buildDraftAutoArmPatch, buildDraftAutoArmRecord, type DraftAutoArmStatus } from "@/lib/novel/governance"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import type { NovelReviewResult, SixReviewDimensionKey, Style07ImmersionChecks } from "@/lib/novel/review"
import { applyStyle07ImmersionAdjudication } from "./draft-record-review-style07"
import { enforceDraftReviewHeterogeneousGate, persistDraftReviewLedgerBestEffort } from "./draft-record-review-ledger"
import {
  runMechanicalGateForMcp,
  type MechanicalGateCompactReport,
  type MechanicalGateInput,
} from "./mechanical-gate"
import {
  maybeAutoCommitVerifiedDraft,
  type VerifiedAutoCommitOutcome,
} from "./verified-auto-commit"
import {
  appendConvergenceHintToWorkflowHint,
  evaluateDraftConvergence,
  type DraftConvergenceHint,
  type DraftRecommendedAction,
} from "./draft-convergence-helpers"
import { projectRoot } from "./workflow-draft-shared"
import {
  MAX_DRAFT_REVIEW_BLOCKING_ISSUE_CHARS,
  adjudicateReviewWithBookRules,
  buildGateEntryFromInput,
  buildReviewWorkflowHint,
  mergeRecordedDimensionResults,
  normalizePartialDraftStatus,
  parseDraftRecordReviewInput,
  partitionBlockingIssuesByGate,
  resolveNextAdoptionGateStatus,
  resolveRecordedOverallVerdict,
  toGateRunStatus,
  toQualityAutoArmGateRunStatus,
  type BinaryReviewGateInput,
  type BookRulesReviewAdjudication,
  type DraftRecordReviewStatusJsonReason,
  type DraftReviewGates,
  type QualityReviewGateInput,
} from "./draft-record-review-helpers"

export {
  MAX_DRAFT_REVIEW_BLOCKING_ISSUE_CHARS,
  type BinaryReviewGateInput,
  type DraftRecordReviewStatusJsonReason,
  type QualityReviewGateInput,
}

export interface DraftRecordReviewDeps {
  listDrafts: (projectPath: string) => Promise<ChapterDraft[]>
  readDraft?: (projectPath: string, draftId: string) => Promise<ChapterDraft | null>
  updateSessionStatus: (
    projectPath: string,
    mutator: NovelSessionStatusMutator,
  ) => Promise<NovelSessionStatus | null>
  runMechanicalGate?: (
    input: MechanicalGateInput & { detailLevel: "compact" },
  ) => Promise<MechanicalGateCompactReport>
  loadBookRules?: typeof loadBookRulesReadOnly
  recordAdoptionGate?: typeof recordDraftAdoptionGate
  skipAdoptionGatePersistence?: boolean
  appendReviewLedger?: typeof appendReviewLedgerEntry
  skipReviewLedgerPersistence?: boolean
  maybeAutoCommit?: typeof maybeAutoCommitVerifiedDraft
  callerProfile?: string
  nowIso?: () => string
}

export interface DraftRecordReviewResult {
  projectPath: string
  draftId: string
  chapterName: string
  chapterNumber: number | null
  bodySha256: string
  recordedAt: string
  reviewerRole: string
  reviewerProfile?: string
  independentSlot: boolean
  gates: {
    consistency: BinaryReviewGateInput
    anti_ai: BinaryReviewGateInput
    quality: QualityReviewGateInput
  }
  overallVerdict: DeepChapterGateVerdict
  blockingGate: "consistency" | "anti_ai" | null
  overallScore: number | null
  dimensionScores: Partial<Record<SixReviewDimensionKey, number>> | null
  summary: string | null
  blockingIssues: string[]
  style07Immersion?: Style07ImmersionChecks | null
  bookRulesAdjudication?: BookRulesReviewAdjudication
  autoArm: {
    enabled: boolean
    armed: boolean
    target: DraftAutoArmStatus["target"]
    reason: string
    gateSnapshot: DraftAutoArmStatus["gateSnapshot"]
  }
  statusJsonUpdated: boolean
  statusJsonReason: DraftRecordReviewStatusJsonReason
  matchingDraftInStatus: boolean
  draftStatusBefore: NovelDraftStatus | null
  draftStatusAfter: NovelDraftStatus | null
  requiresHumanAccept: boolean
  convergenceHint: DraftConvergenceHint | null
  recommendedAction: DraftRecommendedAction
  convergenceReason: string | null
  verifiedAutoCommit?: VerifiedAutoCommitOutcome
  heterogeneousModelGate?: HeterogeneousModelGateResult
  latestReviewPointer?: LatestReviewPointer
  workflowHint: string
}

interface DraftReviewMechanicalOverrideOutcome {
  effectiveGates: DraftReviewGates
  effectiveBlockingIssues: string[]
  mechanicalOverrideNotes: string[]
  mechanicalP0Findings: NovelReviewResult[]
  mechanicalP1Findings: NovelReviewResult[]
}

interface DraftReviewStatusOutcome {
  updated: boolean
  reason: DraftRecordReviewStatusJsonReason
  matchingDraftInStatus: boolean
  draftStatusBefore: NovelDraftStatus | null
  draftStatusAfter: NovelDraftStatus | null
}

interface DraftReviewStatusMutationContext {
  recordedAt: string
  draft: ChapterDraft
  draftPath: string
  draftChapterNumber: number | undefined
  targetKey: string
  callerProfile?: string
  reviewerRole: string
  overallScore: number | null
  dimensionScores: Partial<Record<SixReviewDimensionKey, number>> | null
  summary: string | null
  style07Immersion: Style07ImmersionChecks | null
  effectiveGates: DraftReviewGates
  effectiveBlockingIssues: string[]
  blockingGate: "consistency" | "anti_ai" | null
  overallVerdict: DeepChapterGateVerdict
  mechanicalP0Findings: NovelReviewResult[]
  mechanicalP1Findings: NovelReviewResult[]
  autoArmRecord: ReturnType<typeof buildDraftAutoArmRecord>
  autoArmPatch: ReturnType<typeof buildDraftAutoArmPatch>
  statusOutcome: DraftReviewStatusOutcome
  historyCaptured?: ExternalDraftReviewRoundEntry[]
}

async function readTargetDraftForReview(
  projectPath: string,
  draftId: string,
  expectedSha256: string,
  deps: DraftRecordReviewDeps,
  _depsOverrides?: Partial<DraftRecordReviewDeps>,
): Promise<{ draft: ChapterDraft; actualSha256: string }> {
  const draft = deps.readDraft
    ? await deps.readDraft(projectPath, draftId)
    : (await deps.listDrafts(projectPath)).find((d) => d.id === draftId) ?? null
  if (!draft) {
    throw new Error(`找不到草稿：${draftId}`)
  }
  if (draft.status !== "draft") {
    throw new Error(
      `DRAFT_NOT_REVIEWABLE: 草稿 ${draftId} 当前状态为 ${draft.status}，仅允许对 status="draft" 的草稿记录审阅结论`,
    )
  }

  const actualSha256 = await computeCheckpointDigest(draft.content)
  if (actualSha256 !== expectedSha256) {
    throw new Error(
      `DRAFT_SHA256_MISMATCH: 草稿 ${draftId} 正文校验和不匹配（期望 ${expectedSha256}，实际 ${actualSha256}），请重新调用 draft.read 后复核`,
    )
  }
  return { draft, actualSha256 }
}

async function assertLatestDraftUnchanged(
  projectPath: string,
  draft: ChapterDraft,
  deps: DraftRecordReviewDeps,
): Promise<void> {
  // 在写回 status.json 前重新校验草稿状态，拦截并发采纳（saved）/丢弃（failed）或移除竞态。
  const latestDraft = deps.readDraft
    ? await deps.readDraft(projectPath, draft.id)
    : (await deps.listDrafts(projectPath)).find((d) => d.id === draft.id) ?? null
  if (!latestDraft) {
    throw new Error(
      `DRAFT_CONFLICT: 草稿 ${draft.id} 在审阅期间已被移除，已中止 status.json 回写`,
    )
  }
  if (latestDraft.status !== "draft") {
    throw new Error(
      `DRAFT_CONFLICT: 草稿 ${draft.id} 在审阅期间状态已变更为 ${latestDraft.status}，已中止 status.json 回写`,
    )
  }
  if (latestDraft.content !== draft.content) {
    throw new Error(
      `DRAFT_CONFLICT: 草稿 ${draft.id} 正文在审阅期间发生变更，已中止 status.json 回写`,
    )
  }
}

async function applyMechanicalGateOverrides(
  projectPath: string,
  draftContent: string,
  draftChapterNumber: number | undefined,
  gates: DraftReviewGates,
  blockingIssues: string[],
  deps: DraftRecordReviewDeps,
): Promise<DraftReviewMechanicalOverrideOutcome> {
  // 反自证机械门控核验：当调用方声明 consistency="pass" 或 anti_ai="pass" 时，
  // 先执行零 LLM 确定性 runMechanicalGateForMcp；若存在 P0/P1 机械 error，强制覆写为 "fail" 并追加阻断项。
  const effectiveGates: DraftReviewGates = { ...gates }
  const effectiveBlockingIssues = [...blockingIssues]
  const mechanicalOverrideNotes: string[] = []
  let mechanicalP0Findings: NovelReviewResult[] = []
  let mechanicalP1Findings: NovelReviewResult[] = []

  if (effectiveGates.consistency !== "pass" && effectiveGates.anti_ai !== "pass") {
    return {
      effectiveGates,
      effectiveBlockingIssues,
      mechanicalOverrideNotes,
      mechanicalP0Findings,
      mechanicalP1Findings,
    }
  }

  const mechanicalReport = await (deps.runMechanicalGate ?? runMechanicalGateForMcp)({
    projectPath,
    text: draftContent,
    chapterNumber: draftChapterNumber,
    detailLevel: "compact",
  })
  const p0Errors = mechanicalReport.issues.filter(
    (issue) => issue.priority === "P0" && issue.severity === "error",
  )
  const p1Errors = mechanicalReport.issues.filter(
    (issue) => issue.priority === "P1" && issue.severity === "error",
  )
  const hasP0Blockers = mechanicalReport.summary.p0ErrorCount > 0 || p0Errors.length > 0
  const hasP1Blockers = mechanicalReport.summary.p1ErrorCount > 0 || p1Errors.length > 0

  if (effectiveGates.consistency === "pass" && hasP0Blockers) {
    effectiveGates.consistency = "fail"
    const p0Blockers =
      p0Errors.length > 0
        ? p0Errors.map((issue) => `[机械P0阻断] ${issue.message}`)
        : [`[机械P0阻断] 检测到 ${mechanicalReport.summary.p0ErrorCount} 项 P0 机械连续性/规则错误`]
    mechanicalP0Findings = p0Errors.map((issue) => ({
      severity: issue.severity,
      type: issue.type,
      message: issue.message,
      evidence: issue.evidence,
      relatedMemory: "",
      suggestion: issue.suggestion,
      ...(issue.continuityMeta ? { continuityMeta: issue.continuityMeta } : {}),
    }))
    for (const msg of p0Blockers) {
      if (!effectiveBlockingIssues.includes(msg)) effectiveBlockingIssues.push(msg)
    }
    mechanicalOverrideNotes.push(
      `consistency 被机械门控覆写为 fail（${mechanicalReport.summary.p0ErrorCount || p0Errors.length} 项 P0 错误）`,
    )
  }

  if (effectiveGates.anti_ai === "pass" && hasP1Blockers) {
    effectiveGates.anti_ai = "fail"
    const p1Blockers =
      p1Errors.length > 0
        ? p1Errors.map((issue) => `[机械P1阻断] ${issue.message}`)
        : [`[机械P1阻断] 检测到 ${mechanicalReport.summary.p1ErrorCount} 项 P1 机械去 AI 味阻断错误`]
    mechanicalP1Findings = p1Errors.map((issue) => ({
      severity: issue.severity,
      type: issue.type,
      message: issue.message,
      evidence: issue.evidence,
      relatedMemory: "",
      suggestion: issue.suggestion,
    }))
    for (const msg of p1Blockers) {
      if (!effectiveBlockingIssues.includes(msg)) effectiveBlockingIssues.push(msg)
    }
    mechanicalOverrideNotes.push(
      `anti_ai 被机械门控覆写为 fail（${mechanicalReport.summary.p1ErrorCount || p1Errors.length} 项 P1 错误）`,
    )
  }

  return {
    effectiveGates,
    effectiveBlockingIssues,
    mechanicalOverrideNotes,
    mechanicalP0Findings,
    mechanicalP1Findings,
  }
}

function buildNextDecisionGatesForReview(
  prevGates: DeepChapterDecisionGates | undefined,
  ctx: DraftReviewStatusMutationContext,
): DeepChapterDecisionGates {
  const buckets = partitionBlockingIssuesByGate(ctx.effectiveGates, ctx.effectiveBlockingIssues)
  return {
    consistency: buildGateEntryFromInput(
      prevGates?.consistency,
      ctx.effectiveGates.consistency,
      ctx.recordedAt,
      buckets.consistency,
      ctx.mechanicalP0Findings,
    ),
    anti_ai: buildGateEntryFromInput(
      prevGates?.anti_ai,
      ctx.effectiveGates.anti_ai,
      ctx.recordedAt,
      buckets.anti_ai,
      ctx.mechanicalP1Findings,
    ),
    quality: buildGateEntryFromInput(
      prevGates?.quality,
      ctx.effectiveGates.quality,
      ctx.recordedAt,
      buckets.quality,
    ),
    overall: ctx.overallVerdict,
  }
}

function buildExternalStateEntryForReview(
  prevEntry: ExternalDraftStatusEntry | undefined,
  draftStatus: NovelDraftStatus,
  nextGates: DeepChapterDecisionGates,
  nextDims: NovelSessionStatus["dimension_results"],
  ctx: DraftReviewStatusMutationContext,
): ExternalDraftStatusEntry {
  const entry: ExternalDraftStatusEntry & { style07_immersion?: Style07ImmersionChecks } = {
    draft_id: ctx.draft.id,
    file_path: ctx.draftPath,
    chapter_name: ctx.draft.chapterName,
    ...(ctx.draftChapterNumber !== undefined ? { chapter_number: ctx.draftChapterNumber } : {}),
    target_key: ctx.targetKey,
    draft_status: draftStatus,
    decision_gates: nextGates,
    draft_auto_arm: ctx.autoArmRecord,
    ...(nextDims !== undefined ? { dimension_results: nextDims } : {}),
    ...(ctx.style07Immersion ? { style07_immersion: ctx.style07Immersion } : {}),
    ...(ctx.callerProfile ? { reviewer_profile: ctx.callerProfile } : {}),
    ...(ctx.reviewerRole ? { reviewer_role: ctx.reviewerRole } : {}),
    ...(ctx.draft.revisionRound !== undefined ? { revision_round: ctx.draft.revisionRound } : {}),
    updated_at: ctx.recordedAt,
    ...(prevEntry?.accepted_at ? { accepted_at: prevEntry.accepted_at } : {}),
    ...(prevEntry?.formal_chapter_path ? { formal_chapter_path: prevEntry.formal_chapter_path } : {}),
  }
  return entry
}

function prepareDraftBaseForAutoArm(
  base: NovelSessionStatus,
  autoArmPatch: ReturnType<typeof buildDraftAutoArmPatch>,
  isPartial: boolean | undefined,
): NovelSessionStatus {
  assertAutoArmPatchNeverAccepts(autoArmPatch)
  const normalizedDraftStatus = normalizePartialDraftStatus(isPartial, base.draft.draft_status)
  return normalizedDraftStatus !== base.draft.draft_status
    ? { ...base, draft: { ...base.draft, draft_status: normalizedDraftStatus } }
    : base
}

function resolvePartialSafeAutoArmPatch(
  autoArmPatch: ReturnType<typeof buildDraftAutoArmPatch>,
  isPartial: boolean | undefined,
): ReturnType<typeof buildDraftAutoArmPatch> {
  return isPartial === true && autoArmPatch.draft_status === "ready"
    ? { ...autoArmPatch, draft_status: null }
    : autoArmPatch
}

function detectDraftReviewStatusConflict(
  existing: NovelSessionStatus,
  draftId: string,
): string | null {
  // 并发防护：若 status.json 已清空 draft_id 或该草稿已由并发采纳/拒绝进入终态，
  // 返回冲突说明放弃写盘，绝不将陈旧审阅态写回覆盖已完结章节。
  if (!existing.draft?.draft_id?.trim()) {
    return `DRAFT_CONFLICT: status.json 已清空 draft_id，已中止草稿 ${draftId} 的审阅状态回写`
  }
  const existingExternalState = existing.external_draft_states?.[draftId]
  if (
    existingExternalState?.draft_status === "accepted"
    || existingExternalState?.draft_status === "rejected"
  ) {
    return `DRAFT_CONFLICT: status.json 中草稿 ${draftId} 已处于终态 ${existingExternalState.draft_status}，已中止审阅状态回写`
  }
  if (
    existing.draft.draft_id === draftId
    && (existing.draft.draft_status === "accepted" || existing.draft.draft_status === "rejected")
    && (
      existing.draft.accepted_at !== undefined
      || existing.draft.rejected_at !== undefined
      || existing.status === "completed"
    )
  ) {
    return `DRAFT_CONFLICT: status.json 主槽草稿 ${draftId} 已流转为终态 ${existing.draft.draft_status}，已中止审阅状态回写`
  }
  return null
}

function initReviewStatusForDraft(
  ctx: DraftReviewStatusMutationContext,
  conversationId: string,
  taskId: string,
): NovelSessionStatus {
  // 1. status.json 尚未初始化：直接在唯一真源 `.novel/status.json` 内初始化并绑定本草稿（绝不新建第二份文件）。
  const nextDecisionGates = buildNextDecisionGatesForReview(undefined, ctx)
  const nextDimensionResults = ctx.dimensionScores
    ? mergeRecordedDimensionResults(undefined, ctx.dimensionScores, ctx.summary)
    : undefined
  const initialBase: NovelSessionStatus = {
    schema_version: "1",
    session_id: createNovelSessionId(new Date(ctx.recordedAt)),
    source: "deep_chapter_generation",
    created_at: ctx.recordedAt,
    updated_at: ctx.recordedAt,
    status: "running",
    active_step_index: 3,
    current_task: {
      task_id: taskId,
      conversation_id: conversationId,
      user_request: `外部草稿 ${ctx.draft.chapterName}`,
      chapter_number: ctx.draftChapterNumber,
      checkpoint_stage: "after_review",
      status: "running",
    },
    draft: {
      draft_id: ctx.draft.id,
      file_path: ctx.draftPath,
      draft_status: "pending",
      checkpoint_stage: "after_review",
      updated_at: ctx.recordedAt,
    },
    decision_gates: nextDecisionGates,
    evidence_refs: [ctx.draftPath],
    ...(nextDimensionResults !== undefined ? { dimension_results: nextDimensionResults } : {}),
    external_draft_revisions: { [ctx.targetKey]: ctx.draft.revisionRound ?? 0 },
  }
  const patched = applyDraftAutoArmPatch(
    prepareDraftBaseForAutoArm(initialBase, ctx.autoArmPatch, ctx.draft.partial),
    resolvePartialSafeAutoArmPatch(ctx.autoArmPatch, ctx.draft.partial),
  )
  patched.external_draft_states = {
    [ctx.draft.id]: buildExternalStateEntryForReview(
      undefined,
      patched.draft.draft_status,
      nextDecisionGates,
      nextDimensionResults,
      ctx,
    ),
  }
  patched.external_draft_review_history = appendReviewHistoryMap(undefined, ctx)
  ctx.statusOutcome.matchingDraftInStatus = true
  ctx.statusOutcome.draftStatusBefore = null
  ctx.statusOutcome.draftStatusAfter = patched.draft.draft_status
  ctx.statusOutcome.updated = true
  ctx.statusOutcome.reason = "initialized_for_draft"
  return patched
}

function updateMatchingPrimaryDraftStatus(
  existing: NovelSessionStatus,
  ctx: DraftReviewStatusMutationContext,
): NovelSessionStatus {
  // 2. 主槽已绑定本草稿：原位更新门控、维度分与 auto-arm（严禁覆盖 ready/accepted/rejected/superseded）。
  ctx.statusOutcome.matchingDraftInStatus = true
  ctx.statusOutcome.draftStatusBefore = existing.draft.draft_status
  const nextDecisionGates = buildNextDecisionGatesForReview(existing.decision_gates, ctx)
  const nextDimensionResults = ctx.dimensionScores
    ? mergeRecordedDimensionResults(existing.dimension_results, ctx.dimensionScores, ctx.summary)
    : existing.dimension_results

  const nextBuilt = buildNextStatus(existing, {
    updated_at: ctx.recordedAt,
    status: existing.status,
    decision_gates: nextDecisionGates,
    ...(nextDimensionResults !== undefined ? { dimension_results: nextDimensionResults } : {}),
  })
  const nextBase: NovelSessionStatus = {
    ...existing,
    ...nextBuilt,
  }

  const patched = applyDraftAutoArmPatch(
    prepareDraftBaseForAutoArm(nextBase, ctx.autoArmPatch, ctx.draft.partial),
    resolvePartialSafeAutoArmPatch(ctx.autoArmPatch, ctx.draft.partial),
  )
  patched.external_draft_states = {
    ...(existing.external_draft_states ?? {}),
    [ctx.draft.id]: buildExternalStateEntryForReview(
      existing.external_draft_states?.[ctx.draft.id],
      patched.draft.draft_status,
      nextDecisionGates,
      nextDimensionResults,
      ctx,
    ),
  }
  patched.external_draft_review_history = appendReviewHistoryMap(existing.external_draft_review_history, ctx)
  ctx.statusOutcome.draftStatusAfter = patched.draft.draft_status
  ctx.statusOutcome.updated = true
  ctx.statusOutcome.reason = "updated_matching_draft"
  return patched
}

function updateExternalDraftStateOnly(
  existing: NovelSessionStatus,
  ctx: DraftReviewStatusMutationContext,
): NovelSessionStatus {
  // 3. 主槽正被运行中 Chat `.novel/drafts/` 会话占用：严禁覆盖主槽，落入 external_draft_states[draft.id]。
  const prevEntry = existing.external_draft_states?.[ctx.draft.id]
  const prevEntryStatus: NovelDraftStatus = prevEntry?.draft_status ?? "pending"
  const nextDecisionGates = buildNextDecisionGatesForReview(prevEntry?.decision_gates, ctx)
  const nextEntryDimensions = ctx.dimensionScores
    ? mergeRecordedDimensionResults(prevEntry?.dimension_results, ctx.dimensionScores, ctx.summary)
    : prevEntry?.dimension_results

  assertAutoArmPatchNeverAccepts(ctx.autoArmPatch)
  const patchedSlot = applyDraftAutoArmPatch(
    { draft: { draft_status: prevEntryStatus } },
    ctx.autoArmPatch,
  )
  const nextEntryStatus = normalizePartialDraftStatus(
    ctx.draft.partial,
    patchedSlot.draft.draft_status as NovelDraftStatus,
  )
  const nextExternalStates: Record<string, ExternalDraftStatusEntry> = {
    ...(existing.external_draft_states ?? {}),
    [ctx.draft.id]: buildExternalStateEntryForReview(
      prevEntry,
      nextEntryStatus,
      nextDecisionGates,
      nextEntryDimensions,
      ctx,
    ),
  }
  const nextBuilt = buildNextStatus(existing, {
    updated_at: ctx.recordedAt,
    status: existing.status,
    external_draft_states: nextExternalStates,
    external_draft_review_history: appendReviewHistoryMap(existing.external_draft_review_history, ctx),
  })
  ctx.statusOutcome.matchingDraftInStatus = false
  ctx.statusOutcome.draftStatusBefore = prevEntryStatus
  ctx.statusOutcome.draftStatusAfter = nextEntryStatus
  ctx.statusOutcome.updated = true
  ctx.statusOutcome.reason = "updated_external_draft_state"
  return {
    ...existing,
    ...nextBuilt,
  }
}

function rebindPrimaryDraftSlotStatus(
  existing: NovelSessionStatus,
  ctx: DraftReviewStatusMutationContext,
  conversationId: string,
  taskId: string,
): NovelSessionStatus {
  // 4. 主槽指向旧 `.qm-drafts/` 草稿或已采纳/已完成空闲会话：重绑主槽至本草稿并应用 auto-arm。
  const prevEntry = existing.external_draft_states?.[ctx.draft.id]
  const prevDraftStatus: NovelDraftStatus = prevEntry?.draft_status ?? "pending"
  const nextDecisionGates = buildNextDecisionGatesForReview(prevEntry?.decision_gates, ctx)
  const nextDimensionResults = ctx.dimensionScores
    ? mergeRecordedDimensionResults(prevEntry?.dimension_results, ctx.dimensionScores, ctx.summary)
    : prevEntry?.dimension_results

  const nextBuilt = buildNextStatus(existing, {
    updated_at: ctx.recordedAt,
    status: "running",
    active_step_index: 3,
    current_task: {
      task_id: taskId,
      conversation_id: conversationId,
      user_request: `外部草稿 ${ctx.draft.chapterName}`,
      chapter_number: ctx.draftChapterNumber,
      checkpoint_stage: "after_review",
      status: "running",
      last_error: undefined,
    },
    draft: {
      draft_id: ctx.draft.id,
      file_path: ctx.draftPath,
      draft_status: prevDraftStatus,
      checkpoint_stage: "after_review",
      updated_at: ctx.recordedAt,
      accepted_at: prevEntry?.accepted_at,
      rejected_at: undefined,
      formal_chapter_path: prevEntry?.formal_chapter_path,
    },
    decision_gates: nextDecisionGates,
    resume_checkpoint: undefined,
    ...(nextDimensionResults !== undefined ? { dimension_results: nextDimensionResults } : {}),
  })
  const nextBase: NovelSessionStatus = {
    ...existing,
    ...nextBuilt,
  }
  const patched = applyDraftAutoArmPatch(
    prepareDraftBaseForAutoArm(nextBase, ctx.autoArmPatch, ctx.draft.partial),
    resolvePartialSafeAutoArmPatch(ctx.autoArmPatch, ctx.draft.partial),
  )
  patched.external_draft_states = {
    ...(existing.external_draft_states ?? {}),
    [ctx.draft.id]: buildExternalStateEntryForReview(
      prevEntry,
      patched.draft.draft_status,
      nextDecisionGates,
      nextDimensionResults,
      ctx,
    ),
  }
  patched.external_draft_review_history = appendReviewHistoryMap(existing.external_draft_review_history, ctx)
  ctx.statusOutcome.matchingDraftInStatus = true
  ctx.statusOutcome.draftStatusBefore = prevDraftStatus
  ctx.statusOutcome.draftStatusAfter = patched.draft.draft_status
  ctx.statusOutcome.updated = true
  ctx.statusOutcome.reason = "rebound_external_draft"
  return patched
}

function appendReviewHistoryMap(
  existingHistory: NovelSessionStatus["external_draft_review_history"],
  ctx: DraftReviewStatusMutationContext,
): NonNullable<NovelSessionStatus["external_draft_review_history"]> {
  const prevList = existingHistory?.[ctx.targetKey] ?? []
  const byRound = new Map<number, ExternalDraftReviewRoundEntry>()
  for (const item of prevList) byRound.set(item.round, item)
  const round = ctx.draft.revisionRound ?? 0
  const p0Passed = ctx.effectiveGates.consistency === "pass"
  const p1Passed = ctx.effectiveGates.anti_ai === "pass"
  const minorP2Only = p0Passed && p1Passed && ctx.effectiveGates.quality !== "fail"
  const roundEntry: ExternalDraftReviewRoundEntry & { style07Immersion?: Style07ImmersionChecks } = {
    round,
    p0Passed,
    p1Passed,
    ...(ctx.effectiveGates.quality !== "not_evaluated"
      ? { qualityVerdict: ctx.effectiveGates.quality }
      : {}),
    minorP2Only,
    ...(ctx.overallScore !== null ? { overallScore: ctx.overallScore } : {}),
    ...(ctx.style07Immersion ? { style07Immersion: ctx.style07Immersion } : {}),
    updatedAt: ctx.recordedAt,
  }
  byRound.set(round, roundEntry)
  const nextList = [...byRound.values()].sort((a, b) => a.round - b.round).slice(-20)
  ctx.historyCaptured = nextList
  return { ...(existingHistory ?? {}), [ctx.targetKey]: nextList }
}

function applyReviewStatusMutation(
  existing: NovelSessionStatus | null,
  ctx: DraftReviewStatusMutationContext,
  onConflict: (message: string) => void,
): NovelSessionStatus | null {
  const conversationId = ctx.draft.sourceConversationId || "mcp:draft.record_review"
  const taskId = `tsk-${conversationId.replace(/[^a-zA-Z0-9_-]/g, "-")}`

  if (existing === null) {
    return initReviewStatusForDraft(ctx, conversationId, taskId)
  }
  const conflictMessage = detectDraftReviewStatusConflict(existing, ctx.draft.id)
  if (conflictMessage) {
    onConflict(conflictMessage)
    return null
  }
  if (existing.draft.draft_id === ctx.draft.id) {
    return updateMatchingPrimaryDraftStatus(existing, ctx)
  }
  if (isActiveChatDeepChapterSession(existing)) {
    return updateExternalDraftStateOnly(existing, ctx)
  }
  return rebindPrimaryDraftSlotStatus(existing, ctx, conversationId, taskId)
}

function computeDraftAutoArmDecision(params: {
  recordedAt: string
  effectiveAutoArmEnabled: boolean
  effectiveGates: DraftReviewMechanicalOverrideOutcome["effectiveGates"]
  overallVerdict: DeepChapterGateVerdict
}) {
  const { recordedAt, effectiveAutoArmEnabled, effectiveGates, overallVerdict } = params
  // 严格通过既有 auto-arm 纯函数链：最多升 ready，绝不 accept。
  // 保持 director-modes.ts 缺省 requiredGates=["consistency","anti_ai"] 不变；
  // 当 quality === "fail" 或 overallVerdict === "fail" 时把 quality 纳入 requiredGates，确保绝不升 ready。
  const requiredGates =
    effectiveGates.quality === "fail" || overallVerdict === "fail"
      ? (["consistency", "anti_ai", "quality"] as const)
      : (["consistency", "anti_ai"] as const)

  const autoArmDecision = evaluateDraftAutoArm({
    policy: {
      enabled: effectiveAutoArmEnabled,
      requiredGates,
    },
    gateStatuses: {
      consistency: toGateRunStatus(effectiveGates.consistency),
      anti_ai: toGateRunStatus(effectiveGates.anti_ai),
      quality: toQualityAutoArmGateRunStatus(effectiveGates.quality),
    },
  })
  const autoArmRecord = buildDraftAutoArmRecord(autoArmDecision, recordedAt)
  const autoArmPatch = buildDraftAutoArmPatch(autoArmRecord)
  assertAutoArmPatchNeverAccepts(autoArmPatch)
  return { autoArmDecision, autoArmRecord, autoArmPatch }
}

async function persistDraftAdoptionGateIfEnabled(params: {
  projectPath: string
  draft: Awaited<ReturnType<typeof readTargetDraftForReview>>["draft"]
  draftChapterNumber: number | undefined
  effectiveGates: DraftReviewMechanicalOverrideOutcome["effectiveGates"]
  overallVerdict: DeepChapterGateVerdict
  depsOverrides?: Partial<DraftRecordReviewDeps>
}): Promise<void> {
  const { projectPath, draft, draftChapterNumber, effectiveGates, overallVerdict, depsOverrides } = params
  const nextGateStatus = resolveNextAdoptionGateStatus(
    draft,
    effectiveGates,
    overallVerdict,
    draftChapterNumber,
  )
  const shouldSkipAdoptionGatePersistence =
    depsOverrides?.skipAdoptionGatePersistence !== undefined
      ? depsOverrides.skipAdoptionGatePersistence
      : depsOverrides?.recordAdoptionGate === undefined
        && depsOverrides?.listDrafts !== undefined
        && depsOverrides?.readDraft === undefined
  const recordAdoptionGateFn = shouldSkipAdoptionGatePersistence
    ? undefined
    : (depsOverrides?.recordAdoptionGate ?? recordDraftAdoptionGate)
  if (recordAdoptionGateFn) {
    await recordAdoptionGateFn(projectPath, draft, nextGateStatus)
  }
}

async function applyBookRulesQualityAdjudication(
  projectPath: string,
  gates: DraftReviewGates,
  blockingIssues: string[],
  overallScore: number | null,
  dimensionScores: Partial<Record<SixReviewDimensionKey, number>> | null,
  deps: DraftRecordReviewDeps,
  style07Immersion?: Style07ImmersionChecks | null,
) {
  const loader = deps.loadBookRules ?? loadBookRulesReadOnly
  let res: Awaited<ReturnType<typeof loadBookRulesReadOnly>>
  try {
    res = await loader(projectPath, readFile, { failOnCorrupt: true })
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("mcp:draft-record-review", "loadBookRulesReadOnly failed (fail-closed)", {
      projectPath,
      error: detail,
    })
    throw new Error(
      `BOOK_RULES_LOAD_FAILED: 书籍规则加载失败（Fail-Closed 阻断，禁止静默绕过质量门槛）：${detail}`,
    )
  }
  if (res.loadError) {
    logger.warn("mcp:draft-record-review", "loadBookRulesReadOnly returned loadError (fail-closed)", {
      projectPath,
      error: res.loadError,
    })
    throw new Error(
      `BOOK_RULES_LOAD_FAILED: 书籍规则损坏或读取异常（Fail-Closed 阻断，禁止静默绕过质量门槛）：${res.loadError}`,
    )
  }
  const loadedRules = res.rules
  const rulesLoaded = res.loaded
  const base = adjudicateReviewWithBookRules({
    bookRules: loadedRules,
    rulesLoaded,
    gates,
    overallScore,
    dimensionScores,
    blockingIssues,
  })
  const style07Outcome = applyStyle07ImmersionAdjudication({
    bookRules: loadedRules,
    style07Immersion,
    gates: base.effectiveGates,
    blockingIssues: base.effectiveBlockingIssues,
  })
  if (style07Outcome.overriddenQualityToFail) {
    base.adjudication.overriddenQualityToFail = true
  }
  if (style07Outcome.violation) {
    base.adjudication.violations.push(style07Outcome.violation)
  }
  return {
    ...base,
    loadedRules,
    style07Passed: !style07Outcome.violation,
  }
}

async function runVerifiedAutoCommitIfEligible(params: {
  projectPath: string
  draft: ChapterDraft
  draftChapterNumber: number | undefined
  expectedSha256: string
  actualSha256: string
  overallVerdict: DeepChapterGateVerdict
  effectiveGates: DraftReviewGates
  draftStatusAfter: NovelDraftStatus | null
  depsOverrides?: Partial<DraftRecordReviewDeps>
}): Promise<VerifiedAutoCommitOutcome | undefined> {
  const {
    projectPath,
    draft,
    draftChapterNumber,
    expectedSha256,
    actualSha256,
    overallVerdict,
    effectiveGates,
    draftStatusAfter,
    depsOverrides,
  } = params
  const eligible =
    depsOverrides?.callerProfile === "reviewer"
    && overallVerdict === "pass"
    && effectiveGates.consistency === "pass"
    && effectiveGates.anti_ai === "pass"
    && effectiveGates.quality === "pass"
    && draftStatusAfter === "ready"
    && draft.partial !== true
  if (!eligible) return undefined
  try {
    const autoCommitFn = depsOverrides.maybeAutoCommit ?? maybeAutoCommitVerifiedDraft
    return await autoCommitFn({
      projectPath,
      draftId: draft.id,
      chapterName: draft.chapterName,
      chapterNumber: draftChapterNumber ?? null,
      expectedSha256,
      bodySha256: actualSha256,
      callerProfile: depsOverrides.callerProfile,
      overallVerdict,
      gates: {
        consistency: { status: effectiveGates.consistency },
        anti_ai: { status: effectiveGates.anti_ai },
        quality: { status: effectiveGates.quality },
      },
      draftStatusAfter,
      partial: draft.partial,
    })
  } catch (err) {
    logger.warn("mcp:draft-record-review", "verifiedAutoCommit failed (non-fatal)", {
      draftId: draft.id,
      error: toErrorMessage(err),
    })
    return {
      attempted: true,
      committed: false,
      reason: `auto_commit_error:${toErrorMessage(err)}`,
    }
  }
}

function buildDraftRecordReviewResult(params: {
  projectPath: string
  draft: ChapterDraft
  draftChapterNumber: number | undefined
  actualSha256: string
  recordedAt: string
  parsed: ReturnType<typeof parseDraftRecordReviewInput>
  callerProfile?: string
  effectiveGates: DraftReviewGates
  effectiveBlockingIssues: string[]
  overallVerdict: DeepChapterGateVerdict
  blockingGate: "consistency" | "anti_ai" | null
  bookRulesAdjudication: BookRulesReviewAdjudication
  effectiveAutoArmEnabled: boolean
  autoArmDecision: { armed: boolean }
  autoArmRecord: ReturnType<typeof buildDraftAutoArmRecord>
  statusOutcome: DraftReviewStatusOutcome
  minOverallScore?: number
  blockReadyOnQualityWarning?: boolean
  style07Passed: boolean
  reviewHistory: readonly ExternalDraftReviewRoundEntry[]
  verifiedAutoCommit?: VerifiedAutoCommitOutcome
  heterogeneousModelGate?: HeterogeneousModelGateResult
  latestReviewPointer?: LatestReviewPointer
  overrides: DraftReviewMechanicalOverrideOutcome
}): DraftRecordReviewResult {
  const {
    projectPath,
    draft,
    draftChapterNumber,
    actualSha256,
    recordedAt,
    parsed,
    callerProfile,
    effectiveGates,
    effectiveBlockingIssues,
    overallVerdict,
    blockingGate,
    bookRulesAdjudication,
    effectiveAutoArmEnabled,
    autoArmDecision,
    autoArmRecord,
    statusOutcome,
    minOverallScore,
    blockReadyOnQualityWarning,
    style07Passed,
    reviewHistory,
    verifiedAutoCommit,
    heterogeneousModelGate,
    latestReviewPointer,
    overrides,
  } = params
  const convergence = evaluateDraftConvergence({
    partial: draft.partial === true,
    p0Passed: effectiveGates.consistency === "pass",
    p1Passed: effectiveGates.anti_ai === "pass",
    qualityGate: effectiveGates.quality === "not_evaluated" ? "pending" : effectiveGates.quality,
    overallScore: parsed.overallScore,
    minOverallScore,
    bookRulesViolationsCount: bookRulesAdjudication.violations.length,
    style07Passed,
    blockReadyOnQualityWarning,
    history: reviewHistory,
  })
  const baseHint = appendConvergenceHintToWorkflowHint(
    buildReviewWorkflowHint(
      draft,
      autoArmDecision.armed,
      autoArmRecord.reason,
      blockingGate,
      effectiveGates,
      overrides.mechanicalOverrideNotes,
      statusOutcome.reason,
    ),
    convergence,
  )
  const finalHint = verifiedAutoCommit?.committed
    ? `${baseHint}（已通过项目级双门控验证自动采纳并落时光机快照：${verifiedAutoCommit.formalChapterPath ?? ""}）`
    : baseHint
  return {
    projectPath,
    draftId: draft.id,
    chapterName: draft.chapterName,
    chapterNumber: draftChapterNumber ?? null,
    bodySha256: actualSha256,
    recordedAt,
    reviewerRole: parsed.reviewerRole,
    ...(callerProfile ? { reviewerProfile: callerProfile } : {}),
    independentSlot: callerProfile === "reviewer",
    gates: effectiveGates,
    overallVerdict,
    blockingGate,
    overallScore: parsed.overallScore,
    dimensionScores: parsed.dimensionScores,
    summary: parsed.summary,
    blockingIssues: effectiveBlockingIssues,
    ...(parsed.style07Immersion ? { style07Immersion: parsed.style07Immersion } : {}),
    bookRulesAdjudication,
    autoArm: {
      enabled: effectiveAutoArmEnabled,
      armed: autoArmDecision.armed,
      target: autoArmRecord.target,
      reason: autoArmRecord.reason,
      gateSnapshot: autoArmRecord.gateSnapshot,
    },
    statusJsonUpdated: statusOutcome.updated,
    statusJsonReason: statusOutcome.reason,
    matchingDraftInStatus: statusOutcome.matchingDraftInStatus,
    draftStatusBefore: statusOutcome.draftStatusBefore,
    draftStatusAfter: statusOutcome.draftStatusAfter,
    requiresHumanAccept: verifiedAutoCommit?.committed ? false : autoArmDecision.armed,
    convergenceHint: convergence.convergenceHint,
    recommendedAction: convergence.recommendedAction,
    convergenceReason: convergence.reason,
    ...(verifiedAutoCommit ? { verifiedAutoCommit } : {}),
    ...(heterogeneousModelGate ? { heterogeneousModelGate } : {}),
    ...(latestReviewPointer ? { latestReviewPointer } : {}),
    workflowHint: finalHint,
  }
}

function resolveDraftReviewDeps(
  depsOverrides?: Partial<DraftRecordReviewDeps>,
): DraftRecordReviewDeps {
  const resolvedReadDraft =
    depsOverrides?.readDraft
    ?? (depsOverrides?.listDrafts === undefined ? readChapterDraftById : undefined)
  return {
    listDrafts: listChapterDrafts,
    updateSessionStatus: updateNovelSessionStatus,
    runMechanicalGate: (input) => runMechanicalGateForMcp(input),
    nowIso: () => new Date().toISOString(),
    ...depsOverrides,
    ...(resolvedReadDraft ? { readDraft: resolvedReadDraft } : {}),
  }
}

async function persistReviewPostStatusArtifacts(
  projectPath: string,
  actualSha256: string,
  parsed: ReturnType<typeof parseDraftRecordReviewInput>,
  statusCtx: DraftReviewStatusMutationContext,
  overrides: DraftReviewMechanicalOverrideOutcome,
  depsOverrides?: Partial<DraftRecordReviewDeps>,
) {
  await persistDraftAdoptionGateIfEnabled({
    projectPath, draft: statusCtx.draft, draftChapterNumber: statusCtx.draftChapterNumber,
    effectiveGates: statusCtx.effectiveGates, overallVerdict: statusCtx.overallVerdict, depsOverrides,
  })
  const latestReviewPointer = await persistDraftReviewLedgerBestEffort({
    projectPath, draftId: statusCtx.draft.id, draftChapterNumber: statusCtx.draftChapterNumber,
    bodySha256: actualSha256, recordedAt: statusCtx.recordedAt,
    meta: parsed, overallScore: parsed.overallScore, dimensionScores: parsed.dimensionScores,
    effectiveGates: statusCtx.effectiveGates, overallVerdict: statusCtx.overallVerdict,
    mechanicalP0Count: overrides.mechanicalP0Findings.length,
    mechanicalP1Count: overrides.mechanicalP1Findings.length,
    appendReviewLedger: depsOverrides?.appendReviewLedger,
    skipReviewLedgerPersistence: depsOverrides?.skipReviewLedgerPersistence,
    hasListDraftsOverride: depsOverrides?.listDrafts !== undefined,
    hasReadDraftOverride: depsOverrides?.readDraft !== undefined,
  })
  const verifiedAutoCommit = await runVerifiedAutoCommitIfEligible({
    projectPath, draft: statusCtx.draft, draftChapterNumber: statusCtx.draftChapterNumber,
    expectedSha256: parsed.expectedSha256, actualSha256,
    overallVerdict: statusCtx.overallVerdict, effectiveGates: statusCtx.effectiveGates,
    draftStatusAfter: statusCtx.statusOutcome.draftStatusAfter, depsOverrides,
  })
  return { latestReviewPointer, verifiedAutoCommit }
}

export async function runDraftRecordReview(
  projectPath: string,
  params: Record<string, unknown> = {},
  depsOverrides?: Partial<DraftRecordReviewDeps>,
): Promise<DraftRecordReviewResult> {
  const parsed = parseDraftRecordReviewInput(projectPath, params, depsOverrides?.callerProfile)
  const heterogeneousModelGate = enforceDraftReviewHeterogeneousGate(parsed)
  const deps = resolveDraftReviewDeps(depsOverrides)

  const { draft, actualSha256 } = await readTargetDraftForReview(
    projectPath,
    parsed.draftId,
    parsed.expectedSha256,
    deps,
    depsOverrides,
  )
  const recordedAt = (deps.nowIso ?? (() => new Date().toISOString()))()
  const draftChapterNumber = readDraftChapterNumber(draft.chapterName)
  const targetKey = externalDraftTargetKey(projectPath, draft.chapterName)
  const draftPath = `${projectRoot(projectPath)}/${DRAFTS_DIR}/${draft.id}.md`

  const overrides = await applyMechanicalGateOverrides(
    projectPath,
    draft.content,
    draftChapterNumber,
    parsed.gates,
    parsed.blockingIssues,
    deps,
  )
  const bookRulesCheck = await applyBookRulesQualityAdjudication(
    projectPath,
    overrides.effectiveGates,
    overrides.effectiveBlockingIssues,
    parsed.overallScore,
    parsed.dimensionScores,
    deps,
    parsed.style07Immersion,
  )
  if (bookRulesCheck.adjudication.overriddenQualityToFail) {
    overrides.mechanicalOverrideNotes.push("quality 被书规质量门槛强裁决覆写为 fail")
  }
  const effectiveGates = bookRulesCheck.effectiveGates
  const effectiveBlockingIssues = bookRulesCheck.effectiveBlockingIssues
  const { overallVerdict, blockingGate } = resolveRecordedOverallVerdict(effectiveGates)

  const effectiveAutoArmEnabled = parsed.autoArmEnabled && draft.partial !== true
  const { autoArmDecision, autoArmRecord, autoArmPatch } = computeDraftAutoArmDecision({
    recordedAt,
    effectiveAutoArmEnabled,
    effectiveGates,
    overallVerdict,
  })

  // Issue #216-2：先校验草稿未并发变更并原子更新 status.json；仅在无 DRAFT_CONFLICT 确认落盘后才写 adoptionGate，彻底消除半提交脏写。
  await assertLatestDraftUnchanged(projectPath, draft, deps)

  const statusOutcome: DraftReviewStatusOutcome = {
    updated: false,
    reason: "status_json_not_initialized",
    matchingDraftInStatus: false,
    draftStatusBefore: null,
    draftStatusAfter: null,
  }
  const statusCtx: DraftReviewStatusMutationContext = {
    recordedAt,
    draft,
    draftPath,
    draftChapterNumber,
    targetKey,
    callerProfile: depsOverrides?.callerProfile,
    reviewerRole: parsed.reviewerRole,
    overallScore: parsed.overallScore,
    dimensionScores: parsed.dimensionScores,
    summary: parsed.summary,
    style07Immersion: parsed.style07Immersion ?? null,
    effectiveGates,
    effectiveBlockingIssues,
    blockingGate,
    overallVerdict,
    mechanicalP0Findings: overrides.mechanicalP0Findings,
    mechanicalP1Findings: overrides.mechanicalP1Findings,
    autoArmRecord,
    autoArmPatch,
    statusOutcome,
  }

  let statusConflictMessage: string | null = null
  await deps.updateSessionStatus(projectPath, (existing) =>
    applyReviewStatusMutation(existing, statusCtx, (msg) => {
      statusConflictMessage = msg
    }),
  )
  if (statusConflictMessage) {
    throw new Error(statusConflictMessage)
  }

  const { latestReviewPointer, verifiedAutoCommit } = await persistReviewPostStatusArtifacts(
    projectPath,
    actualSha256,
    parsed,
    statusCtx,
    overrides,
    depsOverrides,
  )

  return buildDraftRecordReviewResult({
    projectPath,
    draft,
    draftChapterNumber,
    actualSha256,
    recordedAt,
    parsed,
    callerProfile: depsOverrides?.callerProfile,
    effectiveGates,
    effectiveBlockingIssues,
    overallVerdict,
    blockingGate,
    bookRulesAdjudication: bookRulesCheck.adjudication,
    effectiveAutoArmEnabled,
    autoArmDecision,
    autoArmRecord,
    statusOutcome,
    minOverallScore: bookRulesCheck.loadedRules?.minOverallScore,
    blockReadyOnQualityWarning: bookRulesCheck.loadedRules?.blockReadyOnQualityWarning,
    style07Passed: bookRulesCheck.style07Passed,
    reviewHistory: statusCtx.historyCaptured ?? [],
    verifiedAutoCommit,
    heterogeneousModelGate,
    latestReviewPointer,
    overrides,
  })
}
