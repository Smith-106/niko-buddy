/**
 * Pure application & novel configuration types shared across bottom layers (`types`,
 * `commands`, `lib/novel`, `stores`, and UI).
 *
 * Intentionally contains zero runtime code and zero imports from `lib/`,
 * `stores/`, or `components/` so dependencies stay strictly acyclic.
 */

// ── Public UI layout / settings category types ──────────────────────────────────

/** Position of the chat dock within the main layout. */
export type ChatDockPosition = "bottom" | "right"

/** Identifiers for settings sidebar categories. */
export type SettingsCategoryId =
  | "llm"
  | "rerank"
  | "embedding"
  | "network"
  | "interface"
  | "novel"
  | "usage-guide"
  | "maintenance"
  | "data-management"
  | "feedback"
  | "contact-support"
  | "changelog"
  | "skill-library"
  | "mcp"
  | "external-control"
  | "multimodal"
  | "web-search"
  | "output"

// ── LLM / provider types ────────────────────────────────────────────────────────

/**
 * Wire protocol used when `provider === "custom"`. Other providers have a
 * fixed protocol (openai -> OpenAI chat; anthropic -> Anthropic messages;
 * etc.), so this field is ignored for them. `undefined` defaults to
 * `chat_completions` for backward compatibility with pre-0.3.7 configs.
 */
export type CustomApiMode = "chat_completions" | "responses" | "anthropic_messages"
export type AzureModelFamily = "auto" | "gpt5"
export type ReasoningMode = "auto" | "off" | "low" | "medium" | "high" | "max" | "custom"
export type PromptCacheTtl = "5m" | "1h"

export interface ReasoningConfig {
  mode: ReasoningMode
  budgetTokens?: number
}

export interface LlmConfig {
  provider:
    | "openai"
    | "anthropic"
    | "google"
    | "azure"
    | "ollama"
    | "custom"
    | "minimax"
    | "claude-code"
    | "codex-cli"
    | "cursor-cli"
    | "antigravity-cli"
  apiKey: string
  model: string
  ollamaUrl: string
  customEndpoint: string
  azureApiVersion?: string
  azureModelFamily?: AzureModelFamily
  /** 模型上下文窗口，单位 token（参见 context-budget 的预算换算说明）。 */
  maxContextSize: number
  /** HTTP transport timeouts in milliseconds (additive optional). */
  httpConnectTimeoutMs?: number
  httpHeaderTimeoutMs?: number
  httpStreamIdleMs?: number
  /** 同一接口地址的最大并发 LLM 请求数（1-32，可选 additive）。 */
  maxConcurrency?: number
  apiMode?: CustomApiMode
  reasoning?: ReasoningConfig
  /** Anthropic Prompt Caching 扩展 TTL：默认 5m，可选 1h（仅 Anthropic 兼容直连生效，非兼容端点自动降级回 5m）。 */
  promptCacheTtl?: PromptCacheTtl
  localCliIsolation?: boolean
  codexCliTimeoutMinutes?: number
  /** 生成最大 token 数（UI 可调，可选 additive）。 */
  maxOutputTokens?: number
  /** True when the user explicitly selected this provider in settings. */
  explicitProviderSelection?: boolean
  /** Opt-in: automatically retry once via Claude Code CLI when the HTTP endpoint probe reports unreachable. */
  claudeCliFailoverEnabled?: boolean
}

// ── Search / embedding / rerank types ───────────────────────────────────────────

export type SearchProvider = "tavily" | "serpapi" | "searxng" | "none"
export type SerpApiEngine =
  | "google"
  | "google_news"
  | "google_scholar"
  | "google_patents"
  | "bing"
  | "duckduckgo"
  | "google_images"
  | "google_videos"
  | "youtube"
  | string
export type SearXngCategory =
  | "general"
  | "news"
  | "science"
  | "it"
  | "images"
  | "videos"
  | "files"
  | "map"
  | "music"
  | "social media"
  | string

export interface SearchProviderOverride {
  apiKey?: string
  serpApiEngine?: SerpApiEngine
  searXngUrl?: string
  searXngCategories?: SearXngCategory[]
}

export type SearchProviderConfigs = Partial<
  Record<Exclude<SearchProvider, "none">, SearchProviderOverride>
>

export interface SearchApiConfig {
  provider: SearchProvider
  apiKey: string
  serpApiEngine?: SerpApiEngine
  searXngUrl?: string
  searXngCategories?: SearXngCategory[]
  providerConfigs?: SearchProviderConfigs
}

export interface EmbeddingConfig {
  enabled: boolean
  endpoint: string
  apiKey: string
  model: string
  /** Optional Gemini native `output_dimensionality` value. */
  outputDimensionality?: number
  /** Chunking knobs (Phase 1 RAG). */
  maxChunkChars?: number
  overlapChunkChars?: number
}

export type SearchRecipeId = "default" | "diverse" | "local" | "balanced"

export interface RerankConfig {
  enabled: boolean
  useMainLlm: boolean
  provider: LlmConfig["provider"]
  apiKey: string
  model: string
  ollamaUrl: string
  customEndpoint: string
  apiMode?: CustomApiMode
  maxCandidates: number
  recipe?: SearchRecipeId
}

// ── Multimodal / proxy / watch types ────────────────────────────────────────────

export interface ProxyConfig {
  enabled: boolean
  url: string
  bypassLocal: boolean
}

export interface ScheduledImportConfig {
  enabled: boolean
  path: string
  interval: number
  lastScan: number | null
}

export interface SourceWatchConfig {
  enabled: boolean
  autoIngest: boolean
  includeExtensions: string[]
  excludeExtensions: string[]
  excludeDirs: string[]
  excludeGlobs: string[]
  maxFileSizeMb: number
}

// ── Novel config ────────────────────────────────────────────────────────────────

export type TaskPromptKey = "writing" | "outline" | "review" | "summary" | "extract"

/** 主控总管家自主权限模式：标准逐项确认 | 高自主托管（四大硬红线永不自动放行）。 */
export type MainControlAutonomyMode = "standard" | "high_autonomy"

/** 6 个角色任务模型覆盖槽位（空串 = 跟随会话/默认模型）。 */
export interface NovelTaskModelsConfig {
  review: string
  summary: string
  extract: string
  planner: string
  polish: string
  canonAudit: string
}

/** Voice Preservation 第一层：全局拼写与排版约定。 */
export interface NovelTypographyConfig {
  dialoguePunctuationStyle: string
  paragraphIndent: string
  quoteConvention: string
}

/** 社区摘要自动重建策略。 */
export interface NovelCommunitySummaryConfig {
  enabled: boolean
  interval: number
  async: boolean
}

/** 上下文检索路由与装配开关组（ADR-48 / W15 默认开启）。 */
export interface NovelRetrievalConfig {
  trustFilterEnabled: boolean
  dualKbRoutingEnabled: boolean
  hardInjectEnabled: boolean
  usefulnessRerankEnabled: boolean
  entityBoostEnabled: boolean
  entityBoostWeight: number
  exemplarEnabled: boolean
  relatedChaptersEnabled: boolean
  referenceEnabled: boolean
  conditionalRoutingEnabled: boolean
  temporalFactsEnabled: boolean
}

export interface NovelConfig {
  contextTokenBudget: number
  recentSummaryWindow: number
  searchTopK: number
  /** Per-chapter target character count for generation and threshold calculations. */
  chapterTargetChars: number
  autoIngestOnSave: boolean
  reviewBeforeSave: boolean
  /** Deep generation phase 0: read and LLM-analyse prior chapters (default off). */
  deepPreviousChaptersAnalysis: boolean
  /** Deep generation phase 4-5: AI review + auto-revision (default on). */
  deepChapterReview: boolean
  /** Optionally run Track B literary polish after Track A gates pass (default off). */
  literaryPolishAfterGate: boolean
  /** Track L9 bounded multi-round auto score-lifting after Track A gates pass (default off; productHardGate=false). */
  l9AutoLiftEnabled?: boolean
  /** Track L9 target six-dimension overall median/mean (default 9.0, range 7.5..9.8). */
  l9TargetOverall?: number
  /** Track L9 bounded max lifting rounds per chapter (default 3, range 1..5). */
  l9MaxLiftRounds?: number
  /** Canon pre-write gate mode ("warn" | "block", default "block"). */
  preWriteGateMode?: "warn" | "block"
  /** Residual campaign product opt-in (default off / fail-open). */
  residualCampaignEnabled: boolean
  /** Allow residual campaign on freeze chapters Ch4/Ch6 (default false). */
  residualCampaignIncludeFreezeChapters: boolean
  /** Deep generation stage-2 task-brief digest-keyed cache via stage-output-journal (default on). */
  stageJournalEnabled: boolean
  /** Per-project journal TTL override in milliseconds. */
  journalTtlMs?: number
  /** Reasoning effort tier for review calls (default high). */
  reviewReasoningEffort: "low" | "medium" | "high"
  /** Per-review-stage wall-clock cap in ms (optional additive, 60s-30min). */
  reviewStageTimeoutMs?: number
  /** 角色任务模型覆盖槽位（嵌套真源，替代旧 6 个扁平 *Model 键）。 */
  taskModels: NovelTaskModelsConfig
  /** 拼写与排版约定（嵌套真源，替代旧 3 个扁平排版键）。 */
  typography: NovelTypographyConfig
  /** 社区摘要自动重建策略（嵌套真源，替代旧 3 个扁平 communitySummary* 键）。 */
  communitySummary: NovelCommunitySummaryConfig
  /** 检索路由与上下文装配开关组（嵌套真源，替代旧 11 个扁平检索开关）。 */
  retrieval: NovelRetrievalConfig
  taskPrompts: Record<TaskPromptKey, { extra?: string }>
  taskSkillNames: Record<TaskPromptKey, string[]>
  /** Auto-generate chapter title during generation (default on). */
  autoGenerateChapterTitle: boolean
  /** EPIC-002 / ADR-30: Scene Breakdown stage 1.5 toggle (default on). */
  sceneBreakdownEnabled: boolean
  /** Inspector read-only query panel toggle (default on). */
  inspectorEnabled: boolean
  /** Post-draft StateDelta light-check toggle (default on). */
  stateDeltaLightCheckEnabled: boolean
  /** When true, light-check errors block Track A; default true in DEFAULT_NOVEL_CONFIG. */
  stateDeltaBlocksTrackA: boolean
  /** Outline thril soft-gate before draft (default on). */
  outlineThrillSoftGateEnabled: boolean
  /** 题材英文稳定码（可选 additive）。 */
  genre?: string
  /** 自动分章计划隐式阶段开关（default true）。 */
  autoPlanningEnabled: boolean
  /** 当前激活的流派工艺预设 ID。 */
  activeCraftPresetId?: string
  /** route-shell 模式：legacy / route / authoritative（缺省回退 "legacy"）。 */
  routeShellMode?: "legacy" | "route" | "authoritative" | (string & {})
  /** Anti-AI 门控模式：off / warn / block（默认 "block"，与 DEFAULT_NOVEL_CONFIG 统一）。 */
  antiAiMode?: "off" | "warn" | "block" | (string & {})
  /** Opt-in: multi-agent outline orchestration when true. */
  enableMultiAgentOutline?: boolean
  /** Opt-in: inject user-configured MCP tools into main-control / writing sessions when true. */
  enableUserMcpTools?: boolean
  /** Opt-in: expose top-level project_create / project_open / project_switch tools in MainControl (default false). */
  enableProjectLifecycleTools?: boolean
  /** Opt-in: allow MainControl to delegate bounded tasks via official agy -p subagent (default false, confirm required). */
  enableAntigravitySubagentTool?: boolean
  /** 主控总管家单次任务最大工具调用轮次（默认 24，合法范围 8..48）。 */
  mainControlMaxRounds?: number
  /** 主控总管家自主权限模式（默认 "standard"；"high_autonomy" 自动执行只读/常规规划与草稿写入，四大硬红线始终弹窗确认）。 */
  mainControlAutonomyMode?: MainControlAutonomyMode
  /** 项目级双门控验证自动采纳开关（仅限 UI 勾选，默认关闭，严禁经 settings.set 远程修改）。 */
  verifiedAutoAcceptEnabled?: boolean

  // ── 向后兼容旧扁平可选字段（仅兼容历史 project.json / 外部补丁，不在 DEFAULT_NOVEL_CONFIG 顶层出现） ──
  /** @deprecated 请使用 `taskModels.review` */
  reviewModel?: string
  /** @deprecated 请使用 `taskModels.summary` */
  summaryModel?: string
  /** @deprecated 请使用 `taskModels.extract` */
  extractModel?: string
  /** @deprecated 请使用 `taskModels.planner` */
  plannerModel?: string
  /** @deprecated 请使用 `taskModels.polish` */
  polishModel?: string
  /** @deprecated 请使用 `taskModels.canonAudit` */
  canonAuditModel?: string
  /** @deprecated 请使用 `typography.dialoguePunctuationStyle` */
  dialoguePunctuationStyle?: string
  /** @deprecated 请使用 `typography.paragraphIndent` */
  paragraphIndent?: string
  /** @deprecated 请使用 `typography.quoteConvention` */
  quoteConvention?: string
  /** @deprecated 请使用 `communitySummary.enabled` */
  communitySummaryEnabled?: boolean
  /** @deprecated 请使用 `communitySummary.interval` */
  communitySummaryInterval?: number
  /** @deprecated 请使用 `communitySummary.async` */
  communitySummaryAsync?: boolean
  /** @deprecated 请使用 `retrieval.trustFilterEnabled` */
  trustFilterEnabled?: boolean
  /** @deprecated 请使用 `retrieval.dualKbRoutingEnabled` */
  dualKbRoutingEnabled?: boolean
  /** @deprecated 请使用 `retrieval.hardInjectEnabled` */
  hardInjectEnabled?: boolean
  /** @deprecated 请使用 `retrieval.usefulnessRerankEnabled` */
  usefulnessRerankEnabled?: boolean
  /** @deprecated 请使用 `retrieval.entityBoostEnabled` */
  entityBoostEnabled?: boolean
  /** @deprecated 请使用 `retrieval.entityBoostWeight` */
  entityBoostWeight?: number
  /** @deprecated 请使用 `retrieval.exemplarEnabled` */
  exemplarEnabled?: boolean
  /** @deprecated 请使用 `retrieval.relatedChaptersEnabled` */
  relatedChaptersEnabled?: boolean
  /** @deprecated 请使用 `retrieval.referenceEnabled` */
  referenceEnabled?: boolean
  /** @deprecated 请使用 `retrieval.conditionalRoutingEnabled` */
  conditionalRoutingEnabled?: boolean
  /** @deprecated 请使用 `retrieval.temporalFactsEnabled` */
  temporalFactsEnabled?: boolean
}

// ── Revision feedback / multimodal / output / provider overrides ────────────────

export interface RevisionFeedbackWindowConfig {
  currentChapterIncludeShouldImprove: boolean
  previousChapterCarryEnabled: boolean
  lookbackChapterCount: number
  lookbackIncludeMustFixOnly: boolean
}

export interface MultimodalConfig {
  enabled: boolean
  useMainLlm: boolean
  provider: LlmConfig["provider"]
  apiKey: string
  model: string
  ollamaUrl: string
  customEndpoint: string
  azureApiVersion?: string
  azureModelFamily?: AzureModelFamily
  apiMode?: CustomApiMode
  /** Max parallel caption requests during ingest. >=1. */
  concurrency: number
}

export type OutputLanguage =
  | "auto"
  | "English"
  | "Chinese"
  | "Traditional Chinese"
  | "Japanese"
  | "Korean"
  | "Vietnamese"
  | "French"
  | "German"
  | "Spanish"
  | "Portuguese"
  | "Italian"
  | "Russian"
  | "Arabic"
  | "Persian"
  | "Hindi"
  | "Turkish"
  | "Dutch"
  | "Polish"
  | "Swedish"
  | "Indonesian"
  | "Thai"
  | "Ukrainian"

/** Persisted model configuration entry. */
export interface SavedModel {
  id: string
  name: string
  model: string
  apiKey?: string
  customEndpoint?: string
  description?: string
  createdAt: number
}

/** Per-preset saved fields surviving toggle off/on cycles. */
export interface ProviderOverride {
  label?: string
  apiKey?: string
  model?: string
  baseUrl?: string
  azureApiVersion?: string
  azureModelFamily?: AzureModelFamily
  apiMode?: CustomApiMode
  maxContextSize?: number
  reasoning?: ReasoningConfig
  promptCacheTtl?: PromptCacheTtl
  localCliIsolation?: boolean
  codexCliTimeoutMinutes?: number
  maxOutputTokens?: number
  httpConnectTimeoutMs?: number
  httpHeaderTimeoutMs?: number
  httpStreamIdleMs?: number
  enabled?: boolean
  savedModels?: SavedModel[]
}

export type ProviderConfigs = Record<string, ProviderOverride>

export type FinalChapterSavePhase =
  | "saving"
  | "reviewing"
  | "saved"
  | "reingesting"
  | "reingest_verified"
  | "reingest_unverified"
  | "ingested"
  | "ingest_incomplete"
  | "blocked_by_review"
  | "ingest_failed"
  | "ingest_no_llm"
  | "ingest_no_chapter_number"
  | "ingest_not_final"
  | "ingest_extract_failed"
  | "review_warnings"
  | "review_failed_proceed"

export interface PendingEditorHighlight {
  path: string
  text: string
  nonce: number
  /** W1-3 additive: 归一化证据定位器产出的精确字符偏移，优先于 indexOf(text) */
  charStart?: number
  charEnd?: number
  /** W1-3 additive: 歧义候选游标索引（0-based）与候选总数 */
  candidateIndex?: number
  candidateTotal?: number
}

export type AppActiveView =
  | "wiki"
  | "sources"
  | "search"
  | "graph"
  | "soul"
  | "bookAnalysis"
  | "settings"
  | "trash"
  | "reviewCenter"
  | "backupExport"
  | "canonEditor"
  | "director"
  | "workbench"
  | "antigravityAcp"
  | "foreshadowingMap"
  | "stateLedger"
