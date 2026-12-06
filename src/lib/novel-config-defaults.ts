import type {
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

export const DEFAULT_RERANK_CONFIG: RerankConfig = {
  enabled: false,
  useMainLlm: true,
  provider: "custom",
  apiKey: "",
  model: "",
  ollamaUrl: "http://127.0.0.1:11434",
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
  // B8: canon 写前门默认 warn 观察期 (显式 "block" 才硬拦)
  preWriteGateMode: "warn",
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
  // 可选阶段 1.5（额外 LLM 调用成本），默认关闭由用户按需开启
  sceneBreakdownEnabled: false,
  conditionalRoutingEnabled: true,
  inspectorEnabled: true,
  temporalFactsEnabled: true,
  entityBoostEnabled: true,
  entityBoostWeight: 0.4,
  stateDeltaLightCheckEnabled: true,
  // 软告警默认模式（Pending Track A 误报率标定后再切硬阻断）
  stateDeltaBlocksTrackA: false,
  outlineThrillSoftGateEnabled: true,
  // W15 (R4-A02 / GOV-TRUST-05): trustFilterEnabled 默认开启；仍保留显式 false 可逆回退
  trustFilterEnabled: true,
  // E-02 / ADR-48 & AG2 硬锁默认值（严禁默认翻转）：保持 dualKbRoutingEnabled: false
  dualKbRoutingEnabled: false,
  // #5 M3b 翻转：hardInjectEnabled 默认 true（ADR-48 / AG2 锁定）
  hardInjectEnabled: true,
  // ADR-48 / AG2 硬锁默认值（严禁默认翻转）：保持 usefulnessRerankEnabled: false
  usefulnessRerankEnabled: false,
  autoPlanningEnabled: true,
  dialoguePunctuationStyle: "",
  paragraphIndent: "",
  quoteConvention: "",
}
