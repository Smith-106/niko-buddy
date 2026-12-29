// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { afterEach, describe, expect, it } from "vitest"
import {
  buildStrictDowngradeScopeKey,
  defaultStrictToolDowngradeRegistry,
  extractPreferredJsonText,
  isImplicitReasoningModel,
  isStrictSchemaRejectionError,
  tryStripStrictSchemaFromBody,
} from "./llm-strict-schema-downgrade"
import { applyResilienceOverrides, parseJsonResponseWithGate, SalvageGateError } from "./llm-client"
import { resolveUtilityReasoningHeadroom } from "./llm-resilience"

describe("W0-4: strict schema sticky downgrade, implicit reasoning headroom & multi-block JSON", () => {
  afterEach(() => {
    defaultStrictToolDowngradeRegistry.clear()
  })

  it("defaultStrictToolDowngradeRegistry remembers downgrades per session with TTL and clear", () => {
    const reg = defaultStrictToolDowngradeRegistry
    const key1 = buildStrictDowngradeScopeKey({ provider: "anthropic", model: "claude-sonnet-4" }, "sess-1")
    const key2 = buildStrictDowngradeScopeKey({ provider: "anthropic", model: "claude-sonnet-4" }, "sess-2")
    const endpointKey = buildStrictDowngradeScopeKey({
      provider: "custom",
      model: "claude-sonnet-4",
      customEndpoint: "https://relay.example.com",
    })
    expect(endpointKey).toContain("endpoint::custom::claude-sonnet-4")

    expect(reg.isDowngraded(key1, 100)).toBe(false)
    reg.recordDowngrade(key1, "schema_enforcement_failed", 100)
    expect(reg.isDowngraded(key1, 500)).toBe(true)
    // TTL (1h = 3_600_000ms) 后自动过期
    expect(reg.isDowngraded(key1, 100 + 3_600_000)).toBe(false)

    reg.recordDowngrade(key1, "err1", 2000)
    reg.recordDowngrade(key2, "err2", 2001)
    expect(reg.size(2005)).toBe(2)
    reg.clear(key2)
    expect(reg.isDowngraded(key2, 2005)).toBe(false)
    reg.clear()
    expect(reg.size(2005)).toBe(0)
  })

  it("isStrictSchemaRejectionError detects schema_enforcement_failed and 400 strict schema rejections", () => {
    expect(isStrictSchemaRejectionError(200, "schema_enforcement_failed")).toBe(true)
    expect(isStrictSchemaRejectionError(400, "HTTP 400: output_config is not supported on this proxy")).toBe(true)
    expect(isStrictSchemaRejectionError(400, "strict tool schema grammar too complex")).toBe(true)
    expect(isStrictSchemaRejectionError(500, "strict tool schema grammar too complex")).toBe(false)
    expect(isStrictSchemaRejectionError(400, "invalid api key")).toBe(false)
  })

  it("tryStripStrictSchemaFromBody removes output_config and strict flags cleanly", () => {
    const raw = JSON.stringify({
      model: "claude-sonnet-4",
      output_config: { format: { type: "json_schema", schema: { type: "object" } } },
      tools: [
        { name: "t1", strict: true, input_schema: { type: "object" } },
        { type: "function", function: { name: "t2", strict: true, parameters: {} } },
      ],
      response_format: { type: "json_schema", json_schema: { name: "out", strict: true, schema: {} } },
    })
    const stripped = tryStripStrictSchemaFromBody(raw)
    expect(stripped?.stripped).toBe(true)
    const parsed = JSON.parse(stripped!.nextBody) as Record<string, unknown>
    expect(parsed).not.toHaveProperty("output_config")
    const tools = parsed.tools as Array<Record<string, unknown>>
    expect(tools[0]).not.toHaveProperty("strict")
    expect((tools[1].function as Record<string, unknown>)).not.toHaveProperty("strict")
    expect(
      ((parsed.response_format as Record<string, unknown>).json_schema as Record<string, unknown>).strict,
    ).toBe(false)

    expect(tryStripStrictSchemaFromBody(JSON.stringify({ model: "gpt-4o" }))).toBeNull()
    expect(tryStripStrictSchemaFromBody("{invalid")).toBeNull()
  })

  it("grants >= 8192 utility headroom for implicit thinking models in auto mode and fixes custom+anthropic_messages", () => {
    expect(isImplicitReasoningModel("deepseek-r1")).toBe(true)
    expect(isImplicitReasoningModel("deepseek-reasoner")).toBe(true)
    expect(isImplicitReasoningModel("o3-mini")).toBe(true)
    expect(isImplicitReasoningModel("o4-mini")).toBe(true)
    expect(isImplicitReasoningModel("gemini-2.5-pro")).toBe(true)
    expect(isImplicitReasoningModel("claude-3-7-sonnet-thinking")).toBe(true)
    expect(isImplicitReasoningModel("gpt-4o")).toBe(false)

    // auto + 隐式思考模型 → review/critique/extraction 总预算 >= 8192
    expect(resolveUtilityReasoningHeadroom({ mode: "auto" }, "deepseek-r1", "review")).toBeGreaterThanOrEqual(6144)
    const r1Review = applyResilienceOverrides(
      { provider: "custom", apiMode: "chat_completions", model: "deepseek-r1", reasoning: { mode: "auto" } },
      { utilityRole: "review" },
    )
    expect(r1Review?.max_tokens).toBeGreaterThanOrEqual(8192)

    const r1Extract = applyResilienceOverrides(
      { provider: "custom", apiMode: "chat_completions", model: "o3-mini", reasoning: { mode: "auto" } },
      { utilityRole: "extraction" },
    )
    expect(r1Extract?.max_tokens).toBeGreaterThanOrEqual(8192)

    // custom + anthropic_messages 同样不重复叠加 headroom（由 buildAnthropicBodyWithReasoning 内部叠加）
    const customAnthropic = applyResilienceOverrides(
      { provider: "custom", apiMode: "anthropic_messages", model: "claude-sonnet-4", reasoning: { mode: "high" } },
      { utilityRole: "review" },
    )
    expect(customAnthropic?.max_tokens).toBe(2048)
  })

  it("prefers last non-empty text block for structured JSON while preserving P0 Fail-Closed gate", () => {
    const blocks = [
      { type: "text", text: "下面是我对本章一致性的初步思考说明。" },
      { type: "text", text: "   " },
      { type: "text", text: '{"passed":true,"issues":[]}' },
    ]
    expect(extractPreferredJsonText(blocks)).toBe('{"passed":true,"issues":[]}')
    const parsed = parseJsonResponseWithGate<{ passed: boolean }>(blocks, "P0", "consistency")
    expect(parsed.value.passed).toBe(true)
    expect(parsed.salvaged).toBe(false)

    // P0 红线不可松动：末块截断 JSON 在 P0 必须 Fail-Closed 抛出 SalvageGateError
    const truncatedBlocks = [
      { type: "text", text: "分析中" },
      { type: "text", text: '{"passed":true,"issues":[{"msg":"未闭合' },
    ]
    expect(() => parseJsonResponseWithGate(truncatedBlocks, "P0", "consistency")).toThrow(SalvageGateError)
  })

  it("covers registry capacity eviction, empty scope/inputs, and multi-block fallbacks", () => {
    const reg = defaultStrictToolDowngradeRegistry
    expect(reg.isDowngraded("")).toBe(false)
    expect(reg.recordDowngrade("   ", "empty")).toBeNull()
    // 覆盖已有 key 刷新 + TTL prune + 10,000 容量上限 FIFO 淘汰
    reg.recordDowngrade("k-dup", "r1", 100)
    reg.recordDowngrade("k-dup", "r2", 150)
    expect(reg.isDowngraded("k-dup", 200)).toBe(true)
    for (let i = 0; i < 10_001; i += 1) {
      reg.recordDowngrade(`cap-${i}`, "overflow", 1000 + i)
    }
    expect(reg.size(20_000)).toBeLessThanOrEqual(10_000)
    expect(reg.isDowngraded("k-dup", 20_000)).toBe(false)

    expect(isStrictSchemaRejectionError(400, "")).toBe(false)
    expect(isStrictSchemaRejectionError(undefined, "output_config invalid")).toBe(true)
    expect(isStrictSchemaRejectionError(422, "json_schema not supported")).toBe(true)
    reg.clear()
    reg.recordDowngrade("k-expire", "r1", 100)
    expect(reg.size(100 + 3_600_000)).toBe(0)
    reg.recordDowngrade("k-expire-2", "r2", 100)
    reg.recordDowngrade("k-fresh", "r3", 100 + 3_600_000)
    expect(reg.isDowngraded("k-expire-2", 100 + 3_600_000)).toBe(false)
    expect(reg.isDowngraded("k-fresh", 100 + 3_600_000)).toBe(true)
    expect(tryStripStrictSchemaFromBody(null)).toBeNull()
    expect(tryStripStrictSchemaFromBody("[]")).toBeNull()
    expect(tryStripStrictSchemaFromBody(JSON.stringify({ tools: [null, { name: "x" }], response_format: { json_schema: { strict: false } } }))).toBeNull()
    expect(isImplicitReasoningModel(undefined)).toBe(false)
    expect(isImplicitReasoningModel("   ")).toBe(false)
    expect(isImplicitReasoningModel("qwq-32b")).toBe(true)
    expect(isImplicitReasoningModel("qwen3-235b-thinking")).toBe(true)
    expect(isImplicitReasoningModel("gemini-2.5-flash-thinking")).toBe(true)

    expect(buildStrictDowngradeScopeKey({})).toBe("endpoint::::::")
    expect(buildStrictDowngradeScopeKey({}, "s1")).toBe("session::s1::::")
    expect(
      tryStripStrictSchemaFromBody(
        JSON.stringify({ tools: [{ name: "only_tool", strict: true }] }),
      )?.stripped,
    ).toBe(true)
    expect(
      tryStripStrictSchemaFromBody(
        JSON.stringify({ response_format: { json_schema: { name: "only_rf", strict: true } } }),
      )?.stripped,
    ).toBe(true)
    expect(
      tryStripStrictSchemaFromBody(JSON.stringify({ response_format: "not-obj" })),
    ).toBeNull()
    expect(
      tryStripStrictSchemaFromBody(JSON.stringify({ response_format: { json_schema: null } })),
    ).toBeNull()

    // #195.2: Responses API text.format.strict 同样降级为 false
    const responsesRaw = JSON.stringify({
      model: "gpt-5.4",
      input: [{ role: "user", content: "hi" }],
      text: { format: { type: "json_schema", name: "out", strict: true, schema: { type: "object" } } },
    })
    const responsesStripped = tryStripStrictSchemaFromBody(responsesRaw)
    expect(responsesStripped?.stripped).toBe(true)
    const parsedResponses = JSON.parse(responsesStripped!.nextBody) as {
      text: { format: { strict: boolean; name: string } }
    }
    expect(parsedResponses.text.format.strict).toBe(false)
    expect(parsedResponses.text.format.name).toBe("out")
    expect(tryStripStrictSchemaFromBody(JSON.stringify({ text: "not-obj" }))).toBeNull()
    expect(tryStripStrictSchemaFromBody(JSON.stringify({ text: { format: { strict: false } } }))).toBeNull()

    expect(extractPreferredJsonText("plain-str")).toBe("plain-str")
    expect(extractPreferredJsonText([])).toBe("")
    expect(
      extractPreferredJsonText([
        { type: "thinking", text: "ignored" },
        null as unknown as { type?: string; text?: string },
        { type: "text", text: "  " },
      ]),
    ).toBe("ignored  ")
  })
})
