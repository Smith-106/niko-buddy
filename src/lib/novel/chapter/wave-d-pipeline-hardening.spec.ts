// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it, vi } from "vitest"
import { computeNextStatusFields } from "../pipeline/novel-session-status-validation"
import type { NovelSessionStatus } from "../novel-session-status"
import { applyHotFixParagraphPatches, parseHotFixParagraphPatches } from "./hot-fix-paragraph-patch"
import { runReviewWithCircuitBreaker } from "./deep-chapter-review-circuit-breaker"
import { resolveChapterLengthSpec } from "./deep-chapter-prompts"
import { executeStage6SpanPolish } from "./deep-chapter-stage6-polish"
import { createTrackedGenerationSession } from "./deep-chapter-finalization"
import { isStateDeltaLightCheckFinding } from "./deep-chapter-utils"
import { DEFAULT_NOVEL_CONFIG } from "@/stores/wiki-store"
import { chunkMarkdown } from "@/lib/text-chunker"
import { buildLlmRequestCacheTrace, type LlmRequestCacheTrace } from "@/lib/llm-request-trace"
import { executeCliFailoverStream, executeReasoningFallbackStream } from "@/lib/llm-stream-resilience"
import type { LlmConfig } from "@/stores/wiki-store"
import type { ContextPack } from "../context/context-engine"

const MOCK_CONTEXT_PACK: ContextPack = {
  task: "",
  chapterGoal: "",
  outline: "",
  previousChapterEnding: "",
  recentSummaries: [],
  characterStates: "",
  soulDoc: "",
  characterAuras: "",
  cognitionStates: "",
  foreshadowingStates: "",
  timeline: "",
  relatedSettings: "",
  canonRules: "",
  writingStyle: "",
  searchResults: "",
  graphSearchResults: "",
  mustAvoid: "",
  mustDo: "",
  nextChapterAdvice: "",
  revisionDirectives: "",
}

const MOCK_LLM: LlmConfig = {
  provider: "openai",
  apiKey: "sk-test",
  model: "gpt-test",
  ollamaUrl: "",
  customEndpoint: "https://example.invalid/v1",
  maxContextSize: 32000,
}

describe("Wave D pipeline hardening regressions (BZ-02..BZ-09)", () => {
  it("BZ-02: computeNextStatusFields preserves avoid_ai_summary and draft_auto_arm across lifecycle updates", () => {
    const base = {
      schema_version: 1,
      session_id: "sess-1",
      source: "chat",
      created_at: "2026-12-25T00:00:00Z",
      updated_at: "2026-12-25T00:00:00Z",
      status: "running",
      active_step_index: 0,
      current_task: { task_id: "t1", user_request: "写一章" },
      draft: { draft_status: "pending" },
      decision_gates: {
        consistency: { status: "pending", reason: "", issues: [] },
        anti_ai: { status: "pending", reason: "", issues: [] },
        quality: { status: "pending", reason: "", issues: [] },
        manual_review_required: false,
      },
      evidence_refs: [],
      avoid_ai_summary: {
        score: 92,
        label: "clean",
        issueCount: 1,
        issueTypes: ["filler"],
        updatedAt: "2026-12-25T00:00:00Z",
      },
      draft_auto_arm: {
        armed: true,
        reason: "ok",
        evaluatedAt: "2026-12-25T00:00:00Z",
      },
    } as unknown as NovelSessionStatus

    const next = computeNextStatusFields(base, {
      updated_at: "2026-12-25T01:00:00Z",
      status: "completed",
    })
    expect(next.avoid_ai_summary).toEqual(base.avoid_ai_summary)
    expect(next.draft_auto_arm).toEqual(base.draft_auto_arm)
  })

  it("BZ-03: extractBalancedJsonArray skips unclosed leading '[' and zero-based batch maps index=1 to paragraph 1", () => {
    const raw = [
      "说明：请留意 [{ 未闭合前缀",
      '[{"paragraph_index": 0, "original_excerpt": "第一句", "replacement": "改一句"},',
      ' {"paragraph_index": 1, "original_excerpt": "相同句", "replacement": "改二段"}]',
    ].join("\n")
    const parsed = parseHotFixParagraphPatches(raw)
    expect(parsed).toHaveLength(2)

    const content = "第一句，相同句。\n\n第二段，相同句。"
    const applied = applyHotFixParagraphPatches(content, parsed!)
    expect(applied.applied).toBe(true)
    expect(applied.content).toBe("改一句，相同句。\n\n第二段，改二段。")
  })

  it("BZ-05: 0-finding base review is never misclassified as failed when non-blocking 6-dim review fails", async () => {
    const res = await runReviewWithCircuitBreaker({
      content: "测试正文内容",
      chapterNumber: 5,
      projectPath: "/proj",
      contextPack: MOCK_CONTEXT_PACK,
      priorMechanicalResults: [],
      reviewOptions: {},
      signal: undefined,
      runtimeConfig: { circuitBreaker: { timeoutMs: 5000, maxBranchFailures: 1 } },
      deps: {
        reviewChapter: vi.fn(async (_p, _c, _n, opts) => {
          opts?.onSemanticReviewCompleted?.()
          return []
        }),
        runSixDimensionReview: vi.fn(async () => {
          throw new Error("six-dim transient failure")
        }),
      },
      onSemanticReviewCompleted: () => {},
      onParseError: () => {},
      mergeSixDim: (_outcome, base) => ({
        reviewResults: base,
        dimensionResults: {},
        sixDimStatus: "failed",
        sixDimCoreFailed: false,
      }),
    })
    expect(res.reviewParseFailed).not.toBe(true)
    expect(res.semanticReviewCompleted).toBe(true)
    expect(res.reviewTelemetry.breakerTripped).toBe(false)
  })

  it("BZ-07: isStateDeltaLightCheckFinding matches normal, fail-closed, and degraded settlement variants", () => {
    expect(isStateDeltaLightCheckFinding({
      severity: "error",
      type: "state_delta_light_check",
      message: "a",
      evidence: "",
      relatedMemory: "",
      suggestion: "",
    })).toBe(true)
    expect(isStateDeltaLightCheckFinding({
      severity: "error",
      type: "consistency_mechanical",
      message: "b",
      evidence: "state_delta_light_check_failed",
      relatedMemory: "",
      suggestion: "",
    })).toBe(true)
    expect(isStateDeltaLightCheckFinding({
      severity: "warning",
      type: "consistency_mechanical",
      message: "c",
      evidence: "state_delta_settlement:REPAIR:degraded",
      relatedMemory: "",
      suggestion: "",
    })).toBe(true)
    expect(isStateDeltaLightCheckFinding({
      severity: "error",
      type: "consistency_mechanical",
      message: "other",
      evidence: "timeline_gap",
      relatedMemory: "",
      suggestion: "",
    })).toBe(false)
  })

  it("BZ-08: executeReasoningFallbackStream accepts tool-call-only retry and preserves AbortError unwrapped", async () => {
    let pass = 0
    const onDone = vi.fn()
    const onError = vi.fn()
    await executeReasoningFallbackStream({
      config: MOCK_LLM,
      messages: [{ role: "user", content: "hi" }],
      callbacks: {
        onToken: () => {},
        onToolCallDelta: () => {},
        onDone,
        onError,
      },
      shouldRetry: () => true,
      runPass: async (_cfg, _msgs, cb) => {
        pass += 1
        if (pass === 1) {
          cb.onError(new Error("reasoning-only"))
        } else {
          cb.onToolCallDelta?.({ index: 0, id: "call-1", name: "lookup", arguments: "{}" })
          cb.onDone()
        }
      },
    })
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()

    // AbortError must pass through without being wrapped into a generic Error
    const abortErr = new Error("Request cancelled by user")
    abortErr.name = "AbortError"
    const onAbortErr = vi.fn()
    let pass2 = 0
    await executeReasoningFallbackStream({
      config: MOCK_LLM,
      messages: [{ role: "user", content: "hi" }],
      callbacks: { onToken: () => {}, onDone: () => {}, onError: onAbortErr },
      shouldRetry: () => true,
      runPass: async (_cfg, _msgs, cb) => {
        pass2 += 1
        if (pass2 === 1) cb.onError(new Error("reasoning-only"))
        else cb.onError(abortErr)
      },
    })
    expect(onAbortErr).toHaveBeenCalledWith(abortErr)
    expect(onAbortErr.mock.calls[0]?.[0]?.name).toBe("AbortError")
  })

  it("BZ-01: Stage 6 Track B rejects malformed or truncated JSON edit plans instead of overwriting prose", async () => {
    const draft = "雨夜的风吹过檐角，陈林握紧腰间短刀，缓步推开旧仓木门。"
    const res = await executeStage6SpanPolish({
      writingConfig: MOCK_LLM,
      outlinePrompt: "",
      contextPrompt: "",
      taskBrief: "",
      currentContent: draft,
      input: {
        projectPath: "",
        userRequest: "润色本章",
        chapterNumber: 1,
        llmConfig: MOCK_LLM,
        novelConfig: DEFAULT_NOVEL_CONFIG,
      },
      contextPack: MOCK_CONTEXT_PACK,
      callbacks: {},
      deps: {
        buildContextPack: vi.fn(async () => MOCK_CONTEXT_PACK),
        contextPackToPrompt: vi.fn(() => ""),
        reviewChapter: vi.fn(async () => []),
        streamChat: vi.fn(async (_c, _m, cb) => {
          cb.onToken('```json\n[{"original_text": "雨夜的风", "replacement_text": "截断')
          cb.onDone()
        }),
      },
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(res.rolledBack).toBe(true)
    expect(res.rolledBackReason).toContain("malformed_or_truncated_json_output")
    expect(res.content).toBe(draft)
  })

  it("BZ-09: chunkMarkdown clamps invalid non-positive/NaN options without infinite looping", () => {
    const text = "这是一段用来验证非法分块参数不会导致死循环的测试文本。".repeat(20)
    const chunks = chunkMarkdown(text, {
      targetChars: 0,
      maxChars: Number.NaN,
      minChars: -10,
      overlapChars: Number.POSITIVE_INFINITY,
    })
    expect(chunks.length).toBeGreaterThan(0)
  })

  it("SPEC-003 & STD-009: Stage 6 Track B strictly verifies preserve-lock when model strips ⟦LOCKn⟧, while allowing bracketed system prose", async () => {
    const draft = "雨夜第3次敲门响起，陈林握紧短刀守在旧仓木门后。"
    const mutated = await executeStage6SpanPolish({
      writingConfig: MOCK_LLM,
      outlinePrompt: "",
      contextPrompt: "",
      taskBrief: "",
      currentContent: draft,
      input: {
        projectPath: "",
        userRequest: "润色本章",
        chapterNumber: 1,
        llmConfig: MOCK_LLM,
        novelConfig: DEFAULT_NOVEL_CONFIG,
      },
      contextPack: MOCK_CONTEXT_PACK,
      callbacks: {},
      deps: {
        buildContextPack: vi.fn(async () => MOCK_CONTEXT_PACK),
        contextPackToPrompt: vi.fn(() => ""),
        reviewChapter: vi.fn(async () => []),
        streamChat: vi.fn(async (_c, _m, cb) => {
          // 模拟模型丢弃 ⟦LOCKn⟧ 占位符并篡改关键数字 3 -> 9
          cb.onToken("雨夜第9次敲门响起，陈林握紧短刀守在旧仓木门后。")
          cb.onDone()
        }),
      },
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(mutated.rolledBack).toBe(true)
    expect(mutated.rolledBackReason).toContain("lock_verify_failed")
    expect(mutated.content).toBe(draft)

    // STD-009：以 `[系统提示：...]` 开头的系统流/游戏异界正文不得被误判为畸形 JSON 回滚
    const systemDraft = "【旧仓库】陈林推开木门，檐角滴水声渐缓。"
    const systemPolished = "[系统提示：感知提升] 陈林推开木门，檐角滴水声渐缓。"
    const allowed = await executeStage6SpanPolish({
      writingConfig: MOCK_LLM,
      outlinePrompt: "",
      contextPrompt: "",
      taskBrief: "",
      currentContent: systemDraft,
      input: {
        projectPath: "",
        userRequest: "润色本章",
        chapterNumber: 1,
        llmConfig: MOCK_LLM,
        novelConfig: DEFAULT_NOVEL_CONFIG,
      },
      contextPack: MOCK_CONTEXT_PACK,
      callbacks: {},
      deps: {
        buildContextPack: vi.fn(async () => MOCK_CONTEXT_PACK),
        contextPackToPrompt: vi.fn(() => ""),
        reviewChapter: vi.fn(async () => []),
        streamChat: vi.fn(async (_c, _m, cb) => {
          cb.onToken(systemPolished)
          cb.onDone()
        }),
      },
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(allowed.rolledBack).toBe(false)
    expect(allowed.content).toBe(systemPolished)

    // STD-R2-001：含已知专名（林渊）的嵌入式 state-delta 围栏在加锁与 P0 专名守恒基线两端同步剥离，不因移除围栏误报 proper_noun_violation
    const draftWithDelta =
      "林渊推开旧仓库木门，檐角雨声渐缓。\n\n```state-delta\n{\"activeMentions\":[\"林渊\"],\"locationChanges\":[{\"entity\":\"林渊\",\"to\":\"旧仓库\"}]}\n```"
    const polishedClean = "林渊推开旧仓库木门，檐角滴水声渐渐停歇。"
    const deltaPolished = await executeStage6SpanPolish({
      writingConfig: MOCK_LLM,
      outlinePrompt: "",
      contextPrompt: "",
      taskBrief: "",
      currentContent: draftWithDelta,
      knownProperNouns: ["林渊"],
      input: {
        projectPath: "/tmp/proj",
        chapterNumber: 1,
        userRequest: "润色",
        llmConfig: MOCK_LLM,
        novelConfig: {} as never,
      },
      contextPack: MOCK_CONTEXT_PACK,
      callbacks: {},
      deps: {
        buildContextPack: vi.fn(async () => MOCK_CONTEXT_PACK),
        contextPackToPrompt: vi.fn(() => ""),
        reviewChapter: vi.fn(async () => []),
        streamChat: vi.fn(async (_c, _m, cb) => {
          cb.onToken(polishedClean)
          cb.onDone()
        }),
      },
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(deltaPolished.rolledBack).toBe(false)
    expect(deltaPolished.content).toBe(polishedClean)
  })

  it("SPEC-008: chunkMarkdown never splits UTF-16 surrogate pairs across hard chunk or overlap boundaries", () => {
    const unit = "𠮷🚀"
    const text = unit.repeat(120)
    const chunks = chunkMarkdown(text, {
      targetChars: 25,
      maxChars: 27,
      minChars: 5,
      overlapChars: 7,
    })
    expect(chunks.length).toBeGreaterThan(2)
    for (const chunk of chunks) {
      // 严禁任何孤立高代理项 (0xD800-0xDBFF) 或孤立低代理项 (0xDC00-0xDFFF)
      expect(chunk.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
    }
  })

  it("STD-007: createTrackedGenerationSession counts concurrent out-of-order streamChat traces without double-counting", async () => {
    let listener: ((trace: LlmRequestCacheTrace) => void) | undefined
    let resolveFirst!: () => void
    let resolveSecond!: () => void
    let callIdx = 0
    const session = createTrackedGenerationSession(
      {
        buildContextPack: vi.fn(async () => MOCK_CONTEXT_PACK),
        contextPackToPrompt: vi.fn(() => ""),
        reviewChapter: vi.fn(async () => []),
        subscribeLlmRequestTrace: (cb) => {
          listener = cb
          return () => { listener = undefined }
        },
        streamChat: vi.fn(async (cfg, _msgs, cb, _sig, overrides) => {
          const idx = ++callIdx
          if (idx === 1) {
            await new Promise<void>((resolve) => { resolveFirst = resolve })
          } else if (idx === 2) {
            await new Promise<void>((resolve) => { resolveSecond = resolve })
          } else {
            // 第 3 次调用故意不触发 subscribe trace，验证不会误消费直连调用残留 credit
            cb.onToken("fallback")
            cb.onDone()
            return
          }
          listener?.(buildLlmRequestCacheTrace({
            config: cfg,
            traceRunId: overrides?.traceRunId,
            startedAt: 1000,
            finishedAt: 1010,
            usage: { inputTokens: 100, outputTokens: 50 },
            status: "success",
          }))
          cb.onToken("ok")
          cb.onDone()
        }),
      },
      1,
    )
    const p1 = session.trackedDeps.streamChat(
      { ...MOCK_LLM, model: "model-a" },
      [{ role: "user", content: "a" }],
      { onToken: () => {}, onDone: () => {}, onError: () => {} },
    )
    const p2 = session.trackedDeps.streamChat(
      { ...MOCK_LLM, model: "model-b" },
      [{ role: "user", content: "b" }],
      { onToken: () => {}, onDone: () => {}, onError: () => {} },
    )
    // 乱序完成：先完成第 2 个，再完成第 1 个
    resolveSecond()
    await p2
    resolveFirst()
    await p1
    // STD-R2-002：无在途 trackedDeps.streamChat 期间的直连 trace 不得向信用池残留过期 credit
    listener?.(buildLlmRequestCacheTrace({
      config: { ...MOCK_LLM, model: "model-direct" },
      traceRunId: session.llmTraceRunId,
      startedAt: 2000,
      finishedAt: 2010,
      usage: { inputTokens: 50, outputTokens: 20 },
      status: "success",
    }))
    // 随后执行一次不触发 subscribe trace 的调用，必须走 finally 兜底记账而非误吃直连残留 credit
    const p3 = session.trackedDeps.streamChat(
      { ...MOCK_LLM, model: "model-fallback" },
      [{ role: "user", content: "c" }],
      { onToken: () => {}, onDone: () => {}, onError: () => {} },
    )
    await p3
    session.unsubscribeLlmTrace?.()
    expect(session.budgetTracker.getSummary().llmCalls).toBe(4)
  })

  it("STD-010: executeReasoningFallbackStream and executeCliFailoverStream skip retry/failover when signal aborts", async () => {
    const controller = new AbortController()
    let reasoningPasses = 0
    await executeReasoningFallbackStream({
      config: MOCK_LLM,
      messages: [{ role: "user", content: "hi" }],
      callbacks: { onToken: () => {}, onDone: () => {}, onError: () => {} },
      signal: controller.signal,
      shouldRetry: () => true,
      runPass: async (_c, _m, cb) => {
        reasoningPasses += 1
        controller.abort()
        cb.onError(new Error("reasoning-only"))
      },
    })
    expect(reasoningPasses).toBe(1)

    const failoverController = new AbortController()
    let failoverPasses = 0
    await executeCliFailoverStream({
      config: MOCK_LLM,
      messages: [{ role: "user", content: "hi" }],
      callbacks: { onToken: () => {}, onDone: () => {}, onError: () => {} },
      signal: failoverController.signal,
      failoverEnabled: true,
      isUnreachable: () => true,
      runStream: async (_c, _m, cb) => {
        failoverPasses += 1
        failoverController.abort()
        cb.onError(new Error("unreachable"))
      },
    })
    expect(failoverPasses).toBe(1)
  })

  it("STD-011: parseHotFixParagraphPatches parses valid patch array following bracketed non-JSON prose prefix", () => {
    const raw = '[注] 以下为局部补丁：\n[{"paragraph_index": 1, "original_excerpt": "旧句", "replacement": "新句"}]'
    const parsed = parseHotFixParagraphPatches(raw)
    expect(parsed).toEqual([
      { paragraph_index: 1, original_excerpt: "旧句", replacement: "新句" },
    ])
  })
})
