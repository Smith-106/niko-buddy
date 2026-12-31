// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * story-branch-sandbox.ts — 本地 CoW A/B 多分支剧情沙盒与安全合流引擎（Issue #132.1）。
 *
 * 物理隔离与数据安全边界：
 *   1. 分支正文与元数据严格限定于 `.novel/branches/<sanitized-id>/{meta.json,chapter.md}`，
 *      本模块为 `.novel/branches/<id>/meta.json` 唯一写入者，绝不触碰 `.novel/status.json`；
 *   2. 创建/列举/对比/预览/归档全程零写正式 `QM/` 章节目录；
 *   3. 合流（`promoteStoryBranchWithCas`）强制校验 `confirmed === true` 与 SHA-256
 *      `baseSnapshotHash` CAS 乐观锁，基底失配立即 fail-closed 阻断且零写盘；
 *   4. 丢弃（`archiveStoryBranch`）仅写入 `status: "archived"`，严禁物理删除分支目录或文件；
 *   5. 确定性 A/B PK 对比复用 `pacing-blueprint` 与 `thrill-quantifier` 纯函数，
 *      零外联、零 LLM、零新增 MCP 工具、零静态导入 `src/lib/novel/canon/**`。
 */

import {
  createDirectory,
  fileExists,
  listDirectory,
  readFile,
  writeFileAtomic,
} from "@/commands/fs"
import { computeMyersDiff, type DiffChange } from "@/lib/myers-diff"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, todayStamp, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"
import type { BeatModel } from "../craft/beat-model"
import type { BeatHit } from "../craft/canon-craft-fields"
import {
  quantifyThrill,
  type ThrillQuantifierConfig,
  type ThrillQuantifierResult,
} from "../craft/thrill-quantifier"
import { withProjectLock } from "../novel-locks"
import { computeCheckpointDigest } from "../pipeline/checkpoint-digest"
import {
  createEmptyPacingBlueprintStore,
  evaluatePacingCadence,
  type ChapterDeltaTelemetry,
  type ChapterPacingTone,
  type PacingBlueprintStore,
  type PacingCadenceReport,
  type PacingDeltaDimension,
  type PacingFuseId,
  type PacingTrafficLight,
} from "../planning/pacing-blueprint"

const BRANCH_SCHEMA_VERSION = 1 as const
const BRANCH_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/
const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i
const ILLEGAL_PATH_CHARS_RE = /[<>:"|?*]/
const TRAILING_DOT_OR_SPACE_RE = /[. ]$/
const ALLOWED_CHAPTER_DIR_PREFIXES = ["qm/chapters/", "wiki/chapters/", "chapters/"] as const

export type StoryBranchStatus = "active" | "promoted" | "archived"

export interface StoryBranchPromotedStatusPayload {
  projectPath: string
  formalChapterPath: string
  chapterNumber: number
  branchId: string
  branchName: string
  finalChapterContent: string
}

export interface StoryBranchFsDeps {
  readFile: (path: string) => Promise<string>
  writeFileAtomic: (path: string, contents: string) => Promise<void>
  fileExists: (path: string) => Promise<boolean>
  createDirectory: (path: string) => Promise<void>
  listDirectory: (path: string, options?: { maxDepth?: number }) => Promise<FileNode[]>
  syncPromotedStatus?: (payload: StoryBranchPromotedStatusPayload) => Promise<void>
}

const DEFAULT_FS_DEPS: StoryBranchFsDeps = {
  readFile,
  writeFileAtomic,
  fileExists,
  createDirectory,
  listDirectory,
}

export interface StoryBranchMeta {
  schemaVersion: 1
  id: string
  name: string
  chapterNumber: number
  sourceChapterPath: string
  baseSnapshotHash: string
  contentHash: string
  status: StoryBranchStatus
  notes?: string
  pacingTelemetry?: Partial<ChapterDeltaTelemetry>
  beatHits?: BeatHit[]
  createdAt: string
  updatedAt: string
  promotedAt?: string
  promotedHash?: string
  needsReingest?: boolean
  archivedAt?: string
  archiveReason?: string
}

export interface StoryBranchRecord {
  meta: StoryBranchMeta
  content: string
  metaPath: string
  contentPath: string
}

export interface CreateStoryBranchInput {
  projectPath: string
  branchId?: string
  name: string
  sourceChapterPath: string
  chapterNumber?: number
  branchContent?: string
  notes?: string
  pacingTelemetry?: Partial<ChapterDeltaTelemetry>
  beatHits?: BeatHit[]
  now?: string
  deps?: Partial<StoryBranchFsDeps>
}

export interface ListStoryBranchesOptions {
  includeArchived?: boolean
  chapterNumber?: number
  deps?: Partial<StoryBranchFsDeps>
}

export interface CompareStoryBranchesOptions {
  blueprint?: PacingBlueprintStore
  thrillConfig?: Partial<ThrillQuantifierConfig>
}

export interface StoryBranchPkMetrics {
  branchId: string
  branchName: string
  charCount: number
  paragraphCount: number
  dialogueRatio: number
  pacingStatus: PacingTrafficLight
  trippedFuseCount: number
  trippedFuseIds: PacingFuseId[]
  pacingReport: PacingCadenceReport
  thrillHitCount: number
  thrillMean: number
  thrillPeak: number
  thrillTotalWeighted: number
  closedPayoffRatio: number
  thrillResult: ThrillQuantifierResult
  compositeScore: number
}

export interface StoryBranchComparisonDeltas {
  charCountDelta: number
  thrillMeanDelta: number
  thrillPeakDelta: number
  trippedFuseDelta: number
  compositeScoreDelta: number
}

export interface StoryBranchComparisonResult {
  left: StoryBranchPkMetrics
  right: StoryBranchPkMetrics
  deltas: StoryBranchComparisonDeltas
  winner: "left" | "right" | "tie"
}

export interface PreviewBranchPromoteDiffInput {
  projectPath: string
  branchId: string
  deps?: Partial<StoryBranchFsDeps>
}

export interface BranchPromoteDiffPreview {
  branchId: string
  branchName: string
  targetChapterPath: string
  baseSnapshotHash: string
  currentFormalHash: string
  casMatch: boolean
  branchStatus: StoryBranchStatus
  canPromote: boolean
  changes: DiffChange[]
  addedLines: number
  removedLines: number
  unchangedLines: number
  hasChanges: boolean
  formalContent: string
  branchContent: string
}

export type PromoteStoryBranchCode =
  | "promoted"
  | "confirmation_required"
  | "cas_mismatch"
  | "archived_branch"
  | "already_promoted"
  | "invalid_branch"
  | "target_missing"

export interface PromoteStoryBranchInput {
  projectPath: string
  branchId: string
  confirmed: boolean
  expectedBaseSnapshotHash?: string
  now?: string
  deps?: Partial<StoryBranchFsDeps>
}

export interface PromoteStoryBranchResult {
  ok: boolean
  code: PromoteStoryBranchCode
  branchId: string
  chapterNumber?: number
  targetChapterPath?: string
  baseSnapshotHash?: string
  currentFormalHash?: string
  promotedHash?: string
  needsReingest?: boolean
  reason?: string
}

export interface ArchiveStoryBranchInput {
  projectPath: string
  branchId: string
  reason?: string
  now?: string
  deps?: Partial<StoryBranchFsDeps>
}

function resolveDeps(overrides?: Partial<StoryBranchFsDeps>): StoryBranchFsDeps {
  return overrides ? { ...DEFAULT_FS_DEPS, ...overrides } : DEFAULT_FS_DEPS
}

function projectRoot(projectPath: string): string {
  const normalized = normalizePath(projectPath).trim().replace(/\/+$/, "")
  if (!normalized) {
    throw new Error("Invalid projectPath: must be non-empty")
  }
  return normalized
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

function assertValidBranchId(rawId: string): string {
  const trimmed = rawId.trim()
  if (
    !trimmed ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    hasControlChars(trimmed) ||
    ILLEGAL_PATH_CHARS_RE.test(trimmed) ||
    TRAILING_DOT_OR_SPACE_RE.test(trimmed) ||
    WINDOWS_RESERVED_DEVICE_RE.test(trimmed) ||
    !BRANCH_ID_PATTERN.test(trimmed)
  ) {
    throw new Error(`Invalid story branch id: ${JSON.stringify(rawId)}`)
  }
  return trimmed
}

function generateSafeBranchId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
  const suffix = Math.random().toString(36).slice(2, 8)
  const stamp = todayStamp().replace(/-/g, "")
  const base = slug ? `${slug}-${stamp}-${suffix}` : `branch-${stamp}-${suffix}`
  return assertValidBranchId(base)
}

function sanitizeRelativeChapterPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed || hasControlChars(trimmed)) {
    throw new Error("Invalid sourceChapterPath: must be a non-empty relative path")
  }
  const unified = trimmed.replace(/\\/g, "/")
  if (unified.startsWith("/") || /^[A-Za-z]:/.test(unified)) {
    throw new Error(`Absolute chapter path is forbidden: ${rawPath}`)
  }
  const segments = unified.split("/")
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error(`Path traversal is forbidden in chapter path: ${rawPath}`)
    }
    if (seg.startsWith(".")) {
      throw new Error(`Hidden path segment is forbidden in chapter path: ${rawPath}`)
    }
    if (
      ILLEGAL_PATH_CHARS_RE.test(seg) ||
      TRAILING_DOT_OR_SPACE_RE.test(seg) ||
      WINDOWS_RESERVED_DEVICE_RE.test(seg)
    ) {
      throw new Error(`Unsafe path segment is forbidden in chapter path: ${rawPath}`)
    }
  }
  const lastSegment = segments[segments.length - 1] ?? ""
  if (!/\.md$/i.test(lastSegment)) {
    throw new Error(`Chapter path must end with .md extension: ${rawPath}`)
  }
  const joined = segments.join("/")
  const lowerJoined = joined.toLowerCase()
  const inAllowedDir = ALLOWED_CHAPTER_DIR_PREFIXES.some(
    (prefix) => lowerJoined.startsWith(prefix) && joined.length > prefix.length,
  )
  if (!inAllowedDir) {
    throw new Error(
      `Chapter path outside allowed chapter directories (QM/chapters/, wiki/chapters/, chapters/) is forbidden: ${rawPath}`,
    )
  }
  return joined
}

function branchesRootDir(projectPath: string): string {
  return `${projectRoot(projectPath)}/.novel/branches`
}

function branchDirPath(projectPath: string, branchId: string): string {
  const safeId = assertValidBranchId(branchId)
  return `${projectRoot(projectPath)}/.novel/branches/${safeId}`
}

function branchMetaPath(projectPath: string, branchId: string): string {
  const safeId = assertValidBranchId(branchId)
  return `${projectRoot(projectPath)}/.novel/branches/${safeId}/meta.json`
}

function branchContentPath(projectPath: string, branchId: string): string {
  const safeId = assertValidBranchId(branchId)
  return `${projectRoot(projectPath)}/.novel/branches/${safeId}/chapter.md`
}

function resolveFormalChapterPath(projectPath: string, sourceChapterPath: string): string {
  const safeRel = sanitizeRelativeChapterPath(sourceChapterPath)
  return `${projectRoot(projectPath)}/${safeRel}`
}

function inferChapterNumberFromPath(relPath: string, explicit?: number): number {
  if (typeof explicit === "number" && Number.isInteger(explicit) && explicit > 0) {
    return explicit
  }
  const match = /(?:chapter|ch|第)[-_\s]*0*(\d+)/i.exec(relPath)
  if (match) {
    const parsed = Number.parseInt(match[1], 10)
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed
  }
  return 1
}

function isValidBranchStatus(value: unknown): value is StoryBranchStatus {
  return value === "active" || value === "promoted" || value === "archived"
}

function isValidSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_PATTERN.test(value)
}

function isValidBranchMetaFields(obj: Record<string, unknown>, expectedId: string): boolean {
  if (obj.schemaVersion !== BRANCH_SCHEMA_VERSION) return false
  if (obj.id !== expectedId) return false
  if (typeof obj.name !== "string" || !obj.name.trim()) return false
  if (typeof obj.sourceChapterPath !== "string") return false
  if (!isValidSha256Hex(obj.baseSnapshotHash) || !isValidSha256Hex(obj.contentHash)) return false
  return isValidBranchStatus(obj.status)
}

function parseBranchMeta(raw: string, expectedId: string): StoryBranchMeta | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    const obj = parsed as Record<string, unknown>
    if (!isValidBranchMetaFields(obj, expectedId)) return null
    sanitizeRelativeChapterPath(obj.sourceChapterPath as string)
    const rawChapter = obj.chapterNumber
    const chapterNumber =
      typeof rawChapter === "number" && Number.isInteger(rawChapter) && rawChapter > 0
        ? rawChapter
        : 1
    return {
      ...(obj as unknown as StoryBranchMeta),
      chapterNumber,
    }
  } catch (err) {
    console.warn("[StoryBranchSandbox] Failed to parse branch meta.json:", toErrorMessage(err))
    return null
  }
}

async function ensureDir(fsDeps: StoryBranchFsDeps, dirPath: string): Promise<void> {
  if (!(await fsDeps.fileExists(dirPath))) {
    await fsDeps.createDirectory(dirPath)
  }
}

async function loadSingleBranch(
  projectPath: string,
  branchId: string,
  fsDeps: StoryBranchFsDeps,
): Promise<StoryBranchRecord | null> {
  const safeId = assertValidBranchId(branchId)
  const metaPath = branchMetaPath(projectPath, safeId)
  const contentPath = branchContentPath(projectPath, safeId)
  if (!(await fsDeps.fileExists(metaPath))) return null
  try {
    const rawMeta = await fsDeps.readFile(metaPath)
    const meta = parseBranchMeta(rawMeta, safeId)
    if (!meta) return null
    const content = (await fsDeps.fileExists(contentPath))
      ? await fsDeps.readFile(contentPath)
      : ""
    return { meta, content, metaPath, contentPath }
  } catch (err) {
    console.warn("[StoryBranchSandbox] Failed to load branch record:", toErrorMessage(err))
    return null
  }
}

function lockKey(projectPath: string): string {
  return `story-branch:${projectRoot(projectPath)}`
}

/**
 * 创建本地 CoW 剧情分支（物理隔离于 `.novel/branches/<id>/`，零修改正式章与 `.novel/status.json`）。
 */
export async function createStoryBranch(
  input: CreateStoryBranchInput,
): Promise<StoryBranchRecord> {
  const fsDeps = resolveDeps(input.deps)
  const root = projectRoot(input.projectPath)
  const trimmedName = input.name.trim()
  if (!trimmedName) {
    throw new Error("Branch name must be non-empty")
  }
  const safeRelSource = sanitizeRelativeChapterPath(input.sourceChapterPath)
  const formalPath = `${root}/${safeRelSource}`
  const safeId = input.branchId !== undefined
    ? assertValidBranchId(input.branchId)
    : generateSafeBranchId(trimmedName)

  return withProjectLock(lockKey(root), async () => {
    if (!(await fsDeps.fileExists(formalPath))) {
      throw new Error(`Source formal chapter does not exist: ${safeRelSource}`)
    }
    const metaPath = branchMetaPath(root, safeId)
    if (await fsDeps.fileExists(metaPath)) {
      throw new Error(`Story branch already exists: ${safeId}`)
    }

    const formalContent = await fsDeps.readFile(formalPath)
    const branchContent = input.branchContent ?? formalContent
    const baseSnapshotHash = await computeCheckpointDigest(formalContent)
    const contentHash = await computeCheckpointDigest(branchContent)
    const timestamp = input.now?.trim() || new Date().toISOString()

    const meta: StoryBranchMeta = {
      schemaVersion: BRANCH_SCHEMA_VERSION,
      id: safeId,
      name: trimmedName,
      chapterNumber: inferChapterNumberFromPath(safeRelSource, input.chapterNumber),
      sourceChapterPath: safeRelSource,
      baseSnapshotHash,
      contentHash,
      status: "active",
      ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
      ...(input.pacingTelemetry ? { pacingTelemetry: input.pacingTelemetry } : {}),
      ...(input.beatHits ? { beatHits: input.beatHits } : {}),
      createdAt: timestamp,
      updatedAt: timestamp,
    }

    await ensureDir(fsDeps, branchesRootDir(root))
    await ensureDir(fsDeps, branchDirPath(root, safeId))
    const contentPath = branchContentPath(root, safeId)
    await fsDeps.writeFileAtomic(contentPath, branchContent)
    await fsDeps.writeFileAtomic(metaPath, JSON.stringify(meta, null, 2))
    return { meta, content: branchContent, metaPath, contentPath }
  })
}

/**
 * 列举 `.novel/branches/` 下所有合法分支记录（按 `createdAt` 降序、再按 `id` 升序稳定排序）。
 */
export async function listStoryBranches(
  projectPath: string,
  options?: ListStoryBranchesOptions,
): Promise<StoryBranchRecord[]> {
  const fsDeps = resolveDeps(options?.deps)
  const root = projectRoot(projectPath)
  const rootDir = branchesRootDir(root)
  if (!(await fsDeps.fileExists(rootDir))) return []

  let entries: FileNode[]
  try {
    entries = await fsDeps.listDirectory(rootDir, { maxDepth: 1 })
  } catch (err) {
    if (isFileNotFoundError(err)) return []
    console.warn("[StoryBranchSandbox] Failed to list branches directory:", toErrorMessage(err))
    throw err
  }

  const includeArchived = options?.includeArchived ?? true
  const records: StoryBranchRecord[] = []
  for (const entry of entries) {
    if (!entry.is_dir || !BRANCH_ID_PATTERN.test(entry.name)) continue
    const record = await loadSingleBranch(root, entry.name, fsDeps)
    if (!record) continue
    if (!includeArchived && record.meta.status === "archived") continue
    if (options?.chapterNumber !== undefined && record.meta.chapterNumber !== options.chapterNumber) {
      continue
    }
    records.push(record)
  }

  return records.sort((a, b) => {
    const timeCmp = b.meta.createdAt.localeCompare(a.meta.createdAt)
    return timeCmp !== 0 ? timeCmp : a.meta.id.localeCompare(b.meta.id)
  })
}

// ============================================================================
// 确定性 A/B PK 对比（纯算术，复用 pacing-blueprint + thrill-quantifier）
// ============================================================================

const CLIMAX_CUE_RE = /(决战|爆发|突破|斩杀|绝杀|真相|反转|逆转|震撼|collapse|climax|strike|reveal|breakthrough|duel|surge)/i
const CONFLICT_CUE_RE = /(交锋|冷笑|拔剑|出手|袭击|逼近|围杀|危机|质问|冲突|clash|ambush|sword|threat|confront|battle)/i
const PAYOFF_CUE_RE = /(终于|到手|功成|破局|兑现|获胜|胜负已分|领悟|晋升|victory|secured|resolved|claimed|ascended|triumph)/i
const SUPPRESS_CUE_RE = /(屈辱|隐忍|沉默|无奈|惨败|压制|逃亡|憋屈|被迫|humiliat|retreat|trapped|helpless|suppressed)/i
const DIALOGUE_LINE_RE = /["“”「」『』]/

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals
  return Math.round(value * factor) / factor
}

function extractParagraphs(content: string): string[] {
  return content
    .replace(/\r\n/g, "\n")
    .split(/\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
}

function deriveDeterministicBeatHits(content: string): BeatHit[] {
  const paragraphs = extractParagraphs(content)
  if (paragraphs.length === 0) return []
  const hits: BeatHit[] = []
  const denom = Math.max(1, paragraphs.length - 1)

  for (let i = 0; i < paragraphs.length; i += 1) {
    const para = paragraphs[i]!
    const ratio = roundTo(paragraphs.length === 1 ? 0.5 : i / denom, 4)
    const isPayoff = PAYOFF_CUE_RE.test(para)
    const isClimax = CLIMAX_CUE_RE.test(para)
    const isConflict = CONFLICT_CUE_RE.test(para)
    const hasExclaim = /[！!]/.test(para)

    if (!isPayoff && !isClimax && !isConflict && !hasExclaim) continue

    const beatType = isClimax
      ? (ratio >= 0.72 ? "finale" : "midpoint")
      : isPayoff
        ? "break_into_three"
        : isConflict
          ? "bad_guys_close_in"
          : "catalyst"
    const baseIntensity = isClimax ? 0.9 : isPayoff ? 0.8 : isConflict ? 0.7 : 0.55
    hits.push({
      beat_type: beatType,
      intensity: baseIntensity,
      position_ratio: ratio,
      arc_id: null,
      closure_state: isPayoff ? "closed" : "open",
    })
  }

  return hits
}

function deriveDeterministicTelemetry(
  record: StoryBranchRecord,
  paragraphs: readonly string[],
  charCount: number,
  hits: readonly BeatHit[],
): ChapterDeltaTelemetry {
  const joined = paragraphs.join("\n")
  const hasClimax = CLIMAX_CUE_RE.test(joined)
  const hasPayoff = PAYOFF_CUE_RE.test(joined)
  const hasConflict = CONFLICT_CUE_RE.test(joined)
  const hasSuppress = SUPPRESS_CUE_RE.test(joined)

  const inferredTone: ChapterPacingTone = hasClimax
    ? "climax"
    : hasPayoff
      ? "release"
      : hasSuppress && !hasConflict
        ? "suppress"
        : "neutral"

  const inferredDeltas: PacingDeltaDimension[] = []
  if (hasPayoff) inferredDeltas.push("trump_card")
  if (hasClimax) inferredDeltas.push("cultivation")
  if (hasConflict) inferredDeltas.push("crisis")
  if (inferredDeltas.length === 0 && hits.length > 0) inferredDeltas.push("foreshadow")

  const override = record.meta.pacingTelemetry
  return {
    chapterNumber: record.meta.chapterNumber,
    wordCount: override?.wordCount ?? Math.max(1, charCount),
    tone: override?.tone ?? inferredTone,
    hasActionFight: override?.hasActionFight ?? (hasConflict || hasClimax),
    isBossEncounter: override?.isBossEncounter ?? false,
    deltaDimensions: override?.deltaDimensions ?? inferredDeltas,
  }
}

function computeBranchPkMetrics(
  record: StoryBranchRecord,
  options?: CompareStoryBranchesOptions,
): StoryBranchPkMetrics {
  const paragraphs = extractParagraphs(record.content)
  const charCount = record.content.replace(/\s+/g, "").length
  const dialogueCount = paragraphs.filter((p) => DIALOGUE_LINE_RE.test(p)).length
  const dialogueRatio = paragraphs.length > 0 ? roundTo(dialogueCount / paragraphs.length, 4) : 0

  const hits = record.meta.beatHits && record.meta.beatHits.length > 0
    ? record.meta.beatHits
    : deriveDeterministicBeatHits(record.content)
  const beatModel: BeatModel = {
    narrativeMode: "snyder_commercial",
    beats: [],
    hits,
  }
  const thrillResult = quantifyThrill(beatModel, options?.thrillConfig)
  const curve = thrillResult.tensionCurve
  const thrillMean = curve.length > 0
    ? roundTo(curve.reduce((sum, s) => sum + s.smoothed, 0) / curve.length, 4)
    : 0
  const thrillPeak = curve.length > 0
    ? roundTo(Math.max(...curve.map((s) => s.smoothed)), 4)
    : 0
  const thrillTotalWeighted = roundTo(
    thrillResult.hits.reduce((sum, h) => sum + h.weightedIntensity, 0),
    4,
  )
  const closedCount = thrillResult.hits.filter((h) => h.closureState === "closed").length
  const closedPayoffRatio = thrillResult.hits.length > 0
    ? roundTo(closedCount / thrillResult.hits.length, 4)
    : 0

  const telemetry = deriveDeterministicTelemetry(record, paragraphs, charCount, hits)
  const baseBlueprint = options?.blueprint ?? createEmptyPacingBlueprintStore()
  const mergedBlueprint: PacingBlueprintStore = {
    ...baseBlueprint,
    chapterTelemetry: {
      ...baseBlueprint.chapterTelemetry,
      [String(record.meta.chapterNumber)]: telemetry,
    },
  }
  const pacingReport = evaluatePacingCadence({
    chapterNumber: record.meta.chapterNumber,
    blueprint: mergedBlueprint,
    observedChapterWordCounts: charCount > 0 ? { [record.meta.chapterNumber]: charCount } : undefined,
  })

  const pacingScore = pacingReport.status === "green"
    ? 40
    : pacingReport.status === "yellow"
      ? Math.max(15, 30 - pacingReport.trippedFuses.length * 5)
      : Math.max(0, 15 - pacingReport.trippedFuses.length * 5)
  const thrillScore = Math.min(35, thrillMean * 30 + thrillPeak * 10)
  const closureScore = Math.min(15, closedPayoffRatio * 15)
  const lengthScore = charCount >= 500 && charCount <= 8000
    ? 10
    : charCount > 0
      ? Math.min(10, (Math.min(charCount, 500) / 500) * 8)
      : 0
  const compositeScore = roundTo(
    Math.min(100, Math.max(0, pacingScore + thrillScore + closureScore + lengthScore)),
    2,
  )

  return {
    branchId: record.meta.id,
    branchName: record.meta.name,
    charCount,
    paragraphCount: paragraphs.length,
    dialogueRatio,
    pacingStatus: pacingReport.status,
    trippedFuseCount: pacingReport.trippedFuses.length,
    trippedFuseIds: pacingReport.trippedFuses.map((f) => f.id),
    pacingReport,
    thrillHitCount: thrillResult.hits.length,
    thrillMean,
    thrillPeak,
    thrillTotalWeighted,
    closedPayoffRatio,
    thrillResult,
    compositeScore,
  }
}

/**
 * 确定性 A/B 分支 PK 对比：纯函数复用 `evaluatePacingCadence` 与 `quantifyThrill`，
 * 零网络、零 LLM、同输入恒定输出。
 */
export function compareStoryBranches(
  leftBranch: StoryBranchRecord,
  rightBranch: StoryBranchRecord,
  options?: CompareStoryBranchesOptions,
): StoryBranchComparisonResult {
  const left = computeBranchPkMetrics(leftBranch, options)
  const right = computeBranchPkMetrics(rightBranch, options)
  const compositeScoreDelta = roundTo(left.compositeScore - right.compositeScore, 2)
  const deltas: StoryBranchComparisonDeltas = {
    charCountDelta: left.charCount - right.charCount,
    thrillMeanDelta: roundTo(left.thrillMean - right.thrillMean, 4),
    thrillPeakDelta: roundTo(left.thrillPeak - right.thrillPeak, 4),
    trippedFuseDelta: left.trippedFuseCount - right.trippedFuseCount,
    compositeScoreDelta,
  }
  const winner = Math.abs(compositeScoreDelta) < 0.01
    ? "tie"
    : compositeScoreDelta > 0
      ? "left"
      : "right"

  return { left, right, deltas, winner }
}

// ============================================================================
// 合流前 Diff 预览、CAS 安全合流与非破坏性归档
// ============================================================================

function summarizeDiffCounts(changes: readonly DiffChange[]): {
  addedLines: number
  removedLines: number
  unchangedLines: number
  hasChanges: boolean
} {
  let addedLines = 0
  let removedLines = 0
  let unchangedLines = 0
  for (const change of changes) {
    const count = change.text.length === 0 ? 0 : change.text.split("\n").length
    if (change.type === "insert") addedLines += count
    else if (change.type === "delete") removedLines += count
    else unchangedLines += count
  }
  return {
    addedLines,
    removedLines,
    unchangedLines,
    hasChanges: addedLines > 0 || removedLines > 0,
  }
}

/**
 * 预览分支合流至正式章节的 Myers Diff 及基底 SHA-256 CAS 校验状态（只读，零写盘）。
 */
export async function previewBranchPromoteDiff(
  input: PreviewBranchPromoteDiffInput,
): Promise<BranchPromoteDiffPreview> {
  const fsDeps = resolveDeps(input.deps)
  const root = projectRoot(input.projectPath)
  const safeId = assertValidBranchId(input.branchId)
  const record = await loadSingleBranch(root, safeId, fsDeps)
  if (!record) {
    throw new Error(`Story branch not found: ${safeId}`)
  }
  const formalPath = resolveFormalChapterPath(root, record.meta.sourceChapterPath)
  if (!(await fsDeps.fileExists(formalPath))) {
    throw new Error(`Target formal chapter does not exist: ${record.meta.sourceChapterPath}`)
  }

  const formalContent = await fsDeps.readFile(formalPath)
  const currentFormalHash = await computeCheckpointDigest(formalContent)
  const casMatch = currentFormalHash === record.meta.baseSnapshotHash
  const normalizedFormal = formalContent.replace(/\r\n/g, "\n")
  const normalizedBranch = record.content.replace(/\r\n/g, "\n")
  const changes = normalizedFormal === normalizedBranch
    ? (normalizedFormal.length > 0 ? [{ type: "equal" as const, text: normalizedFormal }] : [])
    : computeMyersDiff(normalizedFormal, normalizedBranch)
  const counts = summarizeDiffCounts(changes)

  return {
    branchId: record.meta.id,
    branchName: record.meta.name,
    targetChapterPath: record.meta.sourceChapterPath,
    baseSnapshotHash: record.meta.baseSnapshotHash,
    currentFormalHash,
    casMatch,
    branchStatus: record.meta.status,
    canPromote: casMatch && record.meta.status === "active",
    changes,
    ...counts,
    formalContent,
    branchContent: record.content,
  }
}

async function syncAfterStoryBranchPromote(params: {
  readonly root: string
  readonly safeId: string
  readonly statusPayload: StoryBranchPromotedStatusPayload
  readonly deps?: Partial<StoryBranchFsDeps>
}): Promise<void> {
  const { root, safeId, statusPayload, deps } = params

  // #209-2：合流落盘释放文件锁后立即失效前序章不变量热缓存，避免后续章节审查命中旧正文
  try {
    const { clearPriorChapterInvariantCache } = await import("@/lib/mcp/mechanical-gate-helpers")
    clearPriorChapterInvariantCache(root)
  } catch (cacheError) {
    console.warn(
      "[StoryBranchSandbox] Failed to clear prior chapter invariant cache:",
      toErrorMessage(cacheError),
    )
  }

  // #209-2：同步正式章状态与 FTS 索引（non-fatal，绝不回滚已落盘正文）
  if (deps?.syncPromotedStatus) {
    try {
      await deps.syncPromotedStatus(statusPayload)
    } catch (syncError) {
      console.warn(
        "[StoryBranchSandbox] Failed to sync promoted branch status:",
        toErrorMessage(syncError),
      )
    }
  } else if (!deps) {
    try {
      const [{ markExternalDraftAcceptedInStatus }, { syncWikiFtsAfterWrite }] = await Promise.all([
        import("../novel-session-status"),
        import("@/lib/wiki-fts-sync"),
      ])
      await markExternalDraftAcceptedInStatus({
        projectPath: root,
        draftId: `branch:${safeId}`,
        formalChapterPath: statusPayload.formalChapterPath,
        chapterNumber: statusPayload.chapterNumber,
        chapterName: statusPayload.branchName,
        finalChapterContent: statusPayload.finalChapterContent,
      })
      await syncWikiFtsAfterWrite(root, [statusPayload.formalChapterPath])
    } catch (syncError) {
      console.warn(
        "[StoryBranchSandbox] Failed to sync status/FTS after branch promote:",
        toErrorMessage(syncError),
      )
    }
  }
}

function validateBranchStatusForPromote(
  record: StoryBranchRecord | null,
  safeId: string,
): PromoteStoryBranchResult | null {
  if (!record) {
    return {
      ok: false,
      code: "invalid_branch",
      branchId: safeId,
      reason: `Story branch not found: ${safeId}`,
    }
  }
  if (record.meta.status === "archived") {
    return {
      ok: false,
      code: "archived_branch",
      branchId: safeId,
      targetChapterPath: record.meta.sourceChapterPath,
      baseSnapshotHash: record.meta.baseSnapshotHash,
      reason: "Archived story branch cannot be promoted.",
    }
  }
  if (record.meta.status !== "active") {
    return {
      ok: false,
      code: "already_promoted",
      branchId: safeId,
      targetChapterPath: record.meta.sourceChapterPath,
      baseSnapshotHash: record.meta.baseSnapshotHash,
      reason: `Story branch is already ${record.meta.status} and cannot be promoted again.`,
    }
  }
  return null
}

/**
 * 带 SHA-256 CAS 基底校验与显式确认标记的安全合流：
 *   - 未传入 `confirmed: true` 立即 fail-closed 阻断（零写盘）；
 *   - 分支不存在或已归档立即 fail-closed 阻断（零写盘）；
 *   - 正式章当前内容 SHA-256 与 `baseSnapshotHash`（及可选 `expectedBaseSnapshotHash`）失配
 *     立即 fail-closed 阻断（零写盘），保持主干原样；
 *   - 校验通过后原子覆写正式章并更新分支 `meta.json` 状态为 `"promoted"`，绝不触碰 `.novel/status.json`。
 */
export async function promoteStoryBranchWithCas(
  input: PromoteStoryBranchInput,
): Promise<PromoteStoryBranchResult> {
  const fsDeps = resolveDeps(input.deps)
  const root = projectRoot(input.projectPath)
  const safeId = assertValidBranchId(input.branchId)

  if (input.confirmed !== true) {
    return {
      ok: false,
      code: "confirmation_required",
      branchId: safeId,
      reason: "Explicit user confirmation (confirmed: true) is required before promoting a branch.",
    }
  }

  const lockedOutcome = await withProjectLock(lockKey(root), async () => {
    const record = await loadSingleBranch(root, safeId, fsDeps)
    const statusFailure = validateBranchStatusForPromote(record, safeId)
    if (statusFailure || !record) {
      return { result: statusFailure!, statusPayload: null }
    }
    const formalPath = resolveFormalChapterPath(root, record.meta.sourceChapterPath)
    if (!(await fsDeps.fileExists(formalPath))) {
      return {
        result: {
          ok: false as const,
          code: "target_missing" as const,
          branchId: safeId,
          targetChapterPath: record.meta.sourceChapterPath,
          baseSnapshotHash: record.meta.baseSnapshotHash,
          reason: `Target formal chapter does not exist: ${record.meta.sourceChapterPath}`,
        },
        statusPayload: null,
      }
    }

    const currentFormalContent = await fsDeps.readFile(formalPath)
    const currentFormalHash = await computeCheckpointDigest(currentFormalContent)
    const expectedMismatch =
      input.expectedBaseSnapshotHash !== undefined &&
      input.expectedBaseSnapshotHash !== record.meta.baseSnapshotHash
    if (expectedMismatch || currentFormalHash !== record.meta.baseSnapshotHash) {
      return {
        result: {
          ok: false as const,
          code: "cas_mismatch" as const,
          branchId: safeId,
          targetChapterPath: record.meta.sourceChapterPath,
          baseSnapshotHash: record.meta.baseSnapshotHash,
          currentFormalHash,
          reason: "Formal chapter content changed since branch fork; CAS hash verification blocked promotion.",
        },
        statusPayload: null,
      }
    }

    const promotedHash = await computeCheckpointDigest(record.content)
    const timestamp = input.now?.trim() || new Date().toISOString()
    await fsDeps.writeFileAtomic(formalPath, record.content)

    const updatedMeta: StoryBranchMeta = {
      ...record.meta,
      status: "promoted",
      contentHash: promotedHash,
      promotedAt: timestamp,
      promotedHash,
      needsReingest: true,
      updatedAt: timestamp,
    }
    const metaPath = branchMetaPath(root, safeId)
    await fsDeps.writeFileAtomic(metaPath, JSON.stringify(updatedMeta, null, 2))

    const statusPayload: StoryBranchPromotedStatusPayload = {
      projectPath: root,
      formalChapterPath: formalPath,
      chapterNumber: record.meta.chapterNumber,
      branchId: safeId,
      branchName: record.meta.name,
      finalChapterContent: record.content,
    }
    return {
      result: {
        ok: true as const,
        code: "promoted" as const,
        branchId: safeId,
        chapterNumber: record.meta.chapterNumber,
        targetChapterPath: record.meta.sourceChapterPath,
        baseSnapshotHash: record.meta.baseSnapshotHash,
        currentFormalHash,
        promotedHash,
        needsReingest: true,
      },
      statusPayload,
    }
  })

  if (!lockedOutcome.result.ok || !lockedOutcome.statusPayload) {
    return lockedOutcome.result
  }

  await syncAfterStoryBranchPromote({
    root,
    safeId,
    statusPayload: lockedOutcome.statusPayload,
    deps: input.deps,
  })

  return lockedOutcome.result
}

/**
 * 归档（软丢弃）剧情分支：仅将 `.novel/branches/<id>/meta.json` 置为 `status: "archived"`，
 * 严禁物理删除任何分支正文或元数据文件。
 */
export async function archiveStoryBranch(
  input: ArchiveStoryBranchInput,
): Promise<StoryBranchRecord> {
  const fsDeps = resolveDeps(input.deps)
  const root = projectRoot(input.projectPath)
  const safeId = assertValidBranchId(input.branchId)

  return withProjectLock(lockKey(root), async () => {
    const record = await loadSingleBranch(root, safeId, fsDeps)
    if (!record) {
      throw new Error(`Story branch not found: ${safeId}`)
    }
    const timestamp = input.now?.trim() || new Date().toISOString()
    const updatedMeta: StoryBranchMeta = {
      ...record.meta,
      status: "archived",
      archivedAt: timestamp,
      updatedAt: timestamp,
      ...(input.reason?.trim() ? { archiveReason: input.reason.trim() } : {}),
    }
    const metaPath = branchMetaPath(root, safeId)
    await fsDeps.writeFileAtomic(metaPath, JSON.stringify(updatedMeta, null, 2))
    return {
      ...record,
      meta: updatedMeta,
    }
  })
}
