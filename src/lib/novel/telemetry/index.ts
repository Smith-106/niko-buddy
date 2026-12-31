// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/telemetry 轻量公开子入口（仅暴露运行热力纯函数与持久化，不拉入 module-atlas.generated.json）。
 */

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
  loadHeatSnapshot,
  saveHeatSnapshot,
} from "./module-heat-persist"
export type { ModuleHeatSnapshot } from "./module-heat-persist"
export {
  pipelineTelemetryFilePath,
  queryPipelineTelemetry,
  recordPipelineTelemetryEvent,
} from "./pipeline-telemetry"
export type {
  BlockingGateFrequency,
  PipelineTelemetryEvent,
  PipelineTelemetryEventInput,
  PipelineTelemetryFailureCategory,
  PipelineTelemetryOutcome,
  PipelineTelemetryReport,
  PipelineTelemetryStage,
  PipelineTelemetryStore,
  QueryPipelineTelemetryOptions,
  RecordPipelineTelemetryResult,
  StageDurationStats,
} from "./pipeline-telemetry"
