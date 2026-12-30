// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  setRustAirGapMode: vi.fn(async (_enabled: boolean) => {}),
  upsertWikiFtsNative: vi.fn(async (_pp: string, _fp: string, _opts?: { throwOnError?: boolean }): Promise<unknown> => true),
  deleteWikiFtsNative: vi.fn(async (_pp: string, _fp: string, _opts?: { throwOnError?: boolean }): Promise<unknown> => true),
  httpFetch: vi.fn(),
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return { ...actual, isTauri: () => mocks.isTauri() }
})

vi.mock("@/lib/tauri-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri-fetch")>()
  return {
    ...actual,
    setRustAirGapMode: (enabled: boolean) => mocks.setRustAirGapMode(enabled),
    getHttpFetch: async () => mocks.httpFetch,
  }
})

vi.mock("@/lib/novel/kernel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/kernel")>()
  return {
    ...actual,
    upsertWikiFtsNative: (pp: string, fp: string, opts?: { throwOnError?: boolean }) =>
      mocks.upsertWikiFtsNative(pp, fp, opts),
    deleteWikiFtsNative: (pp: string, fp: string, opts?: { throwOnError?: boolean }) =>
      mocks.deleteWikiFtsNative(pp, fp, opts),
  }
})

import {
  CloudAiConsentDeclinedError,
  ensureCloudAiConsentForProvider,
  ensureCloudAiConsentForUrl,
  getCloudAiConsentRecord,
  grantCloudAiConsent,
  hasCloudAiConsent,
  isCloudAiEndpointUrl,
  isLocalAirGapEnabled,
  markCloudAiConsentHostFailed,
  markCloudAiConsentHostMounted,
  needsCloudAiConsentCheckForProvider,
  registerCloudAiConsentPromptHandler,
  revokeCloudAiConsent,
  subscribeCloudAiConsent,
  syncAirGapModeToRust,
} from "./privacy-consent"
import {
  clearWikiFtsSyncFailures,
  getWikiFtsSyncFailures,
  getWikiFtsSyncStats,
  retryFailedWikiFtsSync,
  startWikiFtsRetryScheduler,
  stopWikiFtsRetryScheduler,
  syncWikiFtsAfterDelete,
  syncWikiFtsAfterWrite,
} from "./wiki-fts-sync"
import {
  clearEmbeddingBatchCache,
  fetchEmbeddingsBatch,
  getEmbeddingBatchCacheSize,
  runBoundedEmbeddingFallback,
} from "./embedding-batch"
import {
  arabicToChineseDigits,
  formatMonthDayToChinese,
  formatNormalize,
  formatYearToChinese,
  normalizeMojibakeWithScore,
  textBadnessScore,
} from "./novel/export-kit/format-normalizer"
import {
  combineAbortSignals,
  extractJsonArraySpan,
  streamChat,
} from "./llm-client"
import type { LlmConfig } from "@/stores/wiki-store"
import type { EmbeddingConfig } from "@/types/app-config"

function createMemoryStorage(overrides?: Partial<Storage>): Storage {
  const map = new Map<string, string>()
  return {
    get length() { return map.size },
    clear() { map.clear() },
    getItem(k: string) { return map.get(k) ?? null },
    key(i: number) { return Array.from(map.keys())[i] ?? null },
    removeItem(k: string) { map.delete(k) },
    setItem(k: string, v: string) { map.set(k, v) },
    ...overrides,
  }
}

describe("release v2.52 coverage logic batch 6 — privacy-consent", () => {
  const origStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage")

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isTauri.mockReturnValue(false)
    Object.defineProperty(globalThis, "localStorage", {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    })
    revokeCloudAiConsent()
    markCloudAiConsentHostMounted(false)
  })

  afterEach(() => {
    vi.useRealTimers()
    markCloudAiConsentHostMounted(false)
    if (origStorageDesc) {
      Object.defineProperty(globalThis, "localStorage", origStorageDesc)
    }
  })

  it("classifies local/private/IPv6/invalid URLs vs cloud endpoints accurately", () => {
    expect(isCloudAiEndpointUrl("")).toBe(false)
    expect(isCloudAiEndpointUrl("not-a-valid-url")).toBe(false)
    expect(isCloudAiEndpointUrl("ftp://api.openai.com/v1")).toBe(false)
    expect(isCloudAiEndpointUrl("http://localhost:11434/v1")).toBe(false)
    expect(isCloudAiEndpointUrl("http://sub.localhost/v1")).toBe(false)
    expect(isCloudAiEndpointUrl("http://nas.local/v1")).toBe(false)
    expect(isCloudAiEndpointUrl("http://box.localdomain/v1")).toBe(false)
    expect(isCloudAiEndpointUrl("http://0.0.0.0:8080/v1")).toBe(false)
    expect(isCloudAiEndpointUrl("http://127.0.0.1:8080/v1")).toBe(false)
    expect(isCloudAiEndpointUrl("http://10.1.2.3/v1")).toBe(false)
    expect(isCloudAiEndpointUrl("http://172.20.0.1/v1")).toBe(false)
    expect(isCloudAiEndpointUrl("http://192.168.1.50/v1")).toBe(false)
    expect(isCloudAiEndpointUrl("http://8.8.8.8/v1")).toBe(true)
    expect(isCloudAiEndpointUrl("http://[::1]:11434/v1")).toBe(false)
    expect(isCloudAiEndpointUrl("http://[::]/v1")).toBe(false)
    expect(isCloudAiEndpointUrl("http://[::ffff:127.0.0.1]/v1")).toBe(false)
    expect(isCloudAiEndpointUrl("http://[::ffff:7f00:1]/v1")).toBe(false)
    expect(isCloudAiEndpointUrl("http://[::ffff:8.8.8.8]/v1")).toBe(true)
    expect(isCloudAiEndpointUrl("http://[2001:4860:4860::8888]/v1")).toBe(true)
    expect(isCloudAiEndpointUrl("https://api.openai.com/v1/chat/completions")).toBe(true)
  })

  it("handles broken localStorage, memory fallback, corrupted records, and throwing listeners", () => {
    const broken = createMemoryStorage({
      setItem() { throw new Error("quota exceeded") },
      removeItem() { throw new Error("locked") },
    })
    Object.defineProperty(globalThis, "localStorage", { value: broken, configurable: true, writable: true })

    const unsubBad = subscribeCloudAiConsent(() => { throw new Error("listener boom") })
    const rec = grantCloudAiConsent("api.openai.com")
    expect(rec.lastEndpointHost).toBe("api.openai.com")
    revokeCloudAiConsent()
    unsubBad()

    // localStorage getter throwing -> memory fallback
    Object.defineProperty(globalThis, "localStorage", {
      get() { throw new Error("security error") },
      configurable: true,
    })
    const memRec = grantCloudAiConsent("api.anthropic.com")
    expect(getCloudAiConsentRecord()?.lastEndpointHost).toBe("api.anthropic.com")
    expect(hasCloudAiConsent()).toBe(true)
    expect(memRec.granted).toBe(true)
    revokeCloudAiConsent()
    expect(getCloudAiConsentRecord()).toBeNull()

    // Corrupted JSON and mismatched version
    const good = createMemoryStorage()
    Object.defineProperty(globalThis, "localStorage", { value: good, configurable: true, writable: true })
    good.setItem("niko.privacy.cloudAiConsent.v1", "{bad-json")
    expect(getCloudAiConsentRecord()).toBeNull()
    good.setItem("niko.privacy.cloudAiConsent.v1", JSON.stringify({ version: "old", granted: true, grantedAt: "2026-01-01" }))
    expect(getCloudAiConsentRecord()).toBeNull()
  })

  it("enforces fail-closed host wait, failure, timeout, coalescing, provider checks, and Air-Gap IPC warning", async () => {
    expect(needsCloudAiConsentCheckForProvider("openai")).toBe(false)
    expect(needsCloudAiConsentCheckForProvider("claude-code")).toBe(false)

    // Host mounted + hostFailed -> immediate fail-closed
    markCloudAiConsentHostMounted(true)
    expect(needsCloudAiConsentCheckForProvider("claude-code")).toBe(true)
    markCloudAiConsentHostFailed()
    await expect(ensureCloudAiConsentForUrl("https://api.openai.com/v1")).rejects.toBeInstanceOf(CloudAiConsentDeclinedError)

    // Host mounted + timeout waiting for handler -> fail-closed
    vi.useFakeTimers()
    markCloudAiConsentHostMounted(true)
    const pTimeout = ensureCloudAiConsentForUrl("https://api.openai.com/v1")
    const handledTimeout = pTimeout.catch((e) => e)
    await vi.advanceTimersByTimeAsync(5100)
    expect(await handledTimeout).toBeInstanceOf(CloudAiConsentDeclinedError)
    vi.useRealTimers()

    // Host mounted + handler registers asynchronously while waiting + handler throws -> fail-closed
    markCloudAiConsentHostMounted(true)
    const pWait = ensureCloudAiConsentForProvider("claude-code")
    const unregThrow = registerCloudAiConsentPromptHandler(async () => {
      throw new Error("dialog crashed")
    })
    await expect(pWait).rejects.toBeInstanceOf(CloudAiConsentDeclinedError)
    unregThrow()

    // Coalesced concurrent prompts returning true auto-grants consent
    let calls = 0
    const unregOk = registerCloudAiConsentPromptHandler(async () => {
      calls += 1
      return true
    })
    await Promise.all([
      ensureCloudAiConsentForProvider("codex-cli"),
      ensureCloudAiConsentForProvider("codex-cli", "https://api.openai.com/v1"),
    ])
    expect(calls).toBe(1)
    expect(hasCloudAiConsent()).toBe(true)
    expect(needsCloudAiConsentCheckForProvider("claude-code")).toBe(false)
    await ensureCloudAiConsentForProvider("openai", "https://api.openai.com/v1")
    unregOk()

    // syncAirGapModeToRust warning path + rollback on IPC failure
    mocks.isTauri.mockReturnValue(true)
    mocks.setRustAirGapMode.mockRejectedValueOnce(new Error("ipc offline"))
    await syncAirGapModeToRust(true)
    expect(isLocalAirGapEnabled()).toBe(false)
    await syncAirGapModeToRust(true)
    expect(isLocalAirGapEnabled()).toBe(true)
    await syncAirGapModeToRust(false)
    expect(isLocalAirGapEnabled()).toBe(false)
  })
})

describe("release v2.52 coverage logic batch 6 — wiki-fts-sync", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stopWikiFtsRetryScheduler()
    clearWikiFtsSyncFailures()
    mocks.isTauri.mockReturnValue(false)
    mocks.upsertWikiFtsNative.mockResolvedValue(true)
    mocks.deleteWikiFtsNative.mockResolvedValue(true)
  })

  afterEach(() => {
    stopWikiFtsRetryScheduler()
    clearWikiFtsSyncFailures()
    vi.useRealTimers()
  })

  it("evicts oldest failures beyond 200 and exercises retry scheduler timers, backoff, exhaustion, and recovery", async () => {
    // 201 distinct failures -> hits FIFO eviction
    mocks.upsertWikiFtsNative.mockRejectedValue(new Error("sqlite busy"))
    const files = Array.from({ length: 201 }, (_, i) => `wiki/p${i}.md`)
    await syncWikiFtsAfterWrite("C:\\proj\\fts", files)
    expect(getWikiFtsSyncStats().pendingFailureCount).toBe(200)
    expect(getWikiFtsSyncStats().evictedCount).toBeGreaterThanOrEqual(1)

    // Clear by project path
    expect(clearWikiFtsSyncFailures("C:/proj/fts")).toBe(200)
    expect(getWikiFtsSyncFailures("C:/proj/fts")).toHaveLength(0)

    // Empty retry
    expect(await retryFailedWikiFtsSync("C:/proj/fts")).toEqual({ attempted: 0, succeeded: 0, remaining: 0 })

    // Empty project path returns noop
    const noopStop = startWikiFtsRetryScheduler("   ")
    noopStop()

    // Delete op failure + Tauri null return treated as error
    mocks.isTauri.mockReturnValue(true)
    mocks.deleteWikiFtsNative.mockResolvedValueOnce(null)
    await syncWikiFtsAfterDelete("C:/proj/fts", ["wiki/del.md"])
    expect(getWikiFtsSyncFailures("C:/proj/fts")).toHaveLength(1)

    // Scheduler with fake timers: initial retry fails (attempts=2 -> hits maxAttemptsPerEntry=2 exhaustion warning),
    // then next timer tick fires and skips exhausted entries, then recover on clear.
    vi.useFakeTimers()
    mocks.deleteWikiFtsNative.mockRejectedValue(new Error("still locked"))
    const stop = startWikiFtsRetryScheduler("C:/proj/fts", {
      baseIntervalMs: 100,
      maxBackoffMs: 250,
      maxAttemptsPerEntry: 2,
    })
    await vi.advanceTimersByTimeAsync(150)
    await vi.advanceTimersByTimeAsync(300)
    expect(getWikiFtsSyncFailures("C:/proj/fts")[0]?.attempts).toBeGreaterThanOrEqual(2)

    // Add a fresh retryable write failure and let recovery succeed on next tick
    clearWikiFtsSyncFailures("C:/proj/fts")
    mocks.isTauri.mockReturnValue(false)
    mocks.upsertWikiFtsNative.mockRejectedValueOnce(new Error("transient"))
    await syncWikiFtsAfterWrite("C:/proj/fts", ["wiki/ok.md"])
    mocks.upsertWikiFtsNative.mockResolvedValue(true)
    await vi.advanceTimersByTimeAsync(300)
    expect(getWikiFtsSyncFailures("C:/proj/fts")).toHaveLength(0)
    // Next tick sees 0 entries and resets delay
    await vi.advanceTimersByTimeAsync(300)

    // Invalid option bounds fall back to defaults cleanly
    const stop2 = startWikiFtsRetryScheduler("C:/proj/fts", {
      baseIntervalMs: -10,
      maxBackoffMs: Number.NaN,
      maxAttemptsPerEntry: 0,
    })
    stop() // old stop should not stop newer scheduler id
    stop2()
  })
})

describe("release v2.52 coverage logic batch 6 — embedding-batch", () => {
  const baseCfg: EmbeddingConfig = {
    enabled: true,
    endpoint: "https://api.openai.com/v1",
    model: "text-embedding-3-small",
    apiKey: "sk-test",
    outputDimensionality: 2,
  }

  beforeEach(() => {
    vi.clearAllMocks()
    clearEmbeddingBatchCache()
    revokeCloudAiConsent()
    markCloudAiConsentHostMounted(false)
  })

  afterEach(() => {
    clearEmbeddingBatchCache()
    markCloudAiConsentHostMounted(false)
  })

  it("handles batch caching, LRU eviction, consent decline, non-OpenAI fallback, HTTP errors, and abort", async () => {
    expect(await fetchEmbeddingsBatch([], baseCfg)).toEqual([])
    expect(await fetchEmbeddingsBatch(["a"], baseCfg, { offlineMode: true })).toEqual([undefined])

    // Consent declined before POST
    markCloudAiConsentHostMounted(true)
    const unregDecline = registerCloudAiConsentPromptHandler(async () => false)
    expect(await fetchEmbeddingsBatch(["hello"], baseCfg)).toEqual([undefined])
    unregDecline()
    markCloudAiConsentHostMounted(false)

    // Batch POST success with duplicate inputs + whitespace + omitted index fallback
    mocks.httpFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: [
          { embedding: [3, 4] }, // omitted index -> uses i=0
          { index: 1, embedding: [0, 5] },
        ],
      }),
    })
    const res = await fetchEmbeddingsBatch(["  ", "alpha", "alpha", "beta"], baseCfg)
    expect(res[0]).toBeUndefined()
    expect(res[1]).toHaveLength(2)
    expect(res[2]).toEqual(res[1])
    expect(res[3]).toHaveLength(2)

    // Cache hit path (0 HTTP calls)
    const cachedRes = await fetchEmbeddingsBatch(["alpha"], baseCfg)
    expect(cachedRes[0]).toEqual(res[1])
    expect(mocks.httpFetch).toHaveBeenCalledTimes(1)

    // Non-ok response & network exception fallback to bounded single resolver
    mocks.httpFetch.mockResolvedValueOnce({ ok: false, status: 500 })
    const fb1 = await fetchEmbeddingsBatch(["gamma"], baseCfg, {
      fallbackSingle: async () => [1, 0],
    })
    expect(fb1[0]).toEqual([1, 0])

    mocks.httpFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ data: "not-array" }) })
    const fb2 = await fetchEmbeddingsBatch(["delta"], baseCfg, {
      fallbackSingle: async () => [0, 1],
    })
    expect(fb2[0]).toEqual([0, 1])

    mocks.httpFetch.mockRejectedValueOnce(new Error("socket closed"))
    const fb3 = await fetchEmbeddingsBatch(["eps"], { ...baseCfg, apiKey: "", outputDimensionality: undefined }, {
      timeoutMs: 0,
      fallbackSingle: async () => [1, 1],
    })
    expect(fb3[0]).toEqual([1, 1])

    // Google & DashScope skip OpenAI batch POST and use fallbackSingle
    const fbGoogle = await fetchEmbeddingsBatch(
      ["g1"],
      { endpoint: "https://generativelanguage.googleapis.com/v1beta/models/em:embedContent", model: "em", apiKey: "k" } as never,
      { fallbackSingle: async () => [0.5, 0.5] },
    )
    expect(fbGoogle[0]).toEqual([0.5, 0.5])

    const fbDash = await fetchEmbeddingsBatch(
      ["d1"],
      { endpoint: "https://dashscope.aliyuncs.com/api/v1/services/embeddings/text-embedding/text-embedding", model: "em", apiKey: "k" } as never,
      { fallbackSingle: async () => [0.2, 0.8] },
    )
    expect(fbDash[0]).toEqual([0.2, 0.8])

    // Aborted signal mid-fallback
    const ac = new AbortController()
    const fbAborted = await runBoundedEmbeddingFallback(["x", "y"], async () => {
      ac.abort()
      return [1, 2]
    }, ac.signal)
    expect(fbAborted).toEqual([undefined, undefined])

    // LRU eviction past 256 entries
    const many = Array.from({ length: 260 }, (_, i) => `item-${i}`)
    mocks.httpFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: many.map((_, i) => ({ index: i, embedding: [1, 0] })) }),
    })
    await fetchEmbeddingsBatch(many, baseCfg)
    expect(getEmbeddingBatchCacheSize()).toBeLessThanOrEqual(256)
  })
})

describe("release v2.52 coverage logic batch 6 — format-normalizer", () => {
  it("covers Chinese digits, mojibake badness & UTF-8/GBK/Latin1 repair, technical span isolation, and quotes", () => {
    expect(arabicToChineseDigits(-1)).toBe("-1")
    expect(arabicToChineseDigits(0)).toBe("零")
    expect(arabicToChineseDigits(5)).toBe("五")
    expect(arabicToChineseDigits(10)).toBe("十")
    expect(arabicToChineseDigits(15)).toBe("十五")
    expect(arabicToChineseDigits(23)).toBe("二十三")
    expect(arabicToChineseDigits(100)).toBe("一百")
    expect(arabicToChineseDigits(105)).toBe("一百五")
    expect(arabicToChineseDigits(2026)).toBe("二零二六")
    expect(formatYearToChinese(999)).toBe("999")
    expect(formatYearToChinese(1987)).toBe("一九八七年")
    expect(formatMonthDayToChinese(13, 1)).toBe("13月1日")
    expect(formatMonthDayToChinese(3, 15)).toBe("三月十五日")

    expect(textBadnessScore("")).toBe(0)
    expect(textBadnessScore("正常中文文本")).toBe(0)
    expect(textBadnessScore("bad\ufffd\x01\x0b\x0c\x0e\x7f\ue001")).toBeGreaterThan(1000)
    expect(textBadnessScore("中文é")).toBeGreaterThan(0)
    expect(textBadnessScore("éè")).toBeGreaterThan(0)

    // UTF-8 bytes decoded as GBK -> repaired back to clean Chinese
    const gbkGarbled = new TextDecoder("gbk").decode(new TextEncoder().encode("测试中文乱码修复效果不错"))
    expect(textBadnessScore(gbkGarbled)).toBeGreaterThan(0)
    const gbkFixed = normalizeMojibakeWithScore(gbkGarbled)
    expect(gbkFixed.changed).toBe(true)
    expect(gbkFixed.text).toBe("测试中文乱码修复效果不错")

    // UTF-8 bytes misread as Windows-1252 (with 0x80..0x9f mapped chars like \u20ac)
    const win1252Mojibake = "Ã© â€™"
    const fixedLatin = normalizeMojibakeWithScore(win1252Mojibake)
    expect(fixedLatin.changed).toBe(true)

    // Unrepairable U+FFFD returns unchanged
    const unfixable = normalizeMojibakeWithScore("坏掉\ufffd字符")
    expect(unfixable.changed).toBe(false)
    expect(normalizeMojibakeWithScore("").changed).toBe(false)
    expect(normalizeMojibakeWithScore("干净文本").changed).toBe(false)

    // Technical span masking with sentinel collision (\uf000) + balanced parens URL + trailing punct + quotes + fullwidth + pangu
    const raw =
      "\uf000访问 https://en.wikipedia.org/wiki/Test_(ok). 和 https://example.com/a)! " +
      "代码 `a,b` 与 ```js\nconst x=1;\n``` 在 2026年3月15日，他说”你好”，她回『好』！！！\n" +
      "太棒了！真好！太强！绝了！妙啊！哈哈！非常不错。"
    const res = formatNormalize(raw, {
      enableFullwidth: true,
      enablePangu: true,
      enableColloquial: true,
      enableDeleteOnSight: false,
      enableMojibakeFix: false,
      maxReplacements: 2,
      replacements: [
        { from: "绝了", to: [], deleteInstead: true } as never,
        { from: "妙啊", to: ["好极了"] } as never,
      ],
    })
    expect(res.text).toContain("https://en.wikipedia.org/wiki/Test_")
    expect(res.text).toContain("`a,b`")
    expect(res.exclamationReduced).toBeGreaterThan(0)
    expect(res.numberNormalized).toBeGreaterThan(0)
    expect(formatNormalize("").changed).toBe(false)
  })
})

describe("release v2.52 coverage logic batch 6 — llm-client edge branches", () => {
  const baseLlm: LlmConfig = {
    provider: "openai",
    apiKey: "sk-test",
    model: "gpt-4o-mini",
    ollamaUrl: "",
    customEndpoint: "http://127.0.0.1:18080/v1",
    maxContextSize: 4096,
  }

  beforeEach(() => {
    vi.clearAllMocks()
    revokeCloudAiConsent()
    markCloudAiConsentHostMounted(false)
  })

  it("covers combineAbortSignals polyfill fallback and extractJsonArraySpan unmatched bracket fallback", () => {
    expect(combineAbortSignals()).toBeUndefined()
    const c1 = new AbortController()
    expect(combineAbortSignals(c1.signal)).toBe(c1.signal)

    const origAny = AbortSignal.any
    try {
      Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true, writable: true })
      const a = new AbortController()
      const b = new AbortController()
      const combined = combineAbortSignals(a.signal, b.signal)!
      expect(combined.aborted).toBe(false)
      a.abort()
      expect(combined.aborted).toBe(true)

      const already = new AbortController()
      already.abort()
      const combined2 = combineAbortSignals(already.signal, b.signal)!
      expect(combined2.aborted).toBe(true)
    } finally {
      Object.defineProperty(AbortSignal, "any", { value: origAny, configurable: true, writable: true })
    }

    expect(extractJsonArraySpan("no array here")).toBeNull()
    expect(extractJsonArraySpan("prefix [1, [2]] suffix")).toBe("[1, [2]]")
    expect(extractJsonArraySpan("unbalanced [1, 2]]")).toBe("[1, 2]]")
  })

  it("covers Azure 404 hint, null response body, non-Error throw, and SSE empty thinking heartbeat", async () => {
    // 1) Azure 404 deployment not found
    mocks.httpFetch.mockResolvedValueOnce(new Response("DeploymentNotFound", { status: 404 }))
    const azureErrors: Error[] = []
    await streamChat(
      { ...baseLlm, provider: "azure", customEndpoint: "https://myres.openai.azure.com", model: "my-dep" },
      [{ role: "user", content: "hi" }],
      { onToken: () => {}, onDone: () => {}, onError: (e) => azureErrors.push(e) },
    )
    expect(azureErrors[0]?.message).toContain("Azure OpenAI")

    // 2) Response body is null
    mocks.httpFetch.mockResolvedValueOnce({ ok: true, status: 200, body: null } as unknown as Response)
    const nullBodyErrors: Error[] = []
    await streamChat(
      baseLlm,
      [{ role: "user", content: "hi" }],
      { onToken: () => {}, onDone: () => {}, onError: (e) => nullBodyErrors.push(e) },
    )
    expect(nullBodyErrors[0]?.message).toContain("Response body is null")

    // 3) Non-Error thrown during fetch -> wrapped Error + parse error classification
    mocks.httpFetch.mockRejectedValueOnce("JSON parse broken")
    const nonErrors: Error[] = []
    await streamChat(
      baseLlm,
      [{ role: "user", content: "hi" }],
      { onToken: () => {}, onDone: () => {}, onError: (e) => nonErrors.push(e) },
    )
    expect(nonErrors[0]?.message).toContain("JSON parse broken")

    // 4) SSE stream with empty thinking heartbeat + finish_reason + [DONE]
    const enc = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode('data: {"choices":[{"delta":{"reasoning_content":""}}]}\n\n'))
        controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'))
        controller.enqueue(enc.encode("data: [DONE]\n\n"))
        controller.close()
      },
    })
    mocks.httpFetch.mockResolvedValueOnce({ ok: true, status: 200, body: stream } as unknown as Response)
    const tokens: string[] = []
    let done = false
    await streamChat(
      baseLlm,
      [{ role: "user", content: "hi" }],
      {
        onToken: (t) => tokens.push(t),
        onDone: () => { done = true },
        onError: () => {},
        onFinishReason: () => {},
      },
    )
    expect(tokens.join("")).toBe("ok")
    expect(done).toBe(true)
  })
})
