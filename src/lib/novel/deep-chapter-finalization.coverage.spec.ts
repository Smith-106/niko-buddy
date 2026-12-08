// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import { useWikiStore } from "@/stores/wiki-store"
import type { LlmConfig } from "@/types/app-config"
import type { ContextPack } from "./context-engine"
import type { DeepChapterDecisionGates, DeepChapterGenerationDeps } from "./deep-chapter-types"
import type { StateDelta, LightIssue } from "./state-delta-light-check"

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
    reviewResults: []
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

vi.mock("./fact-check-preflight", () => ({
  loadProjectChaptersForFactCheck: (...args: unknown[]) => loadProjectChaptersForFactCheckMock(...args),
}))

vi.mock("./numeric-fact-checker", () => ({
  runNumericFactCheck: (...args: unknown[]) => runNumericFactCheckMock(...args),
}))

vi.mock("./novel-session-status", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./novel-session-status")>()),
  updateNovelSessionStatus: (...args: unknown[]) => updateNovelSessionStatusMock(...args),
}))

vi.mock("./character-state", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./character-state")>()),
  loadCharacterStates: (...args: unknown[]) => loadCharacterStatesMock(...args),
}))

vi.mock("./state-delta-light-check", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./state-delta-light-check")>()),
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

  it("runPostDraftStateDeltaLightCheck covers REPAIR converging to PASS and empty source silent return", async () => {
    const warnIssue = { severity: "warn", message: "minor drift" } as unknown as LightIssue
    runStateDeltaLightCheckOnDraftMock
      .mockReturnValueOnce({
        delta: EMPTY_DELTA,
        issues: [warnIssue],
        reviewResults: [],
        source: "heuristic",
      })
      .mockReturnValueOnce({
        delta: EMPTY_DELTA,
        issues: [],
        reviewResults: [],
        source: "structured",
      })

    const thinking: string[] = []
    const novelConfig = { ...useWikiStore.getState().novelConfig, stateDeltaLightCheckEnabled: true }
    await runPostDraftStateDeltaLightCheck("/proj", "正文", 1, novelConfig, {
      onThinking: (t) => thinking.push(t),
    })
    expect(thinking.some((t) => t.includes("（已收敛）"))).toBe(true)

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
})
