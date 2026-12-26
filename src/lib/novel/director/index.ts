// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/director 领域公开子入口（显式具名导出，禁止通配符重导出）。
 */

export { runDeepOutlineGeneration } from "./deep-outline-generation"
export { retryDirector, tryAdvanceDirector, tryAdvanceDirectorFromProject, collectProjectSnapshot, collectPhaseGateInput, phaseGapHint } from "../planning/director-orchestrator"
export type { DirectorAdvanceOutcome, DirectorSnapshot } from "../planning/director-orchestrator"
export { advanceDirectorAutomatically, advanceDirectorToStall, assertIrreversible, characterEntityPath, failDirectorPhase, isPipelineCompleted, loadStageArtifacts, persistDirectorState, persistStageArtifacts, recoveryCursor, saveStageArtifacts, upsertCharacterEntity } from "../planning/director-auto-advance"
export type { DirectorAutoAdvanceDeps, DirectorAutoAdvanceOutcome, DirectorDraftReceipt, DirectorRecoveryCursor, DirectorStageArtifacts } from "../planning/director-auto-advance"
export { summarizeStageArtifacts } from "../planning/director-stage-summary"
export type { StageArtifactSummary } from "../planning/director-stage-summary"
export { buildStagePrompt, DIRECTOR_STAGE_KEYS, DirectorStageGenerationError, generateDirectorStage, generateDirectorStages, parseStageJson, validateStageOutput } from "../planning/director-stage-generation"
export type { DirectorStageGenerationDeps, DirectorStageInstruction, DirectorStageKey, DirectorStageOutputMap, StageGenerationResult, StageValidationFinding } from "../planning/director-stage-generation"
export { DIRECTOR_PHASES, advanceDirectorPhase, createDirectorPipeline } from "../planning/director-pipeline"
export type { DirectorPhase, DirectorPipelineState, PhaseGateInput } from "../planning/director-pipeline"
export { EMPTY_IDEA_INPUT, hasPersistedDirectorState, loadDirectorPersisted, saveDirectorIdeaInput, saveDirectorPersisted } from "../planning/director-pipeline-store"
export type { DirectorIdeaInput, DirectorPersistedFile } from "../planning/director-pipeline-store"
export { OUTLINE_FIND_CHAPTER_INTENTS, buildOutlineFindProtocol, shouldIncludeOutlineFindProtocol, stripOutlineFindProtocol } from "../planning/outline-find-protocol"
export { OUTLINE_SECTION_GENERATION_CONFIGS, addOutlineTaskToSourceList, buildOutlineGenerationPrompt, createOutlineIngestTask, generateOutlineFile, generateOutlineFileMultiAgent, hasOutlineForRefinement, openGeneratedOutline, runBulkOutlineIngest, runOutlineGenerationTask, runOutlineIngestTask, runOutlineRefinementTask, startOutlineIngestTask } from "../planning/outline-generation"
export type { OutlineRefinementWriteMode, OutlineSectionGenerationKey } from "../planning/outline-generation"
export { OUTLINE_IMPORT_EXTENSIONS, collectOutlineImportCandidatesFromFolder, importOutlineCandidates, importOutlineFiles } from "../planning/outline-import"
export type { OutlineImportCandidate } from "../planning/outline-import"
export { CHANNELS, getMainGenreLabel } from "../planning/outline-genres"
export type { ChannelGenre, MainGenre, SubGenre } from "../planning/outline-genres"
export { OUTLINE_MODEL_SCHEMA_VERSION, computeOutlineModelDigest, emptyOutlineModel, findOutlineChapter, flattenOutlineChapters, normalizeOutlineModel, normalizeOutlinePov, outlineChapterId, outlineModelContentKey, parseOutlineChapterId, validateOutlineModel } from "../planning/outline-model"
export type { OutlineModel, OutlineModelChapter, OutlineModelForeshadow, OutlineModelProse, OutlineModelValidation, OutlineModelVolume, OutlineSceneBeat, OutlineVolumePeakTier, SceneBeatFunction } from "../planning/outline-model"
export { OUTLINE_VOLUME_PEAK_TIERS, buildBookPeakMapSeries } from "../planning/book-peak-map"
export type { BookPeakPoint } from "../planning/book-peak-map"
export {
  SCENE_BEAT_FUNCTIONS,
  assessBeatSheetCompleteness,
  createEmptySceneBeat,
  createSceneBeatId,
  formatSceneBeatsForContext,
  normalizeSceneBeat,
  syncProseScenesFromBeats,
  upsertChapterSceneBeats,
  validateOutlineSceneBeats,
} from "./scene-beats"
export type { BeatSheetAssessment, BeatSheetDiagnostic, BeatSheetDiagnosticCode, UpsertChapterSceneBeatsInput } from "./scene-beats"
export { buildOutlineParseDiagnostics, parseOutlineMarkdownToModel } from "../planning/outline-model-parse"
export type { OutlineModelParseSignals, OutlineModelParseSource, OutlineParseDiagnostics, ParseOutlineModelOptions, ParsedOutlineModel } from "../planning/outline-model-parse"
export { OUTLINE_MODEL_FILENAME, OUTLINE_MODEL_MIGRATIONS, OutlineModelStoreError, loadOutlineModel, outlineModelFilePath, saveOutlineModel } from "../planning/outline-model-store"
export type { OutlineModelLoadResult, OutlineModelMigration, OutlineModelStoreDeps } from "../planning/outline-model-store"
export { checkFinaleVolumeDiscipline, isLikelyChapterOutline, summarizeChapterOutlineQuality } from "../planning/outline-quality-check"
export { THRILL_CHECKPOINT_LABELS, THRILL_CHECKPOINT_ORDER, getOutlineThrillSoftGateRuntimeStatus, isThrillSoftGateAcknowledged, thrilAckChapterKey } from "../planning/outline-thrill-checkpoints"
export type { ThrillCheckStatus } from "../planning/outline-thrill-checkpoints"
export { DEFAULT_OUTLINE_FOLDERS } from "../planning/outline-workbench"
export { checkCompleteBookAllowed, collectCompletionChecklistInput, createEmptyStoryCompass, evaluateCompletionChecklist, loadStoryCompass, saveStoryCompass, updateCompass, COMPLETION_CHECKLIST_IDS, FINALE_NO_NEW_HOOKS, PADDING_TRAP, PREMATURE_ENDING_TRAP } from "../planning/story-compass"
export type { CompassUpdate, CompleteBookVerdict, CompletionChecklistInput, CompletionChecklistItem, CompletionChecklistItemId, CompletionChecklistResult, CompletionInputCollectDeps, CompletionInputCollectOptions, StoryCompass } from "../planning/story-compass"
export { allocateVolumeArc, arcSegmentForChapter, checkFinaleAutoComplete, getChapterVolumes, parseVolumeMeta } from "../planning/volume"
export type { FinaleAutoCompleteInput, VolumeMeta } from "../planning/volume"
export { actionTypeIcon, actionTypePhrase, actionTypePhraseOnly, actionTypeShortLabel } from "../story-simulation/action-type-utils"
export { interviewAgent } from "../story-simulation/agent-interview"
export { buildAgents } from "../story-simulation/agent-profile-builder"
export { exportDraft } from "../story-simulation/draft-export"
export { importDraftToChapters } from "../story-simulation/draft-importer"
export { generateDynamicEventPool } from "../story-simulation/event-pool-generator"
export { clearBinding, loadBinding, saveBinding } from "../story-simulation/framework-binding"
export { deleteFramework, deleteSimulationResult, loadFrameworks, loadSimulationResults, saveFramework, saveSimulationResult } from "../story-simulation/framework-store"
export { exportInterview } from "../story-simulation/interview-export"
export { deleteInterview, loadInterviews, saveInterview } from "../story-simulation/interview-store"
export type { SavedInterview } from "../story-simulation/interview-store"
export { exportReport } from "../story-simulation/report-export"
export { runSimulation } from "../story-simulation/simulation-engine"
export type { SimulationCallbacks } from "../story-simulation/simulation-engine"
export { generateSimulationReport } from "../story-simulation/simulation-report-agent"
export { deserializeSimulationSnapshot, serializeSimulationState } from "../story-simulation/simulation-serializer"
export type { SerializedSimulationSnapshot } from "../story-simulation/simulation-serializer"
export { generateStoryDraft } from "../story-simulation/story-draft-generator"
export { extractStoryContent } from "../story-simulation/story-extractor"
export { generateStoryFramework } from "../story-simulation/story-framework-generator"
export { MODE_VISUAL_INFO, WORD_BUDGET_PRESETS } from "../story-simulation/types"
export type { AgentActionType, AgentChatMessage, AgentRelation, CharacterAnalysis, DirectorEvaluation, DirectorScore, ExtractionResult, FrameworkBinding, NovelAgent, RumorEvent, SimulationBranch, SimulationDebugTrace, SimulationHistoryEntry, SimulationMode, SimulationReport, SimulationResultStatus, SimulationResumePoint, SimulationState, StagedEventPool, StoryBranch, StoryDraft, StoryFramework, StoryNode, TimelineEvent } from "../story-simulation/types"
export { createMultiPovMesh, detectPovIntersections, generateConvergencePack, sliceContextForPov } from "../story-simulation/multi-pov-mesh"
export type { MultiPovMesh, PovThread, UpcomingSceneDescriptor, PovIntersection } from "../story-simulation/multi-pov-mesh"
export { DEFAULT_DRAFT_AUTO_ARM_POLICY, ADVANCE_MODE_SCHEMA, ADVANCE_PHASE_SCHEMA, DirectorModeError, assertAutoArmNeverAccepts, evaluateDraftAutoArm, evaluatePhaseExit, normalizeAdvanceMode, validateAdvanceTransition } from "../planning/director-modes"
export type { AdvanceMode, AdvancePhase, AdvancePhaseRunStatus, AdvanceTransitionVerdict, DraftAutoArmDecision, DraftAutoArmPolicy, DraftAutoArmTarget } from "../planning/director-modes"
export { TitleForgeError, forgeTitles } from "./title-forge"
export type { TitleConstraintCheck, TitleForgeCandidate, TitleForgeReport, TitleForgeRow, TitleSeedMatchRow } from "./title-forge"
export { buildBlockingQueue, buildDirectorFollowupSnapshot, estimateRerunCost, propagateStaleness } from "../planning/director-followup"
export type { BlockingQueueItem, DirectorFollowupSnapshot, RerunCostEstimate, StalenessEdge } from "../planning/director-followup"
