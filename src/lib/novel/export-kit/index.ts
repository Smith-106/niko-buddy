// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * novel/export-kit 领域公开子入口（显式具名导出，禁止通配符重导出）。
 */

export { buildCoverBrief, coverBriefToPrompt, validateCoverBrief } from "../cover-brief"
export type { BookCoverMeta } from "../cover-brief"
export { buildCoverImageTask, runCoverImageGeneration } from "../cover-image-provider"
export type { CoverAspect, CoverImagePort } from "../cover-image-provider"
export { DATA_DOMAINS, domainRequiresTypedConfirm } from "../data-domain-registry"
export type { DataDomain } from "../data-domain-registry"
export { listTrash, moveAllToTrash, moveDomainToTrash, purgeTrashStamp, restoreDomainFromTrash, statAllDomains } from "../data-manager"
export type { DomainStat, TrashEntry } from "../data-manager"
export { exportEvidenceChainForReview } from "../evidence-chain-export"
export { countFinalChapters, exportInteractiveStory, exportNovelDocx, exportNovelEpub, exportNovelPdf, exportNovelTxt, exportProject, finalizeManuscript, inspectExportableChapters, stripMarkdownForPlainText } from "../export"
export type { DocxExportOptions, DocxExportResult, EbookExportMeta, EbookExportOptions, EbookExportResult, ExportableChaptersInspection, FinalizeManuscriptOptions, FinalizeManuscriptResult, ManuscriptExportOutcome, ManuscriptExportScope, PdfManuscriptExportOptions, TxtExportOptions } from "../export"
export { buildInteractiveExport, exportInteractiveHtml, exportInteractiveInk, validateInteractiveGraph } from "../interactive-film-graph"
export type { InkDiagnostic, InkExportResult, InkNodeKind, InteractiveEdge, InteractiveNode, InteractiveStoryGraph } from "../interactive-film-graph"
export { loadInteractiveGraph, loadPlaySession, savePlaySession } from "../interactive-io"
export { graphToJsonCanvas, jsonCanvasToGraph, parseJsonCanvas, previewJsonCanvasImport, serializeJsonCanvas } from "../json-canvas-interop"
export type { GraphToJsonCanvasOptions, JsonCanvasBackgroundStyle, JsonCanvasDocument, JsonCanvasEdge, JsonCanvasEdgeMeta, JsonCanvasEnd, JsonCanvasFileNode, JsonCanvasGroupNode, JsonCanvasImportPreview, JsonCanvasLinkNode, JsonCanvasNode, JsonCanvasNodeBase, JsonCanvasNodeMeta, JsonCanvasNodeType, JsonCanvasParseResult, JsonCanvasSide, JsonCanvasTextNode } from "../json-canvas-interop"
export { NBSKILL_PACK_EXTENSION, NBSKILL_PACK_KIND, NBSKILL_PACK_SCHEMA_VERSION, NBSKILL_PACK_SCHEMA_VERSION_V2, NBSKILL_PACK_SUPPORTED_SCHEMA_VERSIONS, PACK_NAME_PATTERN, PACK_TOOL_CATEGORIES, PACK_TOOL_NAME_PATTERN, PACK_TRUST_LEVELS, formatIssuePath, isAllowedToolCategory, packFileName, nbskillPackSchema, packPromptSpecSchema, packToolSpecSchema, parseNbskillPack } from "../skill-pack/pack-format"
export type { NbskillPack, PackPromptSpec, PackToolCategory, PackToolSpec, PackTrustLevel, PackValidationCode, PackValidationIssue, PackValidationResult } from "../skill-pack/pack-format"
export { CREDENTIAL_KEY_PARTS, buildPack, isCredentialLikeKey, serializePack, stripCredentialKeys, stripCredentialLines } from "../skill-pack/pack-export"
export type { ExportOptions, ExportResult, PackExportWarning } from "../skill-pack/pack-export"
export { importNbskillPack, importedSkillsOf, importedSkillsTargetFile } from "../skill-pack/pack-import"
export type { ImportContext, ImportFailure, ImportResult, ImportSuccess } from "../skill-pack/pack-import"
export { TREND_RADAR_ARTIFACT_SCHEMA_VERSION, RADAR_SIGNAL_SCHEMA, TrendRadarError, buildTrendRadarArtifact, probeTrendRadarHealth, verifyTrendRadarConservation } from "../trend-radar"
export type { RadarSignal, TrendRadarArtifact, TrendRadarHealth } from "../trend-radar"
export { MARKET_RADAR_STORE_VERSION, MARKET_RADAR_GENERATOR_VERSION, DEFAULT_MARKET_RADAR_HEAT, MAX_MARKET_RADAR_SIGNALS, DEFAULT_MARKET_RADAR_CONTEXT_CHARS, MarketRadarError, createEmptyMarketRadarStore, parseLocalMarketText, assertPublicHttpUrl, loadMarketRadarStore, saveMarketRadarStore, getMarketRadarHealth, importLocalMarketSignals, fetchPublicMarketFeed, removeMarketRadarSignal, clearMarketRadarSignals, setMarketRadarUseInContext, formatMarketRadarContext, buildMarketRadarContext } from "../market-radar-store"
export type { MarketRadarSourceKind, LocalMarketFormat, MarketRadarMergeMode, MarketRadarErrorCode, MarketRadarEntry, MarketRadarStore, ParseLocalMarketOptions, MarketRadarMutateOptions, FetchPublicFeedOptions } from "../market-radar-store"
export { SKILL_MD_SCHEMA_ID, exportSkillToSkillMd, importSkillFromSkillMd, parseSkillMdDocument } from "../skill-md-exporter"
export type { SkillMdExportOptions, SkillMdFrontmatter, SkillMdImportOptions, SkillMdNikoBuddyMetadata, SkillMdParseResult } from "../skill-md-exporter"
