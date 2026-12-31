// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/chapter 领域公开子入口（显式具名导出，禁止通配符重导出）。
 */

export { parseOutlineToChapters, unpackOutlineToChapterFiles } from "../planning/outline-chapter-unpack"
export type { UnpackedOutlineChapter, UnpackOutlineOptions, UnpackOutlineResult } from "../planning/outline-chapter-unpack"
export { backupChapterFile } from "./chapter-backup"
export { cleanGeneratedChapterContentForSave, cleanGeneratedChapterContentWithTitle } from "./chapter-content-cleanup"
export type { CleanedChapterContent } from "./chapter-content-cleanup"
export { normalizeChapterEditFile } from "./chapter-edit-file"
export { CHAPTER_IMPORT_EXTENSIONS, collectChapterImportCandidatesFromFolder, extractEpubTextFromBytes, extractPlainTextFromHtml, importChapterFiles, importWholeTxtNovel, previewWholeTxtChapters, runImportedChapterMemoryExtraction } from "./chapter-import"
export type { ChapterImportCandidate, ImportedChapter, ImportedChapterMemoryProgress, ImportedChapterMemoryResult, WholeTxtChapterImportOptions, WholeTxtChapterImportResult, WholeTxtPreviewResult } from "./chapter-import"
export { commitPreparedChapterIngest, deleteChapterSnapshots, emitTruthFoldDriftAlarm, ingestChapter, listSnapshotHistory, listSnapshots, loadSnapshot, prepareChapterIngest, restoreSnapshotHistory, sampleTruthFoldDrift, syncSnapshotToMemory } from "./chapter-ingest"
export type { ChapterSnapshot, IngestChapterOptions, IngestResult, SnapshotHistoryEntry, PreparedChapterIngest, SyncProjectionFailureDetail, ValidationWarning } from "./chapter-ingest"
export { verifyRebuildOutcome } from "./rebuild"
export type { RebuildSnapshotOutcome, VerifiedRebuildReceipt } from "./rebuild"
export { isChapterPage, isFinalChapter, normalizeChapterStatus, parseChapterMeta, updateChapterStatus } from "./chapter-meta"
export type { ChapterStatus, OutlineType } from "./chapter-meta"
export { chapterMarkdownHasBody, decideChapterSaveStrategy, detectGeneratedTargetChapterNumber } from "./chapter-save-strategy"
export type { ChapterSaveStrategy } from "./chapter-save-strategy"
export { extractH1Headings, isBareChapterLabel, isRichChapterTitle, normalizeChapterDocument, parseChapterOrdinal, readFrontmatterTitle, resolveChapterTitle } from "./chapter-typography"
export type { NormalizeChapterOptions, NormalizeChapterResult } from "./chapter-typography"
export { DRAFT_FILENAME_SUFFIX, DRAFT_FILENAME_SUFFIXES, detectLastGeneratedChapterNumber, extractChapterNumber, findChapterFileByNumber, flattenMdFiles, getNextChapterNumber, invalidateChapterCache, isDraftChapterFile, parseChineseInteger, readSelectedChapterNumberForFile, resolveTargetChapterNumberForChat } from "./chapter-utils"
export type { ResolveTargetChapterNumberForChatInput } from "./chapter-utils"
export { appendChapterWorkspaceSnapshot } from "./chapter-workspace"
export { DEFAULT_DEEP_CHAPTER_DEPS, runDeepChapterGeneration } from "./deep-chapter-generation"
export type { DeepChapterDecisionGateKey, DeepChapterGateVerdict, DeepChapterDecisionGates, DeepChapterGenerationCallbacks, DeepChapterGenerationDeps, DeepChapterGenerationInput, DeepChapterGenerationResult, DeepChapterGenerationResumeCheckpoint } from "./deep-chapter-generation"
export type { TrackL9DimensionDebt, TrackL9LiftReport, TrackL9LiftRoundTrace, TrackL9LiftStoppedReason, TrackL9Snapshot } from "./deep-chapter-l9-lifter"
export { resolveChapterLengthSpec } from "./deep-chapter-prompts"
export type { ChapterLengthSpec } from "./deep-chapter-prompts"
export { acceptChapterDraft, acceptChapterDraftWithLifecycle, archiveStaleChapterDrafts, beginDraftConfirmation, cancelDraftConfirmation, discardChapterDraft, draftNeedsGateReview, externalDraftTargetKey, formalChapterPathForDraft, getDraftGateStatus, isExplicitManualSource, listChapterDrafts, markChapterDraftSaved, markChapterDraftSaving, readChapterDraftById, readDraftChapterNumber, recordDraftAdoptionGate, recoverInterruptedDrafts, resolveChapterDraftAdoptionTarget, writeDraft } from "./draft-manager"
export type { ArchiveStaleDraftsOptions, ArchiveStaleDraftsReport, DraftManagerDeps, InterruptedDraftRecoveryReport } from "./draft-manager"
export { appendStaleDraftArchiveAuditLog, classifyStaleChapterDrafts } from "./stale-draft-archive"
export type { ArchiveStaleDraftAuditRecord, ClassifyStaleDraftsOptions, StaleDraftArchiveReason, StaleDraftClassificationItem, StaleDraftClassificationResult } from "./stale-draft-archive"
export { commitAcceptedDeepChapterDraft, buildManagedChapterDocument, finalizeAcceptedChapter, readManagedChapterForWrite } from "./formal-writeback"
export type { CommitAcceptedDeepChapterDraftInput, FinalizeAcceptedChapterInput } from "./formal-writeback"
export { mapDecisionGateToRunStatus, recordChapterGateEvidence, buildChapterGateRunEvents, readLatestGateRunGroup } from "./deep-chapter-gate-evidence"
export type { ChapterGateEvidenceDeps, ChapterGateEvidenceInput, ChapterGateEvidenceResult, GateRunEvidenceGroup, GateRunEvidenceRow } from "./deep-chapter-gate-evidence"
export { evaluateChapterGates, UNASSESSED_DIMENSION_AI_REVIEW, UNASSESSED_DIMENSION_CHAPTER_CONTRACT } from "./chapter-gate-evaluation"
export type { EvaluateChapterGatesInput, EvaluateChapterGatesResult } from "./chapter-gate-evaluation"
export { buildDecisionGates, decideDraftAdoptionGate, emptyDecisionGates } from "./deep-chapter-decision-gates"
export type { DeepChapterDecisionGate } from "./deep-chapter-decision-gates"
export { resolveReviewChapterMaxChars } from "./chapter-window"
export { backfillLegacyFactsAndPromotions, backfillLegacyPromotionIndexModes, sanitizeAndSupersedeLegacyFacts } from "./chapter-ingest-commit"
export type { IngestSourceBinding } from "./chapter-ingest-commit"
export { EMOTION_CB_THRESHOLD } from "./deep-chapter-runtime-support"
export {
  MAP_REDUCE_CHAR_THRESHOLD,
  MAP_REDUCE_CHUNK_TARGET_CHARS,
  MAP_REDUCE_MAX_CONCURRENCY,
  isTruncatedFinishReason,
  mergeChunkSnapshotsDeterministic,
  runBoundedConcurrency,
  splitLongChapterForMapReduce,
} from "./chapter-ingest-mapreduce"
export type { ChapterMapChunk } from "./chapter-ingest-mapreduce"
export { rebuildFromCommittedSnapshotStaged } from "./chapter-ingest-fold-registry"
export { applyCharacterStateChangesToStore } from "./chapter-ingest-store-apply"
export {
  CANONICAL_PROJECTION_DOMAINS,
  PROJECTION_TO_DOMAIN_MAP,
  getProjectionDomain,
  summarizeProjectionLedgerByDomain,
} from "../projection-status-ledger"
export type {
  CanonicalProjectionDomain,
  ProjectionCategoryId,
  ProjectionDomainStatus,
  ProjectionDomainSummary,
  ProjectionStatusLedger,
} from "../projection-status-ledger"
export { retryFailedProjections } from "./projection-retry"
export type {
  RetryFailedProjectionItem,
  RetryFailedProjectionsDeps,
  RetryFailedProjectionsOptions,
  RetryFailedProjectionsResult,
} from "./projection-retry"
export {
  buildL9DebtTargetedDirective,
  computeSixDimL9Snapshot,
  detectL9StructuralSignals,
  evaluateL9CandidateAcceptance,
} from "./deep-chapter-l9-lifter-helpers"
export type { L9StructuralDiagnosis } from "./deep-chapter-l9-lifter-helpers"
export {
  ChapterBudgetTracker,
  DEFAULT_CHAPTER_BUDGET_LIMITS,
  STAGE6_RESERVED_CALLS,
  estimateChapterGenerationBudget,
  resolveAdaptiveChapterBudgetLimits,
} from "./chapter-budget-guard"
export type {
  ChapterBudgetCallUsage,
  ChapterBudgetEstimate,
  ChapterBudgetEstimateParams,
  ChapterBudgetEstimateStage,
  ChapterBudgetLimits,
  ChapterBudgetSummary,
} from "./chapter-budget-guard"
export {
  HOT_FIX_PATCH_PROTOCOL_DIRECTIVE,
  applyHotFixParagraphPatches,
  parseHotFixParagraphPatches,
} from "./hot-fix-paragraph-patch"
export type {
  ParagraphPatchApplyResult,
  ParagraphPatchOp,
} from "./hot-fix-paragraph-patch"
export {
  acceptAllReadyDraftsSequentially,
  selectOrderedReadyDrafts,
} from "./batch-accept-ready-drafts"
export type {
  BatchAcceptItemResult,
  BatchAcceptProgressEvent,
  BatchAcceptReadyDraftsInput,
  BatchAcceptSummary,
} from "./batch-accept-ready-drafts"
export {
  DEFAULT_INGEST_OUTPUT_RETENTION_CHAPTERS,
  DEFAULT_SNAPSHOT_HISTORY_KEEP_OLD,
  DEFAULT_SNAPSHOT_HISTORY_KEEP_RECENT,
  DEFAULT_SNAPSHOT_HISTORY_OLD_CHAPTER_DISTANCE,
  pruneChapterIngestOutputs,
  pruneSnapshotHistory,
} from "./chapter-ingest-snapshot-io"
export type {
  PruneChapterIngestOutputsOptions,
  PruneChapterIngestOutputsResult,
  PruneSnapshotHistoryOptions,
  PruneSnapshotHistoryResult,
  SaveChapterIngestOutputOptions,
} from "./chapter-ingest-snapshot-io"
export {
  listPostAcceptProposals,
  resolvePostAcceptProposals,
} from "./accept-draft-with-ingest"
export type {
  PostAcceptProposalEntry,
  PostAcceptProposalListResult,
  PostAcceptProposalSummary,
  ResolvePostAcceptProposalsInput,
  ResolvePostAcceptProposalsResult,
} from "./accept-draft-with-ingest"
export {
  applyReplanDraftToOutline,
  loadPendingReplanProposals,
} from "./accept-draft-training-rules"
export type {
  ApplyReplanDraftToOutlineInput,
  ApplyReplanDraftToOutlineResult,
  PendingReplanProposalView,
} from "./accept-draft-training-rules"
export {
  runManualDraftStage6Polish,
} from "./deep-chapter-stage6-polish"
export type {
  ManualDraftStage6PolishParams,
  ManualDraftStage6PolishResult,
} from "./deep-chapter-stage6-polish"
export {
  formatRefactorImpactSummary,
  loadProjectRefactorScanInput,
  planChapterRefactor,
  scanChapterReferenceImpacts,
} from "./chapter-refactor-planner"
export type {
  ChapterRefactorImpactSummary,
  ChapterRefactorOperation,
  ChapterRefactorPlan,
  ChapterRefactorScanInput,
  ChapterReferenceMatch,
  ChapterRemapAction,
  ChapterRemapEntry,
  ChapterRemapTable,
  ChapterTextDocument,
  ImpactStoreDomain,
  ProjectRefactorScanLoadResult,
  RefactorDomainId,
  SnapshotFileRef,
  StoreImpactItem,
} from "./chapter-refactor-planner"
export {
  assembleCherryPickedDraft,
  buildDraftLineageTree,
  commitCherryPickAsPendingDraft,
  splitDraftIntoParagraphs,
} from "./draft-cherry-pick"
export type {
  CherryPickAssemblyResult,
  CherryPickSelection,
  CommitCherryPickDeps,
  CommitCherryPickInput,
  CommitCherryPickResult,
  DraftLineageNode,
  DraftLineageTreeResult,
  DraftParagraphSegment,
} from "./draft-cherry-pick"
export { extractTimelineModeFromFrontmatter } from "./chapter-snapshot-normalize"
export type { SnapshotTimelineMode } from "./chapter-ingest-types"
export { auditBookChapterTitles, auditChapterTitle } from "./chapter-title-audit"
export type {
  BookChapterTitleAuditReport,
  ChapterTitleAuditInput,
  ChapterTitleAuditOptions,
  ChapterTitleAuditResult,
} from "./chapter-title-audit"
export { applyChapterTitleSync, previewChapterTitleSync } from "./chapter-title-sync"
export type {
  ApplyChapterTitleSyncInput,
  ChapterTitleSyncApplyResult,
  ChapterTitleSyncPreviewResult,
  PreviewChapterTitleSyncInput,
} from "./chapter-title-sync"
