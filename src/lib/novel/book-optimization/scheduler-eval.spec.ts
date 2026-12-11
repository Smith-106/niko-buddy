// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import { createEmptyDecisionGate, type DeepChapterDecisionGates } from "../deep-chapter-decision-gates"

const mocks = vi.hoisted(() => ({
  buildContextPack: vi.fn(),
  evaluateChapterGates: vi.fn(),
  getOptionalWikiState: vi.fn(),
}))

vi.mock("../context-engine", () => ({
  buildContextPack: mocks.buildContextPack,
}))

vi.mock("../chapter-gate-evaluation", () => ({
  evaluateChapterGates: mocks.evaluateChapterGates,
}))

vi.mock("../host-port", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../host-port")>()
  return {
    ...actual,
    getOptionalWikiState: mocks.getOptionalWikiState,
  }
})

import { defaultEvaluateChapter } from "./scheduler-eval"
import { createBookOptimizationPresetPolicy } from "./types"

const LLM_CONFIG: LlmConfig = {
  provider: "openai",
  apiKey: "test-key",
  model: "test-model",
  ollamaUrl: "",
  customEndpoint: "https://example.invalid/v1",
  maxContextSize: 128000,
}

function makePassingDecisionGates(): DeepChapterDecisionGates {
  return {
    consistency: { ...createEmptyDecisionGate(), status: "passed", verdict: "pass" },
    anti_ai: { ...createEmptyDecisionGate(), status: "passed", verdict: "pass" },
    quality: { ...createEmptyDecisionGate(), status: "passed", verdict: "pass" },
    overall: "pass",
  }
}

describe("scheduler-eval defaultEvaluateChapter (REV2-014)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getOptionalWikiState.mockReturnValue(undefined)
    mocks.buildContextPack.mockResolvedValue({
      summary: "",
      entries: [],
      tokenCount: 0,
    })
    mocks.evaluateChapterGates.mockResolvedValue({
      decisionGates: makePassingDecisionGates(),
      dimensionResults: undefined,
      reviewParseFailed: false,
      semanticReviewCompleted: true,
    })
  })

  it.each(["block", "warn", "off"] as const)(
    "constructs effective novelConfig with deepChapterReview=true and antiAiMode=%s when options.novelConfig is undefined",
    async (p1Mode) => {
      const policy = {
        ...createBookOptimizationPresetPolicy("legacy_polish"),
        p1: { mode: p1Mode, useDeAiSkill: true },
      }

      await defaultEvaluateChapter({
        projectPath: "/test-novel",
        chapterNumber: 3,
        content: "雨夜深巷，他收起长刀，缓步推开客栈木门。",
        policy,
        llmConfig: LLM_CONFIG,
        novelConfig: undefined,
        bookRules: null,
      })

      expect(mocks.buildContextPack).toHaveBeenCalledTimes(1)
      const contextPackOptions = mocks.buildContextPack.mock.calls[0]?.[3] as {
        novelConfig?: NovelConfig
      }
      expect(contextPackOptions?.novelConfig).toBeDefined()
      expect(contextPackOptions?.novelConfig?.deepChapterReview).toBe(true)
      expect(contextPackOptions?.novelConfig?.antiAiMode).toBe(p1Mode)

      expect(mocks.evaluateChapterGates).toHaveBeenCalledTimes(1)
      const gateCall = mocks.evaluateChapterGates.mock.calls[0]?.[0] as {
        novelConfig?: NovelConfig
        genre?: string
      }
      expect(gateCall.novelConfig).toBeDefined()
      expect(gateCall.novelConfig?.deepChapterReview).toBe(true)
      expect(gateCall.novelConfig?.antiAiMode).toBe(p1Mode)
      expect(gateCall.novelConfig?.chapterTargetChars).toBe(DEFAULT_NOVEL_CONFIG.chapterTargetChars)
    },
  )

  it("falls back to host wikiStore novelConfig when options.novelConfig is omitted while still forcing deepChapterReview and policy.p1.mode", async () => {
    mocks.getOptionalWikiState.mockReturnValue({
      novelConfig: {
        ...DEFAULT_NOVEL_CONFIG,
        genre: "悬疑",
        reviewModel: "wiki-review-model",
        deepChapterReview: false,
        antiAiMode: "off",
      },
    })

    const policy = {
      ...createBookOptimizationPresetPolicy("legacy_polish"),
      p1: { mode: "block" as const, useDeAiSkill: true },
    }

    await defaultEvaluateChapter({
      projectPath: "/test-novel",
      chapterNumber: 4,
      content: "旧钟敲响十二下，密室门后传来轻微的纸页翻动声。",
      policy,
      llmConfig: LLM_CONFIG,
      novelConfig: undefined,
      bookRules: null,
    })

    const gateCall = mocks.evaluateChapterGates.mock.calls[0]?.[0] as {
      novelConfig?: NovelConfig
      genre?: string
    }
    expect(gateCall.genre).toBe("悬疑")
    expect(gateCall.novelConfig?.reviewModel).toBe("wiki-review-model")
    expect(gateCall.novelConfig?.deepChapterReview).toBe(true)
    expect(gateCall.novelConfig?.antiAiMode).toBe("block")
  })

  it("preserves caller novelConfig fields while overriding deepChapterReview=true and antiAiMode=policy.p1.mode", async () => {
    mocks.getOptionalWikiState.mockReturnValue({
      novelConfig: {
        ...DEFAULT_NOVEL_CONFIG,
        genre: "悬疑",
        reviewModel: "wiki-review-model",
      },
    })

    const callerNovelConfig: NovelConfig = {
      ...DEFAULT_NOVEL_CONFIG,
      genre: "玄幻",
      reviewModel: "caller-review-model",
      deepChapterReview: false,
      antiAiMode: "off",
    }
    const policy = {
      ...createBookOptimizationPresetPolicy("serial_threshold_repair"),
      p1: { mode: "warn" as const, useDeAiSkill: false },
    }

    await defaultEvaluateChapter({
      projectPath: "/test-novel",
      chapterNumber: 5,
      content: "剑意破空，山巅云海瞬间裂作两半。",
      policy,
      llmConfig: LLM_CONFIG,
      novelConfig: callerNovelConfig,
      bookRules: null,
    })

    const gateCall = mocks.evaluateChapterGates.mock.calls[0]?.[0] as {
      novelConfig?: NovelConfig
      genre?: string
    }
    expect(gateCall.genre).toBe("玄幻")
    expect(gateCall.novelConfig?.reviewModel).toBe("caller-review-model")
    expect(gateCall.novelConfig?.deepChapterReview).toBe(true)
    expect(gateCall.novelConfig?.antiAiMode).toBe("warn")
  })
})
