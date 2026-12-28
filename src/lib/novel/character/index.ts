// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/character 领域公开子入口（显式具名导出，禁止通配符重导出）。
 */

export { BUILT_IN_CHARACTER_AURAS, CHARACTER_AURA_RESEARCH_FILES, bindCharacterAura, buildCharacterAuraContext, createCustomCharacterAuraSkill, deleteCustomCharacterAura, getCharacterAuraBindings, listBindableNovelCharacters, listCharacterAuras, loadCharacterAuraResearchDocument, loadCharacterAuraSkillDocument, unbindCharacterAura, updateCustomCharacterAura } from "./character-aura"
export type { CharacterAuraGenerationProgress, CharacterAuraResearchFileName } from "./character-aura"
export { forkBuiltInCharacterAura } from "./character-aura-generation"
export type { CharacterAura, CharacterAuraBinding, CharacterAuraInput, CharacterAuraStore } from "./character-aura-types"
export { normalizeCharacterText, toPinyin, toSimplified } from "./character-aura-utils"
export { appendExemplarABSample, exemplarABStats, loadCognitionState } from "./character-cognition"
export type { CognitionState, ExemplarABSample } from "./character-cognition"
export {
  characterStatesToContextText,
  compactCharacterStateSnapshots,
  createEmptyCharacterStateStore,
  excludeDeadFromCast,
  isCultivationGenre,
  loadCharacterStates,
  recordCultivationBreakthrough,
  saveCharacterStates,
} from "./character-state"
export type {
  CharacterCultivationProgress,
  CharacterState,
  CharacterStateStore,
  CompactCharacterStateSnapshotsOptions,
  CompactCharacterStateSnapshotsResult,
  CultivationMilestone,
  EmotionState,
} from "./character-state"
export {
  MAX_RETAINED_CHARACTER_CHAPTER_SNAPSHOTS,
  compactCharacterChapterSnapshots,
  pruneCharacterStateFutureSnapshots,
  recordCharacterStateChapterSnapshot,
  resolveCharacterStateAsOf,
  sliceCharacterStateStoreAsOf,
} from "./character-state-slice"
export type {
  CharacterStateChapterSnapshot,
  CharacterStateSliceResult,
  CharacterStateSnapshotOptions,
} from "./character-state-slice"
export {
  compactEncounterMatrixFile,
  decodeEncounterMatrixCompact,
  encodeEncounterMatrixCompact,
  loadEncounterMatrix,
  migrateEncounterMatrixV1ToV2,
  saveEncounterMatrix,
} from "./encounter-matrix"
export type {
  EncounterChapterScene,
  EncounterEdgeOverride,
  EncounterMatrixMigrationResult,
  EncounterMatrixStore,
  MeetingEdge,
} from "./encounter-matrix"
export { DISMANTLING_DIRECTIVE_MAX_CHARS, buildDismantlingAnalysisPrompt, buildDismantlingReferenceDirective, buildDismantlingWebResearchPrompt, buildEnabledDismantlingDirective, extractStructureMemoryFromAnalysis, loadDismantlingLibrary, normalizeDismantlingLibrary, normalizeDismantlingProjectTitle, saveDismantlingLibrary, selectNextDismantlingBatch, splitDismantlingTextIntoChapters } from "./dismantling"
export type { DismantlingAnalysis, DismantlingChapter, DismantlingLibrary, DismantlingProject } from "./dismantling"
export { calculateEmotionNetValue, checkEmotionCircuitBreaker, evaluatePlayableEmotionPath, filterEmotionLedgerForBreaker, getCircuitBreakerStatus, getTopEmotionalDebt, loadEmotionBreakerRoleScope, loadEmotionLedger } from "../planning/emotion-ledger"
export type { EmotionBreakerRoleScope, EmotionCircuitBreakerOptions, EmotionLedgerEntry, EmotionLedgerStore } from "../planning/emotion-ledger"
export { loadEmotionalArcs } from "../planning/emotional-arcs"
export type { EmotionalArcBeat, EmotionalArcStore } from "../planning/emotional-arcs"
export { DEFAULT_PERSONA_IDS, PERSONA_CATALOG, runPersonaCritique } from "./persona-sidecar-runner"
export type { PersonaCritiqueResult, PersonaId } from "./persona-sidecar-runner"
// AUD-P01：book-analysis 运行时值导出已迁至 `@/lib/novel/book-analysis`，
// 此处仅保留零运行时成本的 `export type` 兼容既有纯类型消费者。
export type { SplitChaptersResult, SplitNovelTextChapter } from "../book-analysis/analysis-engine"
export type { ImportedBookAnalysisAura } from "../book-analysis/aura-adapter"
export type { BookLibrary, BookLibraryEntry, AnalysisDepth, BookAnalysisConfig, BookAnalysisMetadata, BookAnalysisProgress, BookAnalysisResult, BookAnalysisStage, BookAnalysisTask, BookStyleProfile, CharacterSkill, ExtractedCharacter, PersonalityProfile, RecognizedCharacter, SixDimensionProgressItem, SixDimensionStatus } from "../book-analysis/types"
export type { CharacterExtractionInput } from "../book-analysis/character-extraction-engine"
export type { BookAnalysisAuraBindingSummary, BookAnalysisLibraryBook, BookAnalysisLibraryState } from "../book-analysis/library-state"
export type { SingleProfileInput } from "../book-analysis/simple-extraction-engine"
export type { AnalyzeWritingStyleOptions } from "../book-analysis/style-extraction-engine"
export { CHARACTER_WORKSTATION_STORE_VERSION, LEGACY_WORKSTATION_DRAFTS_KEY, createEmptyCharacterWorkstationStore, loadCharacterWorkstationStore, migrateLegacyWorkstationDrafts, normalizeCharacterWorkstationStore, parseWorkstationDraftFields, saveCharacterWorkstationDraft, syncWorkstationDraftToCanonicalEntity, toCharacterWorkstationDraftMap } from "./character-workstation-store"
export type { CharacterWorkstationDraftEntry, CharacterWorkstationStore, CharacterWorkstationWriteOptions, ParsedWorkstationCharacterFields, SyncWorkstationDraftResult, WorkstationCanonicalTarget } from "./character-workstation-store"
