// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/director 领域公开子入口（显式具名导出，禁止通配符重导出）。
 */

export { runDeepOutlineGeneration } from "../deep-outline-generation"
export { retryDirector, tryAdvanceDirector, tryAdvanceDirectorFromProject, collectProjectSnapshot, collectPhaseGateInput, phaseGapHint } from "../director-orchestrator"
export type { DirectorAdvanceOutcome, DirectorSnapshot } from "../director-orchestrator"
export { advanceDirectorAutomatically, advanceDirectorToStall, assertIrreversible, characterEntityPath, failDirectorPhase, isPipelineCompleted, loadStageArtifacts, persistDirectorState, persistStageArtifacts, recoveryCursor, saveStageArtifacts, upsertCharacterEntity } from "../director-auto-advance"
export type { DirectorAutoAdvanceDeps, DirectorAutoAdvanceOutcome, DirectorDraftReceipt, DirectorRecoveryCursor, DirectorStageArtifacts } from "../director-auto-advance"
export { summarizeStageArtifacts } from "../director-stage-summary"
export type { StageArtifactSummary } from "../director-stage-summary"
export { buildStagePrompt, DIRECTOR_STAGE_KEYS, DirectorStageGenerationError, generateDirectorStage, generateDirectorStages, parseStageJson, validateStageOutput } from "../director-stage-generation"
export type { DirectorStageGenerationDeps, DirectorStageInstruction, DirectorStageKey, DirectorStageOutputMap, StageGenerationResult, StageValidationFinding } from "../director-stage-generation"
export { DIRECTOR_PHASES, advanceDirectorPhase, createDirectorPipeline } from "../director-pipeline"
export type { DirectorPhase, DirectorPipelineState, PhaseGateInput } from "../director-pipeline"
export { EMPTY_IDEA_INPUT, hasPersistedDirectorState, loadDirectorPersisted, saveDirectorIdeaInput, saveDirectorPersisted } from "../director-pipeline-store"
export type { DirectorIdeaInput, DirectorPersistedFile } from "../director-pipeline-store"
export { OUTLINE_FIND_CHAPTER_INTENTS, buildOutlineFindProtocol, shouldIncludeOutlineFindProtocol, stripOutlineFindProtocol } from "../outline-find-protocol"
export { OUTLINE_SECTION_GENERATION_CONFIGS, addOutlineTaskToSourceList, buildOutlineGenerationPrompt, createOutlineIngestTask, generateOutlineFile, generateOutlineFileMultiAgent, hasOutlineForRefinement, openGeneratedOutline, runBulkOutlineIngest, runOutlineGenerationTask, runOutlineIngestTask, runOutlineRefinementTask, startOutlineIngestTask } from "../outline-generation"
export type { OutlineRefinementWriteMode, OutlineSectionGenerationKey } from "../outline-generation"
export { OUTLINE_IMPORT_EXTENSIONS, collectOutlineImportCandidatesFromFolder, importOutlineCandidates, importOutlineFiles } from "../outline-import"
export type { OutlineImportCandidate } from "../outline-import"
export { CHANNELS, getMainGenreLabel } from "../outline-genres"
export type { ChannelGenre, MainGenre, SubGenre } from "../outline-genres"
export { OUTLINE_MODEL_SCHEMA_VERSION, computeOutlineModelDigest, emptyOutlineModel, findOutlineChapter, flattenOutlineChapters, normalizeOutlineModel, normalizeOutlinePov, outlineChapterId, outlineModelContentKey, parseOutlineChapterId, validateOutlineModel } from "../outline-model"
export type { OutlineModel, OutlineModelChapter, OutlineModelForeshadow, OutlineModelProse, OutlineModelValidation, OutlineModelVolume, OutlineSceneBeat, SceneBeatFunction } from "../outline-model"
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
} from "../scene-beats"
export type { BeatSheetAssessment, BeatSheetDiagnostic, BeatSheetDiagnosticCode, UpsertChapterSceneBeatsInput } from "../scene-beats"
export { parseOutlineMarkdownToModel } from "../outline-model-parse"
export type { OutlineModelParseSignals, OutlineModelParseSource, ParseOutlineModelOptions, ParsedOutlineModel } from "../outline-model-parse"
export { OUTLINE_MODEL_FILENAME, OUTLINE_MODEL_MIGRATIONS, OutlineModelStoreError, loadOutlineModel, outlineModelFilePath, saveOutlineModel } from "../outline-model-store"
export type { OutlineModelLoadResult, OutlineModelMigration, OutlineModelStoreDeps } from "../outline-model-store"
export { checkFinaleVolumeDiscipline, isLikelyChapterOutline, summarizeChapterOutlineQuality } from "../outline-quality-check"
export { THRILL_CHECKPOINT_LABELS, THRILL_CHECKPOINT_ORDER, getOutlineThrillSoftGateRuntimeStatus, isThrillSoftGateAcknowledged, thrilAckChapterKey } from "../outline-thrill-checkpoints"
export type { ThrillCheckStatus } from "../outline-thrill-checkpoints"
export { DEFAULT_OUTLINE_FOLDERS } from "../outline-workbench"
export { checkCompleteBookAllowed, collectCompletionChecklistInput, createEmptyStoryCompass, evaluateCompletionChecklist, loadStoryCompass, saveStoryCompass, updateCompass, COMPLETION_CHECKLIST_IDS, FINALE_NO_NEW_HOOKS, PADDING_TRAP, PREMATURE_ENDING_TRAP } from "../story-compass"
export type { CompassUpdate, CompleteBookVerdict, CompletionChecklistInput, CompletionChecklistItem, CompletionChecklistItemId, CompletionChecklistResult, CompletionInputCollectDeps, CompletionInputCollectOptions, StoryCompass } from "../story-compass"
export { allocateVolumeArc, arcSegmentForChapter, checkFinaleAutoComplete, getChapterVolumes, parseVolumeMeta } from "../volume"
export type { FinaleAutoCompleteInput, VolumeMeta } from "../volume"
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
export { DEFAULT_DRAFT_AUTO_ARM_POLICY, ADVANCE_MODE_SCHEMA, ADVANCE_PHASE_SCHEMA, DirectorModeError, assertAutoArmNeverAccepts, evaluateDraftAutoArm, evaluatePhaseExit, normalizeAdvanceMode, validateAdvanceTransition } from "../director-modes"
export type { AdvanceMode, AdvancePhase, AdvancePhaseRunStatus, AdvanceTransitionVerdict, DraftAutoArmDecision, DraftAutoArmPolicy, DraftAutoArmTarget } from "../director-modes"
export { TitleForgeError, forgeTitles } from "../title-forge"
export type { TitleConstraintCheck, TitleForgeCandidate, TitleForgeReport, TitleForgeRow, TitleSeedMatchRow } from "../title-forge"
export { buildBlockingQueue, buildDirectorFollowupSnapshot, estimateRerunCost, propagateStaleness } from "../director-followup"
export type { BlockingQueueItem, DirectorFollowupSnapshot, RerunCostEstimate, StalenessEdge } from "../director-followup"
