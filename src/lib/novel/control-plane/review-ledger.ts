// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 写审异构模型家族硬隔离闸门、单写者追加审稿账本（`.novel/review-ledger.json`）
 * 与跨口径热力图 / 重制 Δscore 引擎（Issue #213）。
 *
 * 设计原则：
 * - 异构硬闸：归一识别 claude / gemini / gpt / deepseek / qwen 与 unknown（保留标准化小写供审计），
 *   在 `requireHeterogeneousModel: true` 时拒绝缺失/未知模型及同家族自写自审；
 * - 单写者原子追加：`withProjectLock` + `writeFileAtomic`，仅 ENOENT 降级为空账本，
 *   损坏 JSON 或非 ENOENT I/O 一律 fail-closed；
 * - 指针瘦身：`buildLatestReviewPointer` 生成极简摘要指针供 `status.json` 挂载；
 * - 跨口径热力图：按口径 / campaignId / 章号范围筛选，计算基线 vs 最新 Δscore、维度均值与低分 Top-N 精修单。
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "../novel-locks"
import { isDefaultMissingFileError } from "../projection-store"

/** 持久化审稿账本相对路径。 */
export const REVIEW_LEDGER_FILE = ".novel/review-ledger.json"

const REVIEW_LEDGER_SCHEMA_VERSION = 1
const MAX_CHAPTER_NUMBER = 100_000
const DEFAULT_TOP_N = 10
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const NON_MISSING_IO_RE = /\b(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS|INVALID_UTF8)\b/i

let entryIdFallbackCounter = 0

export type ModelFamily = "claude" | "gemini" | "gpt" | "deepseek" | "qwen" | "unknown"
export type ReviewCaliber = "cold_blind_hetero" | "chief_editor" | "self_check"

export interface NormalizedModelIdentity {
  raw: string
  normalized: string
  family: ModelFamily
}

export interface HeterogeneousModelGateParams {
  writerModel?: string | null
  reviewerModel?: string | null
  reviewCaliber?: ReviewCaliber
  requireHeterogeneousModel?: boolean
}

export type HeterogeneousModelGateCode =
  | "HETERO_MODEL_VERIFIED"
  | "HETERO_CHECK_SKIPPED"
  | "MISSING_MODEL_IDENTITY_FOR_HETERO_REVIEW"
  | "UNKNOWN_MODEL_FAMILY_FOR_HETERO_REVIEW"
  | "SAME_MODEL_FAMILY_SELF_REVIEW"

export interface HeterogeneousModelGateResult {
  ok: boolean
  code: HeterogeneousModelGateCode
  reason: string
  enforced: boolean
  reviewCaliber?: ReviewCaliber
  writerModel: string
  writerModelFamily: ModelFamily
  reviewerModel: string
  reviewerModelFamily: ModelFamily
}

export interface ReviewLedgerEntry {
  entryId: string
  chapterNumber: number
  draftId: string
  bodySha256: string
  writerModel: string
  writerModelFamily: ModelFamily
  reviewerModel: string
  reviewerModelFamily: ModelFamily
  reviewCaliber: ReviewCaliber
  dimensions: Record<string, number>
  overallScore: number
  minDimScore: number
  p0Count: number
  p1Count: number
  verdict: string
  campaignId?: string
  recordedAt: string
}

export interface ReviewLedgerStore {
  schemaVersion: 1
  entries: ReviewLedgerEntry[]
  updatedAt: string
}

export interface ReviewLedgerStorageDeps {
  readFile?: (path: string) => Promise<string>
  writeFileAtomic?: (path: string, content: string) => Promise<void>
  createDirectory?: (path: string) => Promise<void>
  withProjectLock?: <T>(key: string, fn: () => Promise<T>) => Promise<T>
}

export interface AppendReviewLedgerEntryInput {
  entryId?: string
  chapterNumber: number
  draftId: string
  bodySha256: string
  writerModel?: string | null
  reviewerModel?: string | null
  reviewCaliber: ReviewCaliber
  dimensions?: Record<string, number>
  overallScore?: number
  minDimScore?: number
  p0Count: number
  p1Count: number
  verdict: string
  campaignId?: string
  recordedAt?: string
  nowMs?: number
  requireHeterogeneousModel?: boolean
}

export interface AppendReviewLedgerEntryResult {
  entry: ReviewLedgerEntry
  latestPointer: LatestReviewPointer
  totalEntries: number
  ledgerPath: string
}

export interface LatestReviewPointer {
  entryId: string
  ledgerFile: string
  chapterNumber: number
  draftId: string
  bodySha256: string
  reviewCaliber: ReviewCaliber
  writerModel: string
  writerModelFamily: ModelFamily
  reviewerModel: string
  reviewerModelFamily: ModelFamily
  overallScore: number
  minDimScore: number
  p0Count: number
  p1Count: number
  verdict: string
  campaignId?: string
  recordedAt: string
}

export interface ReviewLedgerHeatmapOptions {
  reviewCaliber?: ReviewCaliber | readonly ReviewCaliber[]
  campaignId?: string
  chapterRange?: {
    start?: number
    end?: number
  }
  topN?: number
  lowScoreThreshold?: number
  baselineCaliber?: ReviewCaliber
}

export interface ChapterReviewHeatmapRow {
  chapterNumber: number
  entryCount: number
  baselineEntryId: string
  baselineCaliber: ReviewCaliber
  baselineOverallScore: number
  baselineMinDimScore: number
  baselineRecordedAt: string
  latestEntryId: string
  latestDraftId: string
  latestCaliber: ReviewCaliber
  latestWriterModelFamily: ModelFamily
  latestReviewerModelFamily: ModelFamily
  latestOverallScore: number
  latestMinDimScore: number
  latestP0Count: number
  latestP1Count: number
  latestVerdict: string
  latestRecordedAt: string
  latestCampaignId?: string
  deltaScore: number
  deltaMinDimScore: number
  latestDimensions: Record<string, number>
  weakestDimension: { name: string; score: number } | null
  caliberBreakdown: Record<ReviewCaliber, number>
}

export interface DimensionHeatmapSummary {
  dimension: string
  averageScore: number
  minScore: number
  maxScore: number
  sampleCount: number
}

export interface LowScoreRefinementItem {
  rank: number
  chapterNumber: number
  latestEntryId: string
  latestDraftId: string
  reviewCaliber: ReviewCaliber
  overallScore: number
  minDimScore: number
  p0Count: number
  p1Count: number
  deltaScore: number
  verdict: string
  weakestDimension: { name: string; score: number } | null
  priorityReasons: string[]
}

export interface ReviewLedgerHeatmapReport {
  totalMatchedEntries: number
  chapterCount: number
  caliberDistribution: Record<ReviewCaliber, number>
  latestOverallAverage: number | null
  baselineOverallAverage: number | null
  averageDeltaScore: number | null
  improvedChapters: number
  regressedChapters: number
  unchangedChapters: number
  dimensionAverages: DimensionHeatmapSummary[]
  weakestOverallDimension: DimensionHeatmapSummary | null
  chapters: ChapterReviewHeatmapRow[]
  lowScoreQueue: LowScoreRefinementItem[]
}

const CLAUDE_EXPLICIT_TOKENS: ReadonlySet<string> = new Set([
  "claude",
  "anthropic",
  "sonnet",
  "opus",
  "haiku",
])

const DEEPSEEK_EXPLICIT_TOKENS: ReadonlySet<string> = new Set(["deepseek"])

const QWEN_EXPLICIT_TOKENS: ReadonlySet<string> = new Set(["qwen", "tongyi", "dashscope"])

const GPT_EXPLICIT_TOKENS: ReadonlySet<string> = new Set([
  "gpt",
  "openai",
  "chatgpt",
  "o1",
  "o3",
  "o4",
])

const GEMINI_EXPLICIT_TOKENS: ReadonlySet<string> = new Set([
  "gemini",
  "google",
  "neon",
  "carbon",
  "helium",
  "hydrogen",
  "flash",
  "pro",
])

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizeProjectRoot(projectPath: string): string {
  const trimmed = typeof projectPath === "string" ? projectPath.trim() : ""
  if (!trimmed) throw new Error("Invalid projectPath: must be a non-empty string")
  return normalizePath(trimmed).replace(/\/+$/, "")
}

/** 返回审稿账本文件绝对路径：`{projectPath}/.novel/review-ledger.json`。 */
export function reviewLedgerFilePath(projectPath: string): string {
  return `${normalizeProjectRoot(projectPath)}/${REVIEW_LEDGER_FILE}`
}

function reviewLedgerLockKey(projectPath: string): string {
  return `review-ledger:${normalizeProjectRoot(projectPath)}`
}

function normalizeModelString(model?: string | null): string {
  if (typeof model !== "string") return ""
  return model.trim().toLowerCase().replace(/\s+/g, " ")
}

function hasFamilyToken(tokens: readonly string[], exactSet: ReadonlySet<string>, prefixes: readonly string[]): boolean {
  for (const token of tokens) {
    if (exactSet.has(token)) return true
    for (const prefix of prefixes) {
      if (token.startsWith(prefix) && /^\d/.test(token.slice(prefix.length))) {
        return true
      }
    }
  }
  return false
}

/**
 * 归一识别模型家族：
 * - `claude`（含 anthropic/sonnet/opus/haiku）
 * - `deepseek`
 * - `qwen`（含 tongyi/dashscope）
 * - `gpt`（含 openai/o1/o3/o4/chatgpt）
 * - `gemini`（含 google/neon/carbon/helium/hydrogen/flash/pro）
 * - `unknown`（未命中已知家族或入参为空）
 */
export function normalizeModelFamily(model?: string | null): ModelFamily {
  const normalized = normalizeModelString(model)
  if (!normalized) return "unknown"
  const tokens = normalized.split(/[^a-z0-9]+/).filter(Boolean)
  if (tokens.length === 0) return "unknown"

  // 显式主品牌优先，防止 `o3-pro` / `qwen-pro` / `deepseek-pro` 被尾词 `pro` 误归为 gemini
  if (hasFamilyToken(tokens, CLAUDE_EXPLICIT_TOKENS, ["claude", "sonnet", "opus", "haiku"])) {
    return "claude"
  }
  if (hasFamilyToken(tokens, DEEPSEEK_EXPLICIT_TOKENS, ["deepseek"])) {
    return "deepseek"
  }
  if (hasFamilyToken(tokens, QWEN_EXPLICIT_TOKENS, ["qwen"])) {
    return "qwen"
  }
  if (hasFamilyToken(tokens, GPT_EXPLICIT_TOKENS, ["gpt", "chatgpt"])) {
    return "gpt"
  }
  if (hasFamilyToken(tokens, GEMINI_EXPLICIT_TOKENS, ["gemini"])) {
    return "gemini"
  }
  return "unknown"
}

/** 返回保留标准化小写入参的完整模型身份对象，供审稿账本与审计日志使用。 */
export function normalizeModelIdentity(model?: string | null): NormalizedModelIdentity {
  const raw = typeof model === "string" ? model : ""
  const normalized = normalizeModelString(model)
  return {
    raw,
    normalized,
    family: normalizeModelFamily(normalized),
  }
}

/**
 * 写审异构模型硬闸：
 * - 当 `requireHeterogeneousModel === true` 时：
 *   - 任一模型缺失 -> `MISSING_MODEL_IDENTITY_FOR_HETERO_REVIEW`；
 *   - 任一模型无法归入已知家族（`unknown`）-> `UNKNOWN_MODEL_FAMILY_FOR_HETERO_REVIEW`；
 *   - `writerModelFamily === reviewerModelFamily` -> `SAME_MODEL_FAMILY_SELF_REVIEW`；
 *   - 不同已知家族 -> `ok: true` (`HETERO_MODEL_VERIFIED`)。
 * - 当 `requireHeterogeneousModel !== true` 时不阻断，但如实返回归一化家族与标准化入参。
 */
export function evaluateHeterogeneousModelGate(
  params: HeterogeneousModelGateParams,
): HeterogeneousModelGateResult {
  const writer = normalizeModelIdentity(params.writerModel)
  const reviewer = normalizeModelIdentity(params.reviewerModel)
  const enforced = params.requireHeterogeneousModel === true
  const base = {
    enforced,
    ...(params.reviewCaliber !== undefined ? { reviewCaliber: params.reviewCaliber } : {}),
    writerModel: writer.normalized,
    writerModelFamily: writer.family,
    reviewerModel: reviewer.normalized,
    reviewerModelFamily: reviewer.family,
  }

  if (!enforced) {
    return {
      ...base,
      ok: true,
      code: "HETERO_CHECK_SKIPPED",
      reason: "未启用强制异构模型硬闸，放行并保留归一化模型家族供审计。",
    }
  }

  if (!writer.normalized || !reviewer.normalized) {
    const missingFields: string[] = []
    if (!writer.normalized) missingFields.push("writerModel")
    if (!reviewer.normalized) missingFields.push("reviewerModel")
    return {
      ...base,
      ok: false,
      code: "MISSING_MODEL_IDENTITY_FOR_HETERO_REVIEW",
      reason: `异构审稿硬闸阻断：缺少必填模型标识（${missingFields.join(", ")}）。`,
    }
  }

  if (writer.family === "unknown" || reviewer.family === "unknown") {
    const unknownDetails: string[] = []
    if (writer.family === "unknown") unknownDetails.push(`writerModel="${writer.normalized}"`)
    if (reviewer.family === "unknown") unknownDetails.push(`reviewerModel="${reviewer.normalized}"`)
    return {
      ...base,
      ok: false,
      code: "UNKNOWN_MODEL_FAMILY_FOR_HETERO_REVIEW",
      reason: `异构审稿硬闸阻断：无法识别已知模型家族（${unknownDetails.join(", ")}），无法证明写审异构。`,
    }
  }

  if (writer.family === reviewer.family) {
    return {
      ...base,
      ok: false,
      code: "SAME_MODEL_FAMILY_SELF_REVIEW",
      reason: `禁止同家族自写自审：写手模型（${writer.normalized}）与审稿模型（${reviewer.normalized}）同属 ${writer.family} 家族。`,
    }
  }

  return {
    ...base,
    ok: true,
    code: "HETERO_MODEL_VERIFIED",
    reason: `写审异构校验通过：${writer.family}（${writer.normalized}）vs ${reviewer.family}（${reviewer.normalized}）。`,
  }
}

function createEmptyLedgerStore(): ReviewLedgerStore {
  return {
    schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
    entries: [],
    updatedAt: "",
  }
}

function isMissingLedgerError(err: unknown): boolean {
  const detail = toErrorMessage(err)
  if (NON_MISSING_IO_RE.test(detail)) return false
  return isDefaultMissingFileError(err)
}

function validateChapterNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_CHAPTER_NUMBER) {
    throw new Error(`Invalid ${field}: must be an integer in 1..=${MAX_CHAPTER_NUMBER}`)
  }
  return value
}

function validateNonEmptyText(value: unknown, field: string, maxLen: number): string {
  if (typeof value !== "string") {
    throw new Error(`Invalid ${field}: must be a non-empty string`)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxLen || CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error(`Invalid ${field}: must be 1..=${maxLen} non-control characters`)
  }
  return trimmed
}

function validateOptionalCampaignId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string") {
    throw new Error("Invalid campaignId: must be a string")
  }
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (trimmed.length > 128 || CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error("Invalid campaignId: must be 1..=128 non-control characters")
  }
  return trimmed
}

function validateBodySha256(value: unknown): string {
  if (typeof value !== "string" || !SHA256_HEX_RE.test(value.trim())) {
    throw new Error("Invalid bodySha256: must be a 64-character hex string")
  }
  return value.trim().toLowerCase()
}

function validateReviewCaliber(value: unknown): ReviewCaliber {
  if (value === "cold_blind_hetero" || value === "chief_editor" || value === "self_check") {
    return value
  }
  throw new Error(`Invalid reviewCaliber: ${String(value)}`)
}

function validateModelFamilyField(value: unknown, field: string): ModelFamily {
  if (
    value === "claude" ||
    value === "gemini" ||
    value === "gpt" ||
    value === "deepseek" ||
    value === "qwen" ||
    value === "unknown"
  ) {
    return value
  }
  throw new Error(`Invalid ${field}: ${String(value)}`)
}

function validateScore(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 10) {
    throw new Error(`Invalid ${field}: must be a finite number in 0..=10`)
  }
  return round2(value)
}

function validateNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid ${field}: must be a non-negative integer`)
  }
  return value
}

function validateDimensions(value: unknown): Record<string, number> {
  if (value === undefined) return {}
  if (!isPlainObject(value)) {
    throw new Error("Invalid dimensions: must be a plain object mapping dimension names to scores")
  }
  const normalized: Record<string, number> = {}
  for (const [rawKey, rawVal] of Object.entries(value)) {
    const key = validateNonEmptyText(rawKey, "dimensions key", 64)
    normalized[key] = validateScore(rawVal, `dimensions.${key}`)
  }
  return normalized
}

function resolveNowMs(nowMs?: number): number {
  if (nowMs === undefined) return Date.now()
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs) || nowMs < 0) {
    throw new Error("Invalid nowMs: must be a non-negative finite number")
  }
  return Math.trunc(nowMs)
}

function generateEntryId(chapterNumber: number, nowMs: number, existingIds: ReadonlySet<string>): string {
  while (true) {
    entryIdFallbackCounter += 1
    const candidate = `rl-ch${chapterNumber}-${nowMs}-${entryIdFallbackCounter}`
    if (!existingIds.has(candidate)) return candidate
  }
}

function parsePersistedEntry(raw: unknown, index: number): ReviewLedgerEntry {
  if (!isPlainObject(raw)) {
    throw new Error(`Corrupt ${REVIEW_LEDGER_FILE}: entries[${index}] must be an object`)
  }
  const entryId = validateNonEmptyText(raw.entryId, `entries[${index}].entryId`, 128)
  const chapterNumber = validateChapterNumber(raw.chapterNumber, `entries[${index}].chapterNumber`)
  const draftId = validateNonEmptyText(raw.draftId, `entries[${index}].draftId`, 128)
  const bodySha256 = validateBodySha256(raw.bodySha256)
  const writerModel = typeof raw.writerModel === "string" ? normalizeModelString(raw.writerModel) : ""
  const reviewerModel = typeof raw.reviewerModel === "string" ? normalizeModelString(raw.reviewerModel) : ""
  const writerModelFamily = validateModelFamilyField(raw.writerModelFamily, `entries[${index}].writerModelFamily`)
  const reviewerModelFamily = validateModelFamilyField(raw.reviewerModelFamily, `entries[${index}].reviewerModelFamily`)
  const reviewCaliber = validateReviewCaliber(raw.reviewCaliber)
  const dimensions = validateDimensions(raw.dimensions)
  const overallScore = validateScore(raw.overallScore, `entries[${index}].overallScore`)
  const minDimScore = validateScore(raw.minDimScore, `entries[${index}].minDimScore`)
  const p0Count = validateNonNegativeInt(raw.p0Count, `entries[${index}].p0Count`)
  const p1Count = validateNonNegativeInt(raw.p1Count, `entries[${index}].p1Count`)
  const verdict = validateNonEmptyText(raw.verdict, `entries[${index}].verdict`, 64)
  const campaignId = validateOptionalCampaignId(raw.campaignId)
  const recordedAt = validateNonEmptyText(raw.recordedAt, `entries[${index}].recordedAt`, 64)

  return {
    entryId,
    chapterNumber,
    draftId,
    bodySha256,
    writerModel,
    writerModelFamily,
    reviewerModel,
    reviewerModelFamily,
    reviewCaliber,
    dimensions,
    overallScore,
    minDimScore,
    p0Count,
    p1Count,
    verdict,
    ...(campaignId !== undefined ? { campaignId } : {}),
    recordedAt,
  }
}

function parseLedgerStoreRaw(raw: string): ReviewLedgerStore {
  const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""))
  if (!isPlainObject(parsed)) {
    throw new Error(`Corrupt ${REVIEW_LEDGER_FILE}: root must be a JSON object`)
  }
  if (parsed.schemaVersion !== REVIEW_LEDGER_SCHEMA_VERSION) {
    throw new Error(`Corrupt ${REVIEW_LEDGER_FILE}: unsupported schemaVersion ${String(parsed.schemaVersion)}`)
  }
  if (!Array.isArray(parsed.entries)) {
    throw new Error(`Corrupt ${REVIEW_LEDGER_FILE}: entries must be an array`)
  }
  const entries: ReviewLedgerEntry[] = []
  for (let i = 0; i < parsed.entries.length; i += 1) {
    entries.push(parsePersistedEntry(parsed.entries[i], i))
  }
  const updatedAt = typeof parsed.updatedAt === "string" ? parsed.updatedAt : ""
  return {
    schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
    entries,
    updatedAt,
  }
}

function resolveStorageDeps(deps?: ReviewLedgerStorageDeps) {
  return {
    readFile: deps?.readFile ?? readFile,
    writeFileAtomic: deps?.writeFileAtomic ?? writeFileAtomic,
    createDirectory: deps?.createDirectory ?? createDirectory,
    withProjectLock: deps?.withProjectLock ?? withProjectLock,
  }
}

async function readLedgerUnlocked(
  projectPath: string,
  readFileFn: (path: string) => Promise<string>,
): Promise<ReviewLedgerStore> {
  const filePath = reviewLedgerFilePath(projectPath)
  let raw: string
  try {
    raw = await readFileFn(filePath)
  } catch (err) {
    if (isMissingLedgerError(err)) return createEmptyLedgerStore()
    const detail = toErrorMessage(err)
    logger.warn("review-ledger", "Failed to read review-ledger.json (fail-closed)", {
      projectPath,
      error: detail,
    })
    throw new Error(`Failed to read ${REVIEW_LEDGER_FILE}: ${detail}`)
  }
  if (!raw || !raw.trim()) {
    throw new Error(`Corrupt ${REVIEW_LEDGER_FILE}: file is empty`)
  }
  try {
    return parseLedgerStoreRaw(raw)
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("review-ledger", "Corrupt review-ledger.json (fail-closed)", {
      projectPath,
      error: detail,
    })
    throw new Error(detail.startsWith("Corrupt ") ? detail : `Corrupt ${REVIEW_LEDGER_FILE}: ${detail}`)
  }
}

/**
 * 读取项目持久化审稿账本（在项目锁保护下读取）。
 * 仅 ENOENT 返回空账本，损坏 JSON 或非 ENOENT I/O 一律 fail-closed 抛错。
 */
export async function loadReviewLedger(
  projectPath: string,
  deps?: ReviewLedgerStorageDeps,
): Promise<ReviewLedgerStore> {
  const resolved = resolveStorageDeps(deps)
  return resolved.withProjectLock(reviewLedgerLockKey(projectPath), async () =>
    readLedgerUnlocked(projectPath, resolved.readFile),
  )
}

/**
 * 构造极简最新审稿摘要指针，供 `status.json` 瘦身引用 `.novel/review-ledger.json`。
 */
export function buildLatestReviewPointer(entry: ReviewLedgerEntry): LatestReviewPointer {
  return {
    entryId: entry.entryId,
    ledgerFile: REVIEW_LEDGER_FILE,
    chapterNumber: entry.chapterNumber,
    draftId: entry.draftId,
    bodySha256: entry.bodySha256,
    reviewCaliber: entry.reviewCaliber,
    writerModel: entry.writerModel,
    writerModelFamily: entry.writerModelFamily,
    reviewerModel: entry.reviewerModel,
    reviewerModelFamily: entry.reviewerModelFamily,
    overallScore: entry.overallScore,
    minDimScore: entry.minDimScore,
    p0Count: entry.p0Count,
    p1Count: entry.p1Count,
    verdict: entry.verdict,
    ...(entry.campaignId !== undefined ? { campaignId: entry.campaignId } : {}),
    recordedAt: entry.recordedAt,
  }
}

function buildValidatedEntryForAppend(
  input: AppendReviewLedgerEntryInput,
  existingIds: ReadonlySet<string>,
  nowMs: number,
): ReviewLedgerEntry {
  const chapterNumber = validateChapterNumber(input.chapterNumber, "chapterNumber")
  const draftId = validateNonEmptyText(input.draftId, "draftId", 128)
  const bodySha256 = validateBodySha256(input.bodySha256)
  const reviewCaliber = validateReviewCaliber(input.reviewCaliber)

  const gateResult = evaluateHeterogeneousModelGate({
    writerModel: input.writerModel,
    reviewerModel: input.reviewerModel,
    reviewCaliber,
    requireHeterogeneousModel: input.requireHeterogeneousModel,
  })
  if (!gateResult.ok) {
    throw new Error(`${gateResult.code}: ${gateResult.reason}`)
  }

  const dimensions = validateDimensions(input.dimensions)
  const dimValues = Object.values(dimensions)

  let overallScore: number
  if (input.overallScore !== undefined) {
    overallScore = validateScore(input.overallScore, "overallScore")
  } else if (dimValues.length > 0) {
    const sum = dimValues.reduce((acc, score) => acc + score, 0)
    overallScore = round2(sum / dimValues.length)
  } else {
    throw new Error("Invalid overallScore: required when dimensions is empty")
  }

  let minDimScore: number
  if (input.minDimScore !== undefined) {
    minDimScore = validateScore(input.minDimScore, "minDimScore")
  } else if (dimValues.length > 0) {
    minDimScore = round2(Math.min(...dimValues))
  } else {
    minDimScore = overallScore
  }

  const p0Count = validateNonNegativeInt(input.p0Count, "p0Count")
  const p1Count = validateNonNegativeInt(input.p1Count, "p1Count")
  const verdict = validateNonEmptyText(input.verdict, "verdict", 64)
  const campaignId = validateOptionalCampaignId(input.campaignId)
  const recordedAt =
    input.recordedAt !== undefined
      ? validateNonEmptyText(input.recordedAt, "recordedAt", 64)
      : new Date(nowMs).toISOString()

  let entryId: string
  if (input.entryId !== undefined) {
    entryId = validateNonEmptyText(input.entryId, "entryId", 128)
    if (existingIds.has(entryId)) {
      throw new Error(`DUPLICATE_LEDGER_ENTRY_ID: 审稿账本已存在 entryId "${entryId}"`)
    }
  } else {
    entryId = generateEntryId(chapterNumber, nowMs, existingIds)
  }

  return {
    entryId,
    chapterNumber,
    draftId,
    bodySha256,
    writerModel: gateResult.writerModel,
    writerModelFamily: gateResult.writerModelFamily,
    reviewerModel: gateResult.reviewerModel,
    reviewerModelFamily: gateResult.reviewerModelFamily,
    reviewCaliber,
    dimensions,
    overallScore,
    minDimScore,
    p0Count,
    p1Count,
    verdict,
    ...(campaignId !== undefined ? { campaignId } : {}),
    recordedAt,
  }
}

/**
 * 单写者原子追加审稿记录到 `.novel/review-ledger.json`。
 * 若 `input.requireHeterogeneousModel === true`，写入前强制执行异构模型硬闸。
 */
export async function appendReviewLedgerEntry(
  projectPath: string,
  input: AppendReviewLedgerEntryInput,
  deps?: ReviewLedgerStorageDeps,
): Promise<AppendReviewLedgerEntryResult> {
  const resolved = resolveStorageDeps(deps)
  const nowMs = resolveNowMs(input.nowMs)
  const root = normalizeProjectRoot(projectPath)
  const ledgerPath = reviewLedgerFilePath(root)

  return resolved.withProjectLock(reviewLedgerLockKey(root), async () => {
    const store = await readLedgerUnlocked(root, resolved.readFile)
    const existingIds = new Set(store.entries.map((item) => item.entryId))
    const entry = buildValidatedEntryForAppend(input, existingIds, nowMs)
    const nextStore: ReviewLedgerStore = {
      schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
      entries: [...store.entries, entry],
      updatedAt: new Date(nowMs).toISOString(),
    }
    await resolved.createDirectory(`${root}/.novel`)
    await resolved.writeFileAtomic(ledgerPath, `${JSON.stringify(nextStore, null, 2)}\n`)
    return {
      entry,
      latestPointer: buildLatestReviewPointer(entry),
      totalEntries: nextStore.entries.length,
      ledgerPath,
    }
  })
}

function createEmptyCaliberCounts(): Record<ReviewCaliber, number> {
  return {
    cold_blind_hetero: 0,
    chief_editor: 0,
    self_check: 0,
  }
}

function normalizeCaliberFilter(
  caliber?: ReviewCaliber | readonly ReviewCaliber[],
): ReadonlySet<ReviewCaliber> | null {
  if (caliber === undefined) return null
  if (typeof caliber === "string") return new Set([caliber])
  if (caliber.length === 0) return null
  return new Set(caliber)
}

function resolveTimestampSortKey(recordedAt: string): number {
  const parsed = Date.parse(recordedAt)
  return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER
}

function findWeakestDimension(
  dimensions: Readonly<Record<string, number>>,
): { name: string; score: number } | null {
  const pairs = Object.entries(dimensions)
  if (pairs.length === 0) return null
  pairs.sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
  const weakest = pairs[0]
  return { name: weakest[0], score: weakest[1] }
}

function buildPriorityReasons(row: ChapterReviewHeatmapRow): string[] {
  const reasons: string[] = []
  if (row.latestP0Count > 0) reasons.push(`存在 ${row.latestP0Count} 个 P0 阻断问题`)
  if (row.latestOverallScore < 9.0) reasons.push(`综合分 ${row.latestOverallScore} 低于 9.0 标线`)
  if (row.latestMinDimScore < 9.0) {
    const dimLabel = row.weakestDimension ? `（${row.weakestDimension.name}）` : ""
    reasons.push(`短板维度分 ${row.latestMinDimScore}${dimLabel} 低于 9.0`)
  }
  if (row.latestP1Count > 0) reasons.push(`存在 ${row.latestP1Count} 个 P1 问题`)
  if (row.deltaScore < 0) reasons.push(`较基线回落 ${row.deltaScore}`)
  if (reasons.length === 0) reasons.push("按低分排序纳入精修抽检队列")
  return reasons
}

function filterLedgerEntries(
  entries: readonly ReviewLedgerEntry[],
  options: ReviewLedgerHeatmapOptions,
): Array<{ entry: ReviewLedgerEntry; originalIndex: number }> {
  const caliberFilter = normalizeCaliberFilter(options.reviewCaliber)
  const campaignFilter =
    typeof options.campaignId === "string" && options.campaignId.trim()
      ? options.campaignId.trim()
      : null
  const rangeStart =
    typeof options.chapterRange?.start === "number" && Number.isFinite(options.chapterRange.start)
      ? Math.trunc(options.chapterRange.start)
      : null
  const rangeEnd =
    typeof options.chapterRange?.end === "number" && Number.isFinite(options.chapterRange.end)
      ? Math.trunc(options.chapterRange.end)
      : null

  const matched: Array<{ entry: ReviewLedgerEntry; originalIndex: number }> = []
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    if (caliberFilter && !caliberFilter.has(entry.reviewCaliber)) continue
    if (campaignFilter !== null && entry.campaignId !== campaignFilter) continue
    if (rangeStart !== null && entry.chapterNumber < rangeStart) continue
    if (rangeEnd !== null && entry.chapterNumber > rangeEnd) continue
    matched.push({ entry, originalIndex: i })
  }
  return matched
}

function buildChapterRow(
  chapterNumber: number,
  indexedEntries: ReadonlyArray<{ entry: ReviewLedgerEntry; originalIndex: number }>,
  baselineCaliber?: ReviewCaliber,
): ChapterReviewHeatmapRow {
  const sorted = [...indexedEntries].sort((a, b) => {
    const timeDiff =
      resolveTimestampSortKey(a.entry.recordedAt) - resolveTimestampSortKey(b.entry.recordedAt)
    if (timeDiff !== 0) return timeDiff
    return a.originalIndex - b.originalIndex
  })

  const caliberBreakdown = createEmptyCaliberCounts()
  for (const item of sorted) {
    caliberBreakdown[item.entry.reviewCaliber] += 1
  }

  const baselineCandidate = baselineCaliber
    ? sorted.find((item) => item.entry.reviewCaliber === baselineCaliber)?.entry
    : undefined
  const baseline = baselineCandidate ?? sorted[0].entry
  const latest = sorted[sorted.length - 1].entry

  return {
    chapterNumber,
    entryCount: sorted.length,
    baselineEntryId: baseline.entryId,
    baselineCaliber: baseline.reviewCaliber,
    baselineOverallScore: baseline.overallScore,
    baselineMinDimScore: baseline.minDimScore,
    baselineRecordedAt: baseline.recordedAt,
    latestEntryId: latest.entryId,
    latestDraftId: latest.draftId,
    latestCaliber: latest.reviewCaliber,
    latestWriterModelFamily: latest.writerModelFamily,
    latestReviewerModelFamily: latest.reviewerModelFamily,
    latestOverallScore: latest.overallScore,
    latestMinDimScore: latest.minDimScore,
    latestP0Count: latest.p0Count,
    latestP1Count: latest.p1Count,
    latestVerdict: latest.verdict,
    latestRecordedAt: latest.recordedAt,
    ...(latest.campaignId !== undefined ? { latestCampaignId: latest.campaignId } : {}),
    deltaScore: round2(latest.overallScore - baseline.overallScore),
    deltaMinDimScore: round2(latest.minDimScore - baseline.minDimScore),
    latestDimensions: { ...latest.dimensions },
    weakestDimension: findWeakestDimension(latest.dimensions),
    caliberBreakdown,
  }
}

function aggregateDimensions(chapters: readonly ChapterReviewHeatmapRow[]): DimensionHeatmapSummary[] {
  const buckets = new Map<string, { sum: number; min: number; max: number; count: number }>()
  for (const chapter of chapters) {
    for (const [dim, score] of Object.entries(chapter.latestDimensions)) {
      const current = buckets.get(dim)
      if (!current) {
        buckets.set(dim, { sum: score, min: score, max: score, count: 1 })
      } else {
        current.sum += score
        if (score < current.min) current.min = score
        if (score > current.max) current.max = score
        current.count += 1
      }
    }
  }

  const summaries: DimensionHeatmapSummary[] = []
  for (const [dimension, stat] of buckets.entries()) {
    summaries.push({
      dimension,
      averageScore: round2(stat.sum / stat.count),
      minScore: round2(stat.min),
      maxScore: round2(stat.max),
      sampleCount: stat.count,
    })
  }
  summaries.sort((a, b) => a.averageScore - b.averageScore || a.dimension.localeCompare(b.dimension))
  return summaries
}

function buildLowScoreQueue(
  chapters: readonly ChapterReviewHeatmapRow[],
  options: ReviewLedgerHeatmapOptions,
): LowScoreRefinementItem[] {
  const topN =
    typeof options.topN === "number" && Number.isFinite(options.topN) && options.topN >= 1
      ? Math.floor(options.topN)
      : DEFAULT_TOP_N
  const threshold =
    typeof options.lowScoreThreshold === "number" && Number.isFinite(options.lowScoreThreshold)
      ? options.lowScoreThreshold
      : null

  const candidates =
    threshold === null
      ? [...chapters]
      : chapters.filter(
          (row) =>
            row.latestP0Count > 0 ||
            row.latestOverallScore < threshold ||
            row.latestMinDimScore < threshold,
        )

  // 门控优先级：Consistency(P0) 优先于总分/短板分，低分与高 P1 优先精修
  candidates.sort((a, b) => {
    if (b.latestP0Count !== a.latestP0Count) return b.latestP0Count - a.latestP0Count
    if (a.latestOverallScore !== b.latestOverallScore) return a.latestOverallScore - b.latestOverallScore
    if (a.latestMinDimScore !== b.latestMinDimScore) return a.latestMinDimScore - b.latestMinDimScore
    if (b.latestP1Count !== a.latestP1Count) return b.latestP1Count - a.latestP1Count
    return a.chapterNumber - b.chapterNumber
  })

  return candidates.slice(0, topN).map((row, index) => ({
    rank: index + 1,
    chapterNumber: row.chapterNumber,
    latestEntryId: row.latestEntryId,
    latestDraftId: row.latestDraftId,
    reviewCaliber: row.latestCaliber,
    overallScore: row.latestOverallScore,
    minDimScore: row.latestMinDimScore,
    p0Count: row.latestP0Count,
    p1Count: row.latestP1Count,
    deltaScore: row.deltaScore,
    verdict: row.latestVerdict,
    weakestDimension: row.weakestDimension,
    priorityReasons: buildPriorityReasons(row),
  }))
}

function isReviewLedgerStore(
  value: ReviewLedgerStore | readonly ReviewLedgerEntry[],
): value is ReviewLedgerStore {
  return !Array.isArray(value) && "entries" in value && Array.isArray(value.entries)
}

/**
 * 跨口径热力图与重制 Δscore 引擎：
 * - 支持按 `reviewCaliber` / `campaignId` / `chapterRange` 筛选；
 * - 计算每章基线分 vs 重制后最新分之 `deltaScore`、口径分布、各维度均值与全局短板维度；
 * - 一键输出按 `p0Count` / `overallScore` / `minDimScore` 排序的低分 Top-N 精修单。
 */
export function buildReviewLedgerHeatmap(
  storeOrEntries: ReviewLedgerStore | readonly ReviewLedgerEntry[],
  options: ReviewLedgerHeatmapOptions = {},
): ReviewLedgerHeatmapReport {
  const entries: readonly ReviewLedgerEntry[] = isReviewLedgerStore(storeOrEntries)
    ? storeOrEntries.entries
    : storeOrEntries
  const matched = filterLedgerEntries(entries, options)
  const caliberDistribution = createEmptyCaliberCounts()

  const groupedByChapter = new Map<number, Array<{ entry: ReviewLedgerEntry; originalIndex: number }>>()
  for (const item of matched) {
    caliberDistribution[item.entry.reviewCaliber] += 1
    const bucket = groupedByChapter.get(item.entry.chapterNumber)
    if (bucket) {
      bucket.push(item)
    } else {
      groupedByChapter.set(item.entry.chapterNumber, [item])
    }
  }

  const chapters: ChapterReviewHeatmapRow[] = [...groupedByChapter.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([chapterNumber, chapterEntries]) =>
      buildChapterRow(chapterNumber, chapterEntries, options.baselineCaliber),
    )

  if (chapters.length === 0) {
    return {
      totalMatchedEntries: 0,
      chapterCount: 0,
      caliberDistribution,
      latestOverallAverage: null,
      baselineOverallAverage: null,
      averageDeltaScore: null,
      improvedChapters: 0,
      regressedChapters: 0,
      unchangedChapters: 0,
      dimensionAverages: [],
      weakestOverallDimension: null,
      chapters: [],
      lowScoreQueue: [],
    }
  }

  let latestSum = 0
  let baselineSum = 0
  let deltaSum = 0
  let improvedChapters = 0
  let regressedChapters = 0
  let unchangedChapters = 0

  for (const row of chapters) {
    latestSum += row.latestOverallScore
    baselineSum += row.baselineOverallScore
    deltaSum += row.deltaScore
    if (row.deltaScore > 0) improvedChapters += 1
    else if (row.deltaScore < 0) regressedChapters += 1
    else unchangedChapters += 1
  }

  const dimensionAverages = aggregateDimensions(chapters)
  const weakestOverallDimension = dimensionAverages.length > 0 ? dimensionAverages[0] : null
  const lowScoreQueue = buildLowScoreQueue(chapters, options)

  return {
    totalMatchedEntries: matched.length,
    chapterCount: chapters.length,
    caliberDistribution,
    latestOverallAverage: round2(latestSum / chapters.length),
    baselineOverallAverage: round2(baselineSum / chapters.length),
    averageDeltaScore: round2(deltaSum / chapters.length),
    improvedChapters,
    regressedChapters,
    unchangedChapters,
    dimensionAverages,
    weakestOverallDimension,
    chapters,
    lowScoreQueue,
  }
}
