import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  streamChat: vi.fn(),
  getState: vi.fn(),
  resolveDefaultModel: vi.fn(),
  isDirectRerankEndpoint: vi.fn(),
  isRerankCapableEndpoint: vi.fn(),
  requestDirectRerank: vi.fn(),
  isTauri: vi.fn(() => false),
  canonRerankLocal: vi.fn(),
}))

vi.mock("@/lib/llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-client")>()
  return {
    ...actual,
      streamChat: mocks.streamChat,
    
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: { getState: mocks.getState },
    
  }
})

vi.mock("@/lib/rerank-api", () => ({
  isDirectRerankEndpoint: mocks.isDirectRerankEndpoint,
  isRerankCapableEndpoint: mocks.isRerankCapableEndpoint,
  requestDirectRerank: mocks.requestDirectRerank,
}))

vi.mock("@/lib/novel/tools/model-resolver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/tools/model-resolver")>()
  return {
    ...actual,
      resolveDefaultModel: mocks.resolveDefaultModel,
    
  }
})

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    isTauri: mocks.isTauri,
  }
})

vi.mock("@/commands/canon", () => ({
  canonRerankLocal: mocks.canonRerankLocal,
}))

import {
  RANK_SCORE_PROVIDERS,
  isRerankEnabled,
  rerankCandidates,
  rerankCandidatesWithMeta,
  invalidateRerankCache,
} from "./rerank"
import type { RerankCandidate } from "./rerank"
import type { LlmConfig, RerankConfig } from "@/stores/wiki-store"
import { logger } from "@/lib/utils"

const baseConfig: LlmConfig = {
  provider: "openai",
  apiKey: "k",
  model: "gpt-x",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 65536,
}

const rerankConfig: RerankConfig = {
  enabled: true,
  useMainLlm: false,
  provider: "openai",
  apiKey: "rk",
  model: "rerank-1",
  ollamaUrl: "http://127.0.0.1:11434",
  customEndpoint: "",
  apiMode: "chat_completions",
  maxCandidates: 12,
}

function candidate(id: string): RerankCandidate {
  return { id, title: `T-${id}`, snippet: `S-${id}` }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getState.mockReturnValue({ llmConfig: baseConfig, rerankConfig, dataVersion: 0 })
  mocks.resolveDefaultModel.mockImplementation((c: LlmConfig) => c)
  mocks.isDirectRerankEndpoint.mockReturnValue(false)
  mocks.isRerankCapableEndpoint.mockReturnValue(false)
  mocks.isTauri.mockReturnValue(false)
  mocks.canonRerankLocal.mockReset()
  // G8 (39 号修复): 模块级 rerank 缓存跨测试隔离
  invalidateRerankCache()
})

describe("isRerankEnabled", () => {
  it("reflects the enabled flag", () => {
    expect(isRerankEnabled({ ...rerankConfig, enabled: true })).toBe(true)
    expect(isRerankEnabled({ ...rerankConfig, enabled: false })).toBe(false)
  })
})

describe("rerankCandidates — early exit and config resolution", () => {
  it("returns the candidates unchanged when there is at most one", async () => {
    const one = [candidate("a")]
    await expect(rerankCandidates("q", one, { topK: 3 })).resolves.toEqual(one)
    expect(mocks.streamChat).not.toHaveBeenCalled()
  })

  it("returns empty slice when no candidates", async () => {
    await expect(rerankCandidates("q", [])).resolves.toEqual([])
  })

  it("returns original order when rerank is disabled", async () => {
    mocks.getState.mockReturnValue({
      llmConfig: baseConfig,
      dataVersion: 0,
      rerankConfig: { ...rerankConfig, enabled: false },
    })
    const list = [candidate("a"), candidate("b")]
    await expect(rerankCandidates("q", list, { topK: 1 })).resolves.toEqual([candidate("a")])
    expect(mocks.streamChat).not.toHaveBeenCalled()
  })

  it("returns original order when the configured model is blank", async () => {
    mocks.getState.mockReturnValue({
      llmConfig: baseConfig,
      dataVersion: 0,
      rerankConfig: { ...rerankConfig, model: "  " },
    })
    const list = [candidate("a"), candidate("b")]
    await expect(rerankCandidates("q", list)).resolves.toEqual(list)
  })

  it("uses the main LLM config with reasoning disabled when useMainLlm is set", async () => {
    mocks.getState.mockReturnValue({
      llmConfig: baseConfig,
      dataVersion: 0,
      rerankConfig: { ...rerankConfig, useMainLlm: true },
    })
    const list = [candidate("a"), candidate("b")]
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, callbacks) => {
      callbacks.onToken('{"order":[{"id":"b","score":1},{"id":"a","score":0.5}]}')
      callbacks.onDone()
    })
    const out = await rerankCandidates("q", list)
    expect(out.map((c) => c.id)).toEqual(["b", "a"])
    const usedConfig = mocks.streamChat.mock.calls[0][0] as LlmConfig
    expect(usedConfig.model).toBe("gpt-x")
    expect(usedConfig.reasoning).toEqual({ mode: "off" })
  })

  it("resolves custom provider apiMode and caps maxContextSize", async () => {
    mocks.getState.mockReturnValue({
      llmConfig: { ...baseConfig, maxContextSize: 200_000 },
      dataVersion: 0,
      rerankConfig: {
        ...rerankConfig,
        provider: "custom",
        apiMode: "responses",
        customEndpoint: "http://x/v1",
      },
    })
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, callbacks) => {
      callbacks.onToken('{"order":[]}')
      callbacks.onDone()
    })
    const out = await rerankCandidates("q", [candidate("a"), candidate("b")])
    expect(out.length).toBe(2)
    const usedConfig = mocks.streamChat.mock.calls[0][0] as LlmConfig
    expect(usedConfig.provider).toBe("custom")
    expect(usedConfig.apiMode).toBe("responses")
    expect(usedConfig.maxContextSize).toBe(65536)
  })

  it("defaults maxContextSize to 65536 when the base config omits it", async () => {
    const { maxContextSize: _drop, ...withoutSize } = baseConfig
    mocks.getState.mockReturnValue({ llmConfig: withoutSize, rerankConfig, dataVersion: 0 })
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, callbacks) => {
      callbacks.onToken('{"order":[]}')
      callbacks.onDone()
    })
    await rerankCandidates("q", [candidate("a"), candidate("b")])
    expect((mocks.streamChat.mock.calls[0][0] as LlmConfig).maxContextSize).toBe(65536)
  })
})

describe("rerankCandidates — direct rerank endpoint", () => {
  beforeEach(() => {
    mocks.isRerankCapableEndpoint.mockReturnValue(true)
  })

  it("reorders by direct results, appends leftovers, and applies topK", async () => {
    mocks.requestDirectRerank.mockResolvedValue([
      { index: 1, relevanceScore: 0.9 },
      { index: 0, relevanceScore: 0.8 },
    ])
    const list = [candidate("a"), candidate("b"), candidate("c")]
    const out = await rerankCandidates("q", list, { topK: 2 })
    expect(out.map((c) => c.id)).toEqual(["b", "a"])
    expect(mocks.requestDirectRerank).toHaveBeenCalledWith(
      expect.anything(),
      "q",
      expect.any(Array),
      expect.any(AbortSignal),
    )
  })

  it("skips invalid and duplicate indexes then fills remaining slots in order", async () => {
    mocks.requestDirectRerank.mockResolvedValue([
      { index: -1, relevanceScore: 1 },
      { index: 99, relevanceScore: 1 },
      { index: 0, relevanceScore: 1 },
      { index: 0, relevanceScore: 1 },
      { index: 1, relevanceScore: 0.5 },
    ])
    const list = [candidate("a"), candidate("b"), candidate("c")]
    const out = await rerankCandidates("q", list)
    expect(out.map((c) => c.id)).toEqual(["a", "b", "c"])
  })

  it("falls back to original order when the direct request fails with an Error", async () => {
    mocks.requestDirectRerank.mockRejectedValue(new Error("endpoint down"))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const list = [candidate("a"), candidate("b")]
    await expect(rerankCandidates("q", list)).resolves.toEqual(list)
    expect(warn.mock.calls[0]?.[1]).toBe("endpoint down")
    warn.mockRestore()
  })

  it("falls back to original order when the direct request fails", async () => {
    mocks.requestDirectRerank.mockRejectedValue("plain string error")
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const list = [candidate("a"), candidate("b")]
    await expect(rerankCandidates("q", list)).resolves.toEqual(list)
    expect(warn.mock.calls[0]?.[0]).toContain("direct rerank endpoint failed")
    expect(warn.mock.calls[0]?.[1]).toBe("plain string error")
    warn.mockRestore()
  })
})

describe("rerankCandidates — 离线模式短路", () => {
  it("offlineMode 下直接返回原序并应用 topK（不触网）", async () => {
    mocks.getState.mockReturnValue({
      llmConfig: baseConfig,
      rerankConfig,
      dataVersion: 0,
      offlineMode: true,
    })
    const list = [candidate("a"), candidate("b"), candidate("c")]
    await expect(rerankCandidates("q", list, { topK: 2 })).resolves.toEqual([
      candidate("a"),
      candidate("b"),
    ])
    expect(mocks.streamChat).not.toHaveBeenCalled()
    expect(mocks.requestDirectRerank).not.toHaveBeenCalled()
  })

  it("options.offlineMode=true 时即使全局 store offlineMode=false 也直接短路且不改写 store", async () => {
    mocks.getState.mockReturnValue({
      llmConfig: baseConfig,
      rerankConfig,
      dataVersion: 0,
      offlineMode: false,
    })
    const list = [candidate("a"), candidate("b"), candidate("c")]
    await expect(rerankCandidates("q", list, { topK: 2, offlineMode: true })).resolves.toEqual([
      candidate("a"),
      candidate("b"),
    ])
    expect(mocks.streamChat).not.toHaveBeenCalled()
    expect(mocks.requestDirectRerank).not.toHaveBeenCalled()
  })
})

describe("rerankCandidates — G8 缓存容量上限 LRU 近似淘汰", () => {
  it("direct 路径：满 50 条后最旧条目被淘汰（observable：重查 q0 重新请求）", async () => {
    mocks.isRerankCapableEndpoint.mockReturnValue(true)
    mocks.requestDirectRerank.mockResolvedValue([])
    const list = [candidate("a"), candidate("b")]
    for (let i = 0; i < 51; i += 1) {
      const out = await rerankCandidates(`evict-direct-${i}`, list)
      expect(out.map((c) => c.id)).toEqual(["a", "b"])
    }
    expect(mocks.requestDirectRerank).toHaveBeenCalledTimes(51)
    // q0 已被淘汰 → 缓存未命中 → 第 52 次请求
    const out = await rerankCandidates("evict-direct-0", list)
    expect(out.map((c) => c.id)).toEqual(["a", "b"])
    expect(mocks.requestDirectRerank).toHaveBeenCalledTimes(52)
  })

  it("LLM 路径：满 50 条后最旧条目被淘汰（observable：重查 q0 重新走流）", async () => {
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, callbacks) => {
      callbacks.onToken('{"order":[]}')
      callbacks.onDone()
    })
    const list = [candidate("a"), candidate("b")]
    for (let i = 0; i < 51; i += 1) {
      const out = await rerankCandidates(`evict-llm-${i}`, list)
      expect(out.map((c) => c.id)).toEqual(["a", "b"])
    }
    expect(mocks.streamChat).toHaveBeenCalledTimes(51)
    // q0 已被淘汰 → 缓存未命中 → 第 52 次流式调用
    const out = await rerankCandidates("evict-llm-0", list)
    expect(out.map((c) => c.id)).toEqual(["a", "b"])
    expect(mocks.streamChat).toHaveBeenCalledTimes(52)
  })
})

describe("rerankCandidates — streamed chat path", () => {
  it("reorders candidates by returned order and appends unlisted ones", async () => {
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, callbacks) => {
      callbacks.onToken('{"order":[{"id":"c","score":1},{"id":"a","score":0.5}]}')
      callbacks.onDone()
    })
    const list = [candidate("a"), candidate("b"), candidate("c")]
    const out = await rerankCandidates("q", list)
    expect(out.map((c) => c.id)).toEqual(["c", "a", "b"])
    expect(mocks.streamChat).toHaveBeenCalledWith(
      expect.anything(),
      [{ role: "user", content: expect.stringContaining("查询：q") }],
      expect.any(Object),
      expect.any(AbortSignal),
      { temperature: 0, max_tokens: 1200, utilityRole: "rerank" },
    )
    expect(mocks.streamChat.mock.calls[0]?.[4]?.utilityRole).toBe("rerank")
  })

  it("skips unknown and duplicate ids, appending leftovers", async () => {
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, callbacks) => {
      callbacks.onToken('{"order":[{"id":"missing"},{"id":"a"},{"id":"a"}]}')
      callbacks.onDone()
    })
    const list = [candidate("a"), candidate("b")]
    const out = await rerankCandidates("q", list)
    expect(out.map((c) => c.id)).toEqual(["a", "b"])
  })

  it("handles fenced JSON responses", async () => {
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, callbacks) => {
      callbacks.onToken('```json\n{"order":[{"id":"b","score":0.9}]}\n```')
      callbacks.onDone()
    })
    const list = [candidate("a"), candidate("b")]
    const out = await rerankCandidates("q", list)
    expect(out.map((c) => c.id)).toEqual(["b", "a"])
  })

  it("falls back to original order when the stream reports an Error instance", async () => {
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, callbacks) => {
      callbacks.onError(new Error("stream error"))
    })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const list = [candidate("a"), candidate("b")]
    await expect(rerankCandidates("q", list)).resolves.toEqual(list)
    expect(warn.mock.calls[0]?.[1]).toBe("stream error")
    warn.mockRestore()
  })

  it("falls back to original order when the stream reports an error", async () => {
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, callbacks) => {
      callbacks.onError("non-error message")
    })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const list = [candidate("a"), candidate("b")]
    await expect(rerankCandidates("q", list)).resolves.toEqual(list)
    expect(warn.mock.calls[0]?.[0]).toContain("falling back to original order")
    expect(warn.mock.calls[0]?.[1]).toBe("non-error message")
    warn.mockRestore()
  })

  it("keeps original order when the response omits the order array", async () => {
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, callbacks) => {
      callbacks.onToken('{"unexpected":true}')
      callbacks.onDone()
    })
    const list = [candidate("a"), candidate("b")]
    const out = await rerankCandidates("q", list)
    expect(out.map((c) => c.id)).toEqual(["a", "b"])
  })

  it("falls back to original order when the response contains no JSON", async () => {
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, callbacks) => {
      callbacks.onToken("sorry, no json")
      callbacks.onDone()
    })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const list = [candidate("a"), candidate("b")]
    await expect(rerankCandidates("q", list)).resolves.toEqual(list)
    expect(warn.mock.calls[0]?.[0]).toContain("could not parse response")
    warn.mockRestore()
  })

  it("falls back to original order when JSON parsing throws", async () => {
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, callbacks) => {
      callbacks.onToken('{"order": [broken}')
      callbacks.onDone()
    })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const list = [candidate("a"), candidate("b")]
    await expect(rerankCandidates("q", list)).resolves.toEqual(list)
    warn.mockRestore()
  })

  it("applies topK after reordering and truncates the tail", async () => {
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, callbacks) => {
      callbacks.onToken('{"order":[{"id":"b","score":1},{"id":"a","score":0.5},{"id":"c","score":0.1}]}')
      callbacks.onDone()
    })
    const list = [candidate("a"), candidate("b"), candidate("c")]
    const out = await rerankCandidates("q", list, { topK: 2 })
    expect(out.map((c) => c.id)).toEqual(["b", "a"])
  })

  it("passes purpose into the prompt and slices candidates to maxCandidates", async () => {
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, callbacks) => {
      callbacks.onToken('{"order":[]}')
      callbacks.onDone()
    })
    mocks.getState.mockReturnValue({
      llmConfig: baseConfig,
      dataVersion: 0,
      rerankConfig: { ...rerankConfig, maxCandidates: 2 },
    })
    const list = [candidate("a"), candidate("b"), candidate("c")]
    const out = await rerankCandidates("q", list, { purpose: "章节连贯" })
    expect(out.map((c) => c.id)).toEqual(["a", "b", "c"])
    const prompt = String(mocks.streamChat.mock.calls[0][1][0].content)
    expect(prompt).toContain("当前用途：章节连贯")
    expect(prompt).toContain('"id": "a"')
    expect(prompt).not.toContain('"id": "c"')
  })

  it("G8 修复: dataVersion bump 后同 query 同候选集重新 rerank (缓存联动失效)", async () => {
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, callbacks) => {
      callbacks.onToken('{"order":[{"id":"c"},{"id":"a"}]}')
      callbacks.onDone()
    })
    const list = [candidate("a"), candidate("b"), candidate("c")]
    // 第一次: 写缓存
    const out1 = await rerankCandidates("q", list)
    expect(out1.map((c) => c.id)).toEqual(["c", "a", "b"])
    expect(mocks.streamChat).toHaveBeenCalledTimes(1)
    // 同 query 同候选: 缓存命中, 不再调 LLM
    const out2 = await rerankCandidates("q", list)
    expect(out2.map((c) => c.id)).toEqual(["c", "a", "b"])
    expect(mocks.streamChat).toHaveBeenCalledTimes(1)
    // dataVersion bump (应用内编辑) → 缓存失效, 重新调 LLM
    mocks.getState.mockReturnValue({ llmConfig: baseConfig, rerankConfig, dataVersion: 1 })
    const out3 = await rerankCandidates("q", list)
    expect(out3.map((c) => c.id)).toEqual(["c", "a", "b"])
    expect(mocks.streamChat).toHaveBeenCalledTimes(2)
  })
})

describe("MOD-04 — RANK_SCORE_PROVIDERS 隔离与本地 Rust 重排路径", () => {
  it("exports distinct RANK_SCORE_PROVIDERS constants without score mixing", () => {
    expect(RANK_SCORE_PROVIDERS).toEqual({
      LOCAL_LEXICAL: "local_lexical",
      LOCAL_HYBRID_SEMANTIC: "local_hybrid_semantic",
      DIRECT_HTTP: "direct_http",
      LLM_JSON: "llm_json",
      RRF_FALLBACK: "rrf_fallback",
    })
    expect(new Set(Object.values(RANK_SCORE_PROVIDERS)).size).toBe(5)
  })

  it("offlineMode + Tauri 宿主优先走 canonRerankLocal 且严格零 HTTP/HEAD 请求", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.isRerankCapableEndpoint.mockReturnValue(true)
    mocks.canonRerankLocal.mockResolvedValueOnce({
      ordered_ids: ["c", "a", "b"],
      items: [
        { id: "c", score: 0.91, scored: true, best_window_index: 1 },
        { id: "a", score: 0.44, scored: true, best_window_index: 0 },
        { id: "b", score: 0.12, scored: true, best_window_index: 0 },
      ],
      partial: false,
      scored_count: 3,
      provider: RANK_SCORE_PROVIDERS.LOCAL_LEXICAL,
      model_probe: {
        local_files_only: true,
        model_exists: false,
        manifest_exists: false,
        backend: "rust_sliding_window_lexical",
      },
    })

    const list = [candidate("a"), candidate("b"), candidate("c")]
    const res = await rerankCandidatesWithMeta("青铜钥匙", list, {
      offlineMode: true,
      useLocalRustRerank: true,
      localTimeoutMs: 800,
    })

    expect(mocks.canonRerankLocal).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "青铜钥匙",
        timeoutMs: 800,
        localFilesOnly: true,
      }),
    )
    expect(mocks.streamChat).not.toHaveBeenCalled()
    expect(mocks.requestDirectRerank).not.toHaveBeenCalled()
    expect(res.provider).toBe(RANK_SCORE_PROVIDERS.LOCAL_LEXICAL)
    expect(res.partial).toBe(false)
    expect(res.scoredCount).toBe(3)
    expect(res.scoresById).toEqual({ c: 0.91, a: 0.44, b: 0.12 })
    expect(res.candidates.map((c) => c.id)).toEqual(["c", "a", "b"])
  })

  it("recipe='local' 在 Tauri 宿主走本地重排且局部超时保留全量候选而不缓存半截结果", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.getState.mockReturnValue({
      llmConfig: baseConfig,
      dataVersion: 0,
      offlineMode: false,
      rerankConfig: { ...rerankConfig, recipe: "local" },
    })
    mocks.canonRerankLocal.mockResolvedValue({
      ordered_ids: ["b", "a", "c"],
      items: [
        { id: "b", score: 0.88, scored: true, best_window_index: 0 },
        { id: "a", score: 0.21, scored: true, best_window_index: 0 },
        { id: "c", score: 0, scored: false, best_window_index: 0 },
      ],
      partial: true,
      scored_count: 2,
      provider: RANK_SCORE_PROVIDERS.LOCAL_LEXICAL,
      model_probe: {
        local_files_only: true,
        model_exists: false,
        manifest_exists: false,
        backend: "rust_sliding_window_lexical",
      },
    })

    const list = [candidate("a"), candidate("b"), candidate("c")]
    const first = await rerankCandidatesWithMeta("q-partial", list)
    expect(first.partial).toBe(true)
    expect(first.scoredCount).toBe(2)
    expect(first.candidates.map((c) => c.id)).toEqual(["b", "a", "c"])
    expect(first.scoresById).toEqual({ b: 0.88, a: 0.21 })
    expect(mocks.streamChat).not.toHaveBeenCalled()

    // partial: true 结果不进缓存 → 第二次继续请求
    await rerankCandidatesWithMeta("q-partial", list)
    expect(mocks.canonRerankLocal).toHaveBeenCalledTimes(2)
  })

  it("非 Tauri 宿主 offlineMode=true 下即使请求 useLocalRustRerank 也安全回落 RRF 原序且零网络", async () => {
    mocks.isTauri.mockReturnValue(false)
    const list = [candidate("a"), candidate("b"), candidate("c")]
    const res = await rerankCandidatesWithMeta("q", list, {
      offlineMode: true,
      useLocalRustRerank: true,
      topK: 2,
    })
    expect(mocks.canonRerankLocal).not.toHaveBeenCalled()
    expect(mocks.streamChat).not.toHaveBeenCalled()
    expect(mocks.requestDirectRerank).not.toHaveBeenCalled()
    expect(res.provider).toBe(RANK_SCORE_PROVIDERS.RRF_FALLBACK)
    expect(res.candidates.map((c) => c.id)).toEqual(["a", "b"])
  })

  it("local rust 重排抛错时优雅回落 RRF 原序（offline / local recipe 不外泄至远端 HTTP）", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.canonRerankLocal.mockRejectedValueOnce(new Error("ipc unavailable"))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const list = [candidate("a"), candidate("b")]
    const res = await rerankCandidatesWithMeta("q", list, {
      offlineMode: true,
      useLocalRustRerank: true,
    })
    expect(res.provider).toBe(RANK_SCORE_PROVIDERS.RRF_FALLBACK)
    expect(res.degraded).toBe(true)
    expect(res.candidates.map((c) => c.id)).toEqual(["a", "b"])
    expect(mocks.streamChat).not.toHaveBeenCalled()
    expect(mocks.requestDirectRerank).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it("local rust 重排 cacheKey 区分有无向量输入，防止无向量 lexical 缓存污染后续带向量请求", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.getState.mockReturnValue({
      llmConfig: baseConfig,
      dataVersion: 0,
      offlineMode: false,
      rerankConfig: { ...rerankConfig, recipe: "local" },
    })
    mocks.canonRerankLocal
      .mockResolvedValueOnce({
        ordered_ids: ["a", "b"],
        items: [
          { id: "a", score: 0.6, scored: true, best_window_index: 0 },
          { id: "b", score: 0.4, scored: true, best_window_index: 0 },
        ],
        partial: false,
        scored_count: 2,
        provider: RANK_SCORE_PROVIDERS.LOCAL_LEXICAL,
      })
      .mockResolvedValueOnce({
        ordered_ids: ["b", "a"],
        items: [
          { id: "b", score: 0.92, scored: true, best_window_index: 0 },
          { id: "a", score: 0.31, scored: true, best_window_index: 0 },
        ],
        partial: false,
        scored_count: 2,
        provider: RANK_SCORE_PROVIDERS.LOCAL_HYBRID_SEMANTIC,
      })

    const list = [candidate("a"), candidate("b")]
    const lexicalOnly = await rerankCandidatesWithMeta("q-embed-cache", list)
    expect(lexicalOnly.candidates.map((c) => c.id)).toEqual(["a", "b"])
    expect(lexicalOnly.provider).toBe(RANK_SCORE_PROVIDERS.LOCAL_LEXICAL)

    const listWithEmbeddings = [
      { ...candidate("a"), embedding: [0, 1] },
      { ...candidate("b"), embedding: [1, 0] },
    ]
    const withEmbeddings = await rerankCandidatesWithMeta("q-embed-cache", listWithEmbeddings, {
      queryEmbedding: [1, 0],
    })
    expect(withEmbeddings.candidates.map((c) => c.id)).toEqual(["b", "a"])
    expect(withEmbeddings.provider).toBe(RANK_SCORE_PROVIDERS.LOCAL_HYBRID_SEMANTIC)
    expect(mocks.canonRerankLocal).toHaveBeenCalledTimes(2)

    // 命中缓存时也必须触发 onResultMeta 回调，防止上层追踪丢失 provider 元数据
    const metaEvents: Array<{ provider: string; partial: boolean; scoredCount: number }> = []
    const cached = await rerankCandidatesWithMeta("q-embed-cache", listWithEmbeddings, {
      queryEmbedding: [1, 0],
      onResultMeta: (meta) => metaEvents.push(meta),
    })
    expect(cached.provider).toBe(RANK_SCORE_PROVIDERS.LOCAL_HYBRID_SEMANTIC)
    expect(mocks.canonRerankLocal).toHaveBeenCalledTimes(2)
    expect(metaEvents).toHaveLength(1)
    expect(metaEvents[0]?.provider).toBe(RANK_SCORE_PROVIDERS.LOCAL_HYBRID_SEMANTIC)
  })

  it("BUG-03 回归：useMainLlm=true 时不走直连 HTTP 重排，且切换重排配置后缓存失效", async () => {
    mocks.isRerankCapableEndpoint.mockReturnValue(true)
    mocks.requestDirectRerank.mockResolvedValue([
      { index: 1, relevanceScore: 0.95 },
      { index: 0, relevanceScore: 0.2 },
    ])
    mocks.streamChat.mockImplementation(async (_cfg, _msgs, callbacks) => {
      callbacks.onToken('{"order":[{"id":"a","score":0.9},{"id":"b","score":0.1}]}')
      callbacks.onDone()
    })

    // 1. useMainLlm=false + customEndpoint -> 直连 /rerank（b 在前）
    mocks.getState.mockReturnValue({
      llmConfig: baseConfig,
      rerankConfig: { ...rerankConfig, useMainLlm: false, provider: "custom", customEndpoint: "https://api.siliconflow.cn/v1" },
      dataVersion: 0,
      offlineMode: false,
    })
    const list = [candidate("a"), candidate("b")]
    const directOut = await rerankCandidates("q-bug03", list)
    expect(directOut.map((c) => c.id)).toEqual(["b", "a"])
    expect(mocks.requestDirectRerank).toHaveBeenCalledTimes(1)

    // 2. 切到 useMainLlm=true（相同查询与候选）-> 缓存签名不同且必须走主模型流式重排（a 在前）
    mocks.getState.mockReturnValue({
      llmConfig: baseConfig,
      rerankConfig: { ...rerankConfig, useMainLlm: true, provider: "custom", customEndpoint: "https://api.siliconflow.cn/v1" },
      dataVersion: 0,
      offlineMode: false,
    })
    const mainLlmOut = await rerankCandidates("q-bug03", list)
    expect(mainLlmOut.map((c) => c.id)).toEqual(["a", "b"])
    expect(mocks.requestDirectRerank).toHaveBeenCalledTimes(1)
    expect(mocks.streamChat).toHaveBeenCalledTimes(1)
  })

  it("#177.2: explicitly marks local_hybrid_semantic vs local_lexical in diagnostics and structured logs", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.getState.mockReturnValue({
      llmConfig: baseConfig,
      dataVersion: 0,
      offlineMode: false,
      rerankConfig: { ...rerankConfig, recipe: "local" },
    })
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    try {
      mocks.canonRerankLocal
        .mockResolvedValueOnce({
          ordered_ids: ["b", "a"],
          items: [
            { id: "b", score: 0.94, scored: true, best_window_index: 0 },
            { id: "a", score: 0.32, scored: true, best_window_index: 0 },
          ],
          partial: false,
          scored_count: 2,
          provider: RANK_SCORE_PROVIDERS.LOCAL_HYBRID_SEMANTIC,
        })
        .mockResolvedValueOnce({
          ordered_ids: ["a", "b"],
          items: [
            { id: "a", score: 0.71, scored: true, best_window_index: 0 },
            { id: "b", score: 0.45, scored: true, best_window_index: 0 },
          ],
          partial: false,
          scored_count: 2,
          provider: RANK_SCORE_PROVIDERS.LOCAL_LEXICAL,
        })

      const hybridMetas: Array<{ provider: string; diagnostics?: { mode: string; hasQueryEmbedding: boolean; matchedCandidateEmbeddings: number; candidateCount: number } }> = []
      const hybridRes = await rerankCandidatesWithMeta(
        "q-diag-hybrid",
        [
          { ...candidate("a"), embedding: [0.1, 0.9] },
          { ...candidate("b"), embedding: [0.9, 0.1] },
        ],
        {
          queryEmbedding: [0.9, 0.1],
          onResultMeta: (meta) => hybridMetas.push(meta),
        },
      )
      expect(hybridRes.provider).toBe(RANK_SCORE_PROVIDERS.LOCAL_HYBRID_SEMANTIC)
      expect(hybridRes.diagnostics).toEqual({
        mode: "local_hybrid_semantic",
        hasQueryEmbedding: true,
        matchedCandidateEmbeddings: 2,
        candidateCount: 2,
      })
      expect(hybridMetas[0]?.diagnostics).toEqual(hybridRes.diagnostics)
      expect(infoSpy).toHaveBeenCalledWith(
        "rerank",
        "local rust rerank mode=local_hybrid_semantic",
        expect.objectContaining({
          mode: "local_hybrid_semantic",
          hasQueryEmbedding: true,
          matchedCandidateEmbeddings: 2,
          candidateCount: 2,
        }),
      )

      const lexicalMetas: Array<{ provider: string; diagnostics?: { mode: string; hasQueryEmbedding: boolean; matchedCandidateEmbeddings: number; candidateCount: number } }> = []
      const lexicalRes = await rerankCandidatesWithMeta(
        "q-diag-lexical",
        [candidate("a"), candidate("b")],
        {
          onResultMeta: (meta) => lexicalMetas.push(meta),
        },
      )
      expect(lexicalRes.provider).toBe(RANK_SCORE_PROVIDERS.LOCAL_LEXICAL)
      expect(lexicalRes.diagnostics).toEqual({
        mode: "local_lexical",
        hasQueryEmbedding: false,
        matchedCandidateEmbeddings: 0,
        candidateCount: 2,
      })
      expect(lexicalMetas[0]?.diagnostics).toEqual(lexicalRes.diagnostics)
      expect(infoSpy).toHaveBeenCalledWith(
        "rerank",
        "local rust rerank mode=local_lexical",
        expect.objectContaining({
          mode: "local_lexical",
          hasQueryEmbedding: false,
          matchedCandidateEmbeddings: 0,
          candidateCount: 2,
        }),
      )
    } finally {
      infoSpy.mockRestore()
    }
  })
})
