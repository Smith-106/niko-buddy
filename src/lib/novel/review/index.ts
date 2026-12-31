// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/review 领域公开子入口（显式具名导出，禁止通配符重导出）。
 */

export type { ContinuityOverrideReasonCode } from "./deterministic-continuity-engine"
export { SIX_REVIEW_DIMENSIONS, SIX_REVIEW_DIMENSION_ORDER, buildDimensionReviewPrompt, deriveDimensionStatusFromScore, summarizeScoringModels, minimalReworkSet, minimalReworkSetFromDimensionIssues } from "./dimension-review-adapter"
export type { DimensionReviewResult, ScoringModelSummary, SixReviewDimensionKey, MinimalReworkIssue } from "./dimension-review-adapter"
export { deleteGenerationHistoryEntry, listGenerationHistory, saveGenerationHistoryEntry } from "./generation-history"
export type { GenerationHistoryEntry } from "./generation-history"
export { resolveResidualCampaignFields } from "./residual-campaign"
export type { ResidualCampaignNovelConfigSlice, ResidualCampaignResolvedFields } from "./residual-campaign"
export { checkConsistency, resolveReviewGateKey, reviewChapter, runAuditTriadPreflight, runContinuityMechanicalPreflight } from "./review-adapter"
export type { AuditTriadPreflightOptions, NovelReviewResult, ReviewChapterOptions } from "./review-adapter"
export { formatReviewJobStatusLine, getReviewJobUiModel } from "./review-job-ui"
export type { ReviewJobUiModel } from "./review-job-ui"
export { resolveReviewModel } from "./review-model"
export { CALIBRATED_DIMENSION_WEIGHTS, CALIBRATED_SEVERITY_DEDUCTION, scoreReviewResults } from "./review-scoring"
export type { ReviewScoringOptions } from "./review-scoring"
export { persistRevisionFeedbackForChapter, pickRevisionFeedbackFromLintResults } from "./revision-feedback"
export { startNovelReviewRun } from "./start-review-run"
export { startSixDimensionReviewRun } from "./start-six-dimension-review-run"
export type { CompiledTechniqueRegistry, HookTypeEntry, TechniqueRulePack } from "../craft/technique-compiler"
export { quantifyThrill } from "../craft/thrill-quantifier"
export type { QuantifiedHit, TensionSample, ThrillQuantifierResult } from "../craft/thrill-quantifier"
export type { BeatModel, SnyderBeatId } from "../craft/beat-model"
export type { BeatHit } from "../craft/canon-craft-fields"
export { MAX_FILES_PER_BATCH, assessSafety, changedFilesOnly, diffLines, summarize } from "../batch-replace/diff-model"
export type { DiffSummary, FileDiffModel, LineDiffEntry, SafetyIssue, SafetyIssueCode, SafetyVerdict } from "../batch-replace/diff-model"
export { applyHunkDecisions, buildDiffHunks, summarizeHunkDecisions } from "./hunk-diff"
export type { ChangeDiffHunk, DiffHunk, EqualDiffHunk, HunkDecision, HunkDecisionSummary } from "./hunk-diff"
export { BATCH_REPLACE_OP, applyBatchReplace, buildEdgesFromPlan, isGateDenied, isGateRequireConfirm, isPlanBlockedByCanonGate, isTransactionRolledBack, preflightCanonEdgeGate, previewBatchReplace } from "../batch-replace/plan-client"
export type { ApplyReport as BatchReplaceApplyReport, BatchReplaceRequest, ReplaceRule } from "../batch-replace/plan-client"
export {
  loadProjectChaptersForFactCheck,
  numericFindingsToReviewResults,
  runFactCheckMechanicalPreflight,
  snapshotFactCheckToReviewResults,
} from "./fact-check-preflight"
export type {
  FactCheckPreflightOptions,
  FactCheckPreflightResult,
  LoadedProjectChapter,
} from "./fact-check-preflight"
export { clearOpenKbLinterCache } from "../canon/openkb-linter"
export { flushClosureTelemetry } from "../control-plane/main-control-closure-tools"
export { analyzeEditImpact, buildBoundedReplanDraft } from "./edit-impact-analyzer"
export {
  L9_CONSISTENCY_FLOOR,
  L9_DIMENSIONS,
  L9_MAX_DIM_DELTA,
  L9_MAX_PAIRWISE_DELTA_MEDIAN,
  L9_MIN_DISTINCT_JUDGES,
  L9_MIN_KENDALL_TAU,
  L9_MIN_SAMPLES_PER_CHAPTER,
  L9_OVERALL_TARGET,
  applyJudgeCalibration,
  computeCrossJudgeAgreement,
  computeKendallTau,
  computeMedian,
  computePairwiseWinRates,
  estimateJudgeCalibrationOffsets,
  evaluateTrackL9Readiness,
  resolveSampleOverall,
} from "../governance/l9-pairwise-calibrator"
export type {
  L9ChapterEvaluation,
  L9ChapterMechanicalGate,
  L9CrossJudgeAgreementReport,
  L9DimensionKey,
  L9DimensionScores,
  L9JudgeCalibrationOffset,
  L9JudgePairAgreement,
  L9JudgeScoreSample,
  L9PairwiseComparison,
  L9PairwiseRankingEntry,
  L9ReadinessInput,
  L9ReadinessReport,
  L9Thresholds,
} from "../governance/l9-pairwise-calibrator"
export type {
  AffectedEntity,
  BoundedReplanDraft,
  DownstreamChapterRef,
  EditDiff,
  EditImpactCategory,
  EditImpactResult,
  EditImpactStores,
  EditRiskLevel,
  ReplanChapterDraftItem,
  StaleChapterMark,
} from "./edit-impact-analyzer"
export { locateEvidenceSpan } from "./projection-audit"
export type { EvidenceSpan } from "./projection-audit"
export {
  locateEvidenceCandidates,
  locateEvidenceSpanNormalized,
  locateMultiQuoteEvidenceSpan,
} from "./evidence-locator"
export type {
  EvidenceLocateCandidatesResult,
  EvidenceLocateStatus,
  EvidenceMatchTier,
  MultiQuoteLocateResult,
} from "./evidence-locator"
export {
  STYLE07_QUESTION_KEYS,
  buildStyle07ReviewPromptFragment,
  evaluateStyle07Immersion,
  parseStyle07ImmersionFromUnknown,
} from "./style07-immersion"
export type {
  Style07ImmersionChecks,
  Style07ImmersionEvaluation,
  Style07QuestionKey,
} from "./style07-immersion"
export { reconcileDoubleEntryLedgers } from "./double-entry-ledger-validator"
export type {
  DoubleEntryDiscrepancy,
  DoubleEntryDiscrepancyCode,
  DoubleEntryReconciliationInput,
  DoubleEntryReconciliationReport,
  DoubleEntryVolumeInput,
} from "./double-entry-ledger-validator"
export {
  DEFAULT_MACRO_FATIGUE_WINDOW,
  ENDING_HOOK_CATEGORIES,
  MAX_COOLDOWN_BLACKLIST_ITEMS,
  analyzeMacroFatigue,
  formatMacroFatiguePromptDigest,
  inferEndingHookCategory,
  scanProjectMacroFatigue,
} from "./macro-fatigue-radar"
export type {
  CooldownBlacklistItem,
  EndingHookCategory,
  MacroFatigueChapterInput,
  MacroFatigueHookAnalysis,
  MacroFatigueOptions,
  MacroFatigueReport,
  MacroFatigueRiskLevel,
  OpeningClicheCategory,
  OpeningClicheEntry,
  PhraseSpikeEntry,
  RecentHookEntry,
  ScanProjectMacroFatigueOptions,
} from "./macro-fatigue-radar"
export {
  DEFAULT_VOICE_SIMILARITY_THRESHOLD,
  DEFAULT_VOICE_WINDOW_CHAPTERS,
  auditChapterCharacterVoices,
  auditProjectCharacterVoices,
  extractAuraVoiceRules,
  extractChapterDialogueSamples,
  formatCharacterVoiceAuditDigest,
} from "./character-voice-audit"
export type {
  AuditCharacterVoicesInput,
  AuditProjectCharacterVoicesOptions,
  CharacterForbiddenViolation,
  CharacterVoiceAuditReport,
  CharacterVoiceStats,
  VoiceHomogenizationSummary,
  VoiceSimilarityPair,
} from "./character-voice-audit"
export {
  COMMERCIAL_PLATFORM_PRESETS,
  auditCommercialConversion,
} from "./commercial-conversion-audit"
export type {
  ChapterEndHookSlopeMetrics,
  CommercialConversionAuditOptions,
  CommercialConversionReport,
  CommercialPlatformPreset,
  CommercialVerdictStatus,
  DropOffRiskHeatmapEntry,
  DropOffRiskLevel,
  GoldenNodeVerdict,
  McSpotlightMetrics,
  PayoffLatencyMetrics,
} from "./commercial-conversion-audit"
export {
  DEFAULT_PRIOR_WINDOW_CHAPTERS,
  WATER_SCENE_INFO_DELTA_THRESHOLD,
  analyzeSceneInfoDelta,
  splitChapterIntoScenes,
} from "./scene-info-delta"
export type {
  AnalyzeSceneInfoDeltaOptions,
  DramaticIronyTurn,
  SceneInfoDeltaItem,
  SceneInfoDeltaReport,
  WaterSceneAlert,
} from "./scene-info-delta"
export {
  EDITORIAL_ANNOTATIONS_FILE,
  EDITORIAL_ANNOTATIONS_SCHEMA_VERSION,
  EDITORIAL_ANNOTATION_CATEGORIES,
  EDITORIAL_ANNOTATION_SEVERITIES,
  EDITORIAL_ANNOTATION_STATUSES,
  analyzeTtsReadability,
  compileEditorialPatchPlan,
  listEditorialAnnotations,
  loadEditorialAnnotations,
  resolveEditorialAnnotation,
  saveEditorialAnnotations,
  upsertEditorialAnnotation,
} from "./editorial-annotations"
export type {
  CompileEditorialPatchPlanOptions,
  CompiledEditorialPatchEdit,
  CompiledEditorialPatchOrigin,
  CompiledEditorialPatchPlan,
  EditorialAnnotation,
  EditorialAnnotationCategory,
  EditorialAnnotationFilter,
  EditorialAnnotationSeverity,
  EditorialAnnotationStatus,
  EditorialAnnotationsStore,
  EditorialManualGuidanceItem,
  TtsReadabilityIssue,
  TtsReadabilityIssueKind,
  TtsReadabilityReport,
  UpsertEditorialAnnotationInput,
} from "./editorial-annotations"
export {
  mapZeroFrameSeamToReviewResults,
  verifyZeroFrameSeam,
} from "./zero-frame-seam-verifier"
export type {
  VerifyZeroFrameSeamInput,
  ZeroFrameMicroState,
  ZeroFrameSeamFinding,
  ZeroFrameSeamFindingCode,
  ZeroFrameSeamReport,
  ZeroFrameSeamSeverity,
  ZeroFrameSeamSummaryMetrics,
} from "./zero-frame-seam-verifier"
export {
  applyDeAiStructuralSignals,
  buildDeAiSignalsMetric,
  buildDeAiSummaryFields,
  dedupeMechanicalIssues,
  isStrictMissingFileError,
  makeMechanicalLoadError,
  resolveBookRulesGateMetric,
  resolveUnifiedMechanicalNextAction,
  runUnifiedMechanicalGate,
  summarizeMechanicalBucket,
  summarizeUnifiedMechanicalBuckets,
} from "./unified-mechanical-gate"
export type {
  UnifiedMechanicalGateBucketSummary,
  UnifiedMechanicalGateDeps,
  UnifiedMechanicalGateGuards,
  UnifiedMechanicalGateInput,
  UnifiedMechanicalGateIssue,
  UnifiedMechanicalGateResult,
  UnifiedMechanicalGateSummary,
  UnifiedMechanicalQualityGateSummary,
} from "./unified-mechanical-gate"
export {
  CAST_BALANCE_WINDOW_OPTIONS,
  analyzeCastScreentimeBalance,
  detectBasicSameScenePovSwitches,
  detectColdBenchCharacters,
  loadProjectCastChapters,
} from "./cast-pov-balance"
export type {
  CastBalanceAlert,
  CastBalanceAlertKind,
  CastBalanceChapterInput,
  CastBalanceGatePolicy,
  CastBalanceWindowSize,
  CastMemberRole,
  CastMemberScreentimeStat,
  CastScreentimeBalanceOptions,
  CastScreentimeBalanceReport,
  ColdBenchCharacterAlert,
  ColdBenchDetectionOptions,
  ColdBenchReport,
  ColdBenchSeverity,
  LoadedProjectCastChapters,
  SameScenePovScanReport,
  SameScenePovSwitchFinding,
  SameScenePovSwitchKind,
  SameScenePovSwitchOptions,
} from "./cast-pov-balance"
export {
  ERA_FORBIDDEN_WORD_PACKS,
  detectHomophoneCanonTypos,
  runOfflineZhProofread,
  scanPlaceholderJumpTable,
} from "./offline-zh-proofread"
export type {
  EraForbiddenWordEntry,
  EraForbiddenWordPackMeta,
  EraPackId,
  HomophoneCanonOptions,
  OfflineZhProofreadOptions,
  OfflineZhProofreadReport,
  PinyinResolver,
  PlaceholderJumpEntry,
  ProofreadGatePolicy,
  ProofreadIssue,
  ProofreadRuleCategory,
  ProofreadSeverity,
} from "./offline-zh-proofread"
export {
  DROPOFF_POISON_KINDS,
  READER_GENRE_PRESETS,
  READER_GENRE_PRESET_IDS,
  detectDropoffPoisonPoints,
  getReaderGenrePreset,
  simulateReaderPatienceCurve,
} from "./reader-patience-simulator"
export type {
  ChapterDropoffRisk,
  DropoffPoisonKind,
  DropoffPoisonPoint,
  DropoffPoisonSeverity,
  PatienceDrainBreakdown,
  ReaderGenrePreset,
  ReaderGenrePresetId,
  ReaderPatienceChapterInput,
  ReaderPatienceGatePolicy,
  ReaderPatiencePoint,
  ReaderPatienceReport,
  ReaderPatienceSimulationOptions,
  ReaderPatienceSummary,
} from "./reader-patience-simulator"
export {
  DEFAULT_FIRST_SCREEN_CHARS,
  MOBILE_HEAT_BRICK_MIN_LINES,
  MOBILE_HEAT_WARN_MIN_LINES,
  MOBILE_PLATFORM_PRESETS,
  MOBILE_PLATFORM_PRESET_IDS,
  analyzeMobileReadingMetrics,
  suggestParagraphSplitPoints,
} from "./mobile-reading-metrics"
export type {
  MobileFirstScreenVerdict,
  MobileParagraphHeatLevel,
  MobileParagraphMetric,
  MobilePlatformPreset,
  MobilePlatformPresetId,
  MobileReadingGatePolicy,
  MobileReadingMetricsOptions,
  MobileReadingMetricsReport,
  MobileReadingSummary,
  MobileSplitSuggestionItem,
  MobileSplitSuggestionOptions,
  ParagraphSplitBoundaryKind,
  ParagraphSplitReasonCode,
  ParagraphSplitSuggestion,
} from "./mobile-reading-metrics"
export {
  POV_HEAD_HOP_SCAN_NOTICE,
  POV_MENTAL_VERB_CATALOG,
  detectPovHeadHopping,
  splitScenesForPovCheck,
} from "./pov-head-hop-detector"
export type {
  DetectPovHeadHopOptions,
  PovHeadHopConfidence,
  PovHeadHopFinding,
  PovHeadHopGatePolicy,
  PovHeadHopReasonCode,
  PovHeadHopReport,
  PovHeadHopSeverity,
  PovMentalVerbRule,
  PovResolutionSource,
  PovSceneBlock,
  PovSceneLine,
  PovSceneSummary,
} from "./pov-head-hop-detector"
export {
  evaluateSocialAddressGate,
  loadSocialAddressRulesReadOnly,
} from "./social-address-gate"
export type {
  SocialAddressContext,
  SocialAddressGateReport,
  SocialAddressRule,
  SocialAddressRulesStore,
} from "./social-address-gate"
export {
  analyzePlatformTelemetryAttribution,
  importPlatformMetrics,
  loadPlatformMetrics,
  parsePlatformMetrics,
} from "./platform-telemetry-attribution"
export type {
  ImportPlatformMetricsOptions,
  ImportPlatformMetricsResult,
  PlatformAttributionOptions,
  PlatformAttributionReport,
  PlatformChapterMetric,
  PlatformMetricsFormat,
  PlatformMetricsStore,
  PlatformTelemetrySource,
} from "./platform-telemetry-attribution"
export { auditMacroScaleInflation } from "./macro-scale-inflation-audit"
export type {
  MacroScaleInflationInput,
  MacroScaleInflationOptions,
  MacroScaleInflationReport,
} from "./macro-scale-inflation-audit"
export {
  computeAuthoritativeBodyStats,
  countAuthoritativeNonWhitespaceChars,
} from "./chapter-body-stats"
export type { AuthoritativeBodyStats } from "./chapter-body-stats"
export {
  evaluateRuntimeDeterminismGuards,
  mapRuntimeDeterminismToReviewResults,
} from "./runtime-determinism-guards"
export type {
  RuntimeDeterminismGuardInput,
  RuntimeDeterminismGuardReport,
} from "./runtime-determinism-guards"
export {
  ACCOUNT_STATE_FILE,
  accountStateStore,
  evaluateAccountAndSlotGuard,
  normalizeAccountStateStore,
  reconcileLedgerForMechanicalGate,
} from "../canon/account-state-store"
export type { AccountStateStore } from "../canon/account-state-store"
export {
  MAX_SPOILER_GUARDS_PER_VOLUME,
  MAX_SPOILER_GUARDS_TOTAL,
  compileSpoilerGuardsFromOutline,
} from "../planning/book-rules-wave-c"
