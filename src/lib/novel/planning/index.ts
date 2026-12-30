/**
 * Wave 3 计划模式 — canonical 公共出口。
 *
 * 主链/UI 只从本文件导入（耦合治理：与 user-memory/reference 同款分层纪律）。
 */

export {
  buildChapterPlanView,
  buildChapterPlan,
  PLAN_DIMENSION_CHAR_BUDGET,
  type ChapterPlanInput,
  type PlanSource,
} from "./aggregate"
export {
  buildPlanningPrefillBlock,
  appendPlanningBlockToTaskBrief,
  taskBriefHasPlanningBlock,
  PLANNING_BLOCK_MARKER,
} from "./prefill"
export type {
  ChapterPlanView,
  ChapterPlanOptions,
  CharacterPlanItem,
  PlanDimensionStatus,
  // P2-IMP-11 四新维类型面
  PlanDimensionSlice,
  StateDeltaPlanItem,
  ParticlePlanItem,
} from "./types"
export {
  auditProjectPacingCadence,
  createEmptyPacingBlueprintStore,
  evaluatePacingCadence,
  formatPacingCadencePromptDigest,
  loadPacingBlueprint,
  savePacingBlueprint,
  upsertPacingBlueprint,
} from "./pacing-blueprint"
export type {
  AuditProjectPacingCadenceOptions,
  ChapterDeltaTelemetry,
  ChapterPacingTone,
  EvaluatePacingCadenceInput,
  NextVolumeExplorationTrigger,
  PacingBlueprintPatch,
  PacingBlueprintStore,
  PacingCadenceMetrics,
  PacingCadenceReport,
  PacingDeltaDimension,
  PacingFuseId,
  PacingFuseResult,
  PacingFuseSeverity,
  PacingTrafficLight,
  UpsertPacingBlueprintOptions,
  VolumePacingBudget,
  VolumePeakPlan,
} from "./pacing-blueprint"
export {
  castCallbacksToContextText,
  computeAbsenceWeight,
  suggestCastCallbacks,
  suggestProjectCastCallbacks,
} from "./cast-callback-scheduler"
export type {
  CastCallbackForeshadowingRef,
  CastCallbackResult,
  CastCallbackScoreBreakdown,
  CastCallbackSubplotRef,
  CastCallbackSuggestion,
  LocationCallbackSuggestion,
  PeakTransitionHint,
  SuggestCastCallbacksInput,
  SuggestProjectCastCallbacksDeps,
  SuggestProjectCastCallbacksOptions,
} from "./cast-callback-scheduler"
export {
  TWO_LAYER_WRITING_GOVERNANCE_VERSION,
  buildTwoLayerWritingGovernance,
} from "./writing-governance"
export type {
  BuildTwoLayerWritingGovernanceInput,
  GovernanceLayerSourceRef,
  HardConstitutionLayer,
  SoftCraftGuideLayer,
  TwoLayerWritingGovernance,
} from "./writing-governance"
export {
  auditOutlineDrift,
  detectVolumeBoundaryConflicts,
  evaluateOutlineDrift,
  reanchorOutline,
} from "./outline-drift"
export type {
  AuditOutlineDriftOptions,
  CustomMilestoneOverride,
  MilestoneAlignment,
  MissedMilestoneItem,
  OutlineDriftDeps,
  OutlineDriftReport,
  OutlineDriftSeverity,
  OutlineReanchorChange,
  OutlineReanchorDiffPreview,
  OutlineVolumeRangeSummary,
  ReanchorOutlineOptions,
  ReanchorOutlineResult,
  UnplannedBranchItem,
  VolumeBoundaryConflict,
  VolumeBoundaryConflictCode,
} from "./outline-drift"
export {
  WORLD_TOPOLOGY_FILE,
  createEmptyWorldTopologyStore,
  findShortestTravelPath,
  loadWorldTopology,
  parseWorldTopologyRaw,
  resolveLocationId,
  saveWorldTopology,
  shortestTravelHours,
  upsertWorldTopology,
  worldTopologyFilePath,
} from "./world-topology"
export type {
  InjuryDebuffRecord,
  ShortestTravelOptions,
  ShortestTravelResult,
  TravelMode,
  UpsertWorldTopologyOptions,
  WorldCoordinates,
  WorldLocationNode,
  WorldRouteEdge,
  WorldTopologyPatch,
  WorldTopologyStore,
} from "./world-topology"
export {
  checkProjectSpatiotemporalContinuity,
  evaluateSpatiotemporalContinuity,
} from "./spatiotemporal-guard"
export type {
  CheckProjectSpatiotemporalOptions,
  EvaluateSpatiotemporalInput,
  InferredTimelineAnchor,
  InferredTimelineSummary,
  SpatiotemporalContinuityReport,
  SpatiotemporalIssue,
  SpatiotemporalIssueCode,
  SpatiotemporalSeverity,
} from "./spatiotemporal-guard"
export {
  CAUSAL_CHAIN_GRAPH_FILE,
  auditSetupPayoffSufficiency,
  linkCausalChain,
  loadCausalChainGraph,
} from "./causal-chain-graph"
export type {
  AuditSetupPayoffOptions,
  CausalAuditRiskLevel,
  CausalChainGraphStore,
  CausalChainLink,
  CausalChainStatus,
  ChapterPayoffAuditEntry,
  LinkCausalChainInput,
  LinkCausalChainResult,
  PrePlantingSuggestion,
  SetupPayoffSufficiencyReport,
  UnanchoredPayoffFinding,
  UnanchoredPayoffReason,
} from "./causal-chain-graph"
export {
  executeChapterSliceToDrafts,
  planChapterSliceDrafts,
  suggestCliffhangerCuts,
  undoChapterSliceDrafts,
} from "./cliffhanger-slicer"
export type {
  ChapterSliceDraftDeps,
  ChapterSlicePlan,
  ChapterSliceUndoDeps,
  CliffhangerCutCandidate,
  CliffhangerCutPlanOption,
  CliffhangerCutSuggestionReport,
  CliffhangerRedFlagCode,
  CliffhangerRedFlagHit,
  CliffhangerSignalHit,
  CliffhangerSignalKind,
  ExecuteChapterSliceInput,
  ExecuteChapterSliceResult,
  ExecutedSliceDraftRecord,
  PlanChapterSliceDraftsInput,
  PlannedChapterSlice,
  SliceSourceLineage,
  SuggestCliffhangerCutsInput,
  UndoChapterSliceInput,
  UndoChapterSliceResult,
} from "./cliffhanger-slicer"
export {
  CANONICAL_TERM_CATEGORIES,
  evaluateCanonicalTermGate,
  findUnexemptedForbiddenVariants,
  loadCanonicalTerms,
  saveCanonicalTerms,
} from "./canonical-terms"
export type {
  CanonicalTermCategory,
  CanonicalTermEntry,
  CanonicalTermFinding,
  CanonicalTermFindingCode,
  CanonicalTermFindingSeverity,
  CanonicalTermGateReport,
  CanonicalTermsStore,
} from "./canonical-terms"
export {
  deriveStoryClockSummary,
  parseChapterTimelineMeta,
  shouldBlockMainlineHeadWrite,
} from "./story-timeline-axis"
export type {
  ChapterTimelineMeta,
  DeriveStoryClockInput,
  DerivedCharacterAge,
  StoryCharacterAgeInput,
  StoryClockSummary,
  StoryCountdownItem,
  StoryCountdownUnit,
  StoryCountdownUrgency,
  StoryDeadlineInput,
  StoryTimelineMode,
} from "./story-timeline-axis"
export {
  DEFAULT_DAILY_TARGET_WORDS,
  DEFAULT_STALE_DRAFT_DAYS,
  MAX_DAILY_TARGET_WORDS,
  MIN_DAILY_TARGET_WORDS,
  PRODUCTION_WINDOW_OPTIONS,
  buildVolumeBurndownSeries,
  computeProductionCockpitMetrics,
  findStaleDraftArtifacts,
} from "./production-cockpit"
export type {
  BuildVolumeBurndownInput,
  ComputeProductionCockpitInput,
  DailyOutputPoint,
  DraftArtifactEntry,
  FindStaleDraftsOptions,
  ProductionChapterRecord,
  ProductionChapterStatus,
  ProductionCockpitMetrics,
  ProductionVolumeTarget,
  ProductionWindowDays,
  RunwayAlertLevel,
  StaleDraftArtifact,
  VolumeBurndownPoint,
  VolumeBurndownSummary,
} from "./production-cockpit"
