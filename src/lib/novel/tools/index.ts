// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/tools 领域公开子入口（显式具名导出，禁止通配符重导出）。
 */

export { buildAgentSystemSuffix, detectEditIntent, parseAgentResponse } from "../control-plane/agent-parser"
export type { FileEditAction } from "../control-plane/agent-parser"
export { applyFileEdits, listScopeFiles, readScopeFileContents } from "../agent-tools"
export type { FileEditResult } from "../agent-tools"
export { queryInspectorState } from "./inspector-query"
export type { InspectorSnapshot } from "./inspector-query"
export { NOVEL_ROLE_TEMPERATURES, getNovelRoleTemperature, resolveDefaultModel, resolveModelConfig, resolveNovelModel, resolveOptionalRoleModel } from "./model-resolver"
export type { ModelResolverStoreSnapshot, NovelRoleTemperatureKey, NovelTaskType, OptionalNovelRoleTask } from "./model-resolver"
export { configureMonaco } from "./monaco-loader"
export { testNovelModel } from "./novel-model-test"
export type { TestableNovelModelTask } from "./novel-model-test"
export { readSoulDoc, writeSoulDoc } from "./soul-doc"
export { buildSignedWebhookRequest, dispatchNotify, verifyWebhookSignature } from "./webhook-notifier"
export type { NotifyEvent, NotifyEventType } from "./webhook-notifier"
export { verifyPovEpistemicIntegrityWithSlm } from "./ollama-slm-adapter"
export type { EpistemicCheckResult } from "./ollama-slm-adapter"
export { CONFLICT_DEFAULT_RESOLUTION, CONFLICT_PREFIX, CREDENTIAL_REF_PREFIX, DEFAULT_SYNC_ENABLED, FORBIDDEN_REMOTE_SEGMENTS, LOCAL_SYNC_ENDPOINT, SYNC_CONFIG_FILE, SYNC_CONFIG_KEYS, SYNC_JOURNAL_FILE, SYNC_SCHEDULE_INTERVALS, cloudBackupStatus, configureCloudBackup, conflictFileName, decidePull, isRemoteKeyAllowed, isSyncScheduleInterval, listCloudConflicts, pullCloudBackup, pushCloudBackup, readCloudBackupConfig, readSyncSchedulerStatus, runSyncNow, startSyncScheduler, stopSyncScheduler, summarizeConflict, testCloudBackup, validateSyncConfig } from "./sync-client"
export type { GitHubConfig, PullDecision, RevisionState, SyncConfig, SyncConfigFile, SyncConflict, SyncPullResult, SyncPushResult, SyncSchedule, SyncScheduleIntervalMinutes, SyncSchedulerStatus, SyncStatus, SyncTargetKind, SyncTestResult, SyncTickResult } from "./sync-client"
export { VISUAL_APPLIES_TO, VISUAL_ASSET_LINEAGE_SCHEMA, VisualLineageError, assertVisualAppliesTo, buildVisualLineage, visualLineageEvents, visualLineageEvidenceRefs } from "./visual-lineage"
export type { VisualAssetLineage } from "./visual-lineage"
export { MODULE_ATLAS, buildAtlasIndex, moduleEdges, moduleLabel, moduleStageLabel } from "./module-atlas"
export type { ModuleAtlas, ModuleAtlasEntry, ModuleAtlasStage } from "./module-atlas"
export { DEFAULT_HEAT_CAPACITY, aggregateHeat, appendHit, heatTotals, listUnwiredModules, normalizeHeatLevel, recordModuleHit, setModuleHeatSink, stageCoverage, toHeatLog, withModuleHeat } from "../telemetry/module-heat"
export type { HeatLogEntry, HeatTotals, ModuleHeat, ModuleHeatSink, ModuleHit, StageCoverage, UnwiredModule, UnwiredReason } from "../telemetry/module-heat"
export { MODULE_HEAT_SNAPSHOT, heatSnapshotPath, loadHeatSnapshot, saveHeatSnapshot } from "../telemetry/module-heat-persist"
export type { ModuleHeatSnapshot } from "../telemetry/module-heat-persist"
export { WORK_HEATMAP_DEFAULT_BUCKET_MS, WORK_HEATMAP_MAX_BUCKETS, WORK_HEATMAP_NOT_APPLICABLE, parseTimestamp, projectWorkHeatmap, toWorkHeatmapInput } from "./work-heatmap-projection"
export type { WorkHeatmapBucket, WorkHeatmapCell, WorkHeatmapInput, WorkHeatmapLoader, WorkHeatmapOptions, WorkHeatmapProgress, WorkHeatmapProjection, WorkHeatmapRow } from "./work-heatmap-projection"
export { WRITING_PIPELINE_ROLES, projectAgentCapabilityMatrix, roleRequirementsFromDimensions } from "../control-plane/agent-capability-matrix"
export type { AgentCapabilityMatrixInput, AgentCapabilityMatrixProjection, AgentCapabilityMatrixRow, CapabilityRole, CapabilitySkill } from "../control-plane/agent-capability-matrix"
export { computeMyersDiff } from "./diff"
export type { DiffChange, DiffChangeType } from "./diff"
export { DiagnosticBundleAuthorizationError, NOVEL_DIAGNOSTIC_BUNDLE_SCHEMA, buildRedactedDiagnosticBundle, computeSha256HexSync, redactDiagnosticString } from "./diagnostic-bundle"
export type { BuildRedactedDiagnosticBundleInput, RedactedDiagnosticBundle, RedactedDiagnosticBundlePayload } from "./diagnostic-bundle"
