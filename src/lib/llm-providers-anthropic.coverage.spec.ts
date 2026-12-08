// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { LlmConfig } from "@/types/app-config"
import type { ChatMessage } from "./llm-providers-shared"
import { buildAnthropicBodyWithReasoning } from "./llm-providers-anthropic"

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
})
