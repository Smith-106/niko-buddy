/**
 * Wave 4 (v2.5.0): 批量去AI味 — 共享类型与常量。
 *
 * 契约要点（wave4-adjudication-20260819）：
 * - 状态/指针落 status.json 新增 additive 字段 de_ai_batch（唯一真源）；
 * - 草稿内容落 .novel/de-ai-batch-drafts/ 工件（与既有 .novel/drafts/ 同构）；
 * - 计数一律派生（ADR-31 twin-path 教训：双份数组落盘必然漂移）。
 */

import type { LlmConfig } from "@/types/app-config"

export const DE_AI_BATCH_SCHEMA = "de-ai-batch/1.0" as const

/** 默认并发上限（验收标准 1-5 章并发控制）。 */
export const DE_AI_BATCH_DEFAULT_CONCURRENCY = 3
export const DE_AI_BATCH_MIN_CONCURRENCY = 1
export const DE_AI_BATCH_MAX_CONCURRENCY = 5

/** 章节号与队列长度安全硬边界（DISC-006 / CWE-22 / 资源耗尽防护）。 */
export const DE_AI_BATCH_MIN_CHAPTER_NUMBER = 1
export const DE_AI_BATCH_MAX_CHAPTER_NUMBER = 100_000
export const DE_AI_BATCH_MAX_QUEUE_LENGTH = 5_000

/** 退避重试：最大重试 2 次（共 3 次尝试），基数 1s、指数 2、上限 10s、±20% 抖动。 */
export const DE_AI_BATCH_MAX_RETRIES = 2
export const DE_AI_BATCH_BACKOFF_BASE_MS = 1000
export const DE_AI_BATCH_BACKOFF_CAP_MS = 10000
export const DE_AI_BATCH_JITTER = 0.2

export const DE_AI_BATCH_PHASES = [
  "idle",
  "running",
  "paused",
  "completed",
  "failed",
] as const

export const DE_AI_CHAPTER_STATUSES = [
  "pending",
  "running",
  "ready",
  "accepted",
  "rejected",
  "failed",
  "skipped",
] as const

export type DeAiBatchPhase = (typeof DE_AI_BATCH_PHASES)[number]

export type DeAiChapterStatus = (typeof DE_AI_CHAPTER_STATUSES)[number]

export interface DeAiChapterState {
  status: DeAiChapterStatus
  /** 已尝试次数（含重试）。 */
  attempts: number
  lastError?: string
  /** runDeAiDualPass combinedScore（诊断用，非门）。 */
  dualPassScore?: number
  /** 草稿工件相对路径（.novel/de-ai-batch-drafts/{n}.json）。 */
  draftPath?: string
  /** P1-3 自检摘要（Track B soft 诊断，非门）。 */
  selfCheckSummary?: string
  /** P1-2 preserve-lock 还原缺失项（非门，供人工审查）。 */
  preserveMissing?: string[]
  updatedAt?: string
}

/**
 * status.json 的 de_ai_batch additive 字段形状。
 * queue 只存剩余顺序；perChapter 是逐章唯一真源；汇总计数一律派生。
 */
export interface DeAiBatchState {
  schemaVersion: typeof DE_AI_BATCH_SCHEMA
  /** 一次性批次身份。 */
  batchId: string
  phase: DeAiBatchPhase
  /** 当时并发上限（复跑一致）。 */
  concurrency: number
  genre?: string
  startedAt?: string
  updatedAt: string
  /** 剩余待处理章节号（顺序固定）。 */
  queue: number[]
  perChapter: Record<number, DeAiChapterState>
  /** P1-4 跨章回纹 (36 号接线): 已处理章节的结构签名 (章节号 → 签名),
   *  供断点恢复后重建 NarrativeEchoTracker (Track B soft, 不阻断改写)。 */
  echoSignatures?: Record<number, import("../planning/narrative-echo-detector").StructuralSignature>
}

export interface DeAiBatchProgress {
  phase: DeAiBatchPhase
  done: number
  total: number
  processed: number
  failed: number
  skipped: number
  current: { chapterNumber: number; status: DeAiChapterStatus } | null
  updatedAt: string
}

export interface ChapterFailure {
  chapterNumber: number
  error: string
  retries: number
  lastAttemptAt: string
}

export interface DeAiBatchSummary {
  schemaVersion: typeof DE_AI_BATCH_SCHEMA
  batchId: string
  phase: DeAiBatchPhase
  total: number
  processed: number
  failed: ChapterFailure[]
  skipped: number
  durationMs: number
  startedAt: string
  finishedAt: string
}

export interface DeAiBatchOptions {
  /** 并发上限，默认 3，可配 1-5。 */
  concurrency?: number
  /** 流派基线；缺省从 .novel/project-meta.json 解析。 */
  genre?: string
  /** LLM 配置（streamChat 传输）。 */
  llmConfig: LlmConfig
  /** 自定义去AI味 skill 文本；缺省用内置 QM-QUAI skill。 */
  customSkill?: string
  /** 用户个性化 prompt（buildUserAwareDeAiPrompt 产物）；缺省由 lib 从用户记忆构建。 */
  userPrompt?: string
  /** 用户避用词；缺省由 lib 从用户记忆聚合。 */
  avoidWords?: readonly string[]
  /** 机械干净章节自动跳过 LLM 改写（opt-in，默认 false）。 */
  skipCleanChapters?: boolean
  /** 章节子集；缺省 = 全书章节。 */
  chapterNumbers?: number[]
  /** 每章 settle 与 phase 迁移时回调（fire-and-forget）。 */
  onProgress?: (progress: DeAiBatchProgress) => void
  /** 外部中止（触发 phase → paused）。 */
  signal?: AbortSignal
  /** 显式强制开启新批次（默认 false；忽略未完成续跑与未采纳草稿保护）。 */
  forceFresh?: boolean
  /**
   * 53 号报告 P1-1 additive: 目标作者声纹画像 (中文 per-1k 度量)。
   * 配置后 de-ai 改写 prompt 追加欠靶恢复指令 + 改写后复测 recovery 记录;
   * 未配置 → 零行为变更 (fragment 逐字节同现状)。
   */
  targetProfile?: import("../character/voiceprint-target-profile").Per1kTargetProfile
}

/** 草稿工件内容（.novel/de-ai-batch-drafts/{chapterNumber}.json）。 */
export interface DeAiBatchDraftArtifact {
  schemaVersion: typeof DE_AI_BATCH_SCHEMA
  batchId: string
  chapterNumber: number
  sourcePath: string
  originalContent: string
  candidateContent: string
  dualPassScore: number
  avoidWordsHits: Array<{ word: string; count: number }>
  /** P2-1: 本次改写使用的 skill 版本（provenance 追踪，可选）。 */
  skillVersion?: string
  /** P2-1: 介入分级 triage 结果（可选，Track B soft）。 */
  interventionTier?: "light" | "medium" | "rewrite"
  /** P1-4 (36 号): 跨章回纹命中章节（可选，Track B soft 诊断）。 */
  echoChapters?: number[]
  /** 53 号报告 P1-1: 欠靶恢复复测记录 (targetProfile 配置时产生, 可选)。 */
  recoveryDeltas?: Array<{ metric: string; recovered: boolean; beforePerK: number; afterPerK: number }>
  createdAt: string
  updatedAt: string
}

/** 判定是否为合法批量去AI味章节号（1..100_000 的正安全整数）。 */
export function isValidDeAiBatchChapterNumber(value: unknown): value is number {
  return (
    typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= DE_AI_BATCH_MIN_CHAPTER_NUMBER
    && value <= DE_AI_BATCH_MAX_CHAPTER_NUMBER
  )
}

/** 夹紧并发上限至安全区间 [1, 5]，非法/非有限值回落默认值 3。 */
export function clampDeAiBatchConcurrency(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DE_AI_BATCH_DEFAULT_CONCURRENCY
  }
  return Math.min(
    DE_AI_BATCH_MAX_CONCURRENCY,
    Math.max(DE_AI_BATCH_MIN_CONCURRENCY, Math.floor(value)),
  )
}

/**
 * 归一化批量去AI味队列：过滤非整数/越界章节号、按首次出现顺序去重，并受硬顶上限截断。
 */
export function normalizeDeAiBatchQueue(
  queue: readonly number[] | undefined,
  maxChapters: number = DE_AI_BATCH_MAX_QUEUE_LENGTH,
): number[] {
  if (!Array.isArray(queue) || queue.length === 0) return []
  const cap = Number.isFinite(maxChapters)
    ? Math.min(DE_AI_BATCH_MAX_QUEUE_LENGTH, Math.max(1, Math.floor(maxChapters)))
    : DE_AI_BATCH_MAX_QUEUE_LENGTH
  const seen = new Set<number>()
  const normalized: number[] = []
  for (const chapterNumber of queue) {
    if (!isValidDeAiBatchChapterNumber(chapterNumber)) continue
    if (seen.has(chapterNumber)) continue
    seen.add(chapterNumber)
    normalized.push(chapterNumber)
    if (normalized.length >= cap) break
  }
  return normalized
}
