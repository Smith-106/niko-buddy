// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  DEFAULT_PROMPT_LIMIT_FLOOR_TOKENS,
  ModelHealthRegistry,
  assertSalvageAllowedForGate,
  computePromptLimitBackoff,
  isOutputTruncatedError,
  isPromptOverflowOrOomError,
  parseInputLengthLimit,
  resolveEffectivePromptLimit,
  resolveUtilityReasoningHeadroom,
  salvageTruncatedJson,
  stripResilienceOverrides,
} from "./llm-resilience"

describe("llm-resilience coverage branches", () => {
  it("stripResilienceOverrides、parseInputLengthLimit、isPromptOverflowOrOomError 与 computePromptLimitBackoff 边界", () => {
    const plain = { temperature: 0.4 }
    expect(stripResilienceOverrides(plain)).toBe(plain)

    // maxLength 在前、inputLength 在后 -> 自动交换
    expect(
      parseInputLengthLimit(
        "This model's maximum context length is 8,192 tokens. However, your messages resulted in 12,345 tokens.",
      ),
    ).toEqual({ inputLength: 12345, maxLength: 8192 })

    // Error 实例带 numeric status=413
    const err413 = Object.assign(new Error("generic failure"), { status: 413 })
    expect(isPromptOverflowOrOomError(err413)).toBe(true)

    // 普通对象非数字 status
    expect(isPromptOverflowOrOomError({ status: "413", message: "context_length_exceeded" })).toBe(true)

    // computePromptLimitBackoff 非法/非正参数回退默认值
    const fallback = computePromptLimitBackoff(0, -2, Number.NaN)
    expect(fallback.previousLimitTokens).toBe(DEFAULT_PROMPT_LIMIT_FLOOR_TOKENS)
    expect(fallback.attempt).toBe(1)
    expect(fallback.prompt_limit_tokens).toBe(DEFAULT_PROMPT_LIMIT_FLOOR_TOKENS)
  })

  it("salvageTruncatedJson 覆盖非字符串、围栏解析失败、平衡但不可修、尾逗号双重清理与半截 token 失败", () => {
    expect(salvageTruncatedJson(42 as unknown as string)).toEqual({
      ok: false,
      salvaged: false,
      reason: "non_string_input",
    })

    // 围栏包裹但内部截断：fenced.ok === false -> 继续修补
    const fencedTrunc = salvageTruncatedJson<{ a: number }>('```json\n{"a": 1,\n```')
    expect(fencedTrunc.ok).toBe(true)
    if (fencedTrunc.ok) {
      expect(fencedTrunc.salvaged).toBe(true)
      expect(fencedTrunc.value).toEqual({ a: 1 })
      expect(fencedTrunc.repairedClosures).toContain("trailing_comma")
    }

    // 未闭合 JSON 含内部尾逗号（触发 L228 commaCleaned.changed）
    const innerComma = salvageTruncatedJson<{ a: number[]; b: number }>('{"a": [1, 2,], "b": 3')
    expect(innerComma.ok).toBe(true)
    if (innerComma.ok) {
      expect(innerComma.value).toEqual({ a: [1, 2], b: 3 })
      expect(innerComma.repairedClosures).toContain("trailing_comma")
    }

    // 剥离不完整属性后暴露出前置逗号（L206 + L208 未包含 trailing_comma）
    const doubleCommaColon = salvageTruncatedJson<{ a: number }>('{"a": 1, , "b":')
    expect(doubleCommaColon.ok).toBe(true)
    if (doubleCommaColon.ok) {
      expect(doubleCommaColon.value).toEqual({ a: 1 })
      expect(doubleCommaColon.repairedClosures).toContain("trailing_comma")
    }

    // 尾部已有逗号且剥离悬空 key 后仍有逗号（L206 + L208 已包含 trailing_comma）
    const doubleCommaKey = salvageTruncatedJson<{ a: number }>('{"a": 1, , "b",')
    expect(doubleCommaKey.ok).toBe(true)
    if (doubleCommaKey.ok) {
      expect(doubleCommaKey.value).toEqual({ a: 1 })
    }

    // 剥离半截字面量后依然无法解析（L254 tokenParse.ok === false）
    expect(salvageTruncatedJson('{"a": invalid, "b": tru')).toEqual({
      ok: false,
      salvaged: false,
      reason: "unrepairable_json",
    })

    // 平衡括号但去尾逗号后依然非法（L286 repairedParse.ok === false）
    expect(salvageTruncatedJson("{invalid: 1,}")).toEqual({
      ok: false,
      salvaged: false,
      reason: "unrepairable_json",
    })
  })

  it("assertSalvageAllowedForGate、ModelHealthRegistry 与 resolveEffectivePromptLimit 覆盖缺省与冷却分支", () => {
    const validated = assertSalvageAllowedForGate("P2", {
      ok: true,
      value: { ok: true },
      salvaged: true,
      repairedClosures: ["}"],
    })
    expect(validated.tainted).toBe(true)
    expect("context" in validated).toBe(false)

    const registry = new ModelHealthRegistry({ ttlMs: 60_000, keepaliveCooldownMs: 10_000 })
    expect(registry.recordOomPromptLimit("openai", "gpt-4o", 0)).toBeUndefined()
    expect(registry.recordOomPromptLimit("openai", "gpt-4o", Number.NaN)).toBeUndefined()

    const withCustomCooldown = registry.recordOomPromptLimit("openai", "gpt-4o", 4096, {
      now: 1000,
      keepaliveCooldownMs: 2500,
    })
    expect(withCustomCooldown?.keepaliveCooldownMs).toBe(2500)

    const withNegCooldown = registry.recordOomPromptLimit("openai", "gpt-4o", 3000, {
      now: 1500,
      keepaliveCooldownMs: -5,
    })
    expect(withNegCooldown?.keepaliveCooldownMs).toBe(10_000)

    expect(resolveEffectivePromptLimit("openai", "gpt-4o", 0, registry)).toBeUndefined()
    const freshRegistry = new ModelHealthRegistry({ ttlMs: 60_000 })
    freshRegistry.recordOomPromptLimit("openai", "gpt-4o", 4096)
    expect(resolveEffectivePromptLimit("openai", "gpt-4o", -10, freshRegistry)).toBe(4096)

    expect(resolveUtilityReasoningHeadroom({ mode: "unknown_mode" })).toBe(0)
    expect(isOutputTruncatedError("not-an-error")).toBe(false)
    expect(isOutputTruncatedError(new Error("response hit max_tokens limit"))).toBe(true)
    expect(isOutputTruncatedError(new Error("plain failure"))).toBe(false)
  })
})
