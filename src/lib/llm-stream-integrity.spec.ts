// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it, vi } from "vitest"
import {
  createStreamIntegrityState,
  createTotalTimeoutSignal,
  extractFinishSignalFromParsed,
  finalizeHttpSseStream,
  getAbortSignalOrigin,
  isAbortError,
  isIncompleteStreamError,
  markAbortSignalOrigin,
  readResponseTextBounded,
  recordStreamIntegrityFrame,
} from "./llm-stream-integrity"
import { MAX_RETRY_AFTER_MS, parseRetryAfterMs, readResponseErrorDetail } from "./llm-request-attempt"
import { extractGoogleUsage } from "./llm-providers-google"
import { createAnthropicToolDeltaParser } from "./llm-stream-parsers"

describe("W0-3: llm-stream-integrity & transport hardening", () => {
  it("isAbortError handles DOMException, Error, cross-realm object, and non-abort errors", () => {
    expect(isAbortError(new DOMException("aborted", "AbortError"))).toBe(true)
    const err = new Error("cancelled")
    err.name = "AbortError"
    expect(isAbortError(err)).toBe(true)
    expect(isAbortError({ name: "AbortError" })).toBe(true)
    expect(isAbortError(new Error("network"))).toBe(false)
    expect(isAbortError(null)).toBe(false)
    expect(isAbortError("AbortError")).toBe(false)
  })

  it("tracks AbortSignal origin via WeakMap", () => {
    const controller = new AbortController()
    expect(getAbortSignalOrigin(controller.signal)).toBeUndefined()
    markAbortSignalOrigin(controller.signal, "done")
    expect(getAbortSignalOrigin(controller.signal)).toBe("done")
    markAbortSignalOrigin(controller.signal, "interrupted")
    expect(getAbortSignalOrigin(controller.signal)).toBe("interrupted")
    expect(getAbortSignalOrigin(undefined)).toBeUndefined()
  })

  it("extracts finish signals across OpenAI, Anthropic, Responses, Google, and Ollama", () => {
    expect(extractFinishSignalFromParsed({ choices: [{ finish_reason: "stop" }] })).toEqual({
      sawFinish: true,
      finishReason: "stop",
      schemaEnforcementFailed: false,
    })
    expect(extractFinishSignalFromParsed({ type: "message_stop" })).toEqual({
      sawFinish: true,
      finishReason: null,
      schemaEnforcementFailed: false,
    })
    expect(
      extractFinishSignalFromParsed({ type: "message_delta", delta: { stop_reason: "schema_enforcement_failed" } }),
    ).toEqual({
      sawFinish: true,
      finishReason: "schema_enforcement_failed",
      schemaEnforcementFailed: true,
    })
    expect(
      extractFinishSignalFromParsed({ type: "response.completed", response: { status: "completed" } }),
    ).toEqual({
      sawFinish: true,
      finishReason: "completed",
      schemaEnforcementFailed: false,
    })
    expect(
      extractFinishSignalFromParsed({
        type: "response.incomplete",
        response: { incomplete_details: { reason: "max_output_tokens" } },
      }),
    ).toEqual({
      sawFinish: true,
      finishReason: "max_output_tokens",
      schemaEnforcementFailed: false,
    })
    expect(extractFinishSignalFromParsed({ candidates: [{ finishReason: "STOP" }] })).toEqual({
      sawFinish: true,
      finishReason: "STOP",
      schemaEnforcementFailed: false,
    })
    expect(extractFinishSignalFromParsed({ done: true, done_reason: "stop" })).toEqual({
      sawFinish: true,
      finishReason: "stop",
      schemaEnforcementFailed: false,
    })
    expect(extractFinishSignalFromParsed({ choices: [{ delta: { content: "hi" } }] })).toEqual({
      sawFinish: false,
      finishReason: null,
      schemaEnforcementFailed: false,
    })
  })

  it("enforces tiered finish signal policy (official -> IncompleteStreamError; custom -> warn)", () => {
    const officialState = createStreamIntegrityState()
    recordStreamIntegrityFrame(officialState, { choices: [{ delta: { content: "半截正文" } }] }, 4)
    const onOfficialErr = vi.fn()
    const onOfficialDone = vi.fn()
    finalizeHttpSseStream({
      integrity: officialState,
      provider: "openai",
      validDataFrames: 1,
      sawDoneSentinel: false,
      schemaEnforcementFailed: false,
      contentCharsEmitted: 4,
      reasoningCharsObserved: 0,
      onSchemaEnforcementFailed: vi.fn(),
      onIncompleteWarn: vi.fn(),
      onError: onOfficialErr,
      onDone: onOfficialDone,
    })
    expect(onOfficialDone).not.toHaveBeenCalled()
    expect(onOfficialErr).toHaveBeenCalledTimes(1)
    const err = onOfficialErr.mock.calls[0][0] as Error & { meaningfulOutputChars?: number }
    expect(isIncompleteStreamError(err)).toBe(true)
    expect(err.name).toBe("IncompleteStreamError")
    expect(err.meaningfulOutputChars).toBe(4)

    const customState = createStreamIntegrityState()
    recordStreamIntegrityFrame(customState, { choices: [{ delta: { content: "兼容网关" } }] }, 4)
    const onCustomWarn = vi.fn()
    const onCustomDone = vi.fn()
    finalizeHttpSseStream({
      integrity: customState,
      provider: "custom",
      validDataFrames: 1,
      sawDoneSentinel: false,
      schemaEnforcementFailed: false,
      contentCharsEmitted: 4,
      reasoningCharsObserved: 0,
      onSchemaEnforcementFailed: vi.fn(),
      onIncompleteWarn: onCustomWarn,
      onError: vi.fn(),
      onDone: onCustomDone,
    })
    expect(onCustomWarn).toHaveBeenCalledTimes(1)
    expect(onCustomDone).toHaveBeenCalledTimes(1)
    expect(customState.incompleteStream).toBe(true)

    const doneState = createStreamIntegrityState()
    recordStreamIntegrityFrame(doneState, { choices: [{ delta: { content: "完整" } }] }, 2)
    const onOkDone = vi.fn()
    const onOkErr = vi.fn()
    finalizeHttpSseStream({
      integrity: doneState,
      provider: "openai",
      validDataFrames: 1,
      sawDoneSentinel: true,
      schemaEnforcementFailed: false,
      contentCharsEmitted: 2,
      reasoningCharsObserved: 0,
      onSchemaEnforcementFailed: vi.fn(),
      onIncompleteWarn: vi.fn(),
      onError: onOkErr,
      onDone: onOkDone,
    })
    expect(onOkDone).toHaveBeenCalledTimes(1)
    expect(onOkErr).not.toHaveBeenCalled()
  })

  it("readResponseTextBounded enforces byte cap and timeout on stalled bodies", async () => {
    const bigText = "A".repeat(40_000)
    const capped = await readResponseTextBounded(new Response(bigText, { status: 500 }), {
      maxBytes: 1024,
      timeoutMs: 2_000,
    })
    expect(capped.length).toBe(1024)

    vi.useFakeTimers()
    try {
      const stalledStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("partial-err"))
          // intentionally never closes
        },
      })
      const stalledRes = new Response(stalledStream, { status: 502, statusText: "Bad Gateway" })
      const promise = readResponseErrorDetail(stalledRes, { timeoutMs: 250 })
      await vi.advanceTimersByTimeAsync(300)
      const detail = await promise
      expect(detail).toContain("HTTP 502: Bad Gateway")
      expect(detail).toContain("partial-err")
    } finally {
      vi.useRealTimers()
    }
  })

  it("parseRetryAfterMs prefers valid retry-after-ms and falls back on invalid/negative values", () => {
    expect(parseRetryAfterMs("10", 0, "1500")).toBe(1500)
    expect(parseRetryAfterMs(null, 0, "999999")).toBe(MAX_RETRY_AFTER_MS)
    expect(parseRetryAfterMs("3", 0, "-500")).toBe(3000)
    expect(parseRetryAfterMs("2", 0, "NaN")).toBe(2000)
    expect(parseRetryAfterMs(null, 0, "bad")).toBeNull()
    expect(parseRetryAfterMs(null, 0, null)).toBeNull()
  })

  it("extractGoogleUsage returns null when usageMetadata fields are missing or all zero", () => {
    expect(extractGoogleUsage("", { usageMetadata: {} })).toBeNull()
    expect(
      extractGoogleUsage("", {
        usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 0, cachedContentTokenCount: 0 },
      }),
    ).toBeNull()
    expect(
      extractGoogleUsage("", {
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 0 },
      }),
    ).toEqual({ input: 12, output: 0 })
  })

  it("createAnthropicToolDeltaParser closes open tool_use blocks on max_tokens", () => {
    const parser = createAnthropicToolDeltaParser()
    expect(
      parser("", {
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "toolu_1", name: "save_draft" },
      }),
    ).toEqual([{ index: 1, id: "toolu_1", name: "save_draft", arguments: "" }])
    expect(
      parser("", {
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"title":"ch1' },
      }),
    ).toEqual([{ index: 1, arguments: '{"title":"ch1' }])
    // 截断时未收到 content_block_stop，直接收到 message_delta(max_tokens) → 主动闭合挂起块
    expect(
      parser("", {
        type: "message_delta",
        delta: { stop_reason: "max_tokens" },
      }),
    ).toEqual([{ index: 1, id: "toolu_1", name: "save_draft", arguments: "", truncated: true }])
    // 已闭合后重复触发不再重复发射
    expect(
      parser("", {
        type: "message_delta",
        delta: { stop_reason: "max_tokens" },
      }),
    ).toBeNull()
  })

  it("covers schema_enforcement_failed, reasoning-only, empty-stream, AbortSignal origin sync & fallback body reads", async () => {
    // 1. finalizeHttpSseStream: schema_enforcement_failed + reasoning-only + zero-frame + dual signal done origin
    const onSchema = vi.fn()
    const onErr1 = vi.fn()
    finalizeHttpSseStream({
      integrity: createStreamIntegrityState(),
      provider: "anthropic",
      validDataFrames: 1,
      sawDoneSentinel: false,
      schemaEnforcementFailed: true,
      contentCharsEmitted: 0,
      reasoningCharsObserved: 0,
      onSchemaEnforcementFailed: onSchema,
      onIncompleteWarn: vi.fn(),
      onError: onErr1,
      onDone: vi.fn(),
    })
    expect(onSchema).toHaveBeenCalledTimes(1)
    expect(onErr1.mock.calls[0]?.[0]?.message).toContain("schema_enforcement_failed")

    const onErr2 = vi.fn()
    finalizeHttpSseStream({
      integrity: createStreamIntegrityState(),
      provider: "openai",
      validDataFrames: 1,
      sawDoneSentinel: true,
      schemaEnforcementFailed: false,
      contentCharsEmitted: 0,
      reasoningCharsObserved: 50,
      onSchemaEnforcementFailed: vi.fn(),
      onIncompleteWarn: vi.fn(),
      onError: onErr2,
      onDone: vi.fn(),
    })
    expect(onErr2.mock.calls[0]?.[0]?.message).toContain("只输出了")

    // Zero frames + dual signal marking (signal !== combinedSignal)
    const extCtrl = new AbortController()
    const combCtrl = new AbortController()
    const onDoneZero = vi.fn()
    finalizeHttpSseStream({
      integrity: createStreamIntegrityState(),
      provider: "openai",
      validDataFrames: 0,
      sawDoneSentinel: false,
      schemaEnforcementFailed: false,
      contentCharsEmitted: 0,
      reasoningCharsObserved: 0,
      signal: extCtrl.signal,
      combinedSignal: combCtrl.signal,
      onSchemaEnforcementFailed: vi.fn(),
      onIncompleteWarn: vi.fn(),
      onError: vi.fn(),
      onDone: onDoneZero,
    })
    expect(onDoneZero).toHaveBeenCalledTimes(1)
    expect(getAbortSignalOrigin(extCtrl.signal)).toBe("done")
    expect(getAbortSignalOrigin(combCtrl.signal)).toBe("done")

    // 2. extractFinishSignalFromParsed edge cases + keepalive heartbeat counter
    expect(extractFinishSignalFromParsed(null)).toEqual({ sawFinish: false, finishReason: null, schemaEnforcementFailed: false })
    expect(extractFinishSignalFromParsed([])).toEqual({ sawFinish: false, finishReason: null, schemaEnforcementFailed: false })
    expect(extractFinishSignalFromParsed({ type: "message_delta", delta: {} })).toEqual({ sawFinish: false, finishReason: null, schemaEnforcementFailed: false })
    expect(extractFinishSignalFromParsed({ type: "response.incomplete", response: {} })).toEqual({ sawFinish: true, finishReason: "incomplete", schemaEnforcementFailed: false })
    expect(extractFinishSignalFromParsed({ type: "response.completed", response: {} })).toEqual({ sawFinish: true, finishReason: "completed", schemaEnforcementFailed: false })
    expect(extractFinishSignalFromParsed({ done: true })).toEqual({ sawFinish: true, finishReason: "stop", schemaEnforcementFailed: false })
    const hbState = createStreamIntegrityState()
    recordStreamIntegrityFrame(hbState, { type: "message_delta", delta: { stop_reason: "end_turn" } }, 0, true)
    expect(hbState.keepaliveHeartbeatCount).toBe(1)
    expect(hbState.finishReason).toBe("end_turn")
    expect(isIncompleteStreamError(null)).toBe(false)
    const namedIncomplete = new Error("truncated")
    namedIncomplete.name = "IncompleteStreamError"
    expect(isIncompleteStreamError(namedIncomplete)).toBe(true)

    // 3. readResponseTextBounded: pre-aborted signal, abort mid-stream, fallback without body.getReader, empty chunk
    const preAborted = new AbortController()
    preAborted.abort()
    expect(await readResponseTextBounded(new Response("hello"), { signal: preAborted.signal })).toBe("")

    const midAbort = new AbortController()
    const slowStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(0))
        c.enqueue(new TextEncoder().encode("part"))
      },
    })
    const slowPromise = readResponseTextBounded(new Response(slowStream), { timeoutMs: 5_000, signal: midAbort.signal })
    await new Promise((r) => setTimeout(r, 15))
    midAbort.abort()
    expect(await slowPromise).toContain("part")

    const noBodyRes = { body: null, text: async () => "abcdef" } as unknown as Response
    expect(await readResponseTextBounded(noBodyRes, { maxBytes: 4, timeoutMs: 1000 })).toBe("abcd")
    const shortNoBodyRes = { body: null, text: async () => "ab" } as unknown as Response
    expect(await readResponseTextBounded(shortNoBodyRes, { maxBytes: 10, timeoutMs: 1000 })).toBe("ab")

    // 4. createTotalTimeoutSignal with active & pre-aborted signal + cleanup
    const s1 = new AbortController()
    const guard1 = createTotalTimeoutSignal(s1.signal, 50_000)
    expect(guard1.isTimeoutFired()).toBe(false)
    s1.abort()
    expect(guard1.combinedSignal?.aborted).toBe(true)
    guard1.cleanup()

    const s2 = new AbortController()
    s2.abort()
    const guard2 = createTotalTimeoutSignal(s2.signal, 50_000)
    expect(guard2.combinedSignal?.aborted).toBe(true)
    guard2.cleanup()

    // 5. readResponseTextBounded: 非法正整数参数回退、cancel/releaseLock 异常处理、fallback 超时与读取拒绝
    const flakyReader = {
      read: vi.fn().mockResolvedValueOnce({ done: false, value: new TextEncoder().encode("12345678") }),
      cancel: vi.fn().mockRejectedValueOnce(new Error("cancel fail")),
      releaseLock: vi.fn().mockImplementationOnce(() => {
        throw new Error("release fail")
      }),
    }
    const flakyRes = { body: { getReader: () => flakyReader } } as unknown as Response
    expect(await readResponseTextBounded(flakyRes, { maxBytes: 4, timeoutMs: -1 })).toBe("1234")
    expect(flakyReader.cancel).toHaveBeenCalledTimes(1)
    expect(flakyReader.releaseLock).toHaveBeenCalledTimes(1)

    // maxBytes 无效回退默认上限
    const tinyRes = new Response("ok")
    expect(await readResponseTextBounded(tinyRes, { maxBytes: 0, timeoutMs: 0 })).toBe("ok")

    // fallback body=null 超时与 abort
    vi.useFakeTimers()
    try {
      const neverRes = {
        body: null,
        text: () => new Promise<string>(() => {}),
      } as unknown as Response
      const pTimeout = readResponseTextBounded(neverRes, { timeoutMs: 100 })
      await vi.advanceTimersByTimeAsync(150)
      expect(await pTimeout).toBe("")
    } finally {
      vi.useRealTimers()
    }

    const abortCtrl = new AbortController()
    const abortFallbackRes = {
      body: null,
      text: () => new Promise<string>(() => {}),
    } as unknown as Response
    const pAbort = readResponseTextBounded(abortFallbackRes, { timeoutMs: 5_000, signal: abortCtrl.signal })
    abortCtrl.abort()
    expect(await pAbort).toBe("")

    const rejectFallbackRes = {
      body: null,
      text: () => Promise.reject(new Error("read boom")),
    } as unknown as Response
    await expect(readResponseTextBounded(rejectFallbackRes, { timeoutMs: 1_000 })).rejects.toThrow("read boom")

    // 6. 覆盖更多分支：isAbortError code=20、未知 typed event / 空 candidates、schemaEnforcementFailed frame、provider=""、totalTimeout 期满、已 abort signal
    expect(isAbortError({ code: 20 })).toBe(false)
    expect(extractFinishSignalFromParsed({ choices: [{ finish_reason: "schema_enforcement_failed" }] })).toEqual({
      sawFinish: true,
      finishReason: "schema_enforcement_failed",
      schemaEnforcementFailed: true,
    })
    expect(extractFinishSignalFromParsed({ type: "ping" })).toEqual({
      sawFinish: false,
      finishReason: null,
      schemaEnforcementFailed: false,
    })
    expect(extractFinishSignalFromParsed({ type: "message_delta" })).toEqual({
      sawFinish: false,
      finishReason: null,
      schemaEnforcementFailed: false,
    })
    expect(extractFinishSignalFromParsed({ candidates: [{}] })).toEqual({
      sawFinish: false,
      finishReason: null,
      schemaEnforcementFailed: false,
    })
    const schemaState = createStreamIntegrityState()
    recordStreamIntegrityFrame(schemaState, { choices: [{ finish_reason: "schema_enforcement_failed" }] }, 0)
    expect(schemaState.schemaEnforcementFailed).toBe(true)

    const emptyProviderState = createStreamIntegrityState()
    recordStreamIntegrityFrame(emptyProviderState, { choices: [{ delta: { content: "x" } }] }, 1)
    const onEmptyProvWarn = vi.fn()
    const abortedExt = new AbortController()
    abortedExt.abort()
    finalizeHttpSseStream({
      integrity: emptyProviderState,
      provider: "",
      validDataFrames: 1,
      sawDoneSentinel: false,
      schemaEnforcementFailed: false,
      contentCharsEmitted: 1,
      reasoningCharsObserved: 0,
      signal: abortedExt.signal,
      combinedSignal: abortedExt.signal,
      onSchemaEnforcementFailed: vi.fn(),
      onIncompleteWarn: onEmptyProvWarn,
      onError: vi.fn(),
      onDone: vi.fn(),
    })
    expect(onEmptyProvWarn).toHaveBeenCalledTimes(1)
    expect(getAbortSignalOrigin(abortedExt.signal)).toBeUndefined()

    // sawDoneSentinel=true 且已先收到 finish_reason 时保留原 finishReason
    const preFinishState = createStreamIntegrityState()
    recordStreamIntegrityFrame(preFinishState, { choices: [{ finish_reason: "length" }] }, 1)
    finalizeHttpSseStream({
      integrity: preFinishState,
      provider: "openai",
      validDataFrames: 1,
      sawDoneSentinel: true,
      schemaEnforcementFailed: false,
      contentCharsEmitted: 1,
      reasoningCharsObserved: 0,
      onSchemaEnforcementFailed: vi.fn(),
      onIncompleteWarn: vi.fn(),
      onError: vi.fn(),
      onDone: vi.fn(),
    })
    expect(preFinishState.finishReason).toBe("length")

    // createTotalTimeoutSignal 超时期满触发 timeoutFired=true（无外部 signal）
    vi.useFakeTimers()
    try {
      const guardTimeout = createTotalTimeoutSignal(undefined, 100)
      expect(guardTimeout.isTimeoutFired()).toBe(false)
      await vi.advanceTimersByTimeAsync(150)
      expect(guardTimeout.isTimeoutFired()).toBe(true)
      expect(guardTimeout.combinedSignal?.aborted).toBe(true)
      guardTimeout.cleanup()
    } finally {
      vi.useRealTimers()
    }
  })
})
