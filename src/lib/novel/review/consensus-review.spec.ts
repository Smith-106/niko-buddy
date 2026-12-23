import { beforeEach, describe, expect, it, vi } from "vitest"

const { reviewChapterDimensionMock, streamChatMock } = vi.hoisted(() => ({
  reviewChapterDimensionMock: vi.fn(),
  streamChatMock: vi.fn(),
}))

vi.mock("./dimension-review-adapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./dimension-review-adapter")>()
  return {
    ...actual,
    reviewChapterDimension: reviewChapterDimensionMock,
  }
})
vi.mock("@/lib/llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-client")>()
  return {
    ...actual,
    streamChat: streamChatMock,
  }
})

import { detectSameModelFamilyWarning, normalizeModelFamily, runDimensionConsensus } from "./consensus-review"
import { SIX_REVIEW_DIMENSIONS } from "./dimension-review-adapter"
import { buildProjectCanonPool } from "@/lib/stable-prefix"
import { DEFAULT_NOVEL_CONFIG, type LlmConfig } from "@/stores/wiki-store"

function cfg(model: string): LlmConfig {
  return {
    provider: "claude-code",
    apiKey: "",
    model,
    ollamaUrl: "",
    customEndpoint: "",
    maxContextSize: 100000,
  } as LlmConfig
}

const dimension = SIX_REVIEW_DIMENSIONS.thrill

beforeEach(() => {
  vi.clearAllMocks()
  reviewChapterDimensionMock.mockImplementation(async ({ llmConfig, debateSuffix }) => {
    if (debateSuffix) {
      return {
        dimensionKey: "thrill",
        score: 7.5,
        status: "pass",
        summary: "debated",
        thinking: "",
        issues: [],
      }
    }
    const score = Number(llmConfig.model.replace(/[^\d.]/g, "")) || 5
    return {
      dimensionKey: "thrill",
      score,
      status: "pass",
      summary: `initial-${llmConfig.model}`,
      thinking: "",
      issues: [],
    }
  })
})

describe("runDimensionConsensus", () => {
  it("runs N parallel first-round reviews then debate per seat via reviewChapterDimension (zero streamChat bypass)", async () => {
    const canonPool = buildProjectCanonPool({ canonRulesBase: "## 基线\n规则A" })
    const out = await runDimensionConsensus({
      models: [cfg("m6"), cfg("m8"), cfg("m9")],
      dimension,
      contextPack: {} as never,
      chapterContent: "章",
      debateRounds: 1,
      canonPool,
    })
    // 3 席首轮 + 3 席辩论 = 6 次 reviewChapterDimension，不再直接旁路调用 streamChat
    expect(reviewChapterDimensionMock).toHaveBeenCalledTimes(6)
    expect(streamChatMock).not.toHaveBeenCalled()
    expect(out.result.score).toBe(7.5)
    expect(out.result.summary).toContain("debated")
    expect(out.disputed).toBe(false)

    const debateCalls = reviewChapterDimensionMock.mock.calls.slice(3)
    for (const [args] of debateCalls) {
      expect(args.canonPool).toBe(canonPool)
      expect(args.skipJsonRepair).toBe(true)
      expect(args.debateSuffix).toContain("【多模型共识辩论】")
    }
  })

  it("single model degrades to pass-through with no debate calls", async () => {
    const out = await runDimensionConsensus({
      models: [cfg("m8.5")],
      dimension,
      contextPack: {} as never,
      chapterContent: "章",
      debateRounds: 2,
    })
    expect(reviewChapterDimensionMock).toHaveBeenCalledTimes(1)
    expect(streamChatMock).not.toHaveBeenCalled()
    expect(out.result.score).toBe(8.5)
  })

  it("debate parse failure keeps the seat's previous ballot", async () => {
    reviewChapterDimensionMock.mockImplementation(async ({ llmConfig, debateSuffix }) => {
      if (debateSuffix) {
        throw new SyntaxError("Unexpected token 这 in JSON")
      }
      return {
        dimensionKey: "thrill",
        score: llmConfig.model === "mA" ? 6 : 9,
        status: "pass",
        summary: `init-${llmConfig.model}`,
        thinking: "",
        issues: [],
      }
    })
    const out = await runDimensionConsensus({
      models: [cfg("mA"), cfg("mB")],
      dimension,
      contextPack: {} as never,
      chapterContent: "章",
      debateRounds: 1,
    })
    // 席位沿用第一轮票 [6, 9]
    expect(out.result.score).toBe(7.5)
    expect(out.disputed).toBe(true)
  })

  it("throws when no model is usable", async () => {
    await expect(
      runDimensionConsensus({
        models: [],
        dimension,
        contextPack: {} as never,
        chapterContent: "章",
        debateRounds: 1,
      }),
    ).rejects.toThrow("共识模型均不可用")
    expect(reviewChapterDimensionMock).not.toHaveBeenCalled()
  })

  it("propagates first-round review failure (dimension fails as a whole)", async () => {
    reviewChapterDimensionMock.mockRejectedValueOnce(new Error("stream down"))
    await expect(
      runDimensionConsensus({
        models: [cfg("m1"), cfg("m2")],
        dimension,
        contextPack: {} as never,
        chapterContent: "章",
        debateRounds: 1,
      }),
    ).rejects.toThrow("stream down")
  })
})

describe("辩论席位流中断与 R2-REV-004 强化", () => {
  it("辩论轮流中断抛出非取消错误 → 降级沿用上轮票并记 warn（不中断整体）", async () => {
    reviewChapterDimensionMock.mockImplementation(async ({ llmConfig, debateSuffix }) => {
      if (debateSuffix) {
        throw new Error("stream broken")
      }
      const score = Number(llmConfig.model.replace(/[^\d.]/g, "")) || 5
      return {
        dimensionKey: "thrill",
        score,
        status: "pass",
        summary: `initial-${llmConfig.model}`,
        thinking: "",
        issues: [],
      }
    })
    const out = await runDimensionConsensus({
      models: [cfg("m6"), cfg("m8"), cfg("m9")],
      dimension,
      contextPack: {} as never,
      chapterContent: "章",
      debateRounds: 1,
    })
    // 辩论流中断 → 沿用首轮票（6/8/9 → 中位 8）
    expect(out.result.score).toBe(8)
  })

  it("透传 skillHookPromptFragments 与 novelConfig 到首轮与辩论轮", async () => {
    reviewChapterDimensionMock.mockImplementation(async ({ debateSuffix }) => ({
      dimensionKey: "thrill",
      score: debateSuffix ? 8.5 : 7.5,
      status: "pass",
      summary: debateSuffix ? "aligned" : "init",
      thinking: "",
      issues: [],
    }))
    const novelConfig = {
      ...DEFAULT_NOVEL_CONFIG,
      taskPrompts: {
        ...DEFAULT_NOVEL_CONFIG.taskPrompts,
        review: { extra: "自定义审查红线：严查人物动机断层" },
      },
    }
    const out = await runDimensionConsensus({
      models: [cfg("m7"), cfg("m8")],
      dimension,
      contextPack: {} as never,
      chapterContent: "章",
      debateRounds: 1,
      novelConfig,
      skillHookPromptFragments: ["HOOK-FRAG-1"],
    })
    expect(out.result.score).toBe(8.5)
    expect(reviewChapterDimensionMock).toHaveBeenCalledTimes(4)
    for (const [args] of reviewChapterDimensionMock.mock.calls) {
      expect(args).toMatchObject({
        skillHookPromptFragments: ["HOOK-FRAG-1"],
        novelConfig,
      })
    }
  })

  it("AbortSignal 取消时立即中止共识并向上抛错（绝不吞掉取消信号继续烧下一轮）", async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(
      runDimensionConsensus({
        models: [cfg("m6"), cfg("m8")],
        dimension,
        contextPack: {} as never,
        chapterContent: "章",
        debateRounds: 2,
        signal: controller.signal,
      }),
    ).rejects.toThrow("已停止生成")
    expect(reviewChapterDimensionMock).not.toHaveBeenCalled()

    // 辩论中途取消：立即抛出并停止第 2 轮，总调用 = 首轮 2 + 首席辩论 1 = 3
    const midController = new AbortController()
    reviewChapterDimensionMock.mockImplementation(async ({ llmConfig, debateSuffix }) => {
      if (debateSuffix) {
        midController.abort()
        const abortErr = new Error("Request cancelled")
        abortErr.name = "AbortError"
        throw abortErr
      }
      return {
        dimensionKey: "thrill",
        score: Number(llmConfig.model.replace(/[^\d.]/g, "")) || 5,
        status: "pass",
        summary: "init",
        thinking: "",
        issues: [],
      }
    })
    await expect(
      runDimensionConsensus({
        models: [cfg("m6"), cfg("m8")],
        dimension,
        contextPack: {} as never,
        chapterContent: "章",
        debateRounds: 3,
        signal: midController.signal,
      }),
    ).rejects.toThrow()
    expect(reviewChapterDimensionMock).toHaveBeenCalledTimes(3)

    // 辩论非 Error 异常降级 + 无 signal 下抛 AbortError 仍立即上抛
    reviewChapterDimensionMock.mockReset()
    let debateAttempt = 0
    reviewChapterDimensionMock.mockImplementation(async ({ debateSuffix }) => {
      if (debateSuffix) {
        debateAttempt += 1
        if (debateAttempt === 1) throw "raw-debate-error"
        return { dimensionKey: "thrill", score: 8, status: "pass", summary: "ok", thinking: "", issues: [] }
      }
      return { dimensionKey: "thrill", score: 7, status: "pass", summary: "init", thinking: "", issues: [] }
    })
    const nonErrOut = await runDimensionConsensus({
      models: [cfg("m6"), cfg("m8")],
      dimension,
      contextPack: {} as never,
      chapterContent: "章",
      debateRounds: 1,
    })
    expect(nonErrOut.result.score).toBeGreaterThan(0)

    const cancelNoSignal = new Error("Request cancelled")
    cancelNoSignal.name = "AbortError"
    reviewChapterDimensionMock.mockReset()
    reviewChapterDimensionMock.mockImplementation(async ({ debateSuffix }) => {
      if (debateSuffix) throw cancelNoSignal
      return { dimensionKey: "thrill", score: 7, status: "pass", summary: "init", thinking: "", issues: [] }
    })
    await expect(
      runDimensionConsensus({
        models: [cfg("m6"), cfg("m8")],
        dimension,
        contextPack: {} as never,
        chapterContent: "章",
        debateRounds: 1,
      }),
    ).rejects.toThrow("Request cancelled")
  })

  it("P3-B2: 辩论轮在 debateSuffix 注入有界正典摘要", async () => {
    const capturedDebateSuffixes: string[] = []
    reviewChapterDimensionMock.mockImplementation(async ({ debateSuffix }) => {
      if (debateSuffix) capturedDebateSuffixes.push(debateSuffix)
      return {
        dimensionKey: "consistency",
        score: debateSuffix ? 8.0 : 7.5,
        status: "pass",
        summary: debateSuffix ? "aligned" : "init",
        thinking: "",
        issues: [],
      }
    })

    await runDimensionConsensus({
      models: [cfg("m7"), cfg("m8")],
      dimension: SIX_REVIEW_DIMENSIONS.consistency,
      contextPack: {
        canonRulesBase: "灵气枯竭时代严禁瞬移法术",
        mustAvoid: "不可提前揭露小晴身份",
        outline: "第8章：祠堂核对族谱",
      } as never,
      chapterContent: "章",
      debateRounds: 1,
    })

    expect(capturedDebateSuffixes).toHaveLength(2)
    for (const suffix of capturedDebateSuffixes) {
      expect(suffix).toContain("【正典约束摘要（互评对齐基线）】")
      expect(suffix).toContain("灵气枯竭时代严禁瞬移法术")
      expect(suffix).toContain("不可提前揭露小晴身份")
    }
  })

  it("STD-W2-03: traceRunId 同步透传至首轮评审与全部辩论轮 reviewChapterDimension", async () => {
    reviewChapterDimensionMock.mockImplementation(async ({ debateSuffix }) => ({
      dimensionKey: "consistency",
      score: 8.5,
      status: "pass",
      summary: debateSuffix ? "consensus-ok" : "init",
      thinking: "",
      issues: [],
    }))

    await runDimensionConsensus({
      models: [cfg("m7"), cfg("m8")],
      dimension: SIX_REVIEW_DIMENSIONS.consistency,
      contextPack: {} as never,
      chapterContent: "章",
      debateRounds: 1,
      traceRunId: "run-consensus-trace",
    })

    expect(reviewChapterDimensionMock).toHaveBeenCalledTimes(4)
    for (const [args] of reviewChapterDimensionMock.mock.calls) {
      expect(args).toMatchObject({ traceRunId: "run-consensus-trace" })
    }
  })

  it("W1-4: normalizeModelFamily 与 detectSameModelFamilyWarning 识别同族自评并挂共识元数据", async () => {
    expect(normalizeModelFamily("claude-sonnet-4-6")).toBe("claude")
    expect(normalizeModelFamily("openai/gpt-5.2")).toBe("gpt")
    expect(normalizeModelFamily("deepseek-reasoner")).toBe("deepseek")
    expect(normalizeModelFamily("gemini-2.5-pro")).toBe("gemini")
    expect(normalizeModelFamily("qwen3-max")).toBe("qwen")
    expect(normalizeModelFamily("unknown-custom-box")).toBeNull()
    expect(normalizeModelFamily("")).toBeNull()

    const allSame = detectSameModelFamilyWarning("claude-sonnet-4-6", ["anthropic/claude-opus-4-6"])
    expect(allSame?.allSameFamily).toBe(true)
    expect(allSame?.writerFamily).toBe("claude")

    const partialSame = detectSameModelFamilyWarning("gpt-4o", ["gpt-5", "claude-sonnet-4-6"])
    expect(partialSame?.allSameFamily).toBe(false)
    expect(partialSame?.matchedModels).toEqual(["gpt-5"])

    expect(detectSameModelFamilyWarning("claude-sonnet-4-6", ["deepseek-chat"])).toBeNull()
    expect(detectSameModelFamilyWarning("unknown-model", ["claude-sonnet-4-6"])).toBeNull()
    expect(detectSameModelFamilyWarning("claude-sonnet-4-6", ["  "])).toBeNull()

    reviewChapterDimensionMock.mockResolvedValue({
      dimensionKey: "thrill",
      score: 8.5,
      status: "pass",
      summary: "ok",
      thinking: "",
      issues: [],
    })
    const consensusOut = await runDimensionConsensus({
      models: [cfg("claude-opus-4-6"), cfg("claude-sonnet-4-6")],
      dimension: SIX_REVIEW_DIMENSIONS.thrill,
      contextPack: {} as never,
      chapterContent: "章",
      debateRounds: 0,
      writerModel: "claude-sonnet-4-6",
    })
    expect(consensusOut.sameModelFamilyWarning?.writerFamily).toBe("claude")
    expect(consensusOut.sameModelFamilyWarning?.allSameFamily).toBe(true)

    // 省略 writerModel 时回退 novelConfig.polishModel，并容忍 reviewModels 含 undefined
    expect(detectSameModelFamilyWarning("claude-sonnet-4-6", [undefined, null])).toBeNull()
    const fallbackOut = await runDimensionConsensus({
      models: [cfg("claude-opus-4-6"), cfg("deepseek-chat")],
      dimension: SIX_REVIEW_DIMENSIONS.thrill,
      contextPack: {} as never,
      chapterContent: "章",
      debateRounds: 0,
      novelConfig: { ...DEFAULT_NOVEL_CONFIG, polishModel: "claude-sonnet-4-6" },
    })
    expect(fallbackOut.sameModelFamilyWarning?.allSameFamily).toBe(false)
    expect(fallbackOut.sameModelFamilyWarning?.matchedModels).toEqual(["claude-opus-4-6"])
  })

  it("辩论轮中止信号与 promptCacheKey 透传全分支覆盖", async () => {
    // 1) 首轮后、辩论前 abort
    const ac1 = new AbortController()
    reviewChapterDimensionMock.mockImplementation(async () => {
      ac1.abort()
      return { dimensionKey: "thrill", score: 8, status: "pass", summary: "s", thinking: "", issues: [] }
    })
    await expect(
      runDimensionConsensus({
        models: [cfg("m1"), cfg("m2")],
        dimension: SIX_REVIEW_DIMENSIONS.thrill,
        contextPack: {} as never,
        chapterContent: "章",
        debateRounds: 1,
        signal: ac1.signal,
      }),
    ).rejects.toThrow("已停止生成")

    // 2) 辩论中 reviewChapterDimension 返回后 abort
    const ac2 = new AbortController()
    reviewChapterDimensionMock.mockImplementation(async ({ debateSuffix }) => {
      if (debateSuffix) ac2.abort()
      return { dimensionKey: "thrill", score: 8, status: "pass", summary: "s", thinking: "", issues: [] }
    })
    await expect(
      runDimensionConsensus({
        models: [cfg("m1"), cfg("m2")],
        dimension: SIX_REVIEW_DIMENSIONS.thrill,
        contextPack: {} as never,
        chapterContent: "章",
        debateRounds: 1,
        signal: ac2.signal,
        promptCacheKey: "pk-debate-1",
      }),
    ).rejects.toThrow("已停止生成")

    // 3) 辩论中抛出取消类异常
    reviewChapterDimensionMock.mockImplementation(async ({ debateSuffix }) => {
      if (debateSuffix) throw new Error("Request was aborted by user")
      return { dimensionKey: "thrill", score: 8, status: "pass", summary: "s", thinking: "", issues: [] }
    })
    const ac3 = new AbortController()
    ac3.abort()
    reviewChapterDimensionMock.mockImplementationOnce(async () => ({
      dimensionKey: "thrill", score: 8, status: "pass", summary: "s", thinking: "", issues: [],
    }))
    await expect(
      runDimensionConsensus({
        models: [cfg("m1"), cfg("m2")],
        dimension: SIX_REVIEW_DIMENSIONS.thrill,
        contextPack: {} as never,
        chapterContent: "章",
        debateRounds: Number.NaN,
        promptCacheKey: "pk-debate-2",
        signal: ac3.signal,
      }),
    ).rejects.toThrow("已停止生成")
  })
})
