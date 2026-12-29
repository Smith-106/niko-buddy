// SPDX-License-Identifier: GPL-3.0-only

import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  createDirectory: vi.fn(async (..._args: unknown[]) => undefined),
  fileExists: vi.fn(async (..._args: unknown[]) => false),
  listDirectory: vi.fn(async (..._args: unknown[]) => [] as Array<Record<string, unknown>>),
  readFile: vi.fn(async (..._args: unknown[]) => ""),
  writeFilesAtomic: vi.fn(async (..._args: unknown[]) => undefined),
  buildWikiGraph: vi.fn(async (..._args: unknown[]) => ({
    nodes: [] as Array<Record<string, unknown>>,
    communities: [] as Array<Record<string, unknown>>,
  })),
  streamChatManaged: vi.fn(),
  indexCommunitySummary: vi.fn(async (..._args: unknown[]) => undefined),
  searchByEmbedding: vi.fn(async (..._args: unknown[]) => [] as Array<Record<string, unknown>>),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    createDirectory: (...args: unknown[]) => mocks.createDirectory(...args),
    fileExists: (...args: unknown[]) => mocks.fileExists(...args),
    listDirectory: (...args: unknown[]) => mocks.listDirectory(...args),
    readFile: (...args: unknown[]) => mocks.readFile(...args),
    writeFilesAtomic: (...args: unknown[]) => mocks.writeFilesAtomic(...args),
  }
})

vi.mock("@/lib/wiki-graph", () => ({
  buildWikiGraph: (...args: unknown[]) => mocks.buildWikiGraph(...args),
}))

vi.mock("@/lib/llm-stream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-stream")>()
  return {
    ...actual,
    streamChatManaged: (...args: unknown[]) => mocks.streamChatManaged(...args),
  }
})

vi.mock("@/lib/embedding", () => ({
  indexCommunitySummary: (...args: unknown[]) => mocks.indexCommunitySummary(...args),
  searchByEmbedding: (...args: unknown[]) => mocks.searchByEmbedding(...args),
}))

vi.mock("@/lib/novel/host-port", () => ({
  getWikiStorePort: () => ({
    getState: () => ({
      offlineMode: false,
      embeddingConfig: { enabled: true, model: "bge-m3" },
      novelConfig: { communitySummaryEnabled: true, communitySummaryInterval: 5 },
    }),
  }),
}))

import {
  generateCommunitySummariesForChapter,
  generateSingleCommunitySummary,
  loadPersistedCommunitySummaries,
  searchCommunitySummaries,
  shouldRebuildCommunitySummaries,
} from "@/lib/novel/memory/community-summary"
import type { LlmConfig, NovelConfig } from "@/types/app-config"

const LLM_CFG: LlmConfig = {
  provider: "openai",
  apiKey: "k",
  model: "gpt-4o-mini",
  ollamaUrl: "",
  customEndpoint: "http://127.0.0.1:8000/v1",
  maxOutputTokens: 2000,
  maxContextSize: 32000,
}

const NOVEL_CFG = {
  communitySummaryEnabled: true,
  communitySummaryInterval: 5,
} as unknown as NovelConfig

describe("v2.52.0 coverage logic batch 7c", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("covers community-summary invalid manifests, traceRunId, offline search, and aborted chapter generation", async () => {
    expect(shouldRebuildCommunitySummaries(5, NOVEL_CFG)).toBe(true)
    expect(shouldRebuildCommunitySummaries(0, NOVEL_CFG)).toBe(false)

    // Invalid manifest JSON / array / bad record
    mocks.fileExists.mockResolvedValueOnce(true)
    mocks.readFile.mockResolvedValueOnce("{bad json")
    expect((await loadPersistedCommunitySummaries("/proj")).records).toEqual([])

    mocks.fileExists.mockResolvedValueOnce(true)
    mocks.readFile.mockResolvedValueOnce(JSON.stringify({ schemaVersion: 1, vectorSlot: 0, records: [null] }))
    expect((await loadPersistedCommunitySummaries("/proj")).records).toEqual([])

    // Legacy fallback skips corrupt json + truncates long summary
    mocks.fileExists.mockResolvedValueOnce(false)
    mocks.listDirectory.mockResolvedValueOnce([
      { name: "bad.json", path: "/proj/.novel/community-summaries/bad.json", is_dir: false },
      { name: "c1.json", path: "/proj/.novel/community-summaries/c1.json", is_dir: false },
      { name: "c2.json", path: "/proj/.novel/community-summaries/c2.json", is_dir: false },
    ])
    mocks.readFile
      .mockResolvedValueOnce("not-json")
      .mockResolvedValueOnce(
        JSON.stringify({
          communityId: 1,
          summary: "长摘要".repeat(80),
          nodeCount: 5,
          topNodes: ["甲"],
          generatedAt: "2026-12-25T00:00:00.000Z",
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          communityId: 2,
          summary: "第二社区".repeat(40),
          nodeCount: 3,
          topNodes: ["乙"],
          generatedAt: "2026-12-25T00:00:00.000Z",
        }),
      )
    const legacyLoaded = await loadPersistedCommunitySummaries("/proj", { maxChars: 200 })
    expect(legacyLoaded.records).toHaveLength(2)

    // generateSingleCommunitySummary with traceRunId + signal + custom taskPrompts
    mocks.readFile.mockResolvedValueOnce("成员简介内容")
    mocks.streamChatManaged.mockImplementationOnce(async (_cfg, _msgs, cb: { onToken: (s: string) => void; onDone: () => void }) => {
      cb.onToken("叙事摘要结果")
      cb.onDone()
    })
    const ac = new AbortController()
    const single = await generateSingleCommunitySummary(
      { id: 1, nodeCount: 2, cohesion: 0.5, topNodes: ["林远"] },
      [{ id: "n1", label: "林远", type: "character", path: "/proj/wiki/n1.md", linkCount: 3, community: 1 }],
      LLM_CFG,
      ac.signal,
      {
        projectPath: "/proj",
        novelConfig: {
          ...NOVEL_CFG,
          taskPrompts: { summary: { extra: "突出矛盾" } },
        } as unknown as NovelConfig,
        traceRunId: "run-trace-1",
      },
    )
    expect(single).toBe("叙事摘要结果")
    expect(mocks.streamChatManaged).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      { traceRunId: "run-trace-1" },
      { source: "CommunitySummary" },
    )

    // searchCommunitySummaries offlineMode true & false + vectorSlot null
    expect(await searchCommunitySummaries("/proj", "林远", 3, undefined, { offlineMode: true })).toBe("")

    mocks.searchByEmbedding.mockResolvedValueOnce([
      { id: "community-summary-0.1", score: 0.9, matchedChunks: [{ text: "命中摘要", headingPath: "", score: 0.9 }] },
    ])
    mocks.fileExists.mockResolvedValueOnce(true)
    mocks.readFile.mockResolvedValueOnce(
      JSON.stringify({
        schemaVersion: 1,
        vectorSlot: null,
        records: [
          {
            communityId: 1,
            summary: "命中摘要",
            nodeCount: 2,
            topNodes: ["林远"],
            generatedAt: "2026-12-25T00:00:00.000Z",
          },
        ],
      }),
    )
    expect(
      await searchCommunitySummaries(
        "/proj",
        "林远",
        3,
        { enabled: true, endpoint: "http://127.0.0.1", apiKey: "", model: "bge-m3", outputDimensionality: 2 },
        { offlineMode: false },
      ),
    ).toBe("")

    // generateCommunitySummariesForChapter aborted signal breaks loop immediately
    const abortedAc = new AbortController()
    abortedAc.abort()
    mocks.buildWikiGraph.mockResolvedValueOnce({
      nodes: [{ id: "n1", label: "林远", type: "character", path: "/proj/wiki/n1.md", linkCount: 2, community: 1 }],
      communities: [{ id: 1, nodeCount: 1, topNodes: ["林远"] }],
    })
    const abortedText = await generateCommunitySummariesForChapter(
      "/proj",
      "林远深入秘境",
      1,
      LLM_CFG,
      3,
      NOVEL_CFG,
      { signal: abortedAc.signal },
    )
    expect(abortedText).toBe("")
  })
})
