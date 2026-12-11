// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/** 整书质量门优化模块聚合导出。 */

export {
  BOOK_OPTIMIZATION_CHAPTER_STATUSES,
  BOOK_OPTIMIZATION_INGEST_STATUSES,
  BOOK_OPTIMIZATION_PHASES,
  BOOK_OPTIMIZATION_SCHEMA_LITERAL,
  bookOptimizationGateSnapshotSchema,
} from "./schema"

export {
  BOOK_OPTIMIZATION_CONCURRENCY_MAX,
  BOOK_OPTIMIZATION_CONCURRENCY_MIN,
  BOOK_OPTIMIZATION_MAX_CHAPTERS_DEFAULT,
  BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP,
  BOOK_OPTIMIZATION_MAX_RETRIES_DEFAULT,
  BOOK_OPTIMIZATION_MAX_RETRIES_HARD_CAP,
  BOOK_OPTIMIZATION_MAX_RETRIES_MIN,
  BOOK_OPTIMIZATION_MIN_DIM_DEFAULT,
  BOOK_OPTIMIZATION_MIN_DIM_MAX,
  BOOK_OPTIMIZATION_MIN_DIM_MIN,
  BOOK_OPTIMIZATION_MIN_GAIN_DEFAULT,
  BOOK_OPTIMIZATION_SCHEMA,
  BOOK_OPTIMIZATION_SLOP_PENALTY_WARN_DEFAULT,
  BOOK_OPTIMIZATION_TARGET_MEDIAN_DEFAULT,
  BOOK_OPTIMIZATION_TARGET_MEDIAN_MAX,
  BOOK_OPTIMIZATION_TARGET_MEDIAN_MIN,
  createBookOptimizationPresetPolicy,
  normalizeBookOptimizationPolicy,
} from "./types"
export type {
  BookOptimizationAcceptResult,
  BookOptimizationChapterScope,
  BookOptimizationChapterState,
  BookOptimizationChapterStatus,
  BookOptimizationDraftArtifact,
  BookOptimizationExecutionOrder,
  BookOptimizationFactLockMode,
  BookOptimizationFailure,
  BookOptimizationFailureAction,
  BookOptimizationGateSnapshot,
  BookOptimizationIngestStatus,
  BookOptimizationPhase,
  BookOptimizationPolicy,
  BookOptimizationPreflightChapterItem,
  BookOptimizationPreflightReport,
  BookOptimizationPreset,
  BookOptimizationProgress,
  BookOptimizationState,
  BookOptimizationSummary,
} from "./types"

export {
  buildOptimizationRevisionBrief,
  compareOptimizationSnapshots,
  computeMechanicalSlopMetrics,
  computeSixDimMedian,
  evaluateChapterAgainstPolicy,
  extractValidSixDimScores,
  selectOptimizationQueue,
} from "./policy-evaluator"
export type {
  BuildRevisionBriefInput,
  EvaluateChapterPolicyInput,
  MechanicalSlopMetrics,
  OptimizationComparisonResult,
  OptimizationQueueSelection,
} from "./policy-evaluator"

export { runBookOptimizationPreflight } from "./preflight"
export type { BookOptimizationPreflightDeps } from "./preflight"

export {
  bookOptimizationDraftPath,
  bookOptimizationDraftsDirPath,
  deleteBookOptimizationDraft,
  listBookOptimizationDrafts,
  loadBookOptimizationDraft,
  saveBookOptimizationDraft,
} from "./drafts"

export {
  createBookOptimizationState,
  deriveRemainingOptimizationQueue,
  loadBookOptimizationState,
  resumeBookOptimizationState,
  saveBookOptimizationState,
} from "./resume"

export {
  acceptBookOptimizationDrafts,
  discardBookOptimizationBatch,
  rejectBookOptimizationDraft,
  runBookOptimization,
} from "./scheduler"
export type {
  AcceptBookOptimizationOptions,
  BookOptimizationDeps,
  BookOptimizationRunOptions,
  ChapterEvaluationContext,
  ChapterEvaluationOutput,
  ChapterRevisionContext,
} from "./scheduler"
