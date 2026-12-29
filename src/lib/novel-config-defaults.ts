import type {
  MainControlAutonomyMode,
  NovelCommunitySummaryConfig,
  NovelConfig,
  NovelRetrievalConfig,
  NovelTaskModelsConfig,
  NovelTypographyConfig,
  RerankConfig,
  SearchRecipeId,
  TaskPromptKey,
} from "@/types/app-config"

export const SEARCH_RECIPE_IDS = [
  "default",
  "diverse",
  "local",
  "balanced",
] as const satisfies readonly SearchRecipeId[]

export const isSearchRecipeId = (val: unknown): val is SearchRecipeId =>
  typeof val === "string" && (SEARCH_RECIPE_IDS as readonly string[]).includes(val)

/** 本地 Ollama 默认地址（统一 127.0.0.1 避免 IPv6 ::1 漂移；DEF-059）。 */
export const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434"

/** 多模态视觉识图默认并发度及合法边界（DEF-062）。 */
export const DEFAULT_MULTIMODAL_CONCURRENCY = 4
export const MULTIMODAL_CONCURRENCY_MIN = 1
export const MULTIMODAL_CONCURRENCY_MAX = 16

export function clampMultimodalConcurrency(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_MULTIMODAL_CONCURRENCY
  }
  return Math.min(MULTIMODAL_CONCURRENCY_MAX, Math.max(MULTIMODAL_CONCURRENCY_MIN, Math.floor(value)))
}

/** 章节目标字数与审稿阶段超时的跨模块唯一真源边界（DEF-055）。 */
export const CHAPTER_TARGET_CHARS_MIN = 500
export const CHAPTER_TARGET_CHARS_MAX = 20000
export const REVIEW_STAGE_TIMEOUT_DEFAULT_MS = 300_000
export const REVIEW_STAGE_TIMEOUT_MIN_MS = 60_000
export const REVIEW_STAGE_TIMEOUT_MAX_MS = 1_800_000
export const MAIN_CONTROL_MAX_ROUNDS_DEFAULT = 24
export const MAIN_CONTROL_MAX_ROUNDS_MIN = 8
export const MAIN_CONTROL_MAX_ROUNDS_MAX = 48

/** Track L9 自动抬分目标均分与有界轮次默认边界（productHardGate=false）。 */
export const L9_TARGET_OVERALL_DEFAULT = 9.0
export const L9_TARGET_OVERALL_MIN = 7.5
export const L9_TARGET_OVERALL_MAX = 9.8
export const L9_MAX_LIFT_ROUNDS_DEFAULT = 3
export const L9_MAX_LIFT_ROUNDS_MIN = 1
export const L9_MAX_LIFT_ROUNDS_MAX = 5

/** Track L9 目标均分钳制：非有限数或 <=0 回退默认 9.0，其余夹到 [7.5, 9.8] 并保留 1 位小数。 */
export function clampL9TargetOverall(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return L9_TARGET_OVERALL_DEFAULT
  }
  const clamped = Math.min(L9_TARGET_OVERALL_MAX, Math.max(L9_TARGET_OVERALL_MIN, value))
  return Math.round(clamped * 10) / 10
}

/** Track L9 自动抬分最大轮次钳制：非有限数或 <=0 回退默认 3，其余夹到 [1, 5] 并取整。 */
export function clampL9MaxLiftRounds(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return L9_MAX_LIFT_ROUNDS_DEFAULT
  }
  return Math.min(L9_MAX_LIFT_ROUNDS_MAX, Math.max(L9_MAX_LIFT_ROUNDS_MIN, Math.floor(value)))
}

/** 主控最大工具调用轮次钳制：非有限数或 <=0 回退默认 24，其余夹到 [8, 48] 并取整。 */
export function clampMainControlMaxRounds(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return MAIN_CONTROL_MAX_ROUNDS_DEFAULT
  }
  return Math.min(
    MAIN_CONTROL_MAX_ROUNDS_MAX,
    Math.max(MAIN_CONTROL_MAX_ROUNDS_MIN, Math.floor(value)),
  )
}

/** 规范化主控自主模式：仅显式 "high_autonomy" 放行高自主托管，其余一律回落 "standard"。 */
export function normalizeMainControlAutonomyMode(value: unknown): MainControlAutonomyMode {
  return value === "high_autonomy" ? "high_autonomy" : "standard"
}

/** 目标字数钳制：非有限数或 <=0 回退默认值（3000），其余夹到 [500, 20000] 并取整（DEF-055）。 */
export function clampChapterTargetChars(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_NOVEL_CONFIG.chapterTargetChars
  }
  return Math.min(CHAPTER_TARGET_CHARS_MAX, Math.max(CHAPTER_TARGET_CHARS_MIN, Math.round(value)))
}

/** 审查阶段墙钟上限钳制：非数字/非正数回退默认 5 分钟，其余夹到 [60s, 30min]（DEF-055）。 */
export function clampReviewStageTimeoutMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return REVIEW_STAGE_TIMEOUT_DEFAULT_MS
  }
  return Math.max(REVIEW_STAGE_TIMEOUT_MIN_MS, Math.min(REVIEW_STAGE_TIMEOUT_MAX_MS, Math.floor(value)))
}

export const DEFAULT_RERANK_CONFIG: RerankConfig = {
  enabled: false,
  useMainLlm: true,
  provider: "custom",
  apiKey: "",
  model: "",
  ollamaUrl: DEFAULT_OLLAMA_URL,
  customEndpoint: "",
  apiMode: "chat_completions",
  maxCandidates: 12,
  recipe: "default",
}

export const TASK_PROMPT_KEYS = [
  "writing",
  "outline",
  "review",
  "summary",
  "extract",
] as const satisfies readonly TaskPromptKey[]

export const DEFAULT_NOVEL_TASK_MODELS: NovelTaskModelsConfig = {
  review: "",
  summary: "",
  extract: "",
  planner: "",
  polish: "",
  canonAudit: "",
}

export const DEFAULT_NOVEL_TYPOGRAPHY: NovelTypographyConfig = {
  dialoguePunctuationStyle: "",
  paragraphIndent: "",
  quoteConvention: "",
}

export const DEFAULT_NOVEL_COMMUNITY_SUMMARY: NovelCommunitySummaryConfig = {
  enabled: true,
  interval: 5,
  async: true,
}

export const DEFAULT_NOVEL_RETRIEVAL: NovelRetrievalConfig = {
  // W15 (R4-A02 / GOV-TRUST-05): trustFilterEnabled 默认开启；仍保留显式 false 可逆回退
  trustFilterEnabled: true,
  // ADR-48 / AG2 评测门毕业默认值：双库路由、硬注入与实用度重排全面启用
  dualKbRoutingEnabled: true,
  hardInjectEnabled: true,
  usefulnessRerankEnabled: true,
  entityBoostEnabled: true,
  entityBoostWeight: 0.4,
  exemplarEnabled: true,
  relatedChaptersEnabled: true,
  referenceEnabled: true,
  conditionalRoutingEnabled: true,
  temporalFactsEnabled: true,
}

export const DEFAULT_NOVEL_CONFIG: NovelConfig = {
  contextTokenBudget: 0,
  recentSummaryWindow: 8,
  searchTopK: 5,
  chapterTargetChars: 3000,
  autoGenerateChapterTitle: true,
  autoIngestOnSave: true,
  reviewBeforeSave: false,
  deepPreviousChaptersAnalysis: false,
  deepChapterReview: true,
  literaryPolishAfterGate: false,
  // 阶段 1.5 场景拆解默认开启（大纲缺失时管线自动轻量化跳过，fast_serial 档位可按需关闭）
  sceneBreakdownEnabled: true,
  autoPlanningEnabled: true,
  stageJournalEnabled: true,
  inspectorEnabled: true,
  // B8: canon 写前门默认 block 硬拦（显式 "warn" 可降级观察模式）
  preWriteGateMode: "block",
  // Anti-AI 门控统一默认 block（真实语料嵌入式索引标定闭环；显式 "warn" 可降级观察、"off" 可关闭）
  antiAiMode: "block",
  reviewReasoningEffort: "high",
  stateDeltaLightCheckEnabled: true,
  // 硬连续性矛盾默认阻断 Track A（死亡角色活跃/物理悖论/时间线倒错等）；软提示维持 warn
  stateDeltaBlocksTrackA: true,
  outlineThrillSoftGateEnabled: true,
  taskModels: { ...DEFAULT_NOVEL_TASK_MODELS },
  typography: { ...DEFAULT_NOVEL_TYPOGRAPHY },
  communitySummary: { ...DEFAULT_NOVEL_COMMUNITY_SUMMARY },
  retrieval: { ...DEFAULT_NOVEL_RETRIEVAL },
  taskPrompts: { writing: {}, outline: {}, review: {}, summary: {}, extract: {} },
  taskSkillNames: {
    writing: ["章节承接", "冲突升级", "正文输出协议"],
    outline: ["下一章计划", "主线检查", "设定一致性"],
    review: ["剧情自检", "基础去AI味"],
    summary: [],
    extract: [],
  },
  residualCampaignEnabled: false,
  residualCampaignIncludeFreezeChapters: false,
  mainControlMaxRounds: MAIN_CONTROL_MAX_ROUNDS_DEFAULT,
  mainControlAutonomyMode: "standard",
  enableUserMcpTools: false,
  enableProjectLifecycleTools: false,
  enableAntigravitySubagentTool: false,
}

const LEGACY_TASK_MODEL_FIELD_MAP: Readonly<Record<keyof NovelTaskModelsConfig, keyof NovelConfig>> = {
  review: "reviewModel",
  summary: "summaryModel",
  extract: "extractModel",
  planner: "plannerModel",
  polish: "polishModel",
  canonAudit: "canonAuditModel",
}

const LEGACY_FOLDED_NOVEL_CONFIG_KEYS: ReadonlyArray<keyof NovelConfig> = [
  "reviewModel",
  "summaryModel",
  "extractModel",
  "plannerModel",
  "polishModel",
  "canonAuditModel",
  "dialoguePunctuationStyle",
  "paragraphIndent",
  "quoteConvention",
  "communitySummaryEnabled",
  "communitySummaryInterval",
  "communitySummaryAsync",
  "trustFilterEnabled",
  "dualKbRoutingEnabled",
  "hardInjectEnabled",
  "usefulnessRerankEnabled",
  "entityBoostEnabled",
  "entityBoostWeight",
  "exemplarEnabled",
  "relatedChaptersEnabled",
  "referenceEnabled",
  "conditionalRoutingEnabled",
  "temporalFactsEnabled",
]

function pickString(preferred: unknown, secondary: unknown, fallback: string): string {
  if (typeof preferred === "string") return preferred
  if (typeof secondary === "string") return secondary
  return fallback
}

function pickBoolean(preferred: unknown, secondary: unknown, fallback: boolean): boolean {
  if (typeof preferred === "boolean") return preferred
  if (typeof secondary === "boolean") return secondary
  return fallback
}

function pickFiniteNumber(preferred: unknown, secondary: unknown, fallback: number): number {
  if (typeof preferred === "number" && Number.isFinite(preferred)) return preferred
  if (typeof secondary === "number" && Number.isFinite(secondary)) return secondary
  return fallback
}

/** 兼容解析 6 个角色模型槽位：显式旧扁平覆盖 > 嵌套 `taskModels` > 默认空串。 */
export function resolveNovelTaskModels(config?: Partial<NovelConfig> | null): NovelTaskModelsConfig {
  const nested = config?.taskModels
  return {
    review: pickString(config?.reviewModel, nested?.review, DEFAULT_NOVEL_TASK_MODELS.review),
    summary: pickString(config?.summaryModel, nested?.summary, DEFAULT_NOVEL_TASK_MODELS.summary),
    extract: pickString(config?.extractModel, nested?.extract, DEFAULT_NOVEL_TASK_MODELS.extract),
    planner: pickString(config?.plannerModel, nested?.planner, DEFAULT_NOVEL_TASK_MODELS.planner),
    polish: pickString(config?.polishModel, nested?.polish, DEFAULT_NOVEL_TASK_MODELS.polish),
    canonAudit: pickString(config?.canonAuditModel, nested?.canonAudit, DEFAULT_NOVEL_TASK_MODELS.canonAudit),
  }
}

/** 读取单个任务模型槽位（兼容旧扁平覆盖与新嵌套 `taskModels`）。 */
export function getNovelTaskModel(
  config: Partial<NovelConfig> | null | undefined,
  slot: keyof NovelTaskModelsConfig,
): string {
  if (!config) return DEFAULT_NOVEL_TASK_MODELS[slot]
  const legacyKey = LEGACY_TASK_MODEL_FIELD_MAP[slot]
  const legacyVal = config[legacyKey]
  if (typeof legacyVal === "string") return legacyVal
  const nestedVal = config.taskModels?.[slot]
  if (typeof nestedVal === "string") return nestedVal
  return DEFAULT_NOVEL_TASK_MODELS[slot]
}

/** 兼容解析全局拼写与排版约定：显式旧扁平覆盖 > 嵌套 `typography` > 默认空串。 */
export function resolveNovelTypography(config?: Partial<NovelConfig> | null): NovelTypographyConfig {
  const nested = config?.typography
  return {
    dialoguePunctuationStyle: pickString(
      config?.dialoguePunctuationStyle,
      nested?.dialoguePunctuationStyle,
      DEFAULT_NOVEL_TYPOGRAPHY.dialoguePunctuationStyle,
    ),
    paragraphIndent: pickString(
      config?.paragraphIndent,
      nested?.paragraphIndent,
      DEFAULT_NOVEL_TYPOGRAPHY.paragraphIndent,
    ),
    quoteConvention: pickString(
      config?.quoteConvention,
      nested?.quoteConvention,
      DEFAULT_NOVEL_TYPOGRAPHY.quoteConvention,
    ),
  }
}

/** 兼容解析社区摘要策略：显式旧扁平覆盖 > 嵌套 `communitySummary` > 默认值。 */
export function resolveNovelCommunitySummary(config?: Partial<NovelConfig> | null): NovelCommunitySummaryConfig {
  const nested = config?.communitySummary
  const rawInterval = pickFiniteNumber(
    config?.communitySummaryInterval,
    nested?.interval,
    DEFAULT_NOVEL_COMMUNITY_SUMMARY.interval,
  )
  return {
    enabled: pickBoolean(config?.communitySummaryEnabled, nested?.enabled, DEFAULT_NOVEL_COMMUNITY_SUMMARY.enabled),
    interval: Math.max(1, Math.min(50, Math.floor(rawInterval))),
    async: pickBoolean(config?.communitySummaryAsync, nested?.async, DEFAULT_NOVEL_COMMUNITY_SUMMARY.async),
  }
}

/** 兼容解析检索与上下文装配开关组：显式旧扁平覆盖 > 嵌套 `retrieval` > 默认值。 */
export function resolveNovelRetrieval(config?: Partial<NovelConfig> | null): NovelRetrievalConfig {
  const nested = config?.retrieval
  const rawWeight = pickFiniteNumber(
    config?.entityBoostWeight,
    nested?.entityBoostWeight,
    DEFAULT_NOVEL_RETRIEVAL.entityBoostWeight,
  )
  return {
    trustFilterEnabled: pickBoolean(
      config?.trustFilterEnabled,
      nested?.trustFilterEnabled,
      DEFAULT_NOVEL_RETRIEVAL.trustFilterEnabled,
    ),
    dualKbRoutingEnabled: pickBoolean(
      config?.dualKbRoutingEnabled,
      nested?.dualKbRoutingEnabled,
      DEFAULT_NOVEL_RETRIEVAL.dualKbRoutingEnabled,
    ),
    hardInjectEnabled: pickBoolean(
      config?.hardInjectEnabled,
      nested?.hardInjectEnabled,
      DEFAULT_NOVEL_RETRIEVAL.hardInjectEnabled,
    ),
    usefulnessRerankEnabled: pickBoolean(
      config?.usefulnessRerankEnabled,
      nested?.usefulnessRerankEnabled,
      DEFAULT_NOVEL_RETRIEVAL.usefulnessRerankEnabled,
    ),
    entityBoostEnabled: pickBoolean(
      config?.entityBoostEnabled,
      nested?.entityBoostEnabled,
      DEFAULT_NOVEL_RETRIEVAL.entityBoostEnabled,
    ),
    entityBoostWeight: Math.max(0, Math.min(1, rawWeight)),
    exemplarEnabled: pickBoolean(
      config?.exemplarEnabled,
      nested?.exemplarEnabled,
      DEFAULT_NOVEL_RETRIEVAL.exemplarEnabled,
    ),
    relatedChaptersEnabled: pickBoolean(
      config?.relatedChaptersEnabled,
      nested?.relatedChaptersEnabled,
      DEFAULT_NOVEL_RETRIEVAL.relatedChaptersEnabled,
    ),
    referenceEnabled: pickBoolean(
      config?.referenceEnabled,
      nested?.referenceEnabled,
      DEFAULT_NOVEL_RETRIEVAL.referenceEnabled,
    ),
    conditionalRoutingEnabled: pickBoolean(
      config?.conditionalRoutingEnabled,
      nested?.conditionalRoutingEnabled,
      DEFAULT_NOVEL_RETRIEVAL.conditionalRoutingEnabled,
    ),
    temporalFactsEnabled: pickBoolean(
      config?.temporalFactsEnabled,
      nested?.temporalFactsEnabled,
      DEFAULT_NOVEL_RETRIEVAL.temporalFactsEnabled,
    ),
  }
}

function foldTaskModels(prev: NovelConfig, patch: Partial<NovelConfig>): NovelTaskModelsConfig {
  const next: NovelTaskModelsConfig = { ...resolveNovelTaskModels(prev), ...(patch.taskModels ?? {}) }
  const pairs: ReadonlyArray<[keyof NovelTaskModelsConfig, unknown]> = [
    ["review", patch.reviewModel],
    ["summary", patch.summaryModel],
    ["extract", patch.extractModel],
    ["planner", patch.plannerModel],
    ["polish", patch.polishModel],
    ["canonAudit", patch.canonAuditModel],
  ]
  for (const [k, v] of pairs) {
    if (typeof v === "string") next[k] = v
  }
  return next
}

function mergeDefined<T extends object>(base: T, patch: Partial<T> | undefined): T {
  if (!patch) return { ...base }
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) }
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    if (v !== undefined) out[k] = v
  }
  return out as T
}

function foldTypography(prev: NovelConfig, patch: Partial<NovelConfig>): NovelTypographyConfig {
  const next: NovelTypographyConfig = mergeDefined(resolveNovelTypography(prev), patch.typography)
  if (typeof patch.dialoguePunctuationStyle === "string") next.dialoguePunctuationStyle = patch.dialoguePunctuationStyle
  if (typeof patch.paragraphIndent === "string") next.paragraphIndent = patch.paragraphIndent
  if (typeof patch.quoteConvention === "string") next.quoteConvention = patch.quoteConvention
  return next
}

function foldCommunitySummary(prev: NovelConfig, patch: Partial<NovelConfig>): NovelCommunitySummaryConfig {
  const next: NovelCommunitySummaryConfig = mergeDefined(
    resolveNovelCommunitySummary(prev),
    patch.communitySummary,
  )
  if (typeof patch.communitySummaryEnabled === "boolean") next.enabled = patch.communitySummaryEnabled
  const mergedInterval = patch.communitySummaryInterval ?? patch.communitySummary?.interval
  if (typeof mergedInterval === "number" && Number.isFinite(mergedInterval)) {
    next.interval = Math.max(1, Math.min(50, Math.floor(mergedInterval)))
  }
  if (typeof patch.communitySummaryAsync === "boolean") next.async = patch.communitySummaryAsync
  return next
}

function foldRetrieval(prev: NovelConfig, patch: Partial<NovelConfig>): NovelRetrievalConfig {
  const next: NovelRetrievalConfig = mergeDefined(resolveNovelRetrieval(prev), patch.retrieval)
  const boolPairs: ReadonlyArray<[Exclude<keyof NovelRetrievalConfig, "entityBoostWeight">, unknown]> = [
    ["trustFilterEnabled", patch.trustFilterEnabled],
    ["dualKbRoutingEnabled", patch.dualKbRoutingEnabled],
    ["hardInjectEnabled", patch.hardInjectEnabled],
    ["usefulnessRerankEnabled", patch.usefulnessRerankEnabled],
    ["entityBoostEnabled", patch.entityBoostEnabled],
    ["exemplarEnabled", patch.exemplarEnabled],
    ["relatedChaptersEnabled", patch.relatedChaptersEnabled],
    ["referenceEnabled", patch.referenceEnabled],
    ["conditionalRoutingEnabled", patch.conditionalRoutingEnabled],
    ["temporalFactsEnabled", patch.temporalFactsEnabled],
  ]
  for (const [k, v] of boolPairs) {
    if (typeof v === "boolean") next[k] = v
  }
  const mergedWeight = patch.entityBoostWeight ?? patch.retrieval?.entityBoostWeight
  if (typeof mergedWeight === "number" && Number.isFinite(mergedWeight)) {
    next.entityBoostWeight = Math.max(0, Math.min(1, mergedWeight))
  }
  return next
}

/**
 * 将增量 patch（可能含旧扁平键或新嵌套键）干净合并到 `prev`，自动折叠旧扁平键进嵌套分组并剥离冗余扁平键。
 */
export function foldLegacyNovelConfigPatch(
  prev: NovelConfig,
  patch: Partial<NovelConfig>,
): NovelConfig {
  const merged: NovelConfig = {
    ...prev,
    ...patch,
    taskModels: foldTaskModels(prev, patch),
    typography: foldTypography(prev, patch),
    communitySummary: foldCommunitySummary(prev, patch),
    retrieval: foldRetrieval(prev, patch),
  }
  const cleanRecord = merged as unknown as Record<string, unknown>
  for (const legacyKey of LEGACY_FOLDED_NOVEL_CONFIG_KEYS) {
    delete cleanRecord[legacyKey]
  }
  return merged
}
