// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { LlmConfig } from "@/types/app-config"
import type { ChatMessage } from "./llm-providers-shared"
import {
  ANTHROPIC_EXTENDED_CACHE_TTL_BETA,
  anthropicBodyUsesExtendedTtl,
  buildAnthropicBodyWithReasoning,
  buildAnthropicHeaders,
  resolveAnthropicCacheTtl,
} from "./llm-providers-anthropic"
import { getProviderConfig } from "./llm-providers"

function makeAnthropicConfig(overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    provider: "anthropic",
    apiKey: "sk-ant-test",
    model: "claude-sonnet-4-5",
    ollamaUrl: "",
    customEndpoint: "",
    maxContextSize: 200_000,
    ...overrides,
  }
}

describe("llm-providers-anthropic coverage", () => {
  it("handles image-only/empty system messages, image blocks without cacheControl, and adjacent string merging", () => {
    const cfg = makeAnthropicConfig({ reasoning: { mode: "off" } })

    const imgOnlySystem = buildAnthropicBodyWithReasoning(cfg, [
      {
        role: "system",
        content: [{ type: "image", mediaType: "image/png", dataBase64: "AAAA" }],
      },
      { role: "user", content: "first" },
      { role: "user", content: "second" },
    ])
    expect(imgOnlySystem.system).toBeUndefined()
    expect(imgOnlySystem.messages).toEqual([
      { role: "user", content: "first\nsecond" },
    ])

    const emptyStrSystem = buildAnthropicBodyWithReasoning(cfg, [
      { role: "system", content: "" },
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image", mediaType: "image/jpeg", dataBase64: "BBBB" },
        ],
      },
    ])
    expect(emptyStrSystem.system).toBeUndefined()
    expect(emptyStrSystem.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "BBBB" } },
        ],
      },
    ])
  })

  it("handles invalid/minimal tools, invalid/non-object tool_calls arguments, missing tool_call id, and empty message skipping", () => {
    const cfg = makeAnthropicConfig({ reasoning: { mode: "off" } })

    const onlyInvalidTools = buildAnthropicBodyWithReasoning(
      cfg,
      [
        { role: "user", content: "" },
        { role: "assistant", content: [] },
        { role: "user", content: "hi" },
      ],
      {
        tools: [null, {}, { type: "function", function: {} }],
      },
    )
    expect(onlyInvalidTools.tools).toBeUndefined()
    expect(onlyInvalidTools.messages).toEqual([{ role: "user", content: "hi" }])

    const body = buildAnthropicBodyWithReasoning(
      cfg,
      [
        { role: "user", content: "run tools" },
        {
          role: "assistant",
          content: "calling string",
          tool_calls: [
            { function: { name: "arr_args", arguments: "[1,2,3]" } },
            { id: "tc-bad", function: { name: "bad_json", arguments: "{invalid" } },
          ],
        },
        {
          role: "tool",
          content: [
            { type: "text", text: "result-text" },
            { type: "image", mediaType: "image/png", dataBase64: "CCCC" },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "calling block", cacheControl: true }],
          tool_calls: [
            { id: "tc-2", function: { name: "minimal", arguments: "{\"k\":1}" } },
          ],
        },
        { role: "user", content: "before trailing tool" },
        { role: "tool", tool_call_id: "tc-2", content: "tail-result" },
      ],
      {
        tools: [
          { type: "function", function: {} },
          { type: "function", function: { name: "minimal" } },
        ],
      },
    )

    expect(body.tools).toEqual([
      {
        name: "minimal",
        input_schema: { type: "object", properties: {} },
        cache_control: { type: "ephemeral" },
      },
    ])

    const msgs = body.messages as Array<{ role: string; content: unknown }>
    expect(msgs[1]).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "calling string" },
        { type: "tool_use", id: "toolu_arr_args", name: "arr_args", input: {} },
        { type: "tool_use", id: "tc-bad", name: "bad_json", input: {} },
      ],
    })
    expect(msgs[2]).toEqual({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "", content: "result-text" },
      ],
    })
    expect(msgs[3]).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "calling block", cache_control: { type: "ephemeral" } },
        { type: "tool_use", id: "tc-2", name: "minimal", input: { k: 1 } },
      ],
    })
    expect(msgs[4]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "before trailing tool" },
        { type: "tool_result", tool_use_id: "tc-2", content: "tail-result" },
      ],
    })
  })

  it("handles thinking_blocks missing optional fields and array content on thinking assistant turns", () => {
    const cfg = makeAnthropicConfig({ reasoning: { mode: "high" } })
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: [
          { type: "image", mediaType: "image/png", dataBase64: "IMG" },
        ],
      },
      {
        role: "system",
        content: [
          { type: "text", text: "cached-prefix", cacheControl: true },
          { type: "text", text: "more-cached", cacheControl: true },
        ],
      },
      { role: "user", content: "think please" },
      {
        role: "assistant",
        content: [{ type: "text", text: "array answer", cacheControl: true }],
        thinking_blocks: [
          { type: "redacted_thinking" },
          { type: "thinking" },
        ],
      },
    ]

    const body = buildAnthropicBodyWithReasoning(cfg, messages)
    expect(body.system).toEqual([
      { type: "text", text: "cached-prefixmore-cached", cache_control: { type: "ephemeral" } },
    ])
    const msgs = body.messages as Array<{ role: string; content: unknown }>
    expect(msgs[1]).toEqual({
      role: "assistant",
      content: [
        { type: "redacted_thinking", data: "" },
        { type: "thinking", thinking: "", signature: "" },
        { type: "text", text: "array answer", cache_control: { type: "ephemeral" } },
      ],
    })
  })

  it("emits 1h TTL cache_control + extended-cache-ttl beta header for official Anthropic & compatible custom endpoints", () => {
    const officialCfg = makeAnthropicConfig({ promptCacheTtl: "1h", reasoning: { mode: "off" } })
    const provider = getProviderConfig(officialCfg)
    expect(provider.headers["anthropic-beta"]).toBe(ANTHROPIC_EXTENDED_CACHE_TTL_BETA)

    const body = provider.buildBody(
      [
        { role: "system", content: [{ type: "text", text: "stable-sys", cacheControl: true }] },
        { role: "user", content: [{ type: "text", text: "stable-user", cacheControl: true }] },
        {
          role: "assistant",
          content: "run",
          tool_calls: [{ id: "tc-1", function: { name: "lookup", arguments: "{}" } }],
        },
        {
          role: "tool",
          tool_call_id: "tc-1",
          content: [{ type: "text", text: "tool-out", cacheControl: true }],
        },
      ],
      {
        tools: [{ type: "function", function: { name: "lookup" } }],
      },
    ) as Record<string, unknown>

    expect(body.system).toEqual([
      { type: "text", text: "stable-sys", cache_control: { type: "ephemeral", ttl: "1h" } },
    ])
    expect(body.tools).toEqual([
      {
        name: "lookup",
        input_schema: { type: "object", properties: {} },
        cache_control: { type: "ephemeral", ttl: "1h" },
      },
    ])
    const msgs = body.messages as Array<{ role: string; content: unknown }>
    expect(msgs[0]).toEqual({
      role: "user",
      content: [{ type: "text", text: "stable-user", cache_control: { type: "ephemeral", ttl: "1h" } }],
    })
    expect(msgs[2]).toEqual({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "tc-1",
          content: "tool-out",
          cache_control: { type: "ephemeral", ttl: "1h" },
        },
      ],
    })

    // 自定义兼容直连端点（非 Bearer 网关）同样启用 1h
    const customDirect = getProviderConfig({
      ...officialCfg,
      provider: "custom",
      apiMode: "anthropic_messages",
      customEndpoint: "https://proxy.example.com",
    })
    expect(customDirect.headers["anthropic-beta"]).toBe(ANTHROPIC_EXTENDED_CACHE_TTL_BETA)
  })

  it("keeps default 5m wire shape untouched and safely downgrades bearer-compat gateways (MiniMax / DashScope) to 5m", () => {
    const defaultCfg = makeAnthropicConfig({ reasoning: { mode: "off" } })
    const defaultProvider = getProviderConfig(defaultCfg)
    expect(defaultProvider.headers["anthropic-beta"]).toBeUndefined()
    expect(resolveAnthropicCacheTtl(defaultCfg)).toBe("5m")

    const minimaxCfg = makeAnthropicConfig({
      provider: "minimax",
      promptCacheTtl: "1h",
      customEndpoint: "https://api.minimax.io/anthropic",
    })
    expect(resolveAnthropicCacheTtl(minimaxCfg)).toBe("5m")
    const minimaxProvider = getProviderConfig(minimaxCfg)
    expect(minimaxProvider.headers["anthropic-beta"]).toBeUndefined()
    const minimaxBody = minimaxProvider.buildBody([
      { role: "system", content: [{ type: "text", text: "sys", cacheControl: true }] },
      { role: "user", content: "hi" },
    ]) as Record<string, unknown>
    expect(minimaxBody.system).toEqual([
      { type: "text", text: "sys", cache_control: { type: "ephemeral" } },
    ])

    const dashscopeCfg = makeAnthropicConfig({
      provider: "custom",
      apiMode: "anthropic_messages",
      promptCacheTtl: "1h",
      customEndpoint: "https://coding.dashscope.aliyuncs.com/apps/anthropic",
    })
    expect(resolveAnthropicCacheTtl(dashscopeCfg)).toBe("5m")
    expect(
      buildAnthropicHeaders("sk-test", "https://coding.dashscope.aliyuncs.com/apps/anthropic/v1/messages", {
        promptCacheTtl: "1h",
      })["anthropic-beta"],
    ).toBeUndefined()
  })

  it("K-01: dynamically emits anthropic-beta via buildHeaders on per-request 1h override and enforces per-block TTL ordering", () => {
    const default5mCfg = makeAnthropicConfig({ promptCacheTtl: "5m", reasoning: { mode: "off" } })
    const provider = getProviderConfig(default5mCfg)
    // 静态 headers 仍无 beta（5m 零漂移）
    expect(provider.headers["anthropic-beta"]).toBeUndefined()

    // 请求级 override 升级至 1h，且尾部滚动块显式降级 5m
    const overrideBody = provider.buildBody(
      [
        { role: "system", content: [{ type: "text", text: "sys-canon", cacheControl: true }] },
        { role: "user", content: [{ type: "text", text: "tail-bp4", cacheControl: true, cacheTtl: "5m" }] },
      ],
      {
        promptCacheTtl: "1h",
        workspaceRole: "main_control",
        tools: [{ type: "function", function: { name: "lookup" } }],
      },
    ) as Record<string, unknown>

    // workspaceRole 绝不进入 wire payload
    expect(JSON.stringify(overrideBody)).not.toContain("workspaceRole")
    expect(overrideBody.tools).toEqual([
      {
        name: "lookup",
        input_schema: { type: "object", properties: {} },
        cache_control: { type: "ephemeral", ttl: "1h" },
      },
    ])
    expect(overrideBody.system).toEqual([
      { type: "text", text: "sys-canon", cache_control: { type: "ephemeral", ttl: "1h" } },
    ])
    expect((overrideBody.messages as Array<{ content: unknown }>)[0]?.content).toEqual([
      { type: "text", text: "tail-bp4", cache_control: { type: "ephemeral" } },
    ])

    // 动态 headers 必须自动附带 extended-cache-ttl beta
    const dynamicHeaders = provider.buildHeaders?.(overrideBody, { promptCacheTtl: "1h" })
    expect(dynamicHeaders?.["anthropic-beta"]).toBe(ANTHROPIC_EXTENDED_CACHE_TTL_BETA)

    // 当默认 5m 请求无 1h 块时，buildHeaders 不带 beta
    const plain5mBody = provider.buildBody([
      { role: "system", content: [{ type: "text", text: "sys", cacheControl: true }] },
      { role: "user", content: "hi" },
    ])
    expect(provider.buildHeaders?.(plain5mBody)?.["anthropic-beta"]).toBeUndefined()

    // 长 TTL 在前、短 TTL 在后：若 system 显式 5m，后面的 1h message 自动降级为 5m
    const orderedBody = provider.buildBody(
      [
        { role: "system", content: [{ type: "text", text: "short-sys", cacheControl: true, cacheTtl: "5m" }] },
        { role: "user", content: [{ type: "text", text: "late-1h", cacheControl: true, cacheTtl: "1h" }] },
      ],
      { promptCacheTtl: "1h" },
    ) as { system?: Array<{ cache_control?: unknown }>; messages?: Array<{ content: Array<{ cache_control?: unknown }> }> }
    expect(orderedBody.system?.[0]?.cache_control).toEqual({ type: "ephemeral" })
    expect(orderedBody.messages?.[0]?.content?.[0]?.cache_control).toEqual({ type: "ephemeral" })
    expect(provider.buildHeaders?.(orderedBody)?.["anthropic-beta"]).toBeUndefined()
  })

  it("anthropicBodyUsesExtendedTtl 覆盖非对象、tools/system/messages 命中与非命中分支", () => {
    expect(anthropicBodyUsesExtendedTtl(null)).toBe(false)
    expect(anthropicBodyUsesExtendedTtl("raw")).toBe(false)
    expect(anthropicBodyUsesExtendedTtl({})).toBe(false)
    expect(
      anthropicBodyUsesExtendedTtl({ tools: [null, { name: "t", cache_control: { type: "ephemeral", ttl: "1h" } }] }),
    ).toBe(true)
    expect(
      anthropicBodyUsesExtendedTtl({ system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }] }),
    ).toBe(true)
    expect(
      anthropicBodyUsesExtendedTtl({
        messages: [
          null,
          { role: "user", content: "plain" },
          { role: "user", content: [{ type: "text", text: "m", cache_control: { type: "ephemeral", ttl: "1h" } }] },
        ],
      }),
    ).toBe(true)
    expect(
      anthropicBodyUsesExtendedTtl({
        tools: [{ name: "t", cache_control: { type: "ephemeral" } }],
        system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: [{ type: "text", text: "m" }] }],
      }),
    ).toBe(false)
  })
})
