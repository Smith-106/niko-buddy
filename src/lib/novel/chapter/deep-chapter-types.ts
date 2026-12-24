import type { LlmConfig, NovelConfig } from "@/types/app-config"
import type {
  ChatMessage,
  RequestOverrides,
  StreamCallbacks,
  getLlmRequestTraceSnapshot,
  subscribeLlmRequestTrace,
} from "@/lib/llm-client"
import type { LlmSessionCacheTelemetry } from "@/lib/llm-request-trace"
import type { buildContextPack, contextPackToPrompt } from "../context/context-engine"
import type { ChapterStyleDriftReport } from "../de-ai/style-drift-guard"
import type { FingerprintDriftGateResult } from "../adversarial/author-fingerprint"
import type { ProperNounInvarianceResult } from "../de-ai/mechanical-slop-detector"
import type { NovelReviewResult, reviewChapter } from "../review/review-adapter"
import type {
  DimensionReviewResult,
  SixReviewDimensionKey,
  runSixDimensionReview,
} from "../review/dimension-review-adapter"
import type { ChapterGateEvidenceDeps } from "./deep-chapter-gate-evidence"
import type { GoldenThreeChapterRequest } from "../canon/golden-three-chapters"
import type { AntiAiMode, RouteShellMode } from "../novel-session-status"
import type { StageJournalRuntime } from "../pipeline/stage-output-journal"
import type { ChapterStructurePlan } from "./chapter-structure-plan"
import type { ResidualRewriteMode } from "./residual-rewrite-policy"
import type { WatchdogState } from "../kernel/watchdog"
import type { PipelineTimingCollector, PipelineTimingSummary } from "../pipeline/pipeline-concurrency"
import type {
  DeepChapterDecisionGate,
  DeepChapterDecisionGateKey,
  DeepChapterDecisionGates,
  DeepChapterGateVerdict,
} from "./deep-chapter-decision-gates"
import type { L9JudgeCalibrationOffset } from "../governance/l9-pairwise-calibrator"
import type { TrackL9LiftReport } from "./deep-chapter-l9-lifter"
import type { ChapterBudgetLimits, ChapterBudgetSummary } from "./chapter-budget-guard"
export type {
  DeepChapterDecisionGate,
  DeepChapterDecisionGateKey,
  DeepChapterDecisionGates,
  DeepChapterGateVerdict,
  ChapterBudgetLimits,
  ChapterBudgetSummary,
}

export interface DeepChapterGenerationInput {
  projectPath: string
  userRequest: string
  chapterNumber?: number
  /** P1：可选草稿标识，非空时纳入 StageJournal 摘要以隔离不同草稿版本的阶段缓存。 */
  draftId?: string
  /**
   * F07（R04=a）：用户在会话层已确认的章节计划原文。
   *
   * 原样透传：生成链只做空值守卫，**不得截断/改写/摘要**（用户确认过的文本即强制约束）。
   * 消费点：阶段2任务书提示词与阶段3正文初稿提示词（均拼在稳定上下文前缀之后），
   * 故缺省 undefined 时生成链行为逐字节不变。
   */
  planBlueprint?: string
  /** W2-3：外层主控/工具注入的本轮激活写作技能提示词（可选，去重后并入稳定前缀 outlinePrompt）。 */
  skillsPrompt?: string
  goldenThreeChapter?: GoldenThreeChapterRequest
  dismantlingStructureDirective?: string
  dismantlingReferenceDirective?: string
  /**
   * Wave 3 (v2.5.0): 计划模式预填快照（可选，additive）。
   * 缺省 undefined → 生成链零行为变化（task-brief 与现状字节级一致）。
   * 存在时在 repair/fallback 循环之后、structure-plan 注入点同位置追加
   * 【本章确定性范围】块（marker 守卫防重复，append-only 不重写既有字段）。
   */
  planningPlan?: import("../planning").ChapterPlanView
  /**
   * 54 号设计 ⑧: 题材 (genre) 注入 (prosecreator 14 流派基线吸收)。
   * 可选 additive: 缺省 undefined → 生成链零行为变化; 传入时 final-polish
   * 提示词附加流派结构化规则 (仅低严重度微调)。
   */
  genre?: string
  llmConfig: LlmConfig
  resumeCheckpoint?: DeepChapterGenerationResumeCheckpoint
  /**
   * ISS-20260709-042: novelConfig injected by caller (chat-panel) rather than
   * read via useWikiStore.getState() inside the generator. Deep-chapter is a
   * lib module and must not reach into the React/zustand store directly
   * (same pattern as ISS-033 context-engine fix). Freezing the config at
   * generation-start is intentional — a single generation run applies a
   * consistent config snapshot rather than reading mid-run config mutations.
   * Type is NovelConfig (store state declares it non-optional, default
   * DEFAULT_NOVEL_CONFIG), so callers always supply a concrete value.
   */
  novelConfig: NovelConfig
  /**
   * Medium-deepen residual hooks (fail-open). Omitting all residual fields leaves
   * the normal draft / Track A path unchanged. When residualOverallMedian is set
   * (campaign residual chapter), structure-first inject + residual policy apply.
   */
  residualOverallMedian?: number
  residualRewriteMode?: ResidualRewriteMode
  chapterStructurePlan?: ChapterStructurePlan | null
  residualLengthPreserving?: boolean
  /**
   * T10 × T09：route 薄壳模式开关（additive-optional，项目级隔离）。
   * 缺省 undefined → legacy（既有字节级等价顺序流水线，A-35 不破）；
   * "route" → stage 推进改读 control-kernel.route()（T33 注册表落地前预览路径）。
   */
  routeShellMode?: RouteShellMode
  /**
   * T10 × T09：三档反 AI 模式（additive-optional，项目级隔离）。
   * 缺省 undefined → off（现状：anti_ai 失败即挡）；
   * route 模式下由 route() 门控消费（off/warn/block，T21）。
   */
  antiAiMode?: AntiAiMode
  /**
   * DEBT-20260822-t34-wiring: watchdog 注入点（可选，additive）。
   * 缺省 undefined → 无卡死检测（现状字节级不变）。
   * 存在时在 collectModelText 的 onToken 中喂入 feedToken，
   * 在阶段边界处调用 pollWatchdog 判定卡死。
   */
  watchdog?: WatchdogState
  /**
   * DEBT-20260822-t34-wiring: status 快照 writer 注入点（可选，additive）。
   * 缺省 undefined → checkpoint/指标写入走现有路径（保持不变）。
   * 存在时创建 StatusWriteMerger 包装该 writer，checkpoint 关键写入
   * 走 merger.schedule(critical)，阶段边界 drain，完成时 flush。
   */
  snapshotWriter?: (payload: string) => Promise<void>
  /**
   * F8 (Round-8 journal 接线): 编排面 LLM 工件缓存（stage-output-journal 薄编排）。
   * 缺省 undefined → 关闭（零行为变化：直接走 LLM，与改前字节级一致）。
   * 传入时阶段2任务书经 resolveStageOutput 做 digest-keyed 去重：崩溃后同 digest
   * 重入即命中（hit=true），跳过 producer（即跳过 LLM 重调用）；TTL 过期视为未命中。
   * 结构镜像 anti-ai-telemetry-sink 的注入注释风格：全部副作用经 deps 注入。
   */
  stageJournal?: StageJournalRuntime
  enableTimingTrace?: boolean
  timingCollector?: PipelineTimingCollector
  /** 可选审稿并发双重熔断器配置（缺省保持现有兼容路径）。 */
  reviewCircuitBreaker?: import("./deep-chapter-review-circuit-breaker").ReviewCircuitBreakerOptions
  /** 可选：启用平台期早退（显式 === true 时才触发）。 */
  revisionPlateauEarlyStop?: boolean
  /** 可选：启用 Track L9 有界多轮自动抬分闭环（覆盖 novelConfig.l9AutoLiftEnabled；productHardGate=false）。 */
  l9AutoLift?: boolean
  /** 可选：Track L9 目标均分覆盖（默认 9.0，范围 7.5..9.8）。 */
  l9TargetOverall?: number
  /** 可选：Track L9 自动抬分最大轮次覆盖（默认 3，范围 1..5）。 */
  l9MaxLiftRounds?: number
  /** 可选：评委系统性标尺偏置表（供 l9-pairwise-calibrator 在运行时校准六维打分）。 */
  l9JudgeCalibrationOffsets?: readonly L9JudgeCalibrationOffset[]
  /** 可选：单章 LLM 调用次数与 Token 硬预算上限（缺省使用 DEFAULT_CHAPTER_BUDGET_LIMITS）。 */
  budgetLimits?: ChapterBudgetLimits
}

export interface DeepChapterGenerationCallbacks {
  onThinking?: (content: string) => void
  onFinalContent?: (content: string) => void
  onCheckpoint?: (checkpoint: DeepChapterGenerationResumeCheckpoint) => void | Promise<void>
}

export interface DeepChapterGenerationResult {
  finalContent: string
  taskBrief: string
  draftContent: string
  reviewResults: NovelReviewResult[]
  revised: boolean
  decisionGates: DeepChapterDecisionGates
  manualReviewRequired: boolean
  retryCount: number
  /** A01: 仅在最后一次实跑语义审查送审正文逐字节等于最终产出时为 true；不表示门禁通过。 */
  finalConsistencyReviewed?: boolean
  /** W2-1: 最新六维评审结果映射（透传至 status.json.dimension_results）。 */
  dimensionResults?: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
  /**
   * True when any collectModelText stage took the transport-inactivity
   * partial-preserve branch — i.e. finalContent was truncated mid-generation by
   * a transport timeout rather than completed normally. Callers MUST route a
   * partial result to the pause / continue-unfinished path (draft_status
   * "pending"), NOT to completeDeepChapterSession ("ready"), so the truncated
   * draft is not persisted as a completed chapter. See collectModelText + the
   * Draft-first boundary invariant.
   */
  partial: boolean
  partialReason: string | null
  /**
   * Wave 5 (v2.5.0): 本次生成上下文用量快照（来自 buildContextPack 的
   * additive pack.contextUsage）。缺省 undefined（空包降级/非 build 路径）
   * → 完成页不渲染 ring。
   */
  contextUsage?: import("../../context-usage").ContextUsage
  /** W2-2: 本次生成运行采集并汇总的真实 LLM 前缀缓存与 token 遥测。 */
  llmCacheTelemetry?: LlmSessionCacheTelemetry
  fingerprintDriftGate?: FingerprintDriftGateResult
  styleDriftReport?: ChapterStyleDriftReport
  properNounInvariance?: ProperNounInvarianceResult
  pipelineTimings?: PipelineTimingSummary
  /** Track L9 自动抬分闭环运行报告（additive-optional，productHardGate=false）。 */
  l9LiftReport?: TrackL9LiftReport
  /** 单章运行期 LLM 调用与 Token 预算汇总（含是否触发硬预算熔断）。 */
  budgetSummary?: ChapterBudgetSummary
}

export type DeepChapterGenerationResumeStage =
  | "after_context"
  | "after_scene_breakdown"
  | "after_task_brief"
  | "after_draft"
  | "after_review"
  | "after_revision"

export interface DeepChapterGenerationResumeCheckpoint {
  version: 1
  originalRequest: string
  chapterNumber?: number
  stage: DeepChapterGenerationResumeStage
  taskBrief?: string
  draftContent?: string
  reviewResults?: NovelReviewResult[]
  /**
   * CORR-006 (from quality-review): the raw 6-dimension review map, persisted
   * to NovelSessionStatus.dimension_results for auditability. The flattened
   * form already lives in reviewResults (via dimensionResultsToReviewResults);
   * this preserves the structured per-dimension view (score/status/summary).
   */
  dimensionResults?: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
  currentContent?: string
  revisionReviewPending?: boolean
  decisionGates?: DeepChapterDecisionGates
  retryCount?: number
  manualReviewRequired?: boolean
  /** W1-01: 最后一次完成完整语义审查时对应的正文（仅在已审检查点持久化，用于断点恢复透传）。 */
  semanticallyReviewedContent?: string
}

export interface DeepChapterGenerationDeps {
  buildContextPack: typeof buildContextPack
  contextPackToPrompt: typeof contextPackToPrompt
  reviewChapter: typeof reviewChapter
  /**
   * F-003 (ANL-010): the 6-dimension review. Results are wired into
   * reviewResults via dimensionResultsToReviewResults before the 18→3 fold,
   * so the previously-orphaned 6 dims now reach the decision gates. Defaults
   * to the real runSixDimensionReview; tests can inject a stub.
   */
  runSixDimensionReview?: typeof runSixDimensionReview
  streamChat: (
    config: LlmConfig,
    messages: ChatMessage[],
    callbacks: StreamCallbacks,
    signal?: AbortSignal,
    requestOverrides?: RequestOverrides,
  ) => Promise<void>
  /**
   * 三门证据落账注入（write / continue / rewrite / polish / resume 共用同一
   * 写入口）。缺省 → 生产 fs 账本；测试注入内存实现，非致命失败不影响正文。
   */
  gateEvidence?: ChapterGateEvidenceDeps
  /** W2-2: 进程级请求缓存追踪快照注入点（测试可桩换；缺省使用 DEFAULT 中的实现）。 */
  getLlmRequestTraceSnapshot?: typeof getLlmRequestTraceSnapshot
  /** STD-W2-03 / WARN-04: 进程级实时请求追踪订阅注入点（测试可桩换；缺省使用 DEFAULT 中的惰性守卫实现）。 */
  subscribeLlmRequestTrace?: typeof subscribeLlmRequestTrace
}
