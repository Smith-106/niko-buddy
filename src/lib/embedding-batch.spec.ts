// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { EmbeddingConfig } from "@/types/app-config"

const httpFetchMock = vi.hoisted(() => vi.fn())
const hostPortsRegisteredMock = vi.hoisted(() => vi.fn(() => false))
const hostOfflineModeMock = vi.hoisted(() => vi.fn(() => false))

vi.mock("@/lib/tauri-fetch", () => ({
  getHttpFetch: vi.fn(async () => httpFetchMock),
}))

vi.mock("@/lib/novel/host-port", () => ({
  isNovelHostPortsRegistered: hostPortsRegisteredMock,
  getNovelHostPorts: () => ({
    wikiStore: {
      getState: () => ({ offlineMode: hostOfflineModeMock() }),
    },
  }),
}))

import {
  clearEmbeddingBatchCache,
  fetchEmbeddingsBatch,
  getEmbeddingBatchCacheSize,
  runBoundedEmbeddingFallback,
} from "./embedding-batch"
import {
  registerCloudAiConsentPromptHandler,
  revokeCloudAiConsent,
} from "./privacy-consent"

function makeCfg(overrides: Partial<EmbeddingConfig> = {}): EmbeddingConfig {
  return {
    enabled: true,
    endpoint: "https://api.example.com/v1",
    model: "text-embedding-3-small",
    apiKey: "sk-test",
    ...overrides,
  }
}

describe("embedding-batch: single-request batch POST + bounded LRU cache + fallback (D2.2)", () => {
  beforeEach(() => {
    clearEmbeddingBatchCache()
    httpFetchMock.mockReset()
    hostPortsRegisteredMock.mockReturnValue(false)
    hostOfflineModeMock.mockReturnValue(false)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("空数组、离线、缺配置或已取消信号直接早退且零 HTTP 请求", async () => {
    expect(await fetchEmbeddingsBatch([], makeCfg())).toEqual([])
    expect(await fetchEmbeddingsBatch(["a"], makeCfg(), { offlineMode: true })).toEqual([undefined])
    expect(await fetchEmbeddingsBatch(["a"], makeCfg({ endpoint: "" }))).toEqual([undefined])
    expect(await fetchEmbeddingsBatch(["a"], makeCfg({ model: "" }))).toEqual([undefined])

    hostPortsRegisteredMock.mockReturnValue(true)
    hostOfflineModeMock.mockReturnValue(true)
    expect(await fetchEmbeddingsBatch(["a"], makeCfg())).toEqual([undefined])

    hostOfflineModeMock.mockReturnValue(false)
    const ac = new AbortController()
    ac.abort()
    expect(await fetchEmbeddingsBatch(["a"], makeCfg(), { signal: ac.signal })).toEqual([undefined])
    expect(httpFetchMock).not.toHaveBeenCalled()
  })

  it("N 条未缓存文本去重后单次 POST /embeddings 批量拉取，二次调用全命中 LRU 缓存（0 HTTP）", async () => {
    httpFetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: [
          { index: 1, embedding: [0, 1] },
          { index: 0, embedding: [1, 0] },
        ],
      }),
    })

    const cfg = makeCfg({ endpoint: "https://api.example.com/v1/embeddings/" })
    const first = await fetchEmbeddingsBatch(["  ", "甲", "乙", "甲"], cfg)
    expect(httpFetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = httpFetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("https://api.example.com/v1/embeddings")
    expect(JSON.parse(String(init.body))).toEqual({
      model: "text-embedding-3-small",
      input: ["甲", "乙"],
    })
    expect(first).toEqual([undefined, [1, 0], [0, 1], [1, 0]])
    expect(getEmbeddingBatchCacheSize()).toBe(2)

    // 热缓存命中（0 HTTP）
    const second = await fetchEmbeddingsBatch(["乙", "甲"], cfg)
    expect(httpFetchMock).toHaveBeenCalledTimes(1)
    expect(second).toEqual([[0, 1], [1, 0]])
  })

  it("支持 Matryoshka dimensions 透传、缺省 index 顺序回填与无效向量过滤", async () => {
    httpFetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: [
          { embedding: [3, 4, 99] },
          { index: 1, embedding: [Number.NaN, 1] },
          { index: 9, embedding: [1, 2] },
        ],
      }),
    })

    const cfg = makeCfg({ apiKey: "", outputDimensionality: 2 })
    const fallbackSingle = vi.fn(async (text: string) => (text === "b" ? [0.6, 0.8] : undefined))
    const out = await fetchEmbeddingsBatch(["a", "b"], cfg, { fallbackSingle })
    const [, init] = httpFetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({
      model: "text-embedding-3-small",
      input: ["a", "b"],
      dimensions: 2,
    })
    expect(out[0]).toEqual([0.6, 0.8])
    expect(out[1]).toEqual([0.6, 0.8])
    expect(fallbackSingle).toHaveBeenCalledTimes(1)
    expect(fallbackSingle).toHaveBeenCalledWith("b")
  })

  it("非 OpenAI 批量端点（Google/DashScope）直接走受限并发单条回退并写缓存", async () => {
    const googleCfg = makeCfg({ endpoint: "https://generativelanguage.googleapis.com/v1beta/models/embedContent" })
    const dashCfg = makeCfg({ endpoint: "https://dashscope.aliyuncs.com/api/v1/services/embeddings/text-embedding" })
    const single = vi.fn(async (text: string) => [text.length, 1])

    const gOut = await fetchEmbeddingsBatch(["g1", "g2"], googleCfg, { fallbackSingle: single })
    const dOut = await fetchEmbeddingsBatch(["d1"], dashCfg, { fallbackSingle: single })
    expect(httpFetchMock).not.toHaveBeenCalled()
    expect(gOut).toEqual([[2, 1], [2, 1]])
    expect(dOut).toEqual([[2, 1]])
    expect(single).toHaveBeenCalledTimes(3)
  })

  it("HTTP 非 2xx、非法 JSON 结构、网络异常安全降级到 fallbackSingle；飞行中 abort 立即停止回退扇出", async () => {
    httpFetchMock
      .mockResolvedValueOnce({ ok: false, status: 400 })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: "bad" }) })
      .mockRejectedValueOnce(new Error("network timeout"))

    const fallbackSingle = vi.fn(async () => [1, 2])
    expect(await fetchEmbeddingsBatch(["x1"], makeCfg(), { fallbackSingle })).toEqual([[1, 2]])
    expect(await fetchEmbeddingsBatch(["x2"], makeCfg(), { fallbackSingle })).toEqual([[1, 2]])
    expect(await fetchEmbeddingsBatch(["x3"], makeCfg(), { fallbackSingle })).toEqual([[1, 2]])
    expect(fallbackSingle).toHaveBeenCalledTimes(3)

    // 外部 signal 在请求进行中触发 abort，以及 timeoutMs=0 分支
    const ac = new AbortController()
    httpFetchMock.mockImplementationOnce(async (_u: string, init: RequestInit) => {
      ac.abort()
      expect(init.signal?.aborted).toBe(true)
      return { ok: false, status: 499 }
    })
    const abortedFallback = vi.fn(async () => [9, 9])
    const abortedRes = await fetchEmbeddingsBatch(["x4"], makeCfg(), {
      signal: ac.signal,
      timeoutMs: 0,
      fallbackSingle: abortedFallback,
    })
    expect(abortedRes).toEqual([undefined])
    expect(abortedFallback).not.toHaveBeenCalled()

    // D2.2 R9: 非批量端点（如 Google Gemini）在 fallbackSingle 飞行中 abort 后立即停止后续 worker 扇出
    const acFallback = new AbortController()
    const googleFallback = vi.fn(async (t: string) => {
      if (t === "g1") acFallback.abort()
      await new Promise((r) => setTimeout(r, 5))
      return [1, 1]
    })
    const googleCfg: EmbeddingConfig = {
      ...makeCfg(),
      endpoint: "https://generativelanguage.googleapis.com/v1beta/models",
    }
    const googleRes = await fetchEmbeddingsBatch(
      ["g1", "g2", "g3", "g4", "g5", "g6"],
      googleCfg,
      { signal: acFallback.signal, fallbackSingle: googleFallback },
    )
    expect(googleFallback.mock.calls.length).toBeLessThanOrEqual(3)
    expect(googleRes.every((v) => v === undefined)).toBe(true)
  })

  it("LRU 缓存在超过 256 条时逐出最旧条目并维持上限 <= 256", async () => {
    const texts = Array.from({ length: 260 }, (_, i) => `item-${i}`)
    httpFetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: texts.map((_, idx) => ({ index: idx, embedding: [idx + 1, 1] })),
      }),
    })
    const res = await fetchEmbeddingsBatch(texts, makeCfg())
    expect(res).toHaveLength(260)
    expect(getEmbeddingBatchCacheSize()).toBe(256)
  })

  it("runBoundedEmbeddingFallback 严格限制并发度 <= 3 并忽略无效向量", async () => {
    let active = 0
    let maxActive = 0
    const items = ["t0", "t1", "t2", "t3", "t4", "t5", "t6"]
    const out = await runBoundedEmbeddingFallback(items, async (t) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((r) => setTimeout(r, 5))
      active -= 1
      return t === "t3" ? [] : [t.length, 1]
    })
    expect(maxActive).toBeLessThanOrEqual(3)
    expect(out[3]).toBeUndefined()
    expect(out[0]).toEqual([2, 1])
    expect(out[6]).toEqual([2, 1])
  })

  it("SEC-01: declines cloud batch embedding without calling HTTP or fallbackSingle when consent is refused", async () => {
    revokeCloudAiConsent()
    const unregister = registerCloudAiConsentPromptHandler(async () => false)
    const fallbackSingle = vi.fn(async () => [1, 0])
    try {
      const out = await fetchEmbeddingsBatch(["hello"], makeCfg(), { fallbackSingle })
      expect(out).toEqual([undefined])
      expect(httpFetchMock).not.toHaveBeenCalled()
      expect(fallbackSingle).not.toHaveBeenCalled()
    } finally {
      unregister()
    }
  })
})
