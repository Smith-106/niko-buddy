// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/context 领域公开子入口（显式具名导出，禁止通配符重导出）。
 */

export type { DataSourceCategory, RouteSource } from "../classification"
export { buildContextPack, clearTemporalFactsCache, contextPackToPrompt, createEmptyContextPackWithGap, renderCanonRulesBaseForStablePrefix, trimContextPack, computeIrrelevantRatio, searchRelevantContent, searchRelevantContentUnified, runVectorSearchForContext, searchGraphRelevantContent } from "./context-engine"
export type { BuildContextOptions, ContextPack, ContextPackToPromptOptions, TrimResult } from "./context-engine"
export { loadReviewUniversalRulesPrompt } from "./context-engine-technique-sources"
export type { ContextPackRuntimeDiagnostics } from "./context-engine-types"
export { buildChapterPlan } from "../planning"
export type { ChapterPlanView, ParticlePlanItem, PlanDimensionSlice, StateDeltaPlanItem } from "../planning"
export { recentCast, renderCastIntros } from "./related-chapters"
export type { CharacterAppearance, RecentCastEntry } from "./related-chapters"
export { applyHitlChunkAnnotation, createEmptyChunkAnnotationStore, generateMultiQueries, loadChunkAnnotations, mergeAnnotationTagAliases, novelMixedSearch, saveChunkAnnotations, searchPlot, applySearchRecipe, SEARCH_RECIPES, SEARCH_RECIPE_IDS, isSearchRecipeId, charShingleJaccard, getCharShingles, mmrRerank, nodeDistanceRerank } from "./search-adapter"
export type { AnnotationPolarity, ChunkAnnotationHistoryAction, ChunkAnnotationStore, ChunkAnnotationSummary, SearchRecipeId, SearchRecipeConfig, MmrOptions, NodeDistanceOptions, ApplyRecipeOptions } from "./search-adapter"
export { formatSegmentSummariesForContext, hasVolumeOrArcSummaryKeys, loadSegmentSummaries, loadSegmentSummariesStrict, saveSegmentSummaries, saveSegmentSummariesChecked, segmentIndexForChapter, segmentRange, segmentSummariesFilePath } from "./segment-summary"
export type { FormatSegmentSummariesOptions, SegmentSummaries } from "./segment-summary"
export { allowHalfOpenProbe, buildRestorePack, compactContextSections, createCompactBreaker, createCompactWatchdog, estimateCompactTokens, feedCompactHeartbeat, pollCompactWatchdog, recordCompactFailure, recordCompactSuccess, CONTEXT_DROP_ORDER, DEFAULT_COMPACT_FAILURE_THRESHOLD, DEFAULT_COMPACT_HALF_OPEN_ROUNDS, PROTECTED_COMPACT_FIELDS, RESTORE_PACK_BUDGET_CHARS } from "./context-compact"
export type { CompactBreakerState, CompactGap, CompactLevel, CompactOptions, CompactResult, CompactWatchdog, RestorePackInput } from "./context-compact"
export { computeIrrelevantRatio as computeIrrelevantRatioFromRetrieval, searchRelevantContent as searchRelevantContentFromRetrieval, searchRelevantContentUnified as searchRelevantContentUnifiedFromRetrieval, runVectorSearchForContext as runVectorSearchForContextFromRetrieval, searchGraphRelevantContent as searchGraphRelevantContentFromRetrieval } from "./context-retrieval"
export { buildSlotManifest, computeQueryHash, counterfactualReplay, diagnoseFirstEvidenceLoss, diagnoseTraceEvidenceLoss, markHitRejection, mcnemarExactPValue } from "./retrieval-trace"
export type { CounterfactualReplayCandidate, CounterfactualReplayInput, CounterfactualReplayResult, RetrievalCorpusFilter, RetrievalRejection, RetrievalRejectionReason, RetrievalSlotManifestEntry, RetrievalTraceEntry } from "./retrieval-trace"
export type { EvidenceLossStage, FirstEvidenceLossReport, FunnelMonotonicViolation, GoldEvidenceLossItem, RetrievalFunnelStageSnapshot } from "./retrieval-funnel-diagnostics"
export { SHARD_KEY_SCHEMA, SHARD_MERGE_POLICY_SCHEMA, SHARD_RECALL_SPEC_SCHEMA, ShardRoutingError, applyShardRecall, mergeShards, resolveShards, selectShardItems } from "./shard-routing"
export type { Shard, ShardRecallReport, ShardRecallSpec, ShardableItem } from "./shard-routing"
export { RETRIEVAL_SPAN_CHANNEL, RETRIEVAL_SPAN_STAGES, RetrievalSpanError, assertRetrievalSpanSequence, buildRetrievalSpanTraceEntry, createRetrievalSpanCollector, makeRetrievalSpan } from "./retrieval-span"
export type { RetrievalSpan, RetrievalSpanCollector, RetrievalSpanDetail, RetrievalSpanSink, RetrievalSpanStage } from "./retrieval-span"
export { DEFAULT_RETRIEVAL_BUDGET, LAMBDA_MS_PER_PP_INITIAL, LLM_RERANK_TIMEOUT_MS, RETRIEVAL_BUDGET_PATHS, RETRIEVAL_BUDGET_SCHEMA, RETRIEVAL_LAMBDA_INITIAL, RETRIEVAL_LAMBDA_SCHEMA, RETRIEVAL_SOURCE_TIMEOUT_MS, RetrievalBudgetError, ZERO_LLM_DEFAULT_BUDGET_MS, checkRetrievalBudget, createRetrievalBudgetLedger, getRetrievalBudgetLedger, resetRetrievalBudgetLedger } from "./retrieval-budget"
export type { RetrievalBudget, RetrievalBudgetLedger, RetrievalBudgetPath, RetrievalBudgetVerdict, RetrievalLambda } from "./retrieval-budget"
export type { RoutingROISample, RoutingTelemetrySink } from "./context-telemetry"
export { readChapterOutlineDirect } from "./context-engine-outline"
export { getDerivedStoreGapRepairHint } from "./context-derived-stores"
export { classifyOutlineSources, flattenOutlineMarkdownFiles, isArchivedOutlinePath, selectOutlineSources } from "./context-engine-outline-helpers"
export { getWikiFtsStatsNative, loadFtsIndex, rebuildWikiFtsIndex } from "../fts-index"
export { queryScopedKgIdsNative } from "./wiki-fts-native"
export {
  loadContextBudgetConfig,
  parseContextBudgetOverrideParams,
  pruneContextPackByBudget,
} from "./context-budget-pruner"
export type {
  ContextBudgetConfigFile,
  ContextBudgetExcludedSlice,
  ContextBudgetIncludedSlice,
  ContextBudgetOverrideParams,
  ContextBudgetPruneReport,
  ContextBudgetSliceSpec,
  ContextBudgetTier,
  ContextExclusionReason,
  PruneContextPackOptions,
  PruneContextPackResult,
} from "./context-budget-pruner"
