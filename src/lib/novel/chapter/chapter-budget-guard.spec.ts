// SPDX-License-Identifier: GPL-3.0-only

import { describe, expect, it } from "vitest"
import {
  ChapterBudgetTracker,
  DEFAULT_CHAPTER_BUDGET_LIMITS,
  STAGE6_RESERVED_CALLS,
  estimateChapterGenerationBudget,
  resolveAdaptiveChapterBudgetLimits,
} from "./chapter-budget-guard"

describe("estimateChapterGenerationBudget", () => {
  it("默认参数返回确定性调用/Token 区间且分阶段之和等于最大估计", () => {
    const first = estimateChapterGenerationBudget()
    const second = estimateChapterGenerationBudget({})
    expect(first).toEqual(second)
    expect(first.estimatedMinCalls).toBeGreaterThanOrEqual(2)
    expect(first.estimatedMaxCalls).toBeGreaterThan(first.estimatedMinCalls)
    expect(first.estimatedMinTokens).toBeGreaterThan(0)
    expect(first.estimatedMaxTokens).toBeGreaterThan(first.estimatedMinTokens)
    expect(first.breakdown.reduce((sum, s) => sum + s.calls, 0)).toBe(first.estimatedMaxCalls)
    expect(first.breakdown.reduce((sum, s) => sum + s.tokens, 0)).toBe(first.estimatedMaxTokens)
    expect(first.breakdown.map((s) => s.stage)).toContain("task_brief")
    expect(first.breakdown.map((s) => s.stage)).toContain("draft")
    expect(first.breakdown.map((s) => s.stage)).toContain("stage4_review")
  })

  it("关闭 deepChapterReview 与 Stage6 后仅保留核心生成阶段且显著降本", () => {
    const full = estimateChapterGenerationBudget({
      targetWords: 3000,
      deepChapterReview: true,
      maxRetries: 3,
      enableStage6Polish: true,
    })
    const minimal = estimateChapterGenerationBudget({
      targetWords: 3000,
      deepChapterReview: false,
      maxRetries: 3,
      enableStage6Polish: false,
    })
    expect(minimal.estimatedMinCalls).toBe(2)
    expect(minimal.estimatedMaxCalls).toBe(2)
    expect(minimal.estimatedMinTokens).toBe(minimal.estimatedMaxTokens)
    expect(minimal.estimatedMaxTokens).toBeLessThan(full.estimatedMinTokens)
    expect(minimal.breakdown.map((s) => s.stage)).toEqual(["task_brief", "draft"])
  })

  it("启用 L9 自动抬分、增大目标字数/上下文/返修次数时预算单调上升", () => {
    const base = estimateChapterGenerationBudget({
      targetWords: 2000,
      deepChapterReview: true,
      maxRetries: 1,
      enableStage6Polish: true,
      enableL9Lift: false,
      contextChars: 4000,
    })
    const moreRetries = estimateChapterGenerationBudget({
      targetWords: 2000,
      deepChapterReview: true,
      maxRetries: 3,
      enableStage6Polish: true,
      enableL9Lift: false,
      contextChars: 4000,
    })
    const withL9 = estimateChapterGenerationBudget({
      targetWords: 2000,
      deepChapterReview: true,
      maxRetries: 3,
      enableStage6Polish: true,
      enableL9Lift: true,
      l9MaxRounds: 4,
      contextChars: 4000,
    })
    const largerChapter = estimateChapterGenerationBudget({
      targetWords: 6000,
      deepChapterReview: true,
      maxRetries: 3,
      enableStage6Polish: true,
      enableL9Lift: true,
      l9MaxRounds: 4,
      contextChars: 20_000,
    })

    expect(moreRetries.estimatedMinCalls).toBe(base.estimatedMinCalls)
    expect(moreRetries.estimatedMaxCalls).toBeGreaterThan(base.estimatedMaxCalls)
    expect(withL9.estimatedMaxCalls).toBeGreaterThan(moreRetries.estimatedMaxCalls)
    expect(withL9.breakdown.some((s) => s.stage === "stage57_l9_lift_max")).toBe(true)
    expect(largerChapter.estimatedMinTokens).toBeGreaterThan(withL9.estimatedMinTokens)
    expect(largerChapter.estimatedMaxTokens).toBeGreaterThan(withL9.estimatedMaxTokens)
  })

  it("对异常 NaN/负数/越界输入做安全夹紧", () => {
    const clamped = estimateChapterGenerationBudget({
      targetWords: Number.NaN,
      maxRetries: -5,
      l9MaxRounds: 99,
      enableL9Lift: true,
      contextChars: -100,
    })
    expect(clamped.estimatedMinCalls).toBeGreaterThanOrEqual(2)
    expect(Number.isFinite(clamped.estimatedMaxTokens)).toBe(true)
    expect(clamped.breakdown.some((s) => s.stage === "stage5_repair_max")).toBe(false)
  })

  it("AI-P1-7: contextTokens=0 走自动默认回退，正数直用且有效上限对齐 DEFAULT_CHAPTER_BUDGET_LIMITS", () => {
    const autoDefault = estimateChapterGenerationBudget()
    const autoZero = estimateChapterGenerationBudget({ contextTokens: 0 })
    expect(autoZero).toEqual(autoDefault)

    const byTokens = estimateChapterGenerationBudget({ contextTokens: 12_000 })
    const byChars = estimateChapterGenerationBudget({ contextChars: 12_000 })
    expect(byTokens.estimatedMinTokens).toBeGreaterThan(byChars.estimatedMinTokens)
    expect(byTokens.estimatedMaxTokens).toBeGreaterThan(byChars.estimatedMaxTokens)

    const heavy = estimateChapterGenerationBudget({
      targetWords: 5000,
      deepChapterReview: true,
      maxRetries: 3,
      enableStage6Polish: true,
      enableL9Lift: true,
      l9MaxRounds: 4,
      contextTokens: 20_000,
    })
    const expectedL9Limits = resolveAdaptiveChapterBudgetLimits({ enableL9Lift: true, l9MaxRounds: 4 })
    expect(expectedL9Limits.maxLlmCalls).toBe(DEFAULT_CHAPTER_BUDGET_LIMITS.maxLlmCalls + 40)
    expect(heavy.estimatedMaxCalls).toBeGreaterThan(expectedL9Limits.maxLlmCalls!)
    expect(heavy.effectiveMaxCalls).toBe(expectedL9Limits.maxLlmCalls)
    expect(heavy.effectiveMaxTokens).toBeLessThanOrEqual(expectedL9Limits.maxTotalTokens!)
    expect(heavy.cappedByBudgetLimit).toBe(true)

    const nonL9Heavy = estimateChapterGenerationBudget({
      targetWords: 5000,
      deepChapterReview: true,
      maxRetries: 3,
      enableStage6Polish: true,
      enableL9Lift: false,
      contextTokens: 20_000,
    })
    expect(nonL9Heavy.effectiveMaxCalls).toBe(DEFAULT_CHAPTER_BUDGET_LIMITS.maxLlmCalls)
    expect(nonL9Heavy.effectiveMaxTokens).toBeLessThanOrEqual(DEFAULT_CHAPTER_BUDGET_LIMITS.maxTotalTokens)
  })

  it("#158.1: resolveAdaptiveChapterBudgetLimits 随 L9 轮次动态扩容且尊重显式覆盖，isExceededWithReserve 保留阶段6调用额度", () => {
    expect(resolveAdaptiveChapterBudgetLimits({ enableL9Lift: false })).toEqual(DEFAULT_CHAPTER_BUDGET_LIMITS)
    expect(resolveAdaptiveChapterBudgetLimits({ enableL9Lift: true, l9MaxRounds: 3 })).toEqual({
      maxLlmCalls: 58,
      maxTotalTokens: 580_000,
    })
    expect(resolveAdaptiveChapterBudgetLimits({ enableL9Lift: true, l9MaxRounds: 3, explicitLimits: { maxLlmCalls: 12 } })).toEqual({
      maxLlmCalls: 12,
    })

    const tracker = new ChapterBudgetTracker({ maxLlmCalls: 10 })
    for (let i = 0; i < 7; i += 1) tracker.recordCall({ inputTokens: 100, outputTokens: 50 })
    expect(tracker.isExceeded()).toBe(false)
    expect(tracker.isExceededWithReserve(STAGE6_RESERVED_CALLS)).toBe(false)
    expect(tracker.getRemainingCalls()).toBe(3)

    tracker.recordCall({ inputTokens: 100, outputTokens: 50 })
    expect(tracker.isExceeded()).toBe(false)
    expect(tracker.isExceededWithReserve(STAGE6_RESERVED_CALLS)).toBe(true)
    expect(tracker.getRemainingCalls()).toBe(2)
  })
})

describe("ChapterBudgetTracker", () => {
  it("无参构造采用 DEFAULT_CHAPTER_BUDGET_LIMITS 并累计精确 usage", () => {
    const tracker = new ChapterBudgetTracker()
    expect(tracker.isExceeded()).toBe(false)
    tracker.recordCall({ inputTokens: 1200, outputTokens: 800 })
    tracker.recordCall({ inputTokens: 500, outputTokens: 300 })

    expect(tracker.isExceeded()).toBe(false)
    expect(tracker.getSummary()).toEqual({
      llmCalls: 2,
      inputTokens: 1700,
      outputTokens: 1100,
      totalTokens: 2800,
      limitCalls: DEFAULT_CHAPTER_BUDGET_LIMITS.maxLlmCalls,
      limitTotalTokens: DEFAULT_CHAPTER_BUDGET_LIMITS.maxTotalTokens,
      tripped: false,
    })
    expect(() => tracker.assertWithinBudget("stage5")).not.toThrow()
  })

  it("provider 省略 onUsage 或返回非有限值时回退保守 char/2 估算", () => {
    const tracker = new ChapterBudgetTracker({ maxTotalTokens: 1000 })
    tracker.recordCall({
      inputTokens: undefined,
      outputTokens: Number.NaN,
      fallbackInputChars: 501,
      fallbackOutputChars: 300,
    })
    const summary = tracker.getSummary()
    expect(summary.llmCalls).toBe(1)
    expect(summary.inputTokens).toBe(251)
    expect(summary.outputTokens).toBe(150)
    expect(summary.totalTokens).toBe(401)
    expect(summary.tripped).toBe(false)
  })

  it("触达 maxLlmCalls 上限时触发熔断并令 assertWithinBudget 抛错", () => {
    const tracker = new ChapterBudgetTracker({ maxLlmCalls: 2 })
    tracker.recordCall({ inputTokens: 100, outputTokens: 50 })
    expect(tracker.isExceeded()).toBe(false)

    tracker.recordCall({ inputTokens: 100, outputTokens: 50 })
    expect(tracker.isExceeded()).toBe(true)
    const summary = tracker.getSummary()
    expect(summary.tripped).toBe(true)
    expect(summary.trippedReason).toContain("2/2")
    expect(summary.limitCalls).toBe(2)
    expect(summary.limitTotalTokens).toBeUndefined()
    expect(() => tracker.assertWithinBudget("stage6_polish")).toThrow(/stage6_polish/)
  })

  it("触达 maxTotalTokens 上限时触发熔断并保留首次熔断原因", () => {
    const tracker = new ChapterBudgetTracker({ maxLlmCalls: 10, maxTotalTokens: 1000 })
    tracker.recordCall({ inputTokens: 600, outputTokens: 450 })
    expect(tracker.isExceeded()).toBe(true)
    const summary = tracker.getSummary()
    expect(summary.tripped).toBe(true)
    expect(summary.trippedReason).toContain("1050/1000")
    expect(() => tracker.assertWithinBudget("stage5_repair")).toThrow(/1050\/1000/)
  })

  it("显式传入空对象 {} 时仅统计用量不强行熔断", () => {
    const tracker = new ChapterBudgetTracker({})
    for (let i = 0; i < 40; i += 1) {
      tracker.recordCall({ inputTokens: 10_000, outputTokens: 10_000 })
    }
    expect(tracker.isExceeded()).toBe(false)
    expect(tracker.getSummary().tripped).toBe(false)
    expect(tracker.getSummary().llmCalls).toBe(40)
    expect(tracker.getSummary().totalTokens).toBe(800_000)
  })
})
