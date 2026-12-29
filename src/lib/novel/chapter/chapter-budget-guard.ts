// SPDX-License-Identifier: GPL-3.0-only

/**
 * chapter-budget-guard.ts — 单章深写成本预估器（零 LLM）与运行期硬预算熔断器。
 *
 * 设计目标：
 *   1. 写前预估：`estimateChapterGenerationBudget` 根据目标字数、审稿/返修/润色/L9 抬分与上下文规模，
 *      确定性给出调用次数与 Token 消耗区间及分阶段明细（零 LLM、零 IO）。
 *   2. 运行期熔断：`ChapterBudgetTracker` 挂载于 `trackedDeps.streamChat`，在每次模型调用时累加
 *      真实 usage（provider 省略 `onUsage` 时回退保守的 char/2 估算），超限后软停可选/重试循环，
 *      保护已审草稿并输出透明的 `ChapterBudgetSummary`。
 */

export interface ChapterBudgetLimits {
  maxLlmCalls?: number
  maxTotalTokens?: number
}

export interface ChapterBudgetEstimateParams {
  targetWords?: number
  deepChapterReview?: boolean
  maxRetries?: number
  enableStage6Polish?: boolean
  enableL9Lift?: boolean
  l9MaxRounds?: number
  contextChars?: number
  /** 上下文 Token 预算（正有限数时直接按 Token 计，不乘 0.85；<=0 或省略时按自动模式回退默认上下文规模）。 */
  contextTokens?: number
  /** 可选运行期硬预算上限（缺省采用 DEFAULT_CHAPTER_BUDGET_LIMITS 计算受熔断封顶的有效上界）。 */
  limits?: ChapterBudgetLimits
}

export interface ChapterBudgetEstimateStage {
  stage: string
  calls: number
  tokens: number
}

export interface ChapterBudgetEstimate {
  estimatedMinCalls: number
  estimatedMaxCalls: number
  estimatedMinTokens: number
  estimatedMaxTokens: number
  /** 受单章硬预算熔断上限约束后的有效最大调用次数（供 UI 与熔断口径对齐）。 */
  effectiveMaxCalls: number
  /** 受单章硬预算熔断上限约束后的有效最大 Token 消耗（供 UI 与熔断口径对齐）。 */
  effectiveMaxTokens: number
  /** 理论全展开上限是否已触达单章硬预算熔断封顶。 */
  cappedByBudgetLimit: boolean
  breakdown: ChapterBudgetEstimateStage[]
}

export interface ChapterBudgetSummary {
  llmCalls: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  limitCalls?: number
  limitTotalTokens?: number
  tripped: boolean
  trippedReason?: string
}

export interface ChapterBudgetCallUsage {
  inputTokens?: number
  outputTokens?: number
  fallbackInputChars?: number
  fallbackOutputChars?: number
}

/** 单章默认硬预算上限（防止多轮返修/L9 抬分/重审失控）。 */
export const DEFAULT_CHAPTER_BUDGET_LIMITS: Readonly<Required<ChapterBudgetLimits>> = {
  maxLlmCalls: 28,
  maxTotalTokens: 280_000,
}

/** #158.1：为阶段 6 终稿润色与自动标题保留的最小调用次数。 */
export const STAGE6_RESERVED_CALLS = 2
const L9_EXTRA_CALLS_PER_ROUND = 10
const L9_EXTRA_TOKENS_PER_ROUND = 100_000

const DEFAULT_TARGET_WORDS = 3000
const DEFAULT_MAX_RETRIES = 3
const DEFAULT_L9_MAX_ROUNDS = 3
const DEFAULT_CONTEXT_CHARS = 8000
const REVIEW_CALLS_PER_PASS = 7 // 1 主审查 + 6 维并发评审
const SYSTEM_PROMPT_OVERHEAD_TOKENS = 600
const REVIEW_OUTPUT_TOKENS_PER_CALL = 450

function clampFiniteInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.round(value)))
}

/**
 * #158.1：根据写作深度（是否开启 Track L9 抬分与最大轮次）动态计算单章硬预算上限。
 * - 若调用方显式提供 `explicitLimits`，原样透传（保留调用方自定义或 `{}` 无上限语义）。
 * - 未显式覆盖且开启 L9 抬分时，按 `28 + l9MaxRounds * 10` 调用与 `280k + l9MaxRounds * 100k` Token 动态扩容。
 */
export function resolveAdaptiveChapterBudgetLimits(params?: {
  enableL9Lift?: boolean
  l9MaxRounds?: number
  explicitLimits?: ChapterBudgetLimits
}): ChapterBudgetLimits {
  if (params?.explicitLimits !== undefined) return params.explicitLimits
  if (params?.enableL9Lift !== true) return DEFAULT_CHAPTER_BUDGET_LIMITS
  const rounds = clampFiniteInt(params.l9MaxRounds, DEFAULT_L9_MAX_ROUNDS, 1, 5)
  return {
    maxLlmCalls: DEFAULT_CHAPTER_BUDGET_LIMITS.maxLlmCalls + rounds * L9_EXTRA_CALLS_PER_ROUND,
    maxTotalTokens: DEFAULT_CHAPTER_BUDGET_LIMITS.maxTotalTokens + rounds * L9_EXTRA_TOKENS_PER_ROUND,
  }
}

function sanitizeCap(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined
  return Math.floor(value)
}

function resolveUsageTokens(reported: number | undefined, fallbackChars: number | undefined): number {
  if (typeof reported === "number" && Number.isFinite(reported) && reported >= 0) {
    return Math.round(reported)
  }
  if (typeof fallbackChars === "number" && Number.isFinite(fallbackChars) && fallbackChars > 0) {
    return Math.ceil(fallbackChars / 2)
  }
  return 0
}

function resolveBaseContextTokens(params: ChapterBudgetEstimateParams): number {
  const defaultTokens = Math.round(DEFAULT_CONTEXT_CHARS * 0.85)
  if (typeof params.contextTokens === "number" && Number.isFinite(params.contextTokens) && params.contextTokens > 0) {
    return clampFiniteInt(params.contextTokens, defaultTokens, 400, 200_000)
  }
  if (typeof params.contextChars === "number" && Number.isFinite(params.contextChars) && params.contextChars > 0) {
    return Math.max(400, Math.round(clampFiniteInt(params.contextChars, DEFAULT_CONTEXT_CHARS, 0, 200_000) * 0.85))
  }
  return Math.max(400, defaultTokens)
}

function resolveCappedBudgetBounds(
  estimatedMinCalls: number,
  estimatedMaxCalls: number,
  estimatedMinTokens: number,
  estimatedMaxTokens: number,
  limits?: ChapterBudgetLimits,
): { effectiveMaxCalls: number; effectiveMaxTokens: number; cappedByBudgetLimit: boolean } {
  const effectiveLimits = limits === undefined ? DEFAULT_CHAPTER_BUDGET_LIMITS : limits
  const limitCalls = sanitizeCap(effectiveLimits.maxLlmCalls)
  const limitTotalTokens = sanitizeCap(effectiveLimits.maxTotalTokens)
  const effectiveMaxCalls = limitCalls !== undefined
    ? Math.max(estimatedMinCalls, Math.min(estimatedMaxCalls, limitCalls))
    : estimatedMaxCalls
  const effectiveMaxTokens = limitTotalTokens !== undefined
    ? Math.max(estimatedMinTokens, Math.min(estimatedMaxTokens, limitTotalTokens))
    : estimatedMaxTokens
  return {
    effectiveMaxCalls,
    effectiveMaxTokens,
    cappedByBudgetLimit: effectiveMaxCalls < estimatedMaxCalls || effectiveMaxTokens < estimatedMaxTokens,
  }
}

/**
 * 确定性写前成本预估器（零 LLM）：
 * 估算深章生成主链在不同开关配置下的最小/最大 LLM 调用次数与 Token 消耗。
 */
export function estimateChapterGenerationBudget(
  params: ChapterBudgetEstimateParams = {},
): ChapterBudgetEstimate {
  const targetWords = clampFiniteInt(params.targetWords, DEFAULT_TARGET_WORDS, 300, 30_000)
  const deepChapterReview = params.deepChapterReview !== false
  const maxRetries = deepChapterReview
    ? clampFiniteInt(params.maxRetries, DEFAULT_MAX_RETRIES, 0, 10)
    : 0
  const enableStage6Polish = params.enableStage6Polish !== false
  const enableL9Lift = params.enableL9Lift === true
  const l9MaxRounds = enableL9Lift
    ? clampFiniteInt(params.l9MaxRounds, DEFAULT_L9_MAX_ROUNDS, 1, 5)
    : 0
  const contextTokens = resolveBaseContextTokens(params) + SYSTEM_PROMPT_OVERHEAD_TOKENS
  const draftTokens = Math.max(300, Math.round(targetWords * 1.05))
  const briefOutputTokens = Math.max(350, Math.round(draftTokens * 0.35))
  const reviewPassTokens = REVIEW_CALLS_PER_PASS * (Math.round(contextTokens * 0.45) + draftTokens + REVIEW_OUTPUT_TOKENS_PER_CALL)
  const rewriteCallTokens = contextTokens + Math.round(draftTokens * 2.1)
  const stage6Tokens = Math.round(contextTokens * 0.5) + Math.round(draftTokens * 1.9)

  const breakdown: ChapterBudgetEstimateStage[] = []
  let estimatedMinCalls = 0
  let estimatedMinTokens = 0

  const addStage = (stage: string, calls: number, tokens: number, guaranteed: boolean) => {
    if (calls <= 0 && tokens <= 0) return
    breakdown.push({ stage, calls, tokens })
    if (guaranteed) {
      estimatedMinCalls += calls
      estimatedMinTokens += tokens
    }
  }

  // 必经核心阶段：任务书 + 正文初稿
  addStage("task_brief", 1, contextTokens + briefOutputTokens, true)
  addStage("draft", 1, contextTokens + briefOutputTokens + draftTokens, true)

  if (deepChapterReview) {
    addStage("stage4_review", REVIEW_CALLS_PER_PASS, reviewPassTokens, true)
  }

  if (deepChapterReview && maxRetries > 0) {
    const repairCallsPerRound = 1 + REVIEW_CALLS_PER_PASS
    const repairTokensPerRound = rewriteCallTokens + reviewPassTokens
    addStage("stage5_repair_max", maxRetries * repairCallsPerRound, maxRetries * repairTokensPerRound, false)
  }

  if (enableL9Lift && l9MaxRounds > 0) {
    const l9CallsPerRound = 1 + (deepChapterReview ? REVIEW_CALLS_PER_PASS : 0)
    const l9TokensPerRound = rewriteCallTokens + (deepChapterReview ? reviewPassTokens : 0)
    addStage("stage57_l9_lift_max", l9MaxRounds * l9CallsPerRound, l9MaxRounds * l9TokensPerRound, false)
  }

  if (enableStage6Polish) {
    addStage("stage6_polish", 1, stage6Tokens, true)
    if (deepChapterReview) {
      // 若阶段6/7产生实质改动，阶段7.6可能触发一次完整复审（轻改动已支持零 LLM 快速通道）
      addStage("stage76_final_review_max", REVIEW_CALLS_PER_PASS, reviewPassTokens, false)
    }
  }

  const estimatedMaxCalls = breakdown.reduce((sum, item) => sum + item.calls, 0)
  const estimatedMaxTokens = breakdown.reduce((sum, item) => sum + item.tokens, 0)
  const resolvedLimits = resolveAdaptiveChapterBudgetLimits({
    enableL9Lift,
    l9MaxRounds,
    explicitLimits: params.limits,
  })
  const { effectiveMaxCalls, effectiveMaxTokens, cappedByBudgetLimit } = resolveCappedBudgetBounds(
    estimatedMinCalls,
    estimatedMaxCalls,
    estimatedMinTokens,
    estimatedMaxTokens,
    resolvedLimits,
  )

  return {
    estimatedMinCalls,
    estimatedMaxCalls,
    estimatedMinTokens,
    estimatedMaxTokens,
    effectiveMaxCalls,
    effectiveMaxTokens,
    cappedByBudgetLimit,
    breakdown,
  }
}

/**
 * 单章运行期 LLM 调用与 Token 硬预算追踪器。
 * 缺省构造时采用 `DEFAULT_CHAPTER_BUDGET_LIMITS`；若显式传入对象则仅按给定正上限执行。
 */
export class ChapterBudgetTracker {
  private llmCalls = 0
  private inputTokens = 0
  private outputTokens = 0
  private readonly limitCalls: number | undefined
  private readonly limitTotalTokens: number | undefined
  private tripped = false
  private trippedReason: string | undefined

  constructor(limits?: ChapterBudgetLimits) {
    const effective = limits === undefined ? DEFAULT_CHAPTER_BUDGET_LIMITS : limits
    this.limitCalls = sanitizeCap(effective.maxLlmCalls)
    this.limitTotalTokens = sanitizeCap(effective.maxTotalTokens)
    this.refreshTrippedState()
  }

  recordCall(usage?: ChapterBudgetCallUsage): void {
    this.llmCalls += 1
    this.inputTokens += resolveUsageTokens(usage?.inputTokens, usage?.fallbackInputChars)
    this.outputTokens += resolveUsageTokens(usage?.outputTokens, usage?.fallbackOutputChars)
    this.refreshTrippedState()
  }

  isExceeded(): boolean {
    this.refreshTrippedState()
    return this.tripped
  }

  /**
   * #158.1：可选抬分阶段（如阶段 5.7 Track L9）检查剩余调用预算，预留至少 `reservedCalls`
   * 给阶段 6 终稿润色与自动标题，避免 L9 循环耗尽润色保底额度。
   * 当调用上限本身 `<= reservedCalls`（如单测极小上限）时退化为 `isExceeded()`。
   */
  isExceededWithReserve(reservedCalls: number = STAGE6_RESERVED_CALLS): boolean {
    if (this.isExceeded()) return true
    const safeReserve = Math.max(0, Math.floor(reservedCalls))
    if (safeReserve <= 0 || this.limitCalls === undefined) return false
    if (this.limitCalls <= safeReserve) return false
    return this.llmCalls + safeReserve >= this.limitCalls
  }

  getRemainingCalls(): number | undefined {
    if (this.limitCalls === undefined) return undefined
    return Math.max(0, this.limitCalls - this.llmCalls)
  }

  getSummary(): ChapterBudgetSummary {
    this.refreshTrippedState()
    const totalTokens = this.inputTokens + this.outputTokens
    return {
      llmCalls: this.llmCalls,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      totalTokens,
      ...(this.limitCalls !== undefined ? { limitCalls: this.limitCalls } : {}),
      ...(this.limitTotalTokens !== undefined ? { limitTotalTokens: this.limitTotalTokens } : {}),
      tripped: this.tripped,
      ...(this.trippedReason ? { trippedReason: this.trippedReason } : {}),
    }
  }

  assertWithinBudget(stageLabel: string): void {
    if (!this.isExceeded()) return
    const reason = this.trippedReason ?? "已触发单章预算上限"
    throw new Error(`[ChapterBudgetGuard] ${stageLabel}: ${reason}`)
  }

  private refreshTrippedState(): void {
    if (this.tripped) return
    const totalTokens = this.inputTokens + this.outputTokens
    if (this.limitCalls !== undefined && this.llmCalls >= this.limitCalls) {
      this.tripped = true
      this.trippedReason = `已达单章 LLM 调用次数上限 (${this.llmCalls}/${this.limitCalls})`
      return
    }
    if (this.limitTotalTokens !== undefined && totalTokens >= this.limitTotalTokens) {
      this.tripped = true
      this.trippedReason = `已达单章 Token 预算上限 (${totalTokens}/${this.limitTotalTokens})`
    }
  }
}
