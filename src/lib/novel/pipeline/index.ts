// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/pipeline 领域公开子入口（显式具名导出，禁止通配符重导出）。
 */

export { canonicalizeContextPackForHash, formatMeasurementFingerprintSummary } from "./measurement-fingerprint"
export type { MeasurementFingerprint } from "./measurement-fingerprint"
export { buildTaskDirective, routeTask } from "../control-plane/task-router"
export type { NovelTaskIntent, TaskRouteResult } from "../control-plane/task-router"
export { applyTaskSkillOverride, isTaskPromptKey, resolveTaskExtraPrompt, resolveTaskSkillNames } from "./task-customization"
export type { TaskSkillOverrideResult } from "./task-customization"
export { JOURNAL_DIR_NAME, JOURNAL_TTL_MS, JOURNAL_SCHEMA_VERSION, setJournalTtlMs, sanitizeJournalTtlMs, effectiveJournalTtlMs, journalDirPath, journalFilePath, parentDir, defaultStageJournalDeps, buildStageJournalRuntime, computeInstructionDigest, buildStageRecord, parseJournalLines, findLatestRecord, serializeRecord, saveJournalEntry, loadJournalEntry, resolveStageOutput, isExpired as isStageRecordExpired } from "./stage-output-journal"
export type { StageOutputRecord, StageJournalDeps, StageJournalRuntime, StageCacheLookup } from "./stage-output-journal"
export { RUN_EVENT_LEDGER_SCHEMA_VERSION, RUN_EVENT_KINDS, RUN_EVENT_ACTORS, BUDGET_COST_SCHEMA, RUN_EVENT_SCHEMA, RunEventLedgerError, RunEventIntegrityError, appendRunEvent, appendRunEvents, createRunEventLedger, recordGateRunEvents, checkGateEventCoverage, readGateRunPayload, gateDisplayStatus, gateDisplayLabel, sliceRunEvents, eventsByReplayId, listReplayIds, aggregateBudgetCost, latestEventOf } from "./run-event-ledger"
export type { RunEvent, RunEventInput, RunEventKind, RunEventActor, BudgetCost, RunEventLedger, GateEventCoverage, GateDisplayStatus, RunEventFilter, BudgetCostSummary } from "./run-event-ledger"
export { RUN_EVENTS_FILENAME, RunEventLedgerStoreError, appendRunEventToStore, appendRunEventsToStore, createFsRunEventLedgerStoreDeps, loadRunEventLedgerStore, runEventsPath } from "./run-event-ledger-store"
export type { RunEventAppendInput, RunEventLedgerStoreDeps } from "./run-event-ledger-store"
export { buildCorrectionLoopStats } from "../review/repair-loop"
export type { CorrectionLoopGateStat, CorrectionLoopStats } from "../review/repair-loop"
export { NOVEL_SKILL_STAGES, groupWorkflowTemplates, listWorkflowTemplateRegistry } from "./workflow-template-registry"
export type { WorkflowTemplateEntry, WorkflowTemplateGroup } from "./workflow-template-registry"
export { acceptDraftAndIngest, buildIngestActivity, classifyMemoryIngest, formatDraftAdoptNote, formatMemoryIngest, formatPostAcceptAnalysisSummary, readBackMemoryIngest } from "../chapter/accept-draft-with-ingest"
export type { AcceptDraftAndIngestInput, AcceptDraftAndIngestResult, AcceptDraftIngestStatus, AgreementFindingInput } from "../chapter/accept-draft-with-ingest"
export { runDeepChapterGenerationConsensus } from "./consensus-writing"
export type { ConsensusTrace, ConsensusTraceListener } from "./consensus-writing"
export { resolveResidualCampaignFields } from "../review/residual-campaign"
export { computeCheckpointDigest, stableStringify as stableCheckpointStringify } from "./checkpoint-digest"
export { CONSENSUS_CANON_DIGEST_MAX_CHARS, buildConsensusCanonDigest } from "./consensus-aggregate"
export type { ConsensusCanonDigestInput } from "./consensus-aggregate"
export { BUILTIN_WORKFLOW_HOOK_IDS, WORKFLOW_CONFIG_VERSION, WORKFLOW_SKILL_STAGES, createDefaultWorkflowConfig, filterWorkflowSkillHooks, loadWorkflowConfig, normalizeWorkflowConfig, resetWorkflowConfig, resolveEffectiveWorkflowNovelConfig, saveWorkflowConfig } from "../control-plane/workflow-config-store"
export type { WorkflowConfig, WorkflowConfigInput, WorkflowConfigWriteOptions, WorkflowStageSettings, WorkflowTemplateOverrides } from "../control-plane/workflow-config-store"
export { DEFAULT_PACING_TARGET, DEFAULT_THRILL_TARGET, THRILL_PACING_DIRECTIVE_HEADER, buildThrillPacingRepairDirective, diagnoseThrillPacingNeeds } from "../planning/thrill-pacing-repair"
export type { BuildThrillPacingDirectiveInput, ThrillPacingDiagnosis, ThrillPacingThresholds } from "../planning/thrill-pacing-repair"
export { STAGE_HEAT_MODULE, emitClosureToolTelemetry, emitPipelineStageEvent, recordPipelineRunEvents, recordStageHeatMetric, resolvePositiveChapterNumber } from "./pipeline-event-recorder"
export type { ClosureToolTelemetryInput, PipelineRecorderDeps, PipelineStageEmissionInput } from "./pipeline-event-recorder"
export { BLIND_CONTINUATION_PROMOTED_FROM, DEFAULT_BLIND_SPLIT_RATIO, DEFAULT_BLIND_TRAINING_CHAPTER_CAP, DEFAULT_MIN_CHAPTER_CHARS, TrainingRuleSafetyError, acceptPendingTrainingRule, analyzeBlindContinuationPairs, assertBlindInputsLeakFree, assertSafeTrainingRulePayload, buildBlindContinuationHoldouts, buildBlindContinuationPrompts, computeContinuationDiffMetrics, quantizeTargetCharsBand, rejectPendingTrainingRule, runBlindContinuationTraining, sanitizeTrainingRuleText, synthesizePendingTrainingRules, toBlindPredictorPrompt } from "./continuation-training"
export type { AcceptedLearnedTrainingRule, BlindContinuationComparison, BlindContinuationPredictor, BlindContinuationPrompt, BlindContinuationTrainingInput, BlindContinuationTrainingResult, BlindPredictorPrompt, BlindTrainingChapterInput, ContinuationDiffMetrics, PendingTrainingRuleCandidate, RejectedTrainingRuleCandidate, SealedContinuationHoldout, TargetCharsBand, TrainingRuleDimension, TrainingRuleStatus } from "./continuation-training"
export { OverlapPipelineScheduler, PipelineSafetyViolationError, PipelineTimingCollector, assertDraftPendingForGate, assertGateAllowsPromotion, assertNoSalvageFailedGate, createChapterPipelineGuard, recordStartupPhaseTiming, runOverlappedChapterPipeline } from "./pipeline-concurrency"
export type { ChapterPipelineGuard, OverlapPipelineRunConfig, OverlappedChapterReportItem, OverlappedDraftStatus, OverlappedGateOutcome, OverlappedPipelineResult, OverlappedWriterDraft, PipelineSafetyViolationCode, PipelineTimingEntry, PipelineTimingSummary } from "./pipeline-concurrency"
export { LEGACY_AGENT_OS_SURFACES, LegacyAgentOsDisabledError, assertLegacyAgentOsOptIn, getLegacyAgentOsGuardMetadata, isLegacyAgentOsEnabled } from "./legacy-agent-os-gate"
export type { LegacyAgentOsGuardMetadata, LegacyAgentOsSurface } from "./legacy-agent-os-gate"
