// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 3 章写审单元批次编排状态机与冷盲审 JSON 计分卡硬门控（Issue #155.3，`.novel/batch-units.json`）。
 *
 * 设计原则：
 * - 单写者原子持久化：`withProjectLock` + `writeFileAtomic`，仅 ENOENT 降级为空仓，损坏 JSON / 非 ENOENT I/O 一律 fail-closed；
 * - 单元边界：默认 3 章一批（可配 `1..5` 硬上限），严格连续递增章号，禁止活跃单元重叠；
 * - Draft-first 锚定：强制绑定 `draftId` + 64 位小写 `bodySha256`，正文变更自动失效旧盲审与门控；
 * - 冷盲审硬门控：强制校验隔离标记、写审分离（禁自审）、维度分范围、实算均分防篡改、P0=0、P1 上限、灵魂三问与 `verdict === "pass"`；
 * - 终结保护：必须经 `gated` 硬门并尊重 `requiresHumanAccept`，执行器失败时原子落盘失败或回滚态。
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { isTauri } from "@/lib/platform"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "../novel-locks"
import { isDefaultMissingFileError } from "../projection-store"

const BATCH_UNITS_SCHEMA_VERSION = 1 as const
const BATCH_UNITS_FILE = ".novel/batch-units.json"
const DEFAULT_UNIT_SIZE = 3
const MIN_UNIT_SIZE = 1
const MAX_UNIT_SIZE = 5
const MAX_CHAPTER_NUMBER = 100_000
const MAX_REVIEW_HISTORY = 20
const MIN_DIMENSIONS_PER_CHAPTER = 3
const SCORE_TOLERANCE = 0.05

const UNIT_ID_RE = /^[a-zA-Z0-9_-]{2,96}$/
const DRAFT_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const NON_MISSING_IO_RE = /\b(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS|INVALID_UTF8)\b/i

let idFallbackCounter = 0

export type BatchUnitStatus = "planned" | "drafting" | "blind_review" | "gated" | "committed" | "archived" | "failed"
export type BatchChapterStage = "planned" | "writing" | "mech_checked" | "blind_reviewed" | "patched" | "snapshot_staged" | "accepted" | "archived"
export type BlindReviewVerdict = "pass" | "revise" | "reject"

export interface BatchUnitGatePolicy {
  minAverageScore: number; minDimensionScore: number; maxP0Issues: 0; maxP1Issues: number
  requireSoulQuestions: boolean; minSoulQuestionsPassed: number; requireSnapshotStaged: boolean; requiresHumanAccept: boolean
}
export type BatchUnitGatePolicyInput = Partial<Omit<BatchUnitGatePolicy, "maxP0Issues">>
export interface ChapterMechanicalGateRecord { passed: boolean; p0Count: number; p1Count: number; blockingGate?: string; checkedAt: string; bodySha256: string }
export interface ChapterSnapshotStageRecord { staged: boolean; snapshotSha256?: string; stagedAt: string }
export interface BatchUnitChapterEntry {
  chapterNumber: number; stage: BatchChapterStage; draftId?: string; bodySha256?: string; revisionRound: number
  mechanicalGate?: ChapterMechanicalGateRecord; snapshotStaged?: ChapterSnapshotStageRecord
  acceptedAt?: string; archivedDraftIds: string[]; updatedAt: string
}
export interface BlindReviewIssue { chapterNumber: number; code: string; message: string; quote?: string }
export interface BlindReviewSoulQuestions { passed: number; total: number; notes?: string[] }
export interface BlindReviewChapterScore {
  chapterNumber: number; draftId: string; bodySha256: string; dimensions: Record<string, number>
  averageScore: number; minDimensionScore: number
}
export interface NormalizedBlindReviewScorecard {
  reviewerId: string; reviewerRole: "blind_reviewer"; reviewerSessionId?: string; writerId: string; blindIsolated: true
  chapters: BlindReviewChapterScore[]; unitAverageScore: number; minDimensionScore: number
  p0Issues: BlindReviewIssue[]; p1Issues: BlindReviewIssue[]; soulQuestions?: BlindReviewSoulQuestions
  verdict: BlindReviewVerdict; summary?: string
}
export interface BlindReviewValidationResult {
  valid: boolean; passed: boolean; failureCodes: string[]; failureReasons: string[]
  computedUnitAverage: number | null; minDimensionObserved: number | null; p0Count: number; p1Count: number
  normalizedScorecard?: NormalizedBlindReviewScorecard
}
export interface BlindReviewAuditRecord {
  recordedAt: string; reviewerId?: string; passed: boolean; verdict?: BlindReviewVerdict
  computedUnitAverage: number | null; minDimensionObserved: number | null; p0Count: number; p1Count: number
  failureCodes: string[]; failureReasons: string[]
  chapterBindings: Array<{ chapterNumber: number; draftId: string; bodySha256: string }>
}
export interface BatchUnitRecord {
  unitId: string; title?: string; status: BatchUnitStatus; writerId: string; writerSessionId?: string
  chapterNumbers: number[]; chapters: BatchUnitChapterEntry[]; policy: BatchUnitGatePolicy; readyToCommit: boolean
  latestScorecard?: BlindReviewAuditRecord; reviewHistory: BlindReviewAuditRecord[]; lastGateFailureReasons: string[]
  failureReason?: string; createdAt: string; updatedAt: string; gatedAt?: string; committedAt?: string; archivedAt?: string
}
export interface BatchUnitsStore { schemaVersion: 1; units: Record<string, BatchUnitRecord>; updatedAt: string }
export interface CreateBatchUnitInput {
  unitId?: string; title?: string; startChapter?: number; unitSize?: number; chapterNumbers?: number[]
  writerId: string; writerSessionId?: string; policy?: BatchUnitGatePolicyInput; nowMs?: number
}
export interface AttachUnitDraftInput {
  unitId: string; chapterNumber: number; draftId?: string; bodySha256?: string; markPatched?: boolean
  mechanicalGate?: { passed: boolean; p0Count: number; p1Count: number; blockingGate?: string }
  snapshotStaged?: { staged: boolean; snapshotSha256?: string }; nowMs?: number
}
export interface SubmitUnitBlindReviewInput { unitId: string; nowMs?: number }
export interface BlindReviewBundle {
  unitId: string; chapterNumbers: number[]; writerId: string
  chapters: Array<{ chapterNumber: number; draftId: string; bodySha256: string; revisionRound: number }>
  policy: BatchUnitGatePolicy; submittedAt: string
}
export interface SubmitUnitBlindReviewResult { submitted: boolean; blockingReasons: string[]; blindReviewBundle?: BlindReviewBundle; unit: BatchUnitRecord }
export interface ValidateScorecardContext {
  expectedWriterId?: string; writerSessionId?: string; trustedReviewerSessionId?: string
  chapters: Array<{ chapterNumber: number; draftId?: string; bodySha256?: string }>; policy: BatchUnitGatePolicy
}
export interface RecordUnitBlindReviewInput { unitId: string; scorecard?: unknown; scorecardJson?: string; trustedReviewerSessionId?: string; nowMs?: number }
export interface RecordUnitBlindReviewResult { recorded: boolean; passed: boolean; validation: BlindReviewValidationResult; unit: BatchUnitRecord }
export interface EvaluateUnitGateInput { unitId: string; nowMs?: number }
export interface EvaluateUnitGateResult { passed: boolean; readyToCommit: boolean; blockingReasons: string[]; unit: BatchUnitRecord }
export interface BatchUnitCommitExecutionContext {
  unit: BatchUnitRecord; chaptersToCommit: Array<{ chapterNumber: number; draftId: string; bodySha256: string }>; obsoleteDraftIds: string[]
}
export type BatchUnitCommitExecutor = (ctx: BatchUnitCommitExecutionContext) => Promise<Record<string, unknown> | void>
export interface FinalizeBatchUnitInput {
  unitId: string; outcome: "commit" | "archive" | "fail"; humanAcceptAuthorized?: boolean
  reason?: string; rollbackToGatedOnError?: boolean; executor?: BatchUnitCommitExecutor; nowMs?: number
}
export interface FinalizeBatchUnitResult {
  finalized: boolean
  code:
    | "COMMITTED"
    | "ARCHIVED"
    | "FAILED"
    | "HUMAN_ACCEPT_REQUIRED"
    | "GATE_NOT_PASSED"
    | "COMMIT_EXECUTOR_REQUIRED"
    | "COMMIT_EXECUTION_FAILED"
  requiresHumanAccept?: boolean; blockingReasons?: string[]; error?: string; rolledBackToGated?: boolean
  executionReceipt?: Record<string, unknown>; obsoleteDraftIds: string[]; unit: BatchUnitRecord
}
export interface ListBatchUnitsFilter { status?: BatchUnitStatus; includeTerminal?: boolean }

const VALID_UNIT_STATUSES = new Set<BatchUnitStatus>(["planned", "drafting", "blind_review", "gated", "committed", "archived", "failed"])
const VALID_CHAPTER_STAGES = new Set<BatchChapterStage>(["planned", "writing", "mech_checked", "blind_reviewed", "patched", "snapshot_staged", "accepted", "archived"])
const TERMINAL_STATUSES = new Set<BatchUnitStatus>(["committed", "archived", "failed"])
const STRUCTURAL_ERROR_CODES = new Set([
  "SCORECARD_MALFORMED_JSON", "SCORECARD_NOT_OBJECT", "MISSING_REVIEWER_ID", "MISSING_WRITER_ID",
  "INVALID_REVIEWER_ROLE", "INVALID_CHAPTER_SCORE", "INVALID_DIMENSIONS", "INVALID_ISSUES_FIELD", "INVALID_VERDICT",
])
const DEFAULT_GATE_POLICY: BatchUnitGatePolicy = {
  minAverageScore: 9.0, minDimensionScore: 9.0, maxP0Issues: 0, maxP1Issues: 3,
  requireSoulQuestions: true, minSoulQuestionsPassed: 3, requireSnapshotStaged: false, requiresHumanAccept: true,
}

function normalizeProjectRoot(projectPath: string): string {
  const trimmed = typeof projectPath === "string" ? projectPath.trim() : ""
  if (!trimmed) throw new Error("Invalid projectPath: must be a non-empty string")
  return normalizePath(trimmed).replace(/\/+$/, "")
}

export function batchUnitsFilePath(projectPath: string): string {
  return `${normalizeProjectRoot(projectPath)}/${BATCH_UNITS_FILE}`
}

function batchUnitsLockKey(projectPath: string): string {
  return `batch-units:${normalizeProjectRoot(projectPath)}`
}

function resolveNowMs(nowMs?: number): number {
  if (nowMs === undefined) return Date.now()
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs) || nowMs < 0) {
    throw new Error("Invalid nowMs: must be a non-negative finite number")
  }
  return Math.trunc(nowMs)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function validateNonEmptyActorId(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`Invalid ${field}: must be a non-empty string`)
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 128 || CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error(`Invalid ${field}: must be 1..=128 non-control characters`)
  }
  return trimmed
}

function validateOptionalTitle(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string") throw new Error("Invalid title: must be a string")
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (trimmed.length > 200 || CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error("Invalid title: must be 1..=200 non-control characters")
  }
  return trimmed
}

function validateUnitId(unitId: unknown): string {
  if (typeof unitId !== "string" || !UNIT_ID_RE.test(unitId.trim())) {
    throw new Error(`Invalid unitId: must match ${UNIT_ID_RE.source}`)
  }
  return unitId.trim()
}

function validateDraftId(draftId: unknown): string {
  if (typeof draftId !== "string" || !DRAFT_ID_RE.test(draftId.trim())) {
    throw new Error(`Invalid draftId: must match ${DRAFT_ID_RE.source}`)
  }
  return draftId.trim()
}

function validateSha256(sha: unknown, field: string): string {
  if (typeof sha !== "string" || !SHA256_HEX_RE.test(sha.trim())) {
    throw new Error(`Invalid ${field}: must be a 64-character hex SHA-256 digest`)
  }
  return sha.trim().toLowerCase()
}

function assertScoreInRange(value: number, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 10) {
    throw new Error(`Invalid policy.${field}: must be a finite number within 0..=10`)
  }
  return Math.round(value * 100) / 100
}

function validateNonNegativeInt(value: unknown, field: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    throw new Error(`Invalid ${field}: must be an integer within 0..=${max}`)
  }
  return value
}

function normalizeGatePolicy(input?: BatchUnitGatePolicyInput): BatchUnitGatePolicy {
  if (!input) return { ...DEFAULT_GATE_POLICY }
  return {
    minAverageScore: input.minAverageScore === undefined ? DEFAULT_GATE_POLICY.minAverageScore : assertScoreInRange(input.minAverageScore, "minAverageScore"),
    minDimensionScore: input.minDimensionScore === undefined ? DEFAULT_GATE_POLICY.minDimensionScore : assertScoreInRange(input.minDimensionScore, "minDimensionScore"),
    maxP0Issues: 0,
    maxP1Issues: input.maxP1Issues === undefined ? DEFAULT_GATE_POLICY.maxP1Issues : validateNonNegativeInt(input.maxP1Issues, "policy.maxP1Issues", 100),
    requireSoulQuestions: input.requireSoulQuestions ?? DEFAULT_GATE_POLICY.requireSoulQuestions,
    minSoulQuestionsPassed: input.minSoulQuestionsPassed === undefined ? DEFAULT_GATE_POLICY.minSoulQuestionsPassed : validateNonNegativeInt(input.minSoulQuestionsPassed, "policy.minSoulQuestionsPassed", 10),
    requireSnapshotStaged: input.requireSnapshotStaged ?? DEFAULT_GATE_POLICY.requireSnapshotStaged,
    requiresHumanAccept: input.requiresHumanAccept ?? DEFAULT_GATE_POLICY.requiresHumanAccept,
  }
}

function resolveContiguousChapters(input: CreateBatchUnitInput): number[] {
  if (input.chapterNumbers !== undefined) {
    return validateContiguousChapterArray(input.chapterNumbers, input.startChapter, input.unitSize)
  }
  if (typeof input.startChapter !== "number" || !Number.isInteger(input.startChapter) || input.startChapter < 1 || input.startChapter > MAX_CHAPTER_NUMBER) {
    throw new Error(`Invalid startChapter: must be an integer within 1..=${MAX_CHAPTER_NUMBER}`)
  }
  const size = input.unitSize ?? DEFAULT_UNIT_SIZE
  if (typeof size !== "number" || !Number.isInteger(size) || size < MIN_UNIT_SIZE || size > MAX_UNIT_SIZE) {
    throw new Error(`Invalid unitSize (${String(size)}): must be an integer within ${MIN_UNIT_SIZE}..=${MAX_UNIT_SIZE}`)
  }
  return Array.from({ length: size }, (_, i) => input.startChapter! + i)
}

function validateContiguousChapterArray(raw: number[], startChapter?: number, unitSize?: number): number[] {
  if (!Array.isArray(raw) || raw.length < MIN_UNIT_SIZE || raw.length > MAX_UNIT_SIZE) {
    throw new Error(`Invalid chapterNumbers: must contain ${MIN_UNIT_SIZE}..=${MAX_UNIT_SIZE} chapters`)
  }
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (typeof ch !== "number" || !Number.isInteger(ch) || ch < 1 || ch > MAX_CHAPTER_NUMBER) {
      throw new Error(`Invalid chapterNumbers[${i}]: must be an integer within 1..=${MAX_CHAPTER_NUMBER}`)
    }
    if (i > 0 && ch !== raw[i - 1]! + 1) {
      throw new Error("Invalid chapterNumbers: chapters must be strictly sequential and contiguous")
    }
  }
  if (startChapter !== undefined && raw[0] !== startChapter) throw new Error("Conflicting startChapter and chapterNumbers[0]")
  if (unitSize !== undefined && raw.length !== unitSize) throw new Error("Conflicting unitSize and chapterNumbers.length")
  return [...raw]
}

function generateUnitId(chapters: number[], nowMs: number): string {
  idFallbackCounter += 1
  const first = String(chapters[0]).padStart(3, "0")
  const last = String(chapters[chapters.length - 1]).padStart(3, "0")
  return `unit-ch${first}-${last}-${nowMs.toString(36)}-${idFallbackCounter.toString(36)}`
}

function createEmptyStore(): BatchUnitsStore {
  return { schemaVersion: BATCH_UNITS_SCHEMA_VERSION, units: {}, updatedAt: "" }
}

function isMissingStoreError(err: unknown): boolean {
  if (isDefaultMissingFileError(err)) return true
  if (err instanceof SyntaxError) return false
  const msg = toErrorMessage(err)
  return /\bNotFound\b/.test(msg) && !NON_MISSING_IO_RE.test(msg)
}

function isTauriIpcUnavailableOutsideTauri(err: unknown): boolean {
  if (isTauri()) return false
  const msg = toErrorMessage(err)
  return msg.includes("window is not defined") || msg.includes("__TAURI_INTERNALS__") || msg.includes("tauri unavailable") || msg.includes("Cannot read properties of undefined (reading 'invoke')")
}

function parseMechanicalGateRecord(unitId: string, raw: unknown): ChapterMechanicalGateRecord {
  if (
    !isPlainObject(raw)
    || typeof raw.passed !== "boolean"
    || typeof raw.p0Count !== "number"
    || typeof raw.p1Count !== "number"
    || typeof raw.bodySha256 !== "string"
  ) {
    throw new Error(`Corrupt ${BATCH_UNITS_FILE}: invalid mechanicalGate in unit "${unitId}"`)
  }
  return {
    passed: raw.passed,
    p0Count: raw.p0Count,
    p1Count: raw.p1Count,
    ...(typeof raw.blockingGate === "string" ? { blockingGate: raw.blockingGate } : {}),
    checkedAt: typeof raw.checkedAt === "string" ? raw.checkedAt : "",
    bodySha256: raw.bodySha256,
  }
}

function parseSnapshotStageRecord(unitId: string, raw: unknown): ChapterSnapshotStageRecord {
  if (!isPlainObject(raw) || typeof raw.staged !== "boolean") {
    throw new Error(`Corrupt ${BATCH_UNITS_FILE}: invalid snapshotStaged in unit "${unitId}"`)
  }
  return {
    staged: raw.staged,
    ...(typeof raw.snapshotSha256 === "string" ? { snapshotSha256: raw.snapshotSha256 } : {}),
    stagedAt: typeof raw.stagedAt === "string" ? raw.stagedAt : "",
  }
}

function parseBlindReviewAuditRecord(unitId: string, raw: unknown): BlindReviewAuditRecord {
  if (
    !isPlainObject(raw)
    || typeof raw.recordedAt !== "string"
    || typeof raw.passed !== "boolean"
    || typeof raw.p0Count !== "number"
    || typeof raw.p1Count !== "number"
    || !Array.isArray(raw.chapterBindings)
    || !Array.isArray(raw.failureCodes)
    || !Array.isArray(raw.failureReasons)
  ) {
    throw new Error(`Corrupt ${BATCH_UNITS_FILE}: invalid scorecard audit record in unit "${unitId}"`)
  }
  for (const b of raw.chapterBindings) {
    if (!isPlainObject(b) || typeof b.chapterNumber !== "number" || typeof b.draftId !== "string" || typeof b.bodySha256 !== "string") {
      throw new Error(`Corrupt ${BATCH_UNITS_FILE}: invalid scorecard chapterBindings in unit "${unitId}"`)
    }
  }
  return raw as unknown as BlindReviewAuditRecord
}

function parseChapterEntry(unitId: string, raw: unknown): BatchUnitChapterEntry {
  if (!isPlainObject(raw)) throw new Error(`Corrupt ${BATCH_UNITS_FILE}: invalid chapter entry in unit "${unitId}"`)
  const ch = raw.chapterNumber
  const stage = raw.stage
  if (typeof ch !== "number" || !Number.isInteger(ch) || ch < 1) {
    throw new Error(`Corrupt ${BATCH_UNITS_FILE}: invalid chapterNumber in unit "${unitId}"`)
  }
  if (typeof stage !== "string" || !VALID_CHAPTER_STAGES.has(stage as BatchChapterStage)) {
    throw new Error(`Corrupt ${BATCH_UNITS_FILE}: invalid stage "${String(stage)}" in unit "${unitId}"`)
  }
  return {
    chapterNumber: ch,
    stage: stage as BatchChapterStage,
    ...(typeof raw.draftId === "string" ? { draftId: raw.draftId } : {}),
    ...(typeof raw.bodySha256 === "string" ? { bodySha256: raw.bodySha256 } : {}),
    revisionRound: typeof raw.revisionRound === "number" && Number.isInteger(raw.revisionRound) && raw.revisionRound >= 0 ? raw.revisionRound : 0,
    ...(raw.mechanicalGate !== undefined ? { mechanicalGate: parseMechanicalGateRecord(unitId, raw.mechanicalGate) } : {}),
    ...(raw.snapshotStaged !== undefined ? { snapshotStaged: parseSnapshotStageRecord(unitId, raw.snapshotStaged) } : {}),
    ...(typeof raw.acceptedAt === "string" ? { acceptedAt: raw.acceptedAt } : {}),
    archivedDraftIds: Array.isArray(raw.archivedDraftIds) ? raw.archivedDraftIds.filter((x): x is string => typeof x === "string") : [],
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
  }
}

function parsePolicyFromStore(raw: unknown): BatchUnitGatePolicy {
  if (!isPlainObject(raw)) return { ...DEFAULT_GATE_POLICY }
  return normalizeGatePolicy({
    minAverageScore: typeof raw.minAverageScore === "number" ? raw.minAverageScore : undefined,
    minDimensionScore: typeof raw.minDimensionScore === "number" ? raw.minDimensionScore : undefined,
    maxP1Issues: typeof raw.maxP1Issues === "number" ? raw.maxP1Issues : undefined,
    requireSoulQuestions: typeof raw.requireSoulQuestions === "boolean" ? raw.requireSoulQuestions : undefined,
    minSoulQuestionsPassed: typeof raw.minSoulQuestionsPassed === "number" ? raw.minSoulQuestionsPassed : undefined,
    requireSnapshotStaged: typeof raw.requireSnapshotStaged === "boolean" ? raw.requireSnapshotStaged : undefined,
    requiresHumanAccept: typeof raw.requiresHumanAccept === "boolean" ? raw.requiresHumanAccept : undefined,
  })
}

function parseUnitRecord(key: string, raw: unknown): BatchUnitRecord {
  if (!isPlainObject(raw)) throw new Error(`Corrupt ${BATCH_UNITS_FILE}: unit "${key}" must be an object`)
  const unitId = validateUnitId(raw.unitId)
  if (typeof raw.status !== "string" || !VALID_UNIT_STATUSES.has(raw.status as BatchUnitStatus)) {
    throw new Error(`Corrupt ${BATCH_UNITS_FILE}: invalid status for unit "${unitId}"`)
  }
  const writerId = validateNonEmptyActorId(raw.writerId, "writerId")
  if (!Array.isArray(raw.chapters) || raw.chapters.length < MIN_UNIT_SIZE || raw.chapters.length > MAX_UNIT_SIZE) {
    throw new Error(`Corrupt ${BATCH_UNITS_FILE}: invalid chapters array in unit "${unitId}"`)
  }
  const chapters = raw.chapters.map((entry) => parseChapterEntry(unitId, entry))
  const chapterNumbers = validateContiguousChapterArray(chapters.map((c) => c.chapterNumber))
  return {
    unitId,
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
    status: raw.status as BatchUnitStatus,
    writerId,
    ...(typeof raw.writerSessionId === "string" ? { writerSessionId: raw.writerSessionId } : {}),
    chapterNumbers,
    chapters,
    policy: parsePolicyFromStore(raw.policy),
    readyToCommit: raw.readyToCommit === true,
    ...(raw.latestScorecard !== undefined ? { latestScorecard: parseBlindReviewAuditRecord(unitId, raw.latestScorecard) } : {}),
    reviewHistory: Array.isArray(raw.reviewHistory)
      ? raw.reviewHistory.map((item) => parseBlindReviewAuditRecord(unitId, item))
      : [],
    lastGateFailureReasons: Array.isArray(raw.lastGateFailureReasons) ? raw.lastGateFailureReasons.filter((s): s is string => typeof s === "string") : [],
    ...(typeof raw.failureReason === "string" ? { failureReason: raw.failureReason } : {}),
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
    ...(typeof raw.gatedAt === "string" ? { gatedAt: raw.gatedAt } : {}),
    ...(typeof raw.committedAt === "string" ? { committedAt: raw.committedAt } : {}),
    ...(typeof raw.archivedAt === "string" ? { archivedAt: raw.archivedAt } : {}),
  }
}

function parseStoreRaw(raw: string): BatchUnitsStore {
  const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""))
  if (!isPlainObject(parsed)) throw new Error(`Corrupt ${BATCH_UNITS_FILE}: root must be a JSON object`)
  if (parsed.schemaVersion !== BATCH_UNITS_SCHEMA_VERSION) {
    throw new Error(`Corrupt ${BATCH_UNITS_FILE}: unsupported schemaVersion ${String(parsed.schemaVersion)}`)
  }
  if (!isPlainObject(parsed.units)) throw new Error(`Corrupt ${BATCH_UNITS_FILE}: units field must be an object`)
  const units: Record<string, BatchUnitRecord> = {}
  for (const [key, val] of Object.entries(parsed.units)) {
    const unit = parseUnitRecord(key, val)
    units[unit.unitId] = unit
  }
  return { schemaVersion: BATCH_UNITS_SCHEMA_VERSION, units, updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "" }
}

async function readStoreUnlocked(projectPath: string): Promise<BatchUnitsStore> {
  const filePath = batchUnitsFilePath(projectPath)
  let raw: string
  try {
    raw = await readFile(filePath)
  } catch (err) {
    if (isMissingStoreError(err) || isTauriIpcUnavailableOutsideTauri(err)) return createEmptyStore()
    const detail = toErrorMessage(err)
    logger.warn("batch-unit-orchestrator", "Failed to read batch-units.json (fail-closed)", { projectPath, error: detail })
    throw new Error(`Failed to read ${BATCH_UNITS_FILE}: ${detail}`)
  }
  if (!raw || !raw.trim()) throw new Error(`Corrupt ${BATCH_UNITS_FILE}: file is empty`)
  try {
    return parseStoreRaw(raw)
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("batch-unit-orchestrator", "Corrupt batch-units.json (fail-closed)", { projectPath, error: detail })
    throw new Error(detail.startsWith("Corrupt ") ? detail : `Corrupt ${BATCH_UNITS_FILE}: ${detail}`)
  }
}

async function writeStoreUnlocked(projectPath: string, store: BatchUnitsStore, nowMs: number): Promise<void> {
  await createDirectory(`${normalizeProjectRoot(projectPath)}/.novel`)
  const payload: BatchUnitsStore = { schemaVersion: BATCH_UNITS_SCHEMA_VERSION, units: store.units, updatedAt: new Date(nowMs).toISOString() }
  await writeFileAtomic(batchUnitsFilePath(projectPath), `${JSON.stringify(payload, null, 2)}\n`)
}

function findOverlappingActiveUnit(units: Record<string, BatchUnitRecord>, chapterNumbers: number[]): BatchUnitRecord | undefined {
  const wanted = new Set(chapterNumbers)
  return Object.values(units).find((u) => !TERMINAL_STATUSES.has(u.status) && u.chapterNumbers.some((ch) => wanted.has(ch)))
}

function requireUnit(store: BatchUnitsStore, unitId: string): BatchUnitRecord {
  const unit = store.units[unitId]
  if (!unit) throw new Error(`BATCH_UNIT_NOT_FOUND: 找不到批次单元 ${unitId}`)
  return unit
}

function addFailure(codes: string[], reasons: string[], code: string, reason: string): void {
  if (!codes.includes(code)) codes.push(code)
  reasons.push(reason)
}

function parseRawScorecardObject(rawOrObject: unknown, codes: string[], reasons: string[]): Record<string, unknown> | null {
  if (typeof rawOrObject === "string") {
    try {
      const parsed: unknown = JSON.parse(rawOrObject.replace(/^\uFEFF/, ""))
      if (!isPlainObject(parsed)) {
        addFailure(codes, reasons, "SCORECARD_NOT_OBJECT", "盲审评分卡 JSON 根节点必须是对象")
        return null
      }
      return parsed
    } catch (err) {
      addFailure(codes, reasons, "SCORECARD_MALFORMED_JSON", `盲审评分卡 JSON 解析失败：${toErrorMessage(err)}`)
      return null
    }
  }
  if (!isPlainObject(rawOrObject)) {
    addFailure(codes, reasons, "SCORECARD_NOT_OBJECT", "盲审评分卡必须是 JSON 对象或 JSON 字符串")
    return null
  }
  return rawOrObject
}

interface ParsedIsolationMeta { reviewerId: string; writerId: string; reviewerSessionId?: string }

function validateScorecardIsolation(
  obj: Record<string, unknown>,
  ctx: ValidateScorecardContext,
  codes: string[],
  reasons: string[],
): ParsedIsolationMeta | null {
  const reviewerId = typeof obj.reviewerId === "string" ? obj.reviewerId.trim() : ""
  const writerId = typeof obj.writerId === "string" ? obj.writerId.trim() : ""
  const clientSessionId = typeof obj.reviewerSessionId === "string" && obj.reviewerSessionId.trim() ? obj.reviewerSessionId.trim() : undefined
  const trustedSessionId = typeof ctx.trustedReviewerSessionId === "string" && ctx.trustedReviewerSessionId.trim() ? ctx.trustedReviewerSessionId.trim() : undefined
  if (trustedSessionId && clientSessionId && clientSessionId.toLowerCase() !== trustedSessionId.toLowerCase()) {
    addFailure(codes, reasons, "REVIEWER_SESSION_MISMATCH", `评分卡声明的 reviewerSessionId (${clientSessionId}) 与服务端可信会话 (${trustedSessionId}) 不一致`)
    addFailure(codes, reasons, "BLIND_ISOLATION_VIOLATED", "服务端可信会话与评分卡会话声明冲突，拒绝盲审隔离认证")
  }
  const reviewerSessionId = trustedSessionId ?? clientSessionId
  if (!reviewerId || CONTROL_CHARS_RE.test(reviewerId)) addFailure(codes, reasons, "MISSING_REVIEWER_ID", "盲审评分卡缺少有效的 reviewerId")
  if (!writerId || CONTROL_CHARS_RE.test(writerId)) addFailure(codes, reasons, "MISSING_WRITER_ID", "盲审评分卡缺少有效的 writerId")
  if (obj.reviewerRole !== "blind_reviewer") addFailure(codes, reasons, "INVALID_REVIEWER_ROLE", "reviewerRole 必须严格为 \"blind_reviewer\"")
  if (obj.blindIsolated !== true) addFailure(codes, reasons, "BLIND_ISOLATION_VIOLATED", "blindIsolated 必须为 true（冷盲审上下文隔离）")
  checkWriterReviewerSeparation(reviewerId, writerId, reviewerSessionId, ctx, codes, reasons)
  if (!reviewerId || !writerId) return null
  return { reviewerId, writerId, ...(reviewerSessionId ? { reviewerSessionId } : {}) }
}

function checkWriterReviewerSeparation(
  reviewerId: string,
  writerId: string,
  reviewerSessionId: string | undefined,
  ctx: ValidateScorecardContext,
  codes: string[],
  reasons: string[],
): void {
  const normRev = reviewerId.toLowerCase()
  const normWriter = writerId.toLowerCase()
  const expectedWriter = ctx.expectedWriterId?.trim().toLowerCase()
  if (normRev && normWriter && normRev === normWriter) addFailure(codes, reasons, "WRITER_REVIEWER_SELF_REVIEW", "禁止写审同体：reviewerId 不得与 writerId 相同")
  if (expectedWriter && normRev && normRev === expectedWriter) addFailure(codes, reasons, "WRITER_REVIEWER_SELF_REVIEW", "禁止写审同体：reviewerId 不得等于单元写手 writerId")
  if (expectedWriter && normWriter && normWriter !== expectedWriter) addFailure(codes, reasons, "WRITER_ID_MISMATCH", `评分卡 writerId (${writerId}) 与单元写手不匹配`)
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
}

function parseIssueList(raw: unknown, label: string, codes: string[], reasons: string[]): BlindReviewIssue[] {
  if (!Array.isArray(raw)) {
    addFailure(codes, reasons, "INVALID_ISSUES_FIELD", `${label} 必须是数组`)
    return []
  }
  const parsed: BlindReviewIssue[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i]
    if (!isPlainObject(item)) {
      addFailure(codes, reasons, "INVALID_ISSUES_FIELD", `${label}[${i}] 必须是对象`)
      continue
    }
    const ch = item.chapterNumber
    const code = typeof item.code === "string" ? item.code.trim() : ""
    const message = typeof item.message === "string" ? item.message.trim() : ""
    if (typeof ch !== "number" || !Number.isInteger(ch) || ch < 1 || !code || !message) {
      addFailure(codes, reasons, "INVALID_ISSUES_FIELD", `${label}[${i}] 缺少有效的 chapterNumber/code/message`)
      continue
    }
    parsed.push({ chapterNumber: ch, code, message, ...(typeof item.quote === "string" && item.quote.trim() ? { quote: item.quote.trim() } : {}) })
  }
  return parsed
}

function parseSingleChapterScore(
  raw: unknown,
  expectedMap: Map<number, { draftId?: string; bodySha256?: string }>,
  policy: BatchUnitGatePolicy,
  codes: string[],
  reasons: string[],
): BlindReviewChapterScore | null {
  if (!isPlainObject(raw)) {
    addFailure(codes, reasons, "INVALID_CHAPTER_SCORE", "章节评分条目必须是对象")
    return null
  }
  const ch = raw.chapterNumber
  if (typeof ch !== "number" || !Number.isInteger(ch) || !expectedMap.has(ch)) {
    addFailure(codes, reasons, "CHAPTER_COVERAGE_MISMATCH", `评分卡包含未知或非法章号：${String(ch)}`)
    return null
  }
  const expected = expectedMap.get(ch)!
  const draftId = typeof raw.draftId === "string" ? raw.draftId.trim() : ""
  const sha = typeof raw.bodySha256 === "string" ? raw.bodySha256.trim().toLowerCase() : ""
  if (!draftId || draftId !== expected.draftId) addFailure(codes, reasons, "DRAFT_ID_MISMATCH", `第 ${ch} 章评分卡 draftId 与当前单元草稿不匹配`)
  if (!SHA256_HEX_RE.test(sha) || sha !== expected.bodySha256) addFailure(codes, reasons, "DRAFT_SHA256_MISMATCH", `第 ${ch} 章评分卡 bodySha256 与当前草稿摘要不匹配`)
  return parseChapterDimensions(ch, draftId, sha, raw, policy, codes, reasons)
}

function parseChapterDimensions(
  ch: number,
  draftId: string,
  sha: string,
  raw: Record<string, unknown>,
  policy: BatchUnitGatePolicy,
  codes: string[],
  reasons: string[],
): BlindReviewChapterScore | null {
  if (!isPlainObject(raw.dimensions)) {
    addFailure(codes, reasons, "INVALID_DIMENSIONS", `第 ${ch} 章缺少 dimensions 评分对象`)
    return null
  }
  const entries = Object.entries(raw.dimensions)
  if (entries.length < MIN_DIMENSIONS_PER_CHAPTER) {
    addFailure(codes, reasons, "INVALID_DIMENSIONS", `第 ${ch} 章维度评分至少需 ${MIN_DIMENSIONS_PER_CHAPTER} 项`)
    return null
  }
  const cleanDims: Record<string, number> = {}
  let sum = 0
  let minDim = Number.POSITIVE_INFINITY
  for (const [dimName, val] of entries) {
    if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 10) {
      addFailure(codes, reasons, "INVALID_DIMENSIONS", `第 ${ch} 章维度 "${dimName}" 必须是 0..=10 有限数值`)
      return null
    }
    cleanDims[dimName] = val
    sum += val
    if (val < minDim) minDim = val
  }
  const avg = Math.round((sum / entries.length) * 100) / 100
  if (typeof raw.averageScore === "number" && (!Number.isFinite(raw.averageScore) || Math.abs(raw.averageScore - avg) > SCORE_TOLERANCE)) {
    addFailure(codes, reasons, "AVERAGE_SCORE_MISMATCH", `第 ${ch} 章声明均分 ${raw.averageScore} 与实算均分 ${avg} 不一致`)
  }
  if (minDim < policy.minDimensionScore) addFailure(codes, reasons, "DIMENSION_BELOW_THRESHOLD", `第 ${ch} 章最低单项分 ${minDim} 低于门槛 ${policy.minDimensionScore}`)
  if (avg < policy.minAverageScore) addFailure(codes, reasons, "CHAPTER_SCORE_BELOW_THRESHOLD", `第 ${ch} 章均分 ${avg} 低于门槛 ${policy.minAverageScore}`)
  return { chapterNumber: ch, draftId, bodySha256: sha, dimensions: cleanDims, averageScore: avg, minDimensionScore: minDim }
}

function validateSoulQuestionsField(
  raw: unknown,
  policy: BatchUnitGatePolicy,
  codes: string[],
  reasons: string[],
): BlindReviewSoulQuestions | undefined {
  if (raw === undefined || raw === null) {
    if (policy.requireSoulQuestions) addFailure(codes, reasons, "SOUL_QUESTIONS_FAILED", "盲审评分卡缺少必需的 soulQuestions（灵魂三问）检验")
    return undefined
  }
  if (!isPlainObject(raw)) {
    addFailure(codes, reasons, "SOUL_QUESTIONS_FAILED", "soulQuestions 必须是对象")
    return undefined
  }
  const { passed, total } = raw
  if (typeof passed !== "number" || !Number.isInteger(passed) || passed < 0 || typeof total !== "number" || !Number.isInteger(total) || total < 1 || passed > total) {
    addFailure(codes, reasons, "SOUL_QUESTIONS_FAILED", "soulQuestions.passed/total 必须是合法整数且 passed <= total")
    return undefined
  }
  if (policy.requireSoulQuestions && (passed < policy.minSoulQuestionsPassed || total < policy.minSoulQuestionsPassed)) {
    addFailure(codes, reasons, "SOUL_QUESTIONS_FAILED", `灵魂三问未达标：${passed}/${total}（要求至少 ${policy.minSoulQuestionsPassed}/${policy.minSoulQuestionsPassed}）`)
  }
  const notes = Array.isArray(raw.notes) ? raw.notes.filter((x): x is string => typeof x === "string") : undefined
  return { passed, total, ...(notes ? { notes } : {}) }
}

function validateChaptersCoverage(
  rawChapters: unknown,
  ctx: ValidateScorecardContext,
  codes: string[],
  reasons: string[],
): BlindReviewChapterScore[] {
  if (!Array.isArray(rawChapters)) {
    addFailure(codes, reasons, "CHAPTER_COVERAGE_MISMATCH", "评分卡缺少 chapters 数组")
    return []
  }
  const expectedMap = new Map(ctx.chapters.map((c) => [c.chapterNumber, c]))
  const seen = new Set<number>()
  const parsed: BlindReviewChapterScore[] = []
  for (const item of rawChapters) {
    const chScore = parseSingleChapterScore(item, expectedMap, ctx.policy, codes, reasons)
    if (!chScore) continue
    if (seen.has(chScore.chapterNumber)) {
      addFailure(codes, reasons, "CHAPTER_COVERAGE_MISMATCH", `评分卡重复包含第 ${chScore.chapterNumber} 章`)
      continue
    }
    seen.add(chScore.chapterNumber)
    parsed.push(chScore)
  }
  for (const ch of expectedMap.keys()) {
    if (!seen.has(ch)) addFailure(codes, reasons, "CHAPTER_COVERAGE_MISMATCH", `评分卡缺失第 ${ch} 章评分`)
  }
  return parsed.sort((a, b) => a.chapterNumber - b.chapterNumber)
}

function validateVerdictField(raw: unknown, codes: string[], reasons: string[]): BlindReviewVerdict | undefined {
  if (raw !== "pass" && raw !== "revise" && raw !== "reject") {
    addFailure(codes, reasons, "INVALID_VERDICT", "verdict 必须是 pass | revise | reject")
    return undefined
  }
  if (raw !== "pass") addFailure(codes, reasons, "VERDICT_NOT_PASS", `盲审结论为 ${raw}（硬门仅放行 pass）`)
  return raw
}

function checkAggregateThresholds(
  obj: Record<string, unknown>,
  computedUnitAverage: number | null,
  p0Count: number,
  p1Count: number,
  policy: BatchUnitGatePolicy,
  codes: string[],
  reasons: string[],
): void {
  if (
    computedUnitAverage !== null
    && typeof obj.unitAverageScore === "number"
    && (!Number.isFinite(obj.unitAverageScore) || Math.abs(obj.unitAverageScore - computedUnitAverage) > SCORE_TOLERANCE)
  ) {
    addFailure(codes, reasons, "UNIT_AVERAGE_MISMATCH", `声明单元均分 ${obj.unitAverageScore} 与实算均分 ${computedUnitAverage} 不一致`)
  }
  if (computedUnitAverage !== null && computedUnitAverage < policy.minAverageScore) {
    addFailure(codes, reasons, "UNIT_SCORE_BELOW_THRESHOLD", `单元均分 ${computedUnitAverage} 低于门槛 ${policy.minAverageScore}`)
  }
  if (p0Count > 0) addFailure(codes, reasons, "P0_ISSUES_PRESENT", `存在 ${p0Count} 项 P0 阻断问题（硬门要求 0）`)
  if (p1Count > policy.maxP1Issues) addFailure(codes, reasons, "P1_ISSUES_EXCEEDED", `存在 ${p1Count} 项 P1 问题，超过上限 ${policy.maxP1Issues}`)
}

/**
 * 纯函数确定性盲审 JSON 计分卡硬门校验器（fail-closed）。
 */
export function validateBlindReviewScorecard(rawOrObject: unknown, context: ValidateScorecardContext): BlindReviewValidationResult {
  const codes: string[] = []
  const reasons: string[] = []
  const obj = parseRawScorecardObject(rawOrObject, codes, reasons)
  if (!obj) {
    return { valid: false, passed: false, failureCodes: codes, failureReasons: reasons, computedUnitAverage: null, minDimensionObserved: null, p0Count: 0, p1Count: 0 }
  }
  const isolation = validateScorecardIsolation(obj, context, codes, reasons)
  const chapters = validateChaptersCoverage(obj.chapters, context, codes, reasons)
  const p0Issues = parseIssueList(obj.p0Issues, "p0Issues", codes, reasons)
  const p1Issues = parseIssueList(obj.p1Issues, "p1Issues", codes, reasons)
  const soulQuestions = validateSoulQuestionsField(obj.soulQuestions, context.policy, codes, reasons)
  const verdict = validateVerdictField(obj.verdict, codes, reasons)
  const computedUnitAverage = chapters.length > 0 ? Math.round((chapters.reduce((a, c) => a + c.averageScore, 0) / chapters.length) * 100) / 100 : null
  const minDimensionObserved = chapters.length > 0 ? Math.min(...chapters.map((c) => c.minDimensionScore)) : null
  checkAggregateThresholds(obj, computedUnitAverage, p0Issues.length, p1Issues.length, context.policy, codes, reasons)

  const canNormalize = Boolean(isolation && verdict && computedUnitAverage !== null && minDimensionObserved !== null && obj.blindIsolated === true && obj.reviewerRole === "blind_reviewer")
  const normalizedScorecard: NormalizedBlindReviewScorecard | undefined = canNormalize
    ? {
        reviewerId: isolation!.reviewerId,
        reviewerRole: "blind_reviewer",
        ...(isolation!.reviewerSessionId ? { reviewerSessionId: isolation!.reviewerSessionId } : {}),
        writerId: isolation!.writerId,
        blindIsolated: true,
        chapters,
        unitAverageScore: computedUnitAverage!,
        minDimensionScore: minDimensionObserved!,
        p0Issues,
        p1Issues,
        ...(soulQuestions ? { soulQuestions } : {}),
        verdict: verdict!,
        ...(typeof obj.summary === "string" && obj.summary.trim() ? { summary: obj.summary.trim() } : {}),
      }
    : undefined

  return {
    valid: !codes.some((c) => STRUCTURAL_ERROR_CODES.has(c)),
    passed: codes.length === 0,
    failureCodes: codes,
    failureReasons: reasons,
    computedUnitAverage,
    minDimensionObserved,
    p0Count: p0Issues.length,
    p1Count: p1Issues.length,
    ...(normalizedScorecard ? { normalizedScorecard } : {}),
  }
}

/** 规划并创建新的连续 3 章（可配 `1..5`）写审单元。 */
export async function createBatchUnit(projectPath: string, input: CreateBatchUnitInput): Promise<BatchUnitRecord> {
  const chapterNumbers = resolveContiguousChapters(input)
  const writerId = validateNonEmptyActorId(input.writerId, "writerId")
  const writerSessionId = input.writerSessionId === undefined ? undefined : validateNonEmptyActorId(input.writerSessionId, "writerSessionId")
  const title = validateOptionalTitle(input.title)
  const policy = normalizeGatePolicy(input.policy)
  const nowMs = resolveNowMs(input.nowMs)
  const nowIso = new Date(nowMs).toISOString()
  const unitId = input.unitId === undefined ? generateUnitId(chapterNumbers, nowMs) : validateUnitId(input.unitId)

  return withProjectLock(batchUnitsLockKey(projectPath), async () => {
    const store = await readStoreUnlocked(projectPath)
    if (store.units[unitId]) throw new Error(`BATCH_UNIT_EXISTS: 批次单元 ${unitId} 已存在`)
    const overlap = findOverlappingActiveUnit(store.units, chapterNumbers)
    if (overlap) throw new Error(`BATCH_UNIT_CHAPTER_OVERLAP: 章号与活跃单元 ${overlap.unitId} (${overlap.chapterNumbers.join(",")}) 重叠`)

    const unit: BatchUnitRecord = {
      unitId,
      ...(title ? { title } : {}),
      status: "planned",
      writerId,
      ...(writerSessionId ? { writerSessionId } : {}),
      chapterNumbers,
      chapters: chapterNumbers.map((ch) => ({ chapterNumber: ch, stage: "planned", revisionRound: 0, archivedDraftIds: [], updatedAt: nowIso })),
      policy,
      readyToCommit: false,
      reviewHistory: [],
      lastGateFailureReasons: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    store.units[unitId] = unit
    await writeStoreUnlocked(projectPath, store, nowMs)
    return unit
  })
}

function applyDraftBindingToChapter(
  chapter: BatchUnitChapterEntry,
  draftId: string | undefined,
  bodySha256: string | undefined,
  markPatched: boolean,
  nowIso: string,
): boolean {
  if (draftId === undefined && bodySha256 === undefined) return false
  if (draftId === undefined || bodySha256 === undefined) throw new Error("attachUnitDraft: draftId 与 bodySha256 必须同时提供")
  const cleanId = validateDraftId(draftId)
  const cleanSha = validateSha256(bodySha256, "bodySha256")
  const changed = chapter.draftId !== cleanId || chapter.bodySha256 !== cleanSha
  if (chapter.draftId && chapter.draftId !== cleanId && !chapter.archivedDraftIds.includes(chapter.draftId)) {
    chapter.archivedDraftIds.push(chapter.draftId)
  }
  chapter.draftId = cleanId
  chapter.bodySha256 = cleanSha
  if (changed) {
    chapter.revisionRound += 1
    if (chapter.mechanicalGate && chapter.mechanicalGate.bodySha256 !== cleanSha) chapter.mechanicalGate = undefined
    const wasReviewed = chapter.stage === "blind_reviewed" || chapter.stage === "patched" || chapter.stage === "snapshot_staged"
    chapter.stage = markPatched || wasReviewed ? "patched" : "writing"
  }
  chapter.updatedAt = nowIso
  return changed
}

function applyProgressMetadataToChapter(chapter: BatchUnitChapterEntry, input: AttachUnitDraftInput, nowIso: string): void {
  if (input.mechanicalGate) {
    if (!chapter.draftId || !chapter.bodySha256) throw new Error("attachUnitDraft: 记录 mechanicalGate 前必须先绑定 draftId 与 bodySha256")
    const p0Count = validateNonNegativeInt(input.mechanicalGate.p0Count, "mechanicalGate.p0Count", 10_000)
    const p1Count = validateNonNegativeInt(input.mechanicalGate.p1Count, "mechanicalGate.p1Count", 10_000)
    const effectivePassed = input.mechanicalGate.passed === true && p0Count === 0
    chapter.mechanicalGate = {
      passed: effectivePassed,
      p0Count,
      p1Count,
      ...(input.mechanicalGate.blockingGate ? { blockingGate: input.mechanicalGate.blockingGate } : {}),
      checkedAt: nowIso,
      bodySha256: chapter.bodySha256,
    }
    if (effectivePassed && (chapter.stage === "planned" || chapter.stage === "writing" || chapter.stage === "patched")) {
      chapter.stage = "mech_checked"
    }
    chapter.updatedAt = nowIso
  }
  if (input.snapshotStaged) {
    const snapSha = input.snapshotStaged.snapshotSha256 === undefined ? undefined : validateSha256(input.snapshotStaged.snapshotSha256, "snapshotStaged.snapshotSha256")
    chapter.snapshotStaged = { staged: input.snapshotStaged.staged === true, ...(snapSha ? { snapshotSha256: snapSha } : {}), stagedAt: nowIso }
    if (chapter.snapshotStaged.staged && chapter.stage !== "accepted" && chapter.stage !== "archived") {
      chapter.stage = "snapshot_staged"
    }
    chapter.updatedAt = nowIso
  }
}

/** 绑定章节草稿并可选更新机械门 / 快照暂存态；正文替换会自动失效旧盲审与门控。 */
export async function attachUnitDraft(projectPath: string, input: AttachUnitDraftInput): Promise<BatchUnitRecord> {
  const unitId = validateUnitId(input.unitId)
  const nowMs = resolveNowMs(input.nowMs)
  const nowIso = new Date(nowMs).toISOString()

  return withProjectLock(batchUnitsLockKey(projectPath), async () => {
    const store = await readStoreUnlocked(projectPath)
    const unit = requireUnit(store, unitId)
    if (TERMINAL_STATUSES.has(unit.status)) throw new Error(`BATCH_UNIT_TERMINAL: 终态单元 ${unitId} (${unit.status}) 不允许继续绑定草稿`)
    const chapter = unit.chapters.find((c) => c.chapterNumber === input.chapterNumber)
    if (!chapter) throw new Error(`CHAPTER_NOT_IN_UNIT: 第 ${input.chapterNumber} 章不属于单元 ${unitId}`)

    const draftChanged = applyDraftBindingToChapter(chapter, input.draftId, input.bodySha256, input.markPatched === true, nowIso)
    applyProgressMetadataToChapter(chapter, input, nowIso)

    if (unit.status === "planned") {
      unit.status = "drafting"
    } else if (draftChanged && (unit.status === "blind_review" || unit.status === "gated")) {
      unit.status = "drafting"
      unit.readyToCommit = false
      unit.gatedAt = undefined
    }
    unit.updatedAt = nowIso
    await writeStoreUnlocked(projectPath, store, nowMs)
    return unit
  })
}

function collectBlindReviewPrereqErrors(unit: BatchUnitRecord): string[] {
  const blocking: string[] = []
  for (const ch of unit.chapters) {
    if (!ch.draftId || !ch.bodySha256) {
      blocking.push(`第 ${ch.chapterNumber} 章尚未绑定 draftId/bodySha256`)
    } else if (!ch.mechanicalGate) {
      blocking.push(`第 ${ch.chapterNumber} 章尚未通过机械门控检查`)
    } else if (ch.mechanicalGate.bodySha256 !== ch.bodySha256) {
      blocking.push(`第 ${ch.chapterNumber} 章机械门控摘要已过期（正文已更新）`)
    } else if (!ch.mechanicalGate.passed || ch.mechanicalGate.p0Count > 0) {
      blocking.push(`第 ${ch.chapterNumber} 章机械门控未通过（p0=${ch.mechanicalGate.p0Count}）`)
    }
  }
  return blocking
}

/** 将完成全部草稿绑定与机械门检查的单元提交进入冷盲审阶段（`drafting -> blind_review`）。 */
export async function submitUnitForBlindReview(projectPath: string, input: SubmitUnitBlindReviewInput): Promise<SubmitUnitBlindReviewResult> {
  const unitId = validateUnitId(input.unitId)
  const nowMs = resolveNowMs(input.nowMs)
  const nowIso = new Date(nowMs).toISOString()

  return withProjectLock(batchUnitsLockKey(projectPath), async () => {
    const store = await readStoreUnlocked(projectPath)
    const unit = requireUnit(store, unitId)
    if (unit.status !== "drafting" && unit.status !== "blind_review") {
      throw new Error(`INVALID_TRANSITION: 仅 drafting 单元可提交盲审（当前：${unit.status}）`)
    }
    const blockingReasons = collectBlindReviewPrereqErrors(unit)
    if (blockingReasons.length > 0) {
      unit.lastGateFailureReasons = blockingReasons
      unit.updatedAt = nowIso
      await writeStoreUnlocked(projectPath, store, nowMs)
      return { submitted: false, blockingReasons, unit }
    }

    unit.status = "blind_review"
    unit.readyToCommit = false
    unit.lastGateFailureReasons = []
    unit.updatedAt = nowIso
    await writeStoreUnlocked(projectPath, store, nowMs)

    return {
      submitted: true,
      blockingReasons: [],
      blindReviewBundle: {
        unitId: unit.unitId,
        chapterNumbers: [...unit.chapterNumbers],
        writerId: unit.writerId,
        chapters: unit.chapters.map((c) => ({ chapterNumber: c.chapterNumber, draftId: c.draftId!, bodySha256: c.bodySha256!, revisionRound: c.revisionRound })),
        policy: { ...unit.policy },
        submittedAt: nowIso,
      },
      unit,
    }
  })
}

/** 录入冷盲审结构化 JSON 计分卡并执行硬门校验；失败时自动退回 `drafting` 改稿回路。 */
export async function recordUnitBlindReviewScorecard(projectPath: string, input: RecordUnitBlindReviewInput): Promise<RecordUnitBlindReviewResult> {
  const unitId = validateUnitId(input.unitId)
  const rawInput = input.scorecardJson !== undefined ? input.scorecardJson : input.scorecard
  const nowMs = resolveNowMs(input.nowMs)
  const nowIso = new Date(nowMs).toISOString()

  return withProjectLock(batchUnitsLockKey(projectPath), async () => {
    const store = await readStoreUnlocked(projectPath)
    const unit = requireUnit(store, unitId)
    if (unit.status !== "blind_review") {
      throw new Error(`INVALID_TRANSITION: 仅 blind_review 状态单元可录入盲审评分卡（当前：${unit.status}）`)
    }
    const validation = validateBlindReviewScorecard(rawInput, {
      expectedWriterId: unit.writerId,
      writerSessionId: unit.writerSessionId,
      ...(input.trustedReviewerSessionId ? { trustedReviewerSessionId: input.trustedReviewerSessionId } : {}),
      chapters: unit.chapters.map((c) => ({ chapterNumber: c.chapterNumber, draftId: c.draftId, bodySha256: c.bodySha256 })),
      policy: unit.policy,
    })

    const audit: BlindReviewAuditRecord = {
      recordedAt: nowIso,
      ...(validation.normalizedScorecard ? { reviewerId: validation.normalizedScorecard.reviewerId, verdict: validation.normalizedScorecard.verdict } : {}),
      passed: validation.passed,
      computedUnitAverage: validation.computedUnitAverage,
      minDimensionObserved: validation.minDimensionObserved,
      p0Count: validation.p0Count,
      p1Count: validation.p1Count,
      failureCodes: validation.failureCodes,
      failureReasons: validation.failureReasons,
      chapterBindings: unit.chapters.filter((c) => Boolean(c.draftId && c.bodySha256)).map((c) => ({ chapterNumber: c.chapterNumber, draftId: c.draftId!, bodySha256: c.bodySha256! })),
    }
    unit.latestScorecard = audit
    unit.reviewHistory = [...unit.reviewHistory, audit].slice(-MAX_REVIEW_HISTORY)
    if (validation.passed) {
      for (const ch of unit.chapters) {
        if (ch.stage !== "snapshot_staged" && ch.stage !== "accepted") {
          ch.stage = "blind_reviewed"
          ch.updatedAt = nowIso
        }
      }
      unit.lastGateFailureReasons = []
    } else {
      unit.status = "drafting"
      unit.readyToCommit = false
      unit.lastGateFailureReasons = [...validation.failureReasons]
    }
    unit.updatedAt = nowIso
    await writeStoreUnlocked(projectPath, store, nowMs)
    return { recorded: true, passed: validation.passed, validation, unit }
  })
}

function collectUnitGateBlockingReasons(unit: BatchUnitRecord): string[] {
  const blocking = collectBlindReviewPrereqErrors(unit)
  const sc = unit.latestScorecard
  if (!sc) {
    blocking.push("缺少冷盲审 JSON 评分卡记录")
  } else if (!sc.passed) {
    blocking.push(`冷盲审评分卡未通过：${sc.failureCodes.join(", ") || "UNKNOWN"}`)
  } else {
    const bindingMap = new Map(sc.chapterBindings.map((b) => [b.chapterNumber, b]))
    for (const ch of unit.chapters) {
      const b = bindingMap.get(ch.chapterNumber)
      if (!b || b.draftId !== ch.draftId || b.bodySha256 !== ch.bodySha256) {
        blocking.push(`第 ${ch.chapterNumber} 章盲审评分卡与当前草稿版本不一致（已过期）`)
      }
    }
  }
  if (unit.policy.requireSnapshotStaged) {
    for (const ch of unit.chapters) {
      if (!ch.snapshotStaged?.staged) blocking.push(`第 ${ch.chapterNumber} 章尚未完成快照暂存（snapshot_staged）`)
    }
  }
  return blocking
}

/** 评估单元全部硬门条件，全绿时推进状态至 `gated`（`readyToCommit = true`）。 */
export async function evaluateUnitGate(projectPath: string, input: EvaluateUnitGateInput): Promise<EvaluateUnitGateResult> {
  const unitId = validateUnitId(input.unitId)
  const nowMs = resolveNowMs(input.nowMs)
  const nowIso = new Date(nowMs).toISOString()

  return withProjectLock(batchUnitsLockKey(projectPath), async () => {
    const store = await readStoreUnlocked(projectPath)
    const unit = requireUnit(store, unitId)
    if (TERMINAL_STATUSES.has(unit.status)) throw new Error(`BATCH_UNIT_TERMINAL: 终态单元 ${unitId} (${unit.status}) 不可重新评估门控`)
    const blockingReasons = collectUnitGateBlockingReasons(unit)
    if (blockingReasons.length > 0) {
      unit.readyToCommit = false
      unit.lastGateFailureReasons = blockingReasons
      if (unit.status === "gated") {
        unit.status = "drafting"
        unit.gatedAt = undefined
      }
      unit.updatedAt = nowIso
      await writeStoreUnlocked(projectPath, store, nowMs)
      return { passed: false, readyToCommit: false, blockingReasons, unit }
    }
    unit.status = "gated"
    unit.readyToCommit = true
    unit.gatedAt = nowIso
    unit.lastGateFailureReasons = []
    unit.updatedAt = nowIso
    await writeStoreUnlocked(projectPath, store, nowMs)
    return { passed: true, readyToCommit: true, blockingReasons: [], unit }
  })
}

function collectObsoleteDraftIds(unit: BatchUnitRecord): string[] {
  const set = new Set<string>()
  for (const ch of unit.chapters) {
    for (const id of ch.archivedDraftIds) {
      if (id !== ch.draftId) set.add(id)
    }
  }
  return Array.from(set).sort()
}

async function executeCommitFinalization(
  projectPath: string,
  store: BatchUnitsStore,
  unit: BatchUnitRecord,
  input: FinalizeBatchUnitInput,
  nowMs: number,
  nowIso: string,
): Promise<FinalizeBatchUnitResult> {
  const obsoleteDraftIds = collectObsoleteDraftIds(unit)
  const blockingReasons = unit.status === "gated" ? collectUnitGateBlockingReasons(unit) : [`单元尚未进入 gated 状态（当前：${unit.status}）`]
  if (blockingReasons.length > 0) return { finalized: false, code: "GATE_NOT_PASSED", blockingReasons, obsoleteDraftIds, unit }
  if (unit.policy.requiresHumanAccept && input.humanAcceptAuthorized !== true) {
    return { finalized: false, code: "HUMAN_ACCEPT_REQUIRED", requiresHumanAccept: true, blockingReasons: ["策略启用 requiresHumanAccept，必须经服务端 Full 授权并显式确认 humanAcceptAuthorized"], obsoleteDraftIds, unit }
  }
  if (!input.executor) {
    return { finalized: false, code: "COMMIT_EXECUTOR_REQUIRED", blockingReasons: ["finalize(outcome=\"commit\") 必须提供真实采纳或已采纳核验执行器（executor），禁止无执行器直接伪提交"], obsoleteDraftIds, unit }
  }

  let executionReceipt: Record<string, unknown> | undefined
  try {
    const res = await input.executor({
      unit,
      chaptersToCommit: unit.chapters.map((c) => ({ chapterNumber: c.chapterNumber, draftId: c.draftId!, bodySha256: c.bodySha256! })),
      obsoleteDraftIds,
    })
    if (res && isPlainObject(res)) executionReceipt = res
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("batch-unit-orchestrator", "Batch unit commit executor failed", { unitId: unit.unitId, error: detail })
    const rollbackToGated = input.rollbackToGatedOnError === true
    unit.status = rollbackToGated ? "gated" : "failed"
    unit.readyToCommit = rollbackToGated
    unit.failureReason = detail
    unit.updatedAt = nowIso
    await writeStoreUnlocked(projectPath, store, nowMs)
    return { finalized: false, code: "COMMIT_EXECUTION_FAILED", error: detail, rolledBackToGated: rollbackToGated, obsoleteDraftIds, unit }
  }

  for (const ch of unit.chapters) {
    ch.stage = "accepted"
    ch.acceptedAt = nowIso
    ch.updatedAt = nowIso
  }
  unit.status = "committed"
  unit.readyToCommit = false
  unit.committedAt = nowIso
  unit.failureReason = undefined
  unit.updatedAt = nowIso
  await writeStoreUnlocked(projectPath, store, nowMs)
  return { finalized: true, code: "COMMITTED", ...(executionReceipt ? { executionReceipt } : {}), obsoleteDraftIds, unit }
}

/** 终结批次单元（`commit` / `archive` / `fail`），保证原子落盘与失败安全回滚。 */
export async function finalizeBatchUnit(projectPath: string, input: FinalizeBatchUnitInput): Promise<FinalizeBatchUnitResult> {
  const unitId = validateUnitId(input.unitId)
  const nowMs = resolveNowMs(input.nowMs)
  const nowIso = new Date(nowMs).toISOString()

  return withProjectLock(batchUnitsLockKey(projectPath), async () => {
    const store = await readStoreUnlocked(projectPath)
    const unit = requireUnit(store, unitId)
    const obsoleteDraftIds = collectObsoleteDraftIds(unit)

    if (input.outcome === "commit") return executeCommitFinalization(projectPath, store, unit, input, nowMs, nowIso)
    if (unit.status === "committed") throw new Error(`BATCH_UNIT_IMMUTABLE: 已提交单元 ${unitId} 不可转为 ${input.outcome}`)
    if (input.outcome === "archive") {
      for (const ch of unit.chapters) {
        if (ch.stage !== "accepted") {
          ch.stage = "archived"
          ch.updatedAt = nowIso
        }
      }
      unit.status = "archived"
      unit.readyToCommit = false
      unit.archivedAt = nowIso
      if (input.reason?.trim()) unit.failureReason = input.reason.trim()
      unit.updatedAt = nowIso
      await writeStoreUnlocked(projectPath, store, nowMs)
      return { finalized: true, code: "ARCHIVED", obsoleteDraftIds, unit }
    }
    if (unit.status === "archived") throw new Error(`BATCH_UNIT_IMMUTABLE: 已归档单元 ${unitId} 不可标记失败`)
    const reason = input.reason?.trim()
    if (!reason) throw new Error("finalizeBatchUnit(fail): 必须提供非空 reason")
    unit.status = "failed"
    unit.readyToCommit = false
    unit.failureReason = reason
    unit.updatedAt = nowIso
    await writeStoreUnlocked(projectPath, store, nowMs)
    return { finalized: true, code: "FAILED", obsoleteDraftIds, unit }
  })
}

/** 读取单个批次单元状态（不存在返回 `null`，损坏 JSON 一律 fail-closed）。 */
export async function getBatchUnitState(projectPath: string, unitId: string): Promise<BatchUnitRecord | null> {
  const cleanId = validateUnitId(unitId)
  return withProjectLock(batchUnitsLockKey(projectPath), async () => (await readStoreUnlocked(projectPath)).units[cleanId] ?? null)
}

/** 列出项目全部批次单元（按起始章号升序、创建时间升序排列）。 */
export async function listBatchUnits(projectPath: string, filter?: ListBatchUnitsFilter): Promise<BatchUnitRecord[]> {
  return withProjectLock(batchUnitsLockKey(projectPath), async () => {
    const store = await readStoreUnlocked(projectPath)
    const includeTerminal = filter?.includeTerminal !== false
    return Object.values(store.units)
      .filter((u) => (!filter?.status || u.status === filter.status) && (includeTerminal || !TERMINAL_STATUSES.has(u.status)))
      .sort((a, b) => (a.chapterNumbers[0] ?? 0) - (b.chapterNumbers[0] ?? 0) || a.createdAt.localeCompare(b.createdAt) || a.unitId.localeCompare(b.unitId))
  })
}
