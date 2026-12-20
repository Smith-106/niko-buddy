// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup } from "@testing-library/react"
import { fireEvent, render, screen } from "@/test-helpers/component-test-utils"
import {
  acquireEndpointSlot,
  getEndpointSlotDiagnostics,
} from "./llm-endpoint-slot"
import {
  MAX_RETRY_AFTER_MS,
  computeJitteredBackoffMs,
  parseRetryAfterMs,
  sendRequestWithRetries,
  type SendRequestAttemptDeps,
} from "./llm-request-attempt"
import {
  NETWORK_OFFLINE_ERROR_NAME,
  isLocalLoopbackUrl,
  isNetworkOffline,
  isNetworkOnline,
  subscribeNetworkStatus,
} from "./network-status"
import {
  __clearMetricsBufferForTest,
  collectLLMMetric,
  flushMetrics,
  setMetricsFilePath,
} from "./llm-metrics"
import { NetworkStatusBanner } from "@/components/layout/network-status-banner"
import * as tauriFetch from "./tauri-fetch"

function setNavigatorOnline(value: boolean): void {
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    get: () => value,
  })
}

function makeDeps(overrides: Partial<SendRequestAttemptDeps> = {}): SendRequestAttemptDeps {
  const idleCtrl = new AbortController()
  return {
    url: "https://api.example.com/v1/chat/completions",
    timeoutFired: () => false,
    streamIdleSignal: idleCtrl.signal,
    httpTimeouts: { connectTimeoutMs: 5_000, headerTimeoutMs: 5_000, streamIdleMs: 30_000 },
    slotHandle: { release: null },
    capacityRetryDelaysMs: [4_000, 8_000],
    networkRetryDelaysMs: [1_000, 2_000],
    headerTimeoutErrorName: "HeaderTimeoutError",
    isCapacityLimitResponse: (status) => status === 429 || status === 503,
    combineAbortSignals: (...signals) => signals.find(Boolean),
    waitForRetry: vi.fn().mockResolvedValue(true),
    makeRequestCancelledError: () => new Error("cancelled"),
    makeNamedError: (name, message) => {
      const err = new Error(message)
      err.name = name
      return err
    },
    createUnreachableError: (message) => new Error(message),
    ...overrides,
  }
}

describe("Wave 5 D7.1 — Retry-After, jitter & endpoint slot diagnostics", () => {
  it("parses Retry-After seconds, HTTP-date, clamping and rejects invalid values", () => {
    expect(parseRetryAfterMs("3")).toBe(3_000)
    expect(parseRetryAfterMs("0")).toBe(0)
    expect(parseRetryAfterMs("999")).toBe(MAX_RETRY_AFTER_MS)
    const now = Date.UTC(2026, 11, 18, 12, 0, 0)
    const futureDate = new Date(now + 12_000).toUTCString()
    expect(parseRetryAfterMs(futureDate, now)).toBe(12_000)
    const pastDate = new Date(now - 5_000).toUTCString()
    expect(parseRetryAfterMs(pastDate, now)).toBe(0)
    expect(parseRetryAfterMs("")).toBeNull()
    expect(parseRetryAfterMs("not-a-date")).toBeNull()
    expect(parseRetryAfterMs(null)).toBeNull()
  })

  it("computes equal-jitter backoff strictly within [0.5 * base, base]", () => {
    expect(computeJitteredBackoffMs(4_000, () => 0)).toBe(2_000)
    expect(computeJitteredBackoffMs(4_000, () => 0.5)).toBe(3_000)
    expect(computeJitteredBackoffMs(4_000, () => 1)).toBe(4_000)
    expect(computeJitteredBackoffMs(0)).toBe(0)
    expect(computeJitteredBackoffMs(-100)).toBe(0)
  })

  it("tracks peak queued depth & aborted waiters in endpoint slot diagnostics", async () => {
    const endpoint = "https://diag-slot.example.com/v1"
    const release1 = await acquireEndpointSlot(endpoint, 1, undefined, () => new Error("aborted"))
    const abortCtrl = new AbortController()
    const waiter2 = acquireEndpointSlot(endpoint, 1, abortCtrl.signal, () => new Error("aborted"))
    const waiter3 = acquireEndpointSlot(endpoint, 1, undefined, () => new Error("aborted"))

    const midSnap = getEndpointSlotDiagnostics()
    const midEntry = midSnap.endpoints.find((e) => e.endpoint === endpoint)
    expect(midEntry?.inFlight).toBe(1)
    expect(midEntry?.queued).toBe(2)
    expect(midEntry?.peakQueued).toBeGreaterThanOrEqual(2)

    abortCtrl.abort()
    await expect(waiter2).rejects.toThrow("aborted")
    release1()
    const release3 = await waiter3
    release3()

    const endSnap = getEndpointSlotDiagnostics()
    expect(endSnap.totalAborted).toBeGreaterThanOrEqual(1)
    const endEntry = endSnap.endpoints.find((e) => e.endpoint === endpoint)
    expect(endEntry?.inFlight).toBe(0)
    expect(endEntry?.queued).toBe(0)
  })

  it("honors HTTP Retry-After header on 429 before falling back to jittered backoff", async () => {
    const waitForRetry = vi.fn().mockResolvedValue(true)
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("rate limited", { status: 429, headers: { "Retry-After": "7" } }),
      )
      .mockResolvedValueOnce(new Response("ok", { status: 200 }))
    vi.spyOn(tauriFetch, "getHttpFetch").mockResolvedValue(fetchMock)

    const res = await sendRequestWithRetries(makeDeps({ waitForRetry }), { method: "POST" })
    expect(res.status).toBe(200)
    expect(waitForRetry).toHaveBeenCalledTimes(1)
    expect(waitForRetry.mock.calls[0]?.[0]).toBe(7_000)
  })
})

describe("Wave 5 D7.3 — Offline short-circuit & NetworkStatusBanner", () => {
  beforeEach(() => {
    setNavigatorOnline(true)
  })

  afterEach(() => {
    cleanup()
    setNavigatorOnline(true)
    vi.restoreAllMocks()
  })

  it("identifies loopback URLs so local Ollama stays available offline", () => {
    expect(isLocalLoopbackUrl("http://127.0.0.1:11434/api/chat")).toBe(true)
    expect(isLocalLoopbackUrl("http://localhost:11434/v1/chat/completions")).toBe(true)
    expect(isLocalLoopbackUrl("http://[::1]:8080/v1")).toBe(true)
    expect(isLocalLoopbackUrl("https://api.openai.com/v1/chat/completions")).toBe(false)
    expect(isLocalLoopbackUrl("not a url")).toBe(false)
    expect(isLocalLoopbackUrl("   ")).toBe(false)

    // Fallback catch when URL.canParse is absent
    const savedCanParse = URL.canParse
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    ;(URL as unknown as { canParse?: unknown }).canParse = undefined
    try {
      expect(isLocalLoopbackUrl("://bad-url")).toBe(false)
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      ;(URL as unknown as { canParse?: unknown }).canParse = savedCanParse
      warnSpy.mockRestore()
    }

    // subscribeNetworkStatus no-op unsubscribe when addEventListener is absent
    const savedAdd = window.addEventListener
    ;(window as unknown as { addEventListener?: unknown }).addEventListener = undefined
    try {
      const noopUnsub = subscribeNetworkStatus(() => {})
      expect(() => noopUnsub()).not.toThrow()
    } finally {
      ;(window as unknown as { addEventListener?: unknown }).addEventListener = savedAdd
    }
  })

  it("short-circuits remote endpoints immediately when offline without hitting fetch", async () => {
    setNavigatorOnline(false)
    expect(isNetworkOffline()).toBe(true)
    expect(isNetworkOnline()).toBe(false)
    const fetchSpy = vi.spyOn(tauriFetch, "getHttpFetch")

    await expect(
      sendRequestWithRetries(makeDeps(), { method: "POST" }),
    ).rejects.toMatchObject({ name: NETWORK_OFFLINE_ERROR_NAME })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("does NOT short-circuit localhost Ollama when browser reports offline", async () => {
    setNavigatorOnline(false)
    const fetchMock = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }))
    vi.spyOn(tauriFetch, "getHttpFetch").mockResolvedValue(fetchMock)

    const res = await sendRequestWithRetries(
      makeDeps({ url: "http://127.0.0.1:11434/api/chat" }),
      { method: "POST" },
    )
    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("renders accessible offline banner when offline and allows dismissing", () => {
    const events: boolean[] = []
    const unsub = subscribeNetworkStatus((online) => events.push(online))
    window.dispatchEvent(new Event("offline"))
    window.dispatchEvent(new Event("online"))
    unsub()
    expect(events).toEqual([false, true])

    setNavigatorOnline(false)
    render(<NetworkStatusBanner />)
    const banner = screen.getByTestId("network-offline-banner")
    expect(banner).toHaveAttribute("role", "status")
    fireEvent.click(screen.getByTestId("network-offline-banner-dismiss"))
    expect(screen.queryByTestId("network-offline-banner")).toBeNull()

    // Reconnecting online resets dismissed state, so subsequent offline re-displays banner
    act(() => {
      setNavigatorOnline(true)
      window.dispatchEvent(new Event("online"))
    })
    act(() => {
      setNavigatorOnline(false)
      window.dispatchEvent(new Event("offline"))
    })
    expect(screen.getByTestId("network-offline-banner")).toBeTruthy()
  })
})

describe("Wave 5 D7.4 — O(k) appendFile fast path for LLM metrics JSONL", () => {
  beforeEach(() => {
    setMetricsFilePath("")
    __clearMetricsBufferForTest()
  })

  afterEach(() => {
    vi.doUnmock("@/commands/fs")
    vi.restoreAllMocks()
  })

  it("uses appendFile on subsequent flushes below rotation threshold instead of rewriting whole file", async () => {
    const readFileMock = vi.fn().mockRejectedValue(new Error("ENOENT"))
    const writeFileAtomicMock = vi.fn().mockResolvedValue(undefined)
    const appendFileMock = vi.fn().mockResolvedValue(undefined)
    vi.doMock("@/commands/fs", () => ({
      readFile: readFileMock,
      writeFileAtomic: writeFileAtomicMock,
      appendFile: appendFileMock,
      createDirectory: vi.fn().mockResolvedValue(undefined),
      listDirectory: vi.fn().mockResolvedValue([]),
      deleteFile: vi.fn().mockResolvedValue(undefined),
    }))

    setMetricsFilePath("/project/.novel/metrics.jsonl")
    collectLLMMetric({
      ts: "2026-12-18T00:00:00.000Z",
      model: "claude-sonnet",
      provider: "anthropic",
      durationMs: 120,
      success: true,
    })
    expect(await flushMetrics()).toBe(1)
    expect(writeFileAtomicMock).toHaveBeenCalledTimes(1)
    expect(appendFileMock).not.toHaveBeenCalled()

    // Second flush: active file is cached and below threshold -> O(k) appendFile fast path
    collectLLMMetric({
      ts: "2026-12-18T00:00:01.000Z",
      model: "claude-sonnet",
      provider: "anthropic",
      durationMs: 95,
      success: true,
    })
    expect(await flushMetrics()).toBe(1)
    expect(writeFileAtomicMock).toHaveBeenCalledTimes(1)
    expect(appendFileMock).toHaveBeenCalledTimes(1)
    expect(appendFileMock.mock.calls[0]?.[0]).toBe("/project/.novel/metrics.jsonl")
    expect(String(appendFileMock.mock.calls[0]?.[1])).toContain('"durationMs":95')
  })
})
