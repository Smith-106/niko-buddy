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
  CHAPTER_PACING_TONES,
  DEFAULT_FIGHT_CADENCE_INTERVAL,
  DEFAULT_MAX_BOSS_ENCOUNTERS_PER_VOLUME,
  DEFAULT_MAX_CONSECUTIVE_SUPPRESSION,
  DEFAULT_MAX_PEAK_OVERSHOOT_RATIO,
  DEFAULT_MAX_ZERO_DELTA_STREAK,
  DEFAULT_PRE_VOLUME_END_LOOKAHEAD,
  DEFAULT_TOTAL_TARGET_WORD_RANGE,
  PACING_BLUEPRINT_FILE,
  PACING_BLUEPRINT_SCHEMA_VERSION,
  PACING_DELTA_DIMENSIONS,
  auditProjectPacingCadence,
  createEmptyPacingBlueprintStore,
  evaluatePacingCadence,
  formatPacingCadencePromptDigest,
  loadPacingBlueprint,
  normalizePacingBlueprintStore,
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
  DEFAULT_MAX_CALLBACK_SUGGESTIONS,
  DEFAULT_MIN_ABSENCE_CHAPTERS,
  MAX_CALLBACK_SUGGESTIONS,
  MAX_LOCATION_CALLBACKS,
  MIN_CALLBACK_SUGGESTIONS,
  PEAK_TRANSITION_WINDOW_CHAPTERS,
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
  DEFAULT_DRIFT_THRESHOLD_CHAPTERS,
  DEFAULT_MAX_SHIFT_CHAPTERS,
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
  WORLD_TOPOLOGY_SCHEMA_VERSION,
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
  CAUSAL_CHAIN_GRAPH_SCHEMA_VERSION,
  CAUSAL_CHAIN_STATUSES,
  DEFAULT_MIN_SETUP_LEAD_CHAPTERS,
  MAX_CAUSAL_CHAPTER_NUMBER,
  auditSetupPayoffSufficiency,
  createEmptyCausalChainGraphStore,
  linkCausalChain,
  loadCausalChainGraph,
  saveCausalChainGraph,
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
