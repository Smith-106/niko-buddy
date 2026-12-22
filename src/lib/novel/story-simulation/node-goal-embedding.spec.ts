import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fetchEmbedding } from "@/lib/embedding"
import { resetNovelHostPortsForTest } from "@/lib/novel/host-port"
import { cosineSimilarity } from "@/lib/embedding-client"
import { isNodeGoalReachedWithEmbedding } from "@/lib/novel/story-simulation/simulation-engine"
import type { StoryNode, TimelineEvent } from "@/lib/novel/story-simulation/types"
import type { LlmConfig } from "@/stores/wiki-store"

vi.mock("@/lib/embedding", () => ({
  fetchEmbedding: vi.fn(),
  getLastEmbeddingError: vi.fn(() => null),
}))

const fetchEmbeddingMock = vi.mocked(fetchEmbedding)

function makeNode(expectedOutcome: string): StoryNode {
  return {
    index: 0,
    phase: "起",
    title: "测试节点",
    coreConflict: "冲突",
    involvedCharacters: ["甲", "乙"],
    goal: "目标",
    causeFromPrev: "无",
    expectedOutcome,
  }
}

function makeTimelineEvent(content: string, actionType: TimelineEvent["actionType"] = "speak"): TimelineEvent {
  return {
    id: `evt_${Date.now()}_${Math.random()}`,
    round: 0,
    nodeIndex: 0,
    actorId: "a",
    actorName: "甲",
    actionType,
    content,
    observableBy: ["a", "b"],
    impacts: [],
    timestamp: "2026-07-04T00:00:00.000Z",
  }
}

function makeLlmConfig(overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    provider: "openai",
    apiKey: "test-key",
    model: "gpt-4",
    ollamaUrl: "",
    customEndpoint: "",
    maxContextSize: 2048,
    ...overrides,
  }
}

describe("cosineSimilarity", () => {
  it("相同向量返回 1", () => {
    const a = [1, 0, 0]
    expect(cosineSimilarity(a, a)).toBeCloseTo(1)
  })

  it("正交向量返回 0", () => {
    const a = [1, 0, 0]
    const b = [0, 1, 0]
    expect(cosineSimilarity(a, b)).toBeCloseTo(0)
  })

  it("相反向量返回 -1", () => {
    const a = [1, 0, 0]
    const b = [-1, 0, 0]
    expect(cosineSimilarity(a, b)).toBeCloseTo(-1)
  })

  it("空向量返回 0", () => {
    expect(cosineSimilarity([], [1, 2, 3])).toBe(0)
    expect(cosineSimilarity([1, 2, 3], [])).toBe(0)
    expect(cosineSimilarity([], [])).toBe(0)
  })
})

describe("isNodeGoalReachedWithEmbedding（真实 embedding-client 接线）", () => {
  beforeEach(() => {
    fetchEmbeddingMock.mockReset()
    resetNovelHostPortsForTest()
  })

  afterEach(() => {
    resetNovelHostPortsForTest()
  })

  it("有效配置下走真实 embedding 通道：相似度 >= 0.75 时返回 true", async () => {
    const node = makeNode("主角发现了真相")
    const events = [makeTimelineEvent("主角终于发现了隐藏的真相")]

    fetchEmbeddingMock.mockResolvedValueOnce([1, 0, 0])
    fetchEmbeddingMock.mockResolvedValueOnce([0.8, 0.6, 0])

    const result = await isNodeGoalReachedWithEmbedding(node, events, 5, 0, makeLlmConfig())
    expect(result).toBe(true)
    expect(fetchEmbeddingMock).toHaveBeenCalledTimes(2)
    expect(fetchEmbeddingMock.mock.calls[0]?.[0]).toBe("主角发现了真相")
    expect(fetchEmbeddingMock.mock.calls[1]?.[0]).toBe("甲：主角终于发现了隐藏的真相")
  })

  it("有效配置下走真实 embedding 通道：相似度 < 0.75 时返回 false", async () => {
    const node = makeNode("主角发现了真相")
    const events = [makeTimelineEvent("主角在喝茶聊天")]

    fetchEmbeddingMock.mockResolvedValueOnce([1, 0, 0])
    fetchEmbeddingMock.mockResolvedValueOnce([0.5, 0.866, 0])

    const result = await isNodeGoalReachedWithEmbedding(node, events, 5, 0, makeLlmConfig())
    expect(result).toBe(false)
    expect(fetchEmbeddingMock).toHaveBeenCalledTimes(2)
  })

  it("无可用 embedding 配置时抛 EmbeddingUnavailableError 并优雅降级为启发式", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const node = makeNode("主角发现了真相")
      const twoPushPlots = [
        makeTimelineEvent("事件1", "pushPlot"),
        makeTimelineEvent("事件2", "pushPlot"),
      ]
      const singleSpeak = [makeTimelineEvent("普通寒暄", "speak")]
      const unavailableCfg = makeLlmConfig({ provider: "anthropic", apiKey: "ant-key" })

      await expect(isNodeGoalReachedWithEmbedding(node, twoPushPlots, 5, 0, unavailableCfg)).resolves.toBe(true)
      await expect(isNodeGoalReachedWithEmbedding(node, singleSpeak, 5, 0, unavailableCfg)).resolves.toBe(false)
      expect(fetchEmbeddingMock).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("embedding 端点返回失败时降级为启发式", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const node = makeNode("主角发现了真相")
      const events = [
        makeTimelineEvent("事件1", "pushPlot"),
        makeTimelineEvent("事件2", "pushPlot"),
      ]

      fetchEmbeddingMock.mockResolvedValueOnce(null)

      const result = await isNodeGoalReachedWithEmbedding(node, events, 5, 0, makeLlmConfig())
      expect(result).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("signal 已中止时返回 false 且不调用 embedding", async () => {
    const ac = new AbortController()
    ac.abort()
    const node = makeNode("主角发现了真相")
    const events = [makeTimelineEvent("事件1", "pushPlot"), makeTimelineEvent("事件2", "pushPlot")]

    await expect(isNodeGoalReachedWithEmbedding(node, events, 5, 0, makeLlmConfig(), ac.signal)).resolves.toBe(false)
    expect(fetchEmbeddingMock).not.toHaveBeenCalled()
  })

  it("maxRounds 兜底仍保留", async () => {
    const node = makeNode("主角发现了真相")
    const events: TimelineEvent[] = []

    const result = await isNodeGoalReachedWithEmbedding(node, events, 5, 4, makeLlmConfig())
    expect(result).toBe(true)
  })

  it("没有 expectedOutcome 时降级为旧启发式", async () => {
    const node = makeNode("")
    const events = [
      makeTimelineEvent("事件1"),
      makeTimelineEvent("事件2"),
      makeTimelineEvent("事件3"),
      makeTimelineEvent("事件4"),
      makeTimelineEvent("事件5"),
      makeTimelineEvent("事件6"),
    ]

    const result = await isNodeGoalReachedWithEmbedding(node, events, 5, 0, makeLlmConfig())
    expect(result).toBe(true)
  })
})
