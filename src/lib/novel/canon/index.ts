// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/canon 领域公开子入口（显式具名导出，禁止通配符重导出）。
 */

export { BOOK_RULES_FILE, BOOK_RULES_SCHEMA_VERSION, EMPTY_BOOK_RULES, bookRulesPath, bookRulesToPromptFragment, evaluateBookRulesMechanicalPreflight, fanficPolicyFromRules, loadBookRules, loadBookRulesReadOnly, normalizeBookRules, runBookRulesMechanicalPreflight, saveBookRules, validateAgainstBookRules, validateFanficChapter } from "../planning/book-rules"
export type { BookRules, BookRulesMechanicalPreflightResult, BookRulesValidation, EraConstraints, FanficMode, FanficPolicy, GenreLock, ProtagonistRule, RuleFinding, RunBookRulesMechanicalPreflightOptions } from "../planning/book-rules"
export { TWO_LAYER_WRITING_GOVERNANCE_VERSION, buildTwoLayerWritingGovernance } from "../planning/writing-governance"
export type { BuildTwoLayerWritingGovernanceInput, GovernanceLayerSourceRef, HardConstitutionLayer, SoftCraftGuideLayer, TwoLayerWritingGovernance } from "../planning/writing-governance"
export { filterActiveStagedProhibitions, normalizeStagedProhibitions } from "../planning/book-rules-staged"
export type { StagedProhibitionRule } from "../planning/book-rules-staged"
export type { PunctuationPolicy, WaveABookRulesFields } from "../planning/book-rules-wave-a"
export type { ParagraphRhythmPolicy, SpoilerGuardRule, WaveCBookRulesFields } from "../planning/book-rules-wave-c"
export { MAX_PENDING_QUEUE, canonDeadletterPath, computeConsolidationWatermark, defaultCanonDualWriteDeps, getCanonRevision, loadDivergenceTrace, resolveShadowWriteIndexMode, snapshotLegacyBatchWriter } from "./canon-dual-write"
export type { ShadowWriteCanonOptions, ShadowWriteCanonReport } from "./canon-dual-write"
export { enrichCanonEntitiesWithEmbeddings, enrichCanonEntitiesWithEmbeddingsDetailed, formatCanonEntityEmbeddingText, resolveCanonIndexMode } from "./canon-entity-embedding"
export type { CanonEntityEmbeddingReport, CanonIndexMode, EnrichCanonEntitiesEmbeddingOptions, ResolveCanonIndexModeInput } from "./canon-entity-embedding"
export { loadFactsFile, summarizeFactsStore, supersedeFacts } from "./facts-store"
export type { FactsStoreSummary } from "./facts-store"
export { activateCanonDualMigration, runCanonHistoryBackfill } from "./canon-backfill"
export type { ActivateCanonDualMigrationDeps, CanonBackfillReport, CanonDualMigrationActivationReport } from "./canon-backfill"
export { CANON_EDGE_KINDS, CANON_MODALITIES, normalizeEdgeKind, normalizeModality } from "./canon-wire-types"
export type { CanonArcClosureDto, CanonBeatHitDto, CanonClosureStateDto, CanonConflictCaliberDto, CanonEdgeFilter, CanonEdgeKind, CanonEntityUpsertDto, CanonEpisodeDto, CanonFactsKnownByResponse, CanonModality, CanonNarrativeModeDto, CanonQueryBatchResponse, CanonQueryResponse, CanonSupersedeRequestDto, CanonSupersedeResponse, CanonSupersedeResultDto, CanonUpsertEntitiesResponse, CanonWriteResponse, RawCanonEdge } from "./canon-wire-types"
export { buildCanonEdgeFilter, getFactsKnownByPaged, queryCanonEdges, retractCanonTransaction, searchCanonHybrid } from "./canon-graph-client"
export type { CanonFact, CanonQueryBatchResponseRaw, CanonSearchHit } from "./canon-graph-client"
export { queryCanonBatch } from "./canon-query-client"
export { asOfSnapshot, diffCanonRevisions, distinctRecordedRevisions } from "./canon-revision-diff"
export type { CanonRevisionDiff } from "./canon-revision-diff"
export { REQUIRED_WORLD_LAYERS, WORLD_LAYERS, deriveWorldBlueprint, deriveAndSaveWorldBlueprint, extractBlueprintKnownLocations, loadWorldBlueprint, loadWorldBlueprintReadOnly, mergeWorldBlueprintPatch, normalizeWorldBlueprint, saveWorldBlueprint, validateWorldBlueprint, worldBlueprintConstitutionToPromptFragment, worldBlueprintToPromptFragment, worldEntryMetaKey, createEmptyWorldBlueprint } from "../planning/world-blueprint"
export type { WorldAxiomAuthority, WorldAxiomEnforcement, WorldAxiomRule, WorldBlueprint, WorldBlueprintPatch, WorldBlueprintReadOnlyResult, WorldBlueprintSeed, WorldConflictPriority, WorldEntryMeta, WorldEntryTier, WorldFinding, WorldLayer, WorldLocationNode, WorldLocationRegionType, WorldPlaneRule, WorldPowerRankNode, WorldPowerSystemSpec, WorldRealityMode, WorldRealityPolicy, WorldValidation } from "../planning/world-blueprint"
export { loadFanficMergeProposal, proposeCanonMerge, saveFanficMergeProposal } from "./fanfic-canon-import"
export type { CanonMergeProposal } from "./fanfic-canon-import"
export { OUTLINE_GENRE_CODES } from "../planning/genre-codes"
export { buildGoldenThreeChapterDirective, detectGoldenThreeChapterRequest } from "./golden-three-chapters"
export type { GoldenThreeChapterRequest } from "./golden-three-chapters"
export { ARC_STAGE_VALUES, isArcStage } from "../craft/canon-craft-fields"
export type { ArcStage } from "../craft/canon-craft-fields"
export { buildConflictExplanationContextBlock } from "./canon-pre-write-gate"
export type { CanonConflictResolution, CanonConflictResolutionKind, PreWriteGateCode, PreWriteGateState } from "./canon-pre-write-gate"
export { WORLD_BLUEPRINT_AXIOM_PACK_ID, WORLD_CONSTRAINT_PACK_ID, WorldConstraintGateError, buildWorldBlueprintAxiomPack, buildWorldConstraintPack, evaluateWorldBlueprintAxioms, parseWorldConstraint } from "./world-constraint-gate"
export type { ParsedWorldConstraint, WorldBlueprintAxiomFinding, WorldConstraintKind } from "./world-constraint-gate"
export { checkPowerSystemProgression } from "./numeric-fact-checker"
export { migrateRelationshipLibrary } from "../character/relationship-migration"
export type { RelationshipMigrationDeps, RelationshipMigrationResult, RelationshipMigrationStatus } from "../character/relationship-migration"
export { entitySubdirFromTags, entitySubdirOf, listEntityFiles, resolveEntityPath } from "./entity-subdir-resolver"
export {
  createEmptyEntityAliasStore,
  loadEntityAliases,
  mergeEntityAliasesIntoStore,
  mergeProjectAliasesIntoSnapshot,
  saveEntityAliases,
} from "./entity-alias-store"
export type { EntityAliasStore } from "./entity-alias-store"
export { syncWikiIndex } from "./wiki-index-sync"
export type { SyncWikiIndexResult } from "./wiki-index-sync"
export { resolveProjectKnowledgeDirName, toProjectKnowledgeDisplayPath } from "./wiki-root-display"
export type { KnowledgeDirProbeDeps, ProjectKnowledgeDirName } from "./wiki-root-display"
export { appendWikiMilestoneLog, syncWikiOverviewProgress } from "./wiki-living-docs"
export type { WikiLivingDocsFsDeps, WikiMilestoneLogEntry, WikiOverviewProgressInput } from "./wiki-living-docs"
export { mergeEntityAliases } from "./entity-alias-merge"
export type { MergeEntityAliasesInput, MergeEntityAliasesResult } from "./entity-alias-merge"
export { createEmptySubplotBoardStore, loadSubplotBoard, saveSubplotBoard, subplotBoardToContextText } from "../planning/subplot-board"
export type { Subplot, SubplotBoardStore, SubplotStatus } from "../planning/subplot-board"
export {
  INVARIANTS_FILE,
  INVARIANTS_SCHEMA_VERSION,
  collectPriorInvariantHistory,
  createEmptyInvariantsConfig,
  evaluateDeclarativeInvariants,
  invariantsFilePath,
  loadDeclarativeInvariants,
  normalizeDeclarativeInvariantsConfig,
  parseChineseOrArabicNumber,
  saveDeclarativeInvariants,
  upsertDeclarativeInvariants,
} from "./declarative-invariants"
export type {
  ChapterRangeProhibitionRule,
  ConservationRule,
  ConservationTerm,
  CooldownRule,
  CurrencyFxTable,
  CurrencyUnitSpec,
  DeclarativeInvariantsConfig,
  DeclarativeInvariantsPatch,
  DeclarativeInvariantsReport,
  EvaluateDeclarativeInvariantsInput,
  InvariantFinding,
  InvariantFindingKind,
  InvariantSeverity,
  IsolatedPoolSpec,
  LoadoutSlotDefinition,
  LoadoutSlotRule,
  MonotonicBoundRule,
  MonotonicDirection,
  PoolIsolationRule,
  PriorChapterText,
  PriorInvariantHistory,
} from "./declarative-invariants"
export {
  DEFAULT_TENSION_THRESHOLD_CHAPTERS,
  SECRECY_LOCKS_FILE,
  SECRECY_LOCKS_SCHEMA_VERSION,
  createEmptySecrecyLocksStore,
  evaluateSecrecyLocks,
  isLockActiveAtChapter,
  loadSecrecyLocks,
  normalizeSecrecyLocksStore,
  saveSecrecyLocks,
  secrecyLocksFilePath,
  splitDraftIntoScenes,
  suggestSecrecyLockUnlocks,
  upsertSecrecyLocks,
} from "./secrecy-locks"
export type {
  DraftScene,
  DraftSceneLine,
  DramaticIronyTensionItem,
  EvaluateSecrecyLocksInput,
  SecrecyLeakFinding,
  SecrecyLockAuditReport,
  SecrecyLockRule,
  SecrecyLockRulePatch,
  SecrecyLockSchemaWarning,
  SecrecyLockStatus,
  SecrecyLockUnlockForeshadowingRef,
  SecrecyLockUnlockHint,
  SecrecyLocksStore,
  SuggestSecrecyLockUnlocksInput,
} from "./secrecy-locks"
export {
  DEFAULT_MIN_AUTO_CONFIDENCE,
  DEFAULT_NUMERIC_JUMP_RATIO,
  FACTS_STORE_FILE,
  SINGLE_VALUE_PREDICATE_FAMILIES,
  detectCanonContradictions,
  extractNumericValue,
  factsStorePath,
  loadFactsStore,
  normalizePredicateFamily,
  planCanonAutoSupersede,
  saveFactsStore,
} from "./auto-supersede-engine"
export type {
  AutoSupersedeOp,
  CanonContradiction,
  CanonContradictionKind,
  CanonContradictionSeverity,
  DetectCanonContradictionsOptions,
  DetectCanonContradictionsReport,
  NumericDeltaInfo,
  PlanCanonAutoSupersedeOptions,
  PlanCanonAutoSupersedeResult,
  ReviewerArbitrationItem,
  SingleValuePredicateFamily,
} from "./auto-supersede-engine"
