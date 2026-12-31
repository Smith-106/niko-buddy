// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/memory 领域公开子入口（显式具名导出，禁止通配符重导出）。
 */

export {
  deleteNovelSourceMemory,
  previewDeleteNovelSourceMemory,
} from "./delete-source-memory"
export type { DeleteNovelSourceMemoryPreview } from "./delete-source-memory"
export { runFactCheck } from "./fact-snapshot"
export type { FactCheckReport, FactCheckResult } from "./fact-snapshot"
export {
  APPROACHING_PAYOFF_WINDOW,
  DEFAULT_ADVANCED_STALE,
  DEFAULT_DENSITY_LIMIT,
  DEFAULT_PLANTED_STALE,
  HORIZON_STALE_DEFAULTS,
  analyzeForeshadowingDebt,
  auditResolvedForeshadowingQuality,
  buildUpcomingForeshadowingCalendar,
  classifyForeshadowingDebtItem,
  resolveForeshadowingWatermark,
} from "../planning/foreshadowing-debt"
export type {
  ForeshadowingActiveDebtLevel,
  ForeshadowingCalendarBucket,
  ForeshadowingDebtItem,
  ForeshadowingDebtLevel,
  ForeshadowingDebtOptions,
  ForeshadowingDebtReport,
  ForeshadowingItemDebtClassification,
  HorizonStaleThresholds,
  ResolvedChapterEvidenceSnapshot,
  ResolvedForeshadowingQualityGrade,
  ResolvedForeshadowingQualityItem,
  ResolvedForeshadowingQualityOptions,
  ResolvedForeshadowingQualityReport,
  ResolvedForeshadowingQualityWarningCode,
  UpcomingForeshadowingCalendarEntry,
  UpcomingForeshadowingCalendarReport,
} from "../planning/foreshadowing-debt"
export { applyBulkDeleteAndAbandon, applyCleanupIssue, cleanupIssueKey, ruleBasedCleanupIssues, toForeshadowingSummary } from "../planning/foreshadowing-cleanup"
export type { CleanupApplyAction, CleanupIssue, ForeshadowingSummary } from "../planning/foreshadowing-cleanup"
export { ABANDONABLE_STATUSES, FORESHADOWING_HORIZONS, createEmptyForeshadowingStore, getActiveForeshadowings, getForeshadowingWatermark, loadForeshadowingTracker, markAbandoned, sanitizeForeshadowingItem, saveForeshadowingTracker } from "../planning/foreshadowing-tracker"
export type { Foreshadowing, ForeshadowingHorizon, ForeshadowingStore, ForeshadowingStatus } from "../planning/foreshadowing-tracker"
export { NOVEL_NODE_TYPE_LABELS, NOVEL_RELATION_LABELS, narrativeEventsToGraphNodes, narrativeEventsToGraphEdges } from "../graph-adapter"
export { goldenCoverageOf, goldenKbShadowCases, runKbShadowArmsIfConsented } from "../canon/kb-shadow-wiring"
export { buildStructuredMemoryDocuments } from "./memory-rebuild"
export type { BuildStructuredMemoryOptions, FoldConflictDocumentEntry, StructuredMemoryDocuments } from "./memory-rebuild"
export {
  TIMELINE_IMPORTANCE_LEVELS,
  deleteTimelineEntry,
  formatTimelineFileForContext,
  getTimelineEvents,
  loadTimeline,
  saveTimelineCalendar,
  upsertTimelineEntry,
} from "../planning/timeline"
export type {
  StoryCalendarAnchor,
  StoryCalendarConfig,
  TimelineEntry,
  TimelineEventImportance,
  TimelineFile,
} from "../planning/timeline"
export { PROJECTION_STATUS_FILE, SNAPSHOT_DIR, STATUS_FILE, TIMELINE_PAGE_SIZE, hasNextPage, listSnapshotChain, nextOffset, previewSnapshotPoint, restoreSnapshotAtomic, restoreSucceeded } from "../time-machine/timeline-client"
export type { CanonVerifyOutcome, FieldDiff, RestoreOutcome, SnapshotChain, SnapshotDiff, SnapshotMeta, StateDiff } from "../time-machine/timeline-client"
export { TRUTH_SURFACE_FILES, changedWorldStates, diffTotals, formatBytes, formatFieldDiff, isEmptyDiff, touchesTruthSurface, truncateValue } from "../time-machine/snapshot-diff"
export type { DiffTotals } from "../time-machine/snapshot-diff"
export { buildEvidenceSnapshot } from "./evidence-snapshot"
export type { EvidenceGateCard, EvidenceSnapshot } from "./evidence-snapshot"
export {
  BATCH_EXTRACT_BUDGET_DEFAULT,
  BATCH_EXTRACT_BUDGET_MAX,
  DEFAULT_BATCH_EXTRACT_SCOPE,
  DEFAULT_BATCH_FORCE,
  DEFAULT_BATCH_SKIP_EXISTING,
  CorruptBatchDraftArtifactError,
  acceptBatchDraft,
  applyBatchExtractBudget,
  applyDesktopBatchExtractBudget,
  assertUniqueFinalChapterSource,
  buildBatchBudgetLedger,
  cancelBatchExtractQueue,
  completeBatchChapter,
  createBatchExtractQueue,
  failBatchChapter,
  finishBatchExtractQueue,
  loadBatchDraftArtifact,
  quarantineBatchDraftArtifact,
  recordBatchAcceptIssue,
  resolveBatchExtractScope,
  saveBatchDraftArtifact,
  scanFinalChapterBackfill,
  startBatchChapter,
} from "./snapshot-scanner"
export type {
  BatchAcceptOutcome,
  BatchBudgetLedger,
  BatchExtractBudgetPlan,
  BatchExtractDraft,
  BatchExtractQueueState,
  BatchExtractScopeMode,
  BatchExtractScopeOptions,
  BatchExtractScopeSelection,
  SnapshotScanResult,
} from "./snapshot-scanner"
export { compactPromotionRecords, pruneTerminalPromotionRecords, replayPromotionRetryQueue, resolveNextPromotionRevision, writePromotionsStore } from "./promotion-bridge"
export type { CompactPromotionRecordsOptions, CompactPromotionRecordsResult, PromotionIndexMode, PromotionRecord, PromotionRetryEntry, PromotionRetryReplayReport } from "./promotion-bridge"
export { detectAntigravityMemoryMode, buildInteractiveIngestPrompt, prepareInteractiveChapterSnapshot, commitInteractiveChapterSnapshot } from "./antigravity-hybrid-ingest"
export type { AntigravityMemoryMode, AntigravityMemoryModeReasonCode, AntigravityMemoryModeInfo, BuildInteractiveIngestPromptOptions, PreparedInteractiveChapterSnapshot, PrepareInteractiveSnapshotErrorCode, PrepareInteractiveSnapshotResult, CommitInteractiveSnapshotOptions, CommitInteractiveSnapshotMemoryStatus, CommitInteractiveSnapshotResult } from "./antigravity-hybrid-ingest"
export { buildSessionContextSummary, selectContextHistoryMessages, isSessionSummaryFresh, normalizeSessionContextSummary } from "./session-summary"
export type { SessionContextSummary } from "./session-summary-types"
export { DEFAULT_REFERENCE_LIMIT, DEFAULT_WEKNORA_PACK_ID, MAX_REFERENCE_LIMIT, inspectReferencePack, searchReferencePack } from "./reference-pack-reader"
export type { ReferencePackHit, ReferencePackHitRaw, ReferencePackInspectResult, ReferencePackSearchIpcResponse, ReferencePackSearchOutput, SearchReferencePackOptions } from "./reference-pack-reader"
export { assertNoTechLeak } from "../canon/kb-routing-pure"
export {
  createEmptyResourceLedgerStore,
  loadResourceLedger,
  reconcileResourceLedgerAcrossChapters,
  resourceLedgerToContextText,
  saveResourceLedger,
} from "./resource-ledger"
export type {
  ChapterResourceDraftInput,
  ResourceChapterBalanceSnapshot,
  ResourceEntry,
  ResourceLedgerReconcileInput,
  ResourceLedgerReconcileResult,
  ResourceLedgerStore,
  ResourceTransfer,
} from "./resource-ledger"
export {
  mergeResourceEntriesByCanonicalKey,
  normalizeResourceCanonicalKey,
  pruneResourceLedgerFutureAfterChapter,
  sliceResourceLedgerAsOf,
  upsertResourceEntryWithCanonicalKey,
} from "./resource-ledger-slice"
export type {
  ResourceLedgerSliceResult,
  UpsertCanonicalResourceInput,
} from "./resource-ledger-slice"
export type { NumericFactCheckOptions, ResourceBalanceDiscrepancy, ResourceFlowEvent } from "../canon/numeric-fact-checker"
export {
  applyDeterministicConsolidation,
  clearConsolidatedObservationsCache,
  resolveCharacterAliasAlignment,
} from "./temporal-memory"
export type {
  AliasAlignmentDecision,
  ConsolidationFactRecord,
  DeterministicConsolidationOptions,
  DeterministicConsolidationOutcome,
  EntityAliasAlignmentInput,
  MemoryConsolidationProposal,
  SemanticConsolidationAction,
} from "./memory-consolidation-policy"
export {
  DOMAIN_STORE_CONTAINER_FILES,
  buildDomainContainerLiveBatch,
  findDomainSliceSpecByLegacyFile,
} from "../domain-store-containers"
export {
  RebuildBlockedByPendingWritebackError,
  assertNoPendingWritebackForRebuild,
  collectPendingWritebackReasons,
  computeSnapshotChapterDigest,
  rebuildStagingDirPath,
  rebuildStagingManifestPath,
  runStagedMemoryRebuild,
} from "./memory-rebuild-staging"
export type {
  StagedChapterDigest,
  StagedMemoryRebuildDeps,
  StagedMemoryRebuildOptions,
  StagedRebuildManifest,
  StagedRebuildPayloadCache,
  StagedRebuildResult,
} from "./memory-rebuild-staging"
export {
  applyEntityRenameBundle,
  buildEntityRenamePreview,
  topologicalSortSettingItems,
} from "./entity-rename-propagation"
export type {
  ApplyEntityRenameOptions,
  ApplyEntityRenameResult,
  BuildEntityRenamePreviewInput,
  EntityRenamePreviewBundle,
  FileRenamePreview,
  RenameFileTarget,
  RenameHunkPreview,
  RenameTargetFileKind,
  SettingEntityCategory,
  SettingIncrementItem,
  SettingTopoSortResult,
} from "./entity-rename-propagation"
export { compactSourceTaintLedger, evaluateSourceLivenessForPendingAndApplied } from "./source-taint-tracker"
export type {
  CompactSourceTaintLedgerOptions,
  CompactSourceTaintLedgerResult,
  SourceBoundChangeRecord,
  SourceLivenessDecision,
  SourceLivenessKind,
} from "./source-taint-tracker"
export { generateCommunitySummaries } from "./community-summary"
export {
  DEFAULT_LEDGER_RETAIN_LATEST_CHAPTERS,
  appendProjectionAuditEntry,
  compactProjectionStatusLedger,
  emptyLedger,
  foldCompletedLedgerChapters,
  loadProjectionStatusLedger,
  mergeProjectionLedgerDelta,
  recordProjectionStatus,
  saveProjectionStatusLedger,
} from "../projection-status-ledger"
export type {
  ArchivedCompletedChapterRange,
  CompactProjectionStatusLedgerOptions,
  CompactProjectionStatusLedgerResult,
  ProjectionAuditEntry,
  ProjectionStatusEntry,
  ProjectionStatusLedger,
} from "../projection-status-ledger"
export {
  auditLedgerHygiene,
  repairLedgerHygiene,
  validateChapterSnapshotSanity,
} from "./ledger-hygiene"
export { isDefinitiveDeathStatus } from "./ledger-hygiene-snapshot-sanity"
export type {
  LedgerHygieneAuditOptions,
  LedgerHygieneAuditReport,
  LedgerHygieneDeps,
  LedgerHygieneDomain,
  LedgerHygieneFinding,
  LedgerHygieneRepairActionResult,
  LedgerHygieneRepairOptions,
  LedgerHygieneRepairProposal,
  LedgerHygieneRepairResult,
  LedgerHygieneSeverity,
  SnapshotSanityIssue,
  SnapshotSanityResult,
  ValidateChapterSnapshotSanityOptions,
} from "./ledger-hygiene"
export { syncLivingDocsAfterChapterAccept } from "../canon/wiki-living-docs"
export {
  linkGlobalAssetToProject,
  loadMergedAuthorGlobalAssetsReadOnly,
  promoteProjectAssetToGlobal,
} from "./author-global-assets"
export type {
  AuthorGlobalAssetCategory,
  AuthorGlobalAssetDocument,
  AuthorGlobalAssetPayload,
  LinkGlobalAssetInput,
  LinkGlobalAssetResult,
  MergedAuthorAssetsView,
  PromoteProjectAssetInput,
  PromoteProjectAssetResult,
} from "./author-global-assets"
