import { describe, expect, it, vi } from "vitest"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import type { ContextPack } from "../context/context-engine"
import { emptyDecisionGates } from "./deep-chapter-decision-gates"
import { createFrozenRunContext } from "./deep-chapter-run-context"
import { runReviewWithCircuitBreaker } from "./deep-chapter-review-circuit-breaker"
import { runDeepChapterGeneration, runFullReviewWithSixDim } from "./deep-chapter-generation"
import {
  finalizeParetoSelection,
  recheckAfterRevisionAndGuard,
  type ReviewRepairRuntimeState,
  type ReviewRepairSharedContext,
  type RevisionSnapshot,
} from "./deep-chapter-review-repair-helpers"
import { SlopHistoryTracker } from "../kernel/plateau-stop"
import { scoreCandidate } from "../kernel/candidate-selector"
import * as assetLibraryStore from "../memory/asset-library-store"
import * as worldBlueprintMod from "../planning/world-blueprint"
import * as factCheckPreflight from "../review/fact-check-preflight"
import { ReviewParseError } from "../review/review-adapter"
import * as antiAiShadowTelemetry from "../de-ai/anti-ai-shadow-telemetry"
import {
  createParetoRepairTracker,
  evaluateRevisionTrajectory,
  recordParetoCandidate,
  selectParetoBestSnapshot,
  shouldRollbackOnBlockingIncrease,
} from "./deep-chapter-pareto-selector"

const BASE_LLM: LlmConfig = {
  provider: "openai",
  apiKey: "test-key",
  model: "gpt-test",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 32000,
  maxOutputTokens: 2048,
}

function makeContextPack(): ContextPack {
  return {
    activeEntities: [],
    recentChapterSummaries: [],
    canonFacts: [],
    foreshadowing: [],
  } as unknown as ContextPack
}

describe("deep-chapter-run-context", () => {
  it("deep-freezes cloned configs without mutating caller objects", () => {
    const novelConfig: NovelConfig = {
      ...DEFAULT_NOVEL_CONFIG,
      genre: "玄幻",
      chapterTargetChars: 3000,
    }
    const llmConfig = { ...BASE_LLM }
    const ctx = createFrozenRunContext(
      { projectPath: "/proj", chapterNumber: 3, llmConfig, novelConfig },
      "trace-1",
    )
    expect(Object.isFrozen(ctx)).toBe(true)
    expect(Object.isFrozen(ctx.frozenLlmConfig)).toBe(true)
    expect(Object.isFrozen(ctx.frozenNovelConfig)).toBe(true)
    expect(Object.isFrozen(ctx.roles)).toBe(true)
    expect(Object.isFrozen(ctx.roles.writingConfig)).toBe(true)

    llmConfig.model = "mutated-model"
    novelConfig.genre = "都市"
    expect(ctx.frozenLlmConfig.model).toBe("gpt-test")
    expect(ctx.frozenNovelConfig.genre).toBe("玄幻")
    expect(ctx.stepDigest.startsWith("step-init-")).toBe(true)
  })
})

describe("deep-chapter-review-circuit-breaker", () => {
  it("cascades abort on sibling branch failure with maxBranchFailures=1", async () => {
    let sixDimAborted = false
    const result = await runReviewWithCircuitBreaker({
      content: "测试正文",
      chapterNumber: 5,
      projectPath: "/proj",
      contextPack: makeContextPack(),
      priorMechanicalResults: [],
      reviewOptions: {},
      signal: undefined,
      runtimeConfig: { circuitBreaker: { timeoutMs: 5000, maxBranchFailures: 1 } },
      deps: {
        reviewChapter: vi.fn(async () => {
          throw new Error("base_fatal")
        }),
        runSixDimensionReview: vi.fn(async ({ signal }) => {
          return await new Promise<never>((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              sixDimAborted = true
              reject(new Error("aborted"))
            })
          })
        }),
      },
      onSemanticReviewCompleted: () => {},
      onParseError: () => {},
      mergeSixDim: (outcome, base) => ({
        reviewResults: base,
        dimensionResults: {},
        sixDimStatus: outcome.kind === "failure" ? "failed" : "skipped",
        sixDimCoreFailed: outcome.kind === "failure",
      }),
    })

    expect(sixDimAborted).toBe(true)
    expect(result.reviewTelemetry.breakerTripped).toBe(true)
    expect(result.reviewTelemetry.cancelledByCascade).toBe(true)
    expect(result.reviewParseFailed).toBe(true)
  })

  it("trips circuit breaker on timeout and aborts in-flight reviews", async () => {
    let baseAborted = false
    const result = await runReviewWithCircuitBreaker({
      content: "超时正文",
      chapterNumber: 6,
      projectPath: "/proj",
      contextPack: makeContextPack(),
      priorMechanicalResults: [],
      reviewOptions: {},
      signal: undefined,
      runtimeConfig: { circuitBreaker: { timeoutMs: 25, maxBranchFailures: 1 } },
      deps: {
        reviewChapter: vi.fn(async (_p, _c, _n, _o, signal) => {
          return await new Promise<never>((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              baseAborted = true
              reject(new Error("timeout_abort"))
            })
          })
        }),
      },
      onSemanticReviewCompleted: () => {},
      onParseError: () => {},
      mergeSixDim: (_outcome, base) => ({
        reviewResults: base,
        dimensionResults: {},
        sixDimStatus: "skipped",
        sixDimCoreFailed: false,
      }),
    })

    expect(baseAborted).toBe(true)
    expect(result.reviewTelemetry.breakerTripped).toBe(true)
    expect(result.reviewTelemetry.breakerReason).toContain("timeout")
  })
})

describe("deep-chapter-pareto-selector", () => {
  it("detects regression, oscillation, plateau, and blocking-increase rollback", () => {
    expect(shouldRollbackOnBlockingIncrease(1, 2)).toBe(true)
    expect(shouldRollbackOnBlockingIncrease(2, 2)).toBe(false)

    expect(evaluateRevisionTrajectory([
      { round: 0, blockingCount: 1, warningCount: 0, slopPenalty: 4 },
      { round: 1, blockingCount: 2, warningCount: 0, slopPenalty: 3 },
    ]).status).toBe("regression")

    expect(evaluateRevisionTrajectory([
      { round: 0, blockingCount: 1, warningCount: 0, slopPenalty: 4 },
      { round: 1, blockingCount: 0, warningCount: 0, slopPenalty: 4 },
      { round: 2, blockingCount: 1, warningCount: 0, slopPenalty: 4 },
    ]).status).toBe("oscillation")

    expect(evaluateRevisionTrajectory([
      { round: 0, blockingCount: 0, warningCount: 0, slopPenalty: 3.1 },
      { round: 1, blockingCount: 0, warningCount: 0, slopPenalty: 3.2 },
      { round: 2, blockingCount: 0, warningCount: 0, slopPenalty: 3.0 },
    ]).status).toBe("plateau")
  })

  it("requires >=2 hard-constraint candidates and selects the better Pareto snapshot", () => {
    const tracker = createParetoRepairTracker()
    const candA = "林渊冷声开口，长剑骤然出鞘，逼近门前对峙。沈清反手扣住暗扣，危机骤起。"
    const candB = "林渊冷声开口，长剑骤然出鞘，逼近门前对峙。沈清反手扣住暗扣，危机骤起，令人窒息的杀意扑面而来。"
    recordParetoCandidate(tracker, {
      id: "rev-1",
      label: "返修轮1",
      round: 1,
      content: candA,
      revised: true,
      reviewResults: [],
      decisionGates: emptyDecisionGates(),
      dimensionResults: undefined,
      semanticallyReviewedContent: candA,
      blockingCount: 0,
      warningCount: 0,
      slopPenalty: 1,
    })

    expect(selectParetoBestSnapshot({
      tracker,
      baselineText: candA,
      currentContent: candB,
      currentBlockingCount: 0,
      protectedProperNouns: ["林渊", "沈清"],
    })).toBeNull()

    recordParetoCandidate(tracker, {
      id: "rev-2",
      label: "返修轮2",
      round: 2,
      content: candB,
      revised: true,
      reviewResults: [],
      decisionGates: emptyDecisionGates(),
      dimensionResults: undefined,
      semanticallyReviewedContent: candB,
      blockingCount: 0,
      warningCount: 5,
      slopPenalty: 4,
    })

    const picked = selectParetoBestSnapshot({
      tracker,
      baselineText: candA,
      currentContent: candB,
      currentBlockingCount: 0,
      protectedProperNouns: ["林渊", "沈清"],
    })
    expect(picked).not.toBeNull()
    expect(picked?.snapshot.id).toBe("rev-1")
  })
})

describe("T6 tightening: frozenInput & circuit-breaker parity", () => {
  it("isolates caller mutations of novelConfig and llmConfig during runDeepChapterGeneration", async () => {
    const novelConfig: NovelConfig = {
      ...DEFAULT_NOVEL_CONFIG,
      genre: "玄幻",
      chapterTargetChars: 3000,
      deepChapterReview: false,
      autoGenerateChapterTitle: false,
      outlineThrillSoftGateEnabled: false,
      deepPreviousChaptersAnalysis: false,
      sceneBreakdownEnabled: false,
    }
    const llmConfig: LlmConfig = { ...BASE_LLM }
    const observedModels: string[] = []
    const observedGenres: Array<string | undefined> = []

    const streamChat = vi.fn(async (cfg: LlmConfig, _msgs: unknown, cbs?: { onDelta?: (t: string) => void }) => {
      observedModels.push(cfg.model)
      novelConfig.genre = "都市"
      llmConfig.model = "mutated-after-start"
      const body = "林渊立于石阶之上，长剑微震，风雪自山门压落。".repeat(80)
      cbs?.onDelta?.(body)
      return body
    })

    const reviewChapter = vi.fn(async (_p: string, _c: string, _n: number | undefined, opts?: { novelConfig?: NovelConfig; llmConfig?: LlmConfig }) => {
      observedGenres.push(opts?.novelConfig?.genre)
      if (opts?.llmConfig) observedModels.push(opts.llmConfig.model)
      return []
    })

    await runDeepChapterGeneration(
      {
        projectPath: "/proj-frozen-test",
        userRequest: "写一章测试冻结",
        chapterNumber: 1,
        llmConfig,
        novelConfig,
      },
      {},
      {
        buildContextPack: async () => makeContextPack(),
        contextPackToPrompt: () => "上下文",
        reviewChapter,
        streamChat: streamChat as never,
      },
    )

    expect(streamChat).toHaveBeenCalled()
    expect(observedModels.every((m) => m === "gpt-test")).toBe(true)
    expect(observedGenres.every((g) => g === undefined || g === "玄幻")).toBe(true)
  })

  it("emits parse-error thinking and skips shadow telemetry when circuit breaker trips", async () => {
    const telemetrySpy = vi.spyOn(antiAiShadowTelemetry, "recordAntiAiShadowTelemetry").mockResolvedValue(undefined)
    const onThinking = vi.fn()
    try {
      const parseRes = await runFullReviewWithSixDim(
        "测试正文",
        2,
        "/proj-cb-test",
        {
          buildContextPack: async () => makeContextPack(),
          contextPackToPrompt: () => "",
          reviewChapter: vi.fn(async () => {
            throw new ReviewParseError("raw-invalid-output", "bad json")
          }),
          streamChat: vi.fn() as never,
        },
        undefined,
        makeContextPack(),
        { onThinking },
        "玄幻",
        { circuitBreaker: { timeoutMs: 5000, maxBranchFailures: 1 } },
      )
      expect(parseRes.reviewParseFailed).toBe(true)
      expect(onThinking).toHaveBeenCalledWith(expect.stringContaining("阶段4：审稿解析失败保护"))
      expect(telemetrySpy).not.toHaveBeenCalled()

      await runFullReviewWithSixDim(
        "测试正文",
        2,
        "/proj-cb-test",
        {
          buildContextPack: async () => makeContextPack(),
          contextPackToPrompt: () => "",
          reviewChapter: vi.fn(async () => []),
          streamChat: vi.fn() as never,
        },
        undefined,
        makeContextPack(),
        { onThinking },
        "玄幻",
        { circuitBreaker: { timeoutMs: 5000, maxBranchFailures: 1 } },
      )
      expect(telemetrySpy).toHaveBeenCalledTimes(1)
    } finally {
      telemetrySpy.mockRestore()
    }
  })
})

describe("deep-chapter hardening branch coverage", () => {
  it("covers Pareto crowding distance, equal-score tie-break, update-in-place, infeasible pool, and empty/guard branches", () => {
    expect(evaluateRevisionTrajectory([]).status).toBe("continue")
    expect(evaluateRevisionTrajectory([
      { round: 0, blockingCount: 2, warningCount: 0, slopPenalty: 5 },
      { round: 1, blockingCount: 1, warningCount: 0, slopPenalty: 3 },
    ]).status).toBe("continue")

    const tracker = createParetoRepairTracker()
    const makeSnap = (id: string, label: string, content: string, blockingCount: number, warningCount: number) => ({
      id,
      label,
      round: 1,
      content,
      revised: true,
      reviewResults: [],
      decisionGates: emptyDecisionGates(),
      dimensionResults: undefined,
      semanticallyReviewedContent: content,
      blockingCount,
      warningCount,
      slopPenalty: 1,
    })

    // 同一 id 覆盖更新分支
    recordParetoCandidate(tracker, makeSnap("c1", "v1", "初始。", 0, 1))
    recordParetoCandidate(tracker, makeSnap("c1", "v1b", "林渊冷声逼近，长剑骤然出鞘！", 0, 1))
    // 增加更多非支配候选与不可行候选（>= 3 个可行候选进入 assignCrowdingDistances 循环）
    recordParetoCandidate(tracker, makeSnap("c2", "v2", "沈清反手扣住暗扣，危机四伏！对峙僵持！", 0, 2))
    recordParetoCandidate(tracker, makeSnap("c3", "v3", "林渊沈清并肩而立，风雪压落山门。", 0, 0))
    recordParetoCandidate(tracker, makeSnap("c4", "v4", "沈清冷声质问，变故骤然发生，杀意逼近。", 0, 3))
    recordParetoCandidate(tracker, makeSnap("infeas-1", "inf1", "存在阻断问题。", 2, 0))
    recordParetoCandidate(tracker, makeSnap("infeas-2", "inf2", "", 0, 0))

    // 全零自定义权重覆盖 totalWeight > 0 ? totalWeight : 1 与同分 crowdingDistance 排序
    const pickedZeroWeight = selectParetoBestSnapshot({
      tracker,
      baselineText: "",
      currentContent: "different-text",
      currentBlockingCount: 0,
      protectedProperNouns: [],
      weights: {
        consistency: 0,
        antiAi: 0,
        styleFidelity: 0,
        properNounIntegrity: 0,
        narrativeTension: 0,
      },
    })
    expect(pickedZeroWeight).not.toBeNull()

    // currentContent 与最佳稿相同时返回 null
    const samePicked = selectParetoBestSnapshot({
      tracker,
      baselineText: "",
      currentContent: pickedZeroWeight!.snapshot.content,
      currentBlockingCount: 0,
      protectedProperNouns: [],
      weights: {
        consistency: 0,
        antiAi: 0,
        styleFidelity: 0,
        properNounIntegrity: 0,
        narrativeTension: 0,
      },
    })
    expect(samePicked).toBeNull()

    // 快照缺失分支
    tracker.snapshots.delete(pickedZeroWeight!.snapshot.id)
    expect(selectParetoBestSnapshot({
      tracker,
      baselineText: "",
      currentContent: "other",
      currentBlockingCount: 0,
      protectedProperNouns: [],
      weights: {
        consistency: 0,
        antiAi: 0,
        styleFidelity: 0,
        properNounIntegrity: 0,
        narrativeTension: 0,
      },
    })).toBeNull()

    // 仅 1 个可行候选时返回 null
    const singleFeasible = createParetoRepairTracker()
    recordParetoCandidate(singleFeasible, makeSnap("f1", "ok", "可行稿。", 0, 0))
    recordParetoCandidate(singleFeasible, makeSnap("b1", "bad", "阻断稿。", 1, 0))
    expect(selectParetoBestSnapshot({
      tracker: singleFeasible,
      baselineText: "可行稿。",
      currentContent: "另一份稿",
      currentBlockingCount: 0,
      protectedProperNouns: [],
    })).toBeNull()
  })

  it("covers circuit breaker parentSignal, timeoutMs=0, six-dim success/timeout, and maxBranchFailures=2", async () => {
    // 1. parentSignal 已中止
    const preAborted = new AbortController()
    preAborted.abort(new Error("parent-cancelled"))
    const resPre = await runReviewWithCircuitBreaker({
      content: "正文",
      chapterNumber: 1,
      projectPath: "/proj",
      contextPack: makeContextPack(),
      priorMechanicalResults: [],
      reviewOptions: {},
      signal: preAborted.signal,
      runtimeConfig: { circuitBreaker: { timeoutMs: 0, maxBranchFailures: 2 } },
      deps: {
        reviewChapter: vi.fn(async (_p, _c, _n, opts) => {
          opts?.onSemanticReviewCompleted?.()
          return undefined as unknown as []
        }),
        runSixDimensionReview: vi.fn(async () => ({})),
      },
      onSemanticReviewCompleted: () => {},
      onParseError: () => {},
      mergeSixDim: (outcome, base) => ({
        reviewResults: base,
        dimensionResults: {},
        sixDimStatus: outcome.kind === "success" ? "complete" : "skipped",
        sixDimCoreFailed: false,
      }),
    })
    expect(resPre.semanticReviewCompleted).toBe(true)

    // 2. parentSignal 运行中中止 + six-dim 正常传参 + maxBranchFailures=2 单分支失败不熔断
    const liveParent = new AbortController()
    let parentAbortObserved = false
    const resPartial = await runReviewWithCircuitBreaker({
      content: "正文",
      chapterNumber: 2,
      projectPath: "/proj",
      contextPack: makeContextPack(),
      priorMechanicalResults: [],
      reviewOptions: {},
      signal: liveParent.signal,
      runtimeConfig: {
        novelConfig: { ...DEFAULT_NOVEL_CONFIG },
        llmConfig: { ...BASE_LLM },
        traceRunId: "tr-2",
        circuitBreaker: { timeoutMs: 5000, maxBranchFailures: 2 },
      },
      deps: {
        reviewChapter: vi.fn(async (_p, _c, _n, _o, sig) => {
          sig?.addEventListener("abort", () => {
            parentAbortObserved = true
          })
          liveParent.abort()
          return []
        }),
        runSixDimensionReview: vi.fn(async () => {
          throw new Error("six-dim-only-fail")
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
    expect(parentAbortObserved).toBe(true)
    expect(resPartial.reviewTelemetry.breakerTripped).toBe(false)

    // 3. six-dim 分支超时触发熔断
    const resSixTimeout = await runReviewWithCircuitBreaker({
      content: "正文",
      chapterNumber: 3,
      projectPath: "/proj",
      contextPack: makeContextPack(),
      priorMechanicalResults: [],
      reviewOptions: {},
      signal: undefined,
      runtimeConfig: { circuitBreaker: { timeoutMs: 20, maxBranchFailures: 1 } },
      deps: {
        reviewChapter: vi.fn(async () => []),
        runSixDimensionReview: vi.fn(async ({ signal }) => {
          return await new Promise<never>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("six-timeout")))
          })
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
    expect(resSixTimeout.reviewTelemetry.breakerTripped).toBe(true)
    expect(resSixTimeout.reviewTelemetry.breakerReason).toContain("six_dim_timeout")
  })

  it("covers deep-chapter-run-context special objects and deep-chapter-review shadow telemetry catch", async () => {
    class CustomBox {
      value = 1
    }
    const cyclic: Record<string, unknown> = { self: null }
    cyclic.self = cyclic
    const specialNovel = {
      ...DEFAULT_NOVEL_CONFIG,
      genre: "悬疑",
      extraDate: new Date("2026-01-01"),
      extraRe: /abc/i,
      extraMap: new Map([["a", 1]]),
      extraSet: new Set(["x"]),
      extraCustom: new CustomBox(),
      extraFn: () => "ok",
      extraArr: [1, { nested: true }],
      extraCyclic: cyclic,
    } as unknown as NovelConfig
    const specialLlm = { ...BASE_LLM, model: undefined as unknown as string }
    const ctx = createFrozenRunContext(
      { projectPath: "/proj", chapterNumber: undefined, llmConfig: specialLlm, novelConfig: specialNovel },
      "trace-special",
    )
    expect(ctx.stepDigest.startsWith("step-init-")).toBe(true)

    const telemetrySpy = vi.spyOn(antiAiShadowTelemetry, "recordAntiAiShadowTelemetry").mockRejectedValueOnce(new Error("sink down"))
    try {
      const res = await runFullReviewWithSixDim(
        "测试正文",
        1,
        "/proj-shadow-err",
        {
          buildContextPack: async () => makeContextPack(),
          contextPackToPrompt: () => "",
          reviewChapter: vi.fn(async (_p, _c, _n, opts) => {
            opts?.onSemanticReviewCompleted?.()
            return []
          }),
          streamChat: vi.fn() as never,
        },
        undefined,
        makeContextPack(),
        { onThinking: vi.fn() },
        "悬疑",
        {
          novelConfig: { ...DEFAULT_NOVEL_CONFIG },
          llmConfig: { ...BASE_LLM },
          traceRunId: "tr-shadow",
          circuitBreaker: { timeoutMs: 5000, maxBranchFailures: 1 },
        },
      )
      await Promise.resolve()
      expect(res.semanticReviewCompleted).toBe(true)
      expect(telemetrySpy).toHaveBeenCalledTimes(1)
    } finally {
      telemetrySpy.mockRestore()
    }
  })

  it("covers finalizeParetoSelection and recheckAfterRevisionAndGuard rollback & early-stop", async () => {
    const onThinking = vi.fn()
    const makeState = (content: string, manual = false): ReviewRepairRuntimeState => ({
      reviewResults: [],
      decisionGates: emptyDecisionGates(),
      retryCount: 1,
      manualReviewRequired: manual,
      reviewParseFailedFlag: false,
      semanticallyReviewedContent: content,
      latestDimensionResults: undefined,
      currentContent: content,
      revised: true,
      lastRepairScope: undefined,
      latestStyleDrift: undefined,
      blockingIssues: [],
      prevCandidate: null,
      slopHistory: new SlopHistoryTracker(),
      paretoTracker: createParetoRepairTracker(),
    })
    const makeCtx = (revisionPlateauEarlyStop?: boolean): ReviewRepairSharedContext => ({
      params: {
        generation: {
          input: {
            projectPath: "/proj-helper",
            userRequest: "写一章",
            chapterNumber: 1,
            llmConfig: { ...BASE_LLM },
            novelConfig: { ...DEFAULT_NOVEL_CONFIG, deepChapterReview: true },
            ...(revisionPlateauEarlyStop !== undefined ? { revisionPlateauEarlyStop } : {}),
            reviewCircuitBreaker: { timeoutMs: 5000, maxBranchFailures: 1 },
          },
          novelConfig: { ...DEFAULT_NOVEL_CONFIG, deepChapterReview: true },
          writingConfig: { ...BASE_LLM },
          contextPack: makeContextPack(),
          draftContent: "初稿",
        },
        prompts: {
          outlinePrompt: "",
          contextPrompt: "",
          taskBrief: "",
          lengthSpec: { targetChars: 3000, minChars: 2000, draftMaxChars: 4000, maxOutputTokens: 2048 },
        },
        runtime: {
          deps: {
            buildContextPack: async () => makeContextPack(),
            contextPackToPrompt: () => "",
            reviewChapter: vi.fn(async () => [
              {
                severity: "error" as const,
                type: "consistency" as const,
                message: "冲突",
                evidence: "",
                relatedMemory: "",
                suggestion: "",
              },
            ]),
            streamChat: vi.fn() as never,
          },
          notePartial: vi.fn(),
        },
        callbacks: { onThinking },
      },
      effectiveGenre: "玄幻",
      polishConfig: { ...BASE_LLM },
      writingTaskExtra: "",
      chapterLiteraryContract: undefined,
      initialStateDeltaResults: [],
      getRevisionOverride: async () => undefined,
      getVoiceprintBaseline: async () => ({ coldStart: true, baselineText: "" } as never),
    })

    // 1. finalizeParetoSelection: manualReviewRequired=true 早退
    const ctx = makeCtx()
    const manualState = makeState("a", true)
    finalizeParetoSelection(ctx, manualState, [])
    expect(onThinking).not.toHaveBeenCalled()

    // 2. finalizeParetoSelection: 候选不足早退
    const fewState = makeState("a", false)
    finalizeParetoSelection(ctx, fewState, [])
    expect(onThinking).not.toHaveBeenCalled()

    // 3. finalizeParetoSelection: 选中更优快照并回写 state
    const bestState = makeState("林渊冷声开口，长剑骤然出鞘，逼近门前对峙。沈清反手扣住暗扣，危机骤起，令人窒息的杀意扑面而来。", false)
    recordParetoCandidate(bestState.paretoTracker, {
      id: "r1",
      label: "返修轮1",
      round: 1,
      content: "林渊冷声开口，长剑骤然出鞘，逼近门前对峙。沈清反手扣住暗扣，危机骤起。",
      revised: true,
      reviewResults: [],
      decisionGates: emptyDecisionGates(),
      dimensionResults: undefined,
      semanticallyReviewedContent: "r1",
      blockingCount: 0,
      warningCount: 0,
      slopPenalty: 1,
    })
    recordParetoCandidate(bestState.paretoTracker, {
      id: "r2",
      label: "返修轮2",
      round: 2,
      content: bestState.currentContent,
      revised: true,
      reviewResults: [],
      decisionGates: emptyDecisionGates(),
      dimensionResults: undefined,
      semanticallyReviewedContent: "r2",
      blockingCount: 0,
      warningCount: 6,
      slopPenalty: 5,
    })
    finalizeParetoSelection(ctx, bestState, ["林渊", "沈清"])
    expect(onThinking).toHaveBeenCalledWith(expect.stringContaining("阶段5.8：五维帕累托择优"))

    // 4. recheckAfterRevisionAndGuard: 无 latestStyleDrift 时阻塞数上升触发回退
    const rollbackState = makeState("修订后正文")
    const snap: RevisionSnapshot = {
      currentContent: "修订前正文",
      revised: false,
      reviewResults: [],
      decisionGates: emptyDecisionGates(),
      semanticallyReviewedContent: "修订前正文",
      prevCandidate: null,
      latestDimensionResults: undefined,
    }
    const rbRes = await recheckAfterRevisionAndGuard(
      ctx,
      rollbackState,
      { revisionSnapshot: snap, revisionAdopted: true, plateauEligible: false },
      [],
    )
    expect(rbRes.shouldBreak).toBe(false)
    expect(rollbackState.currentContent).toBe("修订前正文")
    expect(onThinking).toHaveBeenCalledWith(expect.stringContaining("阶段5.5：返修阻塞数上升回退"))

    // 5. recheckAfterRevisionAndGuard: revisionPlateauEarlyStop=true 命中平台期轨迹提前停止
    const assetSpy = vi.spyOn(assetLibraryStore, "loadAssetLibraryArtifact").mockResolvedValue(null)
    const bpSpy = vi.spyOn(worldBlueprintMod, "loadWorldBlueprint").mockResolvedValue(null)
    const fcSpy = vi.spyOn(factCheckPreflight, "runFactCheckMechanicalPreflight").mockResolvedValue({
      reviewResults: [],
      blockingCount: 0,
    } as never)
    try {
      const earlyCtx = makeCtx(true)
      ;(earlyCtx.params.runtime.deps.reviewChapter as ReturnType<typeof vi.fn>).mockResolvedValueOnce([])
      const earlyContent = "平台期正文"
      const earlySlop = scoreCandidate(earlyContent)
      const earlyState = makeState(earlyContent)
      earlyState.paretoTracker.trajectory.push(
        { round: 0, blockingCount: 0, warningCount: 0, slopPenalty: earlySlop },
        { round: 1, blockingCount: 0, warningCount: 0, slopPenalty: earlySlop },
      )
      const earlyRes = await recheckAfterRevisionAndGuard(
        earlyCtx,
        earlyState,
        { revisionSnapshot: snap, revisionAdopted: false, plateauEligible: false },
        [],
      )
      expect(earlyRes.shouldBreak).toBe(true)
    } finally {
      assetSpy.mockRestore()
      bpSpy.mockRestore()
      fcSpy.mockRestore()
    }
  })

  it("covers assignCrowdingDistances for >=3 non-dominated feasible candidates and crowding tie-break", () => {
    const tracker = createParetoRepairTracker()
    const mk = (id: string, label: string, content: string, warningCount: number) => ({
      id,
      label,
      round: 1,
      content,
      revised: true,
      reviewResults: [],
      decisionGates: emptyDecisionGates(),
      dimensionResults: undefined,
      semanticallyReviewedContent: id,
      blockingCount: 0,
      warningCount,
      slopPenalty: 0,
    })
    // 4 个通过硬约束（blocking=0）的候选，baselineText="" 时在 (consistency, antiAi, narrativeTension) 三轴严格互不支配，确保 front.length >= 3
    recordParetoCandidate(
      tracker,
      mk("c1", "高一致高slop", "仿佛宛如不禁忍不住心中一凛深吸一口气，空气仿佛凝固了一般，宛如一幅画卷缓缓展开，他不禁叹息，忍不住又看了一眼，仿佛在等待什么，心中一凛。", 0),
    )
    recordParetoCandidate(
      tracker,
      mk("c2", "中一致中slop中张力", "他站在长街尽头，仿佛听见远处脚步声，冷声问了一句，气氛有些僵持。", 1),
    )
    recordParetoCandidate(
      tracker,
      mk("c3", "低一档零slop平淡", "他坐在木椅上喝完半杯温茶，放下瓷杯后起身推门走到院子里看云。", 2),
    )
    recordParetoCandidate(
      tracker,
      mk("c4", "低一致零slop高张力", "他骤然转身！猛地逼近！反手震碎长剑！对峙之间杀意骤起！冷声质问！危机陷阱僵持！变故翻脸！", 3),
    )
    const selected = selectParetoBestSnapshot({
      tracker,
      baselineText: "",
      currentContent: "其他正文",
      currentBlockingCount: 0,
      protectedProperNouns: [],
      // 仅对 properNounIntegrity 赋权，使全部可行候选 scalarizedScore 相同，强制进入 crowdingDistance 排序分支
      weights: {
        consistency: 0,
        antiAi: 0,
        styleFidelity: 0,
        properNounIntegrity: 1,
        narrativeTension: 0,
      },
    })
    expect(selected).not.toBeNull()
    expect(selected?.reason).toContain("帕累托五维择优采纳")
  })
})
