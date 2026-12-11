// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/memory 领域公开子入口（显式具名导出，禁止通配符重导出）。
 */

export { deleteNovelSourceMemory } from "../delete-source-memory"
export { runFactCheck } from "../fact-snapshot"
export type { FactCheckReport, FactCheckResult } from "../fact-snapshot"
export {
  DEFAULT_ADVANCED_STALE,
  DEFAULT_DENSITY_LIMIT,
  DEFAULT_PLANTED_STALE,
  analyzeForeshadowingDebt,
  classifyForeshadowingDebtItem,
  resolveForeshadowingWatermark,
} from "../foreshadowing-debt"
export type {
  ForeshadowingActiveDebtLevel,
  ForeshadowingDebtItem,
  ForeshadowingDebtLevel,
  ForeshadowingDebtOptions,
  ForeshadowingDebtReport,
  ForeshadowingItemDebtClassification,
} from "../foreshadowing-debt"
export { applyBulkDeleteAndAbandon, applyCleanupIssue, cleanupIssueKey, ruleBasedCleanupIssues, toForeshadowingSummary } from "../foreshadowing-cleanup"
export type { CleanupApplyAction, CleanupIssue, ForeshadowingSummary } from "../foreshadowing-cleanup"
export { ABANDONABLE_STATUSES, createEmptyForeshadowingStore, getActiveForeshadowings, getForeshadowingWatermark, loadForeshadowingTracker, markAbandoned, saveForeshadowingTracker } from "../foreshadowing-tracker"
export type { Foreshadowing, ForeshadowingStore, ForeshadowingStatus } from "../foreshadowing-tracker"
export { NOVEL_NODE_TYPE_LABELS, NOVEL_RELATION_LABELS, narrativeEventsToGraphNodes, narrativeEventsToGraphEdges } from "../graph-adapter"
export { goldenCoverageOf, goldenKbShadowCases, runKbShadowArmsIfConsented } from "../kb-shadow-wiring"
export { loadMemoryCenterData } from "../memory-center"
export type { MemoryCenterData, MemoryCenterFilePreview, MemoryCenterSnapshotCard } from "../memory-center"
export {
  TIMELINE_IMPORTANCE_LEVELS,
  deleteTimelineEntry,
  formatTimelineFileForContext,
  getTimelineEvents,
  loadTimeline,
  saveTimelineCalendar,
  upsertTimelineEntry,
} from "../timeline"
export type {
  StoryCalendarAnchor,
  StoryCalendarConfig,
  TimelineEntry,
  TimelineEventImportance,
  TimelineFile,
} from "../timeline"
export { PROJECTION_STATUS_FILE, SNAPSHOT_DIR, STATUS_FILE, TIMELINE_PAGE_SIZE, hasNextPage, listSnapshotChain, nextOffset, previewSnapshotPoint, restoreSnapshotAtomic, restoreSucceeded } from "../time-machine/timeline-client"
export type { CanonVerifyOutcome, FieldDiff, RestoreOutcome, SnapshotChain, SnapshotDiff, SnapshotMeta, StateDiff } from "../time-machine/timeline-client"
export { TRUTH_SURFACE_FILES, changedWorldStates, diffTotals, formatBytes, formatFieldDiff, isEmptyDiff, touchesTruthSurface, truncateValue } from "../time-machine/snapshot-diff"
export type { DiffTotals } from "../time-machine/snapshot-diff"
export { buildEvidenceSnapshot } from "../evidence-snapshot"
export type { EvidenceGateCard, EvidenceSnapshot } from "../evidence-snapshot"
export { BATCH_EXTRACT_BUDGET_DEFAULT, BATCH_EXTRACT_BUDGET_MAX, applyDesktopBatchExtractBudget, applyBatchExtractBudget, resolveBatchExtractScope, scanFinalChapterBackfill, assertUniqueFinalChapterSource } from "../snapshot-scanner"
export type { SnapshotScanResult, BatchExtractScopeOptions, BatchExtractScopeSelection, BatchExtractBudgetPlan } from "../snapshot-scanner"
export { replayPromotionRetryQueue, resolveNextPromotionRevision } from "../promotion-bridge"
export type { PromotionRetryEntry, PromotionRetryReplayReport } from "../promotion-bridge"
export { detectAntigravityMemoryMode, buildInteractiveIngestPrompt, prepareInteractiveChapterSnapshot, commitInteractiveChapterSnapshot } from "../antigravity-hybrid-ingest"
export type { AntigravityMemoryMode, AntigravityMemoryModeReasonCode, AntigravityMemoryModeInfo, BuildInteractiveIngestPromptOptions, PreparedInteractiveChapterSnapshot, PrepareInteractiveSnapshotErrorCode, PrepareInteractiveSnapshotResult, CommitInteractiveSnapshotOptions, CommitInteractiveSnapshotMemoryStatus, CommitInteractiveSnapshotResult } from "../antigravity-hybrid-ingest"
export { buildSessionContextSummary, selectContextHistoryMessages, isSessionSummaryFresh, normalizeSessionContextSummary } from "../session-summary"
export type { SessionContextSummary } from "../session-summary-types"
export { DEFAULT_REFERENCE_LIMIT, DEFAULT_WEKNORA_PACK_ID, MAX_REFERENCE_LIMIT, inspectReferencePack, searchReferencePack } from "../reference-pack-reader"
export type { ReferencePackHit, ReferencePackHitRaw, ReferencePackInspectResult, ReferencePackSearchIpcResponse, ReferencePackSearchOutput, SearchReferencePackOptions } from "../reference-pack-reader"
export { assertNoTechLeak } from "../kb-routing-pure"
export {
  createEmptyResourceLedgerStore,
  loadResourceLedger,
  reconcileResourceLedgerAcrossChapters,
  resourceLedgerToContextText,
  saveResourceLedger,
} from "../resource-ledger"
export type {
  ChapterResourceDraftInput,
  ResourceEntry,
  ResourceLedgerReconcileInput,
  ResourceLedgerReconcileResult,
  ResourceLedgerStore,
  ResourceTransfer,
} from "../resource-ledger"
export type { NumericFactCheckOptions, ResourceBalanceDiscrepancy, ResourceFlowEvent } from "../numeric-fact-checker"
