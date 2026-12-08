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

import { emptyDecisionGates, externalDraftTargetKey, listChapterDrafts, readDraftChapterNumber, recordDraftAdoptionGate, type DeepChapterDecisionGate, type DeepChapterDecisionGates, type DeepChapterGateVerdict } from "@/lib/novel/chapter"
import { DRAFTS_DIR, buildNextStatus, createNovelSessionId, isActiveChatDeepChapterSession, updateNovelSessionStatus, type ChapterDraft, type DraftGateStatus, type ExternalDraftStatusEntry, type NovelDraftStatus, type NovelSessionStatus, type NovelSessionStatusMutator } from "@/lib/novel/control-plane"
import { evaluateDraftAutoArm } from "@/lib/novel/director"
import { applyDraftAutoArmPatch, assertAutoArmPatchNeverAccepts, buildDraftAutoArmPatch, buildDraftAutoArmRecord, type DraftAutoArmStatus, type GateRunStatus } from "@/lib/novel/governance"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import { SIX_REVIEW_DIMENSION_ORDER, type DimensionReviewResult, type NovelReviewResult, type SixReviewDimensionKey } from "@/lib/novel/review"
import {
  runMechanicalGateForMcp,
  type MechanicalGateCompactReport,
  type MechanicalGateInput,
} from "./mechanical-gate"
import {
  DRAFT_ID_PATTERN,
  SHA256_HEX_PATTERN,
  assertObjectParams,
  assertProjectPath,
  projectRoot,
} from "./workflow-draft-shared"

export const MAX_DRAFT_REVIEW_BLOCKING_ISSUE_CHARS = 1_000

const DRAFT_RECORD_REVIEW_KEYS = new Set([
  "draftId",
  "expectedSha256",
  "gates",
  "overallScore",
  "dimensionScores",
  "summary",
  "blockingIssues",
  "reviewerRole",
  "autoArmEnabled",
])
const RECORD_REVIEW_GATE_KEYS = new Set(["consistency", "anti_ai", "quality"])
const BINARY_GATE_INPUTS = new Set(["pass", "fail", "not_evaluated"])
const QUALITY_GATE_INPUTS = new Set(["pass", "fail", "warning", "not_evaluated"])
const SIX_DIMENSION_SET: ReadonlySet<string> = new Set(SIX_REVIEW_DIMENSION_ORDER)

export type BinaryReviewGateInput = "pass" | "fail" | "not_evaluated"
export type QualityReviewGateInput = "pass" | "fail" | "warning" | "not_evaluated"
export type DraftRecordReviewStatusJsonReason =
  | "status_json_not_initialized"
  | "initialized_for_draft"
  | "updated_matching_draft"
  | "rebound_external_draft"
  | "updated_external_draft_state"
  | "draft_id_mismatch"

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
  recordAdoptionGate?: typeof recordDraftAdoptionGate
  skipAdoptionGatePersistence?: boolean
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
  workflowHint: string
}

function toGateRunStatus(value: BinaryReviewGateInput): GateRunStatus | undefined {
  if (value === "pass") return "pass"
  if (value === "fail") return "fail"
  return undefined
}

function toQualityAutoArmGateRunStatus(value: QualityReviewGateInput): GateRunStatus | undefined {
  // Watchlist #6：evaluateDraftAutoArm / DRAFT_AUTO_ARM_SCHEMA.gateSnapshot 仅允许 pass|fail|not_evaluated；
  // quality === "warning" 映射为 "pass"（P2 warning 不挡 auto-arm），同时在 decision_gates.quality 保留 verdict="warning"。
  if (value === "pass" || value === "warning") return "pass"
  if (value === "fail") return "fail"
  return undefined
}

function resolveRecordedOverallVerdict(gates: {
  consistency: BinaryReviewGateInput
  anti_ai: BinaryReviewGateInput
  quality: QualityReviewGateInput
}): { overallVerdict: DeepChapterGateVerdict; blockingGate: "consistency" | "anti_ai" | null } {
  // 硬约束：Consistency(P0) > Anti-AI(P1) > Quality(P2)；P2 永不覆盖 P0/P1 失败。
  if (gates.consistency === "fail") {
    return { overallVerdict: "fail", blockingGate: "consistency" }
  }
  if (gates.anti_ai === "fail") {
    return { overallVerdict: "fail", blockingGate: "anti_ai" }
  }
  if (gates.quality === "fail") {
    return { overallVerdict: "fail", blockingGate: null }
  }
  if (gates.consistency === "not_evaluated" || gates.anti_ai === "not_evaluated") {
    return { overallVerdict: "pending", blockingGate: null }
  }
  if (gates.quality === "warning") {
    return { overallVerdict: "warning", blockingGate: null }
  }
  if (gates.quality === "not_evaluated") {
    return { overallVerdict: "pending", blockingGate: null }
  }
  return { overallVerdict: "pass", blockingGate: null }
}

function buildGateEntryFromInput(
  existing: DeepChapterDecisionGate | undefined,
  verdictInput: QualityReviewGateInput,
  recordedAt: string,
  repairSuggestions: string[],
  mechanicalFindings: NovelReviewResult[] = [],
): DeepChapterDecisionGate {
  const base: DeepChapterDecisionGate = existing
    ? {
        ...existing,
        findings: [...existing.findings],
        repair_suggestions: [...existing.repair_suggestions],
      }
    : emptyDecisionGates().consistency

  if (verdictInput === "pass") {
    return {
      ...base,
      status: "passed",
      verdict: "pass",
      findings: [],
      repair_suggestions: [],
      updated_at: recordedAt,
      manual_review_required: undefined,
    }
  }
  if (verdictInput === "warning") {
    return {
      ...base,
      status: "passed",
      verdict: "warning",
      findings: base.findings.filter((f) => f.severity !== "error"),
      repair_suggestions: repairSuggestions.length > 0 ? repairSuggestions : [],
      updated_at: recordedAt,
      manual_review_required: undefined,
    }
  }
  if (verdictInput === "fail") {
    return {
      ...base,
      status: "failed",
      verdict: "fail",
      findings: mechanicalFindings.length > 0 ? mechanicalFindings : base.findings,
      repair_suggestions: repairSuggestions.length > 0 ? repairSuggestions : base.repair_suggestions,
      updated_at: recordedAt,
    }
  }
  return {
    ...base,
    status: "pending",
    verdict: "pending",
    updated_at: recordedAt,
  }
}

function mergeRecordedDimensionResults(
  existing: NovelSessionStatus["dimension_results"],
  scores: Partial<Record<SixReviewDimensionKey, number>>,
  summary: string | null,
): NonNullable<NovelSessionStatus["dimension_results"]> {
  const merged: NonNullable<NovelSessionStatus["dimension_results"]> = { ...(existing ?? {}) }
  for (const key of SIX_REVIEW_DIMENSION_ORDER) {
    const score = scores[key]
    if (score === undefined) continue
    const prev = merged[key]
    const entry: DimensionReviewResult = prev
      ? {
          ...prev,
          score,
          ...(summary ? { summary } : {}),
        }
      : {
          dimensionKey: key,
          score,
          status: score >= 8 ? "pass" : score >= 6 ? "medium" : "high",
          summary: summary ?? "",
          thinking: "",
          issues: [],
        }
    merged[key] = entry
  }
  return merged
}

interface DraftReviewGates {
  consistency: BinaryReviewGateInput
  anti_ai: BinaryReviewGateInput
  quality: QualityReviewGateInput
}

interface ParsedDraftReviewInput {
  draftId: string
  expectedSha256: string
  gates: DraftReviewGates
  overallScore: number | null
  dimensionScores: Partial<Record<SixReviewDimensionKey, number>> | null
  summary: string | null
  blockingIssues: string[]
  reviewerRole: string
  autoArmEnabled: boolean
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
  dimensionScores: Partial<Record<SixReviewDimensionKey, number>> | null
  summary: string | null
  effectiveGates: DraftReviewGates
  effectiveBlockingIssues: string[]
  blockingGate: "consistency" | "anti_ai" | null
  overallVerdict: DeepChapterGateVerdict
  mechanicalP0Findings: NovelReviewResult[]
  mechanicalP1Findings: NovelReviewResult[]
  autoArmRecord: ReturnType<typeof buildDraftAutoArmRecord>
  autoArmPatch: ReturnType<typeof buildDraftAutoArmPatch>
  statusOutcome: DraftReviewStatusOutcome
}

function parseDraftReviewGates(rawGatesParam: unknown, toolName: string): DraftReviewGates {
  if (!rawGatesParam || typeof rawGatesParam !== "object" || Array.isArray(rawGatesParam)) {
    throw new Error(`${toolName} 需要对象参数 gates（含 consistency / anti_ai / 可选 quality）`)
  }
  const rawGates = rawGatesParam as Record<string, unknown>
  for (const key of Object.keys(rawGates)) {
    if (!RECORD_REVIEW_GATE_KEYS.has(key)) {
      throw new Error(`${toolName} 的 gates 包含未知键：${key}`)
    }
  }
  if (typeof rawGates.consistency !== "string" || !BINARY_GATE_INPUTS.has(rawGates.consistency)) {
    throw new Error(`${toolName} 的 gates.consistency 必须是 pass | fail | not_evaluated`)
  }
  if (typeof rawGates.anti_ai !== "string" || !BINARY_GATE_INPUTS.has(rawGates.anti_ai)) {
    throw new Error(`${toolName} 的 gates.anti_ai 必须是 pass | fail | not_evaluated`)
  }
  let qualityGate: QualityReviewGateInput = "not_evaluated"
  if (rawGates.quality !== undefined) {
    if (typeof rawGates.quality !== "string" || !QUALITY_GATE_INPUTS.has(rawGates.quality)) {
      throw new Error(`${toolName} 的 gates.quality 必须是 pass | fail | warning | not_evaluated`)
    }
    qualityGate = rawGates.quality as QualityReviewGateInput
  }
  return {
    consistency: rawGates.consistency as BinaryReviewGateInput,
    anti_ai: rawGates.anti_ai as BinaryReviewGateInput,
    quality: qualityGate,
  }
}

function parseDraftReviewScoresAndMeta(
  params: Record<string, unknown>,
  toolName: string,
  callerProfile?: string,
) {
  let overallScore: number | null = null
  if (params.overallScore !== undefined) {
    if (
      typeof params.overallScore !== "number"
      || !Number.isFinite(params.overallScore)
      || params.overallScore < 0
      || params.overallScore > 10
    ) {
      throw new Error(`${toolName} 的 overallScore 必须是 0..10 的有限数字`)
    }
    overallScore = params.overallScore
  }

  let dimensionScores: Partial<Record<SixReviewDimensionKey, number>> | null = null
  if (params.dimensionScores !== undefined) {
    if (
      !params.dimensionScores
      || typeof params.dimensionScores !== "object"
      || Array.isArray(params.dimensionScores)
    ) {
      throw new Error(`${toolName} 的 dimensionScores 必须是对象`)
    }
    const parsedScores: Partial<Record<SixReviewDimensionKey, number>> = {}
    for (const [key, val] of Object.entries(params.dimensionScores as Record<string, unknown>)) {
      if (!SIX_DIMENSION_SET.has(key)) {
        throw new Error(
          `${toolName} 的 dimensionScores 包含非法维度键：${key}（合法值只能来自 SIX_REVIEW_DIMENSION_ORDER：${SIX_REVIEW_DIMENSION_ORDER.join(", ")}）`,
        )
      }
      if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 10) {
        throw new Error(`${toolName} 的 dimensionScores.${key} 必须是 0..10 的有限数字`)
      }
      parsedScores[key as SixReviewDimensionKey] = val
    }
    dimensionScores = parsedScores
  }

  let summary: string | null = null
  if (params.summary !== undefined) {
    if (typeof params.summary !== "string") {
      throw new Error(`${toolName} 的 summary 必须是字符串`)
    }
    if (params.summary.length > 4000) {
      throw new Error(`${toolName} 的 summary 超过 4000 字符上限`)
    }
    summary = params.summary.trim() || null
  }

  let blockingIssues: string[] = []
  if (params.blockingIssues !== undefined) {
    if (!Array.isArray(params.blockingIssues) || params.blockingIssues.length > 50) {
      throw new Error(`${toolName} 的 blockingIssues 必须是长度 <= 50 的字符串数组`)
    }
    blockingIssues = params.blockingIssues.map((item, idx) => {
      if (
        typeof item !== "string"
        || !item.trim()
        || item.length > MAX_DRAFT_REVIEW_BLOCKING_ISSUE_CHARS
      ) {
        throw new Error(
          `${toolName} 的 blockingIssues[${idx}] 必须是 1..${MAX_DRAFT_REVIEW_BLOCKING_ISSUE_CHARS} 字符的非空字符串`,
        )
      }
      return item.trim()
    })
  }

  let reviewerRole = "reviewer"
  if (params.reviewerRole !== undefined) {
    if (
      typeof params.reviewerRole !== "string"
      || !params.reviewerRole.trim()
      || params.reviewerRole.length > 64
    ) {
      throw new Error(`${toolName} 的 reviewerRole 必须是 1..64 字符的非空字符串`)
    }
    reviewerRole = params.reviewerRole.trim()
  }

  if (
    typeof callerProfile === "string"
    && callerProfile !== "reviewer"
    && callerProfile !== "full-legacy"
  ) {
    throw new Error(
      `REVIEWER_ROLE_FORBIDDEN: draft.record_review 仅允许以 reviewer 或 full-legacy MCP 档位写入（当前档位：${callerProfile}，reviewerRole="${reviewerRole}"）`,
    )
  }

  let autoArmEnabled = true
  if (params.autoArmEnabled !== undefined) {
    if (typeof params.autoArmEnabled !== "boolean") {
      throw new Error(`${toolName} 的 autoArmEnabled 必须是 boolean`)
    }
    autoArmEnabled = params.autoArmEnabled
  }

  return { overallScore, dimensionScores, summary, blockingIssues, reviewerRole, autoArmEnabled }
}

function parseDraftRecordReviewInput(
  projectPath: string,
  params: Record<string, unknown>,
  depsOverrides?: Partial<DraftRecordReviewDeps>,
): ParsedDraftReviewInput {
  const toolName = "draft.record_review"
  assertProjectPath(projectPath, toolName)
  assertObjectParams(params, DRAFT_RECORD_REVIEW_KEYS, toolName)

  const rawDraftId = params.draftId
  if (typeof rawDraftId !== "string" || !DRAFT_ID_PATTERN.test(rawDraftId.trim())) {
    throw new Error(`${toolName} 需要合法的 draftId（1-128 位字母、数字、下划线或连字符）`)
  }
  const draftId = rawDraftId.trim()

  const rawSha = params.expectedSha256
  if (typeof rawSha !== "string" || !SHA256_HEX_PATTERN.test(rawSha.trim())) {
    throw new Error(`${toolName} 需要合法的 64 位十六进制 expectedSha256`)
  }
  const expectedSha256 = rawSha.trim()

  const gates = parseDraftReviewGates(params.gates, toolName)
  const meta = parseDraftReviewScoresAndMeta(params, toolName, depsOverrides?.callerProfile)
  return { draftId, expectedSha256, gates, ...meta }
}

async function readTargetDraftForReview(
  projectPath: string,
  draftId: string,
  expectedSha256: string,
  deps: DraftRecordReviewDeps,
  depsOverrides?: Partial<DraftRecordReviewDeps>,
): Promise<{ draft: ChapterDraft; actualSha256: string }> {
  const overriddenReadDraft = depsOverrides?.readDraft
  const draft =
    overriddenReadDraft && depsOverrides?.listDrafts === undefined
      ? await overriddenReadDraft(projectPath, draftId)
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
  return {
    consistency: buildGateEntryFromInput(
      prevGates?.consistency,
      ctx.effectiveGates.consistency,
      ctx.recordedAt,
      ctx.effectiveGates.consistency === "fail" ? ctx.effectiveBlockingIssues : [],
      ctx.mechanicalP0Findings,
    ),
    anti_ai: buildGateEntryFromInput(
      prevGates?.anti_ai,
      ctx.effectiveGates.anti_ai,
      ctx.recordedAt,
      ctx.effectiveGates.anti_ai === "fail" && ctx.effectiveGates.consistency !== "fail"
        ? ctx.effectiveBlockingIssues
        : [],
      ctx.mechanicalP1Findings,
    ),
    quality: buildGateEntryFromInput(
      prevGates?.quality,
      ctx.effectiveGates.quality,
      ctx.recordedAt,
      ctx.effectiveGates.quality === "fail" && ctx.blockingGate === null
        ? ctx.effectiveBlockingIssues
        : [],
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
  return {
    draft_id: ctx.draft.id,
    file_path: ctx.draftPath,
    chapter_name: ctx.draft.chapterName,
    ...(ctx.draftChapterNumber !== undefined ? { chapter_number: ctx.draftChapterNumber } : {}),
    target_key: ctx.targetKey,
    draft_status: draftStatus,
    decision_gates: nextGates,
    draft_auto_arm: ctx.autoArmRecord,
    ...(nextDims !== undefined ? { dimension_results: nextDims } : {}),
    ...(ctx.draft.revisionRound !== undefined ? { revision_round: ctx.draft.revisionRound } : {}),
    updated_at: ctx.recordedAt,
    ...(prevEntry?.accepted_at ? { accepted_at: prevEntry.accepted_at } : {}),
    ...(prevEntry?.formal_chapter_path ? { formal_chapter_path: prevEntry.formal_chapter_path } : {}),
  }
}

function normalizePartialDraftStatus(
  isPartial: boolean | undefined,
  status: NovelDraftStatus,
): NovelDraftStatus {
  return isPartial === true && status === "ready" ? "pending" : status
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

function resolveNextAdoptionGateStatus(
  draft: ChapterDraft,
  effectiveGates: DraftReviewGates,
  overallVerdict: DeepChapterGateVerdict,
  draftChapterNumber: number | undefined,
): DraftGateStatus {
  if (draft.partial === true) return "partial"
  if (
    effectiveGates.consistency === "fail"
    || effectiveGates.anti_ai === "fail"
    || effectiveGates.quality === "fail"
    || overallVerdict === "fail"
  ) {
    return "blocked"
  }
  if (effectiveGates.consistency === "pass" && effectiveGates.anti_ai === "pass") {
    return draftChapterNumber !== undefined ? "passed" : "manual_review"
  }
  return "unassessed"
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
  ctx.statusOutcome.matchingDraftInStatus = true
  ctx.statusOutcome.draftStatusBefore = prevDraftStatus
  ctx.statusOutcome.draftStatusAfter = patched.draft.draft_status
  ctx.statusOutcome.updated = true
  ctx.statusOutcome.reason = "rebound_external_draft"
  return patched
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

function buildReviewWorkflowHint(
  draft: ChapterDraft,
  armed: boolean,
  autoArmReason: string,
  blockingGate: "consistency" | "anti_ai" | null,
  effectiveGates: DraftReviewGates,
  mechanicalOverrideNotes: string[],
  statusReason: DraftRecordReviewStatusJsonReason,
): string {
  const baseWorkflowHint = armed
    ? `草稿 ${draft.id} 已记录门控通过（P0+P1 PASS，auto-arm 已就绪为 ready）。请通知用户在 Niko Buddy 应用内人工审阅并采纳；任何自动化路径均不会自动 accept。`
    : draft.partial === true
      ? blockingGate
        ? `草稿 ${draft.id} 为未完成片段（partial=true），已禁止触发 auto-arm ready（仅保持 pending）；同时 ${blockingGate} 门未通过（P0 > P1 > P2，P2 不可覆盖）。请补全完整章节正文并针对失败门控调用 draft.patch 修订后重新复检。`
        : `草稿 ${draft.id} 为未完成片段（partial=true），已禁止触发 auto-arm ready（仅保持 pending）。请补全完整章节正文后重新审阅。`
      : blockingGate
        ? `草稿 ${draft.id} 的 ${blockingGate} 门未通过（P0 > P1 > P2，P2 不可覆盖）。请调用 draft.patch 进行精准修订后重新复检。`
        : effectiveGates.quality === "fail"
          ? `草稿 ${draft.id} 的 quality 门显式未通过（overallVerdict=fail），未触发 auto-arm ready。请根据审阅建议调用 draft.patch 修订后重新复检。`
          : `草稿 ${draft.id} 审阅结论已记录（未触发 auto-arm：${autoArmReason}）。请补齐未评估门控或继续修订。`
  const overrideSuffix =
    mechanicalOverrideNotes.length > 0
      ? `（确定性机械门控已覆写：${mechanicalOverrideNotes.join("；")}）`
      : ""
  const statusSuffix =
    statusReason === "updated_external_draft_state"
      ? "（注：应用内 Chat 深章会话正在运行，本次审阅结论已隔离落盘于 status.json 的 external_draft_states，不覆盖主槽。）"
      : ""
  return `${baseWorkflowHint}${overrideSuffix}${statusSuffix}`
}

async function evaluateAndPersistDraftAutoArm(params: {
  projectPath: string
  draft: Awaited<ReturnType<typeof readTargetDraftForReview>>["draft"]
  draftChapterNumber: number | undefined
  recordedAt: string
  effectiveAutoArmEnabled: boolean
  effectiveGates: DraftReviewMechanicalOverrideOutcome["effectiveGates"]
  overallVerdict: DeepChapterGateVerdict
  deps: DraftRecordReviewDeps
  depsOverrides?: Partial<DraftRecordReviewDeps>
}) {
  const { projectPath, draft, draftChapterNumber, recordedAt, effectiveAutoArmEnabled, effectiveGates, overallVerdict, deps, depsOverrides } = params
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

  await assertLatestDraftUnchanged(projectPath, draft, deps)
  return { autoArmDecision, autoArmRecord, autoArmPatch }
}

export async function runDraftRecordReview(
  projectPath: string,
  params: Record<string, unknown> = {},
  depsOverrides?: Partial<DraftRecordReviewDeps>,
): Promise<DraftRecordReviewResult> {
  const parsed = parseDraftRecordReviewInput(projectPath, params, depsOverrides)
  const deps: DraftRecordReviewDeps = {
    listDrafts: listChapterDrafts,
    updateSessionStatus: updateNovelSessionStatus,
    runMechanicalGate: (input) => runMechanicalGateForMcp(input),
    nowIso: () => new Date().toISOString(),
    ...depsOverrides,
  }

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
  const { overallVerdict, blockingGate } = resolveRecordedOverallVerdict(overrides.effectiveGates)

  const effectiveAutoArmEnabled = parsed.autoArmEnabled && draft.partial !== true
  const { autoArmDecision, autoArmRecord, autoArmPatch } = await evaluateAndPersistDraftAutoArm({
    projectPath,
    draft,
    draftChapterNumber,
    recordedAt,
    effectiveAutoArmEnabled,
    effectiveGates: overrides.effectiveGates,
    overallVerdict,
    deps,
    depsOverrides,
  })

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
    dimensionScores: parsed.dimensionScores,
    summary: parsed.summary,
    effectiveGates: overrides.effectiveGates,
    effectiveBlockingIssues: overrides.effectiveBlockingIssues,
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

  return {
    projectPath,
    draftId: draft.id,
    chapterName: draft.chapterName,
    chapterNumber: draftChapterNumber ?? null,
    bodySha256: actualSha256,
    recordedAt,
    reviewerRole: parsed.reviewerRole,
    gates: overrides.effectiveGates,
    overallVerdict,
    blockingGate,
    overallScore: parsed.overallScore,
    dimensionScores: parsed.dimensionScores,
    summary: parsed.summary,
    blockingIssues: overrides.effectiveBlockingIssues,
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
    requiresHumanAccept: autoArmDecision.armed,
    workflowHint: buildReviewWorkflowHint(
      draft,
      autoArmDecision.armed,
      autoArmRecord.reason,
      blockingGate,
      overrides.effectiveGates,
      overrides.mechanicalOverrideNotes,
      statusOutcome.reason,
    ),
  }
}
