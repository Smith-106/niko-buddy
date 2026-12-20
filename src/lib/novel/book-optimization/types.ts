// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 整书质量门优化（Book Optimization）— 共享类型、预设与边界常量。
 *
 * 契约要点：
 * - 单一内核统一承载双场景：
 *   1) `legacy_polish`：导入旧书后的全书质量抛光与一致性修复；
 *   2) `serial_threshold_repair`：现有连载按自定义分数门槛逐章返修。
 * - 状态真源落 `.novel/status.json` 的 additive 字段 `book_optimization`；
 * - 候选正文与评估证据落 `.novel/book-optimization-drafts/{chapterNumber}.json`（Draft-first）；
 * - 门控优先级固定为 `Consistency(P0) > Anti-AI(P1) > Quality(P2)`，高文学分绝不掩盖 P0 失败。
 */

import type { DeepChapterDecisionGates } from "../chapter/deep-chapter-decision-gates"
import type { SixReviewDimensionKey } from "../review/dimension-review-adapter"
import { SIX_REVIEW_DIMENSION_ORDER } from "../review/dimension-review-adapter"

export const BOOK_OPTIMIZATION_SCHEMA = "book-optimization/1.0" as const

const BOOK_OPTIMIZATION_MAX_CHAPTERS_DEFAULT = 20
export const BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP = 60

const BOOK_OPTIMIZATION_MAX_RETRIES_DEFAULT = 2
const BOOK_OPTIMIZATION_MAX_RETRIES_MIN = 1
export const BOOK_OPTIMIZATION_MAX_RETRIES_HARD_CAP = 3

const BOOK_OPTIMIZATION_CONCURRENCY_MIN = 1
export const BOOK_OPTIMIZATION_CONCURRENCY_MAX = 3

const BOOK_OPTIMIZATION_MIN_GAIN_MIN = 0
const BOOK_OPTIMIZATION_MIN_GAIN_MAX = 2
const BOOK_OPTIMIZATION_MIN_GAIN_DEFAULT = 0.1
const BOOK_OPTIMIZATION_TARGET_MEDIAN_MIN = 6.0
const BOOK_OPTIMIZATION_TARGET_MEDIAN_MAX = 9.5
const BOOK_OPTIMIZATION_TARGET_MEDIAN_DEFAULT = 8.5
const BOOK_OPTIMIZATION_MIN_DIM_MIN = 5.0
const BOOK_OPTIMIZATION_MIN_DIM_MAX = 9.5
const BOOK_OPTIMIZATION_MIN_DIM_DEFAULT = 7.5
const BOOK_OPTIMIZATION_SLOP_PENALTY_MIN = 0
const BOOK_OPTIMIZATION_SLOP_PENALTY_MAX = 10
export const BOOK_OPTIMIZATION_SLOP_PENALTY_WARN_DEFAULT = 5.0
export const BOOK_OPTIMIZATION_EXTRA_INSTRUCTION_MAX_LENGTH = 1200

export type BookOptimizationPreset = "legacy_polish" | "serial_threshold_repair" | "custom"
export type BookOptimizationFactLockMode = "strict" | "consistency_repair"
export type BookOptimizationChapterScope = "all" | "range" | "flagged" | "selected"
export type BookOptimizationExecutionOrder = "serial" | "concurrent"
export type BookOptimizationFailureAction = "mark_manual_review" | "pause_batch"

export interface BookOptimizationPolicy {
  preset: BookOptimizationPreset
  scope: BookOptimizationChapterScope
  startChapter?: number
  endChapter?: number
  selectedChapters?: number[]
  p0: {
    /** P0 一致性硬门：恒为 true（不允许自定义分数覆盖一致性失败）。 */
    requireZeroErrors: true
    /** strict = 严禁改动既有剧情事实；consistency_repair = 仅允许按正史修复前后矛盾并强制串行。 */
    factLockMode: BookOptimizationFactLockMode
  }
  p1: {
    mode: "off" | "warn" | "block"
    /** 可选机械 slopPenalty 上限（0–10，越低越干净）；缺省使用默认基线（5.0）。 */
    maxSlopPenalty?: number
    useDeAiSkill: boolean
  }
  p2: {
    enabled: boolean
    /** 六维中位分门槛（6.0–9.5）。 */
    targetMedianScore: number
    /** 单维最低底线（5.0–9.5，防止高分维掩盖弱维）。 */
    minDimensionScore: number
    /** 可选分维单独门槛。 */
    dimensionFloors?: Partial<Record<SixReviewDimensionKey, number>>
  }
  maxRetriesPerChapter: number
  minGain: number
  maxChaptersPerRun: number
  executionOrder: BookOptimizationExecutionOrder
  concurrency: number
  onGateFailure: BookOptimizationFailureAction
  /** 采纳草稿后是否按章序同步章节记忆与 Canon（先 accept 后 ingest）。 */
  ingestAfterAccept: boolean
  /** 作者自定义补充指令（可选）。 */
  extraInstruction?: string
}

export interface BookOptimizationGateSnapshot {
  p0Passed: boolean
  p0ErrorCount: number
  p1Passed: boolean
  p1ErrorCount: number
  slopPenalty: number
  slopPer1k: number
  slopHitCount: number
  p2Passed: boolean
  p2Evaluated: boolean
  sixDimScores?: Partial<Record<SixReviewDimensionKey, number>>
  sixDimMedian?: number
  minDimensionScore?: number
  overallPassed: boolean
  failedReasons: string[]
  weakestDimensions: SixReviewDimensionKey[]
  decisionGates?: DeepChapterDecisionGates
}

export interface BookOptimizationPreflightChapterItem {
  chapterNumber: number
  filePath: string
  title: string
  wordCount: number
  hasSnapshot: boolean
  bookRulesErrors: number
  bookRulesWarnings: number
  slopPenalty: number
  slopPer1k: number
  slopHitCount: number
  flagged: boolean
  reasons: string[]
}

export interface BookOptimizationPreflightReport {
  projectPath: string
  generatedAt: string
  totalChapters: number
  flaggedChapters: number
  missingSnapshotChapters: number[]
  openKbErrorCount: number
  openKbWarnCount: number
  longformHealthWarnings: string[]
  items: BookOptimizationPreflightChapterItem[]
}

export type BookOptimizationPhase = "idle" | "running" | "paused" | "completed" | "failed"

export type BookOptimizationChapterStatus =
  | "pending"
  | "running"
  | "passed"
  | "ready"
  | "manual_review"
  | "accepted"
  | "rejected"
  | "failed"
  | "skipped"

export type BookOptimizationIngestStatus = "ok" | "partial" | "failed" | "skipped"

export interface BookOptimizationChapterState {
  status: BookOptimizationChapterStatus
  attempts: number
  retriesUsed: number
  before?: BookOptimizationGateSnapshot
  after?: BookOptimizationGateSnapshot
  draftPath?: string
  lastError?: string
  degradedRollbackCount?: number
  preserveMissing?: string[]
  ingestStatus?: BookOptimizationIngestStatus
  ingestMessage?: string
  updatedAt?: string
}

/**
 * status.json 的 `book_optimization` additive 字段形状。
 * queue 存固定顺序；perChapter 为逐章唯一真源；汇总计数一律派生。
 */
export interface BookOptimizationState {
  schemaVersion: typeof BOOK_OPTIMIZATION_SCHEMA
  batchId: string
  phase: BookOptimizationPhase
  policy: BookOptimizationPolicy
  startedAt?: string
  updatedAt: string
  queue: number[]
  perChapter: Record<number, BookOptimizationChapterState>
}

export interface BookOptimizationDraftArtifact {
  schemaVersion: typeof BOOK_OPTIMIZATION_SCHEMA
  batchId: string
  chapterNumber: number
  sourcePath: string
  title: string
  originalContent: string
  candidateContent: string
  before: BookOptimizationGateSnapshot
  after: BookOptimizationGateSnapshot
  retriesUsed: number
  status: "ready" | "manual_review"
  degradedRollbackCount: number
  preserveMissing: string[]
  repairNotes: string[]
  createdAt: string
  updatedAt: string
}

export interface BookOptimizationProgress {
  phase: BookOptimizationPhase
  done: number
  total: number
  passed: number
  ready: number
  manualReview: number
  failed: number
  skipped: number
  current: { chapterNumber: number; status: BookOptimizationChapterStatus; message?: string } | null
  updatedAt: string
}

export interface BookOptimizationFailure {
  chapterNumber: number
  error: string
  attempts: number
  lastAttemptAt: string
}

export interface BookOptimizationSummary {
  schemaVersion: typeof BOOK_OPTIMIZATION_SCHEMA
  batchId: string
  phase: BookOptimizationPhase
  total: number
  passed: number
  ready: number
  manualReview: number
  failed: BookOptimizationFailure[]
  skipped: number
  skippedByBudget: number
  durationMs: number
  startedAt: string
  finishedAt: string
}

export interface BookOptimizationAcceptResult {
  accepted: number
  skipped: number
  conflicts: Array<{ chapterNumber: number; reason: "changed" | "empty" }>
  ingestResults: Array<{
    chapterNumber: number
    status: BookOptimizationIngestStatus
    message?: string
  }>
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  return Math.round(clampNumber(value, min, max, fallback))
}

function normalizePositiveChapter(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  const rounded = Math.floor(value)
  return rounded >= 1 ? rounded : undefined
}

function normalizeDimensionFloors(
  raw: Partial<Record<SixReviewDimensionKey, number>> | undefined,
): Partial<Record<SixReviewDimensionKey, number>> | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const cleaned: Partial<Record<SixReviewDimensionKey, number>> = {}
  let count = 0
  for (const key of SIX_REVIEW_DIMENSION_ORDER) {
    const val = raw[key]
    if (typeof val === "number" && Number.isFinite(val)) {
      cleaned[key] = Math.round(
        clampNumber(val, BOOK_OPTIMIZATION_MIN_DIM_MIN, BOOK_OPTIMIZATION_MIN_DIM_MAX, BOOK_OPTIMIZATION_MIN_DIM_DEFAULT) * 10,
      ) / 10
      count += 1
    }
  }
  return count > 0 ? cleaned : undefined
}

/** 创建两大内置场景的推荐质量门预设。 */
export function createBookOptimizationPresetPolicy(
  preset: "legacy_polish" | "serial_threshold_repair",
): BookOptimizationPolicy {
  if (preset === "legacy_polish") {
    return {
      preset: "legacy_polish",
      scope: "flagged",
      p0: {
        requireZeroErrors: true,
        factLockMode: "consistency_repair",
      },
      p1: {
        mode: "block",
        maxSlopPenalty: BOOK_OPTIMIZATION_SLOP_PENALTY_WARN_DEFAULT,
        useDeAiSkill: true,
      },
      p2: {
        enabled: false,
        targetMedianScore: BOOK_OPTIMIZATION_TARGET_MEDIAN_DEFAULT,
        minDimensionScore: BOOK_OPTIMIZATION_MIN_DIM_DEFAULT,
      },
      maxRetriesPerChapter: BOOK_OPTIMIZATION_MAX_RETRIES_DEFAULT,
      minGain: BOOK_OPTIMIZATION_MIN_GAIN_DEFAULT,
      maxChaptersPerRun: BOOK_OPTIMIZATION_MAX_CHAPTERS_DEFAULT,
      executionOrder: "serial",
      concurrency: 1,
      onGateFailure: "mark_manual_review",
      ingestAfterAccept: true,
    }
  }
  return {
    preset: "serial_threshold_repair",
    scope: "all",
    p0: {
      requireZeroErrors: true,
      factLockMode: "strict",
    },
    p1: {
      mode: "block",
      maxSlopPenalty: BOOK_OPTIMIZATION_SLOP_PENALTY_WARN_DEFAULT,
      useDeAiSkill: true,
    },
    p2: {
      enabled: true,
      targetMedianScore: BOOK_OPTIMIZATION_TARGET_MEDIAN_DEFAULT,
      minDimensionScore: BOOK_OPTIMIZATION_MIN_DIM_DEFAULT,
    },
    maxRetriesPerChapter: BOOK_OPTIMIZATION_MAX_RETRIES_DEFAULT,
    minGain: BOOK_OPTIMIZATION_MIN_GAIN_DEFAULT,
    maxChaptersPerRun: BOOK_OPTIMIZATION_MAX_CHAPTERS_DEFAULT,
    executionOrder: "serial",
    concurrency: 1,
    onGateFailure: "mark_manual_review",
    ingestAfterAccept: true,
  }
}

function normalizePolicyScopeRange(raw?: Partial<BookOptimizationPolicy>) {
  const startChapter = normalizePositiveChapter(raw?.startChapter)
  const endChapter = normalizePositiveChapter(raw?.endChapter)
  const swapped = startChapter !== undefined && endChapter !== undefined && startChapter > endChapter
  const normalizedStart = swapped ? endChapter : startChapter
  const normalizedEnd = swapped ? startChapter : endChapter
  const selectedChapters = Array.isArray(raw?.selectedChapters)
    ? [...new Set(raw.selectedChapters.map(normalizePositiveChapter).filter((n): n is number => n !== undefined))].sort(
        (a, b) => a - b,
      )
    : undefined
  return {
    ...(normalizedStart !== undefined ? { startChapter: normalizedStart } : {}),
    ...(normalizedEnd !== undefined ? { endChapter: normalizedEnd } : {}),
    ...(selectedChapters && selectedChapters.length > 0 ? { selectedChapters } : {}),
  }
}

function normalizePolicyGates(
  raw: Partial<BookOptimizationPolicy> | undefined,
  base: BookOptimizationPolicy,
) {
  const factLockMode: BookOptimizationFactLockMode =
    raw?.p0?.factLockMode === "consistency_repair" || raw?.p0?.factLockMode === "strict"
      ? raw.p0.factLockMode
      : base.p0.factLockMode
  const p1Mode: "off" | "warn" | "block" =
    raw?.p1?.mode === "off" || raw?.p1?.mode === "warn" || raw?.p1?.mode === "block"
      ? raw.p1.mode
      : base.p1.mode
  const maxSlopPenalty = raw?.p1?.maxSlopPenalty !== undefined
    ? Math.round(
        clampNumber(
          raw.p1.maxSlopPenalty,
          BOOK_OPTIMIZATION_SLOP_PENALTY_MIN,
          BOOK_OPTIMIZATION_SLOP_PENALTY_MAX,
          BOOK_OPTIMIZATION_SLOP_PENALTY_WARN_DEFAULT,
        ) * 10,
      ) / 10
    : base.p1.maxSlopPenalty
  const p2Enabled = typeof raw?.p2?.enabled === "boolean" ? raw.p2.enabled : base.p2.enabled
  const targetMedianScore = Math.round(
    clampNumber(
      raw?.p2?.targetMedianScore,
      BOOK_OPTIMIZATION_TARGET_MEDIAN_MIN,
      BOOK_OPTIMIZATION_TARGET_MEDIAN_MAX,
      base.p2.targetMedianScore,
    ) * 10,
  ) / 10
  const minDimensionScore = Math.round(
    clampNumber(
      raw?.p2?.minDimensionScore,
      BOOK_OPTIMIZATION_MIN_DIM_MIN,
      Math.min(BOOK_OPTIMIZATION_MIN_DIM_MAX, targetMedianScore),
      Math.min(base.p2.minDimensionScore, targetMedianScore),
    ) * 10,
  ) / 10
  const dimensionFloors = normalizeDimensionFloors(raw?.p2?.dimensionFloors)
  return {
    factLockMode,
    p0: { requireZeroErrors: true as const, factLockMode },
    p1: {
      mode: p1Mode,
      ...(maxSlopPenalty !== undefined ? { maxSlopPenalty } : {}),
      useDeAiSkill: raw?.p1?.useDeAiSkill ?? base.p1.useDeAiSkill,
    },
    p2: {
      enabled: p2Enabled,
      targetMedianScore,
      minDimensionScore,
      ...(dimensionFloors ? { dimensionFloors } : {}),
    },
  }
}

/**
 * 归一化并夹紧策略配置：
 * - P0 `requireZeroErrors` 恒定锁定为 `true`；
 * - `consistency_repair` 模式强制走 `executionOrder: "serial"` 与 `concurrency: 1`，避免跨章修复竞态；
 * - 章数上限、返修轮次、分数区间一律按安全边界夹紧。
 */
export function normalizeBookOptimizationPolicy(
  raw?: Partial<BookOptimizationPolicy>,
): BookOptimizationPolicy {
  const basePreset: "legacy_polish" | "serial_threshold_repair" =
    raw?.preset === "legacy_polish" ? "legacy_polish" : "serial_threshold_repair"
  const base = createBookOptimizationPresetPolicy(basePreset)
  const preset: BookOptimizationPreset =
    raw?.preset === "legacy_polish" || raw?.preset === "serial_threshold_repair" || raw?.preset === "custom"
      ? raw.preset
      : base.preset
  const scope: BookOptimizationChapterScope =
    raw?.scope === "all" || raw?.scope === "range" || raw?.scope === "flagged" || raw?.scope === "selected"
      ? raw.scope
      : base.scope
  const { factLockMode, p0, p1, p2 } = normalizePolicyGates(raw, base)
  const rawOrder: BookOptimizationExecutionOrder =
    raw?.executionOrder === "concurrent" || raw?.executionOrder === "serial"
      ? raw.executionOrder
      : base.executionOrder
  // 一致性修复模式强制串行，保证前章修订摘要可顺序注入后章上下文。
  const executionOrder: BookOptimizationExecutionOrder =
    factLockMode === "consistency_repair" ? "serial" : rawOrder
  const concurrency =
    executionOrder === "serial"
      ? 1
      : clampInteger(raw?.concurrency, BOOK_OPTIMIZATION_CONCURRENCY_MIN, BOOK_OPTIMIZATION_CONCURRENCY_MAX, 2)
  const extraInstruction =
    typeof raw?.extraInstruction === "string" && raw.extraInstruction.trim()
      ? raw.extraInstruction.trim().slice(0, BOOK_OPTIMIZATION_EXTRA_INSTRUCTION_MAX_LENGTH)
      : undefined
  return {
    preset,
    scope,
    ...normalizePolicyScopeRange(raw),
    p0,
    p1,
    p2,
    maxRetriesPerChapter: clampInteger(
      raw?.maxRetriesPerChapter,
      BOOK_OPTIMIZATION_MAX_RETRIES_MIN,
      BOOK_OPTIMIZATION_MAX_RETRIES_HARD_CAP,
      base.maxRetriesPerChapter,
    ),
    minGain:
      Math.round(
        clampNumber(raw?.minGain, BOOK_OPTIMIZATION_MIN_GAIN_MIN, BOOK_OPTIMIZATION_MIN_GAIN_MAX, base.minGain) * 100,
      ) / 100,
    maxChaptersPerRun: clampInteger(
      raw?.maxChaptersPerRun,
      1,
      BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP,
      base.maxChaptersPerRun,
    ),
    executionOrder,
    concurrency,
    onGateFailure:
      raw?.onGateFailure === "pause_batch" || raw?.onGateFailure === "mark_manual_review"
        ? raw.onGateFailure
        : base.onGateFailure,
    ingestAfterAccept: typeof raw?.ingestAfterAccept === "boolean" ? raw.ingestAfterAccept : base.ingestAfterAccept,
    ...(extraInstruction ? { extraInstruction } : {}),
  }
}

/**
 * 归一化批次章节队列：过滤非正整数、按首次出现顺序去重，并受硬顶上限截断。
 */
export function normalizeBookOptimizationQueue(
  queue: readonly number[] | undefined,
  maxChapters: number = BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP,
): number[] {
  if (!Array.isArray(queue) || queue.length === 0) return []
  const cap = clampInteger(
    maxChapters,
    1,
    BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP,
    BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP,
  )
  const seen = new Set<number>()
  const normalized: number[] = []
  for (const chapterNumber of queue) {
    if (typeof chapterNumber !== "number" || !Number.isInteger(chapterNumber) || chapterNumber < 1) {
      continue
    }
    if (seen.has(chapterNumber)) continue
    seen.add(chapterNumber)
    normalized.push(chapterNumber)
    if (normalized.length >= cap) break
  }
  return normalized
}
