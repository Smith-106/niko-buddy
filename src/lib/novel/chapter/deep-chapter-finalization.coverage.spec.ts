// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import { useWikiStore } from "@/stores/wiki-store"
import type { LlmConfig } from "@/types/app-config"
import type { ContextPack } from "../context/context-engine"
import type { DeepChapterDecisionGates, DeepChapterGenerationDeps } from "./deep-chapter-types"
import type { StateDelta, LightIssue } from "../review/state-delta-light-check"
import type { RunStage76Params } from "./deep-chapter-finalization"

const {
  runFullReviewWithSixDimMock,
  loadProjectChaptersForFactCheckMock,
  runNumericFactCheckMock,
  updateNovelSessionStatusMock,
  loadCharacterStatesMock,
  runStateDeltaLightCheckOnDraftMock,
  traceBuildThrowFlag,
} = vi.hoisted(() => ({
  runFullReviewWithSixDimMock: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  loadProjectChaptersForFactCheckMock: vi.fn<(...args: unknown[]) => Promise<Array<{ chapter: number; text: string }>>>(async () => []),
  runNumericFactCheckMock: vi.fn<(...args: unknown[]) => Array<{ message: string }>>(() => []),
  updateNovelSessionStatusMock: vi.fn<(...args: unknown[]) => Promise<undefined>>(async () => undefined),
  loadCharacterStatesMock: vi.fn<(...args: unknown[]) => Promise<{ characters: [] }>>(async () => ({ characters: [] })),
  runStateDeltaLightCheckOnDraftMock: vi.fn<(...args: unknown[]) => {
    delta: StateDelta
    issues: LightIssue[]
    reviewResults: Array<{ severity: string; type: string; message: string; evidence?: string }>
    source: "structured" | "heuristic" | "empty"
  }>(),
  traceBuildThrowFlag: { active: false },
}))

vi.mock("@/lib/llm-request-trace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-request-trace")>()
  return {
    ...actual,
    buildLlmRequestCacheTrace: (...args: Parameters<typeof actual.buildLlmRequestCacheTrace>) => {
      if (traceBuildThrowFlag.active) {
        traceBuildThrowFlag.active = false
        throw new Error("record boom")
      }
      return actual.buildLlmRequestCacheTrace(...args)
    },
  }
})

vi.mock("./deep-chapter-review", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./deep-chapter-review")>()),
  runFullReviewWithSixDim: (...args: unknown[]) => runFullReviewWithSixDimMock(...args),
}))

vi.mock("../review/fact-check-preflight", () => ({
  loadProjectChaptersForFactCheck: (...args: unknown[]) => loadProjectChaptersForFactCheckMock(...args),
}))

vi.mock("../canon/numeric-fact-checker", () => ({
  runNumericFactCheck: (...args: unknown[]) => runNumericFactCheckMock(...args),
}))

vi.mock("../novel-session-status", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../novel-session-status")>()),
  updateNovelSessionStatus: (...args: unknown[]) => updateNovelSessionStatusMock(...args),
}))

vi.mock("../character/character-state", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../character/character-state")>()),
  loadCharacterStates: (...args: unknown[]) => loadCharacterStatesMock(...args),
}))

vi.mock("../review/state-delta-light-check", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../review/state-delta-light-check")>()),
  runStateDeltaLightCheckOnDraft: (...args: unknown[]) => runStateDeltaLightCheckOnDraftMock(...args),
}))

const {
  createLlmTraceRunId,
  createTrackedGenerationSession,
  runPostDeliveryAudits,
  runPostDraftStateDeltaLightCheck,
  runStage76FinalConsistencyReview,
} = await import("./deep-chapter-finalization")

const LLM: LlmConfig = {
  provider: "anthropic",
  apiKey: "k",
  model: "claude-test",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 200_000,
}

function makeDeps(overrides: Partial<DeepChapterGenerationDeps> = {}): DeepChapterGenerationDeps {
  return {
    buildContextPack: vi.fn() as unknown as DeepChapterGenerationDeps["buildContextPack"],
    contextPackToPrompt: vi.fn(() => "") as unknown as DeepChapterGenerationDeps["contextPackToPrompt"],
    reviewChapter: vi.fn() as unknown as DeepChapterGenerationDeps["reviewChapter"],
    streamChat: vi.fn(async () => undefined),
    ...overrides,
  }
}

function makePassGates(): DeepChapterDecisionGates {
  const gate = {
    status: "passed" as const,
    verdict: "pass" as const,
    findings: [],
    repair_suggestions: [],
    retry_count: 0,
  }
  return { consistency: gate, anti_ai: gate, quality: gate, overall: "pass" }
}

const EMPTY_DELTA = { chapter: 1, updates: [] } as unknown as StateDelta

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  runFullReviewWithSixDimMock.mockReset()
  loadProjectChaptersForFactCheckMock.mockReset()
  loadProjectChaptersForFactCheckMock.mockResolvedValue([])
  runNumericFactCheckMock.mockReset()
  runNumericFactCheckMock.mockReturnValue([])
  updateNovelSessionStatusMock.mockReset()
  updateNovelSessionStatusMock.mockResolvedValue(undefined)
  loadCharacterStatesMock.mockReset()
  loadCharacterStatesMock.mockResolvedValue({ characters: [] })
  runStateDeltaLightCheckOnDraftMock.mockReset()
  traceBuildThrowFlag.active = false
})

describe("deep-chapter-finalization coverage", () => {
  it("createLlmTraceRunId falls back without crypto.randomUUID and supports omitted chapterNumber", () => {
    vi.stubGlobal("crypto", undefined)
    const id = createLlmTraceRunId()
    expect(id).toMatch(/^deep-ch\?-\d+-[a-z0-9]+-[a-z0-9]+$/)
  })

  it("createTrackedGenerationSession covers subscribe non-function/throw, non-finite usage, custom traceRunId, record throw, and streamChat errors", async () => {
    const nonFnSub = createTrackedGenerationSession(
      makeDeps({
        subscribeLlmRequestTrace: (() => undefined) as unknown as DeepChapterGenerationDeps["subscribeLlmRequestTrace"],
      }),
      2,
    )
    expect(nonFnSub.unsubscribeLlmTrace).toBeUndefined()

    const throwingSub = createTrackedGenerationSession(
      makeDeps({
        subscribeLlmRequestTrace: () => {
          throw new Error("subscribe crash")
        },
      }),
      2,
    )
    expect(throwingSub.unsubscribeLlmTrace).toBeUndefined()

    const receivedOverrides: Array<string | undefined> = []
    const session = createTrackedGenerationSession(
      makeDeps({
        streamChat: async (_cfg, _msgs, cb, _sig, overrides) => {
          receivedOverrides.push(overrides?.traceRunId)
          expect(cb.onReasoningToken).toBeUndefined()
          cb.onUsage?.({
            input: -1,
            output: Number.NaN,
            cachedInput: -5,
            cacheWriteInput: 7,
          })
        },
      }),
      3,
    )
    await session.trackedDeps.streamChat(
      LLM,
      [],
      { onToken: () => undefined, onDone: () => undefined, onError: () => undefined },
      undefined,
      { traceRunId: "custom-trace-run" },
    )
    expect(receivedOverrides).toEqual(["custom-trace-run"])
    expect(session.collectRunLlmCacheTelemetry()?.totalRequests).toBe(1)

    traceBuildThrowFlag.active = true
    await session.trackedDeps.streamChat(
      LLM,
      [],
      { onToken: () => undefined, onDone: () => undefined, onError: () => undefined },
    )

    const cancelSession = createTrackedGenerationSession(
      makeDeps({
        streamChat: async (_cfg, _msgs, cb) => {
          cb.onUsage?.({ input: 5, output: 2 })
          throw new Error("request cancelled by user")
        },
      }),
      4,
    )
    await expect(
      cancelSession.trackedDeps.streamChat(
        LLM,
        [],
        { onToken: () => undefined, onDone: () => undefined, onError: () => undefined },
      ),
    ).rejects.toThrow("request cancelled")

    const errSession = createTrackedGenerationSession(
      makeDeps({
        streamChat: async () => {
          throw new Error("network failure")
        },
      }),
      5,
    )
    await expect(
      errSession.trackedDeps.streamChat(
        LLM,
        [],
        { onToken: () => undefined, onDone: () => undefined, onError: () => undefined },
      ),
    ).rejects.toThrow("network failure")

    const rawThrowSession = createTrackedGenerationSession(
      makeDeps({
        streamChat: async () => {
          throw "non-error-throw"
        },
      }),
      6,
    )
    await expect(
      rawThrowSession.trackedDeps.streamChat(
        LLM,
        [],
        { onToken: () => undefined, onDone: () => undefined, onError: () => undefined },
      ),
    ).rejects.toBe("non-error-throw")
  })

  it("runStage76FinalConsistencyReview covers revised checkpoint without semanticReviewCompleted, undefined reviewResults, and empty dimensionResults", async () => {
    runFullReviewWithSixDimMock.mockResolvedValueOnce({
      reviewParseFailed: false,
      semanticReviewCompleted: false,
      reviewResults: undefined,
      dimensionResults: {},
    })
    const onCheckpoint = vi.fn()
    const thinking: string[] = []
    const novelConfig = { ...useWikiStore.getState().novelConfig, deepChapterReview: true }

    const res = await runStage76FinalConsistencyReview({
      input: {
        projectPath: "/proj",
        userRequest: "写第1章",
        chapterNumber: 1,
        llmConfig: LLM,
        novelConfig,
      },
      novelConfig,
      trackedDeps: makeDeps(),
      callbacks: {
        onCheckpoint,
        onThinking: (t) => thinking.push(t),
      },
      signal: undefined,
      contextPack: {} as ContextPack,
      effectiveGenre: undefined,
      llmTraceRunId: "trace-1",
      taskBrief: "任务书",
      draftContent: "初稿",
      stage45: {
        currentContent: "修订后正文",
        reviewResults: [],
        revised: true,
        decisionGates: makePassGates(),
        retryCount: 1,
        manualHandoff: false,
        manualReviewRequired: false,
        dimensionResults: undefined,
        semanticallyReviewedContent: "更早的已审正文",
      },
      mergedReviewResults: [],
      thrilSoftGateReviewResults: [],
      deliveredContent: "润色后终稿",
      partialReason: null,
      recheckStateDelta: async () => [],
    })

    expect(res.deliveredContent).toBe("润色后终稿")
    expect(res.finalSemanticallyReviewedContent).toBeUndefined()
    expect(onCheckpoint).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "after_revision",
        currentContent: "润色后终稿",
        revisionReviewPending: false,
      }),
    )
    expect(thinking.some((t) => t.includes("未完成全量语义审查回调"))).toBe(true)
  })

  it("runPostDeliveryAudits covers omitted chapterNumber fallback, zero numeric findings, and loader rejection catch", async () => {
    loadProjectChaptersForFactCheckMock.mockResolvedValueOnce([{ chapter: 2, text: "已有章节" }])
    runNumericFactCheckMock.mockReturnValueOnce([])
    const thinking: string[] = []
    await runPostDeliveryAudits("/proj", undefined, "新章节内容。", {
      onThinking: (t) => thinking.push(t),
    })
    expect(runNumericFactCheckMock).toHaveBeenCalledWith([
      { chapter: 2, text: "已有章节" },
      { chapter: 3, text: "新章节内容。" },
    ])
    expect(thinking.some((t) => t.includes("数值一致性检查"))).toBe(false)

    loadProjectChaptersForFactCheckMock.mockRejectedValueOnce(new Error("read chapters failed"))
    await expect(runPostDeliveryAudits("/proj", 1, "正文", {})).resolves.toBeUndefined()
  })

  it("runPostDraftStateDeltaLightCheck covers heuristic clean/warn REPAIR without redundant re-run and empty source silent return", async () => {
    const warnIssue = { code: "minor_drift", severity: "warn", message: "minor drift" } as unknown as LightIssue
    const novelConfig = { ...useWikiStore.getState().novelConfig, stateDeltaLightCheckEnabled: true }

    // 1. 纯启发式零异常：不空跑第二次、不误报 degraded 告警
    runStateDeltaLightCheckOnDraftMock.mockReset()
    runStateDeltaLightCheckOnDraftMock.mockReturnValueOnce({
      delta: EMPTY_DELTA,
      issues: [],
      reviewResults: [],
      source: "heuristic",
    })
    const cleanThinking: string[] = []
    const cleanResults = await runPostDraftStateDeltaLightCheck("/proj", "正常正文", 1, novelConfig, {
      onThinking: (t) => cleanThinking.push(t),
    })
    expect(runStateDeltaLightCheckOnDraftMock).toHaveBeenCalledTimes(1)
    expect(cleanResults).toEqual([])
    expect(cleanThinking.some((t) => t.includes("启发式零异常"))).toBe(true)

    // 2. 纯启发式有 warn 告警：不空跑第二次，诚实标记 degraded 并注入可见告警
    runStateDeltaLightCheckOnDraftMock.mockReset()
    runStateDeltaLightCheckOnDraftMock.mockReturnValueOnce({
      delta: EMPTY_DELTA,
      issues: [warnIssue],
      reviewResults: [],
      source: "heuristic",
    })
    const warnThinking: string[] = []
    const warnResults = await runPostDraftStateDeltaLightCheck("/proj", "疑似异常正文", 2, novelConfig, {
      onThinking: (t) => warnThinking.push(t),
    })
    expect(runStateDeltaLightCheckOnDraftMock).toHaveBeenCalledTimes(1)
    expect(warnThinking.some((t) => t.includes("degraded"))).toBe(true)
    expect(warnResults.some((r) => r.continuityMeta?.subtype === "state_delta_settlement_degraded")).toBe(true)

    // 3. 空正文跳过
    runStateDeltaLightCheckOnDraftMock.mockReset()
    runStateDeltaLightCheckOnDraftMock.mockReturnValueOnce({
      delta: EMPTY_DELTA,
      issues: [],
      reviewResults: [],
      source: "empty",
    })
    const silentThinking: string[] = []
    await runPostDraftStateDeltaLightCheck("/proj", "", 1, novelConfig, {
      onThinking: (t) => silentThinking.push(t),
    })
    expect(silentThinking).toEqual([])
  })

  it("D2.4: 结构化 REPAIR 交叉核验合并启发式新问题且不丢弃原结构化发现，并注入 degraded 告警", async () => {
    const structWarn = { code: "realm_regression", entity: "林渊", severity: "warn", message: "境界跃迁存疑" } as unknown as LightIssue
    const extraHeuristicWarn = { code: "location_from_mismatch", entity: "林渊", severity: "warn", message: "起点不一致" } as unknown as LightIssue
    const structResult = {
      severity: "warning" as const,
      type: "consistency_mechanical" as const,
      message: "境界跃迁存疑",
    }
    const extraResult = {
      severity: "warning" as const,
      type: "consistency_mechanical" as const,
      message: "起点不一致",
    }
    runStateDeltaLightCheckOnDraftMock.mockReset()
    runStateDeltaLightCheckOnDraftMock
      .mockReturnValueOnce({
        delta: EMPTY_DELTA,
        issues: [structWarn],
        reviewResults: [structResult],
        source: "structured",
      })
      .mockReturnValueOnce({
        delta: EMPTY_DELTA,
        issues: [structWarn, extraHeuristicWarn],
        reviewResults: [structResult, extraResult],
        source: "heuristic",
      })

    const draftWithJson = '正文内容。\n```json state-delta\n{"events":[]}\n```'
    const novelConfig = { ...useWikiStore.getState().novelConfig, stateDeltaLightCheckEnabled: true, stateDeltaBlocksTrackA: false }
    const results = await runPostDraftStateDeltaLightCheck("/proj", draftWithJson, 3, novelConfig, {})

    // 第二次交叉核验以 structuredRaw: undefined 触发启发式增补，原结构化发现全部保留并去重合并
    expect(runStateDeltaLightCheckOnDraftMock).toHaveBeenCalledTimes(2)
    expect(runStateDeltaLightCheckOnDraftMock.mock.calls[1]?.[3]).toEqual(
      expect.objectContaining({ structuredRaw: undefined }),
    )
    expect(results.filter((r) => r.message === "境界跃迁存疑")).toHaveLength(1)
    expect(results.some((r) => r.message === "起点不一致")).toBe(true)
    expect(
      results.some((r) => r.continuityMeta?.subtype === "state_delta_settlement_degraded" && r.severity === "warning"),
    ).toBe(true)
  })

  it("D2.4: 结构化 state-delta 已产出 Track A 阻断 error 时，不得被 REPAIR 启发式回退静默抹除", async () => {
    const warnIssue = { severity: "warn", message: "角色位置不连续" } as unknown as LightIssue
    const blockingError = {
      severity: "error" as const,
      type: "consistency_mechanical" as const,
      message: "结构化 StateDelta 位置跃迁阻断",
      evidence: "location_from_mismatch",
    }
    runStateDeltaLightCheckOnDraftMock.mockReset()
    runStateDeltaLightCheckOnDraftMock.mockReturnValueOnce({
      delta: EMPTY_DELTA,
      issues: [warnIssue],
      reviewResults: [blockingError],
      source: "structured",
    })

    const draftWithJson = '正文内容。\n```json state-delta\n{"events":[]}\n```'
    const novelConfig = { ...useWikiStore.getState().novelConfig, stateDeltaLightCheckEnabled: true, stateDeltaBlocksTrackA: true }
    const results = await runPostDraftStateDeltaLightCheck("/proj", draftWithJson, 4, novelConfig, {})

    // 已存在 error 级阻断，绝不得再次调用启发式重抽并用 [] 覆盖
    expect(runStateDeltaLightCheckOnDraftMock).toHaveBeenCalledTimes(1)
    expect(results).toEqual([blockingError])
  })
})

describe("Wave 6A: Smart Diff-Scoped Stage 7.6 & Budget Session Tracking", () => {
  function buildMultiParagraphChapter(paragraphs = 12): string {
    const base =
      "雨水顺着青瓦檐角不断滑落，林渊提着旧铁灯穿过安静的南街，远处更楼上的火把在寒风中轻轻摇晃。他停在木门前听了一阵，才低声推开门栓走入院中。"
    return Array.from({ length: paragraphs }, (_, idx) => `第${idx + 1}段：${base}`).join("\n\n")
  }

  function makeStage76BaseParams(overrides: {
    currentContent: string
    deliveredContent: string
    contextPack?: ContextPack
    recheckStateDelta?: (content: string) => Promise<Array<{ severity: "error" | "warning" | "info"; type: string; message: string; evidence: string; relatedMemory: string; suggestion: string }>>
    taskBrief?: string
  }) {
    const novelConfig = { ...useWikiStore.getState().novelConfig, deepChapterReview: true }
    const thinking: string[] = []
    const onCheckpoint = vi.fn()
    return {
      thinking,
      onCheckpoint,
      params: {
        input: {
          projectPath: "/proj",
          userRequest: "写第3章",
          chapterNumber: 3,
          llmConfig: LLM,
          novelConfig,
        },
        novelConfig,
        trackedDeps: makeDeps(),
        callbacks: {
          onCheckpoint,
          onThinking: (text: string) => thinking.push(text),
        },
        signal: undefined,
        contextPack: overrides.contextPack ?? ({} as ContextPack),
        effectiveGenre: undefined,
        llmTraceRunId: "trace-stage76-fast",
        taskBrief: overrides.taskBrief ?? "任务书",
        draftContent: overrides.currentContent,
        stage45: {
          currentContent: overrides.currentContent,
          reviewResults: [],
          revised: false,
          decisionGates: makePassGates(),
          retryCount: 0,
          manualHandoff: false,
          manualReviewRequired: false,
          dimensionResults: undefined,
          semanticallyReviewedContent: overrides.currentContent,
        },
        mergedReviewResults: [],
        thrilSoftGateReviewResults: [],
        deliveredContent: overrides.deliveredContent,
        partialReason: null,
        recheckStateDelta: overrides.recheckStateDelta ?? (async () => []),
      },
    }
  }

  it("createTrackedGenerationSession 同步累加 budgetTracker 并在无 onUsage 时回退 char/2 估算", async () => {
    const session = createTrackedGenerationSession(
      makeDeps({
        streamChat: async (_cfg, _msgs, cb) => {
          cb.onToken("一二三四五六七八九十")
          cb.onDone()
        },
      }),
      7,
      { maxLlmCalls: 2, maxTotalTokens: 5000 },
    )
    await session.trackedDeps.streamChat(
      LLM,
      [{ role: "user", content: "1234567890" }],
      { onToken: () => undefined, onDone: () => undefined, onError: () => undefined },
    )
    expect(session.budgetTracker.isExceeded()).toBe(false)
    expect(session.budgetTracker.getSummary()).toMatchObject({
      llmCalls: 1,
      inputTokens: 5,
      outputTokens: 5,
      totalTokens: 10,
      tripped: false,
    })

    await session.trackedDeps.streamChat(
      LLM,
      [{ role: "user", content: [{ type: "text", text: "abcdef" }] }],
      { onToken: () => undefined, onDone: () => undefined, onError: () => undefined },
    )
    expect(session.budgetTracker.isExceeded()).toBe(true)
    expect(session.budgetTracker.getSummary().tripped).toBe(true)
  })

  it("仅标题/空白微调（title_or_whitespace_only）走零 LLM 快速通道，跳过 6 维复审并签发语义批准", async () => {
    const before = buildMultiParagraphChapter(10)
    const after = `# 第3章 雨夜南街\n\n${before.replace(/\n\n/g, "\n   \n")}\n`
    const { params, thinking, onCheckpoint } = makeStage76BaseParams({
      currentContent: before,
      deliveredContent: after,
    })

    const res = await runStage76FinalConsistencyReview(params)
    expect(runFullReviewWithSixDimMock).not.toHaveBeenCalled()
    expect(res.deliveredContent).toBe(after)
    expect(res.finalSemanticallyReviewedContent).toBe(after)
    expect(res.finalDecisionGates.overall).toBe("pass")
    expect(thinking.join("\n")).toContain("仅标题/空白微调，省去重复 6 维 LLM 复审")
    expect(onCheckpoint).toHaveBeenCalledWith(expect.objectContaining({ semanticallyReviewedContent: after }))
  })

  it("多段长章 <=2% 且 <=2 段微调（minor_cosmetic）在机械 P0 全绿时零 LLM 快速通过", async () => {
    const before = buildMultiParagraphChapter(12)
    const after = before.replace("火把在寒风中轻轻摇晃", "火把在夜风中微微晃动")
    const { params, thinking } = makeStage76BaseParams({
      currentContent: before,
      deliveredContent: after,
      contextPack: {
        activeEntities: [{ entityId: "c1", name: "林渊", type: "character" }],
      } as unknown as ContextPack,
    })

    const res = await runStage76FinalConsistencyReview(params)
    expect(runFullReviewWithSixDimMock).not.toHaveBeenCalled()
    expect(res.deliveredContent).toBe(after)
    expect(res.finalSemanticallyReviewedContent).toBe(after)
    expect(thinking.join("\n")).toContain("机械+差异快速复核通过")
  })

  it("快速通道候选稿若含机械 P0 异常（元评论泄漏或专名丢失）或 StateDelta 阻断错误，立即回滚至阶段4-5已审正文", async () => {
    const before = buildMultiParagraphChapter(12)
    // 1) 标题中注入元评论泄漏 → 命中 detectStage6MetaCommentaryLeak，零 LLM 立即回滚
    const leaked = `# 第3章 以下为修改说明\n\n${before}`
    const leakCase = makeStage76BaseParams({ currentContent: before, deliveredContent: leaked })
    const leakRes = await runStage76FinalConsistencyReview(leakCase.params)
    expect(runFullReviewWithSixDimMock).not.toHaveBeenCalled()
    expect(leakRes.deliveredContent).toBe(before)
    expect(leakCase.thinking.join("\n")).toContain("阶段7.6：终稿复核回滚")

    // 2) StateDelta 返回 P0 error → 零 LLM 立即回滚
    const titled = `# 第3章 雨夜来客\n\n${before}`
    const deltaCase = makeStage76BaseParams({
      currentContent: before,
      deliveredContent: titled,
      recheckStateDelta: async () => [{
        severity: "error",
        type: "state_delta_light_check",
        message: "已故角色重新出场",
        evidence: "林渊",
        relatedMemory: ".novel/character-states.json",
        suggestion: "删除",
      }],
    })
    const deltaRes = await runStage76FinalConsistencyReview(deltaCase.params)
    expect(runFullReviewWithSixDimMock).not.toHaveBeenCalled()
    expect(deltaRes.deliveredContent).toBe(before)
    expect(deltaCase.thinking.join("\n")).toContain("阶段7.6：终稿复核回滚")
  })

  it("多段长章 >2 段改动（substantive）仍必须走完整 6 维 LLM 复审", async () => {
    const before = buildMultiParagraphChapter(12)
    const paras = before.split("\n\n")
    paras[0] = `${paras[0]}新增甲。`
    paras[1] = `${paras[1]}新增乙。`
    paras[2] = `${paras[2]}新增丙。`
    const after = paras.join("\n\n")
    runFullReviewWithSixDimMock.mockResolvedValueOnce({
      reviewParseFailed: false,
      semanticReviewCompleted: true,
      reviewResults: [],
      dimensionResults: {},
    })
    const { params } = makeStage76BaseParams({ currentContent: before, deliveredContent: after })
    const res = await runStage76FinalConsistencyReview(params)
    expect(runFullReviewWithSixDimMock).toHaveBeenCalledTimes(1)
    expect(res.deliveredContent).toBe(after)
    expect(res.finalSemanticallyReviewedContent).toBe(after)
  })

  it("AI-P0-3: subscribeLlmRequestTrace 将绕过 streamChat 的直连调用计入 budgetTracker，且不对 trackedDeps.streamChat 重复计次", async () => {
    const listeners = new Set<(trace: import("@/lib/llm-request-trace").LlmRequestCacheTrace) => void>()
    const { buildLlmRequestCacheTrace } = await import("@/lib/llm-request-trace")

    const session = createTrackedGenerationSession(
      makeDeps({
        subscribeLlmRequestTrace: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        streamChat: async (cfg, _msgs, cb, _sig, overrides) => {
          // 模拟真实 llm-client：在 streamChat 完成前同步触发 trace listener 并上报 usage
          const trace = buildLlmRequestCacheTrace({
            config: cfg,
            traceRunId: overrides?.traceRunId,
            startedAt: 100,
            finishedAt: 120,
            usage: { inputTokens: 120, outputTokens: 80 },
            status: "success",
          })
          for (const l of listeners) l(trace)
          cb.onUsage?.({ input: 120, output: 80 })
          cb.onDone()
        },
      }),
      7,
      { maxLlmCalls: 5, maxTotalTokens: 10_000 },
    )

    // 1) trackedDeps.streamChat：仅计 1 次（绝不双倍计数）
    await session.trackedDeps.streamChat(
      LLM,
      [{ role: "user", content: "draft prompt" }],
      { onToken: () => undefined, onDone: () => undefined, onError: () => undefined },
    )
    expect(session.budgetTracker.getSummary()).toMatchObject({
      llmCalls: 1,
      inputTokens: 120,
      outputTokens: 80,
      totalTokens: 200,
    })

    // 2) 绕过 trackedDeps.streamChat 的直连调用（如 reviewChapter / 6-dim / title）→ 经 trace 准确记账
    const directTrace = buildLlmRequestCacheTrace({
      config: LLM,
      traceRunId: session.llmTraceRunId,
      startedAt: 200,
      finishedAt: 240,
      usage: { inputTokens: 300, outputTokens: 150 },
      status: "success",
    })
    const foreignTrace = buildLlmRequestCacheTrace({
      config: LLM,
      traceRunId: "other-run-id",
      startedAt: 250,
      finishedAt: 260,
      usage: { inputTokens: 999, outputTokens: 999 },
      status: "success",
    })
    for (const l of listeners) {
      l(directTrace)
      l(foreignTrace)
    }

    expect(session.budgetTracker.getSummary()).toMatchObject({
      llmCalls: 2,
      inputTokens: 420,
      outputTokens: 230,
      totalTokens: 650,
      tripped: false,
    })
    session.unsubscribeLlmTrace?.()
  })

  it("AI-P1-1: 收紧 minor_cosmetic 快审门，实质剧情/境界数字/p1_warn 逻辑改动或专名库不可靠均强制回落全量 7.6 复审，纯标点/空白仍快过", async () => {
    const baseParas = buildMultiParagraphChapter(12).split("\n\n")
    baseParas[2] = "第3段：林远斩杀赵虎，跌落筑基三层，冷雨沿着屋檐滑落。"
    const beforePlot = baseParas.join("\n\n")
    const afterPlot = beforePlot.replace("林远斩杀赵虎，跌落筑基三层", "林远放走赵虎，突破筑基九层")

    runFullReviewWithSixDimMock.mockResolvedValue({
      reviewParseFailed: false,
      semanticReviewCompleted: true,
      reviewResults: [],
      dimensionResults: {},
    })

    // 1) 剧情/境界/数字实质篡改（仅改 1 段且字数极短）绝不走 minor_cosmetic 快过，必须触发全量复审
    const plotCase = makeStage76BaseParams({
      currentContent: beforePlot,
      deliveredContent: afterPlot,
      contextPack: {
        activeEntities: [
          { entityId: "c1", name: "林远", type: "character" },
          { entityId: "c2", name: "赵虎", type: "character" },
        ],
      } as unknown as ContextPack,
    })
    await runStage76FinalConsistencyReview(plotCase.params)
    expect(runFullReviewWithSixDimMock).toHaveBeenCalledTimes(1)

    // 2) 条件逻辑词 p1_warn（只要 -> 只有）阻止 minor_cosmetic 快过，触发全量复审
    runFullReviewWithSixDimMock.mockClear()
    const condParas = buildMultiParagraphChapter(12).split("\n\n")
    condParas[1] = "第2段：林渊低声提醒，只要天明便立刻启程离开南街。"
    const beforeCond = condParas.join("\n\n")
    const afterCond = beforeCond.replace("只要天明便立刻启程", "只有天明才立刻启程")
    const condCase = makeStage76BaseParams({
      currentContent: beforeCond,
      deliveredContent: afterCond,
      contextPack: {
        activeEntities: [{ entityId: "c1", name: "林渊", type: "character" }],
      } as unknown as ContextPack,
    })
    await runStage76FinalConsistencyReview(condCase.params)
    expect(runFullReviewWithSixDimMock).toHaveBeenCalledTimes(1)

    // 3) character-states 读取异常（非 ENOENT）导致专名不可靠 → 阻止 minor_cosmetic 快过，触发全量复审
    runFullReviewWithSixDimMock.mockClear()
    loadCharacterStatesMock.mockRejectedValueOnce(new Error("EACCES: permission denied"))
    const beforeCosmetic = buildMultiParagraphChapter(12)
    const afterCosmetic = beforeCosmetic.replace("火把在寒风中轻轻摇晃", "火把在夜风中微微晃动")
    const unreliableCase = makeStage76BaseParams({
      currentContent: beforeCosmetic,
      deliveredContent: afterCosmetic,
      contextPack: {
        activeEntities: [{ entityId: "c1", name: "林渊", type: "character" }],
      } as unknown as ContextPack,
    })
    await runStage76FinalConsistencyReview(unreliableCase.params)
    expect(runFullReviewWithSixDimMock).toHaveBeenCalledTimes(1)

    // 4) 纯标点/标题微调依然走零 LLM 快速通道
    runFullReviewWithSixDimMock.mockClear()
    const afterPunct = `# 第3章 雨夜来客\n\n${beforeCosmetic.replace("轻轻摇晃。", "轻轻摇晃；")}`
    const punctCase = makeStage76BaseParams({
      currentContent: beforeCosmetic,
      deliveredContent: afterPunct,
      contextPack: {
        activeEntities: [{ entityId: "c1", name: "林渊", type: "character" }],
      } as unknown as ContextPack,
    })
    const punctRes = await runStage76FinalConsistencyReview(punctCase.params)
    expect(runFullReviewWithSixDimMock).not.toHaveBeenCalled()
    expect(punctRes.deliveredContent).toBe(afterPunct)
    expect(punctRes.finalSemanticallyReviewedContent).toBe(afterPunct)
  })

  it("Stage 7.6 fast-pass rollback on mechanical P0 violations, state-delta blocking, paragraph count change & budget fuse", async () => {
    const baseChapter = buildMultiParagraphChapter(12)

    // 1) 纯标点改动但夹带隐形零宽绕过字符/元评论泄露/乱码 -> 快审检出机械 P0 异常并回滚
    const toxicDelivered = `# 第3章 暗流\n\n${baseChapter}\u200B\n\n【编者注：以上为润色版本】\uFFFD`
    const mechCase = makeStage76BaseParams({
      currentContent: baseChapter,
      deliveredContent: toxicDelivered,
      contextPack: {
        activeEntities: [{ entityId: "c1", name: "林渊", type: "character" }],
      } as unknown as ContextPack,
    })
    // 注意：增加尾部段落会走 substantive，为命中 title_or_whitespace_only 下的机械 P0，改在标题处注入零宽与乱码
    const titleToxic = `# 第3章 暗流\u200B\uFFFD\n\n${baseChapter}`
    const titleMechCase = makeStage76BaseParams({
      currentContent: baseChapter,
      deliveredContent: titleToxic,
      contextPack: {
        activeEntities: [{ entityId: "c1", name: "林渊", type: "character" }],
      } as unknown as ContextPack,
    })
    const titleMechRes = await runStage76FinalConsistencyReview(titleMechCase.params)
    expect(titleMechRes.deliveredContent).toBe(baseChapter)
    expect(titleMechCase.thinking.some((t) => t.includes("机械 P0 异常"))).toBe(true)

    // 2) 不等长段落增删（覆盖 measureParagraphDiffTokens 的 delete+insert 不等长 / 纯 delete / 纯 insert）+ budgetTracker 熔断回滚
    const paras = baseChapter.split("\n\n")
    const shrunk = [...paras.slice(0, 4), "合并后段落一。", "合并后段落二。", "额外插入段。", ...paras.slice(8)].join("\n\n")
    const budgetCase = makeStage76BaseParams({
      currentContent: baseChapter,
      deliveredContent: shrunk,
      contextPack: {
        activeEntities: [{ entityId: "c1", name: "林渊", type: "character" }],
      } as unknown as ContextPack,
    })
    const exceededRes = await runStage76FinalConsistencyReview({
      ...budgetCase.params,
      budgetTracker: {
        isExceeded: () => true,
        getSummary: () => ({ trippedReason: "达到单章 Token 上限" }),
      } as unknown as RunStage76Params["budgetTracker"],
    })
    expect(exceededRes.deliveredContent).toBe(baseChapter)
    expect(budgetCase.thinking.some((t) => t.includes("预算上限熔断回滚"))).toBe(true)

    // 3) 快审状态增量复查返回阻断项 -> 回滚至已审正文
    const stateBlockCase = makeStage76BaseParams({
      currentContent: baseChapter,
      deliveredContent: `# 第3章 标题微调\n\n${baseChapter}`,
      recheckStateDelta: async () => [
        {
          severity: "error",
          type: "consistency",
          message: "角色死亡状态回退",
          evidence: "",
          relatedMemory: "",
          suggestion: "",
        },
      ],
    })
    const stateBlockRes = await runStage76FinalConsistencyReview(stateBlockCase.params)
    expect(stateBlockRes.deliveredContent).toBe(baseChapter)
    expect(stateBlockCase.thinking.some((t) => t.includes("状态/契约阻断问题"))).toBe(true)

    // 4) 快审状态增量返回非阻断 warning -> 合并保留结果并完成 checkpoint
    const stateWarnCase = makeStage76BaseParams({
      currentContent: baseChapter,
      deliveredContent: `# 第3章 标题微调\n\n${baseChapter}`,
      recheckStateDelta: async () => [
        {
          severity: "warning",
          type: "consistency_mechanical",
          message: "轻微状态提示",
          evidence: "",
          relatedMemory: "",
          suggestion: "",
        },
      ],
    })
    const stateWarnRes = await runStage76FinalConsistencyReview(stateWarnCase.params)
    expect(stateWarnRes.deliveredContent).toBe(`# 第3章 标题微调\n\n${baseChapter}`)
    expect(stateWarnRes.finalReviewResults.some((r) => r.message === "轻微状态提示")).toBe(true)

    // 5) 触发 substantive 下的 meta_commentary_leak 检测分支（顺带覆盖）
    runFullReviewWithSixDimMock.mockClear()
    runFullReviewWithSixDimMock.mockResolvedValueOnce({
      reviewParseFailed: false,
      semanticReviewCompleted: true,
      reviewResults: [],
      dimensionResults: {},
    })
    await runStage76FinalConsistencyReview(mechCase.params)
    expect(runFullReviewWithSixDimMock).toHaveBeenCalledTimes(1)

    // 6) 纯删除尾部段落 + 语义反转（斩杀->放走 触发 semanticPreservation.hasP0Block 匿名函数）+ 无 # 号章标题剥离
    runFullReviewWithSixDimMock.mockClear()
    runFullReviewWithSixDimMock.mockResolvedValue({
      reviewParseFailed: false,
      semanticReviewCompleted: true,
      reviewResults: [],
      dimensionResults: {},
    })
    const beforeSem = `第3章 旧标题\n\n${baseChapter.replace("第1段：", "第1段：林渊斩杀赵虎，")}`
    const afterSem = `第3章 新标题\n\n${beforeSem.split("\n\n").slice(1, -2).join("\n\n").replace("林渊斩杀赵虎", "林渊没有杀赵虎")}`
    const semCase = makeStage76BaseParams({
      currentContent: beforeSem,
      deliveredContent: afterSem,
      contextPack: {
        activeEntities: [
          { entityId: "c1", name: "林渊", type: "character" },
          { entityId: "c2", name: "赵虎", type: "character" },
        ],
      } as unknown as ContextPack,
    })
    await runStage76FinalConsistencyReview(semCase.params)
    expect(runFullReviewWithSixDimMock).toHaveBeenCalledTimes(1)
  })
})
