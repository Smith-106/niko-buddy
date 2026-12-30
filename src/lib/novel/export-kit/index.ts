// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/export-kit 领域公开子入口（显式具名导出，禁止通配符重导出）。
 */

export { DATA_DOMAINS, domainRequiresTypedConfirm } from "./data-domain-registry"
export type { DataDomain } from "./data-domain-registry"
export { listTrash, moveAllToTrash, moveDomainToTrash, purgeTrashStamp, restoreDomainFromTrash, statAllDomains } from "./data-manager"
export type { DomainStat, TrashEntry } from "./data-manager"
export { exportEvidenceChainForReview } from "./evidence-chain-export"
export { countFinalChapters, exportNovelDocx, exportNovelEpub, exportNovelPdf, exportNovelTxt, exportProject, finalizeManuscript, inspectExportableChapters, stripMarkdownForPlainText } from "./export"
export type { DocxExportOptions, DocxExportResult, EbookExportMeta, EbookExportOptions, EbookExportResult, ExportableChaptersInspection, FinalizeManuscriptOptions, FinalizeManuscriptResult, ManuscriptExportOutcome, ManuscriptExportScope, PdfManuscriptExportOptions, TxtExportOptions } from "./export"
export { NBSKILL_PACK_EXTENSION, NBSKILL_PACK_KIND, NBSKILL_PACK_SCHEMA_VERSION, NBSKILL_PACK_SCHEMA_VERSION_V2, PACK_NAME_PATTERN, PACK_TOOL_CATEGORIES, PACK_TOOL_NAME_PATTERN, PACK_TRUST_LEVELS, formatIssuePath, isAllowedToolCategory, packFileName, nbskillPackSchema, packPromptSpecSchema, packToolSpecSchema, parseNbskillPack } from "../skill-pack/pack-format"
export type { NbskillPack, PackPromptSpec, PackToolCategory, PackToolSpec, PackTrustLevel, PackValidationCode, PackValidationIssue, PackValidationResult } from "../skill-pack/pack-format"
export { CREDENTIAL_KEY_PARTS, buildPack, isCredentialLikeKey, serializePack, stripCredentialKeys, stripCredentialLines } from "../skill-pack/pack-export"
export type { ExportOptions, ExportResult, PackExportWarning } from "../skill-pack/pack-export"
export { importNbskillPack, importedSkillsOf, importedSkillsTargetFile } from "../skill-pack/pack-import"
export type { ImportContext, ImportFailure, ImportResult, ImportSuccess } from "../skill-pack/pack-import"
export { SKILL_MD_SCHEMA_ID, exportSkillToSkillMd, importSkillFromSkillMd, parseSkillMdDocument } from "../skills/skill-md-exporter"
export type { SkillMdExportOptions, SkillMdFrontmatter, SkillMdImportOptions, SkillMdNikoBuddyMetadata, SkillMdParseResult } from "../skills/skill-md-exporter"
export { PLATFORM_BUNDLE_PROFILES, buildPlatformBundlePlan, buildPublishManifest, computeBufferRunwayDays, sanitizePlatformChapterBody } from "./platform-bundle"
export type { BufferRunwayInput, BufferRunwayLevel, BufferRunwayStatus, ChapterNumberingAudit, PlatformArtifactCount, PlatformArtifactKind, PlatformArtifactSummary, PlatformBundleChapterInput, PlatformBundlePlan, PlatformBundlePlanInput, PlatformBundleProfile, PlatformBundleProfileId, PlatformBundleVolume, PublishManifest, PublishManifestInput, PublishManifestVolumeEntry, SanitizedChapterResult } from "./platform-bundle"
export { PLATFORM_COPY_PRESETS, formatChapterForPlatformCopy, verifyZeroMarkupLeak } from "./platform-plain-copy"
export type { PlatformCopyOptions, PlatformCopyPreset, PlatformCopyPresetId, PlatformCopyResult, PlatformCopyStrippedStats, ZeroMarkupLeakReport } from "./platform-plain-copy"
export { DEFAULT_SENSITIVE_LEXICON, applySafeDesensitizeSuggestion, scanSensitiveWords } from "./sensitive-word-scanner"
export type { SafeDesensitizeOptions, SafeDesensitizeResult, SensitiveLexiconEntry, SensitiveScanOptions, SensitiveScanReport, SensitiveWordMatch, SensitiveWordSeverity } from "./sensitive-word-scanner"
