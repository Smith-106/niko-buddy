/** deep-chapter-review.ts 行为与 W1-03 回归测试 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { WORLD_SAMPLE_ENTRY_SCHEMA, buildLibraryArtifact, type WorldSampleEntry } from "./asset-library"
import type { ContextPack } from "./context-engine"
import type { DeepChapterGenerationDeps } from "./deep-chapter-generation"
import type { NovelReviewResult } from "./review-adapter"

const preflightMock = vi.hoisted(() =>
  vi.fn<(projectPath: string, chapterNumber?: number, options?: { chapterText?: string }) => Promise<NovelReviewResult[]>>(
    async () => [],
  ),
)

const fsReadFileMock = vi.hoisted(() =>
  vi.fn<(path: string) => Promise<string>>(async () => {
    const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
    err.code = "ENOENT"
    throw err
  }),
)

const loadAssetLibraryArtifactOverride = vi.hoisted(() => ({
  fn: null as null | typeof import("./asset-library-store").loadAssetLibraryArtifact,
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: fsReadFileMock,
  }
})

vi.mock("./asset-library-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./asset-library-store")>()
  return {
    ...actual,
    loadAssetLibraryArtifact: (
      ...args: Parameters<typeof actual.loadAssetLibraryArtifact>
    ) =>
      loadAssetLibraryArtifactOverride.fn
        ? loadAssetLibraryArtifactOverride.fn(...args)
        : actual.loadAssetLibraryArtifact(...args),
  }
})

vi.mock("./review-adapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./review-adapter")>()
  return {
    ...actual,
    runContinuityMechanicalPreflight: (
      projectPath: string,
      chapterNumber?: number,
      options?: { chapterText?: string },
    ) => preflightMock(projectPath, chapterNumber, options),
  }
})

import { runFullReviewWithSixDim } from "./deep-chapter-review"
import { ReviewParseError } from "./review-adapter"

function makeWorldSample(input: Partial<WorldSampleEntry> & { entryId: string }): WorldSampleEntry {
  return WORLD_SAMPLE_ENTRY_SCHEMA.parse({ sourceRef: "world-ref-1", ...input })
}

function makeWorldSampleArtifactJson(entries: WorldSampleEntry[]): string {
  return JSON.stringify(
    buildLibraryArtifact({
      libraryId: "world_sample",
      generatorVersion: "1.0.0",
      generatedAt: "2026-12-01T00:00:00.000Z",
      entries,
    }),
  )
}

describe("deep-chapter-review.ts", () => {
  beforeEach(() => {
    preflightMock.mockReset()
    preflightMock.mockResolvedValue([])
    loadAssetLibraryArtifactOverride.fn = null
    fsReadFileMock.mockReset()
    fsReadFileMock.mockImplementation(async () => {
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
      err.code = "ENOENT"
      throw err
    })
  })

  it("exports runFullReviewWithSixDim", () => {
    expect(runFullReviewWithSixDim).toBeDefined()
  })

  it("W1-03: runFullReviewWithSixDim 向 runContinuityMechanicalPreflight 补传 { chapterText: content } 并透传预检结果", async () => {
    const mechanicalFinding: NovelReviewResult = {
      severity: "warning",
      type: "consistency_mechanical",
      message: "过程库三口诀预检命中",
      evidence: "doesNotKnow:密室密码",
      relatedMemory: "",
      suggestion: "删除越界信息",
    }
    preflightMock.mockResolvedValueOnce([mechanicalFinding])

    const reviewChapter = vi.fn(async (_projectPath, _content, _chapterNumber, options) => {
      options?.onSemanticReviewCompleted?.()
      return [mechanicalFinding]
    })
    const runSixDimensionReview = vi.fn(async () => ({}))
    const deps = {
      buildContextPack: vi.fn(),
      contextPackToPrompt: vi.fn(),
      reviewChapter,
      runSixDimensionReview,
      streamChat: vi.fn(),
    } as unknown as DeepChapterGenerationDeps

    const chapterBody = "苏砚推开铁门，在暴雨中低声念出了密室密码。"
    const out = await runFullReviewWithSixDim(
      chapterBody,
      5,
      "/mock/project",
      deps,
      undefined,
      { task: "审稿第5章" } as unknown as ContextPack,
      {},
    )

    expect(preflightMock).toHaveBeenCalledTimes(1)
    expect(preflightMock).toHaveBeenCalledWith("/mock/project", 5, { chapterText: chapterBody })
    expect(reviewChapter).toHaveBeenCalledWith(
      "/mock/project",
      chapterBody,
      5,
      expect.objectContaining({ injectedContinuityResults: [mechanicalFinding] }),
    )
    expect(runSixDimensionReview).toHaveBeenCalledWith(
      expect.objectContaining({ priorReviewResults: [mechanicalFinding] }),
    )
    expect(out.semanticReviewCompleted).toBe(true)
    expect(out.reviewResults).toEqual([mechanicalFinding])
  })

  it("R2-W09: 第 9 参 runtimeConfig（novelConfig / llmConfig）透传给 reviewChapter 与 runSixDimensionReview", async () => {
    const reviewChapter = vi.fn(async (_projectPath, _content, _chapterNumber, options) => {
      options?.onSemanticReviewCompleted?.()
      return []
    })
    const runSixDimensionReview = vi.fn(async () => ({}))
    const deps = {
      buildContextPack: vi.fn(),
      contextPackToPrompt: vi.fn(),
      reviewChapter,
      runSixDimensionReview,
      streamChat: vi.fn(),
    } as unknown as DeepChapterGenerationDeps

    const injectedNovel = { deepChapterReview: true, searchTopK: 8 } as never
    const injectedLlm = { provider: "openai", apiKey: "sk-di", model: "gpt-4o", ollamaUrl: "", customEndpoint: "", maxContextSize: 128000 } as never

    await runFullReviewWithSixDim(
      "章节正文",
      6,
      "/mock/project",
      deps,
      undefined,
      { task: "审稿第6章" } as unknown as ContextPack,
      {},
      "xuanhuan",
      { novelConfig: injectedNovel, llmConfig: injectedLlm },
    )

    expect(reviewChapter).toHaveBeenCalledWith(
      "/mock/project",
      "章节正文",
      6,
      expect.objectContaining({
        novelConfig: injectedNovel,
        llmConfig: injectedLlm,
        genre: "xuanhuan",
      }),
    )
    expect(runSixDimensionReview).toHaveBeenCalledWith(
      expect.objectContaining({
        novelConfig: injectedNovel,
        llmConfig: injectedLlm,
      }),
    )
  })

  it("W2-1: runFullReviewWithSixDim 并发执行 BookRules preflight 并透传 injectedBookRulesResults 与 6-dim priorReviewResults", async () => {
    const continuityFinding: NovelReviewResult = {
      severity: "warning",
      type: "consistency_mechanical",
      message: "连续性预检命中",
      evidence: "doesNotKnow:秘宝口诀",
      relatedMemory: "",
      suggestion: "删除越界线索",
    }
    preflightMock.mockResolvedValueOnce([continuityFinding])
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path === "/mock/project/.novel/book-rules.json") {
        return JSON.stringify({
          version: "1.0",
          prohibitions: ["现代热武器"],
          allowedDeviations: [],
        })
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
      err.code = "ENOENT"
      throw err
    })

    const reviewChapter = vi.fn(async (_projectPath, _content, _chapterNumber, options) => {
      options?.onSemanticReviewCompleted?.()
      return [
        ...(options?.injectedContinuityResults ?? []),
        ...(options?.injectedBookRulesResults ?? []),
      ]
    })
    const runSixDimensionReview = vi.fn(async () => ({}))
    const deps = {
      buildContextPack: vi.fn(),
      contextPackToPrompt: vi.fn(),
      reviewChapter,
      runSixDimensionReview,
      streamChat: vi.fn(),
    } as unknown as DeepChapterGenerationDeps

    const chapterBody = "主角从袖中掏出了一把现代热武器。"
    const out = await runFullReviewWithSixDim(
      chapterBody,
      5,
      "/mock/project",
      deps,
      undefined,
      { task: "审稿第5章" } as unknown as ContextPack,
      {},
    )

    const expectedBookRule = expect.objectContaining({
      severity: "error",
      type: "consistency_mechanical",
      evidence: "prohibition_hit: 现代热武器",
      relatedMemory: ".novel/book-rules.json",
    })
    expect(reviewChapter).toHaveBeenCalledWith(
      "/mock/project",
      chapterBody,
      5,
      expect.objectContaining({
        injectedContinuityResults: [continuityFinding],
        injectedBookRulesResults: [expectedBookRule],
      }),
    )
    expect(runSixDimensionReview).toHaveBeenCalledWith(
      expect.objectContaining({
        priorReviewResults: [continuityFinding, expectedBookRule],
      }),
    )
    expect(out.reviewResults).toEqual([continuityFinding, expectedBookRule])
  })

  it("STD-W2-03: 仅在 runtimeConfig.traceRunId 存在时向 reviewChapter 与 runSixDimensionReview 透传", async () => {
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      options?.onSemanticReviewCompleted?.()
      return []
    })
    const runSixDimensionReview = vi.fn(async (_opts?: Record<string, unknown>) => ({}))
    const deps = {
      buildContextPack: vi.fn(),
      contextPackToPrompt: vi.fn(),
      reviewChapter,
      runSixDimensionReview,
      streamChat: vi.fn(),
    } as unknown as DeepChapterGenerationDeps

    await runFullReviewWithSixDim(
      "正文",
      6,
      "/mock/project",
      deps,
      undefined,
      { task: "审稿" } as unknown as ContextPack,
      {},
      undefined,
      { traceRunId: "run-full-review-6" },
    )
    expect(reviewChapter.mock.calls[0]?.[3]).toMatchObject({ traceRunId: "run-full-review-6" })
    expect(runSixDimensionReview.mock.calls[0]?.[0]).toMatchObject({ traceRunId: "run-full-review-6" })

    reviewChapter.mockClear()
    runSixDimensionReview.mockClear()
    await runFullReviewWithSixDim(
      "正文",
      6,
      "/mock/project",
      deps,
      undefined,
      { task: "审稿" } as unknown as ContextPack,
      {},
    )
    expect("traceRunId" in (reviewChapter.mock.calls[0]?.[3] ?? {})).toBe(false)
    expect("traceRunId" in (runSixDimensionReview.mock.calls[0]?.[0] ?? {})).toBe(false)
  })

  it("W4-13-3: 有世界样本且命中硬/软约束时，通过 buildWorldConstraintPack + runRuleStack 合并进 priorMechanicalResults 与 reviewResults", async () => {
    const continuityFinding: NovelReviewResult = {
      severity: "warning",
      type: "consistency_mechanical",
      message: "连续性预检命中",
      evidence: "doesNotKnow:秘宝口诀",
      relatedMemory: "",
      suggestion: "删除越界线索",
    }
    preflightMock.mockResolvedValueOnce([continuityFinding])
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path === "/mock/project/.novel/book-rules.json") {
        return JSON.stringify({
          version: "1.0",
          prohibitions: ["现代热武器"],
          allowedDeviations: [],
        })
      }
      if (path === "/mock/project/.novel/asset-library/world_sample.json") {
        return makeWorldSampleArtifactJson([
          makeWorldSample({
            entryId: "ws-w4-1",
            transferableConstraints: ["forbid:钢铁", "require:灵气"],
            softConstraints: ["forbid:霓虹灯"],
          }),
        ])
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
      err.code = "ENOENT"
      throw err
    })

    const reviewChapter = vi.fn(async (_projectPath, _content, _chapterNumber, options) => {
      options?.onSemanticReviewCompleted?.()
      return [
        ...(options?.injectedContinuityResults ?? []),
        ...(options?.injectedBookRulesResults ?? []),
        ...(options?.injectedWorldConstraintResults ?? []),
      ]
    })
    const runSixDimensionReview = vi.fn(async () => ({}))
    const deps = {
      buildContextPack: vi.fn(),
      contextPackToPrompt: vi.fn(),
      reviewChapter,
      runSixDimensionReview,
      streamChat: vi.fn(),
    } as unknown as DeepChapterGenerationDeps

    const chapterBody = "他掏出钢铁战衣与现代热武器，走过霓虹灯闪烁的街道。"
    const out = await runFullReviewWithSixDim(
      chapterBody,
      7,
      "/mock/project",
      deps,
      undefined,
      { task: "审稿第7章" } as unknown as ContextPack,
      {},
    )

    const expectedBookRule = expect.objectContaining({
      severity: "error",
      type: "consistency_mechanical",
      evidence: "prohibition_hit: 现代热武器",
      relatedMemory: ".novel/book-rules.json",
    })
    const expectedHardForbid = expect.objectContaining({
      severity: "error",
      type: "consistency_mechanical",
      evidence: "world-hard:ws-w4-1:0",
      relatedMemory: ".novel/asset-library/world_sample.json",
      message: expect.stringContaining("ws-w4-1"),
      suggestion: "违反世界样本硬约束，请修改正文使其满足世界观设定约束",
    })
    const expectedHardRequire = expect.objectContaining({
      severity: "error",
      type: "consistency_mechanical",
      evidence: "world-hard:ws-w4-1:1",
      relatedMemory: ".novel/asset-library/world_sample.json",
      message: expect.stringContaining("灵气"),
    })
    const expectedSoftForbid = expect.objectContaining({
      severity: "warning",
      type: "consistency_mechanical",
      evidence: "world-soft:ws-w4-1:0",
      relatedMemory: ".novel/asset-library/world_sample.json",
      message: expect.stringContaining("霓虹灯"),
      suggestion: "触发世界样本软约束提示，请核对世界观设定一致性",
    })

    expect(reviewChapter).toHaveBeenCalledWith(
      "/mock/project",
      chapterBody,
      7,
      expect.objectContaining({
        injectedContinuityResults: [continuityFinding],
        injectedBookRulesResults: [expectedBookRule],
      }),
    )
    expect(runSixDimensionReview).toHaveBeenCalledWith(
      expect.objectContaining({
        priorReviewResults: [
          continuityFinding,
          expectedBookRule,
          expectedHardForbid,
          expectedHardRequire,
          expectedSoftForbid,
        ],
      }),
    )
    expect(reviewChapter).toHaveBeenCalledWith(
      "/mock/project",
      chapterBody,
      7,
      expect.objectContaining({
        injectedWorldConstraintResults: [
          expectedHardForbid,
          expectedHardRequire,
          expectedSoftForbid,
        ],
      }),
    )
    expect(out.reviewResults).toEqual([
      continuityFinding,
      expectedBookRule,
      expectedHardForbid,
      expectedHardRequire,
      expectedSoftForbid,
    ])
  })

  it("W4-13-3: 有世界样本但正文完全合规时，不产生世界约束违规 finding", async () => {
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path === "/mock/project/.novel/asset-library/world_sample.json") {
        return makeWorldSampleArtifactJson([
          makeWorldSample({
            entryId: "ws-clean",
            transferableConstraints: ["forbid:钢铁", "require:灵气"],
            softConstraints: ["forbid:霓虹灯"],
          }),
        ])
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
      err.code = "ENOENT"
      throw err
    })

    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      options?.onSemanticReviewCompleted?.()
      return []
    })
    const runSixDimensionReview = vi.fn(async () => ({}))
    const deps = {
      buildContextPack: vi.fn(),
      contextPackToPrompt: vi.fn(),
      reviewChapter,
      runSixDimensionReview,
      streamChat: vi.fn(),
    } as unknown as DeepChapterGenerationDeps

    const out = await runFullReviewWithSixDim(
      "山间灵气缭绕，少年御剑而行。",
      8,
      "/mock/project",
      deps,
      undefined,
      { task: "审稿第8章" } as unknown as ContextPack,
      {},
    )

    expect(runSixDimensionReview).toHaveBeenCalledWith(
      expect.objectContaining({ priorReviewResults: [] }),
    )
    expect(out.reviewResults).toEqual([])
  })

  it("W4-13-3: 世界样本仅命中软约束时仅产出 warning，且在无 runSixDimensionReview 时仍进入 reviewResults", async () => {
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path === "/mock/project/.novel/asset-library/world_sample.json") {
        return makeWorldSampleArtifactJson([
          makeWorldSample({
            entryId: "ws-soft-only",
            transferableConstraints: ["require:古剑"],
            softConstraints: ["forbid:细雨"],
          }),
        ])
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
      err.code = "ENOENT"
      throw err
    })

    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => [
      ...(options?.injectedWorldConstraintResults ?? []),
    ])
    const deps = {
      buildContextPack: vi.fn(),
      contextPackToPrompt: vi.fn(),
      reviewChapter,
      streamChat: vi.fn(),
    } as unknown as DeepChapterGenerationDeps

    const out = await runFullReviewWithSixDim(
      "细雨中，他拔出了腰间的古剑。",
      9,
      "/mock/project",
      deps,
      undefined,
      { task: "审稿第9章" } as unknown as ContextPack,
      {},
    )

    expect(out.reviewResults).toEqual([
      expect.objectContaining({
        severity: "warning",
        type: "consistency_mechanical",
        evidence: "world-soft:ws-soft-only:0",
        relatedMemory: ".novel/asset-library/world_sample.json",
      }),
    ])
  })

  it("W4-13-3: 世界样本 JSON 损坏或守恒失配时静默降级为空数组不阻断审稿", async () => {
    for (const payload of [
      "{not-valid-json",
      JSON.stringify({
        ...JSON.parse(makeWorldSampleArtifactJson([makeWorldSample({ entryId: "ws-tampered", transferableConstraints: ["forbid:禁忌词"] })])),
        contentHash: "deadbeef",
      }),
    ]) {
      fsReadFileMock.mockImplementation(async (path: string) => {
        if (path === "/mock/project/.novel/asset-library/world_sample.json") {
          return payload
        }
        const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
        err.code = "ENOENT"
        throw err
      })

      const reviewChapter = vi.fn(async () => [])
      const runSixDimensionReview = vi.fn(async () => ({}))
      const deps = {
        buildContextPack: vi.fn(),
        contextPackToPrompt: vi.fn(),
        reviewChapter,
        runSixDimensionReview,
        streamChat: vi.fn(),
      } as unknown as DeepChapterGenerationDeps

      const out = await runFullReviewWithSixDim(
        "正文包含禁忌词。",
        10,
        "/mock/project",
        deps,
        undefined,
        { task: "审稿第10章" } as unknown as ContextPack,
        {},
      )

      expect(runSixDimensionReview).toHaveBeenCalledWith(
        expect.objectContaining({ priorReviewResults: [] }),
      )
      expect(out.reviewResults).toEqual([])
    }
  })

  it("W4-13-3: loadAssetLibraryArtifact 抛错时记录 warn 诊断并降级为空数组继续审稿", async () => {
    loadAssetLibraryArtifactOverride.fn = vi.fn(async () => {
      throw new Error("asset store I/O error")
    })
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const reviewChapter = vi.fn(async () => [])
      const runSixDimensionReview = vi.fn(async () => ({}))
      const deps = {
        buildContextPack: vi.fn(),
        contextPackToPrompt: vi.fn(),
        reviewChapter,
        runSixDimensionReview,
        streamChat: vi.fn(),
      } as unknown as DeepChapterGenerationDeps

      const out = await runFullReviewWithSixDim(
        "普通章节正文",
        11,
        "/mock/project",
        deps,
        undefined,
        { task: "审稿第11章" } as unknown as ContextPack,
        {},
      )

      expect(runSixDimensionReview).toHaveBeenCalledWith(
        expect.objectContaining({ priorReviewResults: [] }),
      )
      expect(out.reviewResults).toEqual([])
      const logged = warnSpy.mock.calls.map((c) => c.map(String).join(" ")).join("\n")
      expect(logged).toContain("World constraint preflight degraded (non-blocking)")
      expect(logged).toContain("asset store I/O error")
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("STD-W4-11: reviewChapter 抛出 ReviewParseError 时保留 P0 世界约束、连贯性与书规预检结果", async () => {
    const continuityFinding: NovelReviewResult = {
      severity: "error",
      type: "consistency_mechanical",
      message: "连贯性P0违规",
      evidence: "missing-prop",
      relatedMemory: "",
      suggestion: "补齐前置伏笔",
    }
    preflightMock.mockResolvedValue([continuityFinding])

    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path === "/mock/project/.novel/asset-library/world_sample.json") {
        return makeWorldSampleArtifactJson([
          makeWorldSample({
            entryId: "ws-parse-err",
            transferableConstraints: ["forbid:热武器"],
          }),
        ])
      }
      if (path === "/mock/project/.novel/book-rules.json") {
        return JSON.stringify({
          rules: [{ id: "br-parse-err", type: "forbid_word", severity: "error", pattern: "量子枪", description: "禁现代热兵器" }],
        })
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
      err.code = "ENOENT"
      throw err
    })

    const reviewChapter = vi.fn(async () => {
      throw new ReviewParseError("not-json", "Unexpected token n in JSON")
    })
    const deps = {
      buildContextPack: vi.fn(),
      contextPackToPrompt: vi.fn(),
      reviewChapter,
      streamChat: vi.fn(),
    } as unknown as DeepChapterGenerationDeps

    const out = await runFullReviewWithSixDim(
      "他抽出量子枪与热武器，直指门外。",
      12,
      "/mock/project",
      deps,
      undefined,
      { task: "审稿第12章" } as unknown as ContextPack,
      {},
    )

    expect(out.reviewParseFailed).toBe(true)
    expect(out.semanticReviewCompleted).toBe(false)
    expect(out.reviewResults.some((r) => r.type === "consistency_mechanical" && r.severity === "error" && r.evidence === "world-hard:ws-parse-err:0")).toBe(true)
    expect(out.reviewResults.some((r) => r.type === "consistency_mechanical" && r.evidence === "missing-prop")).toBe(true)
    expect(out.reviewResults.some((r) => r.type === "review_parse_failed")).toBe(true)
  })
})
