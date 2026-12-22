import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fetchEmbedding, getLastEmbeddingError } from "@/lib/embedding"
import { registerNovelHostPorts, resetNovelHostPortsForTest, type NovelWikiStatePort } from "@/lib/novel/host-port"
import type { EmbeddingConfig, LlmConfig } from "@/types/app-config"
import { EmbeddingUnavailableError, cosineSimilarity, embed } from "./embedding-client"

vi.mock("@/lib/embedding", () => ({
  fetchEmbedding: vi.fn(),
  getLastEmbeddingError: vi.fn(() => null),
}))

const fetchEmbeddingMock = vi.mocked(fetchEmbedding)
const getLastEmbeddingErrorMock = vi.mocked(getLastEmbeddingError)

function makeLlmConfig(overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    provider: "openai",
    apiKey: "sk-test",
    model: "gpt-4o",
    ollamaUrl: "",
    customEndpoint: "",
    maxContextSize: 8192,
    ...overrides,
  }
}

function registerStoreState(partial: Partial<Pick<NovelWikiStatePort, "embeddingConfig" | "offlineMode">>) {
  registerNovelHostPorts({
    wikiStore: {
      getState: () => ({
        offlineMode: false,
        embeddingConfig: {
          enabled: false,
          endpoint: "",
          apiKey: "",
          model: "",
        },
        ...partial,
      } as NovelWikiStatePort),
      setState: () => {},
    },
  })
}

describe("embedding-client（真实向量通道 + 不可用异常 + 余弦相似度）", () => {
  beforeEach(() => {
    fetchEmbeddingMock.mockReset()
    getLastEmbeddingErrorMock.mockReset().mockReturnValue(null)
    resetNovelHostPortsForTest()
  })

  afterEach(() => {
    resetNovelHostPortsForTest()
  })

  it("未提供有效配置或 provider 不支持 embedding 时抛出 EmbeddingUnavailableError", async () => {
    await expect(embed("任意文本")).rejects.toThrow(EmbeddingUnavailableError)
    await expect(embed("任意文本", makeLlmConfig({ provider: "anthropic" }))).rejects.toThrow(EmbeddingUnavailableError)
    await expect(embed("任意文本", makeLlmConfig({ provider: "codex-cli" }))).rejects.toThrow(EmbeddingUnavailableError)
    await expect(embed("任意文本", makeLlmConfig({ provider: "openai", apiKey: "   " }))).rejects.toThrow(
      EmbeddingUnavailableError,
    )
    await expect(
      embed("任意文本", makeLlmConfig({ provider: "custom", customEndpoint: "https://chat.example.com/v1", model: "deepseek-chat" })),
    ).rejects.toThrow(EmbeddingUnavailableError)
    expect(fetchEmbeddingMock).not.toHaveBeenCalled()
  })

  it("空文本、离线模式与已中止 signal 抛出 EmbeddingUnavailableError", async () => {
    await expect(embed("   ", makeLlmConfig())).rejects.toThrow(EmbeddingUnavailableError)
    await expect(embed("有效文本", makeLlmConfig(), { offlineMode: true })).rejects.toThrow("离线模式")

    registerStoreState({ offlineMode: true })
    await expect(embed("有效文本", makeLlmConfig())).rejects.toThrow("离线模式")

    const ac = new AbortController()
    ac.abort()
    await expect(embed("有效文本", makeLlmConfig(), { signal: ac.signal })).rejects.toThrow("已取消")
    expect(fetchEmbeddingMock).not.toHaveBeenCalled()
  })

  it("显式传入可用 EmbeddingConfig 时调用 fetchEmbedding 并返回真实向量", async () => {
    fetchEmbeddingMock.mockResolvedValueOnce([0.6, 0.8])
    const embCfg: EmbeddingConfig = {
      enabled: true,
      endpoint: "https://api.siliconflow.cn/v1/embeddings",
      apiKey: "sf-key",
      model: "BAAI/bge-m3",
    }

    const vec = await embed("主角突破禁制", embCfg)
    expect(vec).toEqual([0.6, 0.8])
    expect(fetchEmbeddingMock).toHaveBeenCalledWith(
      "主角突破禁制",
      expect.objectContaining({
        enabled: true,
        endpoint: "https://api.siliconflow.cn/v1/embeddings",
        apiKey: "sf-key",
        model: "BAAI/bge-m3",
      }),
      2,
      expect.any(Function),
      expect.objectContaining({}),
    )

    await expect(embed("主角突破禁制", { ...embCfg, enabled: false })).rejects.toThrow(EmbeddingUnavailableError)
  })

  it("全局 wikiStore 启用 embeddingConfig 时优先使用专用向量模型配置", async () => {
    registerStoreState({
      embeddingConfig: {
        enabled: true,
        endpoint: "http://127.0.0.1:11434/v1/embeddings",
        apiKey: "",
        model: "nomic-embed-text",
      },
    })
    fetchEmbeddingMock.mockResolvedValueOnce([1, 0, 0])

    const vec = await embed("节点目标达成", makeLlmConfig({ provider: "anthropic" }))
    expect(vec).toEqual([1, 0, 0])
    expect(fetchEmbeddingMock).toHaveBeenCalledWith(
      "节点目标达成",
      expect.objectContaining({
        endpoint: "http://127.0.0.1:11434/v1/embeddings",
        model: "nomic-embed-text",
      }),
      2,
      expect.any(Function),
      expect.any(Object),
    )
  })

  it("无全局 embeddingConfig 时从 OpenAI / Google / Ollama / custom embedding LlmConfig 派生端点", async () => {
    fetchEmbeddingMock.mockResolvedValue([0.3, 0.4])

    await embed("测试 OpenAI", makeLlmConfig({ provider: "openai", apiKey: "sk-1", model: "gpt-4o" }))
    expect(fetchEmbeddingMock).toHaveBeenLastCalledWith(
      "测试 OpenAI",
      expect.objectContaining({
        endpoint: "https://api.openai.com/v1/embeddings",
        apiKey: "sk-1",
        model: "text-embedding-3-small",
      }),
      2,
      expect.any(Function),
      expect.any(Object),
    )

    await embed("测试 Google", makeLlmConfig({ provider: "google", apiKey: "gk-1", model: "gemini-2.5-pro" }))
    expect(fetchEmbeddingMock).toHaveBeenLastCalledWith(
      "测试 Google",
      expect.objectContaining({
        endpoint: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "gk-1",
        model: "text-embedding-004",
      }),
      2,
      expect.any(Function),
      expect.any(Object),
    )

    await embed("测试 Ollama", makeLlmConfig({ provider: "ollama", ollamaUrl: "http://localhost:11434/", model: "bge-m3" }))
    expect(fetchEmbeddingMock).toHaveBeenLastCalledWith(
      "测试 Ollama",
      expect.objectContaining({
        endpoint: "http://localhost:11434/v1/embeddings",
        model: "bge-m3",
      }),
      2,
      expect.any(Function),
      expect.any(Object),
    )

    await embed(
      "测试 Custom",
      makeLlmConfig({
        provider: "custom",
        customEndpoint: "https://proxy.example.com/v1/embeddings",
        apiKey: "ck-1",
        model: "custom-model",
      }),
    )
    expect(fetchEmbeddingMock).toHaveBeenLastCalledWith(
      "测试 Custom",
      expect.objectContaining({
        endpoint: "https://proxy.example.com/v1/embeddings",
        apiKey: "ck-1",
        model: "custom-model",
      }),
      2,
      expect.any(Function),
      expect.any(Object),
    )
  })

  it("fetchEmbedding 返回 null 时将错误原因包装为 EmbeddingUnavailableError", async () => {
    fetchEmbeddingMock.mockImplementationOnce(async (_text, _cfg, _retries, onError) => {
      onError?.("API 401 Unauthorized")
      return null
    })

    await expect(embed("测试失败原因", makeLlmConfig())).rejects.toThrow("API 401 Unauthorized")

    fetchEmbeddingMock.mockResolvedValueOnce(null)
    getLastEmbeddingErrorMock.mockReturnValueOnce(null)
    await expect(embed("测试无详情失败", makeLlmConfig())).rejects.toThrow(EmbeddingUnavailableError)
  })

  it("cosineSimilarity：同向向量为 1、反向为 -1", () => {
    expect(cosineSimilarity([1, 2, 3], [1, 2, 3])).toBeCloseTo(1)
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1)
  })

  it("cosineSimilarity：正交向量为 0、空/零向量为 0", () => {
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0)
    expect(cosineSimilarity([], [1, 2])).toBe(0)
    expect(cosineSimilarity([1, 2], [])).toBe(0)
    expect(cosineSimilarity([0, 0], [1, 2])).toBe(0)
    expect(cosineSimilarity([1, 2], [0, 0])).toBe(0)
  })

  it("cosineSimilarity：不等长按缺失补 0、部分重叠给中间值", () => {
    expect(cosineSimilarity([1, 1], [1])).toBeCloseTo(1 / Math.SQRT2)
    expect(cosineSimilarity([1, 2, 3], [1, 2, 3, 4])).toBeLessThan(1)
  })
})
