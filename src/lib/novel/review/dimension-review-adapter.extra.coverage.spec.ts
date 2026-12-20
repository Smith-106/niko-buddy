import { describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/types/app-config"
import type { ContextPack } from "../context/context-engine"

const streamChatMock = vi.hoisted(() => vi.fn())

vi.mock("@/lib/llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-client")>()
  return {
    ...actual,
    streamChat: streamChatMock,
    streamChatWithFailover: streamChatMock,
  }
})

import {
  SIX_REVIEW_DIMENSIONS,
  dimensionResultsToReviewResults,
  reviewChapterDimension,
  type DimensionReviewResult,
} from "./dimension-review-adapter"

describe("dimension-review-adapter extra branch coverage", () => {
  it("covers executionFailed empty summary/issues and exitViolation empty summary branches", () => {
    const failed: DimensionReviewResult = {
      dimensionKey: "thrill",
      score: 0,
      status: "error",
      summary: "   ",
      thinking: "",
      issues: [],
      executionFailed: true,
    }
    const emptySummaryAllDropped: DimensionReviewResult = {
      dimensionKey: "pacing",
      score: 7.5,
      status: "low",
      summary: "   ",
      thinking: "",
      issues: [
        {
          dimensionKey: "pacing",
          severity: "warning",
          type: "pacing",
          message: "no evidence",
          evidence: "",
          relatedMemory: "",
          suggestion: "",
        },
      ],
    }
    const emptySummaryNoIssues: DimensionReviewResult = {
      dimensionKey: "pull",
      score: 7.5,
      status: "low",
      summary: "   ",
      thinking: "",
      issues: [],
    }

    const results = dimensionResultsToReviewResults(
      {
        thrill: failed,
        pacing: emptySummaryAllDropped,
        pull: emptySummaryNoIssues,
      },
      "正文内容非常完整。",
    )
    expect(results.some((r) => r.relatedMemory === "dimension-execution-failed")).toBe(true)
    expect(results.filter((r) => r.severity === "warning").length).toBeGreaterThanOrEqual(3)
  })

  it("covers reviewChapterDimension with canonPool and debateSuffix", async () => {
    streamChatMock.mockImplementationOnce(async (_cfg: unknown, _msgs: unknown, cb: { onToken?: (t: string) => void; onDone?: () => void }) => {
      cb.onToken?.(JSON.stringify({ score: 9.2, status: "pass", summary: "优秀", issues: [] }))
      cb.onDone?.()
    })

    const res = await reviewChapterDimension({
      llmConfig: { provider: "openai", model: "gpt-4o", apiKey: "k" } as LlmConfig,
      contextPack: { task: "审第1章", canonRules: "固定铁律\n动态铁律", canonRulesBase: "固定铁律" } as ContextPack,
      chapterContent: "第一章正文内容。",
      dimension: SIX_REVIEW_DIMENSIONS.consistency,
      canonPool: {
        version: 1,
        text: "## 正典热池\n固定铁律",
        fingerprint: "a".repeat(64),
        estimatedTokens: 20,
      } as never,
      debateSuffix: "\n请复核分歧点。",
    })
    expect(res.score).toBe(9.2)
  })
})
