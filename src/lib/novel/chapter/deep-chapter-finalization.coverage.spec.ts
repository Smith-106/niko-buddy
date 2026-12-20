// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import { useWikiStore } from "@/stores/wiki-store"
import type { LlmConfig } from "@/types/app-config"
import type { ContextPack } from "../context/context-engine"
import type { DeepChapterDecisionGates, DeepChapterGenerationDeps } from "./deep-chapter-types"
import type { StateDelta, LightIssue } from "../review/state-delta-light-check"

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
