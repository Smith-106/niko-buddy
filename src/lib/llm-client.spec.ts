import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import { getProviderConfig } from "./llm-providers"

// ── mocks ────────────────────────────────────────────────────────────────
const mocks = vi.hoisted(() => {
  const fsReadFile = vi.fn()
  const fsWriteFileAtomic = vi.fn()
  const getHttpFetch = vi.fn()
  const isFetchNetworkError = vi.fn()
  const streamClaudeCodeCli = vi.fn()
  const streamCodexCli = vi.fn()
  const resolveRuntimeLocalCliConfig = vi.fn()
  const probeEndpointReachability = vi.fn()
  const detectLocalCliConfig = vi.fn()
  const ensureCursorProxyRunning = vi.fn()
  const withCursorProxyEndpoint = vi.fn()
  return {
    fsReadFile,
    fsWriteFileAtomic,
    getHttpFetch,
    isFetchNetworkError,
    streamClaudeCodeCli,
    streamCodexCli,
    resolveRuntimeLocalCliConfig,
    probeEndpointReachability,
    detectLocalCliConfig,
    ensureCursorProxyRunning,
    withCursorProxyEndpoint,
    globalFetch: vi.fn(),
  }
})

vi.mock("@/lib/tauri-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri-fetch")>()
  return {
    ...actual,
      getHttpFetch: (...a: unknown[]) => mocks.getHttpFetch(...a),
      isFetchNetworkError: (e: unknown) => mocks.isFetchNetworkError(e),
    
  }
})

vi.mock("./endpoint-probe", () => ({
  probeEndpointReachability: (...a: unknown[]) => mocks.probeEndpointReachability(...a),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: (...a: unknown[]) => mocks.fsReadFile(...a),
      writeFileAtomic: (...a: unknown[]) => mocks.fsWriteFileAtomic(...a),
    
  }
})

vi.mock("./claude-cli-transport", () => ({
  streamClaudeCodeCli: (...a: unknown[]) => mocks.streamClaudeCodeCli(...a),
}))

vi.mock("./codex-cli-transport", () => ({
  streamCodexCli: (...a: unknown[]) => mocks.streamCodexCli(...a),
}))

// llm-request-trace 默认直通真实实现；单测按需让某一 builder 抛错，
// 覆盖 llm-client 内「诊断失败不拖垮请求」的两个 catch（cachePrefix / cacheDiagnostics）。
const traceFaults = vi.hoisted(() => ({
  throwPrefix: false,
  throwTrace: false,
  delayPrefix: null as null | (() => Promise<void>),
}))
vi.mock("./llm-request-trace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./llm-request-trace")>()
  return {
    ...actual,
    buildLlmRequestPrefixDescriptor: async (...a: never[]) => {
      if (traceFaults.delayPrefix) await traceFaults.delayPrefix()
      if (traceFaults.throwPrefix) throw new Error("prefix hash boom")
      return (actual.buildLlmRequestPrefixDescriptor as (...a: never[]) => Promise<unknown>)(...a)
    },
    buildLlmRequestCacheTrace: (...a: never[]) => {
      if (traceFaults.throwTrace) throw new Error("trace boom")
      return (actual.buildLlmRequestCacheTrace as (...a: never[]) => unknown)(...a)
    },
  }
})

vi.mock("./local-cli-config", () => ({
  resolveRuntimeLocalCliConfig: (c: LlmConfig) => mocks.resolveRuntimeLocalCliConfig(c),
  detectLocalCliConfig: (...a: unknown[]) => mocks.detectLocalCliConfig(...a),
}))

vi.mock("./cursor-cli-proxy", () => ({
  ensureCursorProxyRunning: (...a: unknown[]) => mocks.ensureCursorProxyRunning(...a),
  withCursorProxyEndpoint: (c: unknown) => mocks.withCursorProxyEndpoint(c),
}))

import {
  __clearContinuityMetricsBufferForTest,
  __clearMetricsBufferForTest,
  __peekMetricsBufferForTest,
  __resetRequestTraceCollectorForTest,
  collectContinuityMetric,
  collectLLMMetric,
  combineAbortSignals,
  defaultModelHealthRegistry,
  EndpointUnreachableError,
  extractJsonArraySpan,
  flushContinuityMetrics,
  flushMetrics,
  clampMaxConcurrency,
  isCapacityLimitResponse,
  isOutputTruncatedError,
  isRequestCancelledError,
  isTransportInactivityError,
  resetModelHealthRegistry,
  setContinuityMetricsFilePath,
  setMetricsFilePath,
  setMetricsTraceId,
  shouldRetryWithBrowserFetch,
  streamChat,
  streamChatWithFailover,
  stripCodeFence,
} from "./llm-client"
import { __endpointSlotStateForTest, acquireEndpointSlot } from "./llm-endpoint-slot"
import { sendRequestWithRetries } from "./llm-request-attempt"

// ── helpers ───────────────────────────────────────────────────────────────

function llmConfig(overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    provider: "openai",
    apiKey: "sk-test",
    model: "gpt-4o",
    ollamaUrl: "http://localhost:11434",
    customEndpoint: "",
    maxContextSize: 128000,
    apiMode: "chat_completions",
    reasoning: { mode: "auto" },
    ...overrides,
  }
}

function sseLines(...lines: string[]): string {
  return lines.map((l) => `${l}\n\n`).join("")
}

function streamResponse(text: string, status = 200): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text))
      controller.close()
    },
  })
  return new Response(stream, { status, statusText: status === 200 ? "OK" : "ERROR" })
}

function netError(message = "Load failed"): Error {
  const e = new TypeError(message)
  ;(e as Error & { __network?: boolean }).__network = true
  return e
}

function makeCallbacks() {
  return {
    onToken: vi.fn(),
    onReasoningToken: vi.fn(),
    onDone: vi.fn(),
    onError: vi.fn(),
    onStatus: vi.fn(),
  }
}

/** fetch mock that keeps the request signal wired to rejection. */
function abortAwareFetch(resolveWith: () => Promise<Response>): typeof fetch {
  return ((_url: unknown, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    if (init?.signal?.aborted) {
      reject(new DOMException("The operation was aborted.", "AbortError"))
      return
    }
    init?.signal?.addEventListener("abort", () => {
      reject(new DOMException("The operation was aborted.", "AbortError"))
    })
    void resolveWith().then(resolve, reject)
  })) as typeof fetch
}

function setupHttpFetch(mockFetch: typeof fetch): void {
  mocks.getHttpFetch.mockResolvedValue(mockFetch as never)
}

const openAiToken = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}`
const openAiReasoning = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: content } }] })}`
const openAiUsage = (input: number, output: number) =>
  `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: input, completion_tokens: output } })}`
/**
 * OpenAI 形状的带缓存明细 usage。
 *
 * OpenAI 的 `prompt_tokens` **已包含**缓存命中部分（cached 是子集），所以
 * `input` 不能与 `cached` 相加。Anthropic 相反（见 anthropicUsage）。
 */
const openAiUsageWithCache = (input: number, output: number, cached: number) =>
  `data: ${JSON.stringify({
    choices: [],
    usage: {
      prompt_tokens: input,
      completion_tokens: output,
      prompt_tokens_details: { cached_tokens: cached },
    },
  })}`
/**
 * Anthropic 形状的带缓存明细 usage。
 *
 * Anthropic 的 `input_tokens` **不包含**缓存部分，总量 = input + cacheRead +
 * cacheWrite（800 = 100 + 500 + 200）。这是与 OpenAI 相反的语义，也是
 * cacheWriteTokens（首次写入溢价）唯一能产生的路径。
 */
const anthropicUsage = (input: number, output: number, cacheRead: number, cacheWrite: number) =>
  `data: ${JSON.stringify({
    type: "message_start",
    message: {
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: cacheRead,
        cache_creation_input_tokens: cacheWrite,
      },
    },
  })}`

beforeEach(() => {
  resetModelHealthRegistry()
  __clearMetricsBufferForTest()
  __clearContinuityMetricsBufferForTest()
  // 模块级 trace 环形缓冲不清会让前一个用例的 trace 被当成「上一次同前缀请求」
  __resetRequestTraceCollectorForTest()
  setMetricsFilePath("")
  setContinuityMetricsFilePath("")
  mocks.fsReadFile.mockReset()
  mocks.fsWriteFileAtomic.mockReset()
  mocks.getHttpFetch.mockReset()
  mocks.isFetchNetworkError.mockReset()
  mocks.streamClaudeCodeCli.mockReset()
  mocks.streamCodexCli.mockReset()
  traceFaults.throwPrefix = false
  traceFaults.throwTrace = false
  mocks.resolveRuntimeLocalCliConfig.mockReset()
  mocks.resolveRuntimeLocalCliConfig.mockImplementation(async (c: LlmConfig) => c)
  mocks.probeEndpointReachability.mockReset()
  mocks.probeEndpointReachability.mockResolvedValue({ reachable: true, latencyMs: 1 })
  mocks.detectLocalCliConfig.mockReset()
  mocks.detectLocalCliConfig.mockResolvedValue({
    installed: true,
    version: "1.0.0",
    path: "claude",
    model: null,
    error: null,
  })
  mocks.isFetchNetworkError.mockImplementation((e: unknown) =>
    (e as Error & { __network?: boolean })?.__network === true,
  )
})

afterEach(() => {
  resetModelHealthRegistry()
  vi.useRealTimers()
  mocks.globalFetch.mockReset()
})

// ── metrics ───────────────────────────────────────────────────────────────

describe("LLM metrics buffer + flush", () => {
  it("collectLLMMetric buffers and applies the default trace id", async () => {
    setMetricsFilePath("/tmp/metrics.jsonl")
    setMetricsTraceId("trace-1")
    collectLLMMetric({ ts: "t", model: "m", provider: "openai", durationMs: 1, success: true })
    setMetricsTraceId("trace-2")
    collectLLMMetric({ ts: "t2", model: "m", provider: "openai", durationMs: 2, success: true, traceId: "explicit" })

    mocks.fsWriteFileAtomic.mockResolvedValue(undefined)
    mocks.fsReadFile.mockRejectedValue(new Error("no file"))
    const n = await flushMetrics()
    expect(n).toBe(2)
    expect(mocks.fsWriteFileAtomic).toHaveBeenCalledTimes(1)
    const [path, content] = mocks.fsWriteFileAtomic.mock.calls[0] as [string, string]
    expect(path).toBe("/tmp/metrics.jsonl")
    expect(content).toContain('"traceId":"trace-1"')
    expect(content).toContain('"traceId":"explicit"')
  })

  it("flushMetrics: no path or empty buffer returns 0", async () => {
    expect(await flushMetrics()).toBe(0)
    setMetricsFilePath("/tmp/metrics.jsonl")
    expect(await flushMetrics()).toBe(0)
  })

  it("flushMetrics: appends to existing content with a trailing newline", async () => {
    setMetricsFilePath("/tmp/metrics.jsonl")
    collectLLMMetric({ ts: "t", model: "m", provider: "openai", durationMs: 1, success: true })
    mocks.fsReadFile.mockResolvedValue("{\"old\":true}")
    mocks.fsWriteFileAtomic.mockResolvedValue(undefined)
    expect(await flushMetrics()).toBe(1)
    const [, content] = mocks.fsWriteFileAtomic.mock.calls[0] as [string, string]
    expect(content.startsWith("{\"old\":true}\n")).toBe(true)
  })

  it("flushMetrics: on failure restores the buffer and returns 0", async () => {
    setMetricsFilePath("/tmp/metrics.jsonl")
    collectLLMMetric({ ts: "t", model: "m", provider: "openai", durationMs: 1, success: false, errorKind: "timeout" })
    mocks.fsReadFile.mockRejectedValue(new Error("ENOENT: no such file"))
    mocks.fsWriteFileAtomic.mockRejectedValue(new Error("disk full"))
    expect(await flushMetrics()).toBe(0)
    // buffer restored → next flush succeeds
    mocks.fsWriteFileAtomic.mockResolvedValue(undefined)
    expect(await flushMetrics()).toBe(1)
  })

  it("auto-flushes when the buffer reaches 500", async () => {
    setMetricsFilePath("/tmp/metrics.jsonl")
    mocks.fsWriteFileAtomic.mockResolvedValue(undefined)
    mocks.fsReadFile.mockRejectedValue(new Error("no file"))
    for (let i = 0; i < 500; i++) {
      collectLLMMetric({ ts: "t", model: "m", provider: "openai", durationMs: i, success: true })
    }
    await vi.waitFor(() => {
      expect(mocks.fsWriteFileAtomic).toHaveBeenCalled()
    })
  })

  it("continuity metrics: collect, flush with existing content, restore on failure", async () => {
    setContinuityMetricsFilePath("/tmp/continuity.jsonl")
    const metric = {
      execution_ms: 1,
      critical_count: 0,
      high_count: 0,
      warning_count: 0,
      data_gap_count: 0,
      overrides_hit: 0,
      short_circuit_hits: 0,
      engine_error_count: 0,
      gate: "consistency" as const,
      timestamp: "t",
    }
    collectContinuityMetric(metric)
    mocks.fsReadFile.mockRejectedValue(new Error("ENOENT: no such file"))
    mocks.fsWriteFileAtomic.mockRejectedValue(new Error("disk full"))
    expect(await flushContinuityMetrics()).toBe(0)
    mocks.fsWriteFileAtomic.mockResolvedValue(undefined)
    expect(await flushContinuityMetrics()).toBe(1)
    const [, content] = mocks.fsWriteFileAtomic.mock.calls[0] as [string, string]
    expect(content).toContain('"gate":"consistency"')
    expect(await flushContinuityMetrics()).toBe(0) // buffer drained
  })

  it("auto-flushes the continuity buffer at 500 entries", async () => {
    setContinuityMetricsFilePath("/tmp/continuity.jsonl")
    mocks.fsWriteFileAtomic.mockResolvedValue(undefined)
    mocks.fsReadFile.mockRejectedValue(new Error("no file"))
    const base = {
      critical_count: 0, high_count: 0, warning_count: 0, data_gap_count: 0,
      overrides_hit: 0, short_circuit_hits: 0, engine_error_count: 0,
    }
    for (let i = 0; i < 500; i++) {
      collectContinuityMetric({ ...base, execution_ms: i, gate: "consistency" as const, timestamp: "t" })
    }
    await vi.waitFor(() => {
      expect(mocks.fsWriteFileAtomic).toHaveBeenCalled()
    })
  })

  it("flush failure with a non-Error reason logs the stringified reason", async () => {
    setMetricsFilePath("/tmp/metrics.jsonl")
    collectLLMMetric({ ts: "t", model: "m", provider: "openai", durationMs: 1, success: true })
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      mocks.fsReadFile.mockResolvedValue("")
      mocks.fsWriteFileAtomic.mockRejectedValue("boom-string")
      expect(await flushMetrics()).toBe(0)
      expect(errorSpy).toHaveBeenCalledWith("[metrics] flush failed:", "boom-string")
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("retains combined entries up to 2000 and keeps newest 2000 with warning on overflow", async () => {
    for (let i = 0; i < 1500; i++) {
      collectLLMMetric({ ts: `old-${i}`, model: "m", provider: "openai", durationMs: i, success: true })
    }
    setMetricsFilePath("/tmp/metrics.jsonl")
    let rejectRead!: (e: unknown) => void
    mocks.fsReadFile.mockImplementation(() => new Promise((_res, rej) => { rejectRead = rej }))
    mocks.fsWriteFileAtomic.mockRejectedValue(new Error("disk full"))
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const flushing = flushMetrics()
      await vi.waitFor(() => expect(mocks.fsReadFile).toHaveBeenCalled())
      setMetricsFilePath("") // disable auto-flush while the flush is in flight
      for (let i = 0; i < 1000; i++) {
        collectLLMMetric({ ts: `new-${i}`, model: "m", provider: "openai", durationMs: 1500 + i, success: true })
      }
      rejectRead(new Error("disk full"))
      expect(await flushing).toBe(0)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("dropped oldest 500 entries"))

      setMetricsFilePath("/tmp/metrics.jsonl")
      mocks.fsReadFile.mockRejectedValue(new Error("no file"))
      let persisted = ""
      mocks.fsWriteFileAtomic.mockImplementation(async (_p: string, c: string) => { persisted = c })
      expect(await flushMetrics()).toBe(2000)
      const persistedLines = persisted.trim().split("\n")
      expect(persistedLines).toHaveLength(2000)
      // 前 500 条最老记录被丢弃，从 old-500 起保留至 new-999
      expect(JSON.parse(persistedLines[0]!).ts).toBe("old-500")
      expect(JSON.parse(persistedLines[persistedLines.length - 1]!).ts).toBe("new-999")
    } finally {
      warnSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it("continuity: non-Error flush failure logs the stringified reason", async () => {
    setContinuityMetricsFilePath("/tmp/continuity.jsonl")
    collectContinuityMetric({
      execution_ms: 1, critical_count: 0, high_count: 0, warning_count: 0, data_gap_count: 0,
      overrides_hit: 0, short_circuit_hits: 0, engine_error_count: 0, gate: "consistency", timestamp: "t",
    })
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      mocks.fsReadFile.mockResolvedValue("")
      mocks.fsWriteFileAtomic.mockRejectedValue("cont-boom")
      expect(await flushContinuityMetrics()).toBe(0)
      expect(errorSpy).toHaveBeenCalledWith("[continuity-metrics] flush failed:", "cont-boom")
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("continuity: preserves failed batch plus concurrent arrivals within 2000-entry cap", async () => {
    const base = {
      critical_count: 0, high_count: 0, warning_count: 0, data_gap_count: 0,
      overrides_hit: 0, short_circuit_hits: 0, engine_error_count: 0, gate: "anti_ai" as const,
    }
    for (let i = 0; i < 1000; i++) {
      collectContinuityMetric({ ...base, execution_ms: i, timestamp: "t" })
    }
    setContinuityMetricsFilePath("/tmp/continuity.jsonl")
    let rejectRead!: (e: unknown) => void
    mocks.fsReadFile.mockImplementation(() => new Promise((_res, rej) => { rejectRead = rej }))
    mocks.fsWriteFileAtomic.mockRejectedValue(new Error("disk full"))
    const flushing = flushContinuityMetrics()
    await vi.waitFor(() => expect(mocks.fsReadFile).toHaveBeenCalled())
    setContinuityMetricsFilePath("")
    for (let i = 0; i < 1000; i++) {
      collectContinuityMetric({ ...base, execution_ms: 1000 + i, timestamp: "t2" })
    }
    rejectRead(new Error("disk full"))
    expect(await flushing).toBe(0)
    setContinuityMetricsFilePath("/tmp/continuity.jsonl")
    mocks.fsReadFile.mockRejectedValue(new Error("no file"))
    mocks.fsWriteFileAtomic.mockResolvedValue(undefined)
    expect(await flushContinuityMetrics()).toBe(2000)
  })

  it("continuity metrics: appends to existing content", async () => {
    setContinuityMetricsFilePath("/tmp/continuity.jsonl")
    collectContinuityMetric({
      execution_ms: 2, critical_count: 0, high_count: 0, warning_count: 0,
      data_gap_count: 0, overrides_hit: 0, short_circuit_hits: 0, engine_error_count: 0,
      gate: "quality", timestamp: "t",
    })
    mocks.fsReadFile.mockResolvedValue("{}")
    mocks.fsWriteFileAtomic.mockResolvedValue(undefined)
    expect(await flushContinuityMetrics()).toBe(1)
    const [, content] = mocks.fsWriteFileAtomic.mock.calls[0] as [string, string]
    expect(content).toBe("{}\n{\"execution_ms\":2,\"critical_count\":0,\"high_count\":0,\"warning_count\":0,\"data_gap_count\":0,\"overrides_hit\":0,\"short_circuit_hits\":0,\"engine_error_count\":0,\"gate\":\"quality\",\"timestamp\":\"t\"}\n")
  })
})

// ── pure helpers ──────────────────────────────────────────────────────────

describe("streaming helpers", () => {
  it("combineAbortSignals: no signals / single signal pass-through", () => {
    expect(combineAbortSignals()).toBeUndefined()
    const c = new AbortController()
    expect(combineAbortSignals(c.signal)).toBe(c.signal)
  })

  it("combineAbortSignals: propagates abort across signals", () => {
    const a = new AbortController()
    const b = new AbortController()
    const combined = combineAbortSignals(a.signal, b.signal)
    expect(combined).toBeDefined()
    b.abort()
    expect(combined!.aborted).toBe(true)
  })

  it("combineAbortSignals: already-aborted signal aborts the combo immediately", () => {
    const a = new AbortController()
    a.abort()
    const b = new AbortController()
    const combined = combineAbortSignals(a.signal, b.signal)
    expect(combined!.aborted).toBe(true)
  })

  it("stripCodeFence: strips json fences, trims otherwise", () => {
    expect(stripCodeFence("```json\n{\"a\":1}\n```")).toBe("{\"a\":1}")
    expect(stripCodeFence("  hello  ")).toBe("hello")
  })

  it("extractJsonArraySpan: nested arrays, greedy fallback, no match", () => {
    expect(extractJsonArraySpan("prefix [1, [2, 3]] suffix")).toBe("[1, [2, 3]]")
    expect(extractJsonArraySpan("no brackets here")).toBeNull()
    expect(extractJsonArraySpan("text [inner] trailing ]")).toBe("[inner] trailing ]")
    expect(extractJsonArraySpan("[a] [b]")).toBe("[b]")
    expect(extractJsonArraySpan("stray ] without opener")).toBeNull()
  })

  it("shouldRetryWithBrowserFetch: only the tauri-plugin-http + client-not-allowed combo", () => {
    expect(shouldRetryWithBrowserFetch("HTTP 403: client not allowed by CORS policy (tauri-plugin-http)")).toBe(true)
    expect(shouldRetryWithBrowserFetch("HTTP 403: client not allowed")).toBe(false)
    expect(shouldRetryWithBrowserFetch("tauri-plugin-http error")).toBe(false)
  })

  it("isRequestCancelledError matches cancel/abort messages", () => {
    expect(isRequestCancelledError(new Error("request cancelled"))).toBe(true)
    expect(isRequestCancelledError(new Error("Request canceled"))).toBe(true)
    expect(isRequestCancelledError(new Error("aborted"))).toBe(true)
    expect(isRequestCancelledError(new Error("AbortError"))).toBe(true)
    expect(isRequestCancelledError(new Error("other"))).toBe(false)
  })

  it("isTransportInactivityError matches stall messages", () => {
    expect(isTransportInactivityError(new Error("produced no meaningful stream output within 90 seconds"))).toBe(true)
    expect(isTransportInactivityError(new Error("produced no additional stream output within 30 seconds"))).toBe(true)
    // 真机回归：HTTP 传输的停滞错误文案是本地化中文，靠英文正则永远匹配不到，
    // 于是「已有部分内容 + 传输停滞」的 partial-preserve 降级分支不可达。现在结构化 name 优先。
    expect(
      isTransportInactivityError(
        Object.assign(new Error("模型输出停滞超过 30 秒，已中止本次请求。"), { name: "StreamIdleTimeoutError" }),
      ),
    ).toBe(true)
    expect(isTransportInactivityError(Object.assign(new Error("随便一个别的错"), { name: "Error" }))).toBe(false)
    expect(isTransportInactivityError(new Error("never produced assistant text or StructuredOutput before stalling"))).toBe(true)
    expect(isTransportInactivityError(new Error("kept emitting progress heartbeats"))).toBe(true)
    expect(isTransportInactivityError(new Error("plain error"))).toBe(false)
  })
})

// ── CLI transport paths ───────────────────────────────────────────────────

describe("streamChat CLI transports", () => {
  it("routes claude-code through streamClaudeCodeCli and records a success metric", async () => {
    mocks.streamClaudeCodeCli.mockImplementation(async (_c, _m, cb: { onDone: () => void }) => {
      cb.onDone()
    })
    const callbacks = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "claude-code", apiKey: "" }),
      [{ role: "user", content: "hi" }],
      callbacks,
    )
    expect(mocks.streamClaudeCodeCli).toHaveBeenCalledTimes(1)
    const [runtimeConfig] = mocks.streamClaudeCodeCli.mock.calls[0] as [LlmConfig]
    expect(runtimeConfig.provider).toBe("claude-code")
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
  })

  it("claude-code: a CLI-reported error is classified and routed through onError", async () => {
    mocks.streamClaudeCodeCli.mockImplementation(async (_c, _m, cb: { onError: (e: Error) => void }) => {
      cb.onError(new Error("timed out waiting for response"))
    })
    const callbacks = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "claude-code", apiKey: "" }),
      [{ role: "user", content: "hi" }],
      callbacks,
    )
    expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "timed out waiting for response" }))
  })

  it("cursor-cli: proxy-ensure failure routes through onError instead of rejecting (BB-0221)", async () => {
    mocks.ensureCursorProxyRunning.mockRejectedValueOnce(new Error("proxy down"))
    const callbacks = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "cursor-cli", apiKey: "" }),
      [{ role: "user", content: "hi" }],
      callbacks,
    )
    expect(mocks.ensureCursorProxyRunning).toHaveBeenCalledTimes(1)
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "proxy down" }))
    expect(callbacks.onDone).not.toHaveBeenCalled()
  })

  it("routes codex-cli through streamCodexCli with overrides and signal", async () => {
    mocks.streamCodexCli.mockImplementation(async (_c, _m, cb: { onToken: (t: string) => void; onDone: () => void }, _s, _o) => {
      cb.onToken("part")
      cb.onDone()
    })
    const callbacks = makeCallbacks()
    const controller = new AbortController()
    await streamChat(
      llmConfig({ provider: "codex-cli", apiKey: "" }),
      [{ role: "user", content: "hi" }],
      callbacks,
      controller.signal,
      { temperature: 0.2 },
    )
    expect(mocks.streamCodexCli).toHaveBeenCalledTimes(1)
    const [runtimeConfig, , , signal, overrides] = mocks.streamCodexCli.mock.calls[0] as unknown as [LlmConfig, unknown, unknown, AbortSignal, unknown]
    expect(runtimeConfig.provider).toBe("codex-cli")
    expect(signal).toBe(controller.signal)
    expect(overrides).toEqual({ temperature: 0.2 })
    expect(callbacks.onToken).toHaveBeenCalledWith("part")
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
  })

  it("claude-code with an API key reroutes to the anthropic HTTP path", async () => {
    const response = streamResponse(sseLines(
      `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "hi" } })}`,
      "data: [DONE]",
    ))
    setupHttpFetch(abortAwareFetch(async () => response))
    const callbacks = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "claude-code", apiKey: "sk-anthropic" }),
      [{ role: "user", content: "hi" }],
      callbacks,
    )
    expect(callbacks.onToken).toHaveBeenCalledWith("hi")
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
    expect(mocks.streamClaudeCodeCli).not.toHaveBeenCalled()
  })
})

// ── HTTP happy path ───────────────────────────────────────────────────────

describe("上游容量判定与并发钳制", () => {
  it("429 一律视为容量类；503 只在响应体带池耗尽语义时算", () => {
    expect(isCapacityLimitResponse(429, "")).toBe(true)
    expect(isCapacityLimitResponse(503, '{"error":{"code":"no_healthy_account"}}')).toBe(true)
    expect(isCapacityLimitResponse(503, '{"error":{"message":"auth_unavailable: no auth available"}}')).toBe(true)
    expect(isCapacityLimitResponse(503, '{"error":"gateway exploded"}')).toBe(false)
    expect(isCapacityLimitResponse(400, "no_healthy_account")).toBe(false)
    expect(isCapacityLimitResponse(200, "no_healthy_account")).toBe(false)
  })

  it("maxConcurrency 钳制到 1–32，未配置采用保守默认并发槽，显式 0/false 关闭限流 (#158.2)", () => {
    expect(clampMaxConcurrency(undefined)).toBe(4)
    expect(clampMaxConcurrency(0)).toBeUndefined()
    expect(clampMaxConcurrency(false)).toBeUndefined()
    expect(clampMaxConcurrency(-3)).toBe(4)
    expect(clampMaxConcurrency("2")).toBe(4)
    expect(clampMaxConcurrency(2.7)).toBe(2)
    expect(clampMaxConcurrency(99)).toBe(32)
  })
})

describe("streamChat HTTP path", () => {
  it("54 W3: config.maxOutputTokens 合并进请求体 max_tokens (openai 分支)", async () => {
    let capturedBody: Record<string, unknown> | null = null
    const capturingFetch = ((_url: unknown, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return Promise.resolve(streamResponse(sseLines(openAiToken("hi"), "data: [DONE]")))
    }) as typeof fetch
    setupHttpFetch(capturingFetch)
    const callbacks = makeCallbacks()
    await streamChat(
      llmConfig({ maxOutputTokens: 8192 }),
      [{ role: "user", content: "hi" }],
      callbacks,
    )
    expect(capturedBody!.max_tokens).toBe(8192)
    expect(callbacks.onToken.mock.calls.map((c) => c[0])).toEqual(["hi"])
  })

  it("54 W3: 显式 requestOverrides.max_tokens 优先于 config.maxOutputTokens", async () => {
    let capturedBody: Record<string, unknown> | null = null
    const capturingFetch = ((_url: unknown, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return Promise.resolve(streamResponse(sseLines(openAiToken("hi"), "data: [DONE]")))
    }) as typeof fetch
    setupHttpFetch(capturingFetch)
    const callbacks = makeCallbacks()
    await streamChat(
      llmConfig({ maxOutputTokens: 8192 }),
      [{ role: "user", content: "hi" }],
      callbacks,
      undefined,
      { max_tokens: 2048 },
    )
    expect(capturedBody!.max_tokens).toBe(2048)
  })

  it("54 W3: config 无 maxTokens → 请求体不带 max_tokens (零行为变更)", async () => {
    let capturedBody: Record<string, unknown> | null = null
    const capturingFetch = ((_url: unknown, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return Promise.resolve(streamResponse(sseLines(openAiToken("hi"), "data: [DONE]")))
    }) as typeof fetch
    setupHttpFetch(capturingFetch)
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(capturedBody!.max_tokens).toBeUndefined()
  })

  it("streams tokens, reasoning, and usage, then calls onDone", async () => {
    const chunks = [
      sseLines(openAiToken("Hello")),
      sseLines(openAiReasoning("let me think about this for a while")),
      sseLines(openAiToken(" world")),
      sseLines(openAiUsage(12, 4), "data: [DONE]"),
    ]
    const response = streamResponse(chunks.join(""))
    setupHttpFetch(abortAwareFetch(async () => response))

    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)

    expect(callbacks.onToken.mock.calls.map((c) => c[0])).toEqual(["Hello", " world"])
    expect(callbacks.onReasoningToken).toHaveBeenCalled()
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
    expect(callbacks.onError).not.toHaveBeenCalled()
  })

  it("handles chunk boundaries mid-line via the line buffer", async () => {
    const response = streamResponse(`data: ${JSON.stringify({ choices: [{ delta: { content: "hel" }, finish_reason: "stop" }] })}\n\nda`)
    setupHttpFetch(abortAwareFetch(async () => response))
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    // "da" stays in the buffer; on done the buffered fragment is processed
    expect(callbacks.onToken).toHaveBeenCalledWith("hel")
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
  })

  it("works without an onReasoningToken callback", async () => {
    const response = streamResponse(sseLines(
      openAiReasoning("thinking"),
      openAiToken("ok"),
      "data: [DONE]",
    ))
    setupHttpFetch(abortAwareFetch(async () => response))
    const callbacks = makeCallbacks()
    delete (callbacks as { onReasoningToken?: unknown }).onReasoningToken
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(callbacks.onToken).toHaveBeenCalledWith("ok")
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
  })

  it("retries transient network errors and succeeds", async () => {
    vi.useFakeTimers()
    const response = streamResponse(sseLines(openAiToken("retried"), "data: [DONE]"))
    let attempts = 0
    const mockFetch = ((() => {
      attempts++
      if (attempts === 1) return Promise.reject(netError("Failed to fetch"))
      return Promise.resolve(response)
    }) as unknown) as typeof fetch
    setupHttpFetch(mockFetch)

    const callbacks = makeCallbacks()
    const p = streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    await vi.advanceTimersByTimeAsync(30_000)
    await p
    expect(attempts).toBe(2)
    expect(callbacks.onToken).toHaveBeenCalledWith("retried")
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
    expect(callbacks.onError).not.toHaveBeenCalled()
  })

  it("gives up after exhausting all network retry delays", async () => {
    vi.useFakeTimers()
    setupHttpFetch((async () => { throw netError("Failed to fetch") }) as typeof fetch)
    const callbacks = makeCallbacks()
    const p = streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    await vi.advanceTimersByTimeAsync(30_000 + 60_000 + 90_000 + 120_000)
    await p
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("无法连接到模型接口")
    expect(callbacks.onDone).not.toHaveBeenCalled()
  })

  it("重试上游容量不足（503 no_healthy_account）而不是直接失败", async () => {
    vi.useFakeTimers()
    const capacityBody = JSON.stringify({
      error: { code: "no_healthy_account", message: "auth_unavailable: no auth available (model=deepseek-v4.1-flash)" },
    })
    let attempts = 0
    setupHttpFetch(((async () => {
      attempts++
      if (attempts <= 2) return streamResponse(capacityBody, 503)
      return streamResponse(sseLines(openAiToken("recovered"), "data: [DONE]"))
    }) as unknown) as typeof fetch)

    const callbacks = makeCallbacks()
    const p = streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    await vi.advanceTimersByTimeAsync(60_000)
    await p

    expect(attempts).toBe(3)
    expect(callbacks.onToken).toHaveBeenCalledWith("recovered")
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
    expect(callbacks.onError).not.toHaveBeenCalled()
  })

  it("普通 503（无容量语义）不重试，如实上报响应体", async () => {
    let attempts = 0
    setupHttpFetch(((async () => {
      attempts++
      return streamResponse('{"error":"gateway exploded"}', 503)
    }) as unknown) as typeof fetch)

    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)

    expect(attempts).toBe(1)
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("503")
    expect(callbacks.onError.mock.calls[0][0].message).toContain("gateway exploded")
    expect(callbacks.onDone).not.toHaveBeenCalled()
  })

  it("400 保持不可重试（不因新增退避而变成重试）", async () => {
    let attempts = 0
    setupHttpFetch(((async () => {
      attempts++
      return streamResponse('{"error":"unknown provider"}', 400)
    }) as unknown) as typeof fetch)

    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)

    expect(attempts).toBe(1)
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("unknown provider")
  })

  it("429 也走退避重试", async () => {
    vi.useFakeTimers()
    let attempts = 0
    setupHttpFetch(((async () => {
      attempts++
      if (attempts === 1) return streamResponse('{"error":"rate limited"}', 429)
      return streamResponse(sseLines(openAiToken("ok"), "data: [DONE]"))
    }) as unknown) as typeof fetch)

    const callbacks = makeCallbacks()
    const p = streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    await vi.advanceTimersByTimeAsync(30_000)
    await p

    expect(attempts).toBe(2)
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
    expect(callbacks.onError).not.toHaveBeenCalled()
  })

  it("容量退避耗尽后如实上报最后一次响应体", async () => {
    vi.useFakeTimers()
    let attempts = 0
    setupHttpFetch(((async () => {
      attempts++
      return streamResponse('{"error":{"code":"no_healthy_account"}}', 503)
    }) as unknown) as typeof fetch)

    const callbacks = makeCallbacks()
    const p = streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    await vi.advanceTimersByTimeAsync(200_000)
    await p

    // 首发 + 6 次退避（5s/10s/20s/30s/45s/60s）
    expect(attempts).toBe(7)
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("503")
    expect(callbacks.onError.mock.calls[0][0].message).toContain("no_healthy_account")
    expect(callbacks.onDone).not.toHaveBeenCalled()
  })

  it("maxConcurrency=1 时同一端点串行（峰值并发为 1）", async () => {
    let inFlight = 0
    let peak = 0
    setupHttpFetch(((async () => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight -= 1
      return streamResponse(sseLines(openAiToken("ok"), "data: [DONE]"))
    }) as unknown) as typeof fetch)

    const config = llmConfig({ maxConcurrency: 1 })
    await Promise.all([
      streamChat(config, [{ role: "user", content: "a" }], makeCallbacks()),
      streamChat(config, [{ role: "user", content: "b" }], makeCallbacks()),
    ])

    expect(peak).toBe(1)
  })

  it("LL-2: aborts the retry wait when the caller signal fires → cancelled error, no onDone", async () => {
    const controller = new AbortController()
    const mockFetch = (() => Promise.reject(netError("Failed to fetch"))) as typeof fetch
    setupHttpFetch(mockFetch)
    const callbacks = makeCallbacks()
    const p = streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks, controller.signal)
    await Promise.resolve()
    await Promise.resolve()
    controller.abort()
    await p
    // LL-2: 取消不再走 onDone 成功路径，而是可识别的取消错误
    expect(callbacks.onDone).not.toHaveBeenCalled()
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].name).toBe("AbortError")
    expect(isRequestCancelledError(callbacks.onError.mock.calls[0][0])).toBe(true)
  })

  it("classifies HTTP and parse errors into metric error kinds", async () => {
    setMetricsFilePath("/tmp/metrics.jsonl")
    setupHttpFetch((async () => { throw new Error("HTTP 429: rate limited") }) as typeof fetch)
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    mocks.fsReadFile.mockRejectedValue(new Error("no file"))
    mocks.fsWriteFileAtomic.mockResolvedValue(undefined)
    await flushMetrics()
    const [, content] = mocks.fsWriteFileAtomic.mock.calls[0] as [string, string]
    expect(content).toContain('"errorKind":"http"')
    expect(content).toContain('"success":false')
  })

  it("classifies parse errors into the metric error kind", async () => {
    setMetricsFilePath("/tmp/metrics.jsonl")
    setupHttpFetch((async () => { throw new Error("Failed to parse JSON response") }) as typeof fetch)
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "Failed to parse JSON response" }))
    mocks.fsReadFile.mockRejectedValue(new Error("no file"))
    mocks.fsWriteFileAtomic.mockResolvedValue(undefined)
    await flushMetrics()
    const [, content] = mocks.fsWriteFileAtomic.mock.calls[0] as [string, string]
    expect(content).toContain('"errorKind":"parse"')
  })

  it("a non-Error fetch rejection surfaces as a wrapped Error", async () => {
    setupHttpFetch((async () => { throw "string-boom" }) as typeof fetch)
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "string-boom" }))
  })

  it("LL-2: a direct AbortError rejection (no signal) surfaces a cancelled error, not onDone", async () => {
    setupHttpFetch((async () => { throw new DOMException("aborted", "AbortError") }) as typeof fetch)
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    // QD-1 纠正：abort mock 不得再钉死「onDone 成功」契约
    expect(callbacks.onDone).not.toHaveBeenCalled()
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(isRequestCancelledError(callbacks.onError.mock.calls[0][0])).toBe(true)
  })

  it("a pre-header hang fast-fails via the header deadline + retry ladder well before the 30-min budget", async () => {
    vi.useFakeTimers()
    // fetch stays pending until the signal aborts, then fails with a NETWORK error
    const mockFetch = ((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(netError("Load failed")))
    })) as typeof fetch
    setupHttpFetch(mockFetch)
    const callbacks = makeCallbacks()
    const p = streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    // 4 attempts × 60s header deadline + 2/5/10s backoff waits ≈ 257s — far below
    // the 30-min total budget, which no longer governs pre-header hangs.
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
    await p
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("已自动快速重试约 20 秒")
  })

  it("LL-2: retry-wait abort surfaces a cancelled error when the caller aborts mid-wait", async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    setupHttpFetch((async () => { throw netError("Failed to fetch") }) as typeof fetch)
    const callbacks = makeCallbacks()
    const p = streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks, controller.signal)
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    await p
    expect(callbacks.onDone).not.toHaveBeenCalled()
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(isRequestCancelledError(callbacks.onError.mock.calls[0][0])).toBe(true)
  })

  it("non-network fetch errors surface immediately without retry", async () => {
    setupHttpFetch((async () => { throw new Error("boom") }) as typeof fetch)
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "boom" }))
  })

  it("the retained 30-min total budget caps a never-ending flowing stream", async () => {
    vi.useFakeTimers()
    const encoder = new TextEncoder()
    // Headers arrive immediately; chunks keep flowing every 60s (resetting the
    // 90s idle watchdog) and never end — only the 30-min total budget can stop it.
    const mockFetch = ((_url: unknown, init?: RequestInit) => new Promise<Response>((resolve) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let i = 0
          const interval = setInterval(() => {
            i += 1
            controller.enqueue(encoder.encode(sseLines(openAiToken(`chunk-${i}`))))
          }, 60_000)
          init?.signal?.addEventListener("abort", () => {
            clearInterval(interval)
            controller.error(new DOMException("aborted", "AbortError"))
          })
        },
      })
      resolve(new Response(stream, { status: 200 }))
    })) as typeof fetch
    setupHttpFetch(mockFetch)
    const callbacks = makeCallbacks()
    const p = streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000 + 1)
    await p
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("Request timed out after 30 min")
    expect(callbacks.onDone).not.toHaveBeenCalled()
  })

  it("LL-2: external abort before a response resolves surfaces a cancelled error", async () => {
    const controller = new AbortController()
    setupHttpFetch(abortAwareFetch(() => new Promise<Response>(() => {})))
    const callbacks = makeCallbacks()
    const p = streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks, controller.signal)
    await Promise.resolve()
    controller.abort()
    await p
    expect(callbacks.onDone).not.toHaveBeenCalled()
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].name).toBe("AbortError")
    expect(isRequestCancelledError(callbacks.onError.mock.calls[0][0])).toBe(true)
  })

  it("still streams when AbortSignal.timeout is unavailable (no timeout controller)", async () => {
    const original = AbortSignal.timeout
    ;(AbortSignal as unknown as { timeout?: unknown }).timeout = undefined
    try {
      const response = streamResponse(sseLines(openAiToken("no-timeout"), "data: [DONE]"))
      setupHttpFetch(abortAwareFetch(async () => response))
      const callbacks = makeCallbacks()
      await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
      expect(callbacks.onToken).toHaveBeenCalledWith("no-timeout")
      expect(callbacks.onDone).toHaveBeenCalledTimes(1)
    } finally {
      ;(AbortSignal as unknown as { timeout?: unknown }).timeout = original
    }
  })
})

// ── HTTP error paths ──────────────────────────────────────────────────────

describe("streamChat HTTP error handling", () => {
  function errorResponse(status: number, statusText: string, bodyText: string): Response {
    return new Response(bodyText, { status, statusText })
  }

  it("input-length 400 retries with a trimmed body and succeeds", async () => {
    const longSystem = "x".repeat(20_000)
    const messages = [
      { role: "system" as const, content: longSystem },
      { role: "user" as const, content: "summarize" },
    ]
    let calls = 0
    const mockFetch = (async () => {
      calls++
      if (calls === 1) {
        return errorResponse(400, "Bad Request", "input length 12345 exceeds maximum length 10000")
      }
      return streamResponse(sseLines(openAiToken("trimmed-ok"), "data: [DONE]"))
    }) as typeof fetch
    setupHttpFetch(mockFetch)

    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), messages, callbacks)
    expect(calls).toBe(2)
    expect(callbacks.onToken).toHaveBeenCalledWith("trimmed-ok")
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
    expect(callbacks.onError).not.toHaveBeenCalled()
  })

  it("input-length error with an unchanged body reports the length hint", async () => {
    setupHttpFetch(async () => errorResponse(400, "Bad Request", "input length 123 exceeds max 456"))
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "short" }], callbacks)
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("输入内容过长")
  })

  it("input-length retry whose request fails surfaces the transport error (AbortError classified as abort)", async () => {
    const messages = [
      { role: "system" as const, content: "s".repeat(20_000) },
      { role: "user" as const, content: "u" },
    ]
    let calls = 0
    const mockFetch = (async (): Promise<Response> => {
      calls++
      if (calls === 1) {
        return errorResponse(400, "Bad Request", "input length 12345 exceeds maximum length 10000")
      }
      throw new DOMException("aborted", "AbortError")
    }) as typeof fetch
    setupHttpFetch(mockFetch)
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), messages, callbacks)
    expect(calls).toBe(2)
    expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ name: "AbortError" }))
    expect(callbacks.onDone).not.toHaveBeenCalled()
  })

  it("input-length retry with an empty error body falls back to the original limit", async () => {
    const messages = [
      { role: "system" as const, content: "s".repeat(20_000) },
      { role: "user" as const, content: "u" },
    ]
    let calls = 0
    setupHttpFetch((async () => {
      calls++
      if (calls === 1) {
        return errorResponse(400, "Bad Request", "input length 12345 exceeds maximum length 10000")
      }
      return errorResponse(400, "Bad Request", "")
    }) as typeof fetch)
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), messages, callbacks)
    expect(calls).toBe(2)
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("输入内容过长")
  })

  it("non-numeric input-length error is not treated as an input limit", async () => {
    setupHttpFetch(async () => errorResponse(400, "Bad Request", "input length abc exceeds maximum length xyz"))
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("HTTP 400")
    expect(callbacks.onError.mock.calls[0][0].message).toContain("input length abc")
  })

  it("overflowing input-length numbers are treated as a plain HTTP error", async () => {
    setupHttpFetch(async () =>
      errorResponse(400, "Bad Request", `input length ${'9'.repeat(400)} exceeds maximum length 10000`),
    )
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("HTTP 400")
    expect(callbacks.onError.mock.calls[0][0].message).not.toContain("输入内容过长")
  })

  it("browser-fetch fallback that rejects surfaces the fetch error", async () => {
    mocks.globalFetch.mockRejectedValue(new Error("browser fetch exploded"))
    const original = globalThis.fetch
    ;(globalThis as { fetch: unknown }).fetch = mocks.globalFetch
    try {
      setupHttpFetch(async () =>
        errorResponse(403, "Forbidden", "client not allowed by CORS policy via tauri-plugin-http"),
      )
      const callbacks = makeCallbacks()
      await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
      expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "browser fetch exploded" }))
    } finally {
      ;(globalThis as { fetch: unknown }).fetch = original
    }
  })

  it("browser-fetch fallback rejecting with a non-Error wraps it", async () => {
    mocks.globalFetch.mockRejectedValue("plain-string")
    const original = globalThis.fetch
    ;(globalThis as { fetch: unknown }).fetch = mocks.globalFetch
    try {
      setupHttpFetch(async () =>
        errorResponse(403, "Forbidden", "client not allowed by CORS policy via tauri-plugin-http"),
      )
      const callbacks = makeCallbacks()
      await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
      expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "plain-string" }))
    } finally {
      ;(globalThis as { fetch: unknown }).fetch = original
    }
  })

  it("browser-fetch fallback with an empty error body reports just the status line", async () => {
    mocks.globalFetch.mockResolvedValue(errorResponse(403, "Forbidden", ""))
    const original = globalThis.fetch
    ;(globalThis as { fetch: unknown }).fetch = mocks.globalFetch
    try {
      setupHttpFetch(async () =>
        errorResponse(403, "Forbidden", "client not allowed by CORS policy via tauri-plugin-http"),
      )
      const callbacks = makeCallbacks()
      await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
      expect(callbacks.onError).toHaveBeenCalledTimes(1)
      expect(callbacks.onError.mock.calls[0][0].message).toBe("HTTP 403: Forbidden")
    } finally {
      ;(globalThis as { fetch: unknown }).fetch = original
    }
  })

  it("input-length retry rejecting with a non-Error wraps it", async () => {
    const messages = [
      { role: "system" as const, content: "s".repeat(20_000) },
      { role: "user" as const, content: "u" },
    ]
    let calls = 0
    setupHttpFetch((async () => {
      calls++
      if (calls === 1) {
        return errorResponse(400, "Bad Request", "input length 12345 exceeds maximum length 10000")
      }
      throw "retry-string-boom"
    }) as typeof fetch)
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), messages, callbacks)
    expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "retry-string-boom" }))
  })

  it("input-length retry that still fails reports the retry detail", async () => {
    const mockFetch = (async () => {
      return errorResponse(400, "Bad Request", "input length 12345 exceeds the maximum length 10000")
    }) as typeof fetch
    setupHttpFetch(mockFetch)
    const longUser = { role: "user" as const, content: "y".repeat(30_000) }
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [longUser], callbacks)
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("输入内容过长")
  })

  it("azure 404 surfaces the deployment-name hint", async () => {
    setupHttpFetch(async () => errorResponse(404, "Not Found", "deployment not found"))
    const callbacks = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "azure", apiKey: "k", model: "gpt-4o", customEndpoint: "https://r.openai.azure.com" }),
      [{ role: "user", content: "hi" }],
      callbacks,
    )
    expect(callbacks.onError.mock.calls[0][0].message).toContain("Azure deployment name")
  })

  it("custom provider on an azure endpoint also gets the 404 hint", async () => {
    setupHttpFetch(async () => errorResponse(404, "Not Found", ""))
    const callbacks = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "custom", customEndpoint: "https://r.openai.azure.com", model: "gpt-4o" }),
      [{ role: "user", content: "hi" }],
      callbacks,
    )
    expect(callbacks.onError.mock.calls[0][0].message).toContain("Azure deployment name")
  })

  it("falls back to globalThis.fetch when the plugin reports client-not-allowed", async () => {
    mocks.globalFetch.mockResolvedValue(
      streamResponse(sseLines(openAiToken("browser-fetch-ok"), "data: [DONE]")),
    )
    const original = globalThis.fetch
    ;(globalThis as { fetch: unknown }).fetch = mocks.globalFetch
    try {
      setupHttpFetch(async () =>
        errorResponse(403, "Forbidden", "client not allowed by CORS policy via tauri-plugin-http"),
      )
      const callbacks = makeCallbacks()
      await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
      expect(mocks.globalFetch).toHaveBeenCalledTimes(1)
      expect(callbacks.onToken).toHaveBeenCalledWith("browser-fetch-ok")
      expect(callbacks.onDone).toHaveBeenCalledTimes(1)
    } finally {
      ;(globalThis as { fetch: unknown }).fetch = original
    }
  })

  it("browser-fetch fallback failure reports the retry detail", async () => {
    mocks.globalFetch.mockResolvedValue(errorResponse(403, "Forbidden", "proxy said no"))
    const original = globalThis.fetch
    ;(globalThis as { fetch: unknown }).fetch = mocks.globalFetch
    try {
      setupHttpFetch(async () =>
        errorResponse(403, "Forbidden", "client not allowed by CORS policy via tauri-plugin-http"),
      )
      const callbacks = makeCallbacks()
      await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
      expect(callbacks.onError).toHaveBeenCalledTimes(1)
      expect(callbacks.onError.mock.calls[0][0].message).toContain("HTTP 403")
      expect(callbacks.onError.mock.calls[0][0].message).toContain("proxy said no")
    } finally {
      ;(globalThis as { fetch: unknown }).fetch = original
    }
  })

  it("skips the browser-fetch fallback when globalThis.fetch is absent", async () => {
    const original = globalThis.fetch
    ;(globalThis as { fetch: unknown }).fetch = undefined
    try {
      setupHttpFetch(async () =>
        errorResponse(403, "Forbidden", "client not allowed by CORS policy via tauri-plugin-http"),
      )
      const callbacks = makeCallbacks()
      await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
      expect(callbacks.onError.mock.calls[0][0].message).toContain("HTTP 403")
    } finally {
      ;(globalThis as { fetch: unknown }).fetch = original
    }
  })

  it("plain non-retryable HTTP errors report the detail", async () => {
    setupHttpFetch(async () => errorResponse(500, "Internal Server Error", "upstream exploded"))
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("HTTP 500")
    expect(callbacks.onError.mock.calls[0][0].message).toContain("upstream exploded")
  })

  it("null response body reports an error", async () => {
    setupHttpFetch(async () => new Response(null, { status: 200 }))
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "Response body is null" }))
  })

  it("reasoning-only output triggers the diagnostic error", async () => {
    const bigReasoning = "r".repeat(250)
    const response = streamResponse(sseLines(openAiReasoning(bigReasoning)))
    setupHttpFetch(abortAwareFetch(async () => response))
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("只输出了")
    expect(callbacks.onDone).not.toHaveBeenCalled()
  })

  it("53 号报告延伸: reasoning-only 自动降级重试——第二次请求产出正文则成功恢复", async () => {
    const bigReasoning = "r".repeat(250)
    let callCount = 0
    // 注意: 不用 abortAwareFetch——其 signal 监听在第一次 pass 结束后被 abort,
    // 会使第二次请求立即 AbortError (测试环境 signal 复用, 真实 fetch 每次新建)。
    const fetchMock = (async () => {
      callCount += 1
      if (callCount === 1) {
        return streamResponse(sseLines(openAiReasoning(bigReasoning)))
      }
      return streamResponse(sseLines(openAiToken("正文内容"), openAiUsage(10, 5), "data: [DONE]"))
    }) as typeof fetch
    setupHttpFetch(fetchMock)
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(callCount).toBe(2)
    expect(callbacks.onStatus).toHaveBeenCalledWith(expect.stringContaining("自动关闭思考重试"))
    expect(callbacks.onToken).toHaveBeenCalledWith("正文内容")
    expect(callbacks.onDone).toHaveBeenCalled()
    expect(callbacks.onError).not.toHaveBeenCalled()
  })

  it("53 号报告延伸: 降级重试仍无正文 → 转发原始错误且不 onDone", async () => {
    const bigReasoning = "r".repeat(250)
    const response = streamResponse(sseLines(openAiReasoning(bigReasoning)))
    setupHttpFetch(abortAwareFetch(async () => response))
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("只输出了")
    expect(callbacks.onDone).not.toHaveBeenCalled()
  })

  it("LL-2: abort during stream reading surfaces a cancelled error, not onDone", async () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`data: {"choices":[{"delta":{"content":"x"}}]}`))
        controller.error(new DOMException("aborted", "AbortError"))
      },
    })
    setupHttpFetch(abortAwareFetch(async () => new Response(stream, { status: 200 })))
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(callbacks.onDone).not.toHaveBeenCalled()
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(isRequestCancelledError(callbacks.onError.mock.calls[0][0])).toBe(true)
  })

  it("LL-2: abort landing during token dispatch still surfaces a cancelled error (no onDone)", async () => {
    const controller = new AbortController()
    const response = streamResponse(sseLines(openAiToken("tail"), "data: [DONE]"))
    setupHttpFetch(abortAwareFetch(async () => response))
    const callbacks = makeCallbacks()
    // 取消恰好在最后一个 chunk 已送达、流即将正常结束时落地：
    // 修复前 onDone 会把「已取消 + 半截正文」谎报为成功。
    callbacks.onToken.mockImplementation(() => controller.abort())
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks, controller.signal)
    expect(callbacks.onDone).not.toHaveBeenCalled()
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(isRequestCancelledError(callbacks.onError.mock.calls[0][0])).toBe(true)
  })

  it("network failure mid-stream reports the connection-lost error", async () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`data: {"choices":[{"delta":{"content":"x"}}]}`))
        controller.error(netError("Load failed"))
      },
    })
    setupHttpFetch(abortAwareFetch(async () => new Response(stream, { status: 200 })))
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("Connection lost during streaming")
  })

  it("a complete final line without a trailing newline is parsed on done", async () => {
    const response = streamResponse(`data: ${JSON.stringify({ choices: [{ delta: { content: "tail" }, finish_reason: "stop" }] })}`)
    setupHttpFetch(abortAwareFetch(async () => response))
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(callbacks.onToken).toHaveBeenCalledWith("tail")
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
  })

  it("usage with zero counts leaves the token metrics untouched", async () => {
    const response = streamResponse(sseLines(
      openAiToken("zero"),
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 0, completion_tokens: 0 } })}`,
      "data: [DONE]",
    ))
    setupHttpFetch(abortAwareFetch(async () => response))
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(callbacks.onToken).toHaveBeenCalledWith("zero")
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
  })

  it("generic failure mid-stream surfaces the original error", async () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`data: {"choices":[{"delta":{"content":"x"}}]}`))
        controller.error(new Error("stream exploded"))
      },
    })
    setupHttpFetch(abortAwareFetch(async () => new Response(stream, { status: 200 })))
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(callbacks.onError.mock.calls[0][0].message).toBe("stream exploded")
  })

  it("a non-Error failure mid-stream surfaces as a wrapped Error", async () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`data: {"choices":[{"delta":{"content":"x"}}]}`))
        controller.error("string-stream-boom")
      },
    })
    setupHttpFetch(abortAwareFetch(async () => new Response(stream, { status: 200 })))
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "string-stream-boom" }))
  })

  it("input-length parse errors on a failed retry fall back to the original limit", async () => {
    // second response body is NOT parseable → uses the first parsed limit
    const mockFetch = (async (): Promise<Response> => {
      return errorResponse(400, "Bad Request", "input length 99 exceeds maximum length 500")
    }) as typeof fetch
    setupHttpFetch(mockFetch)
    const messages = [
      { role: "system" as const, content: "s".repeat(10_000) },
      { role: "user" as const, content: "u" },
    ]
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), messages, callbacks)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("输入内容过长")
  })
})

// ── staged HTTP timeouts (connect / header deadline / stream idle) ────────

describe("streamChat HTTP staged timeouts", () => {
  it("aborts a hung connection at the header deadline, retries with short backoff, then reports a proxy-suspect error", async () => {
    vi.useFakeTimers()
    setupHttpFetch(abortAwareFetch(() => new Promise<Response>(() => {})))
    const callbacks = makeCallbacks()
    const p = streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    // 4 attempts x 60s header deadline (默认值) + 2/5/10s backoff waits
    await vi.advanceTimersByTimeAsync(60_000 + 2_000 + 60_000 + 5_000 + 60_000 + 10_000 + 60_000)
    await p
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    const message = callbacks.onError.mock.calls[0][0].message as string
    expect(message).toContain("无响应")
    expect(message).toContain("代理")
    expect(mocks.probeEndpointReachability).toHaveBeenCalledTimes(1)
    expect(callbacks.onDone).not.toHaveBeenCalled()
  })

  it("short-circuits retries with a terminal endpoint-unreachable error when the probe fails", async () => {
    vi.useFakeTimers()
    setMetricsFilePath("/tmp/metrics.jsonl")
    let fetchCalls = 0
    setupHttpFetch((async () => {
      fetchCalls += 1
      throw netError("Failed to fetch")
    }) as typeof fetch)
    mocks.probeEndpointReachability.mockResolvedValue({ reachable: false, latencyMs: 5, errorKind: "network" })
    const callbacks = makeCallbacks()
    const p = streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    await vi.advanceTimersByTimeAsync(1_000)
    await p
    expect(fetchCalls).toBe(1)
    expect(mocks.probeEndpointReachability).toHaveBeenCalledTimes(1)
    expect(mocks.probeEndpointReachability).toHaveBeenCalledWith(expect.stringContaining("https://"))
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("不可达")
    expect(callbacks.onDone).not.toHaveBeenCalled()
    mocks.fsReadFile.mockRejectedValue(new Error("no file"))
    mocks.fsWriteFileAtomic.mockResolvedValue(undefined)
    await flushMetrics()
    const [, content] = mocks.fsWriteFileAtomic.mock.calls[0] as [string, string]
    expect(content).toContain('"errorKind":"endpoint_unreachable"')
  })

  it("does not probe when a non-network error occurs", async () => {
    setupHttpFetch((async () => { throw new Error("boom") }) as typeof fetch)
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(mocks.probeEndpointReachability).not.toHaveBeenCalled()
  })

  it("stream idle watchdog aborts a stalled stream after 90 seconds", async () => {
    vi.useFakeTimers()
    const encoder = new TextEncoder()
    const mockFetch = ((_url: unknown, init?: RequestInit) => new Promise<Response>((resolve) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(sseLines(openAiToken("first"))))
          init?.signal?.addEventListener("abort", () => {
            controller.error(new DOMException("The operation was aborted.", "AbortError"))
          })
        },
      })
      resolve(new Response(stream, { status: 200 }))
    })) as typeof fetch
    setupHttpFetch(mockFetch)
    const callbacks = makeCallbacks()
    const p = streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    await vi.advanceTimersByTimeAsync(90_000)
    await p
    expect(callbacks.onToken).toHaveBeenCalledWith("first")
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("停滞")
    expect(callbacks.onDone).not.toHaveBeenCalled()
  })

  it("a slow but flowing stream (60s gaps) is not cut off by the idle watchdog", async () => {
    vi.useFakeTimers()
    const encoder = new TextEncoder()
    const mockFetch = ((_url: unknown, init?: RequestInit) => new Promise<Response>((resolve) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let i = 0
          const interval = setInterval(() => {
            i += 1
            controller.enqueue(encoder.encode(sseLines(openAiToken(`chunk-${i}`))))
            if (i >= 3) {
              controller.enqueue(encoder.encode("data: [DONE]\n\n"))
              clearInterval(interval)
              controller.close()
            }
          }, 60_000)
          init?.signal?.addEventListener("abort", () => {
            clearInterval(interval)
            controller.error(new DOMException("aborted", "AbortError"))
          })
        },
      })
      resolve(new Response(stream, { status: 200 }))
    })) as typeof fetch
    setupHttpFetch(mockFetch)
    const callbacks = makeCallbacks()
    const p = streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    await vi.advanceTimersByTimeAsync(200_000)
    await p
    expect(callbacks.onToken.mock.calls.map((c) => c[0])).toEqual(["chunk-1", "chunk-2", "chunk-3"])
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
    expect(callbacks.onError).not.toHaveBeenCalled()
  })

  it("exhausts the retry ladder in ~17s (short backoff) and reports the fast-fail message", async () => {
    vi.useFakeTimers()
    let fetchCalls = 0
    setupHttpFetch((async () => {
      fetchCalls += 1
      throw netError("Failed to fetch")
    }) as typeof fetch)
    const callbacks = makeCallbacks()
    const p = streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    await vi.advanceTimersByTimeAsync(17_000 + 5_000)
    await p
    expect(fetchCalls).toBe(4)
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    const message = callbacks.onError.mock.calls[0][0].message as string
    expect(message).toContain("无法连接到模型接口")
    expect(message).toContain("约 20 秒")
  })

  it("passes the probe-derived connectTimeout to the transport init", async () => {
    const seenInits: Array<RequestInit | undefined> = []
    const mockFetch = ((_url: unknown, init?: RequestInit) => {
      seenInits.push(init)
      return Promise.resolve(streamResponse(sseLines(openAiToken("ok"), "data: [DONE]")))
    }) as typeof fetch
    setupHttpFetch(mockFetch)
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(seenInits[0] && (seenInits[0] as RequestInit & { connectTimeout?: number }).connectTimeout).toBe(10_000)
  })

  it("applies configured HTTP timeouts to the transport init (缺省 = 各档默认)", async () => {
    const seenInits: Array<RequestInit | undefined> = []
    const mockFetch = ((_url: unknown, init?: RequestInit) => {
      seenInits.push(init)
      return Promise.resolve(streamResponse(sseLines(openAiToken("ok"), "data: [DONE]")))
    }) as typeof fetch
    setupHttpFetch(mockFetch)
    await streamChat(
      llmConfig({ httpConnectTimeoutMs: 45_000, httpHeaderTimeoutMs: 120_000, httpStreamIdleMs: 180_000 }),
      [{ role: "user", content: "hi" }],
      makeCallbacks(),
    )
    expect(seenInits[0] && (seenInits[0] as RequestInit & { connectTimeout?: number }).connectTimeout).toBe(45_000)
  })

  it("reports the configured header seconds in the header-timeout message", async () => {
    vi.useFakeTimers()
    // 非网络错误 + header 截止触发 → headerTimedOut 分支 (动态秒数文案)。
    // 若用 netError 会走通用重试文案, 断言不到动态秒数。
    const mockFetch = ((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("hung gateway")))
    })) as typeof fetch
    setupHttpFetch(mockFetch)
    const callbacks = makeCallbacks()
    const p = streamChat(
      llmConfig({ httpHeaderTimeoutMs: 60_000 }),
      [{ role: "user", content: "hi" }],
      callbacks,
    )
    // 4 attempts × 60s header deadline + 2/5/10s backoff waits ≈ 257s
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
    await p
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("超过 60 秒仍无响应")
  })
})

// ── streamChatWithFailover ────────────────────────────────────────────────

describe("streamChatWithFailover", () => {
  const failoverConfig = () =>
    llmConfig({ provider: "custom", customEndpoint: "https://integrate.api.nvidia.com/v1", apiKey: "" })

  function setupUnreachableEndpoint(): void {
    setupHttpFetch((async () => { throw netError("Failed to fetch") }) as typeof fetch)
    mocks.probeEndpointReachability.mockResolvedValue({ reachable: false, latencyMs: 5, errorKind: "network" })
  }

  it("forwards the unreachable error unchanged when failover is disabled (default)", async () => {
    setupUnreachableEndpoint()
    const callbacks = makeCallbacks()
    await streamChatWithFailover(failoverConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(mocks.detectLocalCliConfig).not.toHaveBeenCalled()
    expect(mocks.streamClaudeCodeCli).not.toHaveBeenCalled()
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("不可达")
  })

  it("switches to the claude-code transport once when failover is enabled and the CLI is detected", async () => {
    setupUnreachableEndpoint()
    mocks.streamClaudeCodeCli.mockImplementation(async (_c, _m, cb: { onDone: () => void }) => {
      cb.onDone()
    })
    const callbacks = makeCallbacks()
    await streamChatWithFailover(
      failoverConfig(),
      [{ role: "user", content: "hi" }],
      callbacks,
      undefined,
      undefined,
      { failoverEnabled: true },
    )
    expect(mocks.detectLocalCliConfig).toHaveBeenCalledWith("claude-code")
    expect(mocks.streamClaudeCodeCli).toHaveBeenCalledTimes(1)
    const [failoverUsedConfig] = mocks.streamClaudeCodeCli.mock.calls[0] as [LlmConfig]
    expect(failoverUsedConfig.provider).toBe("claude-code")
    expect(callbacks.onStatus).toHaveBeenCalledWith("主接口不可达，已自动切换到 Claude 主模型重试")
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
    expect(callbacks.onError).not.toHaveBeenCalled()
  })

  it("#195.1: strips non-Claude model names during claude-code failover while preserving valid Claude models", async () => {
    for (const nonClaudeModel of ["gpt-4o", "deepseek-chat", "gemini-2.5-pro", "qwen3-235b", "llama3.3-70b"]) {
      mocks.streamClaudeCodeCli.mockReset()
      setupUnreachableEndpoint()
      mocks.streamClaudeCodeCli.mockImplementation(async (_c, _m, cb: { onDone: () => void }) => {
        cb.onDone()
      })
      const callbacks = makeCallbacks()
      await streamChatWithFailover(
        llmConfig({
          provider: "custom",
          customEndpoint: "https://api.example.com/v1",
          model: nonClaudeModel,
        }),
        [{ role: "user", content: "hi" }],
        callbacks,
        undefined,
        undefined,
        { failoverEnabled: true },
      )
      expect(mocks.streamClaudeCodeCli).toHaveBeenCalledTimes(1)
      const [usedConfig] = mocks.streamClaudeCodeCli.mock.calls[0] as [LlmConfig]
      expect(usedConfig.provider).toBe("claude-code")
      expect(usedConfig.model).toBe("")
      expect(callbacks.onDone).toHaveBeenCalledTimes(1)
    }

    for (const claudeModel of ["claude-sonnet-4-6", "sonnet"]) {
      mocks.streamClaudeCodeCli.mockReset()
      setupUnreachableEndpoint()
      mocks.streamClaudeCodeCli.mockImplementation(async (_c, _m, cb: { onDone: () => void }) => {
        cb.onDone()
      })
      const callbacks = makeCallbacks()
      await streamChatWithFailover(
        llmConfig({
          provider: "anthropic",
          model: claudeModel,
        }),
        [{ role: "user", content: "hi" }],
        callbacks,
        undefined,
        undefined,
        { failoverEnabled: true },
      )
      expect(mocks.streamClaudeCodeCli).toHaveBeenCalledTimes(1)
      const [usedConfig] = mocks.streamClaudeCodeCli.mock.calls[0] as [LlmConfig]
      expect(usedConfig.provider).toBe("claude-code")
      expect(usedConfig.model).toBe(claudeModel)
      expect(callbacks.onDone).toHaveBeenCalledTimes(1)
    }
  })

  it("reports a detection-failure hint when failover is enabled but no claude CLI is available", async () => {
    setupUnreachableEndpoint()
    mocks.detectLocalCliConfig.mockResolvedValue({
      installed: false,
      version: null,
      path: null,
      error: "not found",
    })
    const callbacks = makeCallbacks()
    await streamChatWithFailover(
      failoverConfig(),
      [{ role: "user", content: "hi" }],
      callbacks,
      undefined,
      undefined,
      { failoverEnabled: true },
    )
    expect(mocks.streamClaudeCodeCli).not.toHaveBeenCalled()
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    const message = callbacks.onError.mock.calls[0][0].message as string
    expect(message).toContain("不可达")
    expect(message).toContain("claude 命令行")
  })

  it("does not trigger failover for non-unreachable errors (HTTP 400)", async () => {
    setupHttpFetch(async () => new Response("bad", { status: 400, statusText: "Bad Request" }))
    const callbacks = makeCallbacks()
    await streamChatWithFailover(
      failoverConfig(),
      [{ role: "user", content: "hi" }],
      callbacks,
      undefined,
      undefined,
      { failoverEnabled: true },
    )
    expect(mocks.detectLocalCliConfig).not.toHaveBeenCalled()
    expect(mocks.streamClaudeCodeCli).not.toHaveBeenCalled()
    // The transport appends the response body to the HTTP error detail
    // (` — ${body}`) — assert the full message to lock that contract in.
    expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "HTTP 400: Bad Request — bad" }))
  })

  it("wraps the failover-side error with the original unreachable context", async () => {
    setupUnreachableEndpoint()
    mocks.streamClaudeCodeCli.mockImplementation(
      async (_c, _m, cb: { onError: (e: Error) => void }) => {
        cb.onError(new Error("claude cli exploded"))
      },
    )
    const callbacks = makeCallbacks()
    await streamChatWithFailover(
      failoverConfig(),
      [{ role: "user", content: "hi" }],
      callbacks,
      undefined,
      undefined,
      { failoverEnabled: true },
    )
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    const message = callbacks.onError.mock.calls[0][0].message as string
    expect(message).toContain("claude cli exploded")
    expect(message).toContain("不可达")
    expect(callbacks.onStatus).toHaveBeenCalledTimes(1)
  })

  it("skips failover when the provider is already claude-code", async () => {
    // With a claude-code config the FIRST pass already routes through the CLI
    // transport, so the mock must surface the unreachable error itself.
    mocks.streamClaudeCodeCli.mockImplementation(
      async (_c: unknown, _m: unknown, cb: { onError: (e: Error) => void }) => {
        cb.onError(new EndpointUnreachableError("claude 通道报告接口不可达"))
      },
    )
    const callbacks = makeCallbacks()
    await streamChatWithFailover(
      llmConfig({ provider: "claude-code", apiKey: "" }),
      [{ role: "user", content: "hi" }],
      callbacks,
      undefined,
      undefined,
      { failoverEnabled: true },
    )
    expect(mocks.detectLocalCliConfig).not.toHaveBeenCalled()
    // Exactly one call: the original transport pass — no failover re-attempt.
    expect(mocks.streamClaudeCodeCli).toHaveBeenCalledTimes(1)
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("不可达")
  })

  it("honors config.claudeCliFailoverEnabled when options.failoverEnabled is omitted", async () => {
    setupUnreachableEndpoint()
    mocks.streamClaudeCodeCli.mockImplementation(async (_c, _m, cb: { onDone: () => void }) => {
      cb.onDone()
    })
    const callbacks = makeCallbacks()
    await streamChatWithFailover(
      { ...failoverConfig(), claudeCliFailoverEnabled: true },
      [{ role: "user", content: "hi" }],
      callbacks,
    )
    expect(mocks.streamClaudeCodeCli).toHaveBeenCalledTimes(1)
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
    expect(callbacks.onError).not.toHaveBeenCalled()
  })

  it("explicit options.failoverEnabled=false overrides config.claudeCliFailoverEnabled", async () => {
    setupUnreachableEndpoint()
    const callbacks = makeCallbacks()
    await streamChatWithFailover(
      { ...failoverConfig(), claudeCliFailoverEnabled: true },
      [{ role: "user", content: "hi" }],
      callbacks,
      undefined,
      undefined,
      { failoverEnabled: false },
    )
    expect(mocks.streamClaudeCodeCli).not.toHaveBeenCalled()
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
  })
})

/**
 * P0 回归（2026-10-29）：onUsage 回调曾经从未被调用。
 *
 * 改动前 llm-client.ts 只有 `onUsage?:` 的类型声明和 metrics 赋值，**没有任何
 * `callbacks.onUsage` 调用**——runner.ts 的 onUsage 回调是死代码，token 用量
 * 从未传到 agent 层。缓存指标接不通只是这个更根本缺陷的一部分。
 *
 * 本组从 streamChat 入口验证整条链路：SSE usage 行 → extractUsage → onUsage
 * 回调 → 缓存字段透传。extractor 单测只能证明解析对，不能证明回调真的被调用。
 */
describe("onUsage 回调接线（P0 回归）", () => {
  it("streamChat 会调用 onUsage（旧实现从不调用）", async () => {
    setupHttpFetch(
      (() => Promise.resolve(streamResponse(sseLines(openAiToken("hi"), openAiUsage(120, 30))))) as typeof fetch,
    )
    const callbacks = { ...makeCallbacks(), onUsage: vi.fn() }
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks as never)

    expect(callbacks.onUsage).toHaveBeenCalled()
    const usage = callbacks.onUsage.mock.calls[0][0] as { input: number; output: number }
    expect(usage.input).toBe(120)
    expect(usage.output).toBe(30)
  })

  it("缓存命中字段透传到 onUsage", async () => {
    setupHttpFetch(
      (() =>
        Promise.resolve(
          streamResponse(sseLines(openAiToken("hi"), openAiUsageWithCache(1000, 20, 800))),
        )) as typeof fetch,
    )
    const callbacks = { ...makeCallbacks(), onUsage: vi.fn() }
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks as never)

    const usage = callbacks.onUsage.mock.calls[0][0] as {
      input: number
      output: number
      cachedInput?: number
    }
    // OpenAI 的 prompt_tokens 已含缓存，input 不能被加上 cached
    expect(usage.input).toBe(1000)
    expect(usage.cachedInput).toBe(800)
  })

  it("无缓存明细时不传 cachedInput（避免报表出现 0 命中噪声）", async () => {
    setupHttpFetch(
      (() => Promise.resolve(streamResponse(sseLines(openAiToken("hi"), openAiUsage(50, 5))))) as typeof fetch,
    )
    const callbacks = { ...makeCallbacks(), onUsage: vi.fn() }
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks as never)

    const usage = callbacks.onUsage.mock.calls[0][0] as { cachedInput?: number }
    expect(usage.cachedInput).toBeUndefined()
  })
})

/**
 * Prompt 缓存诊断接线（第三个问题：llm-request-trace.ts 曾是整文件死代码）。
 *
 * 该文件从 v3 移植后从未被接线：buildLlmRequestPrefixDescriptor、
 * buildLlmRequestCacheTrace、LlmRequestTraceCollector 在生产代码里零调用方，
 * 只有 spec 用。它算的 startGapMs / idleGapMs 正是区分「缓存没命中」与
 * 「缓存本就过期」的关键，缺了它缓存命中率无法分析。
 *
 * 现接线：streamChatHeld 请求前算前缀指纹，收尾时把 trace 与 gap 随 LlmMetric
 * 落盘（collectLLMMetric → flushMetrics → metrics.jsonl）。
 */
describe("prompt 缓存诊断接线", () => {
  it("有 cache_control 断点时，metric 带前缀指纹与估算 token", async () => {
    const { __clearMetricsBufferForTest, __peekMetricsBufferForTest } = await import("./llm-client")
    __clearMetricsBufferForTest()
    setupHttpFetch(
      (() => Promise.resolve(streamResponse(sseLines(openAiToken("hi"), openAiUsage(100, 10))))) as typeof fetch,
    )
    const callbacks = makeCallbacks()
    await streamChat(
      llmConfig(),
      [
        { role: "system", content: [{ type: "text", text: "系统提示", cacheControl: true }] },
        { role: "user", content: "问题" },
      ] as never,
      callbacks as never,
    )

    const buffer = __peekMetricsBufferForTest()
    expect(buffer.length).toBeGreaterThanOrEqual(1)
    const metric = buffer[buffer.length - 1]
    expect(metric.cache).toBeDefined()
    // SHA-256 十六进制 64 位
    expect(metric.cache?.prefixFingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(metric.cache?.prefixEstimatedTokens).toBeGreaterThan(0)
  })

  it("缓存 token 进入 metric.cache（cacheReadTokens / cacheWriteTokens）", async () => {
    const { __clearMetricsBufferForTest, __peekMetricsBufferForTest } = await import("./llm-client")
    __clearMetricsBufferForTest()
    setupHttpFetch(
      (() =>
        Promise.resolve(
          streamResponse(sseLines(openAiToken("hi"), openAiUsageWithCache(1000, 20, 800))),
        )) as typeof fetch,
    )
    await streamChat(
      llmConfig(),
      [
        { role: "system", content: [{ type: "text", text: "系统提示", cacheControl: true }] },
        { role: "user", content: "问题" },
      ] as never,
      makeCallbacks() as never,
    )

    const buffer = __peekMetricsBufferForTest()
    const metric = buffer[buffer.length - 1]
    // 缓存 token 在顶层（保持 metrics.jsonl 新旧同构），cache.* 只放新增诊断
    expect(metric.cachedInputTokens).toBe(800)
  })

  it("Anthropic 形状：cacheWriteTokens 进 metric.cache（首次写入溢价）", async () => {
    const { __clearMetricsBufferForTest, __peekMetricsBufferForTest } = await import("./llm-client")
    __clearMetricsBufferForTest()
    setupHttpFetch(
      (() =>
        Promise.resolve(
          // 100 + 500 + 200 = 800（Anthropic 的 input_tokens 不含缓存，总量相加）
          streamResponse(sseLines(openAiToken("hi"), anthropicUsage(100, 20, 500, 200))),
        )) as typeof fetch,
    )
    await streamChat(
      llmConfig({ provider: "anthropic", model: "claude-sonnet-4-5", apiMode: "anthropic_messages" }),
      [
        { role: "system", content: [{ type: "text", text: "系统提示", cacheControl: true }] },
        { role: "user", content: "问题" },
      ] as never,
      makeCallbacks() as never,
    )

    const buffer = __peekMetricsBufferForTest()
    const metric = buffer[buffer.length - 1]
    // 这是 cacheWriteTokens 唯一能产生的路径：只有 Anthropic 有 cache_creation_input_tokens
    expect(metric.cacheWriteInputTokens).toBe(200)
    expect(metric.cachedInputTokens).toBe(500)
    // 总量相加而非取单值（OpenAI 语义相反，已在 onUsage 组钉住）
    expect(metric.inputTokens).toBe(800)
  })

  it("首 token 耗时被记录（缓存命中判据）", async () => {
    const { __clearMetricsBufferForTest, __peekMetricsBufferForTest } = await import("./llm-client")
    __clearMetricsBufferForTest()
    setupHttpFetch(
      (() => Promise.resolve(streamResponse(sseLines(openAiToken("hi"), openAiUsage(50, 5))))) as typeof fetch,
    )
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], makeCallbacks() as never)

    const buffer = __peekMetricsBufferForTest()
    const metric = buffer[buffer.length - 1]
    expect(metric.cache?.firstResponseMs).toBeGreaterThanOrEqual(0)
  })

  it("无 cache_control 断点时不产生前缀指纹（不做无谓哈希）", async () => {
    const { __clearMetricsBufferForTest, __peekMetricsBufferForTest } = await import("./llm-client")
    __clearMetricsBufferForTest()
    setupHttpFetch(
      (() => Promise.resolve(streamResponse(sseLines(openAiToken("hi"), openAiUsage(50, 5))))) as typeof fetch,
    )
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], makeCallbacks() as never)

    const buffer = __peekMetricsBufferForTest()
    const metric = buffer[buffer.length - 1]
    expect(metric.cache?.prefixFingerprint).toBeUndefined()
  })

  it("落盘 schema 同构：缓存 token 在顶层，诊断字段在 cache.*", async () => {
    const { __clearMetricsBufferForTest, __peekMetricsBufferForTest } = await import("./llm-client")
    __clearMetricsBufferForTest()
    setupHttpFetch(
      (() =>
        Promise.resolve(
          streamResponse(sseLines(openAiToken("hi"), openAiUsageWithCache(1000, 20, 800))),
        )) as typeof fetch,
    )
    await streamChat(
      llmConfig(),
      [
        { role: "system", content: [{ type: "text", text: "系统提示", cacheControl: true }] },
        { role: "user", content: "问题" },
      ] as never,
      makeCallbacks() as never,
    )

    const buffer = __peekMetricsBufferForTest()
    const metric = buffer[buffer.length - 1]!
    // 历史字段保持在顶层，否则新旧 metrics.jsonl 不同构
    expect(metric.cachedInputTokens).toBe(800)
    expect(metric.inputTokens).toBe(1000)
    // 新增诊断只在 cache.* 里，不重复承载 token 数量
    expect(metric.cache?.prefixFingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(metric.cache).not.toHaveProperty("cacheReadTokens")
    expect(metric.cache).not.toHaveProperty("cacheWriteTokens")
  })

  it("同前缀连续两次请求产生 idleGapMs（区分命中与过期的必要值）", async () => {
    const { __clearMetricsBufferForTest, __peekMetricsBufferForTest } = await import("./llm-client")
    __clearMetricsBufferForTest()
    const messages = [
      { role: "system", content: [{ type: "text", text: "固定系统提示", cacheControl: true }] },
      { role: "user", content: "问题" },
    ]
    for (let i = 0; i < 2; i += 1) {
      setupHttpFetch(
        (() => Promise.resolve(streamResponse(sseLines(openAiToken("hi"), openAiUsage(50, 5))))) as typeof fetch,
      )
      await streamChat(llmConfig(), messages as never, makeCallbacks() as never)
    }

    const buffer = __peekMetricsBufferForTest()
    expect(buffer.length).toBeGreaterThanOrEqual(2)
    const first = buffer[buffer.length - 2]
    const second = buffer[buffer.length - 1]
    // 同前缀 → 指纹相同
    expect(second.cache?.prefixFingerprint).toBe(first.cache?.prefixFingerprint)
    // 第二次应算出与第一次的间隔
    expect(second.cache?.idleGapMs).toBeGreaterThanOrEqual(0)
    expect(second.cache?.startGapMs).toBeGreaterThanOrEqual(0)
  })
})

/**
 * 端到端：开 thinking + 用工具 → 下一次请求能原样回放思考块。
 *
 * 走的是真实链路，两端都是生产代码：
 *   Anthropic SSE → providerConfig.parseThinkingDelta → callbacks.onThinkingDelta
 *   → 按 index 累积（与 runner 同逻辑）→ getProviderConfig().buildBody
 *
 * 这条链路此前完全断裂：signature / redacted_thinking 全仓零处理，
 * 第二轮请求必然被 Anthropic 拒（400）。
 */
describe("thinking 块端到端回放（真实 SSE → 真实 body）", () => {
  const sse = (obj: unknown) => `data: ${JSON.stringify(obj)}`

  // 与 runner.ts 的 onThinkingDelta 累积逻辑一致
  const accumulate = (blocks: Array<Record<string, unknown>>) => (delta: never) => {
    const d = delta as unknown as
      | { kind: "block_start"; index: number; block: Record<string, unknown> }
      | { kind: "text"; index: number; text: string }
      | { kind: "signature"; index: number; signature: string }
    if (d.kind === "block_start") {
      blocks[d.index] = { ...d.block }
      return
    }
    const existing = blocks[d.index]
    if (!existing) return
    if (d.kind === "text") {
      existing.thinking = `${(existing.thinking as string) ?? ""}${d.text}`
      return
    }
    existing.signature = `${(existing.signature as string) ?? ""}${d.signature}`
  }

  const thinkingSse = () =>
    sseLines(
      sse({ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 0 } } }),
      sse({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
      sse({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "先读第 3 章，" } }),
      sse({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "再判断伏笔。" } }),
      sse({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SIG-PART-1" } }),
      sse({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SIG-PART-2" } }),
      sse({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu_1", name: "read_chapter" } }),
      sse({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"n":3}' } }),
      sse({ type: "message_delta", usage: { input_tokens: 10, output_tokens: 20 } }),
      "data: [DONE]",
    )

  const anthropicConfig = (mode: "auto" | "medium") =>
    llmConfig({
      provider: "custom",
      apiMode: "anthropic_messages",
      customEndpoint: "https://example.test/anthropic",
      model: "MiniMax-M3",
      reasoning: { mode },
    })

  it("签名分片被拼完整，并与思考文本一起可用于回放", async () => {
    setupHttpFetch(
      (() => Promise.resolve(streamResponse(thinkingSse()))) as typeof fetch,
    )
    const blocks: Array<Record<string, unknown>> = []
    const toolDeltas: unknown[] = []
    await streamChat(
      anthropicConfig("medium"),
      [{ role: "user", content: "读第 3 章" }] as never,
      {
        ...makeCallbacks(),
        onThinkingDelta: accumulate(blocks) as never,
        onToolCallDelta: (d: unknown) => toolDeltas.push(d),
      } as never,
    )

    // signature 分两片到达，必须拼成 SIG-PART-1SIG-PART-2 才能回放
    expect(blocks[0]).toEqual({
      type: "thinking",
      thinking: "先读第 3 章，再判断伏笔。",
      signature: "SIG-PART-1SIG-PART-2",
    })
    // 顺带确认工具增量也解析到了（custom+anthropic_messages 此前连这个都没有）
    expect(toolDeltas.length).toBeGreaterThan(0)
  })

  it("累积出的思考块喂进 buildBody 后出现在 assistant 回合首位", async () => {
    setupHttpFetch(
      (() => Promise.resolve(streamResponse(thinkingSse()))) as typeof fetch,
    )
    const blocks: Array<Record<string, unknown>> = []
    await streamChat(
      anthropicConfig("medium"),
      [{ role: "user", content: "读第 3 章" }] as never,
      { ...makeCallbacks(), onThinkingDelta: accumulate(blocks) as never } as never,
    )

    // 模拟 runner 组装 assistant 回合并进入下一轮
    const body = getProviderConfig(anthropicConfig("medium")).buildBody([
      { role: "user", content: "读第 3 章" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "tu_1", type: "function", function: { name: "read_chapter", arguments: '{"n":3}' } }],
        thinking_blocks: [blocks[0] as never],
      },
      { role: "tool", tool_call_id: "tu_1", content: "第 3 章正文" },
    ]) as { messages: Array<{ role: string; content: unknown }> }

    const assistant = body.messages.find((m) => m.role === "assistant")!
    const content = assistant.content as Array<{ type: string; signature?: string }>
    expect(content[0]).toEqual({
      type: "thinking",
      thinking: "先读第 3 章，再判断伏笔。",
      signature: "SIG-PART-1SIG-PART-2",
    })
    expect(content.some((b) => b.type === "tool_use")).toBe(true)
  })

  it("未开 thinking 时不产生思考块（auto 模式）", async () => {
    setupHttpFetch(
      (() => Promise.resolve(streamResponse(thinkingSse()))) as typeof fetch,
    )
    const blocks: Array<Record<string, unknown>> = []
    await streamChat(
      anthropicConfig("auto"),
      [{ role: "user", content: "读第 3 章" }] as never,
      { ...makeCallbacks(), onThinkingDelta: accumulate(blocks) as never } as never,
    )
    // 解析层照常上报（协议里有就报），是否回放由 buildBody 按 reasoning 决定
    expect(blocks[0]).toBeDefined()

    const body = getProviderConfig(anthropicConfig("auto")).buildBody([
      { role: "user", content: "读第 3 章" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "tu_1", type: "function", function: { name: "read_chapter", arguments: "{}" } }],
        thinking_blocks: [blocks[0] as never],
      },
      { role: "tool", tool_call_id: "tu_1", content: "正文" },
    ]) as { thinking?: unknown; messages: Array<{ role: string; content: unknown }> }
    expect(body.thinking).toBeUndefined()
    const content = body.messages.find((m) => m.role === "assistant")!.content as Array<{ type: string }>
    expect(content.some((b) => b.type === "thinking")).toBe(false)
  })
})

/**
 * 上游超窗 400 的识别与自动降级。
 *
 * 此前只认 DashScope 一种措辞（"input length X exceeds the maximum length Y"），
 * OpenAI / Anthropic / Google 的格式全部落空 —— 用户拿到一条裸 400，
 * 既不自动裁剪重试，也看不出「是上下文窗口设大了」。
 *
 * 这条链路是 B（兜底降到 32K）的另一半：兜底只保证 ≥32K 的模型不撞，
 * <32K 的模型仍需用户把设置调小，而可读提示就是让他知道该调的那句话。
 */
describe("超窗 400：多厂商格式识别 + 自动裁剪重试", () => {
  // 本 describe 在模块顶层，复用不到别的 describe 内部的 errorResponse
  const errorResponse = (status: number, statusText: string, bodyText: string) =>
    new Response(bodyText, { status, statusText })

  const openAiOverflow = `{"error":{"message":"This model's maximum context length is 32768 tokens. However, your messages resulted in 41000 tokens. Please reduce the length of the messages.","type":"invalid_request_error"}}`
  // 用 32768 作上限：正好对应「32K 模型 + 缺省窗口设大了」这个真实场景
  const anthropicOverflow = `{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 41000 tokens > 32768 maximum"}}`
  const googleOverflow = `{"error":{"message":"The input token count 41000 exceeds the maximum number of tokens allowed 32768."}}`
  const dashscopeOverflow = "input length 41000 exceeds maximum length 32768"

  it.each([
    ["OpenAI", openAiOverflow],
    ["Anthropic", anthropicOverflow],
    ["Google", googleOverflow],
    ["DashScope", dashscopeOverflow],
  ])("%s 格式：裁剪后重试成功", async (_label, body) => {
    // 内容必须超过报错里的 maxLength（32768），否则裁剪后 body 不变、不会重试
    const longSystem = "x".repeat(60_000)
    let calls = 0
    setupHttpFetch((async () => {
      calls += 1
      if (calls === 1) return errorResponse(400, "Bad Request", body)
      return streamResponse(sseLines(openAiToken("trimmed-ok"), "data: [DONE]"))
    }) as typeof fetch)

    const callbacks = makeCallbacks()
    await streamChat(
      llmConfig(),
      [
        { role: "system", content: longSystem },
        { role: "user", content: "写一段" },
      ],
      callbacks,
    )
    expect(calls).toBe(2)
    expect(callbacks.onToken).toHaveBeenCalledWith("trimmed-ok")
    expect(callbacks.onError).not.toHaveBeenCalled()
  })

  it.each([
    ["OpenAI", openAiOverflow],
    ["Anthropic", anthropicOverflow],
    ["Google", googleOverflow],
  ])("%s 格式：正文已无法再裁剪时给出可读提示", async (_label, body) => {
    setupHttpFetch(async () => errorResponse(400, "Bad Request", body))
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "短" }], callbacks)
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("输入内容过长")
  })

  it("非超窗的 400 不会被误判成超窗（不能靠 400 就乱裁剪）", async () => {
    setupHttpFetch(
      async () => errorResponse(400, "Bad Request", `{"error":{"message":"unsupported parameter: seed"}}`),
    )
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "短" }], callbacks)
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].message).not.toContain("输入内容过长")
  })
})

/**
 * 覆盖增补（2026-11-05）：基线 16 行未覆盖的定向用例。
 * - isOutputTruncatedError / antigravity-cli 通道 / reasoning 重试第二程失败两路 /
 *   failover 探测抛错与重试抛错 / 缓存诊断双 catch / cursor-cli 代理成功路。
 * 823-824（sendRequest 内 30min 总预算）经论证不可达，见报告，不在此硬造。
 */
describe("llm-client 覆盖增补：截断识别与 antigravity 通道", () => {
  it("isOutputTruncatedError 只认截断语义", () => {
    expect(isOutputTruncatedError(new Error("Response truncated at max_tokens"))).toBe(true)
    expect(isOutputTruncatedError(new Error("OUTPUT TOKEN LIMIT reached"))).toBe(true)
    expect(isOutputTruncatedError(new Error("other failure"))).toBe(false)
    expect(isOutputTruncatedError("truncated")).toBe(false)
    expect(isOutputTruncatedError(null)).toBe(false)
  })

  it("antigravity-cli: retired CLI transport reports clear retirement error through onError", async () => {
    const callbacks = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "antigravity-cli", apiKey: "" }),
      [{ role: "user", content: "hi" }],
      callbacks,
    )
    expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("已退役") }))
    expect(callbacks.onDone).not.toHaveBeenCalled()
  })
})

describe("llm-client 覆盖增补：reasoning 重试第二程失败两路", () => {
  const bigReasoning = "r".repeat(250)

  it("第二程 onError 回调失败 → 转发“已自动关闭思考重试一次仍失败”", async () => {
    let callCount = 0
    setupHttpFetch((async () => {
      callCount += 1
      if (callCount === 1) return streamResponse(sseLines(openAiReasoning(bigReasoning)))
      return new Response("boom-500", { status: 500, statusText: "Server Error" })
    }) as typeof fetch)
    const callbacks = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    expect(callCount).toBe(2)
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("已自动关闭思考重试一次仍失败")
    expect(callbacks.onDone).not.toHaveBeenCalled()
  })

  it("第二程直接抛错（reject）→ 同样转发重试失败结论", async () => {
    // streamChatHeld 的 CLI 分支（try/finally 无 catch）会把传输抛错原样向上抛，
    // 命中 streamChatWithReasoningFallback 的 catch（retryErrors.push 非 Error 分支）。
    let callCount = 0
    mocks.streamClaudeCodeCli.mockImplementation(async (_c, _m, cb: { onError: (e: Error) => void }) => {
      callCount += 1
      if (callCount === 1) {
        cb.onError(new Error("模型只输出了 250 字符的思考内容，但没有输出正文。"))
        return
      }
      throw new Error("socket hangup")
    })
    const callbacks = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "claude-code", apiKey: "" }),
      [{ role: "user", content: "hi" }],
      callbacks,
    )
    expect(callCount).toBe(2)
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].message).toContain("已自动关闭思考重试一次仍失败")
    expect(callbacks.onError.mock.calls[0][0].message).toContain("socket hangup")
    expect(callbacks.onDone).not.toHaveBeenCalled()
  })
})

describe("llm-client 覆盖增补：failover 探测抛错与重试抛错", () => {
  const failoverConfig = () =>
    llmConfig({ provider: "custom", customEndpoint: "https://integrate.api.nvidia.com/v1", apiKey: "" })

  function setupUnreachableEndpoint(): void {
    setupHttpFetch((async () => { throw netError("Failed to fetch") }) as typeof fetch)
    mocks.probeEndpointReachability.mockResolvedValue({ reachable: false, latencyMs: 5, errorKind: "network" })
  }

  it("detectLocalCliConfig 抛错 → 视为未安装，给出 claude 命令行提示", async () => {
    setupUnreachableEndpoint()
    mocks.detectLocalCliConfig.mockRejectedValueOnce(new Error("spawn claude ENOENT"))
    const callbacks = makeCallbacks()
    await streamChatWithFailover(
      failoverConfig(),
      [{ role: "user", content: "hi" }],
      callbacks,
      undefined,
      undefined,
      { failoverEnabled: true },
    )
    expect(mocks.streamClaudeCodeCli).not.toHaveBeenCalled()
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    const message = callbacks.onError.mock.calls[0][0].message as string
    expect(message).toContain("不可达")
    expect(message).toContain("claude 命令行")
  })

  it("failover 重试直接抛错（reject）→ 附带切换上下文转发", async () => {
    setupUnreachableEndpoint()
    mocks.streamClaudeCodeCli.mockRejectedValueOnce(new Error("cli exploded hard"))
    const callbacks = makeCallbacks()
    await streamChatWithFailover(
      failoverConfig(),
      [{ role: "user", content: "hi" }],
      callbacks,
      undefined,
      undefined,
      { failoverEnabled: true },
    )
    expect(callbacks.onStatus).toHaveBeenCalledWith("主接口不可达，已自动切换到 Claude 主模型重试")
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    const message = callbacks.onError.mock.calls[0][0].message as string
    expect(message).toContain("cli exploded hard")
    expect(message).toContain("切换 Claude 主模型重试后的结果")
    expect(callbacks.onDone).not.toHaveBeenCalled()
  })
})

describe("llm-client 覆盖增补：缓存诊断双 catch 不拖垮请求", () => {
  it("前缀指纹计算抛错 → 请求照常成功", async () => {
    traceFaults.throwPrefix = true
    try {
      setupHttpFetch(
        (() => Promise.resolve(streamResponse(sseLines(openAiToken("hi"), "data: [DONE]")))) as typeof fetch,
      )
      const callbacks = makeCallbacks()
      await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
      expect(callbacks.onToken).toHaveBeenCalledWith("hi")
      expect(callbacks.onDone).toHaveBeenCalledTimes(1)
      expect(callbacks.onError).not.toHaveBeenCalled()
    } finally {
      traceFaults.throwPrefix = false
    }
  })

  it("trace 落盘计算抛错 → 请求照常成功", async () => {
    traceFaults.throwTrace = true
    try {
      setupHttpFetch(
        (() => Promise.resolve(streamResponse(sseLines(openAiToken("hi"), "data: [DONE]")))) as typeof fetch,
      )
      const callbacks = makeCallbacks()
      await streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
      expect(callbacks.onToken).toHaveBeenCalledWith("hi")
      expect(callbacks.onDone).toHaveBeenCalledTimes(1)
      expect(callbacks.onError).not.toHaveBeenCalled()
    } finally {
      traceFaults.throwTrace = false
    }
  })
})

describe("llm-client 覆盖增补：cursor-cli 代理成功路", () => {
  it("proxy-ensure 成功后走代理端点完成 HTTP 请求", async () => {
    mocks.ensureCursorProxyRunning.mockResolvedValue("http://127.0.0.1:18080/v1")
    mocks.withCursorProxyEndpoint.mockImplementationOnce((c: LlmConfig) => ({
      ...c,
      customEndpoint: "http://127.0.0.1:18080/v1",
      apiMode: "chat_completions",
    }))
    let fetchedUrl = ""
    setupHttpFetch((async (url: unknown) => {
      fetchedUrl = String(url)
      return streamResponse(sseLines(openAiToken("via-proxy"), "data: [DONE]"))
    }) as typeof fetch)
    const callbacks = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "cursor-cli", apiKey: "" }),
      [{ role: "user", content: "hi" }],
      callbacks,
    )
    // 两处调用：streamChatHeld 建代理端点 + 缓存诊断前缀描述（真实实现同样 ensure）。
    expect(mocks.ensureCursorProxyRunning).toHaveBeenCalledTimes(2)
    expect(mocks.withCursorProxyEndpoint).toHaveBeenCalledTimes(1)
    expect(fetchedUrl).toContain("127.0.0.1:18080")
    expect(callbacks.onToken).toHaveBeenCalledWith("via-proxy")
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
    expect(callbacks.onError).not.toHaveBeenCalled()
  })
})

describe("llm-client 覆盖增补：请求阶段总预算超时", () => {
  it("端点挂起无响应 → 30 分钟总预算触发后 AbortError 报超时（非取消）", async () => {
    vi.useFakeTimers()
    // fetch 既不返回 headers 也不拒绝：header 截止只打断 signal，
    // 30 分钟总预算触发后 mock 才以 AbortError 拒绝，正好命中
    // sendRequest 外层 catch 的 timeoutFired 分支。
    const mockFetch = (() =>
      new Promise<Response>((_resolve, reject) => {
        setTimeout(() => reject(new DOMException("The operation was aborted.", "AbortError")), 31 * 60 * 1000)
      })) as typeof fetch
    setupHttpFetch(mockFetch)
    const callbacks = makeCallbacks()
    const p = streamChat(llmConfig(), [{ role: "user", content: "hi" }], callbacks)
    await vi.advanceTimersByTimeAsync(31 * 60 * 1000 + 1_000)
    await p
    expect(callbacks.onDone).not.toHaveBeenCalled()
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    const err = callbacks.onError.mock.calls[0][0] as Error
    expect(err.message).toContain("Request timed out after 30 min")
    expect(err.name).not.toBe("AbortError")
    expect(isRequestCancelledError(err)).toBe(false)
  })
})

describe("TASK-002: getLlmRequestTraceSnapshot 只读快照导出", () => {
  it("返回当前缓冲的深拷贝，修改返回值不污染内部 trace 状态", async () => {
    const { getLlmRequestTraceSnapshot, __resetRequestTraceCollectorForTest } = await import("./llm-client")
    __resetRequestTraceCollectorForTest()
    setupHttpFetch(
      (() =>
        Promise.resolve(
          streamResponse(sseLines(openAiToken("ok"), openAiUsageWithCache(600, 15, 450))),
        )) as typeof fetch,
    )
    await streamChat(
      llmConfig(),
      [
        { role: "system", content: "稳定系统提示" },
        { role: "user", content: "hi" },
      ],
      makeCallbacks() as never,
    )

    const snap1 = getLlmRequestTraceSnapshot()
    expect(snap1.omittedRequestCount).toBe(0)
    expect(snap1.requests).toHaveLength(1)
    expect(snap1.requests[0].cacheHit).toBe(true)
    expect(snap1.requests[0].savedTokens).toBe(450)
    expect(snap1.requests[0].prefixFingerprint).toMatch(/^[a-f0-9]{64}$/)

    snap1.requests[0].savedTokens = 999_999
    snap1.requests.pop()

    const snap2 = getLlmRequestTraceSnapshot()
    expect(snap2.requests).toHaveLength(1)
    expect(snap2.requests[0].savedTokens).toBe(450)
  })
})

describe("STD-W2-03: subscribeLlmRequestTrace 订阅归因、异常隔离与 traceRunId 不泄漏到 HTTP body", () => {
  it("向订阅者派发带 traceRunId 的深拷贝副本，隔离监听抛错并支持超过 32 条无截断采集", async () => {
    const {
      subscribeLlmRequestTrace,
      getLlmRequestTraceSnapshot,
      __resetRequestTraceCollectorForTest,
    } = await import("./llm-client")
    const { LlmRequestTraceCollector, MAX_LLM_REQUEST_CACHE_TRACES } = await import("./llm-request-trace")
    __resetRequestTraceCollectorForTest()

    const capturedBodies: Array<Record<string, unknown>> = []
    setupHttpFetch(
      ((_url: string, init?: RequestInit) => {
        if (typeof init?.body === "string") {
          capturedBodies.push(JSON.parse(init.body) as Record<string, unknown>)
        }
        return Promise.resolve(
          streamResponse(sseLines(openAiToken("ok"), openAiUsageWithCache(400, 10, 300))),
        )
      }) as unknown as typeof fetch,
    )

    const runCollector = new LlmRequestTraceCollector({ maxTraces: Number.POSITIVE_INFINITY })
    const unsubscribeTarget = subscribeLlmRequestTrace((trace) => {
      if (trace.traceRunId === "run-target") {
        // 验证深拷贝隔离：修改收到的 trace 不影响兄弟订阅者或全局 snapshot
        const originalHit = trace.cacheHit
        runCollector.record(trace)
        trace.savedTokens = 888_888
        trace.cacheHit = !originalHit
      }
    })
    const unsubscribeBroken = subscribeLlmRequestTrace(() => {
      throw new Error("broken subscriber must not abort stream or sibling listeners")
    })

    const messages = [
      { role: "system" as const, content: "稳定系统提示" },
      { role: "user" as const, content: "测试正文" },
    ]
    await streamChat(llmConfig(), messages, makeCallbacks() as never, undefined, {
      traceRunId: "run-target",
    })
    const baselineFingerprint = getLlmRequestTraceSnapshot().requests[0]?.prefixFingerprint

    // 发送外来 traceRunId 与其余 MAX+3 次 target 请求，检验过滤隔离与 >MAX 无截断
    await streamChat(llmConfig(), messages, makeCallbacks() as never, undefined, {
      traceRunId: "run-other",
    })
    const extraTargetCalls = MAX_LLM_REQUEST_CACHE_TRACES + 3
    for (let i = 0; i < extraTargetCalls; i++) {
      await streamChat(llmConfig(), messages, makeCallbacks() as never, undefined, {
        traceRunId: "run-target",
      })
    }

    unsubscribeBroken()
    unsubscribeTarget()

    // 退订后再发一次，runCollector 不再增长
    await streamChat(llmConfig(), messages, makeCallbacks() as never, undefined, {
      traceRunId: "run-target",
    })

    const targetSnap = runCollector.snapshot()
    expect(targetSnap.requests).toHaveLength(1 + extraTargetCalls)
    expect(targetSnap.omittedRequestCount).toBe(0)
    expect(targetSnap.requests.every((r) => r.traceRunId === "run-target")).toBe(true)
    expect(targetSnap.requests[0].savedTokens).toBe(300)
    expect(targetSnap.requests[0].prefixFingerprint).toBe(baselineFingerprint)

    // 全局环形缓冲封顶 MAX_LLM_REQUEST_CACHE_TRACES（128）且仅存最近 128 条
    const globalSnap = getLlmRequestTraceSnapshot()
    expect(globalSnap.requests).toHaveLength(MAX_LLM_REQUEST_CACHE_TRACES)
    expect(globalSnap.omittedRequestCount).toBe(6)

    // 验证 traceRunId 绝不进入任何序列化 HTTP 请求体
    for (const body of capturedBodies) {
      expect("traceRunId" in body).toBe(false)
      expect("trace_run_id" in body).toBe(false)
      expect(JSON.stringify(body)).not.toContain("run-target")
      expect(JSON.stringify(body)).not.toContain("run-other")
    }
  })

  it("traceRunId 不改变 OpenAI/Anthropic prefixFingerprint", async () => {
    const { buildLlmRequestPrefixDescriptor } = await import("./llm-request-trace")
    const messages = [
      { role: "system" as const, content: "固定系统指令" },
      { role: "user" as const, content: "第一轮" },
    ]
    const openAiCfg = llmConfig()
    const d1 = await buildLlmRequestPrefixDescriptor(openAiCfg, messages, { temperature: 0.2 })
    const d2 = await buildLlmRequestPrefixDescriptor(openAiCfg, messages, {
      temperature: 0.2,
      traceRunId: "run-fp-check",
    })
    expect(d2).toEqual(d1)

    const anthropicCfg = { ...llmConfig(), provider: "anthropic" as const, model: "claude-sonnet-4-6" }
    const a1 = await buildLlmRequestPrefixDescriptor(anthropicCfg, messages, { max_tokens: 1024 })
    const a2 = await buildLlmRequestPrefixDescriptor(anthropicCfg, messages, {
      max_tokens: 1024,
      traceRunId: "run-fp-check",
    })
    expect(a2).toEqual(a1)
  })
})

describe("P0-2 Model Gateway Resilience Trio — llm-client 生产接线集成测试", () => {
  it("utilityRole 封顶 UTILITY_TOKEN_BUDGET 且不泄漏控制字段到 HTTP body；prose 角色保持原预算", async () => {
    const capturedBodies: Array<Record<string, unknown>> = []
    setupHttpFetch(((_url: unknown, init?: RequestInit) => {
      if (typeof init?.body === "string") {
        capturedBodies.push(JSON.parse(init.body) as Record<string, unknown>)
      }
      return Promise.resolve(streamResponse(sseLines(openAiToken("ok"), "data: [DONE]")))
    }) as typeof fetch)

    // summary 角色把过大的 maxOutputTokens/max_tokens 钳制为 1024，且 utilityRole/promptLimitTokens 不进 wire body
    await streamChat(
      llmConfig({ maxOutputTokens: 16384 }),
      [{ role: "user", content: "总结这一章" }],
      makeCallbacks(),
      undefined,
      { utilityRole: "summary", promptLimitTokens: 12000 },
    )
    expect(capturedBodies[0].max_tokens).toBe(1024)
    expect("utilityRole" in capturedBodies[0]).toBe(false)
    expect("promptLimitTokens" in capturedBodies[0]).toBe(false)

    // extraction 未传 maxOutputTokens 时注入对应分类上限 4096
    await streamChat(
      llmConfig(),
      [{ role: "user", content: "抽取人物关系" }],
      makeCallbacks(),
      undefined,
      { utilityRole: "extraction" },
    )
    expect(capturedBodies[1].max_tokens).toBe(4096)

    // prose 正文角色不受工具预算裁剪
    await streamChat(
      llmConfig({ maxOutputTokens: 16384 }),
      [{ role: "user", content: "继续写正文" }],
      makeCallbacks(),
      undefined,
      { utilityRole: "prose" },
    )
    expect(capturedBodies[2].max_tokens).toBe(16384)
  })

  it("GPU OOM / KV-cache / HTTP 413 触发 prompt_limit_tokens 渐进退避裁剪并恢复成功", async () => {
    const bodyLengths: number[] = []
    let calls = 0
    setupHttpFetch(((_url: unknown, init?: RequestInit) => {
      calls += 1
      const raw = typeof init?.body === "string" ? init.body : ""
      bodyLengths.push(raw.length)
      if (calls === 1) {
        return Promise.resolve(new Response("CUDA error: out of memory", { status: 500, statusText: "Internal Server Error" }))
      }
      if (calls === 2) {
        return Promise.resolve(new Response("KV-cache exhausted during prefill", { status: 503, statusText: "Service Unavailable" }))
      }
      return Promise.resolve(streamResponse(sseLines(openAiToken("oom-recovered"), "data: [DONE]")))
    }) as typeof fetch)

    const callbacks = makeCallbacks()
    await streamChat(
      llmConfig(),
      [
        { role: "system", content: "核心规则保持" },
        { role: "user", content: `前情提要一：${"甲".repeat(3000)}` },
        { role: "assistant", content: `前情提要二：${"乙".repeat(3000)}` },
        { role: "user", content: "写下一段" },
      ],
      callbacks,
    )

    expect(calls).toBe(3)
    expect(bodyLengths[1]).toBeLessThan(bodyLengths[0])
    expect(bodyLengths[2]).toBeLessThan(bodyLengths[1])
    expect(callbacks.onStatus).toHaveBeenCalledWith(expect.stringContaining("prompt_limit_tokens="))
    expect(callbacks.onToken).toHaveBeenCalledWith("oom-recovered")
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
    expect(callbacks.onError).not.toHaveBeenCalled()
  })

  it("HTTP 413 与传输层抛出的 VRAM OOM 错误同样触发上下文收缩重试", async () => {
    let calls = 0
    setupHttpFetch((() => {
      calls += 1
      if (calls === 1) return Promise.reject(new Error("GPU OOM: insufficient VRAM"))
      if (calls === 2) return Promise.resolve(new Response("Payload Too Large", { status: 413, statusText: "Payload Too Large" }))
      return Promise.resolve(streamResponse(sseLines(openAiToken("ok-413"), "data: [DONE]")))
    }) as typeof fetch)

    const callbacks = makeCallbacks()
    await streamChat(
      llmConfig(),
      [
        { role: "system", content: "系统指令" },
        { role: "user", content: `历史上下文：${"文".repeat(4000)}` },
        { role: "user", content: "继续" },
      ],
      callbacks,
    )

    expect(calls).toBe(3)
    expect(callbacks.onToken).toHaveBeenCalledWith("ok-413")
    expect(callbacks.onError).not.toHaveBeenCalled()
  })

  it("parseJsonResponseWithGate 对 P0 截断修补 fail-closed，对 P2 传播 tainted 标记", async () => {
    const { parseJsonResponseWithGate, SalvageGateError } = await import("./llm-client")
    const truncated = '{"verdict": "pass", "reason": "cut'

    expect(() => parseJsonResponseWithGate(truncated, "P0", "consistency")).toThrow(SalvageGateError)
    expect(() => parseJsonResponseWithGate(truncated, "consistency")).toThrow(/salvage_failed_gate/)

    const advisory = parseJsonResponseWithGate<{ verdict: string; reason: string }>(truncated, "P2", "style-note")
    expect(advisory.tainted).toBe(true)
    expect(advisory.salvaged).toBe(true)
    expect(advisory.value).toEqual({ verdict: "pass", reason: "cut" })

    const pristine = parseJsonResponseWithGate<{ verdict: string }>('{"verdict": "pass"}', "P0")
    expect(pristine.tainted).toBe(false)
    expect(pristine.salvaged).toBe(false)
    expect(pristine.value).toEqual({ verdict: "pass" })
  })

  it("跨请求 ModelHealthRegistry 在 OOM 退避后持久化 learned cap，且后续请求在派发前自动收敛并取 Math.min", async () => {
    const capturedBodyLengths: number[] = []
    let callIdx = 0
    setupHttpFetch(((_url: unknown, init?: RequestInit) => {
      callIdx += 1
      const raw = typeof init?.body === "string" ? init.body : ""
      capturedBodyLengths.push(raw.length)
      if (callIdx === 1) {
        return Promise.resolve(new Response("CUDA out of memory", { status: 500, statusText: "Internal Server Error" }))
      }
      return Promise.resolve(streamResponse(sseLines(openAiToken("recovered"), "data: [DONE]")))
    }) as typeof fetch)

    const targetCfg = llmConfig({ provider: "openai", model: "gpt-oom-test" })
    const longMessages = [
      { role: "system" as const, content: "系统规则保持" },
      { role: "user" as const, content: `前情提要：${"甲".repeat(2400)}` },
      { role: "user" as const, content: "继续写" },
    ]

    // 请求 1：触发 1 次 OOM 退避并记录 learned promptLimitTokens
    const cb1 = makeCallbacks()
    await streamChat(targetCfg, longMessages, cb1)
    expect(callIdx).toBe(2)
    expect(cb1.onToken).toHaveBeenCalledWith("recovered")
    const learned = defaultModelHealthRegistry.getLearnedPromptLimit("openai", "gpt-oom-test")
    expect(learned).toBeGreaterThan(0)
    expect(defaultModelHealthRegistry.shouldThrottleKeepalive("openai", "gpt-oom-test")).toBe(true)
    const snap = defaultModelHealthRegistry.getModelHealthSnapshot()
    expect(snap["openai::gpt-oom-test"]?.oomCount).toBe(1)

    // 请求 2：发往同一 (provider, model)，即使未显式传 promptLimitTokens，派发前已按 learned cap 裁剪，首包即过
    const cb2 = makeCallbacks()
    await streamChat(targetCfg, longMessages, cb2)
    expect(callIdx).toBe(3)
    expect(capturedBodyLengths[2]).toBeLessThan(capturedBodyLengths[0])
    expect(cb2.onToken).toHaveBeenCalledWith("recovered")

    // 请求 3：显式传更大的 promptLimitTokens 不能放大 learned cap；显式传更小的则按 Math.min 取更严值
    const cb3 = makeCallbacks()
    await streamChat(targetCfg, longMessages, cb3, undefined, { promptLimitTokens: (learned ?? 1000) + 5000 })
    expect(capturedBodyLengths[3]).toBeLessThanOrEqual(capturedBodyLengths[2])

    const cb4 = makeCallbacks()
    await streamChat(targetCfg, longMessages, cb4, undefined, { promptLimitTokens: 200 })
    expect(capturedBodyLengths[4]).toBeLessThan(capturedBodyLengths[3])

    // 不同模型相互隔离
    expect(defaultModelHealthRegistry.getLearnedPromptLimit("openai", "other-model")).toBeUndefined()
  })

  it("W5-3: 浏览器回退 fetch 拦截不安全 URL（SSRF）且不调用 globalThis.fetch", async () => {
    mocks.globalFetch.mockReset()
    const original = globalThis.fetch
    ;(globalThis as { fetch: unknown }).fetch = mocks.globalFetch
    try {
      setupHttpFetch(async () =>
        new Response("client not allowed by CORS policy via tauri-plugin-http", {
          status: 403,
          statusText: "Forbidden",
        }),
      )
      for (const unsafeUrl of [
        "https://169.254.169.254/v1/chat/completions",
        "http://api.example.com/v1/chat/completions",
      ]) {
        const cb = makeCallbacks()
        await streamChat(
          llmConfig({ provider: "custom", customEndpoint: unsafeUrl }),
          [{ role: "user", content: "hi" }],
          cb,
        )
        expect(cb.onError).toHaveBeenCalledTimes(1)
        expect(cb.onError.mock.calls[0]![0].message).toContain("[SEC-02]")
      }
      expect(mocks.globalFetch).not.toHaveBeenCalled()
    } finally {
      ;(globalThis as { fetch: unknown }).fetch = original
    }
  })

  it("W5-3: SSE 并发槽在整个流读取期间保持占用，并在流结束后释放给排队请求", async () => {
    const endpoint = "https://slot-w5-stream.example.com/v1/chat/completions"
    let callCount = 0
    let streamController!: ReadableStreamDefaultController<Uint8Array>
    let markStreamOpened!: () => void
    const streamOpened = new Promise<void>((r) => {
      markStreamOpened = r
    })
    setupHttpFetch((async () => {
      callCount += 1
      if (callCount === 1) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller
            markStreamOpened()
          },
        })
        return new Response(stream, { status: 200, statusText: "OK" })
      }
      return streamResponse(sseLines(openAiToken("second"), "data: [DONE]"))
    }) as typeof fetch)

    const cfg = llmConfig({ provider: "custom", customEndpoint: endpoint, maxConcurrency: 1 })
    const cb1 = makeCallbacks()
    const cb2 = makeCallbacks()
    const p1 = streamChat(cfg, [{ role: "user", content: "first" }], cb1)
    await streamOpened

    expect(__endpointSlotStateForTest(endpoint).inFlight).toBe(1)
    const p2 = streamChat(cfg, [{ role: "user", content: "second" }], cb2)
    await vi.waitFor(() => {
      expect(__endpointSlotStateForTest(endpoint)).toEqual({ inFlight: 1, waiters: 1 })
    })

    // 第一路 SSE 未结束前，第二路必须仍在排队且保持 inFlight=1
    expect(callCount).toBe(1)

    const encoder = new TextEncoder()
    streamController.enqueue(encoder.encode(sseLines(openAiToken("first"), "data: [DONE]")))
    streamController.close()
    await Promise.all([p1, p2])

    expect(callCount).toBe(2)
    expect(cb1.onToken).toHaveBeenCalledWith("first")
    expect(cb2.onToken).toHaveBeenCalledWith("second")
    expect(__endpointSlotStateForTest(endpoint)).toEqual({ inFlight: 0, waiters: 0 })
  })

  it("W5-3: 429 容量退避睡眠前先释放并发槽，不阻塞退避期间的槽位", async () => {
    const endpoint = "https://slot-w5-retry.example.com/v1/chat/completions"
    vi.useFakeTimers()
    try {
      let attempts = 0
      let mark429!: () => void
      const saw429 = new Promise<void>((r) => {
        mark429 = r
      })
      setupHttpFetch((async () => {
        attempts += 1
        if (attempts === 1) {
          mark429()
          return new Response("rate limit exceeded", { status: 429, statusText: "Too Many Requests" })
        }
        return streamResponse(sseLines(openAiToken("ok"), "data: [DONE]"))
      }) as typeof fetch)

      const cfg = llmConfig({ provider: "custom", customEndpoint: endpoint, maxConcurrency: 1 })
      const cb = makeCallbacks()
      const reqPromise = streamChat(cfg, [{ role: "user", content: "hi" }], cb)

      await saw429
      await vi.advanceTimersByTimeAsync(10)
      expect(attempts).toBe(1)
      expect(__endpointSlotStateForTest(endpoint)).toEqual({ inFlight: 0, waiters: 0 })

      await vi.advanceTimersByTimeAsync(10_000)
      await reqPromise
      expect(attempts).toBe(2)
      expect(cb.onToken).toHaveBeenCalledWith("ok")
      expect(__endpointSlotStateForTest(endpoint)).toEqual({ inFlight: 0, waiters: 0 })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("W7-1 combinedSignal slot cancellation, combineAbortSignals cleanup & cursor-cli metrics", () => {
  it("cursor-cli 代理准备失败通过 onError 且记录失败 telemetry 指标", async () => {
    setMetricsFilePath("/tmp/metrics.jsonl")
    mocks.fsReadFile.mockRejectedValue(new Error("no file"))
    mocks.fsWriteFileAtomic.mockResolvedValue(undefined)
    mocks.ensureCursorProxyRunning.mockRejectedValueOnce(new Error("proxy boot failed"))
    const callbacks = makeCallbacks()

    await streamChat(
      llmConfig({ provider: "cursor-cli", apiKey: "" }),
      [{ role: "user", content: "hi" }],
      callbacks,
    )

    expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "proxy boot failed" }))
    const flushed = await flushMetrics()
    expect(flushed).toBe(1)
    const [, content] = mocks.fsWriteFileAtomic.mock.calls[0] as [string, string]
    expect(content).toContain('"provider":"cursor-cli"')
    expect(content).toContain('"success":false')
  })

  it("combineAbortSignals 回退实现触发时卸载同组信号监听器", () => {
    const origAny = AbortSignal.any
    Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true })
    try {
      const a = new AbortController()
      const b = new AbortController()
      const removeASpy = vi.spyOn(a.signal, "removeEventListener")
      const removeBSpy = vi.spyOn(b.signal, "removeEventListener")
      const combined = combineAbortSignals(a.signal, b.signal)
      expect(combined).toBeDefined()
      a.abort()
      expect(combined!.aborted).toBe(true)
      expect(removeASpy).toHaveBeenCalledWith("abort", expect.any(Function))
      expect(removeBSpy).toHaveBeenCalledWith("abort", expect.any(Function))
    } finally {
      Object.defineProperty(AbortSignal, "any", { value: origAny, configurable: true })
    }
  })

  it("sendRequestWithRetries 使用 combinedSignal 取消排队中的并发槽等待", async () => {
    const endpoint = "https://slot-w7-combined-abort.example.com/v1/chat/completions"
    const releaseHolder = await acquireEndpointSlot(endpoint, 1, undefined, () => new Error("cancelled"))
    const combined = new AbortController()
    const streamIdle = new AbortController()
    setupHttpFetch(vi.fn() as unknown as typeof fetch)

    const attempt = sendRequestWithRetries(
      {
        url: endpoint,
        capacityLimit: 1,
        signal: undefined,
        combinedSignal: combined.signal,
        timeoutFired: () => true,
        streamIdleSignal: streamIdle.signal,
        httpTimeouts: { connectTimeoutMs: 5000, headerTimeoutMs: 5000, streamIdleMs: 5000 },
        slotHandle: { release: null },
        capacityRetryDelaysMs: [],
        networkRetryDelaysMs: [],
        headerTimeoutErrorName: "HeaderTimeoutError",
        isCapacityLimitResponse: () => false,
        combineAbortSignals,
        waitForRetry: async () => false,
        makeRequestCancelledError: () => Object.assign(new Error("cancelled"), { name: "AbortError" }),
        makeNamedError: (name, message) => Object.assign(new Error(message), { name }),
        createUnreachableError: (msg) => new Error(msg),
      },
      { method: "POST" },
    )

    await vi.waitFor(() => {
      expect(__endpointSlotStateForTest(endpoint)).toEqual({ inFlight: 1, waiters: 1 })
    })
    combined.abort()

    await expect(attempt).rejects.toMatchObject({ name: "AbortError" })
    expect(__endpointSlotStateForTest(endpoint)).toEqual({ inFlight: 1, waiters: 0 })
    releaseHolder()
    expect(__endpointSlotStateForTest(endpoint)).toEqual({ inFlight: 0, waiters: 0 })
  })
})

describe("A-16 flushJsonlBuffer RMW serialization", () => {
  it("serializes concurrent flushes to the same JSONL file without losing either batch", async () => {
    let persisted = ""
    let resolveFirstRead!: (val: string) => void
    let readCall = 0
    mocks.fsReadFile.mockImplementation(() => {
      readCall += 1
      if (readCall === 1) {
        return new Promise<string>((resolve) => {
          resolveFirstRead = resolve
        })
      }
      return Promise.resolve(persisted)
    })
    mocks.fsWriteFileAtomic.mockImplementation(async (_p: string, content: string) => {
      persisted = content
    })

    setContinuityMetricsFilePath("/tmp/concurrent-continuity.jsonl")
    collectContinuityMetric({
      execution_ms: 11, critical_count: 0, high_count: 0, warning_count: 0, data_gap_count: 0,
      overrides_hit: 0, short_circuit_hits: 0, engine_error_count: 0, gate: "consistency", timestamp: "t1",
    })
    const first = flushContinuityMetrics()
    await vi.waitFor(() => expect(readCall).toBe(1))

    collectContinuityMetric({
      execution_ms: 22, critical_count: 1, high_count: 0, warning_count: 0, data_gap_count: 0,
      overrides_hit: 0, short_circuit_hits: 0, engine_error_count: 0, gate: "consistency", timestamp: "t2",
    })
    const second = flushContinuityMetrics()
    // 第二个 flush 必须排队等待第一个写盘完成，期间不会提前读盘
    await Promise.resolve()
    expect(readCall).toBe(1)

    resolveFirstRead("")
    expect(await first).toBe(1)
    expect(await second).toBe(1)
    // 第二次串行落盘复用首次活跃行缓存，仅发生 1 次读盘且两批均不丢失
    expect(readCall).toBe(1)
    expect(persisted).toContain('"execution_ms":11')
    expect(persisted).toContain('"execution_ms":22')
  })
})

describe("W11 A-05 browser fallback SSRF / redirect closure", () => {
  it("浏览器回退强制 redirect:'manual' 且拦截跳转到内网地址与 opaqueredirect", async () => {
    const original = globalThis.fetch
    ;(globalThis as { fetch: unknown }).fetch = mocks.globalFetch
    try {
      setupHttpFetch(async () =>
        new Response("client not allowed by CORS policy via tauri-plugin-http", {
          status: 403,
          statusText: "Forbidden",
        }),
      )

      // 1. 302 跳转至内网 127.0.0.1 必须被阻断且只请求一次
      mocks.globalFetch.mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: "https://127.0.0.1/secret" } }),
      )
      const cbRedirect = makeCallbacks()
      await streamChat(llmConfig(), [{ role: "user", content: "hi" }], cbRedirect)
      expect(mocks.globalFetch).toHaveBeenCalledTimes(1)
      expect(mocks.globalFetch.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" })
      expect(cbRedirect.onError.mock.calls[0]?.[0]?.message).toContain("[SEC-02]")

      // 2. opaqueredirect 响应必须 fail-closed 阻断
      mocks.globalFetch.mockReset()
      mocks.globalFetch.mockResolvedValueOnce({ type: "opaqueredirect", status: 0 } as Response)
      const cbOpaque = makeCallbacks()
      await streamChat(llmConfig(), [{ role: "user", content: "hi" }], cbOpaque)
      expect(mocks.globalFetch).toHaveBeenCalledTimes(1)
      expect(cbOpaque.onError.mock.calls[0]?.[0]?.message).toContain("[SEC-02]")
    } finally {
      ;(globalThis as { fetch: unknown }).fetch = original
    }
  })
})

describe("AUD-O07 CLI telemetry, traceRunId propagation, and structured failover logging", () => {
  it("records TTFT, token usage, and traceRunId into LLM metrics for CLI transports", async () => {
    __clearMetricsBufferForTest()
    mocks.streamClaudeCodeCli.mockImplementationOnce(
      async (_c, _m, cb: { onToken: (t: string) => void; onUsage?: (u: { input: number; output: number; cachedInput?: number }) => void; onDone: () => void }) => {
        cb.onToken("hello")
        cb.onUsage?.({ input: 420, output: 88, cachedInput: 120 })
        cb.onDone()
      },
    )
    const cb = makeCallbacks()
    await streamChat(
      { ...llmConfig(), provider: "claude-code", apiKey: "" },
      [{ role: "user", content: "hi" }],
      cb,
      undefined,
      { traceRunId: "trace-cli-77" },
    )
    const buffered = __peekMetricsBufferForTest()
    const last = buffered[buffered.length - 1]
    expect(last?.traceId).toBe("trace-cli-77")
    expect(last?.inputTokens).toBe(420)
    expect(last?.outputTokens).toBe(88)
    expect(last?.cachedInputTokens).toBe(120)
    expect(typeof last?.cache?.firstResponseMs).toBe("number")
  })
})

describe("AUD-M06-core error-branch coverage without bare v8 ignore", () => {
  it("reports timeout when a fetch network error escapes after the 30-min total budget fires", async () => {
    vi.useFakeTimers()
    try {
      const mockFetch = (() =>
        new Promise<Response>((_resolve, reject) => {
          setTimeout(() => reject(Object.assign(new TypeError("Failed to fetch"), { __network: true })), 31 * 60 * 1000)
        })) as typeof fetch
      setupHttpFetch(mockFetch)
      const cb = makeCallbacks()
      const p = streamChat(llmConfig(), [{ role: "user", content: "hi" }], cb)
      await vi.advanceTimersByTimeAsync(31 * 60 * 1000 + 1_000)
      await p
      expect(cb.onDone).not.toHaveBeenCalled()
      expect(cb.onError).toHaveBeenCalledTimes(1)
      expect((cb.onError.mock.calls[0]?.[0] as Error)?.message).toContain("Request timed out after 30 min")
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("DEF-W2-043: HTTP 200 SSE 流内错误帧与全坏 JSON 帧 fail-closed", () => {
  it("OpenAI Chat 流内 {\"error\":{...}} 帧立即触发 onError 且不调用 onDone", async () => {
    const body = sseLines(
      openAiToken("partial"),
      `data: ${JSON.stringify({ error: { message: "Rate limit reached", type: "rate_limit_error", code: "rate_limit_exceeded" } })}`,
      openAiToken("must-not-emit"),
      "data: [DONE]",
    )
    setupHttpFetch(abortAwareFetch(async () => streamResponse(body)))
    const cb = makeCallbacks()
    await streamChat(llmConfig({ provider: "openai" }), [{ role: "user", content: "hi" }], cb)

    expect(cb.onToken.mock.calls.map((c) => c[0])).toEqual(["partial"])
    expect(cb.onDone).not.toHaveBeenCalled()
    expect(cb.onError).toHaveBeenCalledTimes(1)
    expect((cb.onError.mock.calls[0]?.[0] as Error)?.message).toContain("Rate limit reached")
  })

  it("Anthropic 流内 type=error 帧触发 onError 且不调用 onDone", async () => {
    const body = [
      "event: error",
      `data: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })}`,
      "",
    ].join("\n")
    setupHttpFetch(abortAwareFetch(async () => streamResponse(body)))
    const cb = makeCallbacks()
    await streamChat(llmConfig({ provider: "anthropic", model: "claude-sonnet-4-5" }), [{ role: "user", content: "hi" }], cb)

    expect(cb.onDone).not.toHaveBeenCalled()
    expect(cb.onError).toHaveBeenCalledTimes(1)
    expect((cb.onError.mock.calls[0]?.[0] as Error)?.message).toContain("overloaded_error")
  })

  it("OpenAI Responses API response.failed 帧触发 onError 且不调用 onDone", async () => {
    const body = [
      "event: response.failed",
      `data: ${JSON.stringify({ type: "response.failed", response: { status: "failed", error: { code: "server_error", message: "Upstream failed" } } })}`,
      "",
    ].join("\n")
    setupHttpFetch(abortAwareFetch(async () => streamResponse(body)))
    const cb = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "openai", model: "gpt-5", apiMode: "responses" }),
      [{ role: "user", content: "hi" }],
      cb,
    )

    expect(cb.onDone).not.toHaveBeenCalled()
    expect(cb.onError).toHaveBeenCalledTimes(1)
    expect((cb.onError.mock.calls[0]?.[0] as Error)?.message).toContain("Upstream failed")
  })

  it("Gemini 流内 error 帧触发 onError 且不调用 onDone", async () => {
    const body = sseLines(
      `data: ${JSON.stringify({ error: { code: 503, message: "Model overloaded", status: "UNAVAILABLE" } })}`,
    )
    setupHttpFetch(abortAwareFetch(async () => streamResponse(body)))
    const cb = makeCallbacks()
    await streamChat(llmConfig({ provider: "google", model: "gemini-2.5-pro" }), [{ role: "user", content: "hi" }], cb)

    expect(cb.onDone).not.toHaveBeenCalled()
    expect(cb.onError).toHaveBeenCalledTimes(1)
    const msg = (cb.onError.mock.calls[0]?.[0] as Error)?.message ?? ""
    expect(msg).toContain("HTTP 503")
    expect(msg).toContain("Model overloaded")
  })

  it("SSE event: error + 非 JSON 文本载荷触发 onError 且不调用 onDone", async () => {
    const body = "event: error\ndata: upstream gateway timeout\n\n"
    setupHttpFetch(abortAwareFetch(async () => streamResponse(body)))
    const cb = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], cb)

    expect(cb.onDone).not.toHaveBeenCalled()
    expect(cb.onError).toHaveBeenCalledTimes(1)
    expect((cb.onError.mock.calls[0]?.[0] as Error)?.message).toContain("upstream gateway timeout")
  })

  it("所有非空 data: 行均 JSON 解析失败且零输出时触发 onError 而非清洁 onDone", async () => {
    const body = [
      ": heartbeat comment",
      "data: {broken-1",
      "data: {broken-2",
      "data: [DONE]",
      "",
    ].join("\n")
    setupHttpFetch(abortAwareFetch(async () => streamResponse(body)))
    const cb = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], cb)

    expect(cb.onDone).not.toHaveBeenCalled()
    expect(cb.onError).toHaveBeenCalledTimes(1)
    expect((cb.onError.mock.calls[0]?.[0] as Error)?.message).toContain("failed JSON parsing")
  })

  it("正常流夹杂 SSE 注释心跳或单条坏帧时不误报错误", async () => {
    const body = [
      ": keep-alive",
      openAiToken("Hello"),
      "data: {transient-glitch",
      openAiToken(" world"),
      "data: [DONE]",
      "",
    ].join("\n")
    setupHttpFetch(abortAwareFetch(async () => streamResponse(body)))
    const cb = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], cb)

    expect(cb.onToken.mock.calls.map((c) => c[0])).toEqual(["Hello", " world"])
    expect(cb.onError).not.toHaveBeenCalled()
    expect(cb.onDone).toHaveBeenCalledTimes(1)
  })

  it("TC-003：不等待 buildLlmRequestPrefixDescriptor 即可立刻发出 fetch，并在流结束后仍记录完整 prefixFingerprint", async () => {
    __clearMetricsBufferForTest()
    let releasePrefix!: () => void
    const prefixGate = new Promise<void>((resolve) => {
      releasePrefix = resolve
    })
    let prefixResolved = false
    traceFaults.delayPrefix = async () => {
      await prefixGate
      prefixResolved = true
    }

    let fetchObservedPrefixResolved: boolean | null = null
    const body = sseLines(openAiToken("fast"), "data: [DONE]")
    setupHttpFetch(
      abortAwareFetch(async () => {
        fetchObservedPrefixResolved = prefixResolved
        // 在 fetch 启动后再放行后台 prefix hash，模拟慢 SHA-256 与网络并行
        releasePrefix()
        return streamResponse(body)
      }),
    )

    const cb = makeCallbacks()
    try {
      await streamChat(
        llmConfig({ provider: "openai", model: "gpt-4o" }),
        [
          { role: "system", content: "稳定的系统提示词" },
          { role: "user", content: "hi" },
        ],
        cb,
      )
    } finally {
      traceFaults.delayPrefix = null
    }

    expect(fetchObservedPrefixResolved).toBe(false)
    expect(cb.onError).not.toHaveBeenCalled()
    expect(cb.onDone).toHaveBeenCalledTimes(1)
    const metrics = __peekMetricsBufferForTest()
    expect(metrics.length).toBeGreaterThanOrEqual(1)
    const last = metrics[metrics.length - 1]
    expect(last?.cache?.prefixFingerprint).toMatch(/^[a-f0-9]{64}$/)
  })
})

describe("P0-1 缓存命中率零值透传回归（消除 LlmCacheStatsCard 虚高趋近 100%）", () => {
  it("OpenAI 冷未命中（cached_tokens=0）+ 热命中（cached_tokens=800）统计为 1/2 = 50%，不再漏计未命中", async () => {
    const { getLlmRequestTraceSnapshot, __resetRequestTraceCollectorForTest } = await import("./llm-client")
    const { summarizeLlmCacheHits } = await import("./llm-request-trace")
    __resetRequestTraceCollectorForTest()

    let callIdx = 0
    setupHttpFetch((() => {
      callIdx += 1
      const cached = callIdx === 1 ? 0 : 800
      return Promise.resolve(
        streamResponse(sseLines(openAiToken("ok"), openAiUsageWithCache(1000, 20, cached), "data: [DONE]")),
      )
    }) as typeof fetch)

    const messages = [
      { role: "system" as const, content: "稳定系统前缀" },
      { role: "user" as const, content: "正文" },
    ]
    await streamChat(llmConfig(), messages, makeCallbacks() as never)
    await streamChat(llmConfig(), messages, makeCallbacks() as never)

    const snap = getLlmRequestTraceSnapshot()
    expect(snap.requests).toHaveLength(2)
    expect(snap.requests[0].cacheHit).toBe(false)
    expect(snap.requests[0].cacheReadTokens).toBe(0)
    expect(snap.requests[1].cacheHit).toBe(true)
    expect(snap.requests[1].cacheReadTokens).toBe(800)

    const summary = summarizeLlmCacheHits(snap.requests)
    expect(summary.requests).toBe(2)
    expect(summary.hits).toBe(1)
    expect(summary.misses).toBe(1)
    expect(summary.hitRatePct).toBe(50)
  })

  it("Anthropic 冷写（cache_read=0, cache_creation=800）+ 热读（cache_read=800）正确计入 50% 命中率与写入溢价", async () => {
    const { getLlmRequestTraceSnapshot, __resetRequestTraceCollectorForTest } = await import("./llm-client")
    const { summarizeLlmCacheHits } = await import("./llm-request-trace")
    __resetRequestTraceCollectorForTest()

    let callIdx = 0
    setupHttpFetch((() => {
      callIdx += 1
      const startFrame = callIdx === 1
        ? anthropicUsage(200, 0, 0, 800)
        : anthropicUsage(200, 0, 800, 0)
      const deltaFrame = `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "ok" } })}`
      const stopFrame = `data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 15 } })}`
      return Promise.resolve(streamResponse(sseLines(startFrame, deltaFrame, stopFrame)))
    }) as typeof fetch)

    const cfg = llmConfig({ provider: "anthropic", model: "claude-sonnet-4-6" })
    const messages = [
      { role: "system" as const, content: [{ type: "text" as const, text: "稳定系统前缀", cacheControl: true }] },
      { role: "user" as const, content: "正文" },
    ]
    await streamChat(cfg, messages, makeCallbacks() as never)
    await streamChat(cfg, messages, makeCallbacks() as never)

    const snap = getLlmRequestTraceSnapshot()
    expect(snap.requests).toHaveLength(2)
    expect(snap.requests[0].cacheHit).toBe(false)
    expect(snap.requests[0].cacheReadTokens).toBe(0)
    expect(snap.requests[0].cacheWriteTokens).toBe(800)
    expect(snap.requests[1].cacheHit).toBe(true)
    expect(snap.requests[1].cacheReadTokens).toBe(800)

    const summary = summarizeLlmCacheHits(snap.requests)
    expect(summary.requests).toBe(2)
    expect(summary.hits).toBe(1)
    expect(summary.misses).toBe(1)
    expect(summary.hitRatePct).toBe(50)
  })

  it("同流末尾出现 cached_tokens=0 帧时不覆盖先前已捕获的正数缓存命中", async () => {
    const { getLlmRequestTraceSnapshot, __resetRequestTraceCollectorForTest } = await import("./llm-client")
    __resetRequestTraceCollectorForTest()

    setupHttpFetch((() =>
      Promise.resolve(
        streamResponse(
          sseLines(
            openAiToken("ok"),
            openAiUsageWithCache(1000, 10, 600),
            openAiUsageWithCache(1000, 20, 0),
            "data: [DONE]",
          ),
        ),
      )) as typeof fetch)

    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], makeCallbacks() as never)

    const snap = getLlmRequestTraceSnapshot()
    expect(snap.requests).toHaveLength(1)
    expect(snap.requests[0].cacheHit).toBe(true)
    expect(snap.requests[0].cacheReadTokens).toBe(600)
  })

  it("K-01: streamChat 请求级 promptCacheTtl='1h' 覆盖在 5m 默认配置下同步下发 anthropic-beta 头与 ttl:'1h'，且不泄漏 workspaceRole", async () => {
    const captured: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = []
    setupHttpFetch((async (_url: string | URL | Request, init?: RequestInit) => {
      captured.push({
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      })
      return streamResponse(
        sseLines(
          `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "ok" } })}`,
          `data: ${JSON.stringify({ type: "message_stop" })}`,
        ),
      )
    }) as typeof fetch)

    const cfg = llmConfig({ provider: "anthropic", model: "claude-sonnet-4-6", promptCacheTtl: "5m" })
    const messages = [
      { role: "system" as const, content: [{ type: "text" as const, text: "稳定系统前缀", cacheControl: true }] },
      { role: "user" as const, content: [{ type: "text" as const, text: "尾块", cacheControl: true, cacheTtl: "5m" as const }] },
    ]
    await streamChat(cfg, messages, makeCallbacks() as never, undefined, {
      promptCacheTtl: "1h",
      workspaceRole: "main_control",
    })

    expect(captured).toHaveLength(1)
    expect(captured[0]!.headers["anthropic-beta"]).toBe("extended-cache-ttl-2025-04-11")
    expect(JSON.stringify(captured[0]!.body)).not.toContain("workspaceRole")
    expect(captured[0]!.body.system).toEqual([
      { type: "text", text: "稳定系统前缀", cache_control: { type: "ephemeral", ttl: "1h" } },
    ])
    expect((captured[0]!.body.messages as Array<{ content: unknown }>)[0]?.content).toEqual([
      { type: "text", text: "尾块", cache_control: { type: "ephemeral" } },
    ])
  })
})

describe("llm-client: 400 reasoning_effort 自动兼容降级重试 (BUG-15)", () => {
  it("上游报 level \"medium\" not supported, valid levels: high, max → 自动切换 reasoning_effort=high 并流式成功", async () => {
    const sentBodies: Array<Record<string, unknown>> = []
    setupHttpFetch((async (_url: string | URL | Request, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>)
      if (sentBodies.length === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message: `level "medium" not supported, valid levels: high, max`,
              type: "invalid_request_error",
            },
          }),
          { status: 400, statusText: "Bad Request", headers: { "content-type": "application/json" } },
        )
      }
      return streamResponse(sseLines(openAiToken("审稿通过"), "data: [DONE]"))
    }) as typeof fetch)

    const callbacks = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "custom", customEndpoint: "https://relay.example.com/v1", model: "deepseek-v4.1-flash" }),
      [{ role: "user", content: "审查本章" }],
      callbacks,
      undefined,
      { reasoning: { mode: "medium" } },
    )

    expect(sentBodies).toHaveLength(2)
    expect(sentBodies[0]!.reasoning_effort).toBe("medium")
    expect(sentBodies[1]!.reasoning_effort).toBe("high")
    expect(callbacks.onStatus).toHaveBeenCalledWith(expect.stringContaining("已自动调整为「high」重试"))
    expect(callbacks.onToken).toHaveBeenCalledWith("审稿通过")
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
    expect(callbacks.onError).not.toHaveBeenCalled()
  })

  it("上游彻底拒绝 reasoning_effort 且未给合法列表 → 自动剥离字段重试并成功", async () => {
    const sentBodies: Array<Record<string, unknown>> = []
    setupHttpFetch((async (_url: string | URL | Request, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>)
      if (sentBodies.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: "Unsupported parameter: reasoning_effort", type: "invalid_request_error" } }),
          { status: 400, statusText: "Bad Request" },
        )
      }
      return streamResponse(sseLines(openAiToken("降级成功"), "data: [DONE]"))
    }) as typeof fetch)

    const callbacks = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "custom", customEndpoint: "https://relay.example.com/v1", model: "custom-model" }),
      [{ role: "user", content: "审查本章" }],
      callbacks,
      undefined,
      { reasoning: { mode: "low" } },
    )

    expect(sentBodies).toHaveLength(2)
    expect(sentBodies[0]!.reasoning_effort).toBe("low")
    expect(sentBodies[1]).not.toHaveProperty("reasoning_effort")
    expect(callbacks.onStatus).toHaveBeenCalledWith(expect.stringContaining("已自动省略 reasoning_effort 参数重试"))
    expect(callbacks.onToken).toHaveBeenCalledWith("降级成功")
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
    expect(callbacks.onError).not.toHaveBeenCalled()
  })
})

describe("llm-client: BUG-16 思考审稿 utilityRole 预算叠加思考余量", () => {
  it("OpenAI 兼容思考审稿（utilityRole=review + reasoning=high）放宽至 8192，Anthropic 不重复叠加", async () => {
    const captured: Array<Record<string, unknown>> = []
    setupHttpFetch((async (_url: string | URL | Request, init?: RequestInit) => {
      captured.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>)
      return streamResponse(sseLines(openAiToken('{"issues":[]}'), "data: [DONE]"))
    }) as typeof fetch)

    await streamChat(
      llmConfig({ provider: "custom", customEndpoint: "https://relay.example.com/v1", model: "deepseek-v4.1-flash" }),
      [{ role: "user", content: "审查" }],
      makeCallbacks(),
      undefined,
      { utilityRole: "review", reasoning: { mode: "high" } },
    )
    expect(captured[0]!.max_tokens).toBe(12288)
    expect(captured[0]!.reasoning_effort).toBe("high")

    await streamChat(
      llmConfig({ provider: "anthropic", model: "claude-sonnet-4-6" }),
      [{ role: "user", content: "审查" }],
      makeCallbacks(),
      undefined,
      { utilityRole: "review", reasoning: { mode: "high" } },
    )
    // Anthropic 基础 critique=2048 + buildAnthropicRequestBody 内部 8192 budget = 10240（无双重叠加）
    expect(captured[1]!.max_tokens).toBe(2048 + 8192)
  })
})

describe("llm-client: classifyLlmError non-Error & pre-aborted waitForRetry coverage", () => {
  it("非 Error 抛出经 classifyLlmError 归类为 unknown，且重试前 signal 已 abort 时直接中止重试", async () => {
    // 1) 非 Error 原始值抛出 -> 命中 classifyLlmError(err) 的 !(err instanceof Error) 分支
    setupHttpFetch((async () => {
      throw "non-error-string-failure"
    }) as typeof fetch)
    const cb1 = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], cb1)
    expect(cb1.onError).toHaveBeenCalledTimes(1)
    expect(cb1.onError.mock.calls[0]?.[0]?.message).toContain("non-error-string-failure")

    // 2) 可重试网络错误（TypeError: Failed to fetch）发生时外部 signal 已 abort -> waitForRetry 首行 signal.aborted 立即返回 false
    const ac = new AbortController()
    setupHttpFetch((async () => {
      ac.abort()
      throw new TypeError("Failed to fetch")
    }) as typeof fetch)
    const cb2 = makeCallbacks()
    await streamChat(llmConfig(), [{ role: "user", content: "hi" }], cb2, ac.signal)
    expect(cb2.onError).toHaveBeenCalledTimes(1)
    expect(cb2.onError.mock.calls[0]?.[0]?.name).toBe("AbortError")
  })
})

describe("W0-3 / W0-4: 分级终止信号校验、strict schema 粘性会话降级与空 thinking 心跳", () => {
  it("W0-3: 官方 openai 缺失终止信号触发 IncompleteStreamError；custom 兼容网关降级告警并调用 onIncompleteStream", async () => {
    setupHttpFetch((async () => streamResponse(sseLines(openAiToken("半截正文")))) as typeof fetch)
    const officialCb = makeCallbacks()
    await streamChat(llmConfig({ provider: "openai" }), [{ role: "user", content: "hi" }], officialCb)
    expect(officialCb.onDone).not.toHaveBeenCalled()
    expect(officialCb.onError).toHaveBeenCalledTimes(1)
    expect(officialCb.onError.mock.calls[0]?.[0]?.name).toBe("IncompleteStreamError")

    const onIncompleteStream = vi.fn()
    setupHttpFetch((async () => streamResponse(sseLines(openAiToken("兼容网关半截正文")))) as typeof fetch)
    const customCb = { ...makeCallbacks(), onIncompleteStream }
    await streamChat(
      llmConfig({ provider: "custom", customEndpoint: "https://relay.example.com/v1/chat/completions" }),
      [{ role: "user", content: "hi" }],
      customCb,
    )
    expect(customCb.onError).not.toHaveBeenCalled()
    expect(customCb.onStatus).toHaveBeenCalledWith(expect.stringContaining("不完整草稿"))
    expect(onIncompleteStream).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "custom", meaningfulOutputChars: 8 }),
    )
    expect(customCb.onDone).toHaveBeenCalledTimes(1)
  })

  it("W0-4: 400 strict schema 拒绝触发粘性降级重试，且后续同 scope 请求自动剥离 output_config", async () => {
    const capturedBodies: Array<Record<string, unknown>> = []
    let attempt = 0
    setupHttpFetch((async (_url: unknown, init?: RequestInit) => {
      attempt += 1
      capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>)
      if (attempt === 1) {
        return new Response(JSON.stringify({ error: { message: "output_config strict schema not supported" } }), {
          status: 400,
          statusText: "Bad Request",
        })
      }
      return streamResponse(sseLines(openAiToken("降级成功"), "data: [DONE]"))
    }) as typeof fetch)

    const cfg = llmConfig({
      provider: "custom",
      customEndpoint: "https://strict-downgrade-test.example.com/v1/chat/completions",
      model: "compat-strict-v1",
    })
    const strictSchema = {
      type: "object",
      properties: { summary: { type: "string" } },
      required: ["summary"],
      additionalProperties: false,
    }
    const cb1 = makeCallbacks()
    await streamChat(cfg, [{ role: "user", content: "turn1" }], cb1, undefined, {
      jsonSchema: strictSchema,
    })
    expect(cb1.onDone).toHaveBeenCalledTimes(1)
    expect(cb1.onError).not.toHaveBeenCalled()
    expect(capturedBodies).toHaveLength(2)
    expect((capturedBodies[0]?.response_format as { json_schema?: { strict?: boolean } })?.json_schema?.strict).toBe(true)
    expect((capturedBodies[1]?.response_format as { json_schema?: { strict?: boolean } })?.json_schema?.strict).toBe(false)

    // 同一 (provider, customEndpoint, model) 第二次请求应命中粘性会话降级，首包即降级 strict=false（仅 1 次请求）
    const cb2 = makeCallbacks()
    await streamChat(cfg, [{ role: "user", content: "turn2" }], cb2, undefined, {
      jsonSchema: strictSchema,
    })
    expect(cb2.onDone).toHaveBeenCalledTimes(1)
    expect(capturedBodies).toHaveLength(3)
    expect((capturedBodies[2]?.response_format as { json_schema?: { strict?: boolean } })?.json_schema?.strict).toBe(false)
  })

  it("#195.6: trims input-length 400 overflow using token budget instead of char count and reports tokens unit", async () => {
    const capturedUserLengths: number[] = []
    let attempt = 0
    setupHttpFetch((async (_url: unknown, init?: RequestInit) => {
      attempt += 1
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages: Array<{ role: string; content: string }>
      }
      const userMsg = body.messages.find((m) => m.role === "user")
      capturedUserLengths.push((userMsg?.content ?? "").length)
      if (attempt === 1) {
        return new Response("maximum context length is 10000 tokens. However, your messages resulted in 25000 tokens.", {
          status: 400,
          statusText: "Bad Request",
        })
      }
      return streamResponse(sseLines(openAiToken("token-trimmed"), "data: [DONE]"))
    }) as typeof fetch)

    const longEnglish = "word ".repeat(20_000) // 100,000 chars ~= 25,000 tokens
    const cb = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "openai", model: "gpt-4o" }),
      [
        { role: "user", content: longEnglish },
        { role: "user", content: "continue" },
      ],
      cb,
    )
    expect(cb.onDone).toHaveBeenCalledTimes(1)
    expect(capturedUserLengths).toHaveLength(2)
    // 8500 token 预算下英文应保留约 ~33,000 chars（远超旧字符裁剪的 8500 chars）
    expect(capturedUserLengths[1]!).toBeGreaterThan(25_000)
    expect(capturedUserLengths[1]!).toBeLessThan(40_000)

    // 耗尽重试后最终报错文案应使用 tokens 单位
    setupHttpFetch((async () =>
      new Response("input length 25000 exceeds maximum length 10000", {
        status: 400,
        statusText: "Bad Request",
      })) as typeof fetch)
    const errCb = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "openai", model: "gpt-4o" }),
      [
        { role: "user", content: "word ".repeat(20_000) },
        { role: "user", content: "continue" },
      ],
      errCb,
    )
    expect(errCb.onError).toHaveBeenCalledTimes(1)
    const finalMsg = errCb.onError.mock.calls[0]?.[0]?.message ?? ""
    expect(finalMsg).toContain("tokens")
    expect(finalMsg).not.toContain("字符")
  })

  it("#195.2c: streamChat forwards Google model so mandatory-thinking models omit thinkingBudget:0 when reasoning=off", async () => {
    const capturedBodies: Array<Record<string, unknown>> = []
    setupHttpFetch((async (_url: unknown, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>)
      return streamResponse(
        sseLines(
          `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] })}`,
        ),
      )
    }) as typeof fetch)

    const cbPro = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "google", model: "gemini-2.5-pro", reasoning: { mode: "off" } }),
      [{ role: "user", content: "hi" }],
      cbPro,
    )
    expect(cbPro.onDone).toHaveBeenCalledTimes(1)
    expect(capturedBodies[0]?.generationConfig).toBeUndefined()

    const cbFlash = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "google", model: "gemini-2.5-flash", reasoning: { mode: "off" } }),
      [{ role: "user", content: "hi" }],
      cbFlash,
    )
    expect(cbFlash.onDone).toHaveBeenCalledTimes(1)
    expect((capturedBodies[1]?.generationConfig as Record<string, unknown>)?.thinkingConfig).toEqual({
      thinkingBudget: 0,
    })
  })
})

describe("#196.7 & #196.8: 端点健康选路、三态打点与 SafeHttpVaultAuth 零阻断兼容", () => {
  it("记录硬失败(unhealthy)、超时(degraded)与恢复(healthy)，并按 customEndpoint 隔离候选选路", async () => {
    const requestedModels: string[] = []
    let mode: "auth-fail" | "stream-ok" = "auth-fail"
    setupHttpFetch((async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { model?: string }
      requestedModels.push(String(parsed.model ?? ""))
      if (mode === "auth-fail") {
        return new Response("Invalid API key", { status: 401, statusText: "Unauthorized" })
      }
      return streamResponse(sseLines(openAiToken("ok"), "data: [DONE]"))
    }) as typeof fetch)

    const epA = "https://gw-a.example.com/v1"
    const epB = "https://gw-b.example.com/v1"

    // 1) epA 上 model-primary 触发 401 硬失败 → 记为 unhealthy（epB 不受影响）
    const cbFail = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "custom", customEndpoint: epA, model: "model-primary" }),
      [{ role: "user", content: "hi" }],
      cbFail,
    )
    expect(cbFail.onError).toHaveBeenCalledTimes(1)
    expect(defaultModelHealthRegistry.getModelHealthState("custom", "model-primary", Date.now(), epA)).toBe("unhealthy")
    expect(defaultModelHealthRegistry.getModelHealthState("custom", "model-primary", Date.now(), epB)).toBe("healthy")

    // 2) epA 上提供 fallbackModels 时自动跳过 unhealthy 的 model-primary，路由至健康的 model-backup
    mode = "stream-ok"
    const cbRouted = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "custom", customEndpoint: epA, model: "model-primary" }),
      [{ role: "user", content: "hi" }],
      cbRouted,
      undefined,
      { fallbackModels: ["model-backup"] },
    )
    expect(cbRouted.onDone).toHaveBeenCalledTimes(1)
    expect(requestedModels[1]).toBe("model-backup")
    expect(defaultModelHealthRegistry.getModelHealthState("custom", "model-backup", Date.now(), epA)).toBe("healthy")

    // 3) epB 使用相同 model-primary 仍保持首选，且不泄漏 fallbackModels 到 wire payload
    const cbB = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "custom", customEndpoint: epB, model: "model-primary" }),
      [{ role: "user", content: "hi" }],
      cbB,
      undefined,
      { fallbackModels: ["model-backup"] },
    )
    expect(cbB.onDone).toHaveBeenCalledTimes(1)
    expect(requestedModels[2]).toBe("model-primary")

    // 4) 超时标记为 degraded 后，下次成功请求自动恢复为 healthy
    defaultModelHealthRegistry.recordProbeTimeout("custom", "model-backup", Date.now(), epA)
    expect(defaultModelHealthRegistry.getModelHealthState("custom", "model-backup", Date.now(), epA)).toBe("degraded")
    const cbRecover = makeCallbacks()
    await streamChat(
      llmConfig({ provider: "custom", customEndpoint: epA, model: "model-backup" }),
      [{ role: "user", content: "recover" }],
      cbRecover,
    )
    expect(cbRecover.onDone).toHaveBeenCalledTimes(1)
    expect(defaultModelHealthRegistry.getModelHealthState("custom", "model-backup", Date.now(), epA)).toBe("healthy")
  })

  it("vault::llm-key:* 提升为 SafeHttpVaultAuth 句柄，且本地 Ollama 与无 vaultKey custom 端点零阻断兼容", async () => {
    const capturedInits: Array<RequestInit & { vaultAuth?: unknown }> = []
    setupHttpFetch((async (_url: unknown, init?: RequestInit) => {
      capturedInits.push((init ?? {}) as RequestInit & { vaultAuth?: unknown })
      return streamResponse(sseLines(openAiToken("ok"), "data: [DONE]"))
    }) as typeof fetch)

    // 1) 配置 vault::llm-key:* 时：通过 vaultAuth 句柄注权并从明文 headers 剥离 Authorization
    const cbVault = makeCallbacks()
    await streamChat(
      llmConfig({
        provider: "openai",
        model: "gpt-4o",
        apiKey: "vault::llm-key:providerConfigs:openai.apiKey",
      }),
      [{ role: "user", content: "hello vault" }],
      cbVault,
    )
    expect(cbVault.onDone).toHaveBeenCalledTimes(1)
    expect(capturedInits[0]?.vaultAuth).toEqual({
      vaultKey: "llm-key:providerConfigs:openai.apiKey",
      headerName: "Authorization",
      valuePrefix: "Bearer ",
    })
    const vaultHeaders = (capturedInits[0]?.headers ?? {}) as Record<string, string>
    expect(vaultHeaders.Authorization).toBeUndefined()

    // 2) 无 vaultKey 的本地 Ollama 端点：零阻断放行，不附加 vaultAuth
    const cbOllama = makeCallbacks()
    await streamChat(
      llmConfig({
        provider: "ollama",
        ollamaUrl: "http://127.0.0.1:11434",
        model: "qwen3:8b",
        apiKey: "",
      }),
      [{ role: "user", content: "hello ollama" }],
      cbOllama,
    )
    expect(cbOllama.onDone).toHaveBeenCalledTimes(1)
    expect(capturedInits[1]?.vaultAuth).toBeUndefined()

    // 3) 未配置 vaultKey 的 custom 端点（空 apiKey 或明文 key）：零阻断放行，不附加 vaultAuth
    const cbCustomNoKey = makeCallbacks()
    await streamChat(
      llmConfig({
        provider: "custom",
        customEndpoint: "http://127.0.0.1:8080/v1",
        model: "local-llama",
        apiKey: "",
      }),
      [{ role: "user", content: "hello local custom" }],
      cbCustomNoKey,
    )
    expect(cbCustomNoKey.onDone).toHaveBeenCalledTimes(1)
    expect(capturedInits[2]?.vaultAuth).toBeUndefined()
  })
})
