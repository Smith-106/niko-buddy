// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel 域公开入口（T18 窄接口门禁 · exec-plan P1-6）
 *
 * 契约：src/ 下除本目录外的所有代码（app 元素：UI / IPC / 编排层 / stores / 测试）
 * 只能经本文件导入 novel 能力，不得直接 import 内部模块；novel 域内模块之间可自由
 * 直接引用。门禁由 eslint-plugin-boundaries 的 boundaries/dependencies 规则执行
 * （eslint.config.js，level=error）。
 *
 * 形式约束：显式导出清单，禁止 `export *`（避免公开面隐式漂移）。
 * 新增对外能力时，在此追加显式 re-export；不得绕过本文件从 app 侧深层导入。
 */

export { buildAgentSystemSuffix, detectEditIntent, parseAgentResponse } from "./agent-parser"
export type { FileEditAction } from "./agent-parser"
export { applyFileEdits, listScopeFiles, readScopeFileContents } from "./agent-tools"
export type { FileEditResult } from "./agent-tools"
export { shutdownAntiAiTelemetrySink } from "./anti-ai-telemetry-sink"
export { applyAntiAiTelemetryConsentOnProjectOpen, loadAntiAiTelemetryConsent, saveAntiAiTelemetryConsent } from "./anti-ai-telemetry-wiring"
export type { GateKey } from "./audit-taxonomy"
export { BOOK_RULES_FILE, BOOK_RULES_SCHEMA_VERSION, EMPTY_BOOK_RULES, bookRulesPath, bookRulesToPromptFragment, evaluateBookRulesMechanicalPreflight, fanficPolicyFromRules, loadBookRules, loadBookRulesReadOnly, normalizeBookRules, runBookRulesMechanicalPreflight, saveBookRules, validateAgainstBookRules, validateFanficChapter } from "./book-rules"
export type { BookRules, BookRulesMechanicalPreflightResult, BookRulesValidation, EraConstraints, FanficMode, FanficPolicy, GenreLock, ProtagonistRule, RuleFinding, RunBookRulesMechanicalPreflightOptions } from "./book-rules"
export { runAutonomousDraftCampaign, batchAcceptCampaignDrafts, filterAcceptableChapters } from "./campaign-runner"
export type { CampaignChapterResult, CampaignRunOptions, CampaignReport, BatchAcceptResult } from "./campaign-runner"
export { runAutonomousNovelIncubator, runEndToEndAutonomousNovelProduction } from "./autonomous-incubator"
export type { NovelIncubatorOptions, NovelIncubatorResult, IncubatedCharacter } from "./autonomous-incubator"
export { parseOutlineToChapters, unpackOutlineToChapterFiles } from "./outline-chapter-unpack"
export type { UnpackedOutlineChapter, UnpackOutlineOptions, UnpackOutlineResult } from "./outline-chapter-unpack"
export { defaultCanonDualWriteDeps, getCanonRevision, loadDivergenceTrace, snapshotLegacyBatchWriter } from "./canon-dual-write"
export { enrichCanonEntitiesWithEmbeddings, formatCanonEntityEmbeddingText } from "./canon-entity-embedding"
export type { EnrichCanonEntitiesEmbeddingOptions } from "./canon-entity-embedding"
export { activateCanonDualMigration, runCanonHistoryBackfill } from "./canon-backfill"
export type { ActivateCanonDualMigrationDeps, CanonBackfillReport, CanonDualMigrationActivationReport } from "./canon-backfill"
export { CANON_EDGE_KINDS, CANON_MODALITIES, normalizeEdgeKind, normalizeModality } from "./canon-wire-types"
export type { CanonArcClosureDto, CanonBeatHitDto, CanonClosureStateDto, CanonConflictCaliberDto, CanonEdgeFilter, CanonEdgeKind, CanonEntityUpsertDto, CanonEpisodeDto, CanonFactsKnownByResponse, CanonModality, CanonNarrativeModeDto, CanonQueryBatchResponse, CanonQueryResponse, CanonSupersedeRequestDto, CanonSupersedeResponse, CanonSupersedeResultDto, CanonUpsertEntitiesResponse, CanonWriteResponse, RawCanonEdge } from "./canon-wire-types"
export { buildCanonEdgeFilter, getFactsKnownByPaged, queryCanonEdges, searchCanonHybrid } from "./canon-graph-client"
export type { CanonFact, CanonQueryBatchResponseRaw, CanonSearchHit } from "./canon-graph-client"
export { asOfSnapshot, diffCanonRevisions, distinctRecordedRevisions } from "./canon-revision-diff"
export type { CanonRevisionDiff } from "./canon-revision-diff"
export { backupChapterFile } from "./chapter-backup"
export { cleanGeneratedChapterContentForSave, cleanGeneratedChapterContentWithTitle } from "./chapter-content-cleanup"
export type { CleanedChapterContent } from "./chapter-content-cleanup"
export { normalizeChapterEditFile } from "./chapter-edit-file"
export { CHAPTER_IMPORT_EXTENSIONS, collectChapterImportCandidatesFromFolder, extractEpubTextFromBytes, extractPlainTextFromHtml, importChapterFiles, importWholeTxtNovel, previewWholeTxtChapters, runImportedChapterMemoryExtraction } from "./chapter-import"
export type { ChapterImportCandidate, ImportedChapter, ImportedChapterMemoryProgress, ImportedChapterMemoryResult, WholeTxtChapterImportOptions, WholeTxtChapterImportResult, WholeTxtPreviewResult } from "./chapter-import"
export { deleteChapterSnapshots, emitTruthFoldDriftAlarm, ingestChapter, listSnapshotHistory, listSnapshots, loadSnapshot, restoreSnapshotHistory, sampleTruthFoldDrift, syncSnapshotToMemory } from "./chapter-ingest"
export { verifyRebuildOutcome } from "./rebuild"
export type { RebuildSnapshotOutcome, VerifiedRebuildReceipt } from "./rebuild"
export type { ChapterSnapshot, IngestChapterOptions, IngestResult, SnapshotHistoryEntry } from "./chapter-ingest"
export { isChapterPage, isFinalChapter, normalizeChapterStatus, parseChapterMeta, updateChapterStatus } from "./chapter-meta"
export type { ChapterStatus, OutlineType } from "./chapter-meta"
export { chapterMarkdownHasBody, decideChapterSaveStrategy, detectGeneratedTargetChapterNumber } from "./chapter-save-strategy"
export type { ChapterSaveStrategy } from "./chapter-save-strategy"
export { extractH1Headings, isBareChapterLabel, isRichChapterTitle, normalizeChapterDocument, parseChapterOrdinal, readFrontmatterTitle, resolveChapterTitle } from "./chapter-typography"
export type { NormalizeChapterOptions, NormalizeChapterResult } from "./chapter-typography"
export { DRAFT_FILENAME_SUFFIX, DRAFT_FILENAME_SUFFIXES, detectLastGeneratedChapterNumber, extractChapterNumber, findChapterFileByNumber, flattenMdFiles, getNextChapterNumber, invalidateChapterCache, isDraftChapterFile, readSelectedChapterNumberForFile, resolveTargetChapterNumberForChat } from "./chapter-utils"
export type { ResolveTargetChapterNumberForChatInput } from "./chapter-utils"
export { appendChapterWorkspaceSnapshot } from "./chapter-workspace"
export { BUILT_IN_CHARACTER_AURAS, CHARACTER_AURA_RESEARCH_FILES, bindCharacterAura, buildCharacterAuraContext, createCustomCharacterAuraSkill, deleteCustomCharacterAura, getCharacterAuraBindings, listBindableNovelCharacters, listCharacterAuras, loadCharacterAuraResearchDocument, loadCharacterAuraSkillDocument, unbindCharacterAura, updateCustomCharacterAura } from "./character-aura"
export { forkBuiltInCharacterAura } from "./character-aura-generation"
export type { CharacterAuraGenerationProgress, CharacterAuraResearchFileName } from "./character-aura"
export type { CharacterAura, CharacterAuraBinding, CharacterAuraInput, CharacterAuraStore } from "./character-aura-types"
export { normalizeCharacterText, toPinyin, toSimplified } from "./character-aura-utils"
export { appendExemplarABSample, exemplarABStats, loadCognitionState } from "./character-cognition"
export type { CognitionState, ExemplarABSample } from "./character-cognition"
export { loadCharacterStates } from "./character-state"
export type { CharacterState, CharacterStateStore } from "./character-state"
export { isChatEditRequest, resolveChatEditTarget, validateStructuredChapterEditResult } from "./chat-edit-mode"
export type { ChatEditTarget, ParsedChapterEditFile } from "./chat-edit-mode"
export type { DataSourceCategory, RouteSource } from "./classification"
export { buildContextPack, clearTemporalFactsCache, contextPackToPrompt, trimContextPack, computeIrrelevantRatio, searchRelevantContent, searchRelevantContentUnified, runVectorSearchForContext, searchGraphRelevantContent } from "./context-engine"
export { loadReviewUniversalRulesPrompt } from "./context-engine-technique-sources"
export type { BuildContextOptions, ContextPack, ContextPackToPromptOptions, TrimResult } from "./context-engine"
export type { ContextPackRuntimeDiagnostics } from "./context-engine-types"
export { dismissFinding } from "./continuity-overrides-store"
export { buildCoverBrief, coverBriefToPrompt, validateCoverBrief } from "./cover-brief"
export type { BookCoverMeta } from "./cover-brief"
export { buildCoverImageTask, runCoverImageGeneration } from "./cover-image-provider"
export type { CoverAspect, CoverImagePort } from "./cover-image-provider"
export { DATA_DOMAINS, domainRequiresTypedConfirm } from "./data-domain-registry"
export type { DataDomain } from "./data-domain-registry"
export { listTrash, moveAllToTrash, moveDomainToTrash, purgeTrashStamp, restoreDomainFromTrash, statAllDomains } from "./data-manager"
export type { DomainStat, TrashEntry } from "./data-manager"
export { buildDeAiRewriteMessages, buildDeAiEditMessages, buildQmQuaiSystemPrompt, injectDeAiDirective, loadSmartDeAiSkill, loadUnifiedDeAiSkillPrompt, resolveUnifiedDeAiRuntime, runDeAiDetection, runProjectDeAiDetection, runProjectDeAiDualPass, parseDeAiEditPlan, parseDeAiEditPlanChecked, applyDeAiSpanEdits, extractDeAiChapterBody, DEFAULT_DE_AI_MODE } from "./de-ai-adapter"
export type { DeAiMode, DeAiDetectionHit, DeAiDetectResult, DeAiSpanEdit, DeAiSpanApplyResult, DeAiEditPlanParseResult, DeAiEditError, UnifiedDeAiRuntimeResult } from "./de-ai-adapter"
export { acceptAllDeAiBatchDrafts, acceptDeAiBatchDraft, loadDeAiBatchState, rejectDeAiBatchDraft, runDeAiBatch } from "./de-ai-batch"
export type { DeAiBatchOptions, DeAiBatchProgress, DeAiBatchSummary } from "./de-ai-batch"
export { CHINESE_NOVEL_DE_AI_RULES, DE_AI_CATEGORIES, DE_AI_SEVERITIES, DE_AI_STRUCTURED_RULES, HUMANIZER_CAVITY_GUARD, filterRulesBySeverity, getGenreBaseline } from "./de-ai-rules"
export type { DeAiCategory, DeAiSeverity, DeAiStructuredRule, GenreBaseline, WebNovelGenre } from "./de-ai-rules"
export { BUILT_IN_DE_AI_SKILLS, createBlankProjectDeAiSkill, deAiSkillToUserSkill, deleteProjectDeAiSkill, getAllDeAiSkills, isDeAiSkillConfigCorruptError, loadDeAiSkillConfig, normalizeDeAiSkillConfig, recreateDeAiSkillConfig, resetBuiltInDeAiSkill, resolveAvailableDeAiSkills, resolveEffectiveDeAiSkill, restoreDeAiSkillConfigFromBackup, saveDeAiSkillConfig, setDeAiSkillEnabled, setDefaultDeAiSkill, updateDeAiSkill } from "./de-ai-skill-library"
export type { DeAiSkill, DeAiSkillConfig } from "./de-ai-skill-library"
export { DE_AI_TIERED_OVERRIDES_FILE, TIERED_DEAI_TABLE, buildTieredDeAiOverrideDirective, computeTieredDeAiStats, createEmptyDeAiTieredOverrides, detectTieredDeAi, loadDeAiTieredOverrides, loadEffectiveTieredDeAiTable, mergeTieredDeAiTable, normalizeDeAiTieredOverrides, saveDeAiTieredOverrides } from "./de-ai-tiered-table"
export type { DeAiTieredOverrides, TieredDeAiCategory, TieredDeAiEntry, TieredDeAiHit, TieredDeAiTier } from "./de-ai-tiered-table"
export { DEFAULT_TIERED_SECTION_CHAR_BUDGETS, computeEffectiveContextTokenBudget, computeRuntimeSkillBudgetTokens, mapRuntimeStageToTaskKey, resolveRuntimeSkillsForStage } from "./runtime-skill-resolver"
export type { ExplicitSkillRef, ResolveRuntimeSkillsInput, ResolveRuntimeSkillsResult, RuntimeSkillStage } from "./runtime-skill-resolver"
export { BUILT_IN_CRAFT_PRESETS, CUSTOM_CRAFT_PRESETS_FILE, NOVEL_CONFIG_RELATIVE_FILE, PRESET_BACKUPS_DIR, PRESET_JOURNAL_FILE, applyCraftPresetToProject, computeMissingPresetSkills, findCraftPresetById, loadCraftPresetJournal, loadCustomCraftPresets, mergeFencedPresetHint, parseCustomCraftPresetsJson, rollbackLastCraftPreset, saveCustomCraftPresets, stripFencedPresetHint } from "./craft-preset-applier"
export type { ApplyCraftPresetOptions, ApplyCraftPresetResult, CraftPresetDefinition, CraftPresetJournalEntry, CraftPresetJournalFile, RollbackCraftPresetResult } from "./craft-preset-applier"
export { DEFAULT_DEEP_CHAPTER_DEPS, runDeepChapterGeneration } from "./deep-chapter-generation"
export type { DeepChapterDecisionGateKey, DeepChapterGateVerdict, DeepChapterDecisionGates, DeepChapterGenerationCallbacks, DeepChapterGenerationDeps, DeepChapterGenerationInput, DeepChapterGenerationResult, DeepChapterGenerationResumeCheckpoint } from "./deep-chapter-generation"
export { resolveChapterLengthSpec } from "./deep-chapter-prompts"
export type { ChapterLengthSpec } from "./deep-chapter-prompts"
export { runDeepOutlineGeneration } from "./deep-outline-generation"
export { deleteNovelSourceMemory } from "./delete-source-memory"
export type { ContinuityOverrideReasonCode } from "./deterministic-continuity-engine"
export { SIX_REVIEW_DIMENSIONS, SIX_REVIEW_DIMENSION_ORDER, buildDimensionReviewPrompt, summarizeScoringModels } from "./dimension-review-adapter"
export type { DimensionReviewResult, ScoringModelSummary, SixReviewDimensionKey } from "./dimension-review-adapter"
// §GAP-90-08 授权边界最小返工集（dimension-review-adapter additive 导出）
export { minimalReworkSet, minimalReworkSetFromDimensionIssues } from "./dimension-review-adapter"
export type { MinimalReworkIssue } from "./dimension-review-adapter"
export { retryDirector, tryAdvanceDirector, tryAdvanceDirectorFromProject, collectProjectSnapshot, collectPhaseGateInput, phaseGapHint } from "./director-orchestrator"
export type { DirectorAdvanceOutcome, DirectorSnapshot } from "./director-orchestrator"
export {
  advanceDirectorAutomatically,
  advanceDirectorToStall,
  assertIrreversible,
  characterEntityPath,
  failDirectorPhase,
  isPipelineCompleted,
  loadStageArtifacts,
  persistDirectorState,
  persistStageArtifacts,
  recoveryCursor,
  saveStageArtifacts,
  upsertCharacterEntity,
} from "./director-auto-advance"
export type {
  DirectorAutoAdvanceDeps,
  DirectorAutoAdvanceOutcome,
  DirectorDraftReceipt,
  DirectorRecoveryCursor,
  DirectorStageArtifacts,
} from "./director-auto-advance"
export { summarizeStageArtifacts } from "./director-stage-summary"
export type { StageArtifactSummary } from "./director-stage-summary"
export {
  buildStagePrompt,
  DIRECTOR_STAGE_KEYS,
  DirectorStageGenerationError,
  generateDirectorStage,
  generateDirectorStages,
  parseStageJson,
  validateStageOutput,
} from "./director-stage-generation"
export type {
  DirectorStageGenerationDeps,
  DirectorStageInstruction,
  DirectorStageKey,
  DirectorStageOutputMap,
  StageGenerationResult,
  StageValidationFinding,
} from "./director-stage-generation"
export { DIRECTOR_PHASES, advanceDirectorPhase, createDirectorPipeline } from "./director-pipeline"
export type { DirectorPhase, DirectorPipelineState, PhaseGateInput } from "./director-pipeline"
export { EMPTY_IDEA_INPUT, hasPersistedDirectorState, loadDirectorPersisted, saveDirectorIdeaInput, saveDirectorPersisted } from "./director-pipeline-store"
export type { DirectorIdeaInput, DirectorPersistedFile } from "./director-pipeline-store"
export { REQUIRED_WORLD_LAYERS, WORLD_LAYERS, deriveWorldBlueprint, deriveAndSaveWorldBlueprint, loadWorldBlueprint, mergeWorldBlueprintPatch, saveWorldBlueprint, validateWorldBlueprint, worldBlueprintToPromptFragment, createEmptyWorldBlueprint } from "./world-blueprint"
export type { WorldBlueprint, WorldBlueprintPatch, WorldBlueprintSeed, WorldLayer, WorldValidation, WorldFinding } from "./world-blueprint"
export { DISMANTLING_DIRECTIVE_MAX_CHARS, buildDismantlingAnalysisPrompt, buildDismantlingReferenceDirective, buildDismantlingWebResearchPrompt, buildEnabledDismantlingDirective, extractStructureMemoryFromAnalysis, loadDismantlingLibrary, normalizeDismantlingLibrary, normalizeDismantlingProjectTitle, saveDismantlingLibrary, selectNextDismantlingBatch, splitDismantlingTextIntoChapters } from "./dismantling"
export type { DismantlingAnalysis, DismantlingChapter, DismantlingLibrary, DismantlingProject } from "./dismantling"
export { formatDoctorReport, runProjectDoctor } from "./doctor"
export type { DoctorFinding, DoctorReport, DoctorSeverity } from "./doctor"
export { acceptChapterDraft, discardChapterDraft, draftNeedsGateReview, externalDraftTargetKey, formalChapterPathForDraft, getDraftGateStatus, isExplicitManualSource, listChapterDrafts, markChapterDraftSaved, readDraftChapterNumber, recordDraftAdoptionGate, resolveChapterDraftAdoptionTarget, writeDraft } from "./draft-manager"
export type { DraftManagerDeps } from "./draft-manager"
export type { ChapterDraft, DraftAdoptionGate, DraftGateStatus, DraftStatus } from "./lifecycle-types"
export { DRAFTS_DIR } from "./lifecycle-types"
export {
  calculateEmotionNetValue,
  checkEmotionCircuitBreaker,
  evaluatePlayableEmotionPath,
  getCircuitBreakerStatus,
  getTopEmotionalDebt,
  loadEmotionLedger,
} from "./emotion-ledger"
export type { EmotionLedgerEntry, EmotionLedgerStore } from "./emotion-ledger"
export { loadEmotionalArcs } from "./emotional-arcs"
export type { EmotionalArcBeat, EmotionalArcStore } from "./emotional-arcs"
export { exportEvidenceChainForReview } from "./evidence-chain-export"
export {
  countFinalChapters,
  exportInteractiveStory,
  exportNovelDocx,
  exportNovelEpub,
  exportNovelPdf,
  exportNovelTxt,
  exportProject,
  finalizeManuscript,
  inspectExportableChapters,
  stripMarkdownForPlainText,
} from "./export"
export type {
  DocxExportOptions,
  DocxExportResult,
  EbookExportMeta,
  EbookExportOptions,
  EbookExportResult,
  ExportableChaptersInspection,
  FinalizeManuscriptOptions,
  FinalizeManuscriptResult,
  ManuscriptExportOutcome,
  ManuscriptExportScope,
  PdfManuscriptExportOptions,
  TxtExportOptions,
} from "./export"
export { runFactCheck } from "./fact-snapshot"
export type { FactCheckReport, FactCheckResult } from "./fact-snapshot"
export { loadFanficMergeProposal, proposeCanonMerge, saveFanficMergeProposal } from "./fanfic-canon-import"
export type { CanonMergeProposal } from "./fanfic-canon-import"
export { analyzeForeshadowingDebt } from "./foreshadowing-debt"
export type { ForeshadowingDebtReport } from "./foreshadowing-debt"
export {
  applyBulkDeleteAndAbandon,
  applyCleanupIssue,
  cleanupIssueKey,
  ruleBasedCleanupIssues,
  toForeshadowingSummary,
} from "./foreshadowing-cleanup"
export type {
  CleanupApplyAction,
  CleanupIssue,
  ForeshadowingSummary,
} from "./foreshadowing-cleanup"
export { ABANDONABLE_STATUSES, createEmptyForeshadowingStore, getActiveForeshadowings, getForeshadowingWatermark, loadForeshadowingTracker, markAbandoned, saveForeshadowingTracker } from "./foreshadowing-tracker"
export type { Foreshadowing, ForeshadowingStore } from "./foreshadowing-tracker"
export { commitAcceptedDeepChapterDraft, buildManagedChapterDocument, finalizeAcceptedChapter, readManagedChapterForWrite } from "./formal-writeback"
export type { CommitAcceptedDeepChapterDraftInput, FinalizeAcceptedChapterInput } from "./formal-writeback"
export { deleteGenerationHistoryEntry, listGenerationHistory, saveGenerationHistoryEntry } from "./generation-history"
export type { GenerationHistoryEntry } from "./generation-history"
export { OUTLINE_GENRE_CODES } from "./genre-codes"
export { buildGoldenThreeChapterDirective, detectGoldenThreeChapterRequest } from "./golden-three-chapters"
export type { GoldenThreeChapterRequest } from "./golden-three-chapters"
export { NOVEL_NODE_TYPE_LABELS, NOVEL_RELATION_LABELS, narrativeEventsToGraphNodes, narrativeEventsToGraphEdges } from "./graph-adapter"
export { queryInspectorState } from "./inspector-query"
export type { InspectorSnapshot } from "./inspector-query"
export { buildInteractiveExport, exportInteractiveHtml, exportInteractiveInk, validateInteractiveGraph } from "./interactive-film-graph"
export type { InkDiagnostic, InkExportResult, InkNodeKind, InteractiveEdge, InteractiveNode, InteractiveStoryGraph } from "./interactive-film-graph"
export { loadInteractiveGraph, loadPlaySession, savePlaySession } from "./interactive-io"
export { graphToJsonCanvas, jsonCanvasToGraph, parseJsonCanvas, previewJsonCanvasImport, serializeJsonCanvas } from "./json-canvas-interop"
export type { GraphToJsonCanvasOptions, JsonCanvasBackgroundStyle, JsonCanvasDocument, JsonCanvasEdge, JsonCanvasEdgeMeta, JsonCanvasEnd, JsonCanvasFileNode, JsonCanvasGroupNode, JsonCanvasImportPreview, JsonCanvasLinkNode, JsonCanvasNode, JsonCanvasNodeBase, JsonCanvasNodeMeta, JsonCanvasNodeType, JsonCanvasParseResult, JsonCanvasSide, JsonCanvasTextNode } from "./json-canvas-interop"
export { assertInvariantsNotDisabled, pickInvariantOverrides } from "./kb-governance"
export { collectKbMetrics, collectKbMetricsLive } from "./kb-observability"
export {
  ASSET_LIBRARY_DIRNAME,
  AssetLibraryStoreError,
  assetLibraryFilePath,
  loadAllAssetLibrarySnapshots,
  loadAssetLibrarySnapshot,
  saveAssetLibraryArtifact,
} from "./asset-library-store"
export { loadAssetLibraryArtifact } from "./asset-library-store"
export type { AssetLibrarySnapshot, AssetLibraryStoreDeps } from "./asset-library-store"
export { mapDecisionGateToRunStatus, recordChapterGateEvidence } from "./deep-chapter-gate-evidence"
export type { ChapterGateEvidenceDeps, ChapterGateEvidenceInput, ChapterGateEvidenceResult } from "./deep-chapter-gate-evidence"
export type { KbMetrics, MetricSample } from "./kb-observability"
export { goldenCoverageOf, goldenKbShadowCases, runKbShadowArmsIfConsented } from "./kb-shadow-wiring"
export { repairMarkdownFormatWithAi } from "./markdown-quality-ai-repair"
export { finalizeStructuredMarkdownMessage } from "./markdown-quality-finalizer"
export { canonicalizeContextPackForHash, formatMeasurementFingerprintSummary } from "./measurement-fingerprint"
export type { MeasurementFingerprint } from "./measurement-fingerprint"
// §GAP-90-04 全书级 style_stats rollup + 机械层 slop / 行为 / 改写腔 / 结构信号（mechanical-slop-detector 显式导出）
export {
  SLOP_CLASSIFY_BLOCK_THRESHOLD,
  SLOP_CLASSIFY_WARN_THRESHOLD,
  STYLE_STATS_DEGRADED_AVG,
  STYLE_STATS_MIN_CHAPTERS,
  bookStyleStatsToText,
  cavityPatternPenalty,
  characterActionsToText,
  classifySlop,
  detectCharacterActions,
  detectChorusSing,
  detectSilentStretch,
  overCorrectionReport,
  overCorrectionToText,
  rollupStyleStats,
  slopReportToText,
  slopScore,
} from "./mechanical-slop-detector"
export type {
  BookStyleStats,
  CharacterActionHit,
  ChorusHit,
  OverCorrectionReport,
  SilentStretch,
  SlopHit,
  SlopReport,
} from "./mechanical-slop-detector"
export { loadMemoryCenterData } from "./memory-center"
export type { MemoryCenterData, MemoryCenterFilePreview, MemoryCenterSnapshotCard } from "./memory-center"
export {
  NOVEL_ROLE_TEMPERATURES,
  getNovelRoleTemperature,
  resolveDefaultModel,
  resolveModelConfig,
  resolveNovelModel,
  resolveOptionalRoleModel,
} from "./model-resolver"
export type {
  ModelResolverStoreSnapshot,
  NovelRoleTemperatureKey,
  NovelTaskType,
  OptionalNovelRoleTask,
} from "./model-resolver"
export { configureMonaco } from "./monaco-loader"
export { testNovelModel } from "./novel-model-test"
export type { TestableNovelModelTask } from "./novel-model-test"
export { acceptFindingRewriteDraft, blockDeepChapterSession, buildLifecycleStatus, buildNextStatus, completeDeepChapterSession, computeChaseDebtState, createNovelSessionId, getExternalDraftRevisionCount, getManagedDraftAdoptionGate, isActiveChatDeepChapterSession, loadNovelSessionStatus, markExternalDraftAcceptedInStatus, markSessionInterrupted, novelSessionStatusPath, pauseDeepChapterSession, persistDeepChapterCheckpoint, recordArcSettlement, rejectDeepChapterDraft, rejectFindingRewriteDraft, requireManagedDeepChapterDraft, resolveInterruptedSessionResumeCheckpoint, resolveStatusResumeCheckpoint, saveNovelSessionStatus, setCanonMigrationMode, startDeepChapterSession, subscribeStatusJson, syncExternalDraftToSessionStatus, updateChaseDebtStatus, writeFindingRewriteDraft, appendStageMetric } from "./novel-session-status"
export type { ArcSettlementRecord, ChaseDebt, ChaseDebtEvent, ChaseDebtStatus, ChaseDebtType, ExternalDraftStatusEntry, MarkExternalDraftAcceptedInput, NovelSessionStatus, RecordArcSettlementInput, StageMetricEntry, SyncExternalDraftStatusInput, RouteShellMode, AntiAiMode, CanonMigrationMode } from "./novel-session-status"
export { OUTLINE_FIND_CHAPTER_INTENTS, buildOutlineFindProtocol, shouldIncludeOutlineFindProtocol, stripOutlineFindProtocol } from "./outline-find-protocol"
export { OUTLINE_SECTION_GENERATION_CONFIGS, addOutlineTaskToSourceList, buildOutlineGenerationPrompt, createOutlineIngestTask, generateOutlineFile, generateOutlineFileMultiAgent, hasOutlineForRefinement, openGeneratedOutline, runBulkOutlineIngest, runOutlineGenerationTask, runOutlineIngestTask, runOutlineRefinementTask, startOutlineIngestTask } from "./outline-generation"
export type { OutlineRefinementWriteMode, OutlineSectionGenerationKey } from "./outline-generation"
export { OUTLINE_IMPORT_EXTENSIONS, collectOutlineImportCandidatesFromFolder, importOutlineCandidates, importOutlineFiles } from "./outline-import"
export type { OutlineImportCandidate } from "./outline-import"
export { CHANNELS, getMainGenreLabel } from "./outline-genres"
export type { ChannelGenre, MainGenre, SubGenre } from "./outline-genres"
// outline-model 家族（R-19）：使「load → 判空 → flatten」在 barrel 内自洽。
export { OUTLINE_MODEL_SCHEMA_VERSION, computeOutlineModelDigest, emptyOutlineModel, findOutlineChapter, flattenOutlineChapters, normalizeOutlineModel, normalizeOutlinePov, outlineChapterId, outlineModelContentKey, parseOutlineChapterId, validateOutlineModel } from "./outline-model"
export type { OutlineModel, OutlineModelChapter, OutlineModelForeshadow, OutlineModelProse, OutlineModelValidation, OutlineModelVolume } from "./outline-model"
export { parseOutlineMarkdownToModel } from "./outline-model-parse"
export type { OutlineModelParseSignals, OutlineModelParseSource, ParseOutlineModelOptions, ParsedOutlineModel } from "./outline-model-parse"
export { OUTLINE_MODEL_FILENAME, OUTLINE_MODEL_MIGRATIONS, OutlineModelStoreError, loadOutlineModel, outlineModelFilePath, saveOutlineModel } from "./outline-model-store"
export type { OutlineModelLoadResult, OutlineModelMigration, OutlineModelStoreDeps } from "./outline-model-store"
export { checkFinaleVolumeDiscipline, isLikelyChapterOutline, summarizeChapterOutlineQuality } from "./outline-quality-check"
export { THRILL_CHECKPOINT_LABELS, THRILL_CHECKPOINT_ORDER, getOutlineThrillSoftGateRuntimeStatus, isThrillSoftGateAcknowledged, thrilAckChapterKey } from "./outline-thrill-checkpoints"
export type { ThrillCheckStatus } from "./outline-thrill-checkpoints"
export { DEFAULT_OUTLINE_FOLDERS } from "./outline-workbench"
export { DEFAULT_PERSONA_IDS, PERSONA_CATALOG, runPersonaCritique } from "./persona-sidecar-runner"
export type { PersonaCritiqueResult, PersonaId } from "./persona-sidecar-runner"
export { buildChapterPlan } from "./planning"
export type { ChapterPlanView, ParticlePlanItem, PlanDimensionSlice, StateDeltaPlanItem } from "./planning"
export { createDefaultNovelProjectMeta, inspectNovelProjectMeta, loadNovelProjectMeta, saveNovelProjectMeta } from "./project-meta"
export type { NovelProjectMeta, NovelProjectMetaState } from "./project-meta"
export { PROMPTS } from "./prompt-templates"
// §GAP-90-07 配角 recent_cast（related-chapters additive 导出）
export { recentCast, renderCastIntros } from "./related-chapters"
export type { CharacterAppearance, RecentCastEntry } from "./related-chapters"
export { resolveResidualCampaignFields } from "./residual-campaign"
export type { ResidualCampaignNovelConfigSlice, ResidualCampaignResolvedFields } from "./residual-campaign"
export {
  checkConsistency,
  resolveReviewGateKey,
  reviewChapter,
  runAuditTriadPreflight,
  runContinuityMechanicalPreflight,
} from "./review-adapter"
export type { AuditTriadPreflightOptions, NovelReviewResult, ReviewChapterOptions } from "./review-adapter"
export { formatReviewJobStatusLine, getReviewJobUiModel } from "./review-job-ui"
export type { ReviewJobUiModel } from "./review-job-ui"
export { resolveReviewModel } from "./review-model"
export { CALIBRATED_DIMENSION_WEIGHTS, CALIBRATED_SEVERITY_DEDUCTION, scoreReviewResults } from "./review-scoring"
export type { ReviewScoringOptions } from "./review-scoring"
export { persistRevisionFeedbackForChapter, pickRevisionFeedbackFromLintResults } from "./revision-feedback"
export {
  generateMultiQueries,
  novelMixedSearch,
  searchPlot,
  applySearchRecipe,
  SEARCH_RECIPES,
  SEARCH_RECIPE_IDS,
  isSearchRecipeId,
  charShingleJaccard,
  getCharShingles,
  mmrRerank,
  nodeDistanceRerank,
} from "./search-adapter"
export type {
  SearchRecipeId,
  SearchRecipeConfig,
  MmrOptions,
  NodeDistanceOptions,
  ApplyRecipeOptions,
} from "./search-adapter"
export { buildDeAiSnapshot, buildWritingSnapshot, loadFavorites, saveFavorites } from "./skill-favorite"
export type { FavoriteSkillConfig, FavoriteSkillEntry, FavoriteSkillLibrary, FavoriteSkillSnapshot, FavoriteSkillSource } from "./skill-favorite"
export { DEFAULT_SKILL_PRIORITY, SKILL_KIND_LABELS, SKILL_MODE_LABELS, SKILL_STAGE_LABELS, normalizeUserSkill } from "./skill-library"
export type { SkillCategory, SkillKind, SkillMode, SkillStage, UserSkill } from "./skill-library"
export { SKILL_ROUTE_CATEGORY_IDS, filterSkillsForSkillRoute, filterSkillsForSkillRoutes, inferSkillRoute } from "./skill-route"
export type { SkillRoute } from "./skill-route"
export { collectExplicitSkills, getOutlineSkillNames, getWritingSkillNames, resolveAvailableSkillsByNames, resolveSkillReference, uniqueSkillsById } from "./skill-route-registry"
export { readSoulDoc, writeSoulDoc } from "./soul-doc"
export { startNovelReviewRun } from "./start-review-run"
export { startSixDimensionReviewRun } from "./start-six-dimension-review-run"
// §GAP-89-01 滚动规划指南针 + 完结六项清单（ainovel architect-long 模式吸收）
export {
  checkCompleteBookAllowed,
  collectCompletionChecklistInput,
  createEmptyStoryCompass,
  evaluateCompletionChecklist,
  loadStoryCompass,
  saveStoryCompass,
  updateCompass,
  COMPLETION_CHECKLIST_IDS,
  FINALE_NO_NEW_HOOKS,
  PADDING_TRAP,
  PREMATURE_ENDING_TRAP,
} from "./story-compass"
export type {
  CompassUpdate,
  CompleteBookVerdict,
  CompletionChecklistInput,
  CompletionChecklistItem,
  CompletionChecklistItemId,
  CompletionChecklistResult,
  CompletionInputCollectDeps,
  CompletionInputCollectOptions,
  StoryCompass,
} from "./story-compass"
// §GAP-89-01 收官卷自动完结判定（volume.ts 配套 story-compass）
export { checkFinaleAutoComplete, getChapterVolumes, parseVolumeMeta } from "./volume"
export type { FinaleAutoCompleteInput, VolumeMeta } from "./volume"
export {
  formatSegmentSummariesForContext,
  hasVolumeOrArcSummaryKeys,
  loadSegmentSummaries,
  saveSegmentSummaries,
  saveSegmentSummariesChecked,
  segmentIndexForChapter,
  segmentRange,
  segmentSummariesFilePath,
} from "./segment-summary"
export type { FormatSegmentSummariesOptions, SegmentSummaries } from "./segment-summary"
// §GAP-89-02 四级上下文压缩 + 恢复包 + 熔断器（ainovel ctxpack 模式吸收）
export {
  allowHalfOpenProbe,
  buildRestorePack,
  compactContextSections,
  createCompactBreaker,
  createCompactWatchdog,
  estimateCompactTokens,
  feedCompactHeartbeat,
  pollCompactWatchdog,
  recordCompactFailure,
  recordCompactSuccess,
  CONTEXT_DROP_ORDER,
  DEFAULT_COMPACT_FAILURE_THRESHOLD,
  DEFAULT_COMPACT_HALF_OPEN_ROUNDS,
  PROTECTED_COMPACT_FIELDS,
  RESTORE_PACK_BUDGET_CHARS,
} from "./context-compact"
export type {
  CompactBreakerState,
  CompactGap,
  CompactLevel,
  CompactOptions,
  CompactResult,
  CompactWatchdog,
  RestorePackInput,
} from "./context-compact"
export { buildTaskDirective, routeTask } from "./task-router"
export type { NovelTaskIntent, TaskRouteResult } from "./task-router"
export { getTimelineEvents } from "./timeline"
export type { TimelineEntry } from "./timeline"
export { applyTaskSkillOverride, isTaskPromptKey, resolveTaskExtraPrompt, resolveTaskSkillNames } from "./task-customization"
export type { TaskSkillOverrideResult } from "./task-customization"
export { DEFAULT_BUILTIN_WRITING_SKILLS, getBuiltinSkillIds } from "./skill-seed"
export {
  PROJECT_ROOT_TOKEN,
  USER_ASSET_ROOT_TOKEN,
  USER_SKILL_CONFIG_FILE,
  WRITING_SKILL_KIND_OPTIONS,
  WRITING_SKILL_MODE_OPTIONS,
  WRITING_SKILL_STAGE_OPTIONS,
  cloneSkillAsEditable,
  createBlankWritingSkill,
  createSkillCategory,
  deleteSkillCategory,
  deleteWritingSkill,
  ensureBuiltinSkills,
  exportSkillToJson,
  exportSkillToMarkdown,
  importSkillFromJson,
  importSkillFromMarkdown,
  importSkillMarkdownIntoConfig,
  importWritingSkill,
  loadAllLinkedSkillsContent,
  loadLinkedSkillContent,
  loadUserSkillConfig,
  moveSkillToCategory,
  normalizeUserSkillConfig,
  renameSkillCategory,
  reorderSkillCategories,
  resolveEnabledWritingSkills,
  saveUserSkillConfig,
  setWritingSkillEnabled,
  touchSkillUsage,
  updateWritingSkill,
  upsertWritingSkills,
} from "./user-skill-store"
export type { LoadLinkedSkillOptions, UserSkillConfig } from "./user-skill-store"
export {
  USER_ASSET_REF_FILE,
  USER_ASSET_REF_SCHEMA_VERSION,
  USER_ASSET_ROOT,
  assertReferenceOnlyAssets,
  findExecutableAssets,
  hasExecutableExtension as hasUserAssetExecutableExtension,
  hasUserAssetRef,
  isProjectLocalAssetPath,
  loadUserAssetRefs,
  normalizeUserAssetRef,
  saveUserAssetRefs,
  upsertUserAssetRef,
  userAssetRefsPath,
} from "./user-asset-domain"
export type { UserAssetKind, UserAssetRef, UserAssetRefFile, UserAssetTrustLevel } from "./user-asset-domain"
export { buildSignedWebhookRequest, dispatchNotify, verifyWebhookSignature } from "./webhook-notifier"
export type { NotifyEvent, NotifyEventType } from "./webhook-notifier"
export {
  buildWritingStyleContext,
  buildWritingStyleVoiceGuide,
  createWritingStylePreset,
  deleteWritingStylePreset,
  duplicateWritingStylePreset,
  getEnabledWritingStyle,
  loadWritingStyleStore,
  saveWritingStyleStore,
  setEnabledWritingStyle,
  updateWritingStylePreset,
  upsertWritingStylePreset,
} from "./writing-style-store"
export type {
  BuildWritingStyleContextOptions,
  CreateWritingStylePresetInput,
  UpdateWritingStylePresetPatch,
  WritingStylePreset,
  WritingStyleProfilePatch,
  WritingStyleStore,
  WritingStyleVoiceGuide,
} from "./writing-style-store"
export { splitNovelIntoChapters, splitNovelTextToChapters } from "./book-analysis/analysis-engine"
export type { SplitChaptersResult, SplitNovelTextChapter } from "./book-analysis/analysis-engine"
export { importBookAnalysisSkillsAsAuras } from "./book-analysis/aura-adapter"
export type { ImportedBookAnalysisAura } from "./book-analysis/aura-adapter"
export { loadBookLibrary } from "./book-analysis/library-store"
export type { BookLibrary, BookLibraryEntry } from "./book-analysis/types"
export { deleteOrphanAurasForBook } from "./book-analysis/aura-cleanup"
export { persistCharacterToDisk } from "./book-analysis/character-disk-store"
export { extractCharactersFromChapters, extractSingleCharacter } from "./book-analysis/character-extraction-engine"
export type { CharacterExtractionInput } from "./book-analysis/character-extraction-engine"
export { llmRecognizeCharacters } from "./book-analysis/character-llm-recognizer"
export { loadBookAnalysisLibraryState, toBookAnalysisResult } from "./book-analysis/library-state"
export type { BookAnalysisAuraBindingSummary, BookAnalysisLibraryBook, BookAnalysisLibraryState } from "./book-analysis/library-state"
export { saveRecognizedCharacters } from "./book-analysis/recognized-character-store"
export { loadBookAnalysisResult } from "./book-analysis/result-loader"
export { extractSingleProfile } from "./book-analysis/simple-extraction-engine"
export type { SingleProfileInput } from "./book-analysis/simple-extraction-engine"
export { generateSkillsForCharacters } from "./book-analysis/skill-generator"
export { analyzeWritingStyle } from "./book-analysis/style-extraction-engine"
export type { AnalyzeWritingStyleOptions } from "./book-analysis/style-extraction-engine"
export { loadDepthPreference, saveDepthPreference } from "./book-analysis/depth-preference"
export { STYLE_DIMENSIONS } from "./book-analysis/style-prompts"
export { attachTaskPersistence, loadTaskSummaries } from "./book-analysis/task-persistence"
export type { AnalysisDepth, BookAnalysisConfig, BookAnalysisMetadata, BookAnalysisProgress, BookAnalysisResult, BookAnalysisStage, BookAnalysisTask, BookStyleProfile, CharacterSkill, ExtractedCharacter, PersonalityProfile, RecognizedCharacter, SixDimensionProgressItem, SixDimensionStatus } from "./book-analysis/types"
export { loadClassificationConfig, resolveRouteRule } from "./classification/classification-loader"
export { applyRouteRules } from "./classification/route-applier"
export { detectArcProgression } from "./craft/arc-tracker"
export type { ArcProgressionInput, ArcProgressionResult } from "./craft/arc-tracker"
// R9（Round-9 用户可达性修复）：检索簇字面直出（devteam-r9 9/10 扣分项整改——此前仅经 context-engine
// 转发，字面核验 exit:1）。唯一定义点仍在 ./context-retrieval；engine 侧 wrapper（gap 注入转发）保留，
// 与此前 re-export 行并存，行为零变化（wrapper 默认 contextGapsActive=false 直调原函数）。
// F11-5（Round-11 开发维度 hygiene 契约化）：5 别名是版本化公开面（gap-bypassed 检索原语），
// 消费者契约 = 诊断/外部工具链 + 同一对象行为 spec（context-barrel-alias.spec.ts）。
// 生产写作链刻意走 engine wrapper（gap 注入为默认语义），故不设生产调用点——
// 增设调用点将绕过 gap 注入，属于行为变更而非 hygiene 修复。此处以契约注释 + spec 锁面关闭残留。
// ISS-20260709-038 去孪生：searchRelevantContent* 别名现为 Unified 同一对象（已废弃别名，
// import 面不变；见 context-retrieval.ts）。其余别名仍为检索簇源函数同一对象。
export { computeIrrelevantRatio as computeIrrelevantRatioFromRetrieval, searchRelevantContent as searchRelevantContentFromRetrieval, searchRelevantContentUnified as searchRelevantContentUnifiedFromRetrieval, runVectorSearchForContext as runVectorSearchForContextFromRetrieval, searchGraphRelevantContent as searchGraphRelevantContentFromRetrieval } from "./context-retrieval"
// F8 (Round-8 断链修复): control-kernel 纯函数路由面公开（13 分支互斥 route() + firstFailedGate；类型别名避 barrels 既有名）
export { route as routeControlState, firstFailedGate } from "./control-kernel"
export type { RoutePhase, RouteStage, GateVerdict, RouteGates, ArcBoundary, PlanningTier, WarnAnnotation, RouteAction, ArcTransitionStep, RouteRole, Instruction as RouteInstruction, ControlState as RouteControlState, RouteShellMode as KernelRouteShellMode, AntiAiMode as KernelAntiAiMode } from "./control-kernel"
// F8 (Round-8 断链修复): stage-output-journal 编排面缓存公开（chat-panel 默认启用落盘 deps；isExpired 别名避 confirm-gate/isExpired 碰撞）
export { JOURNAL_DIR_NAME, JOURNAL_TTL_MS, JOURNAL_SCHEMA_VERSION, setJournalTtlMs, sanitizeJournalTtlMs, effectiveJournalTtlMs, journalDirPath, journalFilePath, parentDir, defaultStageJournalDeps, buildStageJournalRuntime, computeInstructionDigest, buildStageRecord, parseJournalLines, findLatestRecord, serializeRecord, saveJournalEntry, loadJournalEntry, resolveStageOutput, isExpired as isStageRecordExpired } from "./stage-output-journal"
export type { StageOutputRecord, StageJournalDeps, StageJournalRuntime, StageCacheLookup } from "./stage-output-journal"
export { ARC_STAGE_VALUES, isArcStage } from "./craft/canon-craft-fields"
export type { ArcStage } from "./craft/canon-craft-fields"
export type { CompiledTechniqueRegistry, HookTypeEntry, TechniqueRulePack } from "./craft/technique-compiler"
export type { QuantifiedHit, TensionSample, ThrillQuantifierResult } from "./craft/thrill-quantifier"
export { actionTypeIcon, actionTypePhrase, actionTypePhraseOnly, actionTypeShortLabel } from "./story-simulation/action-type-utils"
export { interviewAgent } from "./story-simulation/agent-interview"
export { buildAgents } from "./story-simulation/agent-profile-builder"
export { exportDraft } from "./story-simulation/draft-export"
export { importDraftToChapters } from "./story-simulation/draft-importer"
export { generateDynamicEventPool } from "./story-simulation/event-pool-generator"
export { clearBinding, loadBinding, saveBinding } from "./story-simulation/framework-binding"
export { deleteFramework, deleteSimulationResult, loadFrameworks, loadSimulationResults, saveFramework, saveSimulationResult } from "./story-simulation/framework-store"
export { exportInterview } from "./story-simulation/interview-export"
export { deleteInterview, loadInterviews, saveInterview } from "./story-simulation/interview-store"
export type { SavedInterview } from "./story-simulation/interview-store"
export { exportReport } from "./story-simulation/report-export"
export { runSimulation } from "./story-simulation/simulation-engine"
export type { SimulationCallbacks } from "./story-simulation/simulation-engine"
export { generateSimulationReport } from "./story-simulation/simulation-report-agent"
export { deserializeSimulationSnapshot, serializeSimulationState } from "./story-simulation/simulation-serializer"
export type { SerializedSimulationSnapshot } from "./story-simulation/simulation-serializer"
export { generateStoryDraft } from "./story-simulation/story-draft-generator"
export { extractStoryContent } from "./story-simulation/story-extractor"
export { generateStoryFramework } from "./story-simulation/story-framework-generator"
export { MODE_VISUAL_INFO, WORD_BUDGET_PRESETS } from "./story-simulation/types"
export type { AgentActionType, AgentChatMessage, AgentRelation, CharacterAnalysis, DirectorEvaluation, DirectorScore, ExtractionResult, FrameworkBinding, NovelAgent, RumorEvent, SimulationBranch, SimulationDebugTrace, SimulationHistoryEntry, SimulationMode, SimulationReport, SimulationResultStatus, SimulationResumePoint, SimulationState, StagedEventPool, StoryBranch, StoryDraft, StoryFramework, StoryNode, TimelineEvent } from "./story-simulation/types"
export {
  createMultiPovMesh,
  detectPovIntersections,
  generateConvergencePack,
  sliceContextForPov,
} from "./story-simulation/multi-pov-mesh"
export type {
  MultiPovMesh,
  PovThread,
  UpcomingSceneDescriptor,
  PovIntersection,
} from "./story-simulation/multi-pov-mesh"
export {
  verifyPovEpistemicIntegrityWithSlm,
} from "./ollama-slm-adapter"
export type {
  EpistemicCheckResult,
} from "./ollama-slm-adapter"

// F-002 技能包离线协议客户端（TASK-005/006 + Phase 3 人工复核与声明式 SKILL.md 导出）：app 层只能经 barrel 进入 novel 领域。
export {
  SKILL_BUNDLE_ALLOWED_EXTENSIONS,
  SKILL_BUNDLE_EXECUTABLE_EXTENSIONS,
  SKILL_BUNDLE_MAX_BYTES,
  SKILL_BUNDLE_MAX_ENTRIES,
  SKILL_BUNDLE_SCHEMA,
  SKILL_BUNDLE_SCHEMA_VERSION,
  SKILL_BUNDLE_TRUST_REVIEWED,
  SKILL_BUNDLE_TRUST_UNTRUSTED,
  canExportDeclarativeSkillMd,
  exportDeclarativeSkillMd,
  exportSkillBundle,
  hasExecutableExtension,
  importSkillBundle,
  isAllowedBundleEntry,
  listInstalledSkillBundles,
  setSkillBundleReviewStatus,
  summarizeImportGate,
  validateBundleEntryName,
  validateManifestShape,
  verifySkillBundle,
} from "./skill-bundle-client"
export type {
  BundleEntryVerdict,
  BundleFileRef,
  DeclarativeSkillMdExportGate,
  DeclarativeSkillMdExportGateInput,
  SkillBundleAllowlist,
  SkillBundleDeclarativeExportResult,
  SkillBundleExportResult,
  SkillBundleImportResult,
  SkillBundleInstalledEntry,
  SkillBundleManifest,
  SkillBundleReviewResult,
  SkillBundleTrustLevel,
  SkillBundleVerifyResult,
} from "./skill-bundle-client"

// F-004 云端备份客户端（TASK-007/008）：同上，供 CloudBackupPanel 使用。
export {
  CONFLICT_DEFAULT_RESOLUTION,
  CONFLICT_PREFIX,
  CREDENTIAL_REF_PREFIX,
  DEFAULT_SYNC_ENABLED,
  FORBIDDEN_REMOTE_SEGMENTS,
  LOCAL_SYNC_ENDPOINT,
  SYNC_CONFIG_FILE,
  SYNC_CONFIG_KEYS,
  SYNC_JOURNAL_FILE,
  SYNC_SCHEDULE_INTERVALS,
  cloudBackupStatus,
  configureCloudBackup,
  conflictFileName,
  decidePull,
  isRemoteKeyAllowed,
  isSyncScheduleInterval,
  listCloudConflicts,
  pullCloudBackup,
  pushCloudBackup,
  readCloudBackupConfig,
  readSyncSchedulerStatus,
  runSyncNow,
  startSyncScheduler,
  stopSyncScheduler,
  summarizeConflict,
  testCloudBackup,
  validateSyncConfig,
} from "./sync-client"
export type {
  GitHubConfig,
  PullDecision,
  RevisionState,
  SyncConfig,
  SyncConfigFile,
  SyncConflict,
  SyncPullResult,
  SyncPushResult,
  SyncSchedule,
  SyncScheduleIntervalMinutes,
  SyncSchedulerStatus,
  SyncStatus,
  SyncTargetKind,
  SyncTestResult,
  SyncTickResult,
} from "./sync-client"

// ── 写入确认门（src-tauri/src/agent_gate.rs 的 TS 镜像）────────────────────
export {
  GATE_TIMEOUT_MS,
  LOOP_WINDOW_MS,
  LOOP_THRESHOLD,
  PROTECTED_PREFIXES,
  DESTRUCTIVE_OPS,
  DERIVED_ROOTS,
  GATE_CONFIRM_PREFIX,
  GATE_DENIED_PREFIX,
  DEFAULT_GATE_RESOLUTION,
  REBUILD_CLASSES,
  GATE_DECISIONS,
  GATE_ACTORS,
  classifyRebuildClass,
  effectiveDecision,
  hitCriteria,
  isDestructiveOp,
  isProtectedTarget,
  normalizeGateTarget,
  parseGateError,
} from "./confirm-gate/gate-classify"
export type {
  GateActor,
  GateDecision,
  GateOutcome,
  LoopState,
  ParsedGateError,
  PendingGate,
  RebuildClass,
} from "./confirm-gate/gate-classify"
export {
  classifyGate,
  confirmGate,
  fetchLoopState,
  isExpired,
  listPendingGates,
  rejectGate,
  remainingWindowMs,
  resolveGate,
  resumeAfterHalt,
  timeoutSeconds,
} from "./confirm-gate/gate-client"

// ── 快照时间机器（src-tauri/src/snapshot_timemachine.rs 的 TS 镜像）─────────
export {
  PROJECTION_STATUS_FILE,
  SNAPSHOT_DIR,
  STATUS_FILE,
  TIMELINE_PAGE_SIZE,
  hasNextPage,
  listSnapshotChain,
  nextOffset,
  previewSnapshotPoint,
  restoreSnapshotAtomic,
  restoreSucceeded,
} from "./time-machine/timeline-client"
export type {
  CanonVerifyOutcome,
  FieldDiff,
  RestoreOutcome,
  SnapshotChain,
  SnapshotDiff,
  SnapshotMeta,
  StateDiff,
} from "./time-machine/timeline-client"
export {
  TRUTH_SURFACE_FILES,
  changedWorldStates,
  diffTotals,
  formatBytes,
  formatFieldDiff,
  isEmptyDiff,
  touchesTruthSurface,
  truncateValue,
} from "./time-machine/snapshot-diff"
export type { DiffTotals } from "./time-machine/snapshot-diff"

// ── 技能包交换（F-006：本地单文件 .nbskill.json，无市场/无账号/无网络）──────────
export {
  NBSKILL_PACK_EXTENSION,
  NBSKILL_PACK_KIND,
  NBSKILL_PACK_SCHEMA_VERSION,
  NBSKILL_PACK_SCHEMA_VERSION_V2,
  NBSKILL_PACK_SUPPORTED_SCHEMA_VERSIONS,
  PACK_NAME_PATTERN,
  PACK_TOOL_CATEGORIES,
  PACK_TOOL_NAME_PATTERN,
  PACK_TRUST_LEVELS,
  formatIssuePath,
  isAllowedToolCategory,
  packFileName,
  nbskillPackSchema,
  packPromptSpecSchema,
  packToolSpecSchema,
  parseNbskillPack,
} from "./skill-pack/pack-format"
export type {
  NbskillPack,
  PackPromptSpec,
  PackToolCategory,
  PackToolSpec,
  PackTrustLevel,
  PackValidationCode,
  PackValidationIssue,
  PackValidationResult,
} from "./skill-pack/pack-format"
export {
  CREDENTIAL_KEY_PARTS,
  buildPack,
  isCredentialLikeKey,
  serializePack,
  stripCredentialKeys,
  stripCredentialLines,
} from "./skill-pack/pack-export"
export type { ExportOptions, ExportResult, PackExportWarning } from "./skill-pack/pack-export"
export {
  importNbskillPack,
  importedSkillsOf,
  importedSkillsTargetFile,
} from "./skill-pack/pack-import"
export type {
  ImportContext,
  ImportFailure,
  ImportResult,
  ImportSuccess,
} from "./skill-pack/pack-import"
export {
  TRUST_LEVELS,
  TRUST_ORIGINS,
  classifyTrustLevel,
  importEvidence,
  isTrustLevel,
  mayEnterCanonTruth,
} from "./trust-authority"
export type { TrustEvidence, TrustLevel, TrustOrigin } from "./trust-authority"

// ── 事务式批量替换（F-007：确定性字面量替换 + 写前门预检 + 事务回滚）──────────
export {
  MAX_FILES_PER_BATCH,
  assessSafety,
  changedFilesOnly,
  diffLines,
  summarize,
} from "./batch-replace/diff-model"
export type {
  DiffSummary,
  FileDiffModel,
  LineDiffEntry,
  SafetyIssue,
  SafetyIssueCode,
  SafetyVerdict,
} from "./batch-replace/diff-model"
export {
  BATCH_REPLACE_OP,
  applyBatchReplace,
  buildEdgesFromPlan,
  isGateDenied,
  isGateRequireConfirm,
  isPlanBlockedByCanonGate,
  isTransactionRolledBack,
  preflightCanonEdgeGate,
  previewBatchReplace,
} from "./batch-replace/plan-client"
export type {
  ApplyReport as BatchReplaceApplyReport,
  BatchReplaceRequest,
  ReplaceRule,
} from "./batch-replace/plan-client"
export type { PreWriteGateCode, PreWriteGateState } from "./canon-pre-write-gate"

// ── 波1 共识计划（GLM/DeepSeek/Qwen）：EB 底座公共导出（novel-public） ──
export {
  RUN_EVENT_LEDGER_SCHEMA_VERSION,
  RUN_EVENT_KINDS,
  RUN_EVENT_ACTORS,
  BUDGET_COST_SCHEMA,
  RUN_EVENT_SCHEMA,
  RunEventLedgerError,
  RunEventIntegrityError,
  appendRunEvent,
  appendRunEvents,
  createRunEventLedger,
  recordGateRunEvents,
  checkGateEventCoverage,
  readGateRunPayload,
  gateDisplayStatus,
  gateDisplayLabel,
  sliceRunEvents,
  eventsByReplayId,
  listReplayIds,
  aggregateBudgetCost,
  latestEventOf,
} from "./run-event-ledger"
export type {
  RunEvent,
  RunEventInput,
  RunEventKind,
  RunEventActor,
  BudgetCost,
  RunEventLedger,
  GateEventCoverage,
  GateDisplayStatus,
  RunEventFilter,
  BudgetCostSummary,
} from "./run-event-ledger"
export {
  PROMPT_ARTIFACT_REGISTRY_SCHEMA_VERSION,
  PROMPT_ARTIFACT_SCHEMA,
  PromptArtifactRegistryError,
  artifactToEventRefs,
  bindGateRunLineage,
  checkPromptLineageCoverage,
  comparePromptVersions,
  computePromptTemplateHash,
  createPromptArtifactRegistry,
  lineageOfGateRunEvent,
  missingTestRefs,
  registerPromptArtifact,
  resolvePromptArtifact,
} from "./prompt-artifacts"
export type {
  GatePromptLineage,
  PromptArtifact,
  PromptArtifactInput,
  PromptArtifactRegistry,
  PromptLineageCoverage,
} from "./prompt-artifacts"
export {
  DEFAULT_DRAFT_AUTO_ARM_POLICY,
  ADVANCE_MODE_SCHEMA,
  ADVANCE_PHASE_SCHEMA,
  DirectorModeError,
  assertAutoArmNeverAccepts,
  evaluateDraftAutoArm,
  evaluatePhaseExit,
  normalizeAdvanceMode,
  validateAdvanceTransition,
} from "./director-modes"
export type {
  AdvanceMode,
  AdvancePhase,
  AdvancePhaseRunStatus,
  AdvanceTransitionVerdict,
  DraftAutoArmDecision,
  DraftAutoArmPolicy,
  DraftAutoArmTarget,
} from "./director-modes"
export {
  ASSET_LIBRARY_SCHEMA_VERSION,
  LIBRARY_IDS,
  GENRE_BASE_ENTRY_SCHEMA,
  PACING_PATTERN_ENTRY_SCHEMA,
  TITLE_SEED_ENTRY_SCHEMA,
  WORLD_SAMPLE_ENTRY_SCHEMA,
  CHARACTER_ARCHETYPE_ENTRY_SCHEMA,
  RELATIONSHIP_EDGE_ENTRY_SCHEMA,
  RELATIONSHIP_KINDS,
  AssetLibraryError,
  assertArtifactImmutable,
  buildLibraryArtifact,
  computeLibraryHash,
  probeLibraryHealth,
  stableStringify,
  verifyLibraryConservation,
} from "./asset-library"
export type {
  CharacterArchetypeEntry,
  ConservationReport,
  GenreBaseEntry,
  LibraryArtifact,
  LibraryEntry,
  LibraryHealthReport,
  LibraryId,
  PacingPatternEntry,
  RelationshipEdgeEntry,
  RelationshipKind,
  TitleSeedEntry,
  WorldSampleEntry,
} from "./asset-library"
export {
  buildSlotManifest,
  computeQueryHash,
  counterfactualReplay,
  markHitRejection,
} from "./retrieval-trace"
export type {
  CounterfactualReplayCandidate,
  CounterfactualReplayInput,
  CounterfactualReplayResult,
  RetrievalCorpusFilter,
  RetrievalRejection,
  RetrievalRejectionReason,
  RetrievalSlotManifestEntry,
  RetrievalTraceEntry,
} from "./retrieval-trace"
export {
  buildEvidenceSnapshot,
} from "./evidence-snapshot"
export type {
  EvidenceGateCard,
  EvidenceSnapshot,
} from "./evidence-snapshot"
// ── 波2-A：P0 接线批（世界约束门联动 / autoarm 落盘 / 账本持久化） ──────────
export {
  WORLD_CONSTRAINT_PACK_ID,
  WorldConstraintGateError,
  buildWorldConstraintPack,
  parseWorldConstraint,
} from "./world-constraint-gate"
export type {
  ParsedWorldConstraint,
  WorldConstraintKind,
} from "./world-constraint-gate"
export {
  DRAFT_AUTO_ARM_SCHEMA,
  AutoArmStatusError,
  applyDraftAutoArmPatch,
  assertAutoArmPatchNeverAccepts,
  buildDraftAutoArmPatch,
  buildDraftAutoArmRecord,
} from "./auto-arm-status"
export type {
  DraftAutoArmPatch,
  DraftAutoArmStatus,
} from "./auto-arm-status"
export {
  RUN_EVENTS_FILENAME,
  RunEventLedgerStoreError,
  appendRunEventToStore,
  appendRunEventsToStore,
  createFsRunEventLedgerStoreDeps,
  loadRunEventLedgerStore,
  runEventsPath,
} from "./run-event-ledger-store"
export type {
  RunEventAppendInput,
  RunEventLedgerStoreDeps,
} from "./run-event-ledger-store"
// ── 波2-B：P1 数据层批一（标题工坊 / 拆书→aura 单向闭环 / 导演跟进） ──────
export {
  TitleForgeError,
  forgeTitles,
} from "./title-forge"
export type {
  TitleConstraintCheck,
  TitleForgeCandidate,
  TitleForgeReport,
  TitleForgeRow,
  TitleSeedMatchRow,
} from "./title-forge"
export {
  buildBlockingQueue,
  buildDirectorFollowupSnapshot,
  estimateRerunCost,
  propagateStaleness,
} from "./director-followup"
export type {
  BlockingQueueItem,
  DirectorFollowupSnapshot,
  RerunCostEstimate,
  StalenessEdge,
} from "./director-followup"
// ── 波2-C：P1 数据层批二（闭环指标 / 重试差分） ──────────────
export {
  buildCorrectionLoopStats,
} from "./repair-loop"
export type {
  CorrectionLoopGateStat,
  CorrectionLoopStats,
} from "./repair-loop"
export {
  GateRetryDiffError,
  diffGateRunPair,
  diffLatestGateRetries,
} from "./gate-retry-diff"
export type {
  GateRetryDiff,
  GateRunSide,
} from "./gate-retry-diff"
// ── 波3-A：多形态数据层批（题材雷达 / 视觉血缘） ──
export {
  TREND_RADAR_ARTIFACT_SCHEMA_VERSION,
  RADAR_SIGNAL_SCHEMA,
  TrendRadarError,
  buildTrendRadarArtifact,
  probeTrendRadarHealth,
  verifyTrendRadarConservation,
} from "./trend-radar"
export type {
  RadarSignal,
  TrendRadarArtifact,
  TrendRadarHealth,
} from "./trend-radar"
export {
  MARKET_RADAR_STORE_VERSION,
  MARKET_RADAR_GENERATOR_VERSION,
  DEFAULT_MARKET_RADAR_HEAT,
  MAX_MARKET_RADAR_SIGNALS,
  DEFAULT_MARKET_RADAR_CONTEXT_CHARS,
  MarketRadarError,
  createEmptyMarketRadarStore,
  parseLocalMarketText,
  assertPublicHttpUrl,
  loadMarketRadarStore,
  saveMarketRadarStore,
  getMarketRadarHealth,
  importLocalMarketSignals,
  fetchPublicMarketFeed,
  removeMarketRadarSignal,
  clearMarketRadarSignals,
  setMarketRadarUseInContext,
  formatMarketRadarContext,
  buildMarketRadarContext,
} from "./market-radar-store"
export type {
  MarketRadarSourceKind,
  LocalMarketFormat,
  MarketRadarMergeMode,
  MarketRadarErrorCode,
  MarketRadarEntry,
  MarketRadarStore,
  ParseLocalMarketOptions,
  MarketRadarMutateOptions,
  FetchPublicFeedOptions,
} from "./market-radar-store"
export {
  VISUAL_APPLIES_TO,
  VISUAL_ASSET_LINEAGE_SCHEMA,
  VisualLineageError,
  assertVisualAppliesTo,
  buildVisualLineage,
  visualLineageEvents,
  visualLineageEvidenceRefs,
} from "./visual-lineage"
export type { VisualAssetLineage } from "./visual-lineage"
// ── 波2-D：首页/列表只读派生数据源（证据卡接线） ────────────────────────
export {
  buildDashboardEvidenceSnapshot,
  deriveBookHealthSummaries,
  deriveEvidenceGateStatuses,
  deriveSubGateAlerts,
} from "./dashboard-evidence"
export type { BookHealthSummary, SubGateAlertItem } from "./dashboard-evidence"
// ── B3-a：检索分片路由与跨片确定性归并（批准计划 r3 §T5） ────────
export {
  SHARD_KEY_SCHEMA,
  SHARD_MERGE_POLICY_SCHEMA,
  SHARD_RECALL_SPEC_SCHEMA,
  ShardRoutingError,
  applyShardRecall,
  mergeShards,
  resolveShards,
  selectShardItems,
} from "./shard-routing"
export type { Shard, ShardRecallReport, ShardRecallSpec, ShardableItem } from "./shard-routing"
// ── R0-c：运行时 span 面（全链观测，零语义改动） ────────────────────────
export {
  RETRIEVAL_SPAN_CHANNEL,
  RETRIEVAL_SPAN_STAGES,
  RetrievalSpanError,
  assertRetrievalSpanSequence,
  buildRetrievalSpanTraceEntry,
  createRetrievalSpanCollector,
  makeRetrievalSpan,
} from "./retrieval-span"
export type {
  RetrievalSpan,
  RetrievalSpanCollector,
  RetrievalSpanDetail,
  RetrievalSpanSink,
  RetrievalSpanStage,
} from "./retrieval-span"
// ── R0-d：延迟-成本预算账本（单一封顶口径 + 可回退注册表 + λ 初值） ──────────
export {
  DEFAULT_RETRIEVAL_BUDGET,
  LAMBDA_MS_PER_PP_INITIAL,
  LLM_RERANK_TIMEOUT_MS,
  RETRIEVAL_BUDGET_PATHS,
  RETRIEVAL_BUDGET_SCHEMA,
  RETRIEVAL_LAMBDA_INITIAL,
  RETRIEVAL_LAMBDA_SCHEMA,
  RETRIEVAL_SOURCE_TIMEOUT_MS,
  RetrievalBudgetError,
  ZERO_LLM_DEFAULT_BUDGET_MS,
  checkRetrievalBudget,
  createRetrievalBudgetLedger,
  getRetrievalBudgetLedger,
  resetRetrievalBudgetLedger,
} from "./retrieval-budget"
export type {
  RetrievalBudget,
  RetrievalBudgetLedger,
  RetrievalBudgetPath,
  RetrievalBudgetVerdict,
  RetrievalLambda,
} from "./retrieval-budget"

// ── 运动热力图：静态模块地图 + 运行热力遥测（heatmap 视图与诊断共用）
export {
  MODULE_ATLAS,
  buildAtlasIndex,
  moduleEdges,
  moduleLabel,
  moduleStageLabel,
} from "./module-atlas"
export type { ModuleAtlas, ModuleAtlasEntry, ModuleAtlasStage } from "./module-atlas"
export {
  DEFAULT_HEAT_CAPACITY,
  aggregateHeat,
  appendHit,
  heatTotals,
  listUnwiredModules,
  normalizeHeatLevel,
  recordModuleHit,
  setModuleHeatSink,
  stageCoverage,
  toHeatLog,
  withModuleHeat,
} from "./module-heat"
export type {
  HeatLogEntry,
  HeatTotals,
  ModuleHeat,
  ModuleHeatSink,
  ModuleHit,
  StageCoverage,
  UnwiredModule,
  UnwiredReason,
} from "./module-heat"
export {
  MODULE_HEAT_SNAPSHOT,
  heatSnapshotPath,
  loadHeatSnapshot,
  saveHeatSnapshot,
} from "./module-heat-persist"
export type { ModuleHeatSnapshot } from "./module-heat-persist"

// 主控 Agent（阶段 1 基础只读 + 草稿写入，阶段 2 opt-in 确认式写门面）
export {
  MAIN_CONTROL_ANTIGRAVITY_SUBAGENT_TOOL_NAMES,
  MAIN_CONTROL_CLOSURE_TOOL_NAMES,
  MAIN_CONTROL_MCP_WRITE_TOOL_NAMES,
  MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES,
  MAIN_CONTROL_REFERENCE_TOOL_NAMES,
  MAIN_CONTROL_STAGE2_TOOL_MASKS,
  MAIN_CONTROL_SYSTEM_PROMPT,
  MAIN_CONTROL_TOOLS,
  assertTrustedWorkspaceProjectPath,
  createMainControlAntigravitySubagentTools,
  createMainControlClosureTools,
  createMainControlMcpWriteTools,
  createMainControlProjectTools,
  createMainControlReferenceTools,
  parseDraftReceipts,
  resolveWikiPath,
  runMainControlAgent,
} from "./main-control"
export type {
  IsolatedDraftReviewInput,
  IsolatedDraftReviewVerdict,
  MainControlAntigravitySubagentToolDeps,
  MainControlAntigravitySubagentToolName,
  MainControlClosureToolDeps,
  MainControlClosureToolName,
  MainControlDeps,
  MainControlDraft,
  MainControlMcpWriteToolDeps,
  MainControlMcpWriteToolName,
  MainControlProjectLifecycleToolName,
  MainControlProjectToolDeps,
  MainControlReferenceToolDeps,
  MainControlReferenceToolName,
  MainControlResult,
  MainControlStep,
  ProjectLifecycleActivationResult,
  RunMainControlOptions,
} from "./main-control"
export { createMainControlConfirmController } from "./main-control-confirm"
export type {
  MainControlConfirmController,
  MainControlConfirmControllerOptions,
  MainControlConfirmOutcome,
} from "./main-control-confirm"

// 主控 Agent 的真实 LLM 依赖装配（quality deps + 深章流水线）
export {
  createMainControlQualityDeps,
  resolveDeepChapterRunner,
  stripCodeFence,
} from "./main-control-quality"
export type { MainControlQualityOptions } from "./main-control-quality"

// 主控 Agent 运行轨迹与工具证据（回放）
export {
  MAIN_CONTROL_TRACE,
  buildTraceEntries,
  buildTraceSnapshot,
  loadTraceSnapshot,
  saveTraceSnapshot,
  toWorkflowToolCalls,
  traceSnapshotPath,
} from "./main-control-trace"
export type { MainControlTraceActivity, MainControlTraceSnapshot, TraceEntry } from "./main-control-trace"

export {
  EXTERNAL_NODES,
  PIPELINE_STAGES,
  REWORK_EDGES,
  TOOL_TO_STAGE,
  eventToStage,
  projectPipelineMotion,
} from "./pipeline-motion-projection"
export type {
  MotionLogEntry,
  MotionNodeDetail,
  MotionNodeKind,
  MotionNodeProjection,
  MotionNodeState,
  MotionStage,
  PipelineMotionInput,
  PipelineMotionProjection,
  ReworkEdge,
} from "./pipeline-motion-projection"

export {
  projectSettingState,
  loadSettingProjection,
  relationshipEntryId,
  deriveRelationshipEntries,
  buildRelationshipLibraryArtifact,
} from "./setting-projection"
export { migrateRelationshipLibrary } from "./relationship-migration"
export {
  PROMPT_PREVIEW_MAX,
  PROMPT_PREVIEW_SENTINEL,
  groupPromptRegistry,
  listPromptRegistry,
  promptSceneOf,
} from "./prompt-registry"
export type { PromptRegistryEntry, PromptRegistryGroup } from "./prompt-registry"
export type {
  RelationshipMigrationDeps,
  RelationshipMigrationResult,
  RelationshipMigrationStatus,
} from "./relationship-migration"
export type { CastRow, RelationshipEdge, SettingProjection, SettingProjectionLoader } from "./setting-projection"

// ── EPIC 并行线（契约先定，实现由并行任务补齐）──
export { projectMethodologyUsage } from "./methodology-projection"
export type { MethodologyProjection, MethodologyStageRow } from "./methodology-projection"
export {
  NOVEL_SKILL_STAGES,
  groupWorkflowTemplates,
  listWorkflowTemplateRegistry,
} from "./workflow-template-registry"
export type { WorkflowTemplateEntry, WorkflowTemplateGroup } from "./workflow-template-registry"
export { buildSkillPromptCoverage } from "./skill-prompt-coverage"
export type { SkillPromptCoverage, SkillPromptCoverageRow } from "./skill-prompt-coverage"

// ── EPIC 并行线批次二（Closure 叙事结构面 / 代理工作室设置审计）──
export {
  CLOSURE_SOURCE_NARRATIVE,
  CLOSURE_SOURCE_TIMELINE,
  loadClosureProjection,
  projectClosureState,
} from "./closure-projection"
export type {
  ClosureKind,
  ClosureProjection,
  ClosureProjectionLoader,
  ClosureRow,
  ClosureSources,
} from "./closure-projection"
export {
  AGENT_STUDIO_SETTING_CATALOG,
  compareCodePoints,
  projectAgentStudioSettings,
} from "./agent-studio-projection"
export type {
  AgentStudioCatalogEntry,
  AgentStudioProjection,
  AgentStudioProjectionTotals,
  AgentStudioSettingRow,
  AgentStudioSettingStatus,
} from "./agent-studio-projection"

// ── 动态工作热力图（阶段 × 时间，只读投影）──
export {
  WORK_HEATMAP_DEFAULT_BUCKET_MS,
  WORK_HEATMAP_MAX_BUCKETS,
  WORK_HEATMAP_NOT_APPLICABLE,
  parseTimestamp,
  projectWorkHeatmap,
  toWorkHeatmapInput,
} from "./work-heatmap-projection"
export type {
  WorkHeatmapBucket,
  WorkHeatmapCell,
  WorkHeatmapInput,
  WorkHeatmapLoader,
  WorkHeatmapOptions,
  WorkHeatmapProgress,
  WorkHeatmapProjection,
  WorkHeatmapRow,
} from "./work-heatmap-projection"

// ── 风格 / 节奏雷达（只读投影 + 几何）──
export {
  STYLE_RADAR_NOT_APPLICABLE,
  projectStyleRadar,
  radarPoints,
  toPointsAttr,
} from "./style-radar-projection"
export {
  loadStyleRadarInput,
  chapterDraftPath,
  parseOutlinePositionBullets,
} from "./style-radar-loader"
export type {
  StyleRadarAxis,
  StyleRadarInput,
  StyleRadarLoader,
  StyleRadarProjection,
  StyleRadarTarget,
} from "./style-radar-projection"

// ── Agent 能力矩阵（角色 × 技能，只读诊断）──
export { WRITING_PIPELINE_ROLES, projectAgentCapabilityMatrix, roleRequirementsFromDimensions } from "./agent-capability-matrix"
export type {
  AgentCapabilityMatrixInput,
  AgentCapabilityMatrixProjection,
  AgentCapabilityMatrixRow,
  CapabilityRole,
  CapabilitySkill,
} from "./agent-capability-matrix"

// ── 资产提取缺口（续写/拆书共用，只读诊断）──
export { detectAssetExtractionGaps } from "./asset-extraction-gap"
export type {
  ExtractionCharacter,
  ExtractionGap,
  ExtractionGapInput,
  ExtractionGapProjection,
  ExtractionProposal,
} from "./asset-extraction-gap"

// ── 资产联动一致性（只读诊断）──
export { auditAssetLinkage } from "./asset-linkage-audit"
export type {
  AssetLinkageAuditInput,
  LinkageArtifactDigest,
  AssetLinkageAuditResult,
  LinkageCharacter,
  LinkageConflict,
  LinkageConflictCode,
  LinkageSnapshotRelationLine,
} from "./asset-linkage-audit"

// ── 小说配置共享落盘（设置页与主控共用，逐键回滚）──
export { persistNovelConfigPatch, NovelConfigPersistError } from "./novel-config-persist"
export type { PersistNovelConfigPatchInput } from "./novel-config-persist"

// ── 主控运行设置视图模型（W2）──
export { projectMainControlSettings, clampChapterTargetChars, MAIN_CONTROL_CHAPTER_TARGET_MIN, MAIN_CONTROL_CHAPTER_TARGET_MAX, MAIN_CONTROL_CHAPTER_TARGET_FALLBACK } from "./main-control-settings"
export type { MainControlSettingsView, MainControlPreWriteGateMode } from "./main-control-settings"

// ── 采纳+记忆回填组合（chat 与主控草稿面板共用）──
export { acceptDraftAndIngest, buildIngestActivity, classifyMemoryIngest, formatDraftAdoptNote, formatMemoryIngest, formatPostAcceptAnalysisSummary, readBackMemoryIngest } from "./accept-draft-with-ingest"
export type { AcceptDraftAndIngestInput, AcceptDraftAndIngestResult, AcceptDraftIngestStatus, AgreementFindingInput } from "./accept-draft-with-ingest"

// ── 章节门控重跑（薄编排，三门判定仍归 buildDecisionGates）──
export { evaluateChapterGates, UNASSESSED_DIMENSION_AI_REVIEW, UNASSESSED_DIMENSION_CHAPTER_CONTRACT } from "./chapter-gate-evaluation"
export type { EvaluateChapterGatesInput, EvaluateChapterGatesResult } from "./chapter-gate-evaluation"

// ── 主控 drafts 页签动作：采纳（F1a）与门控重跑（F1b）──
export {
  adoptMainControlDraft,
  createMainControlAcceptSeam,
  listPendingTrainingProposalRules,
  resolveMainControlDraftTarget,
  reviewPendingTrainingProposalRules,
} from "./main-control-draft-actions"
export type {
  CandidateLearnedRuleRecord,
  ListPendingTrainingProposalRulesDeps,
  MainControlAdoptDraftDeps,
  MainControlAdoptDraftInput,
  MainControlContinuationTrainingOptIn,
  MainControlContinuationTrainingOption,
  PendingTrainingProposalRulesSnapshot,
  ReviewPendingTrainingProposalRulesDeps,
  ReviewPendingTrainingProposalRulesInput,
} from "./main-control-draft-actions"
export { buildMainControlGateRows, rerunMainControlGates } from "./main-control-gate-rerun"
export type {
  MainControlGateRow,
  RerunMainControlGatesDeps,
  RerunMainControlGatesInput,
  RerunMainControlGatesResult,
} from "./main-control-gate-rerun"
export type { ConsensusTrace, ConsensusTraceListener } from "./consensus-writing"

// ── B2 修复：app 侧改走 barrel（已保存计划真源 + 轨迹快照判别式类型）──
// RVF-01：计划记录必须带上来源（model / user），消费端才能按来源给口径；
// UI 仅消费读口 loadConfirmedPlanRecord；写口 saveConfirmedPlan 供受控写入方 run_chapter_workflow 经 barrel 消费（STD-W4-16）。
export { loadConfirmedPlanRecord, saveConfirmedPlan } from "./confirmed-plan-store"
export type { ConfirmedPlanRecord, ConfirmedPlanSource } from "./confirmed-plan-store"
// RV-06 的判别式读回类型：主控面板只用类型，但经 barrel 导出后不必再深导入。
export type { TraceSnapshotIssue, TraceSnapshotLoad } from "./main-control-trace"

// ── B3/B9 修复：账本权威口径过滤器 + gate-run 回读（追加，不改既有行）──
// B3：`isAuthoritativeGateRun` / `toAuthoritativeLedger` 是账本层唯一权威过滤器
// （实现见 gate-run-authority.ts，只依赖 run-event-ledger，无回边）。
// B9：`readLatestGateRunGroup` 供 UI 挂载时回读上一次 `main-control-rerun` 的结论
// ——落账的唯一实际效果就是「页签切回来结论还在」，必须真的被读。
export {
  GATE_RUN_INTENT_REF_PREFIX,
  MAIN_CONTROL_RERUN_INTENT,
  NON_AUTHORITATIVE_GATE_RUN_INTENTS,
  isAuthoritativeGateRun,
  readGateRunIntent,
  selectAuthoritativeEvents,
  toAuthoritativeLedger,
} from "./gate-run-authority"
export type { GateRunAuthorityOptions } from "./gate-run-authority"
export { buildChapterGateRunEvents, readLatestGateRunGroup } from "./deep-chapter-gate-evidence"
export type { GateRunEvidenceGroup, GateRunEvidenceRow } from "./deep-chapter-gate-evidence"

// ── 摘要工具显式命名导出（供 app 侧走 barrel，禁止 export * 防与 asset-library.stableStringify 冲突）──
export { computeCheckpointDigest, stableStringify as stableCheckpointStringify } from "./checkpoint-digest"

// ── P1-03 批量提取扫库/范围/预算（既在 novel-deferred，也在 barrel 显式命名导出）──
export {
  BATCH_EXTRACT_BUDGET_DEFAULT,
  BATCH_EXTRACT_BUDGET_MAX,
  applyDesktopBatchExtractBudget,
  applyBatchExtractBudget,
  resolveBatchExtractScope,
  scanFinalChapterBackfill,
  assertUniqueFinalChapterSource,
} from "./snapshot-scanner"
export type {
  SnapshotScanResult,
  BatchExtractScopeOptions,
  BatchExtractScopeSelection,
  BatchExtractBudgetPlan,
} from "./snapshot-scanner"

// ── R3-M01 晋升重试队列重放（显式命名导出）──
export { replayPromotionRetryQueue, resolveNextPromotionRevision } from "./promotion-bridge"
export type { PromotionRetryEntry, PromotionRetryReplayReport } from "./promotion-bridge"

// ── 零 LLM 机械门控与统计候选池（MCP 只读门控经 barrel 消费，禁止深导入）──
export { AntiAiCandidatePool } from "./anti-ai-candidate-pool"
export type {
  AntiAiAnalysisReport,
  AntiAiTextOrigin,
  CorpusLoadResult,
  CorpusSample,
  StatisticalFactorReport,
} from "./anti-ai-candidate-pool"
export { buildDecisionGates, decideDraftAdoptionGate, emptyDecisionGates } from "./deep-chapter-decision-gates"
export type { DeepChapterDecisionGate } from "./deep-chapter-decision-gates"

// ── R2-B1：MCP 上下文回读 / 写作准备门面经 barrel 消费（零深导入）──
export { fingerprintText } from "./book-analysis/content-fingerprint"
export { resolveReviewChapterMaxChars } from "./chapter-window"
export type { RoutingROISample, RoutingTelemetrySink } from "./context-telemetry"
export { assessGoldScaleReadiness, loadGoldScaleMaterials } from "./literary-gold-scale"
export type { GoldScaleReadiness, LiteraryGoldAnchor } from "./literary-gold-scale"

// ── P2-B1：Phase 2 MCP 原子只读 / 路由闭环 / 黄金混合交互式快照显式导出（零 export *，零深导入）──
export { HARD_FUSE_LIMIT, ARBITER_CONSULT_LIMIT, GATE_PRIORITY } from "./control-sentinels"
export { updateNovelSessionStatus } from "./novel-session-status"
export type { NovelSessionStatusMutator, NovelDraftStatus } from "./novel-session-status"
export { withProjectLock } from "./novel-locks"
export { readChapterOutlineDirect } from "./context-engine-outline"
export { flattenOutlineMarkdownFiles, selectOutlineSources } from "./context-engine-outline-helpers"
export { listEntityFiles } from "./entity-subdir-resolver"
export { excludeDeadFromCast } from "./character-state"
export type { EmotionState } from "./character-state"
export {
  deleteStyleExemplar,
  loadStyleExemplars,
  markStyleExemplar,
  pickTopKExemplars,
  STYLE_EXEMPLARS_TOP_K,
  STYLE_EXEMPLAR_TEXT_MAX_CHARS,
  updateStyleExemplar,
} from "./style-exemplars-loader"
export type { StyleExemplar, StyleExemplarMarkType, UpdateStyleExemplarPatch } from "./style-exemplars-loader"
export { loadStyleProfileSidecar, renderStyleProfileSidecar } from "./style-profile-sidecar"
export type { StyleProfileSidecarInput } from "./style-profile-sidecar"
export type { ForeshadowingDebtItem, ForeshadowingDebtOptions } from "./foreshadowing-debt"
export type { ForeshadowingStatus } from "./foreshadowing-tracker"
export type { GateRunStatus } from "./rule-stack"
export type { PreparedChapterIngest, ValidationWarning } from "./chapter-ingest"
export type { IngestSourceBinding } from "./chapter-ingest-commit"
export {
  detectAntigravityMemoryMode,
  buildInteractiveIngestPrompt,
  prepareInteractiveChapterSnapshot,
  commitInteractiveChapterSnapshot,
} from "./antigravity-hybrid-ingest"
export type {
  AntigravityMemoryMode,
  AntigravityMemoryModeReasonCode,
  AntigravityMemoryModeInfo,
  BuildInteractiveIngestPromptOptions,
  PreparedInteractiveChapterSnapshot,
  PrepareInteractiveSnapshotErrorCode,
  PrepareInteractiveSnapshotResult,
  CommitInteractiveSnapshotOptions,
  CommitInteractiveSnapshotMemoryStatus,
  CommitInteractiveSnapshotResult,
} from "./antigravity-hybrid-ingest"

// ── P3-B5：Phase 3 零 LLM 差异比对 / 长篇健康审计 / 共识正典摘要显式命名导出（零 export *，零深导入）──
export { computeMyersDiff } from "./diff"
export type { DiffChange, DiffChangeType } from "./diff"
export { EMOTION_CB_THRESHOLD } from "./deep-chapter-runtime-support"
export { createEmptySubplotBoardStore, loadSubplotBoard, saveSubplotBoard, subplotBoardToContextText } from "./subplot-board"
export type { Subplot, SubplotBoardStore, SubplotStatus } from "./subplot-board"
export { CONSENSUS_CANON_DIGEST_MAX_CHARS, buildConsensusCanonDigest } from "./consensus-aggregate"
export type { ConsensusCanonDigestInput } from "./consensus-aggregate"

// ── W4-03：工作流配置持久化与运行时策略合成显式命名导出 ──
export {
  BUILTIN_WORKFLOW_HOOK_IDS,
  WORKFLOW_CONFIG_VERSION,
  WORKFLOW_SKILL_STAGES,
  createDefaultWorkflowConfig,
  filterWorkflowSkillHooks,
  loadWorkflowConfig,
  normalizeWorkflowConfig,
  resetWorkflowConfig,
  resolveEffectiveWorkflowNovelConfig,
  saveWorkflowConfig,
} from "./workflow-config-store"
export type {
  NovelSkillHook,
  NovelSkillStage,
} from "./novel-skill-hooks"
export type {
  WorkflowConfig,
  WorkflowConfigInput,
  WorkflowConfigWriteOptions,
  WorkflowStageSettings,
  WorkflowTemplateOverrides,
} from "./workflow-config-store"

// ── W4-05：提示词覆盖存储与零 Key 变量渲染显式命名导出 ──
export {
  PROMPT_OVERRIDES_VERSION,
  PROMPT_OVERRIDE_DESCRIPTORS,
  PROMPT_OVERRIDE_IDS,
  applyPromptOverride,
  createEmptyPromptOverridesStore,
  getPromptOverrideDescriptor,
  isPromptOverrideId,
  listPromptOverrideDescriptors,
  loadPromptOverridesStore,
  normalizePromptOverridesStore,
  renderPromptWithVariables,
  resetPromptOverride,
  resolvePromptOverrideTemplate,
  savePromptOverride,
} from "./prompt-overrides-store"
export type {
  PromptOverrideDescriptor,
  PromptOverrideEntry,
  PromptOverrideId,
  PromptOverrideRuntimeStatus,
  PromptOverrideScene,
  PromptOverrideVariableMeta,
  PromptOverrideWriteOptions,
  PromptOverridesStore,
  PromptTemplateVariables,
} from "./prompt-overrides-store"

// ── W4-06：角色工作台项目级隔离存储与正典写回显式命名导出 ──
export {
  CHARACTER_WORKSTATION_STORE_VERSION,
  LEGACY_WORKSTATION_DRAFTS_KEY,
  createEmptyCharacterWorkstationStore,
  loadCharacterWorkstationStore,
  migrateLegacyWorkstationDrafts,
  normalizeCharacterWorkstationStore,
  parseWorkstationDraftFields,
  saveCharacterWorkstationDraft,
  syncWorkstationDraftToCanonicalEntity,
  toCharacterWorkstationDraftMap,
} from "./character-workstation-store"
export type {
  CharacterWorkstationDraftEntry,
  CharacterWorkstationStore,
  CharacterWorkstationWriteOptions,
  ParsedWorkstationCharacterFields,
  SyncWorkstationDraftResult,
  WorkstationCanonicalTarget,
} from "./character-workstation-store"

// ── W4-13：会话上下文摘要显式命名导出（供 chat-panel 经 barrel 消费）──
export { buildSessionContextSummary, selectContextHistoryMessages, isSessionSummaryFresh, normalizeSessionContextSummary } from "./session-summary"
export type { SessionContextSummary } from "./session-summary-types"

// ── STD-W4-16：MCP 远程载荷审计显式命名导出（供 remote-transport 经 barrel 消费）──
export { auditRetrievedChunk } from "./prompt-injection-auditor"
export type { InjectionAuditVerdict } from "./prompt-injection-auditor"
export { auditRagSource, isRagTrustAllowed } from "./rag-trust-audit"
export type { RagTrustInput, RagTrustVerdict } from "./rag-trust-audit"

// ── G4：大纲与 Brief 冲突/钩子契约、前置事实拦截与爽感节奏专项返修 ──
export {
  LITERARY_CONTRACT_FOOTER,
  LITERARY_CONTRACT_HEADER,
  appendLiteraryContractToTaskBrief,
  buildLiteraryContractPromptBlock,
  extractLiteraryContractFromOutlineChapter,
  normalizeLiteraryContractInput,
  parseLiteraryContractFromTaskBrief,
  taskBriefHasLiteraryContract,
  validateLiteraryContract,
  validateOutlineLiteraryContract,
} from "./literary-contract"
export type {
  ChapterLiteraryContract,
  LiteraryContractCarrier,
  LiteraryContractIssueCode,
  LiteraryContractIssueField,
  LiteraryContractValidationIssue,
  LiteraryContractValidationResult,
} from "./literary-contract"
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
export {
  DEFAULT_PACING_TARGET,
  DEFAULT_THRILL_TARGET,
  THRILL_PACING_DIRECTIVE_HEADER,
  buildThrillPacingRepairDirective,
  diagnoseThrillPacingNeeds,
} from "./thrill-pacing-repair"
export type {
  BuildThrillPacingDirectiveInput,
  ThrillPacingDiagnosis,
  ThrillPacingThresholds,
} from "./thrill-pacing-repair"

// ── Phase 1A / G1：本地 SQLite FTS5 只读参考包检索客户端 ──
export {
  DEFAULT_REFERENCE_LIMIT,
  DEFAULT_WEKNORA_PACK_ID,
  MAX_REFERENCE_LIMIT,
  inspectReferencePack,
  searchReferencePack,
} from "./reference-pack-reader"
export type {
  ReferencePackHit,
  ReferencePackHitRaw,
  ReferencePackInspectResult,
  ReferencePackSearchIpcResponse,
  ReferencePackSearchOutput,
  SearchReferencePackOptions,
} from "./reference-pack-reader"

// ── K-11 安全不变量显式导出（供 MCP stdio 出口审计复用）──
export { assertNoTechLeak } from "./kb-routing-pure"

// ── DevViews 管线全链路事件与模块热度遥测发射 ──
export { STAGE_HEAT_MODULE, emitClosureToolTelemetry, emitPipelineStageEvent, recordPipelineRunEvents, recordStageHeatMetric, resolvePositiveChapterNumber } from "./pipeline-event-recorder"
export type { ClosureToolTelemetryInput, PipelineRecorderDeps, PipelineStageEmissionInput } from "./pipeline-event-recorder"

// ── MOD-14 & MOD-17：文本规范化、摄取质量门控与 OpenKB 设定百科 Linter 显式命名导出 ──
export { normalizeSourceText, normalizeText, stripInvisibleBypassChars } from "./normalize-source-text"
export type { NormalizeTextResult, StripInvisibleResult } from "./normalize-source-text"
export { formatNormalize, normalizeMojibakeWithScore, textBadnessScore } from "./format-normalizer"
export type { FormatNormalizeOptions, FormatNormalizeResult, MojibakeRepairResult } from "./format-normalizer"
export { runDocumentQualityGate, runDocumentQualityGateWithSidecar } from "./document-quality-gate"
export type { DocumentQualityGateOptions, DocumentQualityGateResult, PaddleOcrSidecarHook, PaddleOcrSidecarRequest, PaddleOcrSidecarResponse } from "./document-quality-gate"
export { lintOpenKbWiki, lintProjectOpenKbWiki } from "./openkb-linter"
export type { OpenKbLintDimension, OpenKbLintIssue, OpenKbLintOptions, OpenKbLintReport, OpenKbLintSeverity, OpenKbWikiPageInput } from "./openkb-linter"
export { rebindChapterSourceTaintInStore } from "./source-taint-tracker"

// ── StoryForge 超越冲刺新增公共模块显式命名导出（零 export *，遵守体积棘轮）──
export { BLIND_CONTINUATION_PROMOTED_FROM, DEFAULT_BLIND_SPLIT_RATIO, DEFAULT_BLIND_TRAINING_CHAPTER_CAP, DEFAULT_MIN_CHAPTER_CHARS, TrainingRuleSafetyError, acceptPendingTrainingRule, analyzeBlindContinuationPairs, assertBlindInputsLeakFree, assertSafeTrainingRulePayload, buildBlindContinuationHoldouts, buildBlindContinuationPrompts, computeContinuationDiffMetrics, quantizeTargetCharsBand, rejectPendingTrainingRule, runBlindContinuationTraining, sanitizeTrainingRuleText, synthesizePendingTrainingRules, toBlindPredictorPrompt } from "./continuation-training"
export type { AcceptedLearnedTrainingRule, BlindContinuationComparison, BlindContinuationPredictor, BlindContinuationPrompt, BlindContinuationTrainingInput, BlindContinuationTrainingResult, BlindPredictorPrompt, BlindTrainingChapterInput, ContinuationDiffMetrics, PendingTrainingRuleCandidate, RejectedTrainingRuleCandidate, SealedContinuationHoldout, TargetCharsBand, TrainingRuleDimension, TrainingRuleStatus } from "./continuation-training"
export { OverlapPipelineScheduler, PipelineSafetyViolationError, PipelineTimingCollector, assertDraftPendingForGate, assertGateAllowsPromotion, assertNoSalvageFailedGate, createChapterPipelineGuard, recordStartupPhaseTiming, runOverlappedChapterPipeline } from "./pipeline-concurrency"
export type { ChapterPipelineGuard, OverlapPipelineRunConfig, OverlappedChapterReportItem, OverlappedDraftStatus, OverlappedGateOutcome, OverlappedPipelineResult, OverlappedWriterDraft, PipelineSafetyViolationCode, PipelineTimingEntry, PipelineTimingSummary } from "./pipeline-concurrency"
export { DiagnosticBundleAuthorizationError, NOVEL_DIAGNOSTIC_BUNDLE_SCHEMA, buildRedactedDiagnosticBundle, computeSha256HexSync, redactDiagnosticString } from "./diagnostic-bundle"
export type { BuildRedactedDiagnosticBundleInput, RedactedDiagnosticBundle, RedactedDiagnosticBundlePayload } from "./diagnostic-bundle"
export { SKILL_MD_SCHEMA_ID, exportSkillToSkillMd, importSkillFromSkillMd, parseSkillMdDocument } from "./skill-md-exporter"
export type { SkillMdExportOptions, SkillMdFrontmatter, SkillMdImportOptions, SkillMdNikoBuddyMetadata, SkillMdParseResult } from "./skill-md-exporter"
