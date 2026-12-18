import { describe, expect, it } from "vitest"
import {
  PROMPT_CACHE_TTL_1H_MS,
  PROMPT_CACHE_TTL_5M_MS,
  type LlmRequestCacheTrace,
} from "./llm-request-trace"
import { summarizeCacheByWorkspace } from "./llm-cache-workspace-diagnostics"

function mkTrace(overrides: Partial<LlmRequestCacheTrace> = {}): LlmRequestCacheTrace {
  return {
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    apiMode: "anthropic_messages",
    prefixFingerprint: "a".repeat(64),
    startedAt: 1_000,
    finishedAt: 2_000,
    durationMs: 1_000,
    status: "success",
    ...overrides,
  }
}

describe("summarizeCacheByWorkspace", () => {
  it("空输入返回 no_data 且无 NaN", () => {
    const summary = summarizeCacheByWorkspace([])
    expect(summary.byWorkspace).toEqual({})
    expect(summary.overall.cacheHitRate).toBe(0)
    expect(summary.overall.cacheWriteWasteRate).toBe(0)
    expect(summary.overall.health).toEqual({
      hitRate: "no_data",
      writeWaste: "no_data",
      drift: "no_data",
      overall: "no_data",
    })
  })

  it("剔除 cold_start 计算 cacheHitRate，并统计 TTL 内后续命中判定 cacheWriteWasteRate", () => {
    const traces: LlmRequestCacheTrace[] = [
      mkTrace({
        workspaceRole: "main_control",
        poolId: "pool_a",
        promptCacheKey: "niko:main_control:1111111111111111",
        startedAt: 1_000,
        finishedAt: 2_000,
        inputTokens: 10_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 8_000,
        cacheHit: false,
        prefixDriftReason: "cold_start",
        effectiveTtlMs: PROMPT_CACHE_TTL_1H_MS,
      }),
      mkTrace({
        workspaceRole: "main_control",
        poolId: "pool_a",
        promptCacheKey: "niko:main_control:1111111111111111",
        startedAt: 10_000,
        finishedAt: 11_000,
        inputTokens: 10_000,
        cacheReadTokens: 9_000,
        cacheWriteTokens: 1_000,
        cacheHit: true,
        effectiveTtlMs: PROMPT_CACHE_TTL_1H_MS,
      }),
    ]

    const summary = summarizeCacheByWorkspace(traces)
    const mc = summary.byWorkspace.main_control!
    expect(mc.poolId).toBe("pool_a")
    expect(mc.coldStarts).toBe(1)
    expect(mc.inputTokens).toBe(10_000)
    expect(mc.cacheReadTokens).toBe(9_000)
    expect(mc.cacheHitRate).toBeCloseTo(90, 4)
    // 第一条 8000 写被第二条在 TTL 内命中；第二条 1000 写之后无后续命中 → 浪费 1000 / 9000 = 11.11% ≤ 15%
    expect(mc.wastedCacheWriteTokens).toBe(1_000)
    expect(mc.cacheWriteWasteRate).toBeCloseTo((1_000 / 9_000) * 100, 4)
    expect(mc.health).toEqual({
      hitRate: "healthy",
      writeWaste: "healthy",
      drift: "healthy",
      overall: "healthy",
    })
  })

  it("未在 TTL 内命中的写入计为 100% 浪费并触发 critical，dynamic_leak/tools_changed 立即 critical", () => {
    const traces: LlmRequestCacheTrace[] = [
      mkTrace({
        workspaceRole: "review",
        poolId: "pool_b",
        promptCacheKey: "niko:review_6dim:ch1:2222222222222222",
        startedAt: 1_000,
        finishedAt: 2_000,
        inputTokens: 10_000,
        cacheReadTokens: 6_000,
        cacheWriteTokens: 4_000,
        cacheHit: true,
        effectiveTtlMs: PROMPT_CACHE_TTL_5M_MS,
      }),
      mkTrace({
        workspaceRole: "review",
        poolId: "pool_b",
        promptCacheKey: "niko:review_6dim:ch1:2222222222222222",
        startedAt: 2_000 + PROMPT_CACHE_TTL_5M_MS + 10_000,
        finishedAt: 2_000 + PROMPT_CACHE_TTL_5M_MS + 11_000,
        inputTokens: 10_000,
        cacheReadTokens: 0,
        cacheHit: false,
        prefixDriftReason: "dynamic_leak",
        effectiveTtlMs: PROMPT_CACHE_TTL_5M_MS,
      }),
    ]

    const summary = summarizeCacheByWorkspace(traces)
    const rev = summary.byWorkspace.review!
    expect(rev.poolId).toBe("pool_b")
    expect(rev.cacheHitRate).toBeCloseTo(30, 4)
    expect(rev.cacheWriteWasteRate).toBeCloseTo(100, 4)
    expect(rev.driftCounts.dynamic_leak).toBe(1)
    expect(rev.health).toEqual({
      hitRate: "critical",
      writeWaste: "critical",
      drift: "critical",
      overall: "critical",
    })
  })

  it("warn 区间判定：命中率 55-79%、单次 compaction_reset 为 warn；无 workspaceRole 归入 unattributed", () => {
    const traces: LlmRequestCacheTrace[] = [
      mkTrace({
        startedAt: 1_000,
        finishedAt: 2_000,
        inputTokens: 10_000,
        cacheReadTokens: 7_000,
        cacheHit: true,
      }),
      mkTrace({
        startedAt: 5_000,
        finishedAt: 6_000,
        inputTokens: 1_000,
        cacheReadTokens: 0,
        cacheHit: false,
        prefixDriftReason: "compaction_reset",
      }),
    ]

    const summary = summarizeCacheByWorkspace(traces)
    const bucket = summary.byWorkspace.unattributed!
    expect(bucket.poolId).toBeUndefined()
    expect(bucket.cacheHitRate).toBeCloseTo((7_000 / 11_000) * 100, 4)
    expect(bucket.health.hitRate).toBe("warn")
    expect(bucket.health.writeWaste).toBe("no_data")
    expect(bucket.health.drift).toBe("warn")
    expect(bucket.health.overall).toBe("warn")
    expect(summary.poolBCrossModel).toEqual({ detected: false, models: [], rolesByModel: {} })
  })

  it("热池 B 跨模型分裂检测：写作与审校使用不同模型时标记 detected=true 并列出模型与角色映射", () => {
    const traces: LlmRequestCacheTrace[] = [
      mkTrace({
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        workspaceRole: "writing",
        poolId: "pool_b",
        startedAt: 1_000,
        finishedAt: 2_000,
      }),
      mkTrace({
        provider: "openai",
        model: "gpt-4o",
        workspaceRole: "review",
        poolId: "pool_b",
        startedAt: 3_000,
        finishedAt: 4_000,
      }),
      // pool_a 不同模型不应干扰热池 B 跨模型判断
      mkTrace({
        provider: "google",
        model: "gemini-2.5-pro",
        workspaceRole: "main_control",
        poolId: "pool_a",
        startedAt: 5_000,
        finishedAt: 6_000,
      }),
    ]
    const summary = summarizeCacheByWorkspace(traces)
    expect(summary.poolBCrossModel.detected).toBe(true)
    expect(summary.poolBCrossModel.models).toEqual(["anthropic/claude-sonnet-4-5", "openai/gpt-4o"])
    expect(summary.poolBCrossModel.rolesByModel).toEqual({
      "anthropic/claude-sonnet-4-5": ["writing"],
      "openai/gpt-4o": ["review"],
    })
  })

  it("覆盖写浪费 warn、tools_changed/双次异常漂移 critical、无指纹桶匹配、savedTokens 回退及热池 B 空白模型/同模多角色排序", () => {
    // 1) writeWaste warn (25% 在 (15%, 35%])、无 prefixFingerprint 走兜底桶比较、savedTokens 回退
    const warnTraces: LlmRequestCacheTrace[] = [
      mkTrace({
        workspaceRole: "custom_role",
        poolId: "pool_b",
        prefixFingerprint: undefined,
        startedAt: 1_000,
        finishedAt: 2_000,
        inputTokens: 4_000,
        cacheWriteTokens: 3_000,
        cacheHit: false,
      }),
      mkTrace({
        workspaceRole: "custom_role",
        poolId: "pool_b",
        prefixFingerprint: undefined,
        startedAt: 5_000,
        finishedAt: 6_000,
        inputTokens: 4_000,
        savedTokens: 3_600,
        cacheWriteTokens: 1_000,
        cacheHit: true,
      }),
      // 无 prefixDriftReason 且无 cacheHit 的样本 + 空模型（应跳过 poolBCrossModel）
      mkTrace({
        workspaceRole: "custom_role",
        poolId: "pool_b",
        model: "   ",
        prefixFingerprint: undefined,
        startedAt: 7_000,
        finishedAt: 8_000,
      }),
    ]
    const warnSum = summarizeCacheByWorkspace(warnTraces)
    const custom = warnSum.byWorkspace.custom_role!
    expect(custom.poolId).toBe("pool_b")
    expect(custom.cacheReadTokens).toBe(3_600)
    expect(custom.cacheWriteWasteRate).toBeCloseTo(25, 4)
    expect(custom.health.writeWaste).toBe("warn")

    // 2) tools_changed 立即 critical、2 次 compaction_reset 触发 critical、同模型多角色去重排序与无 workspaceRole 归 unattributed
    const driftTraces: LlmRequestCacheTrace[] = [
      mkTrace({
        workspaceRole: "writing",
        startedAt: 1_000,
        finishedAt: 2_000,
        cacheHit: false,
        prefixDriftReason: "tools_changed",
      }),
      mkTrace({
        workspaceRole: "revise",
        startedAt: 3_000,
        finishedAt: 4_000,
        cacheHit: false,
        prefixDriftReason: "compaction_reset",
      }),
      mkTrace({
        workspaceRole: "revise",
        startedAt: 5_000,
        finishedAt: 6_000,
        cacheHit: false,
        prefixDriftReason: "compaction_reset",
      }),
      mkTrace({
        workspaceRole: "   ",
        poolId: "pool_b",
        startedAt: 7_000,
        finishedAt: 8_000,
      }),
    ]
    const driftSum = summarizeCacheByWorkspace(driftTraces)
    expect(driftSum.byWorkspace.writing!.health.drift).toBe("critical")
    expect(driftSum.byWorkspace.revise!.health.drift).toBe("critical")
    expect(driftSum.poolBCrossModel.detected).toBe(false)
    expect(driftSum.poolBCrossModel.rolesByModel["anthropic/claude-sonnet-4-5"]).toEqual([
      "revise",
      "unattributed",
      "writing",
    ])
  })
})
