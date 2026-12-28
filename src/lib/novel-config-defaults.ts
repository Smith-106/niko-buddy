import type {
  MainControlAutonomyMode,
  NovelConfig,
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

/** 章节目标字数、共识辩论轮次与审稿阶段超时的跨模块唯一真源边界（DEF-055）。 */
export const CHAPTER_TARGET_CHARS_MIN = 500
export const CHAPTER_TARGET_CHARS_MAX = 20000
export const CONSENSUS_DEBATE_ROUNDS_MIN = 1
export const CONSENSUS_DEBATE_ROUNDS_MAX = 5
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

/** 共识辩论轮次钳制：非有限数回退默认值（1），其余夹到 [1, 5] 并取整（DEF-055）。 */
export function clampConsensusDebateRounds(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_NOVEL_CONFIG.consensusDebateRounds
  }
  return Math.min(CONSENSUS_DEBATE_ROUNDS_MAX, Math.max(CONSENSUS_DEBATE_ROUNDS_MIN, Math.floor(value)))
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

export const DEFAULT_NOVEL_CONFIG: NovelConfig = {
  contextTokenBudget: 0,
  recentSummaryWindow: 8,
  searchTopK: 5,
  chapterTargetChars: 3000,
  autoIngestOnSave: true,
  autoExtractOnImport: true,
  reviewBeforeSave: false,
  deepPreviousChaptersAnalysis: false,
  deepChapterReview: true,
  literaryPolishAfterGate: false,
  l9AutoLiftEnabled: false,
  l9TargetOverall: L9_TARGET_OVERALL_DEFAULT,
  l9MaxLiftRounds: L9_MAX_LIFT_ROUNDS_DEFAULT,
  // B8: canon 写前门默认 block 硬拦（显式 "warn" 可降级观察模式）
  preWriteGateMode: "block",
  residualCampaignEnabled: false,
  residualCampaignIncludeFreezeChapters: false,
  stageJournalEnabled: true,
  reviewReasoningEffort: "high",
  reviewModel: "",
  summaryModel: "",
  extractModel: "",
  plannerModel: "",
  polishModel: "",
  canonAuditModel: "",
  consensusEnabled: false,
  consensusReviewModels: {},
  consensusWritingModels: [],
  consensusDebateRounds: 1,
  taskPrompts: { writing: {}, outline: {}, review: {}, summary: {}, extract: {} },
  taskSkillNames: {
    writing: ["章节承接", "冲突升级", "正文输出协议"],
    outline: ["下一章计划", "主线检查", "设定一致性"],
    review: ["剧情自检", "基础去AI味"],
    summary: [],
    extract: [],
  },
  communitySummaryEnabled: true,
  communitySummaryInterval: 5,
  communitySummaryAsync: true,
  autoGenerateChapterTitle: true,
  exemplarEnabled: true,
  relatedChaptersEnabled: true,
  referenceEnabled: true,
  // 阶段 1.5 场景拆解默认开启（大纲缺失时管线自动轻量化跳过，fast_serial 档位可按需关闭）
  sceneBreakdownEnabled: true,
  conditionalRoutingEnabled: true,
  inspectorEnabled: true,
  temporalFactsEnabled: true,
  entityBoostEnabled: true,
  entityBoostWeight: 0.4,
  stateDeltaLightCheckEnabled: true,
  // 硬连续性矛盾默认阻断 Track A（死亡角色活跃/物理悖论/时间线倒错等）；软提示维持 warn
  stateDeltaBlocksTrackA: true,
  // Anti-AI 门控统一默认 block（真实语料嵌入式索引标定闭环；显式 "warn" 可降级观察、"off" 可关闭）
  antiAiMode: "block",
  outlineThrillSoftGateEnabled: true,
  // W15 (R4-A02 / GOV-TRUST-05): trustFilterEnabled 默认开启；仍保留显式 false 可逆回退
  trustFilterEnabled: true,
  // ADR-48 / AG2 评测门毕业默认值：双库路由、硬注入与实用度重排全面启用
  dualKbRoutingEnabled: true,
  hardInjectEnabled: true,
  usefulnessRerankEnabled: true,
  autoPlanningEnabled: true,
  dialoguePunctuationStyle: "",
  paragraphIndent: "",
  quoteConvention: "",
  mainControlMaxRounds: MAIN_CONTROL_MAX_ROUNDS_DEFAULT,
  mainControlAutonomyMode: "standard",
  enableUserMcpTools: false,
  enableProjectLifecycleTools: false,
  enableAntigravitySubagentTool: false,
  enableLegacyAgentOs: false,
}
