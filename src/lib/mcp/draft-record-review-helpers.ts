// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * draft-record-review-helpers.ts — `draft.record_review` 纯输入校验、门控映射与提示语辅助。
 *
 * 保持纯函数与零 silent catch；所有 `.novel/status.json` 读写与状态流转留在 `draft-record-review-tool.ts`。
 */

import type { BookRules } from "@/lib/novel/canon"
import {
  emptyDecisionGates,
  type DeepChapterDecisionGate,
  type DeepChapterGateVerdict,
} from "@/lib/novel/chapter"
import type {
  ChapterDraft,
  DraftGateStatus,
  NovelDraftStatus,
  NovelSessionStatus,
} from "@/lib/novel/control-plane"
import type { GateRunStatus } from "@/lib/novel/governance"
import {
  SIX_REVIEW_DIMENSION_ORDER,
  deriveDimensionStatusFromScore,
  type DimensionReviewResult,
  type NovelReviewResult,
  type SixReviewDimensionKey,
  type Style07ImmersionChecks,
} from "@/lib/novel/review"
import { parseStyle07ImmersionParam } from "./draft-record-review-style07"
import {
  parseDraftReviewLedgerMeta,
  type ParsedDraftReviewLedgerMeta,
} from "./draft-record-review-ledger"
import {
  DRAFT_ID_PATTERN,
  SHA256_HEX_PATTERN,
  assertObjectParams,
  assertProjectPath,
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
  "style07Immersion",
  "writerModel",
  "reviewerModel",
  "reviewCaliber",
  "requireHeterogeneousModel",
  "campaignId",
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

export interface DraftReviewGates {
  consistency: BinaryReviewGateInput
  anti_ai: BinaryReviewGateInput
  quality: QualityReviewGateInput
}

export interface BookRulesReviewAdjudication {
  applied: boolean
  overriddenQualityToFail: boolean
  violations: string[]
  rulesLoaded: boolean
  minOverallScore?: number
  minDimensionScore?: number
  requireAllSixDimensions?: boolean
  blockReadyOnQualityWarning?: boolean
}

export interface AdjudicateReviewWithBookRulesInput {
  bookRules: BookRules | null | undefined
  rulesLoaded?: boolean
  gates: DraftReviewGates
  overallScore: number | null
  dimensionScores: Partial<Record<SixReviewDimensionKey, number>> | null
  blockingIssues: readonly string[]
}

export interface AdjudicateReviewWithBookRulesResult {
  effectiveGates: DraftReviewGates
  effectiveBlockingIssues: string[]
  adjudication: BookRulesReviewAdjudication
}

function collectBookRulesScoreViolations(
  bookRules: BookRules,
  overallScore: number | null,
  dimensionScores: Partial<Record<SixReviewDimensionKey, number>> | null,
): string[] {
  const violations: string[] = []
  if (bookRules.minOverallScore !== undefined) {
    if (overallScore === null) {
      violations.push(`缺少 overallScore（书规要求总分 >= ${bookRules.minOverallScore}）`)
    } else if (overallScore < bookRules.minOverallScore) {
      violations.push(`overallScore=${overallScore} 低于书规最低放行门槛 ${bookRules.minOverallScore}`)
    }
  }
  if (bookRules.requireAllSixDimensions === true) {
    const missing = SIX_REVIEW_DIMENSION_ORDER.filter((k) => dimensionScores?.[k] === undefined)
    if (missing.length > 0) {
      violations.push(`缺少必需的六维评分：${missing.join(", ")}（书规 requireAllSixDimensions=true）`)
    }
  }
  if (bookRules.minDimensionScore !== undefined) {
    if (!dimensionScores || Object.keys(dimensionScores).length === 0) {
      if (bookRules.requireAllSixDimensions !== true) {
        violations.push(`缺少 dimensionScores（书规要求单维 >= ${bookRules.minDimensionScore}）`)
      }
    } else {
      for (const key of SIX_REVIEW_DIMENSION_ORDER) {
        const score = dimensionScores[key]
        if (score !== undefined && score < bookRules.minDimensionScore) {
          violations.push(`dimensionScores.${key}=${score} 低于书规单维最低门槛 ${bookRules.minDimensionScore}`)
        }
      }
    }
  }
  return violations
}

/**
 * 依据书规质量门槛强裁决审稿结论。
 * 硬约束：永不覆盖 P0（consistency）或 P1（anti_ai）失败状态，仅在未达标时将 quality 覆写为 fail。
 */
export function adjudicateReviewWithBookRules(
  input: AdjudicateReviewWithBookRulesInput,
): AdjudicateReviewWithBookRulesResult {
  const effectiveGates: DraftReviewGates = { ...input.gates }
  const effectiveBlockingIssues = [...input.blockingIssues]
  const rules = input.bookRules
  const rulesLoaded = input.rulesLoaded ?? Boolean(rules)
  if (!rules) {
    return {
      effectiveGates,
      effectiveBlockingIssues,
      adjudication: { applied: false, overriddenQualityToFail: false, violations: [], rulesLoaded },
    }
  }

  const hasPolicy =
    rules.minOverallScore !== undefined
    || rules.minDimensionScore !== undefined
    || rules.requireAllSixDimensions === true
    || rules.blockReadyOnQualityWarning === true
  const violations = collectBookRulesScoreViolations(rules, input.overallScore, input.dimensionScores)
  if (rules.blockReadyOnQualityWarning === true && effectiveGates.quality === "warning") {
    violations.push("gates.quality=warning 且书规 blockReadyOnQualityWarning=true，已阻断 pending -> ready")
  }

  let overriddenQualityToFail = false
  if (violations.length > 0) {
    if (effectiveGates.quality !== "fail") {
      effectiveGates.quality = "fail"
      overriddenQualityToFail = true
    }
    for (const v of violations) {
      const msg = `[书规质量强裁决] ${v}`
      if (!effectiveBlockingIssues.includes(msg)) effectiveBlockingIssues.push(msg)
    }
  }

  return {
    effectiveGates,
    effectiveBlockingIssues,
    adjudication: {
      applied: hasPolicy,
      overriddenQualityToFail,
      violations,
      rulesLoaded,
      ...(rules.minOverallScore !== undefined ? { minOverallScore: rules.minOverallScore } : {}),
      ...(rules.minDimensionScore !== undefined ? { minDimensionScore: rules.minDimensionScore } : {}),
      ...(rules.requireAllSixDimensions !== undefined ? { requireAllSixDimensions: rules.requireAllSixDimensions } : {}),
      ...(rules.blockReadyOnQualityWarning !== undefined ? { blockReadyOnQualityWarning: rules.blockReadyOnQualityWarning } : {}),
    },
  }
}

export interface ParsedDraftReviewInput extends ParsedDraftReviewLedgerMeta {
  draftId: string
  expectedSha256: string
  gates: DraftReviewGates
  overallScore: number | null
  dimensionScores: Partial<Record<SixReviewDimensionKey, number>> | null
  summary: string | null
  blockingIssues: string[]
  reviewerRole: string
  autoArmEnabled: boolean
  style07Immersion?: Style07ImmersionChecks | null
}

export function toGateRunStatus(value: BinaryReviewGateInput): GateRunStatus | undefined {
  if (value === "pass") return "pass"
  if (value === "fail") return "fail"
  return undefined
}

export function toQualityAutoArmGateRunStatus(value: QualityReviewGateInput): GateRunStatus | undefined {
  // Watchlist #6：evaluateDraftAutoArm / DRAFT_AUTO_ARM_SCHEMA.gateSnapshot 仅允许 pass|fail|not_evaluated；
  // quality === "warning" 映射为 "pass"（P2 warning 不挡 auto-arm），同时在 decision_gates.quality 保留 verdict="warning"。
  if (value === "pass" || value === "warning") return "pass"
  if (value === "fail") return "fail"
  return undefined
}

export function resolveRecordedOverallVerdict(gates: DraftReviewGates): {
  overallVerdict: DeepChapterGateVerdict
  blockingGate: "consistency" | "anti_ai" | null
} {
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

export function buildGateEntryFromInput(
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

const ANTI_AI_ISSUE_CUE_RE =
  /(?:^\[(?:P1|anti[_-]?ai|去AI|AI腔)\]|anti[_-]?ai|去\s*AI|AI\s*腔|套话|slop)/i
const CONSISTENCY_ISSUE_CUE_RE =
  /(?:^\[(?:P0|consistency|连续性)\]|连续性|时间线|设定冲突|正史|事实冲突|保密锁|活人|死人)/i
const QUALITY_ISSUE_CUE_RE =
  /(?:^\[(?:P2|quality|质量)\]|节奏|张力|钩子|追读|文笔|沉浸|评分|润色|六维)/i

function pushUniqueIssue(target: string[], issue: string): void {
  if (!target.includes(issue)) target.push(issue)
}

function classifyIssueBucket(
  issue: string,
  gates: DraftReviewGates,
): "consistency" | "anti_ai" | "quality" | null {
  if (issue.startsWith("[机械P0阻断]")) return gates.consistency === "fail" ? "consistency" : null
  if (issue.startsWith("[机械P1阻断]")) return gates.anti_ai === "fail" ? "anti_ai" : null
  if (issue.startsWith("[书规质量强裁决]") || issue.startsWith("[STYLE-07")) {
    return gates.quality === "fail" || gates.quality === "warning" ? "quality" : null
  }
  if (ANTI_AI_ISSUE_CUE_RE.test(issue) && gates.anti_ai === "fail") return "anti_ai"
  if (CONSISTENCY_ISSUE_CUE_RE.test(issue) && gates.consistency === "fail") return "consistency"
  if (QUALITY_ISSUE_CUE_RE.test(issue) && (gates.quality === "fail" || gates.quality === "warning")) {
    return "quality"
  }
  return null
}

/**
 * Issue #216-2：按门控桶精准归类 `blockingIssues`：
 * - `consistency` 与 `anti_ai` 同时失败时按前缀/语义分别落桶，互不吞没；
 * - 未标注来源的通用阻断项同步落入全部失败门，避免并行失败门留空；
 * - 无门失败但 `quality === "warning"` 时保留 `blockingIssues` 到 `quality`，不静默丢弃。
 */
export function partitionBlockingIssuesByGate(
  gates: DraftReviewGates,
  blockingIssues: readonly string[],
): { consistency: string[]; anti_ai: string[]; quality: string[] } {
  const buckets = { consistency: [] as string[], anti_ai: [] as string[], quality: [] as string[] }
  const failingGates: Array<"consistency" | "anti_ai" | "quality"> = []
  if (gates.consistency === "fail") failingGates.push("consistency")
  if (gates.anti_ai === "fail") failingGates.push("anti_ai")
  if (gates.quality === "fail") failingGates.push("quality")

  for (const issue of blockingIssues) {
    const matched = classifyIssueBucket(issue, gates)
    if (matched) {
      pushUniqueIssue(buckets[matched], issue)
      continue
    }
    if (failingGates.length > 0) {
      for (const gateKey of failingGates) pushUniqueIssue(buckets[gateKey], issue)
    } else if (gates.quality === "warning") {
      pushUniqueIssue(buckets.quality, issue)
    }
  }
  return buckets
}

export function mergeRecordedDimensionResults(
  existing: NovelSessionStatus["dimension_results"],
  scores: Partial<Record<SixReviewDimensionKey, number>>,
  summary: string | null,
): NonNullable<NovelSessionStatus["dimension_results"]> {
  const merged: NonNullable<NovelSessionStatus["dimension_results"]> = { ...(existing ?? {}) }
  for (const key of SIX_REVIEW_DIMENSION_ORDER) {
    const score = scores[key]
    if (score === undefined) continue
    const prev = merged[key]
    // DEF-035: 创建与更新双路径统一复用 dimension-result-scoring 真源档位映射，消除 8.0→pass / 3.0→high 漂移与陈旧 status。
    const derivedStatus = deriveDimensionStatusFromScore(score)
    // Issue #216-2：复审提分后按新档位刷新该维度 issues（pass 清零，非 error 档清除旧 error），消除旧问题污染。
    const refreshedIssues = prev
      ? derivedStatus === "pass"
        ? []
        : derivedStatus === "error"
          ? [...prev.issues]
          : prev.issues.filter((item) => item.severity !== "error")
      : []
    const entry: DimensionReviewResult = prev
      ? {
          ...prev,
          score,
          status: derivedStatus,
          issues: refreshedIssues,
          ...(summary ? { summary } : {}),
        }
      : {
          dimensionKey: key,
          score,
          status: derivedStatus,
          summary: summary ?? "",
          thinking: "",
          issues: [],
        }
    merged[key] = entry
  }
  return merged
}

export function parseDraftReviewGates(rawGatesParam: unknown, toolName: string): DraftReviewGates {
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

export function parseDraftReviewScoresAndMeta(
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

export function parseDraftRecordReviewInput(
  projectPath: string,
  params: Record<string, unknown>,
  callerProfile?: string,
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
  const meta = parseDraftReviewScoresAndMeta(params, toolName, callerProfile)
  const style07Immersion = parseStyle07ImmersionParam(params.style07Immersion, toolName)
  const ledgerMeta = parseDraftReviewLedgerMeta(params, toolName)
  return {
    draftId,
    expectedSha256,
    gates,
    ...meta,
    ...ledgerMeta,
    ...(style07Immersion ? { style07Immersion } : {}),
  }
}

export function normalizePartialDraftStatus(
  isPartial: boolean | undefined,
  status: NovelDraftStatus,
): NovelDraftStatus {
  return isPartial === true && status === "ready" ? "pending" : status
}

export function resolveNextAdoptionGateStatus(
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

export function buildReviewWorkflowHint(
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
