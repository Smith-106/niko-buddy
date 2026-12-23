import { describe, expect, it, vi } from "vitest"
import {
  consumeSseStreamLine,
  createAnthropicToolDeltaParser,
  createResponsesToolDeltaParser,
  createSseStreamTracker,
  extractAnthropicUsage,
  extractOpenAiUsage,
  extractResponsesUsage,
  extractSseErrorEvent,
  getSseStreamEndError,
  parseAnthropicThinkingDelta,
  parseOpenAiLine,
  parseOpenAiToolDelta,
  parseSseDataPayload,
} from "./llm-stream-parsers"
import { extractGoogleSseError } from "./llm-providers-google"

/**
 * Anthropic 扩展思考块解析。
 *
 * 这块此前零覆盖。它是「开 thinking + 用工具 → 400」这个边界的唯一数据入口：
 * 拿不到 signature 就没法在下一轮回放，拿错了会把整轮请求打挂。
 */
describe("parseAnthropicThinkingDelta", () => {
  const sse = (obj: unknown) => `data: ${JSON.stringify(obj)}`

  it("content_block_start 的 thinking 块产生 block_start", () => {
    expect(
      parseAnthropicThinkingDelta(
        sse({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
      ),
    ).toEqual([{ kind: "block_start", index: 0, block: { type: "thinking", thinking: "" } }])
  })

  it("content_block_start 的 redacted_thinking 块带上 data", () => {
    expect(
      parseAnthropicThinkingDelta(
        sse({ type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "ENCRYPTED" } }),
      ),
    ).toEqual([{ kind: "block_start", index: 1, block: { type: "redacted_thinking", data: "ENCRYPTED" } }])
  })

  it("thinking_delta 产生 text 增量", () => {
    expect(
      parseAnthropicThinkingDelta(
        sse({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "先看设定" } }),
      ),
    ).toEqual([{ kind: "text", index: 0, text: "先看设定" }])
  })

  it("signature_delta 产生 signature 增量（回放凭证）", () => {
    expect(
      parseAnthropicThinkingDelta(
        sse({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "EqQBCkYI" } }),
      ),
    ).toEqual([{ kind: "signature", index: 0, signature: "EqQBCkYI" }])
  })

  it("工具块与文本块的 start 不产生思考增量", () => {
    expect(
      parseAnthropicThinkingDelta(
        sse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "read" } }),
      ),
    ).toBeNull()
    expect(
      parseAnthropicThinkingDelta(
        sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      ),
    ).toBeNull()
  })

  it("input_json_delta 与 text_delta 不误判成思考增量", () => {
    expect(
      parseAnthropicThinkingDelta(
        sse({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{" } }),
      ),
    ).toBeNull()
    expect(
      parseAnthropicThinkingDelta(
        sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "正文" } }),
      ),
    ).toBeNull()
  })

  it("非 data: 行与坏 JSON 都返回 null 而不抛", () => {
    expect(parseAnthropicThinkingDelta("event: ping")).toBeNull()
    expect(parseAnthropicThinkingDelta("data: {not json")).toBeNull()
    expect(parseAnthropicThinkingDelta("")).toBeNull()
  })

  it("message_start / message_delta 不产生思考增量", () => {
    expect(
      parseAnthropicThinkingDelta(sse({ type: "message_start", message: { usage: { input_tokens: 1 } } })),
    ).toBeNull()
    expect(parseAnthropicThinkingDelta(sse({ type: "message_delta", usage: { output_tokens: 5 } }))).toBeNull()
  })
})

describe("responses 工具增量解析的坏 JSON 兜底", () => {
  it("data: 后是非法 JSON → 返回 null 而不抛", () => {
    const parse = createResponsesToolDeltaParser()
    expect(parse("data: {oops")).toBeNull()
    expect(parse("data: [DONE]")).toBeNull()
  })
})

describe("TASK-002: extractOpenAiUsage / extractResponsesUsage 缓存字段回退", () => {
  const sse = (obj: unknown) => `data: ${JSON.stringify(obj)}`

  it("支持 prompt_tokens_details.cached_tokens", () => {
    expect(
      extractOpenAiUsage(
        sse({ usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 700 } } }),
      ),
    ).toEqual({ input: 1000, output: 50, cachedInput: 700 })
  })

  it("支持 input_tokens_details.cached_tokens 兼容网关字段", () => {
    expect(
      extractOpenAiUsage(
        sse({ usage: { prompt_tokens: 900, completion_tokens: 40, input_tokens_details: { cached_tokens: 600 } } }),
      ),
    ).toEqual({ input: 900, output: 40, cachedInput: 600 })
  })

  it("支持 DeepSeek prompt_cache_hit_tokens（含 prompt_tokens 缺省时由 hit+miss 兜底）", () => {
    expect(
      extractOpenAiUsage(
        sse({
          usage: {
            prompt_tokens: 1200,
            completion_tokens: 80,
            prompt_cache_hit_tokens: 1024,
            prompt_cache_miss_tokens: 176,
          },
        }),
      ),
    ).toEqual({ input: 1200, output: 80, cachedInput: 1024 })

    expect(
      extractOpenAiUsage(
        sse({
          usage: {
            output_tokens: 30,
            prompt_cache_hit_tokens: 512,
            prompt_cache_miss_tokens: 128,
          },
        }),
      ),
    ).toEqual({ input: 640, output: 30, cachedInput: 512 })
  })

  it("prompt_tokens_details.cached_tokens 为 0 时可回退正数 prompt_cache_hit_tokens；全 0 显式透出 cachedInput=0；均缺失才省略", () => {
    expect(
      extractOpenAiUsage(
        sse({
          usage: {
            prompt_tokens: 500,
            completion_tokens: 10,
            prompt_tokens_details: { cached_tokens: 0 },
            prompt_cache_hit_tokens: 256,
          },
        }),
      ),
    ).toEqual({ input: 500, output: 10, cachedInput: 256 })

    expect(
      extractOpenAiUsage(
        sse({
          usage: {
            prompt_tokens: 500,
            completion_tokens: 10,
            prompt_tokens_details: { cached_tokens: 0 },
            prompt_cache_hit_tokens: 0,
          },
        }),
      ),
    ).toEqual({ input: 500, output: 10, cachedInput: 0 })

    expect(
      extractOpenAiUsage(
        sse({
          usage: {
            prompt_tokens: 500,
            completion_tokens: 10,
          },
        }),
      ),
    ).toEqual({ input: 500, output: 10 })
  })

  it("extractAnthropicUsage 在冷写或 cache_read=0 时透出 cachedInput=0，完全无缓存字段时才省略", () => {
    expect(
      extractAnthropicUsage(
        sse({
          type: "message_start",
          message: {
            usage: {
              input_tokens: 120,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 800,
            },
          },
        }),
      ),
    ).toEqual({ input: 920, output: 0, cachedInput: 0, cacheWriteInput: 800 })

    expect(
      extractAnthropicUsage(
        sse({
          type: "message_start",
          message: {
            usage: {
              input_tokens: 120,
              cache_creation_input_tokens: 500,
            },
          },
        }),
      ),
    ).toEqual({ input: 620, output: 0, cachedInput: 0, cacheWriteInput: 500 })

    expect(
      extractAnthropicUsage(
        sse({
          type: "message_start",
          message: {
            usage: {
              input_tokens: 120,
            },
          },
        }),
      ),
    ).toEqual({ input: 120, output: 0 })
  })

  it("extractResponsesUsage 也支持 prompt_cache_hit_tokens 兜底", () => {
    expect(
      extractResponsesUsage(
        sse({
          type: "response.completed",
          response: { usage: { input_tokens: 800, output_tokens: 20, prompt_cache_hit_tokens: 500 } },
        }),
      ),
    ).toEqual({ input: 800, output: 20, cachedInput: 500 })
  })

  it("AUD-P10: parseSseDataPayload + preParsed avoids redundant JSON.parse across downstream parsers", () => {
    const rawLine = sse({
      choices: [{ delta: { content: "hi", tool_calls: [{ index: 0, id: "t1", function: { name: "ping", arguments: "{}" } }] } }],
      usage: { prompt_tokens: 12, completion_tokens: 3 },
    })
    const parseSpy = vi.spyOn(JSON, "parse")
    try {
      const parsed = parseSseDataPayload(rawLine)
      expect(parsed.ok).toBe(true)
      const value = parsed.ok ? parsed.value : undefined
      expect(parseOpenAiLine(rawLine, value)).toBe("hi")
      expect(extractOpenAiUsage(rawLine, value)).toEqual({ input: 12, output: 3 })
      expect(parseOpenAiToolDelta(rawLine, value)).toEqual([{ index: 0, id: "t1", name: "ping", arguments: "{}" }])
      expect(parseSpy).toHaveBeenCalledTimes(1)
    } finally {
      parseSpy.mockRestore()
    }
  })
})

describe("DEF-W2-043: SSE 流内错误帧识别与坏 JSON 计数", () => {
  it("识别 Anthropic / OpenAI / Responses / Gemini 与 event: error 错误帧", () => {
    expect(
      extractSseErrorEvent({
        type: "error",
        error: { type: "overloaded_error", message: "Overloaded" },
      }),
    ).toBe("SSE stream error (overloaded_error): Overloaded")

    expect(
      extractSseErrorEvent({
        error: { message: "Rate limit reached", type: "rate_limit_error", code: "rate_limit_exceeded" },
      }),
    ).toBe("SSE stream error (rate_limit_exceeded, rate_limit_error): Rate limit reached")

    expect(
      extractSseErrorEvent({
        type: "response.failed",
        response: { status: "failed", error: { code: "server_error", message: "Upstream failed" } },
      }),
    ).toBe("SSE stream error (response.failed, server_error): Upstream failed")

    expect(
      extractSseErrorEvent({
        error: { code: 503, message: "Model overloaded", status: "UNAVAILABLE" },
      }),
    ).toBe("SSE stream error (HTTP 503, UNAVAILABLE): Model overloaded")

    expect(
      extractGoogleSseError(
        `data: ${JSON.stringify([{ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exceeded" } }])}`,
      ),
    ).toBe("SSE stream error (HTTP 429, RESOURCE_EXHAUSTED): Quota exceeded")

    expect(extractSseErrorEvent({ detail: "upstream gateway busy" }, "error")).toBe(
      "SSE stream error (error): upstream gateway busy",
    )
  })

  it("正常数据帧与 error: null 不误判为流内错误", () => {
    expect(extractSseErrorEvent({ choices: [{ delta: { content: "ok" } }], error: null })).toBeNull()
    expect(extractSseErrorEvent({ type: "response.completed", response: { status: "completed", error: null } })).toBeNull()
    expect(extractSseErrorEvent({ type: "ping" })).toBeNull()
    expect(extractSseErrorEvent({ candidates: [{ content: { parts: [{ text: "hi" }] } }] })).toBeNull()
  })

  it("追踪 event: 边界、heartbeat 注释、非 JSON error 帧与全坏 JSON 终止判定", () => {
    const tracker = createSseStreamTracker()
    expect(consumeSseStreamLine(tracker, ": heartbeat")).toEqual({ kind: "ignore" })
    expect(consumeSseStreamLine(tracker, "event: error")).toEqual({ kind: "ignore" })
    // 空行重置 event:，确保后续正常帧不被误伤
    expect(consumeSseStreamLine(tracker, "")).toEqual({ kind: "ignore" })
    expect(consumeSseStreamLine(tracker, `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}`)).toEqual({
      kind: "data",
      value: { choices: [{ delta: { content: "hi" } }] },
    })
    // 已有有效输出时，单个坏 JSON 帧不会触发流终止报错
    expect(consumeSseStreamLine(tracker, "data: {corrupt").kind).toBe("bad_json")
    expect(getSseStreamEndError(tracker, true)).toBeNull()

    // 显式 event: error 下的非 JSON data 行必须立刻报错
    const errTracker = createSseStreamTracker()
    consumeSseStreamLine(errTracker, "event: error")
    expect(consumeSseStreamLine(errTracker, "data: gateway overloaded")).toEqual({
      kind: "stream_error",
      message: "SSE stream error (error): gateway overloaded",
    })

    // 全部非空 data: 行解析失败且零有效输出 -> 触发解析错误
    const corruptTracker = createSseStreamTracker()
    consumeSseStreamLine(corruptTracker, ": keep-alive")
    consumeSseStreamLine(corruptTracker, "data: {broken1")
    consumeSseStreamLine(corruptTracker, "data: {broken2")
    consumeSseStreamLine(corruptTracker, "data: [DONE]")
    const endErr = getSseStreamEndError(corruptTracker, false)
    expect(endErr).toBeInstanceOf(Error)
    expect(endErr?.message).toContain("all 2 data frame(s) failed JSON parsing")
  })

  it("createAnthropicToolDeltaParser 覆盖 content_block_stop 闭合、缺省 index/id 与无效帧", () => {
    const parser = createAnthropicToolDeltaParser()
    expect(parser("data: {broken")).toBeNull()
    // 缺省 index 与 id 的 tool_use
    expect(
      parser("", {
        type: "content_block_start",
        content_block: { type: "tool_use", name: "check_canon" },
      }),
    ).toEqual([{ index: 0, name: "check_canon", arguments: "" }])
    // 收到 content_block_stop 后应清除挂起块，后续 max_tokens 不再误补 truncated
    expect(parser("", { type: "content_block_stop", index: 0 })).toBeNull()
    expect(parser("", { type: "message_delta", delta: { stop_reason: "max_tokens" } })).toBeNull()

    // 另一块无 id 挂起并直接遇 max_tokens → 闭合且不附带 undefined id
    expect(
      parser("", {
        type: "content_block_start",
        content_block: { type: "tool_use", name: "save_note" },
      }),
    ).toEqual([{ index: 0, name: "save_note", arguments: "" }])
    expect(parser("", { type: "message_delta", delta: { stop_reason: "max_tokens" } })).toEqual([
      { index: 0, name: "save_note", arguments: "", truncated: true },
    ])
  })
})
