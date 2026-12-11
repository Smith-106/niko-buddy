// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 整书质量门优化（Book Optimization）— 纯叶子 Zod Schema 与枚举单一真源（SSOT）。
 *
 * 严格约束：仅运行时依赖 `zod`，严禁运行时导入任何 `src/lib/novel/*` 模块，
 * 以杜绝 `novel-session-status-validation.ts` 与 `book-optimization/types.ts` 之间产生循环依赖（REV2-034）。
 */

import { z } from "zod"
import type {
  BOOK_OPTIMIZATION_SCHEMA,
  BookOptimizationChapterStatus,
  BookOptimizationIngestStatus,
  BookOptimizationPhase,
} from "./types"

export const BOOK_OPTIMIZATION_SCHEMA_LITERAL: typeof BOOK_OPTIMIZATION_SCHEMA = "book-optimization/1.0"

export const BOOK_OPTIMIZATION_PHASES = [
  "idle",
  "running",
  "paused",
  "completed",
  "failed",
] as const satisfies readonly BookOptimizationPhase[]

export const BOOK_OPTIMIZATION_CHAPTER_STATUSES = [
  "pending",
  "running",
  "passed",
  "ready",
  "manual_review",
  "accepted",
  "rejected",
  "failed",
  "skipped",
] as const satisfies readonly BookOptimizationChapterStatus[]

export const BOOK_OPTIMIZATION_INGEST_STATUSES = [
  "ok",
  "partial",
  "failed",
  "skipped",
] as const satisfies readonly BookOptimizationIngestStatus[]

export const bookOptimizationGateSnapshotSchema = z
  .object({
    p0Passed: z.boolean(),
    p0ErrorCount: z.number().finite().nonnegative(),
    p1Passed: z.boolean(),
    p1ErrorCount: z.number().finite().nonnegative(),
    slopPenalty: z.number().finite().nonnegative(),
    slopPer1k: z.number().finite().nonnegative(),
    slopHitCount: z.number().finite().nonnegative(),
    p2Passed: z.boolean(),
    p2Evaluated: z.boolean(),
    sixDimScores: z.record(z.string(), z.number().finite().optional()).optional(),
    sixDimMedian: z.number().finite().optional(),
    minDimensionScore: z.number().finite().optional(),
    overallPassed: z.boolean(),
    failedReasons: z.array(z.string()),
    weakestDimensions: z.array(z.string()),
  })
  .passthrough()
