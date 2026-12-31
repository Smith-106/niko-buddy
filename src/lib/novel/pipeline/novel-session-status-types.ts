/**
 * Tier-4 slice: novel-session-status shared types, enums, and input contracts.
 *
 * Extracted from `novel-session-status.ts` while preserving `NovelSessionStatus`
 * directly in `novel-session-status.ts` (required by consistency contract #16).
 */
import type { DraftAutoArmStatus } from "../governance/auto-arm-status"
import type {
  DeepChapterDecisionGates,
  DeepChapterGenerationResumeCheckpoint,
  DeepChapterGenerationResumeStage,
} from "../chapter/deep-chapter-generation"
import type { DimensionReviewResult, SixReviewDimensionKey } from "../review/dimension-review-adapter"
import type { DraftAdoptionGate } from "../lifecycle-types"
import type { LlmSessionCacheTelemetry } from "@/lib/llm-request-trace"
import type { DeepChapterSessionInput } from "../kernel/novel-status-construction"
import type { NovelSessionStatus } from "../novel-session-status"
import type { NovelReviewResult } from "../review/review-adapter"

export type NovelSessionLifecycleStatus = "idle" | "running" | "completed" | "paused" | "blocked" | "interrupted"
export type NovelDraftStatus = "pending" | "ready" | "accepted" | "rejected" | "superseded"
export type NovelGateStatus = "pending" | "passed" | "failed"

// CORR-008 (odyssey): enum value lists for load-time validation of the
// status.json truth-source. Rejecting unknown values at load prevents a
// corrupted file from being spread through and silently treated as a
// "still running" session by downstream === checks.
export const SESSION_LIFECYCLE_STATUSES: readonly NovelSessionLifecycleStatus[] = [
  // REV-035: idle = 尚无章节写作运行时的空闲引导态（如旧书导入直接启动整书优化），
  // 避免以伪造 completed + accepted 草稿污染 .novel/status.json。
  "idle",
  "running",
  "completed",
  "paused",
  "blocked",
  // J10-02: interrupted = 上个进程 running/paused 但进程已终止的持久态。
  // 重启加载时降级写入，区分「主动 running」与「重启发现的死 running」，
  // 防止幽灵 running 跨重启复活。additive — 下游应视其为非活跃可续作态。
  "interrupted",
]

export const DRAFT_STATUSES: readonly NovelDraftStatus[] = [
  "pending",
  "ready",
  "accepted",
  "rejected",
  "superseded",
]

export const SESSION_STATUS_ENUM = ["idle", "running", "completed", "paused", "blocked", "interrupted"] as const
export const DRAFT_STATUS_ENUM = ["pending", "ready", "accepted", "rejected", "superseded"] as const

export interface NovelDraftArtifact {
  draft_id: string
  session_id?: string
  conversation_id: string
  source_task_id: string
  user_request: string
  chapter_number?: number
  draft_status: NovelDraftStatus
  checkpoint_stage?: DeepChapterGenerationResumeStage
  content: string
  review_results: NovelReviewResult[]
  checkpoint?: DeepChapterGenerationResumeCheckpoint
  decision_gates?: DeepChapterDecisionGates
  created_at: string
  updated_at: string
  accepted_at?: string
  rejected_at?: string
  formal_chapter_path?: string
  superseded_by?: string
  /**
   * Wave 5 (v2.5.0): 本次生成上下文用量快照（记忆/检索/图谱/正文/其他）。
   * additive — 旧草稿/非 build 路径无此字段，读取方缺省降级不渲染。
   */
  context_usage?: import("@/lib/context-usage").ContextUsage
  /** 采纳门 receipt：status + bodySha256（additive；旧草稿无此字段按未评估）。 */
  adoption_gate?: DraftAdoptionGate
}

/**
 * 外部草稿（`.qm-drafts/`）在 `.novel/status.json` 唯一真源内的独立状态槽条目。
 * 当应用内 Chat 深章会话处于 running 占用主槽时，外部草稿评审/修订状态写入此表，
 * 避免覆盖正在进行的 Chat 深章会话，同时保持零第二份会话状态文件（HARD-1）。
 */
export interface ExternalDraftStatusEntry {
  draft_id: string
  file_path: string
  chapter_name?: string
  chapter_number?: number
  target_key?: string
  draft_status: NovelDraftStatus
  decision_gates: DeepChapterDecisionGates
  draft_auto_arm?: DraftAutoArmStatus
  dimension_results?: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
  /** 记录该次审阅结论的 MCP 档位（如 "reviewer" 独立只读槽 vs "full-legacy"），用于 UI 三权溯源核验。 */
  reviewer_profile?: string
  /** 记录该次审阅结论的角色名（如 "canon_auditor" / "literary_critic"）。 */
  reviewer_role?: string
  /** Issue #216-2：STYLE-07 沉浸感结构化核验持久化。 */
  style07_immersion?: { emotionalArc: boolean; sensoryAnchor: boolean; readerQuestion: boolean; notes?: string }
  revision_round?: number
  updated_at: string
  accepted_at?: string
  formal_chapter_path?: string
}

/** 单轮外部草稿审稿历史记录（用于区分精修爬升、停滞退化死循环与 P2 边际收益收敛）。 */
export interface ExternalDraftReviewRoundEntry {
  round: number
  p0Passed: boolean
  p1Passed?: boolean
  qualityVerdict?: "pass" | "warning" | "fail"
  minorP2Only?: boolean
  overallScore?: number
  /** Issue #216-2：该轮审稿的 STYLE-07 沉浸感核验记录。 */
  style07Immersion?: { emotionalArc: boolean; sensoryAnchor: boolean; readerQuestion: boolean; notes?: string }
  updatedAt: string
}

export interface ArcSettlementRecord {
  arc_review?: boolean
  arc_summary?: boolean
  volume_summary?: boolean
  updated_at?: string
}

/**
 * T09 项目级开关类型（additive）。各开关落 status.json 唯一真源, 按 projectId
 * 项目级隔离（每项目各自持有, 无跨项目共享全局态）。字面量为蓝图当前约定档位,
 * `(string & {})` 保留自定义扩展位（不承诺实现, 仅类型护栏）。
 */
export type RouteShellMode = "legacy" | "route" | "authoritative" | (string & {})
export type CanonMigrationMode = "legacy" | "dual" | "shadow" | (string & {})
export type AntiAiMode = "off" | "warn" | "block" | (string & {})

/**
 * EPIC-002 / ADR-30 / TASK-013: 阶段指标溯源条目（status.json additive
 * optional 字段 stage_metrics 的元素类型）。每条记录一个 LLM 调用阶段的
 * tokenCost/latencyMs/partial，O-201 成本经验决策可据。
 */
export interface StageMetricEntry {
  /**
   * 阶段标记：'scene_breakdown' = ADR-30 阶段 1.5；
   * P1 起允许其它软指标 stage 名（write_llm / six_dim / pack / ingest 等），
   * 仅诊断用，非产品硬门。
   */
  stage: "scene_breakdown" | (string & {})
  tokenCost?: number
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  cacheHitRatePct?: number
  savedTokens?: number
  latencyMs?: number
  partial?: boolean
  chapterId?: string
  timestamp?: string
}

/**
 * S2b (roadmap): chase_debt 追读债务 (webnovel ChaseDebtMeta 契约移植)。
 * 与伏笔债务 (foreshadowing-debt) 语义区分:
 *   chase_debt = 追读力债务 (hook/micropayoff/coolpoint 欠账, 阅读动力维度)
 *   foreshadowing-debt = 伏笔逾期 (剧情连续性债务, 由 related-chapters 扫描)
 * 两者都是 additive-optional 字段, 旧 status.json 无 debt 字段仍可加载。
 */
export type ChaseDebtType =
  | "hook_strength"
  | "micropayoff"
  | "coolpoint"
  | (string & {})

export type ChaseDebtStatus = "active" | "paid" | "overdue" | "written_off"

/** 追读债务 (webnovel ChaseDebtMeta: debt_type/amount/interest_rate/due_chapter/status) */
export interface ChaseDebt {
  id: string
  debt_type: ChaseDebtType
  /** 初始债务量 */
  original_amount: number
  /** 当前债务量 (含利息) */
  current_amount: number
  /** 利息率 (每章) */
  interest_rate: number
  /** 产生债务的章节 */
  source_chapter: number
  /** 截止章节 (到期未还 → overdue) */
  due_chapter: number
  status: ChaseDebtStatus
  /** 关联的 review metric 或 override contract id (可选) */
  ref?: string
}

/** 债务事件日志 (webnovel DebtEventMeta: created/interest_accrued/partial/full/overdue) — 防重复计息 */
export interface ChaseDebtEvent {
  debt_id: string
  event_type: "created" | "interest_accrued" | "partial_payment" | "full_payment" | "overdue" | "written_off"
  amount: number
  chapter: number
  note?: string
}

export interface PersistDeepChapterCheckpointInput extends DeepChapterSessionInput {
  sessionId: string
  checkpoint: DeepChapterGenerationResumeCheckpoint
}

export interface CompleteDeepChapterSessionInput extends DeepChapterSessionInput {
  sessionId: string
  checkpoint?: DeepChapterGenerationResumeCheckpoint
  finalContent: string
  reviewResults?: NovelReviewResult[]
  /** Wave 5 (v2.5.0): 上下文用量快照透传（additive，缺省不落盘）。 */
  contextUsage?: import("@/lib/context-usage").ContextUsage
  decisionGates?: DeepChapterDecisionGates
  finalConsistencyReviewed?: boolean
  /** W2-1: 最终结果透传的六维评审映射（优先于 checkpoint/base）。 */
  dimensionResults?: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
  /** W2-2: 最终结果透传的真实 LLM 前缀缓存遥测汇总。 */
  llmCacheTelemetry?: LlmSessionCacheTelemetry
  /** Track L9 自动抬分闭环运行报告（additive-optional）。 */
  l9LiftReport?: import("../chapter/deep-chapter-l9-lifter").TrackL9LiftReport
}

export interface PauseDeepChapterSessionInput extends DeepChapterSessionInput {
  sessionId: string
  checkpoint?: DeepChapterGenerationResumeCheckpoint
  errorMessage: string
  /** W2-2: 暂停/阻塞阶段透传的真实 LLM 前缀缓存遥测汇总。 */
  llmCacheTelemetry?: LlmSessionCacheTelemetry
}

export interface DraftDecisionInput extends DeepChapterSessionInput {
  sessionId?: string
  formalChapterPath?: string
}

export type AcceptDeepChapterDraftInput = DraftDecisionInput & {
  formalChapterPath: string
  finalChapterContent: string
  writeVerifiedChapter: () => Promise<() => Promise<void>>
}

export interface WriteDraftArtifactOptions {
  finalContent?: string
  acceptedAt?: string
  rejectedAt?: string
  formalChapterPath?: string
  decisionGates?: DeepChapterDecisionGates
  /** 采纳门 receipt（additive，缺省不升级旧 gate）。 */
  adoptionGate?: DraftAdoptionGate
  /** Wave 5 (v2.5.0): 上下文用量快照（additive，缺省不落盘）。 */
  contextUsage?: import("@/lib/context-usage").ContextUsage
}

export type DraftDecisionMode = "accept" | "reject"

export interface PendingDraftFile {
  path: string
  content: string
  label: string
  verify: (parsed: unknown) => boolean
  expectedContent?: string | null
}

export interface BuildLifecycleStatusOverrides {
  updated_at: string
  status: NovelSessionLifecycleStatus
  active_step_index?: number | null
  current_task?: Partial<NovelSessionStatus["current_task"]>
  draft?: Partial<NovelSessionStatus["draft"]>
  decision_gates?: DeepChapterDecisionGates
  resume_checkpoint?: DeepChapterGenerationResumeCheckpoint
  evidence_refs?: string[]
  dimension_results?: NovelSessionStatus["dimension_results"]
  stage_metrics?: StageMetricEntry[]
  llm_cache_telemetry?: NovelSessionStatus["llm_cache_telemetry"]
  l9_lift_report?: NovelSessionStatus["l9_lift_report"]
  review_job?: NovelSessionStatus["review_job"]
  chase_debt?: NovelSessionStatus["chase_debt"]
  de_ai_batch?: NovelSessionStatus["de_ai_batch"]
  book_optimization?: NovelSessionStatus["book_optimization"]
  step_digest?: NovelSessionStatus["step_digest"]
  route_shell_mode?: NovelSessionStatus["route_shell_mode"]
  canon_migration?: NovelSessionStatus["canon_migration"]
  anti_ai_mode?: NovelSessionStatus["anti_ai_mode"]
  external_draft_revisions?: NovelSessionStatus["external_draft_revisions"]
  external_draft_fuse_extensions?: NovelSessionStatus["external_draft_fuse_extensions"]
  external_draft_review_history?: NovelSessionStatus["external_draft_review_history"]
  external_draft_states?: NovelSessionStatus["external_draft_states"]
  pending_rewrites?: NovelSessionStatus["pending_rewrites"]
  review_interval?: NovelSessionStatus["review_interval"]
  last_global_review_chapter?: NovelSessionStatus["last_global_review_chapter"]
  arc_settlement_completed?: NovelSessionStatus["arc_settlement_completed"]
  book_completed?: NovelSessionStatus["book_completed"]
  avoid_ai_summary?: NovelSessionStatus["avoid_ai_summary"]
  draft_auto_arm?: NovelSessionStatus["draft_auto_arm"]
}

export type DraftWriteBaseline = { draft: NovelDraftArtifact | null; raw: string | null }

/**
 * CORR-A (corrupt-preserve): load 损坏分支的诊断结果。
 *
 * `corrupt` 仅在 status.json「可读且非空、但 JSON 解析 / 手动校验 / zod 护栏
 * 失败」时存在 —— 即真正损坏、会被下游重建静默覆盖的文件。文件缺失、读取
 * 失败（ENOENT 等）或空文件（无字节可保全）不产生 corrupt 标记。
 * `preservedTo` 为 null 表示原始字节保全失败（fail-loud），调用方据此
 * 拒绝覆盖唯一副本；非 null 为 `.corrupt-*` 兄弟文件落点。
 */
export interface NovelSessionStatusLoadResult {
  status: NovelSessionStatus | null
  corrupt?: { preservedTo: string | null }
  unsupportedSchemaVersion?: string
  raw?: string | null
}

export type NovelSessionStatusMutator = (
  current: NovelSessionStatus | null,
) => NovelSessionStatus | null | Promise<NovelSessionStatus | null>

export interface FindingRewriteDraftInput {
  chapterId: string
  originalText: string
  replacementText: string
  findingId?: string
}

export interface SyncExternalDraftStatusInput {
  projectPath: string
  draftId: string
  draftPath: string
  chapterName: string
  chapterNumber?: number
  targetKey?: string
  revisionRound?: number
  sourceConversationId?: string
  nowIso?: string
}

export interface MarkExternalDraftAcceptedInput {
  projectPath: string
  draftId?: string
  formalChapterPath: string
  chapterNumber?: number
  chapterName?: string
  targetKey?: string
  finalChapterContent?: string
  nowIso?: string
}

export interface RecordArcSettlementInput {
  projectPath: string
  settlementKey: string
  arcReview?: boolean
  arcSummary?: boolean
  volumeSummary?: boolean
  bookCompleted?: boolean
  now?: string
}
