// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/control-plane 领域公开子入口（显式具名导出，禁止通配符重导出）。
 */

export { isChatEditRequest, resolveChatEditTarget, validateStructuredChapterEditResult } from "./chat-edit-mode"
export type { ChatEditTarget, ParsedChapterEditFile } from "./chat-edit-mode"
export { DRAFTS_DIR } from "../lifecycle-types"
export type { ChapterDraft, DraftAdoptionGate, DraftGateStatus, DraftStatus } from "../lifecycle-types"
export { acceptFindingRewriteDraft, blockDeepChapterSession, buildLifecycleStatus, buildNextStatus, completeDeepChapterSession, computeChaseDebtState, createNovelSessionId, getExternalDraftFuseExtension, getExternalDraftReviewHistory, getExternalDraftRevisionCount, getManagedDraftAdoptionGate, grantExternalDraftFuseExtension, isActiveChatDeepChapterSession, isStatusCasConflictError, loadNovelSessionStatus, markExternalDraftAcceptedInStatus, markSessionInterrupted, MAX_STATUS_CAS_RETRIES, mergeConcurrentStatusUpdates, mergeNovelSessionStatusAtomically, novelSessionStatusPath, pauseDeepChapterSession, persistDeepChapterCheckpoint, reconcileArchivedDraftsInStatus, reconcileArchivedDraftsInStatusWithUpdater, recordArcSettlement, rejectDeepChapterDraft, rejectFindingRewriteDraft, requireManagedDeepChapterDraft, resolveInterruptedSessionResumeCheckpoint, resolveStatusResumeCheckpoint, saveNovelSessionStatus, setCanonMigrationMode, startDeepChapterSession, subscribeStatusJson, syncExternalDraftToSessionStatus, updateChaseDebtStatus, writeFindingRewriteDraft, appendStageMetric, updateNovelSessionStatus } from "../novel-session-status"
export type { ArcSettlementRecord, ChaseDebt, ChaseDebtEvent, ChaseDebtStatus, ChaseDebtType, ExternalDraftReviewRoundEntry, ExternalDraftStatusEntry, MarkExternalDraftAcceptedInput, NovelSessionStatus, ReconcileArchivedDraftsStatusInput, RecordArcSettlementInput, StageMetricEntry, SyncExternalDraftStatusInput, RouteShellMode, AntiAiMode, CanonMigrationMode, NovelSessionStatusMutator, NovelDraftStatus } from "../novel-session-status"
export { createDefaultNovelProjectMeta, inspectNovelProjectMeta, loadNovelProjectMeta, saveNovelProjectMeta } from "../project-meta"
export type { NovelProjectMeta, NovelProjectMetaState } from "../project-meta"
export { route as routeControlState, firstFailedGate } from "./control-kernel"
export type { RoutePhase, RouteStage, GateVerdict, RouteGates, ArcBoundary, PlanningTier, WarnAnnotation, RouteAction, ArcTransitionStep, RouteRole, Instruction as RouteInstruction, ControlState as RouteControlState, RouteShellMode as KernelRouteShellMode, AntiAiMode as KernelAntiAiMode } from "./control-kernel"
export { MAIN_CONTROL_ANTIGRAVITY_SUBAGENT_TOOL_NAMES, MAIN_CONTROL_CLOSURE_TOOL_NAMES, MAIN_CONTROL_MCP_WRITE_TOOL_NAMES, MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES, MAIN_CONTROL_REFERENCE_TOOL_NAMES, MAIN_CONTROL_STAGE2_TOOL_MASKS, MAIN_CONTROL_STEWARD_TOOL_NAMES, MAIN_CONTROL_SYSTEM_PROMPT, MAIN_CONTROL_TOOLS, assertTrustedWorkspaceProjectPath, createMainControlAntigravitySubagentTools, createMainControlClosureTools, createMainControlMcpWriteTools, createMainControlProjectTools, createMainControlReferenceTools, createMainControlStewardTools, parseDraftReceipts, resolveWikiPath, runMainControlAgent } from "./main-control"
export type { IsolatedDraftReviewInput, IsolatedDraftReviewVerdict, MainControlAntigravitySubagentToolDeps, MainControlAntigravitySubagentToolName, MainControlClosureToolDeps, MainControlClosureToolName, MainControlDeps, MainControlDraft, MainControlMcpWriteToolDeps, MainControlMcpWriteToolName, MainControlProjectLifecycleToolName, MainControlProjectToolDeps, MainControlReferenceToolDeps, MainControlReferenceToolName, MainControlResult, MainControlStep, MainControlStewardToolName, MainControlStewardToolsDeps, ProjectLifecycleActivationResult, RunMainControlOptions } from "./main-control"
export { buildMainControlProviderGapActivity, buildMaxRoundsContinuationGoal, resolveCanonicalProjectLifecycleAction, resolveMainControlProviderCapabilityGap } from "./main-control-helpers"
export type { MainControlProviderGap, MainControlProviderGapKind } from "./main-control-helpers"
export { MAIN_CONTROL_HARD_REDLINES, applyAutonomyModeToTool, redactSecretFields, resolveStewardActionPermission, resolveStewardPermission } from "./main-control-steward-policy"
export type { MainControlHardRedline, StewardRiskTier } from "./main-control-steward-policy"
export { ALL_STEWARD_COVERED_VIEWS, STEWARD_VIEW_CAPABILITY_MAP, createUiNavigateTool, isValidSettingsCategory, isValidStewardView, resolveStewardNavigateTarget } from "./main-control-steward-registry"
export type { StewardDomainId, StewardViewCapability, UiNavigateToolDeps } from "./main-control-steward-registry"
export { cancelStewardJob, getStewardJob, listStewardJobs, resetStewardJobs, startStewardJob, subscribeStewardJobs } from "./main-control-job-hub"
export type { StartStewardJobInput, StewardJobKind, StewardJobRecord, StewardJobStatus } from "./main-control-job-hub"
export { createMainControlConfirmController } from "./main-control-confirm"
export type { MainControlConfirmController, MainControlConfirmControllerOptions, MainControlConfirmOutcome } from "./main-control-confirm"
export { createMainControlQualityDeps, resolveDeepChapterRunner, stripCodeFence } from "./main-control-quality"
export type { MainControlQualityOptions } from "./main-control-quality"
export { MAIN_CONTROL_TRACE, buildTraceEntries, buildTraceSnapshot, loadTraceSnapshot, saveTraceSnapshot, toWorkflowToolCalls, traceSnapshotPath } from "../telemetry/main-control-trace"
export type { MainControlTraceActivity, MainControlTraceSnapshot, TraceEntry, TraceSnapshotIssue, TraceSnapshotLoad } from "../telemetry/main-control-trace"
export { EXTERNAL_NODES, PIPELINE_STAGES, REWORK_EDGES, projectPipelineMotion } from "./pipeline-motion-projection"
export type { MotionLogEntry, MotionNodeDetail, MotionNodeKind, MotionNodeProjection, MotionNodeState, MotionStage, PipelineMotionInput, PipelineMotionProjection, ReworkEdge } from "./pipeline-motion-projection"
export { projectSettingState, loadSettingProjection, relationshipEntryId, deriveRelationshipEntries, buildRelationshipLibraryArtifact } from "./setting-projection"
export type { CastRow, RelationshipEdge, SettingProjection, SettingProjectionLoader } from "./setting-projection"
export { projectMethodologyUsage } from "./methodology-projection"
export type { MethodologyProjection, MethodologyStageRow } from "./methodology-projection"
export { CLOSURE_SOURCE_NARRATIVE, loadClosureProjection, projectClosureState } from "./closure-projection"
export type { ClosureKind, ClosureProjection, ClosureProjectionLoader, ClosureRow, ClosureSources } from "./closure-projection"
export { AGENT_STUDIO_SETTING_CATALOG, compareCodePoints, projectAgentStudioSettings } from "./agent-studio-projection"
export type { AgentStudioCatalogEntry, AgentStudioProjection, AgentStudioProjectionTotals, AgentStudioSettingRow, AgentStudioSettingStatus } from "./agent-studio-projection"
export { persistNovelConfigPatch, NovelConfigPersistError } from "../novel-config-persist"
export type { PersistNovelConfigPatchInput } from "../novel-config-persist"
export { projectMainControlSettings, clampChapterTargetChars, clampMainControlMaxRounds, normalizeMainControlAutonomyMode, MAIN_CONTROL_CHAPTER_TARGET_MIN, MAIN_CONTROL_CHAPTER_TARGET_MAX, MAIN_CONTROL_CHAPTER_TARGET_FALLBACK, MAIN_CONTROL_MAX_ROUNDS_DEFAULT } from "./main-control-settings"
export type { MainControlSettingsView, MainControlPreWriteGateMode, MainControlAutonomyMode } from "./main-control-settings"
export { adoptMainControlDraft, createMainControlAcceptSeam, listPendingTrainingProposalRules, resolveMainControlDraftTarget, reviewPendingTrainingProposalRules } from "./main-control-draft-actions"
export type { CandidateLearnedRuleRecord, ListPendingTrainingProposalRulesDeps, MainControlAdoptDraftDeps, MainControlAdoptDraftInput, MainControlContinuationTrainingOptIn, MainControlContinuationTrainingOption, PendingTrainingProposalRulesSnapshot, ReviewPendingTrainingProposalRulesDeps, ReviewPendingTrainingProposalRulesInput } from "./main-control-draft-actions"
export { buildMainControlGateRows, rerunMainControlGates } from "./main-control-gate-rerun"
export type { MainControlGateRow, RerunMainControlGatesDeps, RerunMainControlGatesInput, RerunMainControlGatesResult } from "./main-control-gate-rerun"
export { loadConfirmedPlanRecord, saveConfirmedPlan } from "./confirmed-plan-store"
export type { ConfirmedPlanRecord, ConfirmedPlanSource } from "./confirmed-plan-store"
export { HARD_FUSE_LIMIT, FUSE_EXTENSION_STEP, DEFAULT_STAGNATION_WINDOW, evaluateRevisionFuse, ARBITER_CONSULT_LIMIT, GATE_PRIORITY } from "./control-sentinels"
export type { RevisionFuseEvaluation, RevisionRoundRecord, RevisionTrajectoryKind } from "./control-sentinels"
export { withProjectLock } from "../novel-locks"
export { DEFAULT_SIMULATION_LOOKAHEAD_THRESHOLD, evaluateSimulationLookahead } from "./simulation-lookahead-helpers"
export type { SimulationLookaheadStatus, StoryFramework } from "./simulation-lookahead-helpers"
export { MEMORY_GAP_READY_DRAFT_THRESHOLD, collectReadyDraftGapStats, evaluateFormalMemoryGapWarning } from "./memory-gap-helpers"
export type { FormalMemoryGapWarning, ReadyDraftGapStats } from "./memory-gap-helpers"
export {
  acquireResourceLease,
  assertLeaseWritable,
  listActiveResourceLeases,
  releaseResourceLease,
  resourceLeasesFilePath,
  validateResourceKey,
} from "./resource-leases"
export type {
  AcquireResourceLeaseInput,
  AcquireResourceLeaseResult,
  AssertLeaseWritableInput,
  AssertLeaseWritableResult,
  ReleaseResourceLeaseInput,
  ReleaseResourceLeaseResult,
  ResourceLeaseConflictInfo,
  ResourceLeaseRecord,
  ResourceLeasesStore,
} from "./resource-leases"
export {
  attachUnitDraft,
  batchUnitsFilePath,
  createBatchUnit,
  evaluateUnitGate,
  finalizeBatchUnit,
  getBatchUnitState,
  listBatchUnits,
  recordUnitBlindReviewScorecard,
  submitUnitForBlindReview,
  validateBlindReviewScorecard,
} from "./batch-unit-orchestrator"
export type {
  AttachUnitDraftInput,
  BatchChapterStage,
  BatchUnitChapterEntry,
  BatchUnitCommitExecutionContext,
  BatchUnitCommitExecutor,
  BatchUnitGatePolicy,
  BatchUnitGatePolicyInput,
  BatchUnitRecord,
  BatchUnitsStore,
  BatchUnitStatus,
  BlindReviewAuditRecord,
  BlindReviewBundle,
  BlindReviewChapterScore,
  BlindReviewIssue,
  BlindReviewSoulQuestions,
  BlindReviewValidationResult,
  BlindReviewVerdict,
  ChapterMechanicalGateRecord,
  ChapterSnapshotStageRecord,
  CreateBatchUnitInput,
  EvaluateUnitGateInput,
  EvaluateUnitGateResult,
  FinalizeBatchUnitInput,
  FinalizeBatchUnitResult,
  ListBatchUnitsFilter,
  NormalizedBlindReviewScorecard,
  RecordUnitBlindReviewInput,
  RecordUnitBlindReviewResult,
  SubmitUnitBlindReviewInput,
  SubmitUnitBlindReviewResult,
  ValidateScorecardContext,
} from "./batch-unit-orchestrator"
