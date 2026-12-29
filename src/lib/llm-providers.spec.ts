import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import fc from "fast-check"
import {
  DEFAULT_KEEPALIVE_COOLDOWN_MS,
  defaultModelHealthRegistry,
  resetModelHealthRegistry,
} from "./llm-resilience"
import { normalizeStandardJsonSchema } from "./llm-schema-adapter"
import {
  getCustomCompatibleHeaders,
  resolvePromptCacheStrategy,
  promptCacheTraceLabel,
  getProviderConfig,
  withCustomOriginHeader,
  buildAnthropicUrl,
  parseGoogleLine,
  extractGoogleUsage,
} from "./llm-providers"
import { registerPromptCacheStrategyLookup } from "./llm-providers-shared"
import { defaultRegistry } from "./llm/provider-registry"
import { buildResponsesBody } from "./llm-providers-openai"
import { buildGoogleBody } from "./llm-providers-google"
import { logger } from "@/lib/utils"
import type { LlmConfig, ReasoningMode } from "@/stores/wiki-store"

function customConfig(overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    provider: "custom",
    apiKey: "sk-test",
    model: "gpt-5.4",
    ollamaUrl: "http://localhost:11434",
    customEndpoint: "https://example.test/v1",
    maxContextSize: 204800,
    apiMode: "chat_completions",
    reasoning: { mode: "auto" },
    ...overrides,
  }
}

function requestBody(config: LlmConfig): Record<string, unknown> {
  return getProviderConfig(config).buildBody([
    { role: "user", content: "请回答。" },
  ]) as Record<string, unknown>
}

describe("llm provider reasoning options", () => {
  it("sends reasoning_effort for explicit custom OpenAI-compatible reasoning mode", () => {
    const body = requestBody(customConfig({ reasoning: { mode: "high" } }))

    expect(body.reasoning_effort).toBe("high")
  })

  it("enables Qwen3 thinking when explicit reasoning is enabled", () => {
    const body = requestBody(customConfig({
      model: "qwen3-235b-a22b",
      reasoning: { mode: "high" },
    }))

    expect(body.chat_template_kwargs).toEqual({ enable_thinking: true })
    expect(body.reasoning_effort).toBe("high")
  })

  it("keeps Qwen3 thinking disabled when reasoning is off", () => {
    const body = requestBody(customConfig({
      model: "qwen3-235b-a22b",
      reasoning: { mode: "off" },
    }))

    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false })
    expect(body).not.toHaveProperty("reasoning_effort")
  })

  it.each<ReasoningMode>(["max", "custom"])("maps Responses API %s reasoning to high effort", (mode) => {
    const body = requestBody(customConfig({
      apiMode: "responses",
      customEndpoint: "https://example.test/v1",
      reasoning: mode === "custom" ? { mode, budgetTokens: 12000 } : { mode },
    }))

    expect(body.reasoning).toEqual({ effort: "high" })
  })
})

describe("custom provider headers", () => {
  it("clears Origin for remote custom gateways", () => {
    expect(getCustomCompatibleHeaders("sk-test", "https://example.test/v1/chat/completions")).toMatchObject({
      Authorization: "Bearer sk-test",
      Origin: "",
    })
  })

  it("keeps localhost Origin only for local endpoints", () => {
    expect(getCustomCompatibleHeaders("", "http://localhost:11434/v1/chat/completions")).toMatchObject({
      Origin: "http://localhost",
    })
  })

  it("preserves existing auth headers when clearing Origin", () => {
    expect(withCustomOriginHeader({ "x-api-key": "sk-test" }, "https://example.test/v1/messages")).toEqual({
      "x-api-key": "sk-test",
      Origin: "",
    })
  })

  it("clears Origin for actual custom OpenAI-compatible chat requests", () => {
    expect(getProviderConfig(customConfig()).headers).toMatchObject({
      Authorization: "Bearer sk-test",
      Origin: "",
    })
  })

  it("clears Origin for actual custom Responses API requests", () => {
    expect(getProviderConfig(customConfig({ apiMode: "responses" })).headers).toMatchObject({
      Authorization: "Bearer sk-test",
      Origin: "",
    })
  })

  it("clears Origin for actual custom Anthropic-compatible requests", () => {
    expect(getProviderConfig(customConfig({ apiMode: "anthropic_messages" })).headers).toMatchObject({
      "x-api-key": "sk-test",
      Origin: "",
    })
  })
})

describe("prompt caching cache_control breakpoints", () => {
  const cachedMessage = [{
    role: "user" as const,
    content: [
      { type: "text" as const, text: "STABLE_PREFIX", cacheControl: true },
      { type: "text" as const, text: "STAGE_SPECIFIC" },
    ],
  }]

  it("emits Anthropic cache_control on the flagged prefix block and leaves the rest plain", () => {
    const body = getProviderConfig(customConfig({ apiMode: "anthropic_messages" }))
      .buildBody(cachedMessage) as Record<string, unknown>
    const messages = body.messages as Array<{ role: string; content: unknown }>

    expect(messages[0].content).toEqual([
      { type: "text", text: "STABLE_PREFIX", cache_control: { type: "ephemeral" } },
      { type: "text", text: "STAGE_SPECIFIC" },
    ])
  })

  it("collapses the same blocks to a byte-identical string for OpenAI-compatible wires (cache marker ignored)", () => {
    const body = getProviderConfig(customConfig({ apiMode: "chat_completions" }))
      .buildBody(cachedMessage) as Record<string, unknown>
    const messages = body.messages as Array<{ role: string; content: unknown }>

    // OpenAI/DeepSeek 走自动前缀缓存：纯文本块折叠回与原字符串逐字节一致的内容。
    expect(messages[0].content).toBe("STABLE_PREFIXSTAGE_SPECIFIC")
  })

  it("keeps the legacy string-collapse path when no block is flagged for caching", () => {
    const plainBlocks = [{
      role: "user" as const,
      content: [
        { type: "text" as const, text: "A" },
        { type: "text" as const, text: "B" },
      ],
    }]
    const body = getProviderConfig(customConfig({ apiMode: "anthropic_messages" }))
      .buildBody(plainBlocks) as Record<string, unknown>
    const messages = body.messages as Array<{ role: string; content: unknown }>

    expect(messages[0].content).toBe("AB")
  })
})

// ISS-20260719-002: token usage extraction — the option-A short-circuit
// decision data channel. Each provider surfaces usage in different SSE event
// types; extractUsage must return the counts from those specific events and
// null for the common no-usage line (the streamChat loop probes every line).
describe("ISS-20260719-002 extractUsage token data channel", () => {
  it("anthropic: extracts input from message_start, output from message_delta", () => {
    const cfg = getProviderConfig({ ...customConfig(), provider: "anthropic", apiKey: "sk-anthropic" })
    const start = cfg.extractUsage!(
      `data: {"type":"message_start","message":{"usage":{"input_tokens":1200,"cache_read_input_tokens":800}}}`,
    ) as { input: number; output: number; cachedInput?: number }
    // 2026-10-29：缓存明细不再丢弃——input 仍是总量，cachedInput 单独保留
    expect(start).toEqual({ input: 2000, output: 0, cachedInput: 800 })

    const delta = cfg.extractUsage!(
      `data: {"type":"message_delta","usage":{"output_tokens":450}}`,
    ) as { input: number; output: number }
    expect(delta).toEqual({ input: 0, output: 450 })
  })

  it("anthropic: returns null for content_block_delta (the common streaming line)", () => {
    const cfg = getProviderConfig({ ...customConfig(), provider: "anthropic", apiKey: "sk-anthropic" })
    expect(cfg.extractUsage!(`data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}`)).toBeNull()
    expect(cfg.extractUsage!(`not a data line`)).toBeNull()
  })

  it("openai: extracts usage from the final chunk (prompt/completion_tokens)", () => {
    const cfg = getProviderConfig({ ...customConfig(), provider: "openai", apiKey: "sk-openai" })
    const usage = cfg.extractUsage!(
      `data: {"choices":[],"usage":{"prompt_tokens":300,"completion_tokens":150,"total_tokens":450}}`,
    )
    expect(usage).toEqual({ input: 300, output: 150 })
  })

  it("openai: returns null for delta chunks and [DONE]", () => {
    const cfg = getProviderConfig({ ...customConfig(), provider: "openai", apiKey: "sk-openai" })
    expect(cfg.extractUsage!(`data: {"choices":[{"delta":{"content":"hi"}}]}`)).toBeNull()
    expect(cfg.extractUsage!(`data: [DONE]`)).toBeNull()
  })

  it("google: extracts usageMetadata (thoughts folded into output)", () => {
    const cfg = getProviderConfig({ ...customConfig(), provider: "google", apiKey: "sk-google" })
    const usage = cfg.extractUsage!(
      `data: {"candidates":[],"usageMetadata":{"promptTokenCount":500,"candidatesTokenCount":200,"thoughtsTokenCount":80}}`,
    )
    expect(usage).toEqual({ input: 500, output: 280 })
  })

  it("custom responses: extracts from response.completed event", () => {
    const cfg = getProviderConfig(customConfig({ apiMode: "responses" }))
    const usage = cfg.extractUsage!(
      `data: {"type":"response.completed","response":{"usage":{"input_tokens":700,"output_tokens":220}}}`,
    )
    expect(usage).toEqual({ input: 700, output: 220 })
  })

  it("custom chat_completions: routes to openai usage extractor", () => {
    const cfg = getProviderConfig(customConfig({ apiMode: "chat_completions" }))
    const usage = cfg.extractUsage!(
      `data: {"choices":[],"usage":{"prompt_tokens":42,"completion_tokens":17}}`,
    )
    expect(usage).toEqual({ input: 42, output: 17 })
  })

  it("best-effort: malformed JSON returns null, never throws", () => {
    const cfg = getProviderConfig({ ...customConfig(), provider: "anthropic", apiKey: "sk-anthropic" })
    expect(() => cfg.extractUsage!(`data: {broken`)).not.toThrow()
    expect(cfg.extractUsage!(`data: {broken`)).toBeNull()
  })
})

// ── L3 全口径 100% 覆盖补齐：线路解析 / 端构造 / 适配器 / provider 全分支 ────────

describe("line parsers: openai / responses / anthropic / google", () => {
  const openai = getProviderConfig({ ...customConfig(), provider: "openai", apiKey: "sk-openai" })
  const responses = getProviderConfig(customConfig({ apiMode: "responses" }))
  const anthropic = getProviderConfig({ ...customConfig(), provider: "anthropic", apiKey: "sk-anthropic" })
  getProviderConfig({ ...customConfig(), provider: "google", apiKey: "sk-google" })

  it("openai: delta content, no-content, non-data, [DONE], malformed", () => {
    expect(openai.parseStream(`data: {"choices":[{"delta":{"content":"hi"}}]}`)).toBe("hi")
    expect(openai.parseStream(`data: {"choices":[{"delta":{}}]}`)).toBeNull()
    expect(openai.parseStream(`not a data line`)).toBeNull()
    expect(openai.parseStream(`data: [DONE]`)).toBeNull()
    expect(openai.parseStream(`data: {broken`)).toBeNull()
    expect(openai.extractUsage!(`data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":1}}`)).toEqual({ input: 3, output: 1 })
    expect(openai.extractUsage!(`data: {"choices":[],"usage":{"completion_tokens":1}}`)).toEqual({ input: 0, output: 1 })
    expect(openai.extractUsage!(`data: {"choices":[],"usage":{"prompt_tokens":2}}`)).toEqual({ input: 2, output: 0 })
    expect(openai.extractUsage!(`data: {"choices":[]}`)).toBeNull()
    expect(openai.extractUsage!(`raw line`)).toBeNull()
    expect(openai.extractUsage!(`data: {broken`)).toBeNull()
  })

  it("responses: output_text.delta, other types, usage completion event", () => {
    expect(responses.parseStream(`data: {"type":"response.output_text.delta","delta":"hi"}`)).toBe("hi")
    expect(responses.parseStream(`data: {"type":"response.output_text.delta"}`)).toBeNull()
    expect(responses.parseStream(`data: {"type":"response.output_text.done","text":"hi"}`)).toBeNull()
    expect(responses.parseStream(`data: [DONE]`)).toBeNull()
    expect(responses.parseStream(`data: {broken`)).toBeNull()
    expect(responses.parseStream(`raw line`)).toBeNull()
    expect(responses.extractUsage!(`data: {"type":"response.completed","response":{"usage":{"input_tokens":7,"output_tokens":2}}}`)).toEqual({ input: 7, output: 2 })
    expect(responses.extractUsage!(`data: {"type":"response.completed","response":{"usage":{"output_tokens":2}}}`)).toEqual({ input: 0, output: 2 })
    expect(responses.extractUsage!(`data: {"type":"response.completed","response":{"usage":{"input_tokens":7}}}`)).toEqual({ input: 7, output: 0 })
    expect(responses.extractUsage!(`data: {"type":"response.output_text.delta","delta":"x"}`)).toBeNull()
    expect(responses.extractUsage!(`data: {broken`)).toBeNull()
    expect(responses.extractUsage!(`raw line`)).toBeNull()
  })

  it("anthropic: text_delta, non-text event, usage start/delta, malformed", () => {
    expect(anthropic.parseStream(`data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}`)).toBe("hi")
    expect(anthropic.parseStream(`data: {"type":"content_block_delta","delta":{"type":"text_delta"}}`)).toBeNull()
    expect(anthropic.parseStream(`data: {"type":"content_block_start","index":0}`)).toBeNull()
    expect(anthropic.parseStream(`not a data line`)).toBeNull()
    expect(anthropic.parseStream(`data: {broken`)).toBeNull()
    expect(anthropic.extractUsage!(
      `data: {"type":"message_start","message":{"usage":{"input_tokens":1,"cache_read_input_tokens":2,"cache_creation_input_tokens":3,"output_tokens":4}}}`,
    )).toEqual({ input: 6, output: 4, cachedInput: 2, cacheWriteInput: 3 })
    expect(anthropic.extractUsage!(`data: {"type":"message_start","message":{"usage":{"output_tokens":4}}}`)).toEqual({ input: 0, output: 4 })
    expect(anthropic.extractUsage!(`data: {"type":"message_delta","usage":{"input_tokens":0,"output_tokens":9}}`)).toEqual({ input: 0, output: 9 })
    expect(anthropic.extractUsage!(`data: {"type":"message_delta","usage":{"input_tokens":0}}`)).toEqual({ input: 0, output: 0 })
    expect(anthropic.extractUsage!(`data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}`)).toBeNull()
    expect(anthropic.extractUsage!(`data: {broken`)).toBeNull()
  })

  it("google: exported line/usage extractors", () => {
    expect(parseGoogleLine(`data: {"candidates":[{"content":{"parts":[{"text":"hi"},{"text":" there"}]}}]}`)).toBe("hi there")
    expect(parseGoogleLine(`data: {"candidates":[{"content":{"parts":[{"text":"skip","thought":true},{"text":"keep"}]}}]}`)).toBe("keep")
    expect(parseGoogleLine(`data: {"candidates":[{"content":{"parts":[{"text":""},{"text":"x"}]}}]}`)).toBe("x")
    expect(parseGoogleLine(`data: {"candidates":[{"content":{"parts":[{"thought":true}]}}]}`)).toBeNull()
    expect(parseGoogleLine(`data: {"candidates":[{"content":{}}]}`)).toBeNull()
    expect(parseGoogleLine(`data: {broken`)).toBeNull()
    expect(parseGoogleLine(`raw`)).toBeNull()

    expect(extractGoogleUsage(`data: {"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2,"thoughtsTokenCount":1}}`)).toEqual({ input: 5, output: 3 })
    expect(extractGoogleUsage(`data: {"usageMetadata":{"promptTokenCount":5}}`)).toEqual({ input: 5, output: 0 })
    expect(extractGoogleUsage(`data: {"usageMetadata":{"thoughtsTokenCount":1}}`)).toEqual({ input: 0, output: 1 })
    expect(extractGoogleUsage(`data: {"candidates":[]}`)).toBeNull()
    expect(extractGoogleUsage(`data: {broken`)).toBeNull()
    expect(extractGoogleUsage(`raw`)).toBeNull()
  })
})

describe("content translation helpers", () => {
  it("toOpenAiContent: string, all-text collapse, mixed image blocks", () => {
    const cfg = getProviderConfig(customConfig())
    const stringBody = cfg.buildBody([{ role: "user", content: "plain" }]) as { messages: Array<{ content: unknown }> }
    expect(stringBody.messages[0]!.content).toBe("plain")

    const allText = cfg.buildBody([{ role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }]) as { messages: Array<{ content: unknown }> }
    expect(allText.messages[0]!.content).toBe("ab")

    const mixed = cfg.buildBody([{ role: "user", content: [{ type: "text", text: "a" }, { type: "image", mediaType: "image/png", dataBase64: "QQ==" }] }]) as { messages: Array<{ content: Array<{ type: string }> }> }
    expect(mixed.messages[0]!.content).toEqual([
      { type: "text", text: "a" },
      { type: "image_url", image_url: { url: "data:image/png;base64,QQ==" } },
    ])
  })

  it("toResponsesContent: string, input_text, input_image", () => {
    const cfg = getProviderConfig(customConfig({ apiMode: "responses" }))
    const body = cfg.buildBody([{ role: "user", content: [{ type: "text", text: "a" }, { type: "image", mediaType: "image/jpeg", dataBase64: "Yg==" }] }]) as { input: Array<{ content: unknown }> }
    expect(body.input[0]!.content).toEqual([
      { type: "input_text", text: "a" },
      { type: "input_image", image_url: "data:image/jpeg;base64,Yg==" },
    ])
    const str = cfg.buildBody([{ role: "user", content: "plain" }]) as { input: Array<{ content: unknown }> }
    expect(str.input[0]!.content).toBe("plain")
  })

  it("buildResponsesBody omits unsupported stop, preserves sampling on non-strict models, and strips sampling on strict reasoning models", () => {
    const nonStrictCfg = getProviderConfig(
      customConfig({ apiMode: "responses", model: "gpt-4o", reasoning: { mode: "high" } }),
    )
    const body = nonStrictCfg.buildBody([{ role: "user", content: "hi" }], {
      temperature: 0.3,
      top_p: 0.9,
      max_tokens: 1200,
      stop: "END",
    }) as Record<string, unknown>
    expect(body.temperature).toBe(0.3)
    expect(body.top_p).toBe(0.9)
    expect(body.max_output_tokens).toBe(1200)
    expect(body.stop).toBeUndefined()
    expect(body.reasoning).toEqual({ effort: "high" })
    // reasoning from config alone (no override)
    const body2 = nonStrictCfg.buildBody([{ role: "user", content: "hi" }]) as Record<string, unknown>
    expect(body2.reasoning).toEqual({ effort: "high" })

    // 严格推理模型（gpt-5* / o1 / o3 / o4）必须剥离 temperature / top_p / stop，避免 /v1/responses 400
    for (const strictModel of ["gpt-5.4", "o1", "o3-mini", "o4-mini"]) {
      const strictBody = buildResponsesBody(
        customConfig({ apiMode: "responses", model: strictModel, reasoning: { mode: "high" } }),
        [{ role: "user", content: "hi" }],
        { temperature: 0.3, top_p: 0.9, max_tokens: 1200, stop: "END" },
      )
      expect(strictBody.temperature).toBeUndefined()
      expect(strictBody.top_p).toBeUndefined()
      expect(strictBody.stop).toBeUndefined()
      expect(strictBody.max_output_tokens).toBe(1200)
      expect(strictBody.reasoning).toEqual({ effort: "high" })
    }
  })

  it("toAnthropicContent: string, cache_control blocks, image source", () => {
    const cfg = getProviderConfig({ ...customConfig(), provider: "anthropic", apiKey: "sk-anthropic" })
    const body = cfg.buildBody([{
      role: "user",
      content: [
        { type: "text", text: "stable", cacheControl: true },
        { type: "text", text: "rest" },
        { type: "image", mediaType: "image/png", dataBase64: "QQ==" },
      ],
    }]) as { messages: Array<{ content: unknown }> }
    expect(body.messages[0]!.content).toEqual([
      { type: "text", text: "stable", cache_control: { type: "ephemeral" } },
      { type: "text", text: "rest" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "QQ==" } },
    ])
  })

  it("toGoogleParts: text + inline_data", () => {
    const cfg = getProviderConfig({ ...customConfig(), provider: "google", apiKey: "sk-google" })
    const body = cfg.buildBody([{ role: "user", content: [{ type: "text", text: "a" }, { type: "image", mediaType: "image/png", dataBase64: "QQ==" }] }]) as { contents: Array<{ parts: unknown }> }
    expect(body.contents[0]!.parts).toEqual([
      { text: "a" },
      { inline_data: { mime_type: "image/png", data: "QQ==" } },
    ])
  })
})

describe("anthropic url + headers", () => {
  it("buildAnthropicUrl handles /v1/messages, /v1, and bare bases", () => {
    expect(buildAnthropicUrl("https://api.anthropic.com/v1/messages")).toBe("https://api.anthropic.com/v1/messages")
    expect(buildAnthropicUrl("https://api.anthropic.com/v1")).toBe("https://api.anthropic.com/v1/messages")
    expect(buildAnthropicUrl("https://api.anthropic.com")).toBe("https://api.anthropic.com/v1/messages")
    expect(buildAnthropicUrl("https://api.anthropic.com/")).toBe("https://api.anthropic.com/v1/messages")
  })

  it("uses Bearer auth for bearer-only gateways, x-api-key otherwise", () => {
    const bearer = getProviderConfig({ ...customConfig({ apiMode: "anthropic_messages", customEndpoint: "https://api.minimax.io/anthropic" }), apiKey: "mm" }).headers
    expect(bearer.Authorization).toBe("Bearer mm")
    expect(bearer["x-api-key"]).toBeUndefined()

    const minimaxi = getProviderConfig({ ...customConfig({ apiMode: "anthropic_messages", customEndpoint: "https://api.minimaxi.com/anthropic/v1" }), apiKey: "mm2" }).headers
    expect(minimaxi.Authorization).toBe("Bearer mm2")

    const dashscope = getProviderConfig({ ...customConfig({ apiMode: "anthropic_messages", customEndpoint: "https://coding.dashscope.aliyuncs.com/apps/anthropic" }), apiKey: "ds" }).headers
    expect(dashscope.Authorization).toBe("Bearer ds")

    const plain = getProviderConfig({ ...customConfig({ apiMode: "anthropic_messages" }), apiKey: "sk-anthropic" }).headers
    expect(plain["x-api-key"]).toBe("sk-anthropic")
    expect(plain["anthropic-version"]).toBe("2023-06-01")
    expect(plain["anthropic-dangerous-direct-browser-access"]).toBe("true")
  })
})

describe("openai-compatible body adapters", () => {
  function buildFor(model: string, cfg: Partial<LlmConfig> = {}): Record<string, unknown> {
    return getProviderConfig(customConfig({ model, ...cfg })).buildBody([
      { role: "user", content: "hello" },
    ]) as Record<string, unknown>
  }

  it("deepseek: disables/enables thinking and maps effort", () => {
    expect(buildFor("deepseek-chat", { reasoning: { mode: "off" } }).thinking).toEqual({ type: "disabled" })
    expect(buildFor("deepseek-chat", { reasoning: { mode: "low" } })).toMatchObject({
      thinking: { type: "enabled" },
      reasoning_effort: "low",
    })
    const auto = buildFor("deepseek-chat", { reasoning: { mode: "auto" } })
    expect(auto.thinking).toBeUndefined()
    expect(auto.reasoning_effort).toBeUndefined()
    // endpoint-based detection
    const endpointDeepseek = getProviderConfig(customConfig({ model: "v3", customEndpoint: "https://api.deepseek.com/v1" })).buildBody([{ role: "user", content: "x" }], { reasoning: { mode: "off" } }) as Record<string, unknown>
    expect(endpointDeepseek.thinking).toEqual({ type: "disabled" })
  })

  it("muse-spark: 总是下发 thinking（不发字段上游必 502）", () => {
    // 实测 https://cpa.nikoniko.tech/v1：muse-spark 的请求里没有 thinking 字段
    // 时上游直接 502 upstream_service_error，所以 auto/off 都必须显式 disabled。
    const auto = buildFor("muse-spark-1.3-contributor", { reasoning: { mode: "auto" } })
    expect(auto.thinking).toEqual({ type: "disabled" })

    const off = buildFor("muse-spark-1.3-contributor", { reasoning: { mode: "off" } })
    expect(off.thinking).toEqual({ type: "disabled" })

    // auto 归到 disabled 是为了保住历史 L9 口径（reasoning off），
    // 不能悄悄变成 enabled——那会让新旧基线不可比。
    expect(auto).not.toHaveProperty("reasoning_effort")
  })

  it("muse-spark: 显式开启时才 enabled 并带 effort", () => {
    expect(buildFor("muse-spark-1.3-contributor", { reasoning: { mode: "high" } })).toMatchObject({
      thinking: { type: "enabled" },
      reasoning_effort: "high",
    })
  })

  it("muse-spark 判定不会误伤其它模型", () => {
    // deepseek 的 auto 仍然不发 thinking（它的上游不需要这个字段）
    const deepseekAuto = buildFor("deepseek-chat", { reasoning: { mode: "auto" } })
    expect(deepseekAuto.thinking).toBeUndefined()
    // 普通自定义模型也不该被塞 thinking
    const plain = buildFor("some-other-model", { reasoning: { mode: "auto" } })
    expect(plain.thinking).toBeUndefined()
  })

  it("deepseek: enables thinking but skips effort when the mode maps to null", () => {
    // A mode outside the low/medium/high/max/custom set makes
    // reasoningEffort return null, so `if (effort)` takes its false path:
    // thinking is enabled but no reasoning_effort is attached.
    const body = buildFor("deepseek-chat", { reasoning: { mode: "minimal" as never } })
    expect(body.thinking).toEqual({ type: "enabled" })
    expect(body).not.toHaveProperty("reasoning_effort")
  })

  it("qwen3: enable_thinking flag only", () => {
    expect(buildFor("qwen3-235b", { reasoning: { mode: "off" } }).chat_template_kwargs).toEqual({ enable_thinking: false })
    expect(buildFor("qwen_3-8b", { reasoning: { mode: "high" } }).chat_template_kwargs).toEqual({ enable_thinking: true })
    expect(buildFor("qwen2.5-72b", { reasoning: { mode: "high" } }).chat_template_kwargs).toBeUndefined()
    expect(buildFor("qwen3-235b", { reasoning: { mode: "auto" } }).chat_template_kwargs).toBeUndefined()
  })

  it("glm: top-level enable_thinking flag only", () => {
    expect(buildFor("glm-5.3-flash", { reasoning: { mode: "off" } }).enable_thinking).toBe(false)
    expect(buildFor("GLM-5.2", { reasoning: { mode: "off" } }).enable_thinking).toBe(false)
    expect(buildFor("zai-org/GLM-4.5V", { reasoning: { mode: "high" } }).enable_thinking).toBe(true)
    expect(buildFor("glm-5.3-flash", { reasoning: { mode: "auto" } }).enable_thinking).toBeUndefined()
    expect(buildFor("glm-5.3-flash", { reasoning: { mode: "off" } }).chat_template_kwargs).toBeUndefined()
    expect(buildFor("gemma-4-31b", { reasoning: { mode: "off" } }).enable_thinking).toBeUndefined()
    const withCap = (model: string, max_tokens: number) =>
      getProviderConfig(customConfig({ model })).buildBody([{ role: "user", content: "x" }], { max_tokens }) as Record<string, unknown>
    expect(withCap("GLM-5.2", 2000).max_tokens).toBe(6000)
    expect(withCap("glm-5.3-flash", 2000).max_tokens).toBe(6000)
    expect(withCap("GLM-5.2", 8000).max_tokens).toBe(8000)
    expect(withCap("gemma-4-31b", 2000).max_tokens).toBe(2000)
  })

  it("effort is only attached for openai/azure/custom providers", () => {
    expect(buildFor("llama3", { reasoning: { mode: "high" } }).reasoning_effort).toBe("high")
    const ollama = getProviderConfig({ ...customConfig(), provider: "ollama", ollamaUrl: "http://localhost:11434", reasoning: { mode: "high" } }).buildBody([{ role: "user", content: "x" }]) as Record<string, unknown>
    expect(ollama.reasoning_effort).toBeUndefined()
  })

  it("strict completion models: gpt-5 / o-series rewrite the body", () => {
    // azure + gpt5 family
    const azureGpt5 = getProviderConfig(customConfig({ provider: "azure", azureModelFamily: "gpt5", model: "gpt-5.4", customEndpoint: "https://r.openai.azure.com" })).buildBody([{ role: "user", content: "x" }]) as Record<string, unknown>
    expect(azureGpt5.temperature).toBeUndefined()
    // openai provider + gpt-5 model + max_tokens override
    const openai = getProviderConfig({ ...customConfig(), provider: "openai", model: "gpt-5.4", apiKey: "k" }).buildBody([{ role: "user", content: "x" }], { max_tokens: 500 }) as Record<string, unknown>
    expect(openai.max_completion_tokens).toBe(500)
    expect(openai.max_tokens).toBeUndefined()
    // o-series via custom azure endpoint
    const oCustomAzure = getProviderConfig(customConfig({ model: "o3-mini", customEndpoint: "https://r.openai.azure.com" })).buildBody([{ role: "user", content: "x" }]) as Record<string, unknown>
    expect(oCustomAzure).not.toHaveProperty("max_tokens")
    // gpt-5 on custom non-azure endpoint: NOT strict
    const customNonAzure = getProviderConfig(customConfig({ model: "gpt-5.4" })).buildBody([{ role: "user", content: "x" }], { max_tokens: 100 }) as Record<string, unknown>
    expect(customNonAzure.max_tokens).toBe(100)
    expect(customNonAzure.max_completion_tokens).toBeUndefined()
    // non-strict model unaffected
    const normal = buildFor("gpt-4o")
    expect(normal.temperature).toBeUndefined()
    expect(normal.max_tokens).toBeUndefined()
  })

  it("kimi: strips temperature but keeps the rest", () => {
    const kimi = getProviderConfig(customConfig({ model: "kimi-k2", reasoning: { mode: "high" } })).buildBody([{ role: "user", content: "x" }], { temperature: 0.3, top_p: 0.9 }) as Record<string, unknown>
    expect(kimi.temperature).toBeUndefined()
    expect(kimi.top_p).toBe(0.9)
    const moonshot = getProviderConfig(customConfig({ model: "moonshot-v1" })).buildBody([{ role: "user", content: "x" }], { temperature: 1 }) as Record<string, unknown>
    expect(moonshot.temperature).toBeUndefined()
    const moonshotEndpoint = getProviderConfig(customConfig({ model: "x", customEndpoint: "https://api.moonshot.cn/v1" })).buildBody([{ role: "user", content: "x" }], { temperature: 1 }) as Record<string, unknown>
    expect(moonshotEndpoint.temperature).toBeUndefined()
  })
})

describe("anthropic body builders", () => {
  function anthropicBody(cfg: Partial<LlmConfig> = {}, overrides?: import("./llm-providers").RequestOverrides, messages: import("./llm-providers").ChatMessage[] = [{ role: "user", content: "hi" }]) {
    return getProviderConfig({ ...customConfig(), provider: "anthropic", apiKey: "sk", ...cfg }).buildBody(messages, overrides) as Record<string, unknown>
  }

  it("splits system messages out and folds overrides", () => {
    const body = anthropicBody({}, { temperature: 0.5, top_p: 0.8, top_k: 40, max_tokens: 3000, stop: "END" }, [
      { role: "system", content: "SYSTEM PROMPT" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "yo" },
    ])
    expect(body.system).toBe("SYSTEM PROMPT")
    expect(body.messages).toEqual([{ role: "user", content: "hi" }, { role: "assistant", content: "yo" }])
    expect(body.max_tokens).toBe(3000)
    expect(body.temperature).toBe(0.5)
    expect(body.top_p).toBe(0.8)
    expect(body.top_k).toBe(40)
    expect(body.stop_sequences).toEqual(["END"])
  })

  it("stop array stays an array; default max_tokens 4096; no system", () => {
    const body = anthropicBody({}, { stop: ["A", "B"] })
    expect(body.stop_sequences).toEqual(["A", "B"])
    expect(body.max_tokens).toBe(4096)
    expect(body.system).toBeUndefined()
  })

  it("system content blocks flatten to string; image block collapses to empty", () => {
    const body = anthropicBody({}, undefined, [{ role: "system", content: [{ type: "text", text: "A" }, { type: "text", text: "B" }] }])
    expect(body.system).toBe("AB")
    const withImage = anthropicBody({}, undefined, [{ role: "system", content: [{ type: "text", text: "A" }, { type: "image", mediaType: "image/png", dataBase64: "QQ==" }] }])
    expect(withImage.system).toBe("A")
  })

  it("reasoning budgets: auto/off skip, low/medium/high/custom apply", () => {
    expect(anthropicBody({ reasoning: { mode: "auto" } }).thinking).toBeUndefined()
    expect(anthropicBody({ reasoning: { mode: "off" } }).thinking).toBeUndefined()

    const low = anthropicBody({ reasoning: { mode: "low" } })
    expect(low.thinking).toEqual({ type: "enabled", budget_tokens: 1024 })
    expect(low.temperature).toBeUndefined()

    const medium = anthropicBody({ reasoning: { mode: "medium" } })
    expect(medium.thinking).toEqual({ type: "enabled", budget_tokens: 4096 })

    const high = anthropicBody({ reasoning: { mode: "high" } })
    expect(high.thinking).toEqual({ type: "enabled", budget_tokens: 8192 })

    const max = anthropicBody({ reasoning: { mode: "max" } })
    expect(max.thinking).toEqual({ type: "enabled", budget_tokens: 8192 })

    const custom = anthropicBody({ reasoning: { mode: "custom", budgetTokens: 2000 } })
    expect(custom.thinking).toEqual({ type: "enabled", budget_tokens: 2000 })

    const customNoBudget = anthropicBody({ reasoning: { mode: "custom" } })
    expect(customNoBudget.thinking).toEqual({ type: "enabled", budget_tokens: 8192 })

    const tinyBudget = anthropicBody({ reasoning: { mode: "custom", budgetTokens: 500 } })
    expect(tinyBudget.thinking).toEqual({ type: "enabled", budget_tokens: 1024 })
  })

  it("开思考时 max_tokens = 正文预算 + 思考预算（调用方的 max_tokens 是正文预算）", () => {
    // 预算小于思考预算：此前只抬到 budget+1，正文只剩 1 个 token。
    const small = anthropicBody({ reasoning: { mode: "low" } }, { max_tokens: 512 })
    expect(small.max_tokens).toBe(512 + 1024)
    // 深度章节 12000 正文预算 + high 档 8192 思考：正文仍有完整 12000，不被思考挤压。
    const chapter = anthropicBody({ reasoning: { mode: "high" } }, { max_tokens: 12000 })
    expect(chapter.max_tokens).toBe(12000 + 8192)
    expect(chapter.thinking).toEqual({ type: "enabled", budget_tokens: 8192 })
    // 未显式传 max_tokens：默认 4096 正文 + 思考预算。
    expect(anthropicBody({ reasoning: { mode: "medium" } }).max_tokens).toBe(4096 + 4096)
  })

  it("开思考时 max_tokens 不超过上限 64000", () => {
    const body = anthropicBody({ reasoning: { mode: "custom", budgetTokens: 60000 } }, { max_tokens: 12000 })
    expect(body.max_tokens).toBe(64000)
  })

  it("不开思考时 max_tokens 原样透传", () => {
    expect(anthropicBody({ reasoning: { mode: "off" } }, { max_tokens: 12000 }).max_tokens).toBe(12000)
    expect(anthropicBody({ reasoning: { mode: "auto" } }, { max_tokens: 12000 }).max_tokens).toBe(12000)
  })
})

describe("google body builder", () => {
  function googleBody(cfg: Partial<LlmConfig> = {}, overrides?: import("./llm-providers").RequestOverrides) {
    return getProviderConfig({ ...customConfig(), provider: "google", apiKey: "sk-google", ...cfg }).buildBody([
      { role: "system", content: "SYS" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "yo" },
    ], overrides) as Record<string, unknown>
  }

  it("maps roles, system instruction, and full generation config", () => {
    const body = googleBody({}, { temperature: 0.7, top_p: 0.9, top_k: 20, max_tokens: 1000, stop: ["END", "STOP"] })
    expect(body.contents).toEqual([
      { role: "user", parts: [{ text: "hi" }] },
      { role: "model", parts: [{ text: "yo" }] },
    ])
    expect(body.systemInstruction).toEqual({ parts: [{ text: "SYS" }] })
    expect(body.generationConfig).toEqual({
      temperature: 0.7,
      topP: 0.9,
      topK: 20,
      maxOutputTokens: 1000,
      stopSequences: ["END", "STOP"],
    })
  })

  it("string stop becomes array; thinking budgets per mode", () => {
    const off = googleBody({}, { reasoning: { mode: "off" } })
    expect(off.generationConfig).toEqual({ thinkingConfig: { thinkingBudget: 0 } })

    const strStop = googleBody({}, { stop: "END" })
    expect((strStop.generationConfig as { stopSequences?: string[] } | undefined)?.stopSequences).toEqual(["END"])

    const low = googleBody({}, { reasoning: { mode: "low" } })
    expect((low.generationConfig as { thinkingConfig?: { thinkingBudget: number } } | undefined)?.thinkingConfig).toEqual({ thinkingBudget: 1024 })

    const medium = googleBody({}, { reasoning: { mode: "medium" } })
    expect((medium.generationConfig as { thinkingConfig?: { thinkingBudget: number } } | undefined)?.thinkingConfig).toEqual({ thinkingBudget: 4096 })

    const high = googleBody({}, { reasoning: { mode: "high" } })
    expect((high.generationConfig as { thinkingConfig?: { thinkingBudget: number } } | undefined)?.thinkingConfig).toEqual({ thinkingBudget: 8192 })

    const custom = googleBody({}, { reasoning: { mode: "custom", budgetTokens: 3000 } })
    expect((custom.generationConfig as { thinkingConfig?: { thinkingBudget: number } } | undefined)?.thinkingConfig).toEqual({ thinkingBudget: 3000 })

    const notes = googleBody({}, { reasoning: { mode: "auto" } }).generationConfig
    expect(notes).toBeUndefined()
  })

  it("no overrides → no generationConfig; block system content flattens", () => {
    const body = googleBody({})
    expect(body.generationConfig).toBeUndefined()
    expect(body.systemInstruction).toEqual({ parts: [{ text: "SYS" }] })

    const blockSys = getProviderConfig({ ...customConfig(), provider: "google", apiKey: "sk-google" }).buildBody([
      { role: "system", content: [{ type: "text", text: "A" }, { type: "text", text: "B" }] },
      { role: "user", content: "hi" },
    ]) as Record<string, unknown>
    expect(blockSys.systemInstruction).toEqual({ parts: [{ text: "AB" }] })

    const blockSysImage = getProviderConfig({ ...customConfig(), provider: "google", apiKey: "sk-google" }).buildBody([
      { role: "system", content: [{ type: "text", text: "A" }, { type: "image", mediaType: "image/png", dataBase64: "QQ==" }] },
      { role: "user", content: "hi" },
    ]) as Record<string, unknown>
    expect(blockSysImage.systemInstruction).toEqual({ parts: [{ text: "A" }] })
  })
})

describe("getProviderConfig provider coverage", () => {
  it("openai provider shape", () => {
    const cfg = getProviderConfig({ ...customConfig(), provider: "openai", apiKey: "k" })
    expect(cfg.url).toBe("https://api.openai.com/v1/chat/completions")
    expect(cfg.headers.Authorization).toBe("Bearer k")
    const body = cfg.buildBody([{ role: "user", content: "x" }]) as Record<string, unknown>
    expect(body.model).toBe("gpt-5.4")
  })

  it("anthropic provider shape", () => {
    const cfg = getProviderConfig({ ...customConfig(), provider: "anthropic", apiKey: "k" })
    expect(cfg.url).toBe("https://api.anthropic.com/v1/messages")
    expect(cfg.headers["x-api-key"]).toBe("k")
  })

  it("google provider URL encodes the model", () => {
    const cfg = getProviderConfig({ ...customConfig(), provider: "google", apiKey: "k", model: "gemini-2.5 pro" })
    expect(cfg.url).toContain("/models/gemini-2.5%20pro:streamGenerateContent?alt=sse")
    expect(cfg.headers["x-goog-api-key"]).toBe("k")
  })

  it("azure provider URL via buildAzureOpenAiUrl + api-key header", () => {
    const cfg = getProviderConfig({ ...customConfig(), provider: "azure", apiKey: "k", model: "gpt-4o", customEndpoint: "https://r.openai.azure.com" })
    expect(cfg.url).toContain("https://r.openai.azure.com/openai/deployments/gpt-4o/chat/completions?api-version=")
    expect(cfg.headers["api-key"]).toBe("k")
    const body = cfg.buildBody([{ role: "user", content: "x" }]) as Record<string, unknown>
    expect(body.model).toBeUndefined()
  })

  it("ollama URL normalization: full path, /v1, and base", () => {
    const a = getProviderConfig({ ...customConfig(), provider: "ollama", ollamaUrl: "http://localhost:11434/v1/chat/completions" })
    expect(a.url).toBe("http://localhost:11434/v1/chat/completions")
    const b = getProviderConfig({ ...customConfig(), provider: "ollama", ollamaUrl: "http://localhost:11434/v1" })
    expect(b.url).toBe("http://localhost:11434/v1/chat/completions")
    const c = getProviderConfig({ ...customConfig(), provider: "ollama", ollamaUrl: "http://localhost:11434/" })
    expect(c.url).toBe("http://localhost:11434/v1/chat/completions")
    expect(c.headers.Origin).toBe("http://localhost")
    const body = c.buildBody([{ role: "user", content: "x" }]) as Record<string, unknown>
    expect(body.model).toBe("gpt-5.4")
  })

  it("minimax provider routes through anthropic builders", () => {
    const cfg = getProviderConfig({ ...customConfig(), provider: "minimax", apiKey: "k", customEndpoint: "" })
    expect(cfg.url).toBe("https://api.minimax.io/anthropic/v1/messages")
    const body = cfg.buildBody([{ role: "user", content: "x" }]) as Record<string, unknown>
    expect(body.model).toBe("gpt-5.4")
  })

  it("claude-code / codex-cli providers throw in getProviderConfig", () => {
    expect(() => getProviderConfig({ ...customConfig(), provider: "claude-code" })).toThrow(/subprocess transport/)
    expect(() => getProviderConfig({ ...customConfig(), provider: "codex-cli" })).toThrow(/subprocess transport/)
  })

  it("unknown provider hits the exhaustive default", () => {
    expect(() => getProviderConfig({ ...customConfig(), provider: "bogus" } as unknown as LlmConfig)).toThrow(/Unknown provider/)
  })

  it("custom anthropic_messages + custom responses + azure custom endpoint", () => {
    const anthro = getProviderConfig(customConfig({ apiMode: "anthropic_messages", customEndpoint: "https://gw.example.com/anthropic/v1" }))
    expect(anthro.url).toBe("https://gw.example.com/anthropic/v1/messages")

    const respWithTail = getProviderConfig(customConfig({ apiMode: "responses", customEndpoint: "https://gw.example.com/v1/responses" }))
    expect(respWithTail.url).toBe("https://gw.example.com/v1/responses")
    expect(respWithTail.headers.Authorization).toBe("Bearer sk-test")
    // normalized base still ends in /responses (no protocol → no tail stripping) → used verbatim
    const respKept = getProviderConfig(customConfig({ apiMode: "responses", customEndpoint: "localhost:8080/v1/responses" }))
    expect(respKept.url).toBe("localhost:8080/v1/responses")

    const azureCustom = getProviderConfig(customConfig({ customEndpoint: "https://r.openai.azure.com" }))
    expect(azureCustom.headers["api-key"]).toBe("sk-test")
    expect(azureCustom.headers.Authorization).toBeUndefined()
    // azure endpoint with empty apiKey → no api-key header
    const azureNoKey = getProviderConfig(customConfig({ customEndpoint: "https://r.openai.azure.com", apiKey: "" }))
    expect(azureNoKey.headers["api-key"]).toBeUndefined()
    // non-azure endpoint with empty apiKey → no Authorization header
    const noKey = getProviderConfig(customConfig({ apiKey: "" }))
    expect(noKey.headers.Authorization).toBeUndefined()
    expect(noKey.headers["Content-Type"]).toBe("application/json")
  })

  it("custom chat_completions appends /chat/completions when missing", () => {
    const cfg = getProviderConfig(customConfig({ customEndpoint: "https://gw.example.com/v1" }))
    expect(cfg.url).toBe("https://gw.example.com/v1/chat/completions")
    const tail = getProviderConfig(customConfig({ customEndpoint: "https://gw.example.com/v1/chat/completions" }))
    expect(tail.url).toBe("https://gw.example.com/v1/chat/completions")
    // no protocol → tail not stripped → base used verbatim
    const kept = getProviderConfig(customConfig({ customEndpoint: "localhost:8080/v1/chat/completions" }))
    expect(kept.url).toBe("localhost:8080/v1/chat/completions")
    const body = cfg.buildBody([{ role: "user", content: "x" }]) as Record<string, unknown>
    expect(body.model).toBe("gpt-5.4")
    // apiMode undefined falls back to chat_completions
    const noMode = getProviderConfig(customConfig({ apiMode: undefined }))
    expect(noMode.url).toBe("https://example.test/v1/chat/completions")
  })

  it("effectiveReasoning falls back to auto when neither override nor config set reasoning", () => {
    const body = getProviderConfig(customConfig({ reasoning: undefined })).buildBody([{ role: "user", content: "x" }], { temperature: 0.1 }) as Record<string, unknown>
    expect(body.reasoning_effort).toBeUndefined()
    expect(body.temperature).toBe(0.1)
  })
})

describe("endpoint origin heuristics", () => {
  it("classifies private/local endpoints", () => {
    const local = getCustomCompatibleHeaders("k", "http://localhost:11434/v1")
    expect(local.Origin).toBe("http://localhost")
    const subLocal = getCustomCompatibleHeaders("k", "http://app.localhost/v1")
    expect(subLocal.Origin).toBe("http://localhost")
    const loopback = getCustomCompatibleHeaders("k", "http://127.0.0.1:8080/v1")
    expect(loopback.Origin).toBe("http://localhost")
    const ipv6 = getCustomCompatibleHeaders("k", "http://[::1]:8080/v1")
    expect(ipv6.Origin).toBe("http://localhost")
    const ten = getCustomCompatibleHeaders("k", "http://10.1.2.3/v1")
    expect(ten.Origin).toBe("http://localhost")
    const lan = getCustomCompatibleHeaders("k", "http://192.168.1.10/v1")
    expect(lan.Origin).toBe("http://localhost")
    const docker = getCustomCompatibleHeaders("k", "http://172.20.0.4/v1")
    expect(docker.Origin).toBe("http://localhost")
    const notDocker = getCustomCompatibleHeaders("k", "http://172.15.0.4/v1")
    expect(notDocker.Origin).toBe("")
    const publicHost = getCustomCompatibleHeaders("k", "https://api.example.com/v1")
    expect(publicHost.Origin).toBe("")
  })

  it("falls back to regex when the URL cannot be parsed", () => {
    // URL parse fails (space) → regex fallback against the raw string
    const raw = getCustomCompatibleHeaders("k", "http://localhost:11434 /v1")
    expect(raw.Origin).toBe("http://localhost")
    const noMatch = getCustomCompatibleHeaders("k", "https://api.example.com /v1")
    expect(noMatch.Origin).toBe("")
  })
})

describe("流式工具调用增量（parseToolDelta）", () => {
  const baseConfig = {
    provider: "custom" as const,
    apiMode: "chat_completions" as const,
    apiKey: "k",
    model: "m",
    customEndpoint: "https://api.example.com/v1",
    baseUrl: "",
    maxContextSize: 204800,
    ollamaUrl: "",
    azureApiVersion: "2024-10-21",
    azureModelFamily: "auto",
    localCliIsolation: false,
  }

  it("chat.completions 逐帧透传 index/id/name/arguments", () => {
    const provider = getProviderConfig(baseConfig as never)
    const first = provider.parseToolDelta!(
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: "call_1", type: "function", function: { name: "score_chapter", arguments: "" } },
              ],
            },
          },
        ],
      })}`,
    )
    expect(first).toEqual([{ index: 0, id: "call_1", name: "score_chapter", arguments: "" }])

    const second = provider.parseToolDelta!(
      `data: ${JSON.stringify({
        choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"content":"正文"}' } }] } }],
      })}`,
    )
    expect(second).toEqual([{ index: 0, arguments: '{"content":"正文"}' }])
  })

  it("无工具帧 / [DONE] / 坏 JSON 一律返回 null", () => {
    const provider = getProviderConfig(baseConfig as never)
    expect(provider.parseToolDelta!(`data: {"choices":[{"delta":{"content":"正文"}}]}`)).toBeNull()
    expect(provider.parseToolDelta!("data: [DONE]")).toBeNull()
    expect(provider.parseToolDelta!("data: {not json")).toBeNull()
    expect(provider.parseToolDelta!("event: ping")).toBeNull()
  })

  it("同一帧多工具调用按数组顺序读出，缺 index 时用位置兜底", () => {
    const provider = getProviderConfig(baseConfig as never)
    const deltas = provider.parseToolDelta!(
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                { id: "a", function: { name: "f1", arguments: "{}" } },
                { index: 1, id: "b", function: { name: "f2", arguments: "{}" } },
              ],
            },
          },
        ],
      })}`,
    )
    expect(deltas).toEqual([
      { index: 0, id: "a", name: "f1", arguments: "{}" },
      { index: 1, id: "b", name: "f2", arguments: "{}" },
    ])
  })
})

describe("Responses API 工具通道（P1-1）", () => {
  const responsesConfig = (overrides: Partial<LlmConfig> = {}): LlmConfig =>
    customConfig({ apiMode: "responses", ...overrides })

  const openAiTool = (name: string) => ({
    type: "function" as const,
    function: {
      name,
      description: `${name} 描述`,
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  })

  it("把 chat.completions 的嵌套 function 定义改写成 Responses 扁平形状", () => {
    const body = getProviderConfig(responsesConfig()).buildBody(
      [{ role: "user", content: "读一下" }],
      { tools: [openAiTool("read_file")], toolChoice: "auto" },
    ) as Record<string, unknown>

    expect(body.tools).toEqual([
      {
        type: "function",
        name: "read_file",
        description: "read_file 描述",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    ])
    expect(body.tool_choice).toBe("auto")
    expect(body).not.toHaveProperty("toolChoice")
    // 不能把 chat 的嵌套 function 键漏进 wire body
    expect(JSON.stringify(body.tools)).not.toContain('"function":')
  })

  it("没有工具时不写 tools / tool_choice 字段（默认行为不变）", () => {
    const body = getProviderConfig(responsesConfig()).buildBody([
      { role: "user", content: "你好" },
    ]) as Record<string, unknown>
    expect(body).not.toHaveProperty("tools")
    expect(body).not.toHaveProperty("tool_choice")
  })

  it("assistant.tool_calls 映射为 function_call 条目，tool 结果映射为 function_call_output", () => {
    const body = getProviderConfig(responsesConfig()).buildBody([
      { role: "user", content: "读 README" },
      {
        role: "assistant",
        content: "我来读取。",
        tool_calls: [
          { id: "call_abc", type: "function", function: { name: "read_file", arguments: '{"path":"README.md"}' } },
        ],
      },
      { role: "tool", content: "文件内容", tool_call_id: "call_abc", name: "read_file" },
    ]) as Record<string, unknown>

    expect(body.input).toEqual([
      { role: "user", content: "读 README" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "我来读取。" }] },
      { type: "function_call", call_id: "call_abc", name: "read_file", arguments: '{"path":"README.md"}' },
      { type: "function_call_output", call_id: "call_abc", output: "文件内容" },
    ])
  })

  it("assistant 无正文时只产出 function_call 条目（不伪造空消息）", () => {
    const body = getProviderConfig(responsesConfig()).buildBody([
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "list_dir", arguments: "{}" } }],
      },
    ]) as Record<string, unknown>
    expect(body.input).toEqual([
      { type: "function_call", call_id: "call_1", name: "list_dir", arguments: "{}" },
    ])
  })

  it("parseToolDelta 解析 output_item.added + arguments.delta，并按 item_id 归并槽位", () => {
    const provider = getProviderConfig(responsesConfig())
    expect(provider.parseToolDelta).toBeTypeOf("function")
    const parse = provider.parseToolDelta!

    expect(parse(`data: ${JSON.stringify({
      type: "response.output_item.added",
      item: { id: "item_1", type: "function_call", call_id: "call_1", name: "score_chapter", arguments: "" },
    })}`)).toEqual([{ index: 0, id: "call_1", name: "score_chapter" }])

    expect(parse(`data: ${JSON.stringify({
      type: "response.function_call_arguments.delta",
      item_id: "item_1",
      delta: '{"chapter',
    })}`)).toEqual([{ index: 0, arguments: '{"chapter' }])

    expect(parse(`data: ${JSON.stringify({
      type: "response.function_call_arguments.delta",
      item_id: "item_1",
      delta: 'Id":"c1"}',
    })}`)).toEqual([{ index: 0, arguments: 'Id":"c1"}' }])

    // 第二个工具调用拿到独立槽位
    expect(parse(`data: ${JSON.stringify({
      type: "response.output_item.added",
      item: { id: "item_2", type: "function_call", call_id: "call_2", name: "revise_chapter" },
    })}`)).toEqual([{ index: 1, id: "call_2", name: "revise_chapter" }])

    // done 事件在已有分片时不得重复追加（否则 arguments JSON 被污染）
    expect(parse(`data: ${JSON.stringify({
      type: "response.function_call_arguments.done",
      item_id: "item_1",
      arguments: '{"chapterId":"c1"}',
    })}`)).toBeNull()

    // 文本增量不属于工具增量
    expect(parse(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "正文" })}`)).toBeNull()
    expect(parse("data: [DONE]")).toBeNull()
    expect(parse(`data: {"type":"response.output_item.added","item":{"type":"message"}}`)).toBeNull()
  })

  it("只有 done 事件（网关不推分片）时把完整参数当作一次增量交出", () => {
    const parse = getProviderConfig(responsesConfig()).parseToolDelta!
    expect(parse(`data: ${JSON.stringify({
      type: "response.output_item.added",
      item: { id: "item_x", type: "function_call", call_id: "call_x", name: "write_chapter" },
    })}`)).toEqual([{ index: 0, id: "call_x", name: "write_chapter" }])
    expect(parse(`data: ${JSON.stringify({
      type: "response.function_call_arguments.done",
      item_id: "item_x",
      arguments: '{"title":"第一章"}',
    })}`)).toEqual([{ index: 0, arguments: '{"title":"第一章"}' }])
  })

  it("chat_completions 路径把 toolChoice 映射成 wire 键 tool_choice", () => {
    const body = getProviderConfig(customConfig()).buildBody(
      [{ role: "user", content: "x" }],
      { tools: [openAiTool("read_file")], toolChoice: "auto" },
    ) as Record<string, unknown>
    // chat 形状保持嵌套 function（与 Responses 不同，不可互换）
    expect((body.tools as Array<{ function: { name: string } }>)[0].function.name).toBe("read_file")
    expect(body.tool_choice).toBe("auto")
    expect(body).not.toHaveProperty("toolChoice")
  })
})

describe("Responses 工具增量：弱 item_id 网关的兜底", () => {
  const responsesConfig = (): LlmConfig => customConfig({ apiMode: "responses" })

  it("第二个 output_item.added 之后，index 跟上最新调用而不是都落在 0", () => {
    const parse = getProviderConfig(responsesConfig()).parseToolDelta!
    expect(parse(`data: ${JSON.stringify({
      type: "response.output_item.added",
      item: { id: "item_1", type: "function_call", call_id: "call_1", name: "read_file" },
    })}`)).toEqual([{ index: 0, id: "call_1", name: "read_file" }])
    expect(parse(`data: ${JSON.stringify({
      type: "response.output_item.added",
      item: { id: "item_2", type: "function_call", call_id: "call_2", name: "list_dir" },
    })}`)).toEqual([{ index: 1, id: "call_2", name: "list_dir" }])
    // 无 item_id 的参数分片归到最新调用（而不是 0 号）
    expect(parse(`data: ${JSON.stringify({
      type: "response.function_call_arguments.delta",
      delta: '{"path":"."}',
    })}`)).toEqual([{ index: 1, arguments: '{"path":"."}' }])
  })

  it("call_id 与 item.id 同时存在时两者都能定位同一槽位", () => {
    const parse = getProviderConfig(responsesConfig()).parseToolDelta!
    parse(`data: ${JSON.stringify({
      type: "response.output_item.added",
      item: { id: "item_9", type: "function_call", call_id: "call_9", name: "x" },
    })}`)
    expect(parse(`data: ${JSON.stringify({
      type: "response.function_call_arguments.delta",
      item_id: "call_9",
      delta: "{}",
    })}`)).toEqual([{ index: 0, arguments: "{}" }])
    expect(parse(`data: ${JSON.stringify({
      type: "response.function_call_arguments.delta",
      item_id: "item_9",
      delta: '"a":1}',
    })}`)).toEqual([{ index: 0, arguments: '"a":1}' }])
  })
})

describe("审查修复：Responses 文本兜底与工具槽位三态", () => {
  const responsesConfig = (overrides: Partial<LlmConfig> = {}): LlmConfig =>
    customConfig({ apiMode: "responses", ...overrides })

  const delta = (text: string) =>
    `data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}`

  it("已有 output_text.delta 时 response.completed 不再兜底（正文不重复拼接）", () => {
    const parse = getProviderConfig(responsesConfig()).parseStream
    const parts = [delta("前半段"), delta("后半段")]
    const completed = `data: ${JSON.stringify({
      type: "response.completed",
      response: {
        output_text: "前半段后半段",
        output: [{ content: [{ type: "output_text", text: "前半段后半段" }] }],
      },
    })}`
    const text = [...parts, completed].map((line) => parse(line)).filter((t) => t !== null).join("")
    expect(text).toBe("前半段后半段")
  })

  it("只有 completed 时从 output[].content[] 抽正文（不依赖 SDK 派生的 output_text）", () => {
    const parse = getProviderConfig(responsesConfig()).parseStream
    const line = `data: ${JSON.stringify({
      type: "response.completed",
      response: { output: [{ content: [{ type: "output_text", text: "整段正文" }] }] },
    })}`
    expect(parse(line)).toBe("整段正文")
    // 同一实例不会把 completed 交第二次
    expect(parse(line)).toBeNull()
  })

  it("output_item.added 带完整 arguments 后，.done 不再重复交出", () => {
    const parse = getProviderConfig(responsesConfig()).parseToolDelta!
    const added = parse(`data: ${JSON.stringify({
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "item_1", type: "function_call", call_id: "call_1", name: "read_file", arguments: '{"path":"a"}' },
    })}`)
    expect(added).toEqual([{ index: 0, id: "call_1", name: "read_file", arguments: '{"path":"a"}' }])
    expect(parse(`data: ${JSON.stringify({
      type: "response.function_call_arguments.done",
      item_id: "item_1",
      arguments: '{"path":"a"}',
    })}`)).toBeNull()
    // 全量之后迟到的分片同样丢弃，避免全量+分片拼成非法 JSON
    expect(parse(`data: ${JSON.stringify({
      type: "response.function_call_arguments.delta",
      item_id: "item_1",
      delta: "x",
    })}`)).toBeNull()
  })

  it(".done 先到（haveFull）后到分片被丢弃；只有 done 时交出一次全量", () => {
    const parse = getProviderConfig(responsesConfig()).parseToolDelta!
    parse(`data: ${JSON.stringify({
      type: "response.output_item.added",
      item: { id: "item_a", type: "function_call", call_id: "call_a", name: "f" },
    })}`)
    expect(parse(`data: ${JSON.stringify({
      type: "response.function_call_arguments.done",
      item_id: "item_a",
      arguments: '{"k":1}',
    })}`)).toEqual([{ index: 0, arguments: '{"k":1}' }])
    expect(parse(`data: ${JSON.stringify({
      type: "response.function_call_arguments.delta",
      item_id: "item_a",
      delta: '{"k"',
    })}`)).toBeNull()
  })

  it("两个并行调用按 output_index 归并，arguments 不串台", () => {
    const parse = getProviderConfig(responsesConfig()).parseToolDelta!
    parse(`data: ${JSON.stringify({
      type: "response.output_item.added",
      output_index: 1,
      item: { id: "item_b", type: "function_call", call_id: "call_b", name: "second" },
    })}`)
    parse(`data: ${JSON.stringify({
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "item_a", type: "function_call", call_id: "call_a", name: "first" },
    })}`)
    expect(parse(`data: ${JSON.stringify({
      type: "response.function_call_arguments.delta",
      output_index: 0,
      delta: '{"a"',
    })}`)).toEqual([{ index: 0, arguments: '{"a"' }])
    expect(parse(`data: ${JSON.stringify({
      type: "response.function_call_arguments.delta",
      output_index: 1,
      delta: '{"b"',
    })}`)).toEqual([{ index: 1, arguments: '{"b"' }])
  })
})

describe("审查修复：wire 契约细节", () => {
  const responsesConfig = (overrides: Partial<LlmConfig> = {}): LlmConfig =>
    customConfig({ apiMode: "responses", ...overrides })

  it("tool_choice 的 chat 嵌套对象在 Responses 路径被拍平", () => {
    const body = getProviderConfig(responsesConfig()).buildBody(
      [{ role: "user", content: "读" }],
      {
        tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
        toolChoice: { type: "function", function: { name: "read_file" } },
      },
    ) as Record<string, unknown>
    expect(body.tool_choice).toEqual({ type: "function", name: "read_file" })
  })

  it("chat 路径保持 tool_choice 的嵌套对象形状（不被 Responses 拍平污染）", () => {
    const body = getProviderConfig(customConfig()).buildBody(
      [{ role: "user", content: "读" }],
      {
        tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
        toolChoice: { type: "function", function: { name: "read_file" } },
      },
    ) as Record<string, unknown>
    expect(body.tool_choice).toEqual({ type: "function", function: { name: "read_file" } })
  })

  it("chat 路径保留工具往返三件套（tool_calls / tool_call_id / name）", () => {
    const body = getProviderConfig(customConfig()).buildBody([
      { role: "user", content: "读 README" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{}" } }],
      },
      { role: "tool", content: "内容", tool_call_id: "call_1", name: "read_file" },
    ]) as Record<string, unknown>
    const messages = body.messages as Array<Record<string, unknown>>
    expect(messages[1].tool_calls).toEqual([
      { id: "call_1", type: "function", function: { name: "read_file", arguments: "{}" } },
    ])
    expect(messages[2]).toMatchObject({ role: "tool", content: "内容", tool_call_id: "call_1", name: "read_file" })
  })

  it("Responses 路径不发出 role:\"tool\"，孤儿 function_call_output 被丢弃", () => {
    const body = getProviderConfig(responsesConfig()).buildBody([
      { role: "user", content: "hi" },
      { role: "tool", content: "无主的工具结果" },
      { role: "tool", content: "另一个孤儿结果", tool_call_id: "call_missing" },
    ]) as Record<string, unknown>
    expect(JSON.stringify(body.input)).not.toContain('"role":"tool"')
    expect(body.input).toEqual([{ role: "user", content: "hi" }])
  })

  it("缺 id 的 tool_call 不伪造 call_id（不回退函数名）", () => {
    const body = getProviderConfig(responsesConfig()).buildBody([
      {
        role: "assistant",
        content: "",
        tool_calls: [{ type: "function", function: { name: "read_file", arguments: "{}" } }],
      },
      { role: "tool", content: "结果", tool_call_id: "read_file" },
    ]) as Record<string, unknown>
    expect(body.input).toEqual([])
  })

  it("assistant 数组内容在 Responses input 里是 output_text（不是 input_text）", () => {
    const body = getProviderConfig(responsesConfig()).buildBody([
      { role: "user", content: [{ type: "text", text: "问题" }] },
      { role: "assistant", content: [{ type: "text", text: "历史回答" }] },
    ]) as Record<string, unknown>
    expect(body.input).toEqual([
      { role: "user", content: [{ type: "input_text", text: "问题" }] },
      { role: "assistant", content: [{ type: "output_text", text: "历史回答" }] },
    ])
  })

  it("Anthropic 通道转发 tool 回合：tool_calls → tool_use，tool 结果 → tool_result", () => {
    const body = getProviderConfig(
      customConfig({ provider: "anthropic", apiMode: "anthropic_messages" }),
    ).buildBody([
      { role: "system", content: "系统" },
      { role: "user", content: "第一问" },
      // 只有 tool_calls 没有正文的 assistant：必须保留成 tool_use 块
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] },
      { role: "tool", content: "工具结果", tool_call_id: "c1" },
      { role: "user", content: "第二问" },
    ]) as Record<string, unknown>
    const messages = body.messages as Array<{ role: string; content: unknown }>
    // 严格交替：user / assistant(tool_use) / user(tool_result + 第二问)
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user"])
    const flat = JSON.stringify(messages)
    expect(flat).toContain("tool_use")
    expect(flat).toContain("tool_result")
    expect(flat).toContain("工具结果")
    expect(flat).toContain("第一问")
    expect(flat).toContain("第二问")
    // tool_result 必须落在 user 回合（Anthropic 硬要求）
    const lastUser = messages[messages.length - 1]
    expect(lastUser.role).toBe("user")
    expect(JSON.stringify(lastUser.content)).toContain("tool_result")
  })
})

describe("第二轮审查修复：前缀 added / 匿名槽位 / 乱序终稿 / 块内容合并", () => {
  const responsesConfig = (overrides: Partial<LlmConfig> = {}): LlmConfig =>
    customConfig({ apiMode: "responses", ...overrides })

  const added = (item: Record<string, unknown>, outputIndex?: number) =>
    `data: ${JSON.stringify({
      type: "response.output_item.added",
      ...(outputIndex === undefined ? {} : { output_index: outputIndex }),
      item: { type: "function_call", ...item },
    })}`

  const argsDelta = (delta: string, itemId?: string, outputIndex?: number) =>
    `data: ${JSON.stringify({
      type: "response.function_call_arguments.delta",
      ...(itemId === undefined ? {} : { item_id: itemId }),
      ...(outputIndex === undefined ? {} : { output_index: outputIndex }),
      delta,
    })}`

  const argsDone = (args: string, itemId?: string, outputIndex?: number) =>
    `data: ${JSON.stringify({
      type: "response.function_call_arguments.done",
      ...(itemId === undefined ? {} : { item_id: itemId }),
      ...(outputIndex === undefined ? {} : { output_index: outputIndex }),
      arguments: args,
    })}`

  it("added 只带参数前缀时，后续分片继续追加（不被当成终态截断）", () => {
    const parse = getProviderConfig(responsesConfig()).parseToolDelta!
    expect(parse(added({ id: "item_p", call_id: "call_p", name: "f", arguments: '{"a":' })))
      .toEqual([{ index: 0, id: "call_p", name: "f", arguments: '{"a":' }])
    expect(parse(argsDelta("1}", "item_p"))).toEqual([{ index: 0, arguments: "1}" }])
    // 前缀已算「已见分片」，done 不再重复交
    expect(parse(argsDone('{"a":1}', "item_p"))).toBeNull()
  })

  it("已有分片后 .done 必须丢弃（锁住 sawDelta 判定）", () => {
    const parse = getProviderConfig(responsesConfig()).parseToolDelta!
    parse(added({ id: "item_s", call_id: "call_s", name: "f", arguments: "" }))
    expect(parse(argsDelta('{"a"', "item_s"))).toEqual([{ index: 0, arguments: '{"a"' }])
    expect(parse(argsDone('{"a":1}', "item_s"))).toBeNull()
  })

  it("两个没有 id 的 added 各自占槽，不共用 lastIndex", () => {
    const parse = getProviderConfig(responsesConfig()).parseToolDelta!
    expect(parse(added({ name: "first" }))).toEqual([{ index: 0, name: "first" }])
    expect(parse(added({ name: "second" }))).toEqual([{ index: 1, name: "second" }])
    // 无 id 的分片归到最新槽
    expect(parse(`data: ${JSON.stringify({
      type: "response.function_call_arguments.delta",
      delta: "{}",
    })}`)).toEqual([{ index: 1, arguments: "{}" }])
  })

  it("已建立的 item_id 别名不被后续 output_index 改挂（分片不裂成两槽）", () => {
    const parse = getProviderConfig(responsesConfig()).parseToolDelta!
    parse(added({ id: "item_x", call_id: "call_x", name: "f" }))
    expect(parse(argsDelta("{", "item_x"))).toEqual([{ index: 0, arguments: "{" }])
    expect(parse(argsDelta("}", "item_x", 1))).toEqual([{ index: 0, arguments: "}" }])
  })

  it("completed 先到并出稿后，迟到的 output_text.delta 被丢弃", () => {
    const parse = getProviderConfig(responsesConfig()).parseStream
    const completed = `data: ${JSON.stringify({
      type: "response.completed",
      response: { output: [{ content: [{ type: "output_text", text: "整段" }] }] },
    })}`
    expect(parse(completed)).toBe("整段")
    expect(parse(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "多出来" })}`)).toBeNull()
  })

  it("Anthropic：块内容（非字符串）的相邻同角色回合被合并而非留成连续 user", () => {
    const body = getProviderConfig(
      customConfig({ provider: "anthropic", apiMode: "anthropic_messages" }),
    ).buildBody([
      { role: "user", content: [{ type: "text", text: "带图问题", cacheControl: true }] },
      { role: "tool", content: "工具结果", tool_call_id: "c1" },
      { role: "user", content: [{ type: "text", text: "补充问题" }] },
    ]) as Record<string, unknown>
    const messages = body.messages as Array<{ role: string; content: unknown }>
    // tool_result 与后续 user 回合必须合并成一条 user（Anthropic 要求严格交替）
    expect(messages).toHaveLength(1)
    expect(messages[0].role).toBe("user")
    expect(Array.isArray(messages[0].content)).toBe(true)
    const blocks = messages[0].content as Array<{ type?: string; text?: string }>
    // text block 保持原顺序，tool_result block 夹在中间（不被丢弃）
    expect(blocks.filter((b) => b.type === "text" || b.text !== undefined).map((b) => b.text)).toEqual([
      "带图问题",
      "补充问题",
    ])
    expect(blocks.some((b) => b.type === "tool_result")).toBe(true)
  })
})

/**
 * 开 thinking + 用工具 → 400 的回放链路。
 *
 * 这是「工具通道打通」带出来的新边界：Anthropic 要求开了 thinking 后，
 * 带 tool_use 的 assistant 回合必须原样带回产生它的 thinking 块（含
 * signature），且块顺序必须在 text / tool_use 之前。此前 signature /
 * redacted_thinking 全仓零处理，第二轮请求必然被拒。
 */
describe("anthropic thinking 块回放", () => {
  const thinking = { type: "thinking" as const, thinking: "先看设定", signature: "SIG-1" }
  const toolTurn = (blocks?: Array<typeof thinking>) => [
    { role: "user" as const, content: "读第 3 章" },
    {
      role: "assistant" as const,
      content: "",
      tool_calls: [{ id: "tu_1", type: "function" as const, function: { name: "read_chapter", arguments: "{}" } }],
      ...(blocks ? { thinking_blocks: blocks } : {}),
    },
    { role: "tool" as const, tool_call_id: "tu_1", content: "章节正文" },
  ]

  const bodyWith = (reasoning: ReasoningMode, messages: ReturnType<typeof toolTurn>) =>
    getProviderConfig({
      ...customConfig({ apiMode: "anthropic_messages" }),
      reasoning: { mode: reasoning },
    }).buildBody(messages) as {
      thinking?: unknown
      messages: Array<{ role: string; content: unknown }>
    }

  it("开 thinking 时，带 tool_use 的 assistant 回合前置 thinking 块", () => {
    const body = bodyWith("medium", toolTurn([thinking]))
    expect(body.thinking).toMatchObject({ type: "enabled" })

    const assistant = body.messages.find((m) => m.role === "assistant")!
    const blocks = assistant.content as Array<{ type: string; signature?: string }>
    expect(blocks[0]).toEqual({ type: "thinking", thinking: "先看设定", signature: "SIG-1" })
    // thinking 必须在 tool_use 之前，否则 Anthropic 同样拒
    expect(blocks.some((b) => b.type === "tool_use")).toBe(true)
    expect(blocks.findIndex((b) => b.type === "tool_use")).toBeGreaterThan(0)
  })

  it("thinking 文本与 tool_use 并存时顺序为 thinking → tool_use", () => {
    const messages = toolTurn([thinking])
    messages[1]!.content = "我来读一下" as never
    const body = bodyWith("high", messages)
    const blocks = body.messages.find((m) => m.role === "assistant")!.content as Array<{ type: string }>
    expect(blocks.map((b) => b.type)).toEqual(["thinking", "text", "tool_use"])
  })

  it("redacted_thinking 靠 data 回放", () => {
    const body = bodyWith("medium", toolTurn([{ type: "redacted_thinking", data: "ENC" } as never]))
    const blocks = body.messages.find((m) => m.role === "assistant")!.content as Array<{ type: string; data?: string }>
    expect(blocks[0]).toEqual({ type: "redacted_thinking", data: "ENC" })
  })

  it("未开 thinking（auto / off）时不回放思考块", () => {
    for (const mode of ["auto", "off"] as ReasoningMode[]) {
      const body = bodyWith(mode, toolTurn([thinking]))
      expect(body.thinking).toBeUndefined()
      const blocks = body.messages.find((m) => m.role === "assistant")!.content as Array<{ type: string }>
      expect(blocks.some((b) => b.type === "thinking")).toBe(false)
    }
  })

  it("没有 thinking_blocks 的历史消息不会凭空产生思考块", () => {
    const body = bodyWith("medium", toolTurn(undefined))
    const blocks = body.messages.find((m) => m.role === "assistant")!.content as Array<{ type: string }>
    expect(blocks.some((b) => b.type === "thinking")).toBe(false)
    expect(body.thinking).toMatchObject({ type: "enabled" })
  })
})

describe("未知 provider 的缓存策略", () => {
  it("未知 provider → none（默认分支）", () => {
    expect(
      resolvePromptCacheStrategy({ provider: "some-future-provider" } as never),
    ).toBe("none")
  })
})

describe("TASK-002: Anthropic tool breakpoint、<=4 裁剪与 OpenAI prompt_cache_key", () => {
  function countCacheControlMarkers(node: unknown): number {
    if (Array.isArray(node)) {
      return node.reduce((sum, item) => sum + countCacheControlMarkers(item), 0)
    }
    if (!node || typeof node !== "object") return 0
    const record = node as Record<string, unknown>
    let count = "cache_control" in record && record.cache_control !== undefined ? 1 : 0
    for (const value of Object.values(record)) {
      count += countCacheControlMarkers(value)
    }
    return count
  }

  const openAiTool = (name: string) => ({
    type: "function",
    function: {
      name,
      description: `${name} desc`,
      parameters: { type: "object", properties: { q: { type: "string" } } },
    },
  })

  it("toAnthropicTools 在末尾工具挂载 cache_control: ephemeral", () => {
    const body = getProviderConfig({
      ...customConfig(),
      provider: "anthropic",
      apiKey: "sk",
    }).buildBody(
      [{ role: "user", content: "hi" }],
      { tools: [openAiTool("first_tool"), openAiTool("last_tool")] },
    ) as { tools: Array<Record<string, unknown>> }

    expect(body.tools).toHaveLength(2)
    expect(body.tools[0]).not.toHaveProperty("cache_control")
    expect(body.tools[1]).toMatchObject({
      name: "last_tool",
      cache_control: { type: "ephemeral" },
    })
  })

  it("buildAnthropicBody 按 last tool → system → messages(保留最新滚动尾，裁中间陈旧断点) 优先级裁剪到 <= 4 个断点", () => {
    const body = getProviderConfig({
      ...customConfig(),
      provider: "anthropic",
      apiKey: "sk",
    }).buildBody(
      [
        {
          role: "system",
          content: [
            { type: "text", text: "SYS_1", cacheControl: true },
            { type: "text", text: "SYS_MID" },
            { type: "text", text: "SYS_2", cacheControl: true },
          ],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "MSG_1_DROP", cacheControl: true },
            { type: "text", text: "MSG_2_DROP", cacheControl: true },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "MSG_3_TAIL_KEEP", cacheControl: true }],
        },
      ],
      { tools: [openAiTool("t1"), openAiTool("t2")] },
    ) as {
      system: Array<Record<string, unknown>>
      tools: Array<Record<string, unknown>>
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>
    }

    expect(countCacheControlMarkers(body)).toBe(4)
    // 末尾 tool 断点保留
    expect(body.tools[1].cache_control).toEqual({ type: "ephemeral" })
    // 2 个 system 断点全保留
    expect(body.system[0].cache_control).toEqual({ type: "ephemeral" })
    expect(body.system[2].cache_control).toEqual({ type: "ephemeral" })
    // messages 保留最新滚动尾 BP4，裁掉中间陈旧断点
    expect(body.messages[0].content[0]).not.toHaveProperty("cache_control")
    expect(body.messages[0].content[1]).not.toHaveProperty("cache_control")
    expect(body.messages[1].content[0].cache_control).toEqual({ type: "ephemeral" })
  })

  it("system 自身超过 4 个断点时也严格裁剪至 <= 4 并剥离工具与消息断点", () => {
    const body = getProviderConfig({
      ...customConfig(),
      provider: "anthropic",
      apiKey: "sk",
    }).buildBody(
      [
        { role: "system", content: [{ type: "text", text: "S1", cacheControl: true }] },
        { role: "user", content: "gap1" },
        { role: "system", content: [{ type: "text", text: "S2", cacheControl: true }] },
        { role: "system", content: [{ type: "text", text: "S3_PLAIN" }] },
        { role: "system", content: [{ type: "text", text: "S4", cacheControl: true }] },
        { role: "system", content: [{ type: "text", text: "S5_PLAIN" }] },
        { role: "system", content: [{ type: "text", text: "S6", cacheControl: true }] },
        { role: "system", content: [{ type: "text", text: "S7_PLAIN" }] },
        { role: "system", content: [{ type: "text", text: "S8_OVER", cacheControl: true }] },
        {
          role: "user",
          content: [{ type: "text", text: "U1", cacheControl: true }],
        },
      ],
      { tools: [openAiTool("t1")] },
    ) as Record<string, unknown>

    expect(countCacheControlMarkers(body)).toBe(4)
  })

  it("OpenAI 与兼容 Chat/Responses 通道映射 promptCacheKey → prompt_cache_key 并阻断内部元数据泄漏", () => {
    const dirtyOverrides = {
      temperature: 0.2,
      max_tokens: 500,
      promptCacheKey: "  novel-ch1-prefix  ",
      workspaceRole: "main_control",
      toolChoice: "auto",
      reasoning: { mode: "high" as const },
      jsonSchema: { type: "object" },
      internalTraceTag: "should-not-leak",
    } as import("./llm-providers").RequestOverrides

    const openAiBody = getProviderConfig({
      ...customConfig(),
      provider: "openai",
      model: "gpt-4o",
    }).buildBody([{ role: "user", content: "hi" }], dirtyOverrides) as Record<string, unknown>

    expect(openAiBody.prompt_cache_key).toBe("novel-ch1-prefix")
    expect(openAiBody.tool_choice).toBe("auto")
    expect(openAiBody.temperature).toBe(0.2)
    expect(openAiBody).not.toHaveProperty("promptCacheKey")
    expect(openAiBody).not.toHaveProperty("toolChoice")
    expect(openAiBody).not.toHaveProperty("reasoning")
    expect(openAiBody).not.toHaveProperty("jsonSchema")
    expect(openAiBody).not.toHaveProperty("internalTraceTag")

    const responsesBody = getProviderConfig(
      customConfig({ apiMode: "responses", model: "gpt-5.4" }),
    ).buildBody([{ role: "user", content: "hi" }], dirtyOverrides) as Record<string, unknown>

    expect(responsesBody.prompt_cache_key).toBe("novel-ch1-prefix")
    expect(responsesBody).not.toHaveProperty("promptCacheKey")
    expect(responsesBody).not.toHaveProperty("internalTraceTag")

    const customChatBody = getProviderConfig(
      customConfig({ apiMode: "chat_completions", model: "gpt-4o" }),
    ).buildBody([{ role: "user", content: "hi" }], { promptCacheKey: "k-custom" }) as Record<string, unknown>
    expect(customChatBody.prompt_cache_key).toBe("k-custom")
  })

  it("空白 promptCacheKey 或非 OpenAI 通道（ollama/azure/deepseek/anthropic）不发 prompt_cache_key", () => {
    const emptyKey = getProviderConfig({
      ...customConfig(),
      provider: "openai",
      model: "gpt-4o",
    }).buildBody([{ role: "user", content: "hi" }], { promptCacheKey: "   " }) as Record<string, unknown>
    expect(emptyKey).not.toHaveProperty("prompt_cache_key")

    const ollamaBody = getProviderConfig({
      ...customConfig(),
      provider: "ollama",
    }).buildBody([{ role: "user", content: "hi" }], { promptCacheKey: "k1" }) as Record<string, unknown>
    expect(ollamaBody).not.toHaveProperty("prompt_cache_key")

    const azureBody = getProviderConfig({
      ...customConfig(),
      provider: "azure",
      customEndpoint: "https://r.openai.azure.com",
    }).buildBody([{ role: "user", content: "hi" }], { promptCacheKey: "k1" }) as Record<string, unknown>
    expect(azureBody).not.toHaveProperty("prompt_cache_key")

    const deepseekBody = getProviderConfig(
      customConfig({ model: "deepseek-chat", customEndpoint: "https://api.deepseek.com/v1" }),
    ).buildBody([{ role: "user", content: "hi" }], { promptCacheKey: "k1" }) as Record<string, unknown>
    expect(deepseekBody).not.toHaveProperty("prompt_cache_key")

    const anthropicBody = getProviderConfig({
      ...customConfig(),
      provider: "anthropic",
    }).buildBody([{ role: "user", content: "hi" }], { promptCacheKey: "k1" }) as Record<string, unknown>
    expect(anthropicBody).not.toHaveProperty("prompt_cache_key")
  })

  it("P2: 仅官方 OpenAI 通道且 promptCacheTtl=1h 时发送 prompt_cache_retention=24h（5m 与兼容端点零漂移）", () => {
    const msgs: import("./llm-providers").ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
    ]
    const openAiBase = { ...customConfig(), provider: "openai" as const, model: "gpt-4.1" }

    // 官方 OpenAI Chat + 1h（config / override 均触发）
    const chat1hCfg = getProviderConfig({ ...openAiBase, promptCacheTtl: "1h" }).buildBody(msgs) as Record<string, unknown>
    expect(chat1hCfg.prompt_cache_retention).toBe("24h")
    const chat1hOvr = getProviderConfig(openAiBase).buildBody(msgs, { promptCacheTtl: "1h" }) as Record<string, unknown>
    expect(chat1hOvr.prompt_cache_retention).toBe("24h")

    // 官方 OpenAI Responses + 1h（不拆 instructions）
    const resp1h = buildResponsesBody({ ...openAiBase, promptCacheTtl: "1h" }, msgs)
    expect(resp1h.prompt_cache_retention).toBe("24h")
    expect(resp1h).not.toHaveProperty("instructions")
    expect(Array.isArray(resp1h.input)).toBe(true)

    // 官方 OpenAI 默认 5m 零漂移
    const chatDefault = getProviderConfig(openAiBase).buildBody(msgs) as Record<string, unknown>
    expect(chatDefault).not.toHaveProperty("prompt_cache_retention")
    const chat5m = getProviderConfig({ ...openAiBase, promptCacheTtl: "5m" }).buildBody(msgs) as Record<string, unknown>
    expect(chat5m).not.toHaveProperty("prompt_cache_retention")
    const respDefault = buildResponsesBody(openAiBase, msgs)
    expect(respDefault).not.toHaveProperty("prompt_cache_retention")

    // custom / azure + 1h 不发送 prompt_cache_retention
    const custom1h = getProviderConfig(
      customConfig({ apiMode: "chat_completions", model: "gpt-4.1", promptCacheTtl: "1h" }),
    ).buildBody(msgs, { promptCacheTtl: "1h" }) as Record<string, unknown>
    expect(custom1h).not.toHaveProperty("prompt_cache_retention")

    const customResp1h = buildResponsesBody(
      customConfig({ apiMode: "responses", model: "gpt-5.4", promptCacheTtl: "1h" }),
      msgs,
      { promptCacheTtl: "1h" },
    )
    expect(customResp1h).not.toHaveProperty("prompt_cache_retention")

    const azure1h = getProviderConfig({
      ...customConfig(),
      provider: "azure",
      customEndpoint: "https://r.openai.azure.com",
      promptCacheTtl: "1h",
    }).buildBody(msgs, { promptCacheTtl: "1h" }) as Record<string, unknown>
    expect(azure1h).not.toHaveProperty("prompt_cache_retention")
  })

  it("Wave 1.2: Anthropic tool_result 断点发出 cache_control 且受 <=4 上限约束，OpenAI 退回纯文本", () => {
    const messages: import("./llm-providers").ChatMessage[] = [
      {
        role: "system",
        content: [
          { type: "text", text: "S1", cacheControl: true },
          { type: "text", text: "MID" },
          { type: "text", text: "S2", cacheControl: true },
        ],
      },
      { role: "user", content: "写第一章" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "tc1", type: "function", function: { name: "read_chapter", arguments: "{}" } }],
      },
      {
        role: "tool",
        tool_call_id: "tc1",
        name: "read_chapter",
        content: [{ type: "text", text: "第1章内容", cacheControl: true }],
      },
    ]
    const tools = [{ type: "function", function: { name: "read_chapter", description: "read", parameters: {} } }]
    const body = getProviderConfig({ ...customConfig(), provider: "anthropic" }).buildBody(messages, { tools }) as {
      system: Array<Record<string, unknown>>
      tools: Array<Record<string, unknown>>
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>
    }
    // 2 个 system（被 MID 隔开）+ 1 个 tool + 1 个 tool_result = 4 个断点（<=4 全部保留）
    expect(body.system[0].cache_control).toEqual({ type: "ephemeral" })
    expect(body.system[1]).not.toHaveProperty("cache_control")
    expect(body.system[2].cache_control).toEqual({ type: "ephemeral" })
    expect(body.tools[0].cache_control).toEqual({ type: "ephemeral" })
    expect(body.messages[2].content[0].type).toBe("tool_result")
    expect(body.messages[2].content[0].cache_control).toEqual({ type: "ephemeral" })

    const openAiBody = getProviderConfig(customConfig({ provider: "openai", model: "gpt-4o" })).buildBody(messages) as {
      messages: Array<{ role: string; content: unknown }>
    }
    expect(openAiBody.messages[3].role).toBe("tool")
    expect(openAiBody.messages[3].content).toBe("第1章内容")

    const responsesBody = getProviderConfig(
      customConfig({ provider: "custom", model: "gpt-4o", apiMode: "responses" }),
    ).buildBody(messages) as {
      input: Array<{ type?: string; output?: string }>
    }
    expect(responsesBody.input.find((item) => item.type === "function_call_output")?.output).toBe("第1章内容")
  })

  it("P0-1 审计：RequestOverrides.jsonSchema 覆写覆盖 azure / cursor-cli / custom(chat_completions)，且 anthropic/minimax 不泄漏原始 jsonSchema", () => {
    const schema: Record<string, unknown> = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      title: "audit_schema",
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
    }
    const msg = [{ role: "user" as const, content: "check" }]

    const azureBody = getProviderConfig({
      ...customConfig(),
      provider: "azure",
      customEndpoint: "https://my-res.openai.azure.com",
      model: "gpt-4o",
    }).buildBody(msg, { jsonSchema: schema }) as Record<string, unknown>
    expect((azureBody.response_format as { type?: string })?.type).toBe("json_schema")
    expect(azureBody).not.toHaveProperty("jsonSchema")

    const cursorBody = getProviderConfig({
      ...customConfig(),
      provider: "cursor-cli",
      model: "gpt-4o",
    }).buildBody(msg, { jsonSchema: schema }) as Record<string, unknown>
    expect((cursorBody.response_format as { type?: string })?.type).toBe("json_schema")
    expect(cursorBody).not.toHaveProperty("jsonSchema")

    const customChatBody = getProviderConfig(
      customConfig({ apiMode: "chat_completions", model: "deepseek-chat", customEndpoint: "https://api.deepseek.com/v1" }),
    ).buildBody(msg, { jsonSchema: schema }) as Record<string, unknown>
    expect((customChatBody.response_format as { type?: string })?.type).toBe("json_schema")
    expect(customChatBody).not.toHaveProperty("jsonSchema")

    const normalizedSchema = normalizeStandardJsonSchema(schema)
    const anthropicBody = getProviderConfig({ ...customConfig(), provider: "anthropic" })
      .buildBody(msg, { jsonSchema: schema }) as Record<string, unknown>
    expect(anthropicBody).not.toHaveProperty("jsonSchema")
    expect(anthropicBody).not.toHaveProperty("response_format")
    expect(anthropicBody.output_config).toEqual({
      format: { type: "json_schema", schema: normalizedSchema },
    })

    const minimaxBody = getProviderConfig({ ...customConfig(), provider: "minimax" })
      .buildBody(msg, { jsonSchema: schema }) as Record<string, unknown>
    expect(minimaxBody).not.toHaveProperty("jsonSchema")
    expect(minimaxBody).not.toHaveProperty("response_format")
    expect(minimaxBody.output_config).toEqual({
      format: { type: "json_schema", schema: normalizedSchema },
    })

    const anthropicReasoningBody = getProviderConfig({
      ...customConfig(),
      provider: "custom",
      apiMode: "anthropic_messages",
      reasoning: { mode: "medium" },
    }).buildBody(msg, { jsonSchema: schema }) as Record<string, unknown>
    expect(anthropicReasoningBody).not.toHaveProperty("jsonSchema")
    expect(anthropicReasoningBody.thinking).toEqual({ type: "enabled", budget_tokens: 4096 })
    expect(anthropicReasoningBody.output_config).toEqual({
      format: { type: "json_schema", schema: normalizedSchema },
    })

    const anthropicNoSchemaBody = getProviderConfig({ ...customConfig(), provider: "anthropic" })
      .buildBody(msg) as Record<string, unknown>
    expect(anthropicNoSchemaBody).not.toHaveProperty("output_config")
  })

  it("D4: Anthropic output_config.format.schema 剥离 $schema 与 $id 元字段", () => {
    const rawSchema: Record<string, unknown> = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "https://example.test/schemas/audit.json",
      type: "object",
      properties: { score: { type: "number" } },
      required: ["score"],
    }
    const body = getProviderConfig({ ...customConfig(), provider: "anthropic" })
      .buildBody([{ role: "user", content: "hi" }], { jsonSchema: rawSchema }) as {
      output_config?: { format?: { type?: string; schema?: Record<string, unknown> } }
    }
    expect(body.output_config?.format?.type).toBe("json_schema")
    expect(body.output_config?.format?.schema).not.toHaveProperty("$schema")
    expect(body.output_config?.format?.schema).not.toHaveProperty("$id")
    expect(body.output_config?.format?.schema).toEqual({
      type: "object",
      properties: { score: { type: "number" } },
      required: ["score"],
    })
  })
})

describe("D4: Ollama keep_alive OOM 冷却节流", () => {
  beforeEach(() => {
    resetModelHealthRegistry()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    resetModelHealthRegistry()
  })

  it("Ollama 在 OOM keepalive 冷却期内注入 keep_alive: 0，并在 reset 与过期后恢复省略", () => {
    const t0 = 1_000_000
    vi.setSystemTime(t0)
    const ollamaCfg = { ...customConfig(), provider: "ollama" as const, model: "qwen3:8b" }
    const msg = [{ role: "user" as const, content: "hi" }]

    expect(getProviderConfig(ollamaCfg).buildBody(msg)).not.toHaveProperty("keep_alive")

    defaultModelHealthRegistry.recordOomPromptLimit("ollama", "qwen3:8b", 4096, { now: t0 })
    expect((getProviderConfig(ollamaCfg).buildBody(msg) as Record<string, unknown>).keep_alive).toBe(0)

    const otherModelCfg = { ...customConfig(), provider: "ollama" as const, model: "qwen3:14b" }
    expect(getProviderConfig(otherModelCfg).buildBody(msg)).not.toHaveProperty("keep_alive")

    vi.setSystemTime(t0 + DEFAULT_KEEPALIVE_COOLDOWN_MS)
    expect(getProviderConfig(ollamaCfg).buildBody(msg)).not.toHaveProperty("keep_alive")

    const t1 = t0 + DEFAULT_KEEPALIVE_COOLDOWN_MS + 100
    vi.setSystemTime(t1)
    defaultModelHealthRegistry.recordOomPromptLimit("ollama", "qwen3:8b", 4096, { now: t1 })
    expect((getProviderConfig(ollamaCfg).buildBody(msg) as Record<string, unknown>).keep_alive).toBe(0)

    resetModelHealthRegistry()
    expect(getProviderConfig(ollamaCfg).buildBody(msg)).not.toHaveProperty("keep_alive")
  })
})

describe("MOD-18 PBT: llm-providers fast-check 不变量", () => {
  it("OpenAI 出站白名单清洗永不泄漏 traceRunId / promptCacheKey / jsonSchema 等内部字段", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 32 }),
        fc.string({ minLength: 1, maxLength: 32 }),
        fc.stringMatching(/^[a-zA-Z][a-zA-Z0-9_]{2,15}$/),
        fc.string({ maxLength: 20 }),
        (traceRunId, promptCacheKey, rogueKey, rogueVal) => {
          const safeRogueKey = ["model", "messages", "stream", "prompt_cache_key", "response_format", "temperature"].includes(rogueKey)
            ? `extra_${rogueKey}`
            : rogueKey
          const overrides = {
            traceRunId,
            promptCacheKey,
            jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
            toolChoice: "auto",
            reasoning: { mode: "high" as const },
            [safeRogueKey]: rogueVal,
          } as import("./llm-providers").RequestOverrides

          const body = getProviderConfig({
            ...customConfig(),
            provider: "openai",
            model: "gpt-4o",
          }).buildBody([{ role: "user", content: "hi" }], overrides) as Record<string, unknown>

          expect(body).not.toHaveProperty("traceRunId")
          expect(body).not.toHaveProperty("promptCacheKey")
          expect(body).not.toHaveProperty("jsonSchema")
          expect(body).not.toHaveProperty("toolChoice")
          expect(body).not.toHaveProperty("reasoning")
          expect(body).not.toHaveProperty(safeRogueKey)
          if (promptCacheKey.trim().length > 0) {
            expect(body.prompt_cache_key).toBe(promptCacheKey.trim())
          } else {
            expect(body).not.toHaveProperty("prompt_cache_key")
          }
        },
      ),
      { numRuns: 80 },
    )
  })

  it("RequestOverrides.jsonSchema 跨 OpenAI / Responses / Ollama / Google 适配恒保留 required 与 properties 键", () => {
    const fieldNameArb = fc.stringMatching(/^[a-z][a-zA-Z0-9_]{1,12}$/)
    fc.assert(
      fc.property(
        fc.uniqueArray(fieldNameArb, { minLength: 1, maxLength: 6 }),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }),
        (fields, reqMask) => {
          const properties: Record<string, unknown> = {}
          for (const f of fields) properties[f] = { type: "string" }
          const required = fields.filter((_, idx) => reqMask[idx % reqMask.length])
          const schema: Record<string, unknown> = {
            $schema: "https://json-schema.org/draft/2020-12/schema",
            type: "object",
            additionalProperties: false,
            properties,
            required,
          }
          const msg = [{ role: "user" as const, content: "extract" }]

          const openAiBody = getProviderConfig({ ...customConfig(), provider: "openai", model: "gpt-4o" })
            .buildBody(msg, { jsonSchema: schema }) as { response_format?: { type?: string; json_schema?: { schema?: { required?: string[]; properties?: Record<string, unknown> } } } }
          expect(openAiBody.response_format?.type).toBe("json_schema")
          expect(openAiBody.response_format?.json_schema?.schema?.required).toEqual(required)
          expect(Object.keys(openAiBody.response_format?.json_schema?.schema?.properties ?? {})).toEqual(fields)

          const respBody = getProviderConfig(customConfig({ apiMode: "responses", model: "gpt-5.4" }))
            .buildBody(msg, { jsonSchema: schema }) as { text?: { format?: { type?: string; schema?: { required?: string[]; properties?: Record<string, unknown> } } } }
          expect(respBody.text?.format?.type).toBe("json_schema")
          expect(respBody.text?.format?.schema?.required).toEqual(required)
          expect(Object.keys(respBody.text?.format?.schema?.properties ?? {})).toEqual(fields)

          const ollamaBody = getProviderConfig({ ...customConfig(), provider: "ollama" })
            .buildBody(msg, { jsonSchema: schema }) as { format?: { required?: string[]; properties?: Record<string, unknown> } }
          expect(ollamaBody.format?.required).toEqual(required)
          expect(Object.keys(ollamaBody.format?.properties ?? {})).toEqual(fields)

          const googleBody = getProviderConfig({ ...customConfig(), provider: "google" })
            .buildBody(msg, { jsonSchema: schema }) as { generationConfig?: { responseMimeType?: string; responseSchema?: { required?: string[]; properties?: Record<string, unknown> } } }
          expect(googleBody.generationConfig?.responseMimeType).toBe("application/json")
          expect(googleBody.generationConfig?.responseSchema?.required).toEqual(required)
          expect(Object.keys(googleBody.generationConfig?.responseSchema?.properties ?? {})).toEqual(fields)
          expect(googleBody.generationConfig?.responseSchema).not.toHaveProperty("additionalProperties")
        },
      ),
      { numRuns: 60 },
    )
  })

  it("resolvePromptCacheStrategy 与 promptCacheTraceLabel 对任意 provider/apiMode 组合保持确定性与值域不变量", () => {
    const providerArb = fc.constantFrom<LlmConfig["provider"]>(
      "openai", "anthropic", "google", "azure", "ollama", "minimax",
      "custom", "claude-code", "codex-cli", "antigravity-cli", "cursor-cli",
    )
    const apiModeArb = fc.constantFrom<LlmConfig["apiMode"]>(
      undefined, "chat_completions", "responses", "anthropic_messages",
    )
    fc.assert(
      fc.property(providerArb, apiModeArb, (provider, apiMode) => {
        const s1 = resolvePromptCacheStrategy({ provider, apiMode })
        const s2 = resolvePromptCacheStrategy({ provider, apiMode })
        expect(s1).toBe(s2)
        expect(["explicit", "implicit", "none"]).toContain(s1)
        expect(promptCacheTraceLabel({ provider, apiMode })).toBe(`${provider}:${s1}`)
      }),
      { numRuns: 80 },
    )
  })
})

describe("TC-003：工具转换 WeakMap 缓存与 Google 纯文本工具输出快速路径", () => {
  it("Google 纯文本工具输出不触发 JSON.parse 异常或 logger.warn，合法 JSON 对象仍正常解析", () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    try {
      const provider = getProviderConfig({
        ...customConfig(),
        provider: "google",
        model: "gemini-2.5-pro",
      })
      const body = provider.buildBody([
        { role: "user", content: "查章节" },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "c1", type: "function", function: { name: "read_chapter", arguments: "{}" } },
            { id: "c2", type: "function", function: { name: "get_stats", arguments: "{}" } },
          ],
        },
        { role: "tool", content: "工具证据 ID：ev-1\n第一章正文内容", tool_call_id: "c1", name: "read_chapter" },
        { role: "tool", content: "{\"count\":42,\"ok\":true}", tool_call_id: "c2", name: "get_stats" },
      ]) as { contents: Array<{ role: string; parts: Array<{ functionResponse?: { name: string; response: unknown } }> }> }

      expect(warnSpy).not.toHaveBeenCalled()
      const toolParts = body.contents.flatMap((c) => c.parts).filter((p) => p.functionResponse)
      expect(toolParts[0]?.functionResponse?.response).toEqual({ result: "工具证据 ID：ev-1\n第一章正文内容" })
      expect(toolParts[1]?.functionResponse?.response).toEqual({ count: 42, ok: true })
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("Anthropic/Google/Responses 复用同一 tools 数组命中缓存，且 Anthropic 4 断点裁剪不污染缓存对象", () => {
    const sharedTools = [
      {
        type: "function" as const,
        function: {
          name: "read_chapter",
          description: "读章节",
          parameters: { type: "object", properties: { chapter: { type: "integer" } }, required: ["chapter"] },
        },
      },
    ]

    const anthropic = getProviderConfig({
      ...customConfig(),
      provider: "anthropic",
      model: "claude-sonnet-4-5",
    })
    // K-02: 按 Anthropic wire 实际评估顺序 tools -> system -> messages 保留前 4 个断点：
    // 1 个末尾 tool + 前 3 个 system 保留，第 4 个 system 断点被裁剪，末尾 tool 断点仍保留
    const heavySystem = [
      { type: "text" as const, text: "s1", cacheControl: true },
      { type: "text" as const, text: "gap1" },
      { type: "text" as const, text: "s2", cacheControl: true },
      { type: "text" as const, text: "gap2" },
      { type: "text" as const, text: "s3", cacheControl: true },
      { type: "text" as const, text: "gap3" },
      { type: "text" as const, text: "s4", cacheControl: true },
    ]
    const clampedBody = anthropic.buildBody(
      [
        { role: "system", content: heavySystem },
        { role: "user", content: "hi" },
      ],
      { tools: sharedTools },
    ) as { tools?: Array<{ cache_control?: unknown }>; system?: Array<{ text: string; cache_control?: unknown }> }
    expect(clampedBody.tools?.[0]?.cache_control).toEqual({ type: "ephemeral" })
    expect(clampedBody.system?.filter((b) => Boolean(b.cache_control)).map((b) => b.text)).toEqual(["s1", "s2", "s3"])

    // K-02: tools(1) + system(2) + messages(3) → 保留 tools + 2 system + 最新滚动尾 message，裁中间陈旧断点
    const clampedWithMessages = anthropic.buildBody(
      [
        {
          role: "system",
          content: [
            { type: "text", text: "sysA", cacheControl: true },
            { type: "text", text: "sep" },
            { type: "text", text: "sysB", cacheControl: true },
          ],
        },
        { role: "user", content: [{ type: "text", text: "m1", cacheControl: true }] },
        { role: "assistant", content: [{ type: "text", text: "m2", cacheControl: true }] },
        { role: "user", content: [{ type: "text", text: "m3-tail", cacheControl: true }] },
      ],
      { tools: sharedTools },
    ) as {
      tools?: Array<{ cache_control?: unknown }>
      system?: Array<{ text: string; cache_control?: unknown }>
      messages?: Array<{ content: Array<{ text: string; cache_control?: unknown }> }>
    }
    expect(clampedWithMessages.tools?.[0]?.cache_control).toEqual({ type: "ephemeral" })
    expect(clampedWithMessages.system?.filter((b) => Boolean(b.cache_control)).map((b) => b.text)).toEqual(["sysA", "sysB"])
    expect(clampedWithMessages.messages?.[0]?.content[0]?.cache_control).toBeUndefined()
    expect(clampedWithMessages.messages?.[1]?.content[0]?.cache_control).toBeUndefined()
    expect(clampedWithMessages.messages?.[2]?.content[0]?.cache_control).toEqual({ type: "ephemeral" })

    // 下一轮无超限断点时复用同一 sharedTools，仍必须带回 cache_control（证明缓存未被污染）
    const normalBody = anthropic.buildBody(
      [{ role: "user", content: "hi" }],
      { tools: sharedTools },
    ) as { tools?: Array<{ cache_control?: unknown }> }
    expect(normalBody.tools?.[0]?.cache_control).toEqual({ type: "ephemeral" })

    // Google 与 Responses 同样对同一 sharedTools 多次构建返回等价工具定义
    const google = getProviderConfig({ ...customConfig(), provider: "google", model: "gemini-2.5-pro" })
    const g1 = google.buildBody([{ role: "user", content: "hi" }], { tools: sharedTools }) as { tools?: unknown }
    const g2 = google.buildBody([{ role: "user", content: "hi" }], { tools: sharedTools }) as { tools?: unknown }
    expect(g2.tools).toEqual(g1.tools)

    const responses = getProviderConfig(customConfig({ apiMode: "responses", model: "gpt-5.4" }))
    const r1 = responses.buildBody([{ role: "user", content: "hi" }], { tools: sharedTools }) as { tools?: unknown }
    const r2 = responses.buildBody([{ role: "user", content: "hi" }], { tools: sharedTools }) as { tools?: unknown }
    expect(r2.tools).toEqual(r1.tools)
  })

  it("REV-043: 同长度工具数组原地替换元素或改写定义字段时自动失效 WeakMap 缓存", () => {
    const mutableTools: Array<{
      type: "function"
      function: { name: string; description: string; parameters: Record<string, unknown> }
    }> = [
      {
        type: "function",
        function: {
          name: "tool_v1",
          description: "旧描述",
          parameters: { type: "object", properties: { a: { type: "string" } } },
        },
      },
    ]

    const anthropic = getProviderConfig({ ...customConfig(), provider: "anthropic", model: "claude-sonnet-4-5" })
    const google = getProviderConfig({ ...customConfig(), provider: "google", model: "gemini-2.5-pro" })
    const responses = getProviderConfig(customConfig({ apiMode: "responses", model: "gpt-5.4" }))

    const a1 = anthropic.buildBody([{ role: "user", content: "hi" }], { tools: mutableTools }) as {
      tools: Array<{ name: string; description?: string }>
    }
    const g1 = google.buildBody([{ role: "user", content: "hi" }], { tools: mutableTools }) as {
      tools: Array<{ functionDeclarations: Array<{ name: string; description?: string }> }>
    }
    const r1 = responses.buildBody([{ role: "user", content: "hi" }], { tools: mutableTools }) as {
      tools: Array<{ name: string; description?: string }>
    }
    expect(a1.tools[0].name).toBe("tool_v1")
    expect(g1.tools[0].functionDeclarations[0].name).toBe("tool_v1")
    expect(r1.tools[0].name).toBe("tool_v1")

    // 1. 原地替换数组元素（length 保持为 1）
    mutableTools[0] = {
      type: "function",
      function: {
        name: "tool_v2",
        description: "替换后描述",
        parameters: { type: "object", properties: { b: { type: "number" } } },
      },
    }
    const a2 = anthropic.buildBody([{ role: "user", content: "hi" }], { tools: mutableTools }) as {
      tools: Array<{ name: string; description?: string }>
    }
    const g2 = google.buildBody([{ role: "user", content: "hi" }], { tools: mutableTools }) as {
      tools: Array<{ functionDeclarations: Array<{ name: string; description?: string }> }>
    }
    const r2 = responses.buildBody([{ role: "user", content: "hi" }], { tools: mutableTools }) as {
      tools: Array<{ name: string; description?: string }>
    }
    expect(a2.tools[0]).toMatchObject({ name: "tool_v2", description: "替换后描述" })
    expect(g2.tools[0].functionDeclarations[0]).toMatchObject({ name: "tool_v2", description: "替换后描述" })
    expect(r2.tools[0]).toMatchObject({ name: "tool_v2", description: "替换后描述" })

    // 2. 原地修改字段（数组与元素引用均未变）
    mutableTools[0].function.description = "原地更新描述"
    const a3 = anthropic.buildBody([{ role: "user", content: "hi" }], { tools: mutableTools }) as {
      tools: Array<{ name: string; description?: string }>
    }
    const g3 = google.buildBody([{ role: "user", content: "hi" }], { tools: mutableTools }) as {
      tools: Array<{ functionDeclarations: Array<{ name: string; description?: string }> }>
    }
    const r3 = responses.buildBody([{ role: "user", content: "hi" }], { tools: mutableTools }) as {
      tools: Array<{ name: string; description?: string }>
    }
    expect(a3.tools[0].description).toBe("原地更新描述")
    expect(g3.tools[0].functionDeclarations[0].description).toBe("原地更新描述")
    expect(r3.tools[0].description).toBe("原地更新描述")
  })

  it("resolvePromptCacheStrategy falls back to built-in provider switch when registry lookup misses", () => {
    registerPromptCacheStrategyLookup(() => undefined)
    try {
      expect(resolvePromptCacheStrategy({ provider: "anthropic" })).toBe("explicit")
      expect(resolvePromptCacheStrategy({ provider: "minimax" })).toBe("explicit")
      expect(resolvePromptCacheStrategy({ provider: "custom", apiMode: "anthropic_messages" })).toBe("explicit")
      expect(resolvePromptCacheStrategy({ provider: "custom" })).toBe("implicit")
      expect(resolvePromptCacheStrategy({ provider: "openai" })).toBe("implicit")
      expect(resolvePromptCacheStrategy({ provider: "azure" })).toBe("implicit")
      expect(resolvePromptCacheStrategy({ provider: "google" })).toBe("implicit")
      expect(resolvePromptCacheStrategy({ provider: "cursor-cli" })).toBe("implicit")
      expect(resolvePromptCacheStrategy({ provider: "ollama" })).toBe("none")
      expect(resolvePromptCacheStrategy({ provider: "claude-code" })).toBe("none")
      expect(resolvePromptCacheStrategy({ provider: "codex-cli" })).toBe("none")
      expect(resolvePromptCacheStrategy({ provider: "antigravity-cli" })).toBe("none")
      expect(
        resolvePromptCacheStrategy({
          provider: "unknown-fallback-provider" as unknown as LlmConfig["provider"],
        }),
      ).toBe("none")
    } finally {
      registerPromptCacheStrategyLookup((config) => {
        const reg = defaultRegistry.get(config.provider)
        if (!reg?.promptCacheStrategy) return undefined
        return typeof reg.promptCacheStrategy === "function"
          ? reg.promptCacheStrategy(config)
          : reg.promptCacheStrategy
      })
    }
  })

  it("BUG-04 回归：OpenAI 兼容请求体在多轮 assistant 工具消息中保留 reasoning_content", () => {
    const body = getProviderConfig(
      customConfig({ apiMode: "chat_completions", model: "deepseek-v4.1-flash", customEndpoint: "https://cpa.nikoniko.tech/v1" }),
    ).buildBody([
      { role: "user", content: "检查设定" },
      {
        role: "assistant",
        content: "",
        reasoning_content: "先查阅人物卡再回答",
        tool_calls: [{ id: "tc-1", type: "function", function: { name: "canon_query", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "tc-1", content: "ok" },
    ]) as { messages: Array<{ role: string; reasoning_content?: string }> }
    expect(body.messages[1]?.reasoning_content).toBe("先查阅人物卡再回答")
  })

  it("#195.2 Google: merges consecutive tool turns, resolves callId->toolName, skips thinkingBudget:0 on mandatory-thinking models, and serializes toolChoice", () => {
    const sampleTools = [
      { type: "function", function: { name: "search_canon", parameters: { type: "object", properties: {} } } },
      { type: "function", function: { name: "read_chapter", parameters: { type: "object", properties: {} } } },
    ]
    const body = buildGoogleBody(
      [
        { role: "user", content: "查一下设定和第 1 章" },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "call-1", function: { name: "search_canon", arguments: "{}" } },
            { id: "call-2", function: { name: "read_chapter", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call-1", content: '{"ok":1}' },
        { role: "tool", tool_call_id: "call-2", content: '{"ok":2}' },
      ],
      {
        tools: sampleTools,
        toolChoice: { type: "function", function: { name: "search_canon" } },
        reasoning: { mode: "off" },
      },
      "gemini-2.5-pro",
    )

    const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>
    expect(contents).toHaveLength(3)
    expect(contents[2]).toEqual({
      role: "user",
      parts: [
        { functionResponse: { name: "search_canon", response: { ok: 1 } } },
        { functionResponse: { name: "read_chapter", response: { ok: 2 } } },
      ],
    })
    expect(body.toolConfig).toEqual({
      functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["search_canon"] },
    })
    // gemini-2.5-pro / gemini-3* 强制思考模型在 reasoning.mode === "off" 时不得下发 thinkingBudget: 0
    expect(body.generationConfig).toBeUndefined()
    for (const mandatoryModel of ["gemini-2.5-pro-preview-05-06", "GEMINI-3-PRO", "gemini-3.5-flash"]) {
      const mandatoryBody = buildGoogleBody(
        [{ role: "user", content: "hi" }],
        { reasoning: { mode: "off" } },
        mandatoryModel,
      )
      expect(mandatoryBody.generationConfig).toBeUndefined()
    }
    const flashBody = buildGoogleBody(
      [{ role: "user", content: "hi" }],
      { reasoning: { mode: "off" } },
      "gemini-2.5-flash",
    )
    expect((flashBody.generationConfig as Record<string, unknown>)?.thinkingConfig).toEqual({ thinkingBudget: 0 })

    // toolChoice 各种模式映射
    expect(buildGoogleBody([{ role: "user", content: "hi" }], { tools: sampleTools, toolChoice: "auto" }).toolConfig).toEqual({
      functionCallingConfig: { mode: "AUTO" },
    })
    expect(buildGoogleBody([{ role: "user", content: "hi" }], { tools: sampleTools, toolChoice: "none" }).toolConfig).toEqual({
      functionCallingConfig: { mode: "NONE" },
    })
    expect(buildGoogleBody([{ role: "user", content: "hi" }], { tools: sampleTools, toolChoice: "required" }).toolConfig).toEqual({
      functionCallingConfig: { mode: "ANY" },
    })
    expect(buildGoogleBody([{ role: "user", content: "hi" }], { tools: sampleTools, toolChoice: { name: "read_chapter" } }).toolConfig).toEqual({
      functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["read_chapter"] },
    })
    expect(buildGoogleBody([{ role: "user", content: "hi" }], { toolChoice: "required" }).toolConfig).toBeUndefined()
  })

  it("#195.2 Anthropic: clamps thinking budget below max_tokens ceiling and serializes toolChoice", () => {
    const sampleTools = [
      { type: "function", function: { name: "write_scene", parameters: { type: "object", properties: {} } } },
    ]
    const cfg = getProviderConfig({
      ...customConfig(),
      provider: "anthropic",
      apiKey: "sk-ant",
      model: "claude-sonnet-4-6",
      reasoning: { mode: "custom", budgetTokens: 80_000 },
    })
    const clampedBody = cfg.buildBody([{ role: "user", content: "hi" }], {
      max_tokens: 12_000,
      tools: sampleTools,
      toolChoice: "required",
    }) as { max_tokens: number; thinking: { budget_tokens: number }; tool_choice?: unknown }
    expect(clampedBody.thinking.budget_tokens).toBe(63_999)
    expect(clampedBody.max_tokens).toBe(64_000)
    expect(clampedBody.max_tokens).toBeGreaterThan(clampedBody.thinking.budget_tokens)
    expect(clampedBody.tool_choice).toEqual({ type: "any" })

    const zeroAnswerBody = getProviderConfig({
      ...customConfig(),
      provider: "anthropic",
      apiKey: "sk-ant",
      model: "claude-sonnet-4-6",
      reasoning: { mode: "medium" },
    }).buildBody([{ role: "user", content: "hi" }], { max_tokens: 0 }) as {
      max_tokens: number
      thinking: { budget_tokens: number }
    }
    expect(zeroAnswerBody.max_tokens).toBeGreaterThan(zeroAnswerBody.thinking.budget_tokens)

    const plainAnthropic = getProviderConfig({
      ...customConfig(),
      provider: "anthropic",
      apiKey: "sk-ant",
      model: "claude-sonnet-4-6",
      reasoning: { mode: "off" },
    })
    expect((plainAnthropic.buildBody([{ role: "user", content: "hi" }], { tools: sampleTools, toolChoice: "auto" }) as Record<string, unknown>).tool_choice).toEqual({ type: "auto" })
    expect((plainAnthropic.buildBody([{ role: "user", content: "hi" }], { tools: sampleTools, toolChoice: "none" }) as Record<string, unknown>).tool_choice).toEqual({ type: "none" })
    expect((plainAnthropic.buildBody([{ role: "user", content: "hi" }], { tools: sampleTools, toolChoice: { name: "write_scene" } }) as Record<string, unknown>).tool_choice).toEqual({ type: "tool", name: "write_scene" })
    expect((plainAnthropic.buildBody([{ role: "user", content: "hi" }], { tools: sampleTools, toolChoice: { type: "function", function: { name: "write_scene" } } }) as Record<string, unknown>).tool_choice).toEqual({ type: "tool", name: "write_scene" })
    expect((plainAnthropic.buildBody([{ role: "user", content: "hi" }], { toolChoice: "required" }) as Record<string, unknown>).tool_choice).toBeUndefined()
  })
})
