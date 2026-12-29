/**
 * `context-inspection.ts` 的配置投影、Pack 元数据与共享基础辅助模块（从 `context-inspection.ts` 拆分）。
 *
 * 保持只读零副作用边界：公开配置投影只走显式白名单，ROI telemetry 显式注入丢弃 sink。
 */

import { readFile } from "@/commands/fs"
import { computeContextBudget, type ContextBudget } from "@/lib/context-budget"
import { fingerprintText } from "@/lib/novel/book-analysis"
import {
  buildContextPack as buildContextPackProduction,
  type BuildContextOptions,
  type ContextPack,
  type RoutingTelemetrySink,
} from "@/lib/novel/context"
import { assessGoldScaleReadiness, loadGoldScaleMaterials } from "@/lib/novel/de-ai"
import {
  canonicalizeContextPackForHash,
  computeCheckpointDigest,
  stableCheckpointStringify,
} from "@/lib/novel/pipeline"
import { TASK_PROMPT_KEYS } from "@/lib/novel-config-defaults"
import { logger, toErrorMessage } from "@/lib/utils"
import { SIX_REVIEW_DIMENSION_ORDER, type SixReviewDimensionKey } from "@/lib/novel/review"
import type {
  EmbeddingConfig,
  LlmConfig,
  NovelConfig,
  RerankConfig,
  RevisionFeedbackWindowConfig,
} from "@/stores/wiki-store"
import { getWikiStorePort } from "@/lib/novel/host-port"

// ── 六维真源（禁止手写字面量） ────────────────────────────────────────────────

/**
 * `dimension` 的合法键，**直接取自生产常量**。
 */
export const SIX_DIMENSION_KEYS: readonly SixReviewDimensionKey[] = SIX_REVIEW_DIMENSION_ORDER

/** 是否为生产六维键。非法键由前端真源严格拒绝（Rust schema 只声明 string）。 */
export function isSixReviewDimensionKey(value: unknown): value is SixReviewDimensionKey {
  return typeof value === "string" && (SIX_REVIEW_DIMENSION_ORDER as readonly string[]).includes(value)
}

// ── 分页常量 ────────────────────────────────────────────────────────────────

/** 单页默认字符数（与 review 章节窗口默认同量级，便于一次读完典型 prompt）。 */
export const DEFAULT_PROMPT_PAGE_CHARS = 16_000
/** 单页硬上限：超过就是调用方在把分页当全文通道用。 */
export const MAX_PROMPT_PAGE_CHARS = 50_000

// ── 运行时配置与共享快照类型 ──────────────────────────────────────────────────

/**
 * 一次回读使用的**实际内存配置**。
 *
 * 这些对象既用于公开投影，也**原样**作为 DI 参数传给 `buildContextPack`。
 */
export interface ContextRuntimeConfig {
  novelMode: boolean
  novelConfig: NovelConfig
  llmConfig: LlmConfig
  embeddingConfig: EmbeddingConfig
  rerankConfig: RerankConfig
  revisionFeedbackWindowConfig: RevisionFeedbackWindowConfig
}

export type GoldMaterials = Awaited<ReturnType<typeof loadGoldScaleMaterials>>

export interface InspectionGoldSnapshot {
  materials: GoldMaterials
  promptHint: string
  softFailed: boolean
  diagnostic: "gold-materials-load-soft-failed" | "gold-readiness-assess-soft-failed" | null
}

export interface FrozenDimensionPrompt {
  prompt: string
  promptSha256: string
}

/**
 * 丢弃 ROI 遥测的 sink。
 *
 * `buildContextPack` 尾部会无条件调用 `reportRoutingROI(pp, sample, options.telemetrySink)`；
 * 默认 sink 会写 `cognition-state.json`。回读是只读操作，必须显式换成丢弃 sink，
 * 否则一次 inspect 就会污染项目遥测。
 */
export const DISCARD_TELEMETRY_SINK: RoutingTelemetrySink = () => undefined

export interface InspectionRuntimeBaseDeps {
  readProjectPath: () => string
  readFileText: (path: string) => Promise<string>
  readRuntimeConfig: () => ContextRuntimeConfig
  buildContextPack: (
    projectPath: string,
    task: string,
    chapterNumber: number | undefined,
    options: BuildContextOptions,
  ) => Promise<ContextPack>
  loadGoldMaterials: (projectPath: string) => Promise<GoldMaterials>
}

export const defaultInspectionRuntimeDeps: InspectionRuntimeBaseDeps = {
  readProjectPath: () => getWikiStorePort().getState().project?.path ?? "",
  readFileText: (path) => readFile(path),
  readRuntimeConfig: () => {
    const state = getWikiStorePort().getState()
    return {
      novelMode: state.novelMode,
      novelConfig: state.novelConfig,
      llmConfig: state.llmConfig,
      embeddingConfig: state.embeddingConfig,
      rerankConfig: state.rerankConfig,
      revisionFeedbackWindowConfig: state.revisionFeedbackWindowConfig,
    }
  },
  buildContextPack: (projectPath, task, chapterNumber, options) =>
    buildContextPackProduction(projectPath, task, chapterNumber, options),
  loadGoldMaterials: (projectPath) => loadGoldScaleMaterials(projectPath),
}

const UTF8_ENCODER = new TextEncoder()

/** 保留完整 JSON 可序列化字段；不冻结或向外返回生产共享对象。 */
export function copySerializable<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/** 对已 JSON 归一化的内部快照做快速结构化浅/深拷贝，避免重复 JSON 序列化往返。 */
export function cloneSnapshotValue<T>(value: T): T {
  try {
    return structuredClone(value)
  } catch (err) {
    logger.warn("mcp:context-inspection", "cloneSnapshotValue fallback to JSON clone", {
      error: toErrorMessage(err),
    })
    return JSON.parse(JSON.stringify(value)) as T
  }
}

export async function loadInspectionGold(
  projectPath: string,
  deps: {
    loadGoldMaterials: (projectPath: string) => Promise<GoldMaterials>
    assessGoldReadiness?: typeof assessGoldScaleReadiness
  },
): Promise<InspectionGoldSnapshot> {
  let diagnostic: NonNullable<InspectionGoldSnapshot["diagnostic"]> = "gold-materials-load-soft-failed"
  try {
    const materials = copySerializable(await deps.loadGoldMaterials(projectPath))
    diagnostic = "gold-readiness-assess-soft-failed"
    const readiness = (deps.assessGoldReadiness ?? assessGoldScaleReadiness)({
      anchors: materials.anchors,
      exemplars: materials.exemplars,
    })
    return { materials, promptHint: readiness.promptHint, softFailed: false, diagnostic: null }
  } catch (err) {
    // 与生产一样 soft-fail；保留稳定阶段诊断，不泄漏 loader 的私密错误内容。
    logger.warn("mcp:context-inspection", "loadInspectionGold soft-failed", {
      diagnostic,
      error: toErrorMessage(err),
    })
    return {
      materials: { anchors: [], exemplars: [], merged: [] },
      promptHint: "",
      softFailed: true,
      diagnostic,
    }
  }
}

// ── 公开配置投影（显式白名单，绝不 spread 原对象） ────────────────────────────

/**
 * `novelConfig` 里可公开的标量键白名单。
 */
const NOVEL_CONFIG_PUBLIC_SCALAR_KEYS = [
  "contextTokenBudget",
  "recentSummaryWindow",
  "searchTopK",
  "chapterTargetChars",
  "autoIngestOnSave",
  "reviewBeforeSave",
  "deepPreviousChaptersAnalysis",
  "deepChapterReview",
  "literaryPolishAfterGate",
  "preWriteGateMode",
  "residualCampaignEnabled",
  "residualCampaignIncludeFreezeChapters",
  "stageJournalEnabled",
  "journalTtlMs",
  "reviewReasoningEffort",
  "reviewStageTimeoutMs",
  "reviewModel",
  "summaryModel",
  "extractModel",
  "communitySummaryEnabled",
  "communitySummaryInterval",
  "communitySummaryAsync",
  "autoGenerateChapterTitle",
  "exemplarEnabled",
  "relatedChaptersEnabled",
  "referenceEnabled",
  "sceneBreakdownEnabled",
  "conditionalRoutingEnabled",
  "inspectorEnabled",
  "temporalFactsEnabled",
  "entityBoostEnabled",
  "entityBoostWeight",
  "stateDeltaLightCheckEnabled",
  "stateDeltaBlocksTrackA",
  "outlineThrillSoftGateEnabled",
  "trustFilterEnabled",
  "dualKbRoutingEnabled",
  "hardInjectEnabled",
  "usefulnessRerankEnabled",
  "genre",
  "autoPlanningEnabled",
  "dialoguePunctuationStyle",
  "paragraphIndent",
  "quoteConvention",
] as const

type PublicScalar = string | number | boolean

function isPublicScalar(value: unknown): value is PublicScalar {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
}

/** 秘密值只报告「有没有配置」，不报告值本身。 */
function configured(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== ""
}

interface PublicConfigProjection {
  novelMode: boolean
  novelConfig: Record<string, PublicScalar>
  llm: Record<string, PublicScalar | boolean | { apiKey: boolean; customEndpoint: boolean; ollamaUrl: boolean }>
  embedding: Record<string, PublicScalar | boolean | { endpoint: boolean; apiKey: boolean }>
  rerank: Record<string, PublicScalar | boolean | { apiKey: boolean; customEndpoint: boolean; ollamaUrl: boolean }>
}

/** 从 `novelConfig` 按白名单取标量（未定义的键不出现，避免伪装成默认值；兼容新嵌套分组与旧扁平字段）。 */
function projectNovelConfig(novelConfig: NovelConfig): Record<string, PublicScalar> {
  const source = novelConfig as unknown as Record<string, unknown>
  const nestedFallback: Record<string, unknown> = {
    reviewModel: novelConfig.taskModels?.review,
    summaryModel: novelConfig.taskModels?.summary,
    extractModel: novelConfig.taskModels?.extract,
    plannerModel: novelConfig.taskModels?.planner,
    polishModel: novelConfig.taskModels?.polish,
    canonAuditModel: novelConfig.taskModels?.canonAudit,
    dialoguePunctuationStyle: novelConfig.typography?.dialoguePunctuationStyle,
    paragraphIndent: novelConfig.typography?.paragraphIndent,
    quoteConvention: novelConfig.typography?.quoteConvention,
    communitySummaryEnabled: novelConfig.communitySummary?.enabled,
    communitySummaryInterval: novelConfig.communitySummary?.interval,
    communitySummaryAsync: novelConfig.communitySummary?.async,
    trustFilterEnabled: novelConfig.retrieval?.trustFilterEnabled,
    dualKbRoutingEnabled: novelConfig.retrieval?.dualKbRoutingEnabled,
    hardInjectEnabled: novelConfig.retrieval?.hardInjectEnabled,
    usefulnessRerankEnabled: novelConfig.retrieval?.usefulnessRerankEnabled,
    entityBoostEnabled: novelConfig.retrieval?.entityBoostEnabled,
    entityBoostWeight: novelConfig.retrieval?.entityBoostWeight,
    exemplarEnabled: novelConfig.retrieval?.exemplarEnabled,
    relatedChaptersEnabled: novelConfig.retrieval?.relatedChaptersEnabled,
    referenceEnabled: novelConfig.retrieval?.referenceEnabled,
    conditionalRoutingEnabled: novelConfig.retrieval?.conditionalRoutingEnabled,
    temporalFactsEnabled: novelConfig.retrieval?.temporalFactsEnabled,
  }
  const out: Record<string, PublicScalar> = {}
  for (const key of NOVEL_CONFIG_PUBLIC_SCALAR_KEYS) {
    const value = source[key] !== undefined ? source[key] : nestedFallback[key]
    if (isPublicScalar(value)) out[key] = value
  }
  return out
}

/** 从 `llmConfig` 取公开字段：模型/窗口/timeout 保留，密钥与端点只报 configured。 */
function projectLlmConfig(llm: LlmConfig): PublicConfigProjection["llm"] {
  const out: PublicConfigProjection["llm"] = {
    provider: llm.provider,
    model: llm.model,
    maxContextSize: llm.maxContextSize,
    configured: {
      apiKey: configured(llm.apiKey),
      customEndpoint: configured(llm.customEndpoint),
      ollamaUrl: configured(llm.ollamaUrl),
    },
  }
  for (const key of [
    "httpConnectTimeoutMs",
    "httpHeaderTimeoutMs",
    "httpStreamIdleMs",
    "maxConcurrency",
    "maxOutputTokens",
    "codexCliTimeoutMinutes",
    "localCliIsolation",
    "explicitProviderSelection",
    "apiMode",
    "promptCacheTtl",
    "azureApiVersion",
    "azureModelFamily",
  ] as const) {
    const value = llm[key]
    if (isPublicScalar(value)) out[key] = value
  }
  return out
}

/** embedding 端点/密钥只报 configured（`endpoint` 是 URL，可能带凭据）。 */
function projectEmbeddingConfig(embedding: EmbeddingConfig): PublicConfigProjection["embedding"] {
  const out: PublicConfigProjection["embedding"] = {
    enabled: embedding.enabled,
    model: embedding.model,
    configured: {
      endpoint: configured(embedding.endpoint),
      apiKey: configured(embedding.apiKey),
    },
  }
  for (const key of ["outputDimensionality", "maxChunkChars", "overlapChunkChars"] as const) {
    const value = embedding[key]
    if (isPublicScalar(value)) out[key] = value
  }
  return out
}

function projectRerankConfig(rerank: RerankConfig): PublicConfigProjection["rerank"] {
  const out: PublicConfigProjection["rerank"] = {
    enabled: rerank.enabled,
    useMainLlm: rerank.useMainLlm,
    provider: rerank.provider,
    model: rerank.model,
    maxCandidates: rerank.maxCandidates,
    configured: {
      apiKey: configured(rerank.apiKey),
      customEndpoint: configured(rerank.customEndpoint),
      ollamaUrl: configured(rerank.ollamaUrl),
    },
  }
  for (const key of ["recipe", "apiMode"] as const) {
    const value = rerank[key]
    if (isPublicScalar(value)) out[key] = value
  }
  return out
}

/**
 * 公开配置投影 + 指纹。
 *
 * 指纹只作用于**公开投影**（不含秘密值），用途是分页期间让调用方确认配置没变；
 * 真正的配置漂移检测在内部用完整快照比较，不依赖这个指纹。
 */
export async function projectEffectiveConfig(config: ContextRuntimeConfig): Promise<Record<string, unknown>> {
  const novelConfig = projectNovelConfig(config.novelConfig)
  const taskPromptEntries = await Promise.all(
    TASK_PROMPT_KEYS.map(async (key) => {
      const extra = config.novelConfig.taskPrompts?.[key]?.extra ?? ""
      return [key, { sha256: await computeCheckpointDigest(extra), chars: extra.length }] as const
    }),
  )
  const taskPrompts: Record<string, { sha256: string; chars: number }> = Object.fromEntries(taskPromptEntries)
  const taskSkillNameCounts: Record<string, number> = {}
  for (const key of TASK_PROMPT_KEYS) {
    const names = config.novelConfig.taskSkillNames?.[key]
    taskSkillNameCounts[key] = Array.isArray(names) ? names.length : 0
  }

  const projection = {
    novelMode: config.novelMode,
    novelConfig,
    taskPrompts,
    taskSkillNameCounts,
    revisionFeedbackWindow: {
      currentChapterIncludeShouldImprove:
        config.revisionFeedbackWindowConfig.currentChapterIncludeShouldImprove,
      previousChapterCarryEnabled: config.revisionFeedbackWindowConfig.previousChapterCarryEnabled,
      lookbackChapterCount: config.revisionFeedbackWindowConfig.lookbackChapterCount,
      lookbackIncludeMustFixOnly: config.revisionFeedbackWindowConfig.lookbackIncludeMustFixOnly,
    },
    llm: projectLlmConfig(config.llmConfig),
    embedding: projectEmbeddingConfig(config.embeddingConfig),
    rerank: projectRerankConfig(config.rerankConfig),
  }

  const fingerprint = await computeCheckpointDigest(stableCheckpointStringify(projection))
  return { ...projection, fingerprint, fingerprintAlgorithm: "sha256-utf8-of-public-projection" }
}

// ── pack 元数据（诊断，不构成质量门） ────────────────────────────────────────

const CHAPTER_CONTEXT_FIELDS = [
  "chapterGoal",
  "outline",
  "recentSummaries",
  "recentChapterContents",
  "previousChapterEnding",
  "characterStates",
  "cognitionStates",
  "foreshadowingStates",
  "timeline",
  "relatedSettings",
  "canonRules",
  "canonRulesBase",
  "searchResults",
  "graphSearchResults",
  "nextChapterAdvice",
  "revisionDirectives",
  "temporalFacts",
  "activeEntities",
  "hardInject",
] as const

const STATIC_BASELINE_FIELDS = [
  "soulDoc",
  "writingStyle",
  "characterAuras",
  "mustDo",
  "mustAvoid",
  "styleExemplars",
] as const

function fieldPresent(value: unknown): boolean {
  if (value === null || value === undefined) return false
  if (typeof value === "string") return value.trim() !== ""
  if (Array.isArray(value)) return value.length > 0
  return true
}

export interface PackMetadata {
  productionFingerprint: string
  canonicalSha256: string
  algorithms: { productionFingerprint: string; canonicalSha256: string }
  fields: string[]
  packChars: number
  canonicalChars: number
  packUtf8Bytes: number
  canonicalUtf8Bytes: number
  lengthDomains: {
    packChars: string
    canonicalChars: string
    packUtf8Bytes: string
    canonicalUtf8Bytes: string
  }
  shape: {
    outlineChars: number
    previousEndingChars: number
    recentChapterCount: number
    styleExemplarCount: number
    gapCount: number
    characterStateChars: number
  }
  gaps: unknown[]
  gapCount: number
  semanticNonempty: {
    chapterContext: boolean
    staticBaselineOnly: boolean
    presentFields: string[]
    baselinePresentFields: string[]
  }
  /** W2-2: 由 computeContextBudget 产出的结构化上下文预算分配明细。 */
  contextBudget: {
    maxContextSize?: number
    contextTokenBudget?: number
    chapterNumber?: number
    allocated: ContextBudget
    contextUsage?: ContextPack["contextUsage"]
  }
}

export interface BuildPackBudgetInput {
  maxContextSize?: number
  contextTokenBudget?: number
  chapterNumber?: number
}

export async function buildPackMetadata(
  pack: ContextPack,
  budgetInput?: BuildPackBudgetInput,
): Promise<PackMetadata> {
  const canonical = canonicalizeContextPackForHash(pack)
  const serializedPack = JSON.stringify(pack)
  const source = pack as unknown as Record<string, unknown>
  const presentFields = CHAPTER_CONTEXT_FIELDS.filter((field) => fieldPresent(source[field]))
  const baselinePresentFields = STATIC_BASELINE_FIELDS.filter((field) => fieldPresent(source[field]))
  const gaps = Array.isArray(pack.gaps) ? pack.gaps : []
  const recent = pack.recentChapterContents
  const exemplars = pack.styleExemplars
  const allocatedBudget = computeContextBudget(
    budgetInput?.maxContextSize,
    budgetInput?.chapterNumber,
  )
  return {
    productionFingerprint: fingerprintText(canonical),
    canonicalSha256: await computeCheckpointDigest(canonical),
    algorithms: {
      productionFingerprint: "fnv1a-64 over UTF-8 (book-analysis content-fingerprint)",
      canonicalSha256: "sha256-utf8 of canonicalizeContextPackForHash(pack)",
    },
    fields: Object.keys(pack).sort(),
    packChars: serializedPack.length,
    canonicalChars: canonical.length,
    packUtf8Bytes: UTF8_ENCODER.encode(serializedPack).length,
    canonicalUtf8Bytes: UTF8_ENCODER.encode(canonical).length,
    lengthDomains: {
      packChars: "utf16-code-units of JSON.stringify(full ContextPack)",
      canonicalChars: "utf16-code-units of canonicalizeContextPackForHash(pack)",
      packUtf8Bytes: "utf8-bytes of JSON.stringify(full ContextPack)",
      canonicalUtf8Bytes: "utf8-bytes of canonicalizeContextPackForHash(pack)",
    },
    shape: {
      outlineChars: (pack.outline ?? "").length,
      previousEndingChars: (pack.previousChapterEnding ?? "").length,
      recentChapterCount: Array.isArray(recent) ? recent.length : 0,
      styleExemplarCount: Array.isArray(exemplars) ? exemplars.length : 0,
      gapCount: gaps.length,
      characterStateChars: (pack.characterStates ?? "").length,
    },
    gaps,
    gapCount: gaps.length,
    semanticNonempty: {
      chapterContext: presentFields.length > 0,
      staticBaselineOnly: presentFields.length === 0 && baselinePresentFields.length > 0,
      presentFields: [...presentFields],
      baselinePresentFields: [...baselinePresentFields],
    },
    contextBudget: {
      ...(typeof budgetInput?.maxContextSize === "number" && budgetInput.maxContextSize > 0
        ? { maxContextSize: budgetInput.maxContextSize }
        : {}),
      ...(typeof budgetInput?.contextTokenBudget === "number" && budgetInput.contextTokenBudget > 0
        ? { contextTokenBudget: budgetInput.contextTokenBudget }
        : {}),
      ...(typeof budgetInput?.chapterNumber === "number" && budgetInput.chapterNumber > 0
        ? { chapterNumber: budgetInput.chapterNumber }
        : {}),
      allocated: allocatedBudget,
      ...(pack.contextUsage ? { contextUsage: pack.contextUsage } : {}),
    },
  }
}
