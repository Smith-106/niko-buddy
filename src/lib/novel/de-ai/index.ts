// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/de-ai 领域公开子入口（显式具名导出，禁止通配符重导出）。
 */

export { shutdownAntiAiTelemetrySink } from "./anti-ai-telemetry-sink"
export { applyAntiAiTelemetryConsentOnProjectOpen, loadAntiAiTelemetryConsent, saveAntiAiTelemetryConsent } from "./anti-ai-telemetry-wiring"
export { buildDeAiRewriteMessages, buildDeAiEditMessages, buildQmQuaiSystemPrompt, injectDeAiDirective, loadSmartDeAiSkill, loadUnifiedDeAiSkillPrompt, resolveUnifiedDeAiRuntime, runDeAiDetection, runProjectDeAiDetection, runProjectDeAiDualPass, parseDeAiEditPlan, parseDeAiEditPlanChecked, applyDeAiSpanEdits, extractDeAiChapterBody, DEFAULT_DE_AI_MODE } from "./de-ai-adapter"
export type { DeAiMode, DeAiDetectionHit, DeAiDetectResult, DeAiSpanEdit, DeAiSpanApplyResult, DeAiEditPlanParseResult, DeAiEditError, UnifiedDeAiRuntimeResult } from "./de-ai-adapter"
export { acceptAllDeAiBatchDrafts, acceptDeAiBatchDraft, loadDeAiBatchState, rejectDeAiBatchDraft, runDeAiBatch } from "../de-ai-batch"
export type { DeAiBatchOptions, DeAiBatchProgress, DeAiBatchSummary } from "../de-ai-batch"
export { CHINESE_NOVEL_DE_AI_RULES, DE_AI_CATEGORIES, DE_AI_SEVERITIES, DE_AI_STRUCTURED_RULES, HUMANIZER_CAVITY_GUARD, WEB_NOVEL_GENRES, analyzeExclamationSplit, buildStructuredDeAiRules, filterRulesBySeverity, getGenreBaseline } from "./de-ai-rules"
export type { DeAiCategory, DeAiSeverity, DeAiStructuredRule, ExclamationSplitAnalysis, GenreBaseline, WebNovelGenre } from "./de-ai-rules"
export { BUILT_IN_DE_AI_SKILLS, createBlankProjectDeAiSkill, deAiSkillToUserSkill, deleteProjectDeAiSkill, getAllDeAiSkills, isDeAiSkillConfigCorruptError, loadDeAiSkillConfig, normalizeDeAiSkillConfig, recreateDeAiSkillConfig, resetBuiltInDeAiSkill, resolveAvailableDeAiSkills, resolveEffectiveDeAiSkill, restoreDeAiSkillConfigFromBackup, saveDeAiSkillConfig, setDeAiSkillEnabled, setDefaultDeAiSkill, updateDeAiSkill } from "./de-ai-skill-library"
export type { DeAiSkill, DeAiSkillConfig } from "./de-ai-skill-library"
export { DE_AI_TIERED_OVERRIDES_FILE, TIERED_DEAI_TABLE, buildTieredDeAiOverrideDirective, computeTieredDeAiStats, createEmptyDeAiTieredOverrides, detectTieredDeAi, loadDeAiTieredOverrides, loadEffectiveTieredDeAiTable, mergeTieredDeAiTable, normalizeDeAiTieredOverrides, saveDeAiTieredOverrides } from "./de-ai-tiered-table"
export type { DeAiTieredOverrides, TieredDeAiCategory, TieredDeAiEntry, TieredDeAiHit, TieredDeAiTier } from "./de-ai-tiered-table"
export { repairMarkdownFormatWithAi } from "../export-kit/markdown-quality-ai-repair"
export { finalizeStructuredMarkdownMessage } from "../export-kit/markdown-quality-finalizer"
export { SLOP_CLASSIFY_BLOCK_THRESHOLD, SLOP_CLASSIFY_WARN_THRESHOLD, STYLE_STATS_DEGRADED_AVG, STYLE_STATS_MIN_CHAPTERS, bookStyleStatsToText, cavityPatternPenalty, characterActionsToText, classifySlop, detectCharacterActions, detectChorusSing, detectSilentStretch, overCorrectionReport, overCorrectionToText, rollupStyleStats, slopReportToText, slopScore } from "./mechanical-slop-detector"
export type { BookStyleStats, CharacterActionHit, ChorusHit, OverCorrectionReport, SilentStretch, SlopHit, SlopReport } from "./mechanical-slop-detector"
export { STYLE_RADAR_NOT_APPLICABLE, projectStyleRadar, radarPoints, toPointsAttr } from "./style-radar-projection"
export type { StyleRadarAxis, StyleRadarInput, StyleRadarLoader, StyleRadarProjection, StyleRadarTarget } from "./style-radar-projection"
export { loadStyleRadarInput, chapterDraftPath, parseOutlinePositionBullets } from "./style-radar-loader"
export { AntiAiCandidatePool, getEmbeddedCalibratedIndexMeta } from "./anti-ai-candidate-pool"
export type { AntiAiAnalysisReport, AntiAiTextOrigin, CorpusLoadResult, CorpusSample, StatisticalFactorReport } from "./anti-ai-candidate-pool"
export { assessGoldScaleReadiness, loadGoldScaleMaterials } from "./literary-gold-scale"
export type { GoldScaleReadiness, LiteraryGoldAnchor } from "./literary-gold-scale"
export { deleteStyleExemplar, loadStyleExemplars, markStyleExemplar, pickTopKExemplars, STYLE_EXEMPLARS_TOP_K, STYLE_EXEMPLAR_TEXT_MAX_CHARS, updateStyleExemplar } from "./style-exemplars-loader"
export type { StyleExemplar, StyleExemplarMarkType, UpdateStyleExemplarPatch } from "./style-exemplars-loader"
export { loadStyleProfileSidecar, renderStyleProfileSidecar } from "./style-profile-sidecar"
export type { StyleProfileSidecarInput } from "./style-profile-sidecar"
export { LITERARY_CONTRACT_FOOTER, LITERARY_CONTRACT_HEADER, appendLiteraryContractToTaskBrief, buildLiteraryContractPromptBlock, extractLiteraryContractFromOutlineChapter, normalizeLiteraryContractInput, parseLiteraryContractFromTaskBrief, taskBriefHasLiteraryContract, validateLiteraryContract, validateOutlineLiteraryContract } from "./literary-contract"
export type { ChapterLiteraryContract, LiteraryContractCarrier, LiteraryContractIssueCode, LiteraryContractIssueField, LiteraryContractValidationIssue, LiteraryContractValidationResult } from "./literary-contract"
export { normalizeSourceText, normalizeText, stripInvisibleBypassChars } from "./normalize-source-text"
export type { NormalizeTextResult, StripInvisibleResult } from "./normalize-source-text"
export { formatNormalize, normalizeMojibakeWithScore, textBadnessScore } from "../export-kit/format-normalizer"
export type { FormatNormalizeOptions, FormatNormalizeResult, MojibakeRepairResult } from "../export-kit/format-normalizer"
export { compareOvercorrectionDelta, detectAntiOvercorrection } from "./anti-overcorrection-detector"
export type { AntiOvercorrectionResult, OvercorrectionDeltaReport, OvercorrectionHit, OvercorrectionHitKind } from "./anti-overcorrection-detector"
export { analyzeParagraphRhythm, analyzeTextHygieneAndMarkdownLeak } from "./paragraph-rhythm-gate"
export type { ConsecutiveShortRun, H11HanziOpeningHit, MarkdownLeakHit, ParagraphRhythmFinding, ParagraphRhythmReport, TextHygieneFinding, TextHygieneReport } from "./paragraph-rhythm-gate"
export {
  auditProjectStyleDriftRadar,
  evaluateGoldenPeriodRetention,
  evaluateStyleDriftRadar24,
} from "./style-drift-radar"
export type {
  Baseline24DInput,
  GoldenPeriodRetentionOptions,
  GoldenPeriodRetentionReport,
  ProjectStyleDriftAuditOptions,
  ProjectStyleDriftAuditReport,
  StyleDriftRadarInput,
  StyleDriftRadarReport,
  StyleDriftRadarThresholds,
  StyleSchemaHealth,
} from "./style-drift-radar"
export {
  COMPLIANCE_PLATFORMS,
  checkComplianceAndOriginality,
} from "./compliance-originality-guard"
export type {
  ClicheSkeletonHit,
  ComplianceHit,
  ComplianceOriginalityOptions,
  ComplianceOriginalityReport,
  CompliancePlatform,
  ComplianceRiskTier,
  ComplianceSeverity,
} from "./compliance-originality-guard"
