// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/governance 领域公开子入口（显式具名导出，禁止通配符重导出）。
 */

export type { GateKey } from "../review/audit-taxonomy"
export { dismissFinding } from "../review/continuity-overrides-store"
export { formatDoctorReport, runProjectDoctor } from "./doctor"
export type { DoctorFinding, DoctorReport, DoctorSeverity } from "./doctor"
export { assertInvariantsNotDisabled, pickInvariantOverrides } from "../config-invariants"
export { collectKbMetrics } from "../canon/kb-observability"
export type { KbMetrics, MetricSample } from "../canon/kb-observability"
export { GATE_TIMEOUT_MS, LOOP_WINDOW_MS, LOOP_THRESHOLD, PROTECTED_PREFIXES, DESTRUCTIVE_OPS, DERIVED_ROOTS, GATE_CONFIRM_PREFIX, GATE_DENIED_PREFIX, REBUILD_CLASSES, GATE_DECISIONS, GATE_ACTORS, classifyRebuildClass, effectiveDecision, hitCriteria, isDestructiveOp, isProtectedTarget, normalizeGateTarget, parseGateError } from "../confirm-gate/gate-classify"
export type { GateActor, GateDecision, GateOutcome, LoopState, ParsedGateError, PendingGate, RebuildClass } from "../confirm-gate/gate-classify"
export { classifyGate, confirmGate, fetchLoopState, isExpired, listPendingGates, rejectGate, remainingWindowMs, resolveGate, resumeAfterHalt, timeoutSeconds } from "../confirm-gate/gate-client"
export { TRUST_LEVELS, TRUST_ORIGINS, classifyTrustLevel, importEvidence, isTrustLevel, mayEnterCanonTruth } from "./trust-authority"
export type { TrustEvidence, TrustLevel, TrustOrigin } from "./trust-authority"
export { DRAFT_AUTO_ARM_SCHEMA, AutoArmStatusError, applyDraftAutoArmPatch, assertAutoArmPatchNeverAccepts, buildDraftAutoArmPatch, buildDraftAutoArmRecord } from "./auto-arm-status"
export type { DraftAutoArmPatch, DraftAutoArmStatus } from "./auto-arm-status"
export { buildDashboardEvidenceSnapshot, deriveBookHealthSummaries, deriveEvidenceGateStatuses, deriveSubGateAlerts } from "./dashboard-evidence"
export type { BookHealthSummary, SubGateAlertItem } from "./dashboard-evidence"
export { GATE_RUN_INTENT_REF_PREFIX, MAIN_CONTROL_RERUN_INTENT, NON_AUTHORITATIVE_GATE_RUN_INTENTS, isAuthoritativeGateRun, readGateRunIntent, selectAuthoritativeEvents, toAuthoritativeLedger } from "./gate-run-authority"
export type { GateRunAuthorityOptions } from "./gate-run-authority"
export type { GateRunStatus } from "./rule-stack"
export { auditRetrievedChunk } from "../skills/prompt-injection-auditor"
export type { InjectionAuditVerdict } from "../skills/prompt-injection-auditor"
export { runDocumentQualityGate, runDocumentQualityGateWithSidecar } from "../review/document-quality-gate"
export type { DocumentQualityGateOptions, DocumentQualityGateResult, PaddleOcrSidecarHook, PaddleOcrSidecarRequest, PaddleOcrSidecarResponse } from "../review/document-quality-gate"
export { lintOpenKbWiki, lintProjectOpenKbWiki } from "../canon/openkb-linter"
export type { OpenKbLintDimension, OpenKbLintIssue, OpenKbLintOptions, OpenKbLintReport, OpenKbLintSeverity, OpenKbWikiPageInput } from "../canon/openkb-linter"
export { rebindChapterSourceTaintInStore } from "../memory/source-taint-tracker"
export {
  compileRetconPatchDispatchPlan,
  createRetconPlan,
  expandRetconTermsWithAliases,
  loadRetconPlans,
  resolveRetconTicket,
} from "./retcon-workflow"
export type {
  CreateRetconPlanInput,
  RetconPatchDispatchPlan,
  RetconPlan,
  RetconPlansStore,
  RetconTicket,
  RetconTicketStatus,
  ResolveRetconTicketInput,
  ResolveRetconTicketResult,
} from "./retcon-workflow"
