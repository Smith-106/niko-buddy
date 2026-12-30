import { afterEach, describe, expect, it } from "vitest"
import {
  assertSalvageAllowedForGate,
  computePromptLimitBackoff,
  DEFAULT_KEEPALIVE_COOLDOWN_MS,
  DEFAULT_MODEL_HEALTH_TTL_MS,
  DEFAULT_PROMPT_LIMIT_FLOOR_TOKENS,
  defaultModelHealthRegistry,
  type GateLevel,
  getModelHealthSnapshot,
  inputLengthLimitMessage,
  isPromptOverflowOrOomError,
  ModelHealthRegistry,
  resetModelHealthRegistry,
  resolveEffectivePromptLimit,
  resolveUtilityReasoningHeadroom,
  resolveUtilityTokenBudget,
  SalvageGateError,
  salvageTruncatedJson,
  stripResilienceOverrides,
  UTILITY_TOKEN_BUDGET,
} from "./llm-resilience"

describe("P0-2 Model Gateway Resilience Trio — UTILITY_TOKEN_BUDGET", () => {
  it("clamps oversized max_tokens on categorized non-prose utility roles", () => {
    expect(resolveUtilityTokenBudget("extraction", 32768)).toBe(UTILITY_TOKEN_BUDGET.extraction)
    expect(resolveUtilityTokenBudget("continuity", 16384)).toBe(UTILITY_TOKEN_BUDGET.continuity)
    expect(resolveUtilityTokenBudget("continuity_check", 16384)).toBe(UTILITY_TOKEN_BUDGET.continuity)
    expect(resolveUtilityTokenBudget("critique", 8192)).toBe(UTILITY_TOKEN_BUDGET.critique)
    expect(resolveUtilityTokenBudget("gate", 8192)).toBe(UTILITY_TOKEN_BUDGET.critique)
    expect(resolveUtilityTokenBudget("summary", 8192)).toBe(UTILITY_TOKEN_BUDGET.summary)
    expect(resolveUtilityTokenBudget("rerank", 4096)).toBe(UTILITY_TOKEN_BUDGET.rerank)
    expect(resolveUtilityTokenBudget("classification", 2048)).toBe(UTILITY_TOKEN_BUDGET.classification)
  })

  it("preserves smaller explicit max_tokens and falls back to category cap when omitted or invalid", () => {
    expect(resolveUtilityTokenBudget("summary", 300)).toBe(300)
    expect(resolveUtilityTokenBudget("extraction", 512)).toBe(512)
    expect(resolveUtilityTokenBudget("summary")).toBe(UTILITY_TOKEN_BUDGET.summary)
    expect(resolveUtilityTokenBudget("rerank", -10)).toBe(UTILITY_TOKEN_BUDGET.rerank)
    expect(resolveUtilityTokenBudget("classification", Number.NaN)).toBe(UTILITY_TOKEN_BUDGET.classification)
    expect(resolveUtilityTokenBudget("unknown_utility_stage", 99999)).toBe(UTILITY_TOKEN_BUDGET.utility)
  })

  it("leaves prose chapter generation roles and empty roles unaffected", () => {
    expect(resolveUtilityTokenBudget("prose", 16384)).toBe(16384)
    expect(resolveUtilityTokenBudget("writing", 12000)).toBe(12000)
    expect(resolveUtilityTokenBudget("chapter")).toBeUndefined()
    expect(resolveUtilityTokenBudget(undefined, 8192)).toBe(8192)
    expect(resolveUtilityTokenBudget(undefined)).toBeUndefined()
  })

  it("strips resilience-only metadata from wire RequestOverrides", () => {
    const wire = stripResilienceOverrides({
      temperature: 0.2,
      max_tokens: 1024,
      utilityRole: "summary",
      promptLimitTokens: 8000,
    })
    expect(wire).toEqual({ temperature: 0.2, max_tokens: 1024 })
    expect(wire && "utilityRole" in wire).toBe(false)
    expect(wire && "promptLimitTokens" in wire).toBe(false)
    expect(stripResilienceOverrides(undefined)).toBeUndefined()
  })

  it("BUG-16: 显式开启思考档位时为非正文工具调用叠加思考余量，off/auto 保持零余量", () => {
    expect(resolveUtilityReasoningHeadroom(undefined)).toBe(0)
    expect(resolveUtilityReasoningHeadroom({ mode: "off" })).toBe(0)
    expect(resolveUtilityReasoningHeadroom({ mode: "auto" })).toBe(0)
    expect(resolveUtilityReasoningHeadroom({ mode: "low" })).toBe(2048)
    expect(resolveUtilityReasoningHeadroom({ mode: "medium" })).toBe(6144)
    expect(resolveUtilityReasoningHeadroom({ mode: "high" })).toBe(10240)
    expect(resolveUtilityReasoningHeadroom({ mode: "custom", budgetTokens: 3000 })).toBe(3000)
    expect(resolveUtilityReasoningHeadroom({ mode: "custom" })).toBe(4096)
    expect(resolveUtilityTokenBudget("review", undefined, resolveUtilityReasoningHeadroom({ mode: "high" }))).toBe(12288)
    expect(resolveUtilityTokenBudget("review", 16384, resolveUtilityReasoningHeadroom({ mode: "medium" }))).toBe(8192)
    expect(resolveUtilityTokenBudget("review", 3000, resolveUtilityReasoningHeadroom({ mode: "high" }))).toBe(3000)
  })
})

describe("P0-2 Model Gateway Resilience Trio — prompt_limit_tokens & GPU OOM Backoff", () => {
  it("deterministically detects HTTP 413, prompt-too-long, context_length_exceeded, and GPU/VRAM/KV-cache OOM", () => {
    expect(isPromptOverflowOrOomError({ status: 413, message: "Payload Too Large" })).toBe(true)
    expect(isPromptOverflowOrOomError(new Error("HTTP 413: Request Entity Too Large"))).toBe(true)
    expect(isPromptOverflowOrOomError("HTTP 400: prompt is too long: 210000 tokens > 200000 maximum")).toBe(true)
    expect(isPromptOverflowOrOomError(new Error("error code: context_length_exceeded"))).toBe(true)
    expect(isPromptOverflowOrOomError("exceeded prompt_limit_tokens=16384")).toBe(true)
    expect(isPromptOverflowOrOomError(new Error("RuntimeError: CUDA out of memory. Tried to allocate 2.00 GiB"))).toBe(true)
    expect(isPromptOverflowOrOomError(new Error("GPU OOM during prefill"))).toBe(true)
    expect(isPromptOverflowOrOomError("Insufficient VRAM for context length")).toBe(true)
    expect(isPromptOverflowOrOomError("vLLM engine: KV-cache blocks exhausted")).toBe(true)
    expect(isPromptOverflowOrOomError("kv_cache overflow")).toBe(true)
  })

  it("does not false-positive on unrelated errors, 'boom', non-numeric input limits, or capacity 503", () => {
    expect(isPromptOverflowOrOomError(new Error("prefix hash boom"))).toBe(false)
    expect(isPromptOverflowOrOomError("HTTP 400: unsupported parameter: seed")).toBe(false)
    expect(isPromptOverflowOrOomError("HTTP 400: input length abc exceeds maximum length xyz")).toBe(false)
    expect(isPromptOverflowOrOomError(`input length ${"9".repeat(400)} exceeds maximum length 10000`)).toBe(false)
    expect(isPromptOverflowOrOomError("HTTP 503: no_healthy_account")).toBe(false)
    expect(isPromptOverflowOrOomError("")).toBe(false)
    expect(isPromptOverflowOrOomError(null)).toBe(false)
  })

  it("computes progressive 0.75^attempt backoff down to floor and tracks schedule", () => {
    const a1 = computePromptLimitBackoff(16000, 1)
    expect(a1.prompt_limit_tokens).toBe(12000)
    expect(a1.previousLimitTokens).toBe(16000)
    expect(a1.attempt).toBe(1)
    expect(a1.scaleFactor).toBeCloseTo(0.75)
    expect(a1.reachedFloor).toBe(false)
    expect(a1.schedule).toEqual([12000, 9000, 6750])

    const a2 = computePromptLimitBackoff(16000, 2)
    expect(a2.prompt_limit_tokens).toBe(9000)
    expect(a2.scaleFactor).toBeCloseTo(0.5625)

    const a3 = computePromptLimitBackoff(16000, 3)
    expect(a3.prompt_limit_tokens).toBe(6750)
    expect(a3.reachedFloor).toBe(false)

    const floored = computePromptLimitBackoff(2000, 10)
    expect(floored.prompt_limit_tokens).toBe(DEFAULT_PROMPT_LIMIT_FLOOR_TOKENS)
    expect(floored.reachedFloor).toBe(true)

    const customFloor = computePromptLimitBackoff(1000, 3, 512)
    expect(customFloor.prompt_limit_tokens).toBe(512)
    expect(customFloor.reachedFloor).toBe(true)

    // Already smaller than default floor: never inflates upward
    const subFloor = computePromptLimitBackoff(600, 1)
    expect(subFloor.prompt_limit_tokens).toBe(600)
    expect(subFloor.reachedFloor).toBe(true)
  })
})

describe("P0-2 Model Gateway Resilience Trio — Truncated JSON Salvage & Fail-Closed Guard", () => {
  it("parses pristine intact and cleanly fenced JSON with salvaged: false", () => {
    const direct = salvageTruncatedJson<{ ok: boolean }>('{"ok": true}')
    expect(direct).toEqual({ ok: true, value: { ok: true }, salvaged: false, repairedClosures: [] })

    const fenced = salvageTruncatedJson<{ a: number }>("```json\n{\"a\": 42}\n```")
    expect(fenced).toEqual({ ok: true, value: { a: 42 }, salvaged: false, repairedClosures: [] })

    const framed = salvageTruncatedJson<{ v: string }>('Here is JSON:\n{"v": "a, }"}\nDone.')
    expect(framed).toEqual({ ok: true, value: { v: "a, }" }, salvaged: false, repairedClosures: [] })
  })

  it("salvages truncated strings, escaped quotes, incomplete escapes, trailing commas, and nested brackets with salvaged: true", () => {
    const nested = salvageTruncatedJson<{ items: Array<{ id: number; tags: string[] }> }>(
      '```json\n{"items": [{"id": 1, "tags": ["alpha", "be',
    )
    expect(nested.ok).toBe(true)
    if (nested.ok) {
      expect(nested.salvaged).toBe(true)
      expect(nested.value).toEqual({ items: [{ id: 1, tags: ["alpha", "be"] }] })
      expect(nested.repairedClosures).toEqual(['"', "]", "}", "]", "}"])
    }

    const escapedQuote = salvageTruncatedJson<{ quote: string }>('{"quote": "他说：\\"你好')
    expect(escapedQuote.ok).toBe(true)
    if (escapedQuote.ok) {
      expect(escapedQuote.salvaged).toBe(true)
      expect(escapedQuote.value).toEqual({ quote: '他说："你好' })
      expect(escapedQuote.repairedClosures).toEqual(['"', "}"])
    }

    const danglingBackslash = salvageTruncatedJson<{ text: string }>('{"text": "cut\\')
    expect(danglingBackslash.ok).toBe(true)
    if (danglingBackslash.ok) {
      expect(danglingBackslash.salvaged).toBe(true)
      expect(danglingBackslash.value).toEqual({ text: "cut" })
    }

    const incompleteUnicode = salvageTruncatedJson<{ text: string }>('{"text": "字\\u4e')
    expect(incompleteUnicode.ok).toBe(true)
    if (incompleteUnicode.ok) {
      expect(incompleteUnicode.salvaged).toBe(true)
      expect(incompleteUnicode.value).toEqual({ text: "字" })
    }

    const trailingComma = salvageTruncatedJson<{ a: number; b: number[] }>('{"a": 1, "b": [2, 3,],}')
    expect(trailingComma.ok).toBe(true)
    if (trailingComma.ok) {
      expect(trailingComma.salvaged).toBe(true)
      expect(trailingComma.value).toEqual({ a: 1, b: [2, 3] })
      expect(trailingComma.repairedClosures).toContain("trailing_comma")
    }
  })

  it("salvages truncated object keys, colons, and primitive tokens without inventing fake fields", () => {
    const cutKey = salvageTruncatedJson('{"a": 1, "b')
    expect(cutKey.ok).toBe(true)
    if (cutKey.ok) {
      expect(cutKey.salvaged).toBe(true)
      expect(cutKey.value).toEqual({ a: 1 })
    }

    const cutColon = salvageTruncatedJson('{"a": 1, "b": ')
    expect(cutColon.ok).toBe(true)
    if (cutColon.ok) {
      expect(cutColon.salvaged).toBe(true)
      expect(cutColon.value).toEqual({ a: 1 })
    }

    const cutLiteral = salvageTruncatedJson('{"a": 1, "b": tr')
    expect(cutLiteral.ok).toBe(true)
    if (cutLiteral.ok) {
      expect(cutLiteral.salvaged).toBe(true)
      expect(cutLiteral.value).toEqual({ a: 1 })
    }

    const cutNumberArray = salvageTruncatedJson("[1, 2, 12.")
    expect(cutNumberArray.ok).toBe(true)
    if (cutNumberArray.ok) {
      expect(cutNumberArray.salvaged).toBe(true)
      expect(cutNumberArray.value).toEqual([1, 2])
    }
  })

  it("rejects empty, non-JSON, mismatched, and unrepairable payloads with ok: false", () => {
    expect(salvageTruncatedJson("")).toEqual({ ok: false, salvaged: false, reason: "empty_input" })
    expect(salvageTruncatedJson("plain text without container")).toEqual({
      ok: false,
      salvaged: false,
      reason: "no_json_container",
    })
    expect(salvageTruncatedJson("{]")).toEqual({
      ok: false,
      salvaged: false,
      reason: "mismatched_brackets",
    })
    expect(salvageTruncatedJson('{"a": @@@}')).toEqual({
      ok: false,
      salvaged: false,
      reason: "unrepairable_json",
    })
  })

  it("enforces fail-closed red line on P0 / P1 / consistency / anti_ai / hard_gate / unknown while allowing tainted P2 / quality / advisory reads", () => {
    const intact = salvageTruncatedJson<{ passed: boolean }>('{"passed": true}')
    const salvaged = salvageTruncatedJson<{ passed: boolean; note: string }>('{"passed": true, "note": "trun')
    const broken = salvageTruncatedJson("not json")

    // Pristine JSON allowed on P0/P1/consistency/anti_ai/hard_gate with tainted: false
    expect(assertSalvageAllowedForGate("P0", intact, "canon-gate")).toEqual({
      value: { passed: true },
      tainted: false,
      salvaged: false,
      gateLevel: "P0",
      repairedClosures: [],
      context: "canon-gate",
    })
    expect(assertSalvageAllowedForGate("P1", intact, "anti-ai-gate").tainted).toBe(false)

    // Salvaged or failed JSON MUST throw salvage_failed_gate on P0 / P1 / consistency / anti_ai / hard_gate / unknown
    const hardGates = ["P0", "consistency", "hard_gate", "P1", "anti_ai", "utility", "unknown_gate"] as const
    for (const hardGate of hardGates) {
      expect(() => assertSalvageAllowedForGate(hardGate as GateLevel, salvaged, "strict-check")).toThrow(SalvageGateError)
      try {
        assertSalvageAllowedForGate(hardGate as GateLevel, salvaged, "strict-check")
      } catch (err) {
        expect(err).toBeInstanceOf(SalvageGateError)
        expect((err as SalvageGateError).code).toBe("salvage_failed_gate")
        expect((err as SalvageGateError).message).toContain("salvage_failed_gate")
      }
      expect(() => assertSalvageAllowedForGate(hardGate as GateLevel, broken)).toThrow(/salvage_failed_gate/)
    }

    // Only P2 / quality / advisory paths may read salvaged output with explicit taint propagation
    for (const advisory of ["P2", "quality", "advisory"] as const) {
      const validated = assertSalvageAllowedForGate(advisory, salvaged, "telemetry")
      expect(validated.tainted).toBe(true)
      expect(validated.salvaged).toBe(true)
      expect(validated.value).toEqual({ passed: true, note: "trun" })
      expect(validated.repairedClosures).toEqual(['"', "}"])
      expect(() => assertSalvageAllowedForGate(advisory, broken)).toThrow(/salvage_parse_failed/)
    }
  })
})

describe("ModelHealthRegistry — Cross-Request OOM TTL & Keepalive Cooldown", () => {
  afterEach(() => {
    resetModelHealthRegistry()
  })

  it("tracks learned promptLimitTokens (monotonic min), oomCount, lastOomAt, and keepalive cooldown by provider::model", () => {
    const registry = new ModelHealthRegistry({
      ttlMs: DEFAULT_MODEL_HEALTH_TTL_MS,
      keepaliveCooldownMs: 60_000,
    })
    expect(DEFAULT_MODEL_HEALTH_TTL_MS).toBe(30 * 60 * 1000)
    expect(DEFAULT_KEEPALIVE_COOLDOWN_MS).toBe(5 * 60 * 1000)
    expect(registry.shouldThrottleKeepalive("openai", "gpt-4o", 1_000)).toBe(false)
    expect(registry.getLearnedPromptLimit("openai", "gpt-4o", 1_000)).toBeUndefined()

    const first = registry.recordOomPromptLimit("openai", "gpt-4o", 12_000, 1_000)
    expect(first).toMatchObject({
      key: "openai::gpt-4o",
      provider: "openai",
      model: "gpt-4o",
      promptLimitTokens: 12_000,
      oomCount: 1,
      lastOomAt: 1_000,
      keepaliveCooldownUntil: 61_000,
    })
    expect(registry.shouldThrottleKeepalive("openai", "gpt-4o", 30_000)).toBe(true)
    // Cooldown ends at 61_000 while learned prompt limit remains valid until 30-min TTL
    expect(registry.shouldThrottleKeepalive("openai", "gpt-4o", 61_000)).toBe(false)
    expect(registry.getLearnedPromptLimit("openai", "gpt-4o", 61_000)).toBe(12_000)

    // Subsequent OOM never inflates learned cap upward; another model stays isolated
    const second = registry.recordOomPromptLimit("openai", "gpt-4o", 16_000, 70_000)
    expect(second?.promptLimitTokens).toBe(12_000)
    expect(second?.oomCount).toBe(2)
    const third = registry.recordOomPromptLimit("openai", "gpt-4o", 9_000, 75_000)
    expect(third?.promptLimitTokens).toBe(9_000)
    expect(third?.oomCount).toBe(3)
    expect(registry.getLearnedPromptLimit("anthropic", "claude-sonnet-4-6", 75_000)).toBeUndefined()

    // Snapshot returns isolated copy keyed by provider::model
    const snapshot = registry.getModelHealthSnapshot(80_000)
    expect(Object.keys(snapshot)).toEqual(["openai::gpt-4o"])
    expect(snapshot["openai::gpt-4o"]?.promptLimitTokens).toBe(9_000)
    snapshot["openai::gpt-4o"]!.promptLimitTokens = 999_999
    expect(registry.getLearnedPromptLimit("openai", "gpt-4o", 80_000)).toBe(9_000)
  })

  it("expires entries after 30-min TTL and supports singleton reset + Math.min resolution", () => {
    const t0 = 1_000_000
    defaultModelHealthRegistry.recordOomPromptLimit("custom", "local-qwen", 8_000, t0)
    expect(defaultModelHealthRegistry.getLearnedPromptLimit("custom", "local-qwen", t0 + DEFAULT_MODEL_HEALTH_TTL_MS - 1)).toBe(8_000)
    expect(getModelHealthSnapshot(t0 + 100)["custom::local-qwen"]?.oomCount).toBe(1)

    expect(resolveEffectivePromptLimit("custom", "local-qwen", 12_000, new ModelHealthRegistry())).toBe(12_000)
    const testRegistry = new ModelHealthRegistry()
    testRegistry.recordOomPromptLimit("custom", "local-qwen", 8_000)
    expect(resolveEffectivePromptLimit("custom", "local-qwen", 12_000, testRegistry)).toBe(8_000)
    expect(resolveEffectivePromptLimit("custom", "local-qwen", 4_000, testRegistry)).toBe(4_000)

    // Expired at t0 + 30 min
    expect(defaultModelHealthRegistry.getLearnedPromptLimit("custom", "local-qwen", t0 + DEFAULT_MODEL_HEALTH_TTL_MS)).toBeUndefined()
    expect(defaultModelHealthRegistry.shouldThrottleKeepalive("custom", "local-qwen", t0 + DEFAULT_MODEL_HEALTH_TTL_MS)).toBe(false)
    expect(getModelHealthSnapshot(t0 + DEFAULT_MODEL_HEALTH_TTL_MS)).toEqual({})

    defaultModelHealthRegistry.recordOomPromptLimit("custom", "local-qwen", 6_000)
    resetModelHealthRegistry()
    expect(getModelHealthSnapshot()).toEqual({})
  })

  it("W2-6: supports 3-state healthy/degraded/unhealthy health probes and never skips the last candidate", () => {
    const registry = new ModelHealthRegistry({ ttlMs: 60_000 })
    const t0 = 100_000
    expect(registry.getModelHealthState("openai", "m1", t0)).toBe("healthy")

    // 探测超时仅降权为 degraded，不置 unhealthy，也不破坏 promptLimitTokens（无 OOM 时仍返回 undefined）
    const degraded = registry.recordProbeTimeout("openai", "m1", t0)
    expect(degraded.state).toBe("degraded")
    expect(degraded.probeTimeoutCount).toBe(1)
    expect(registry.getModelHealthState("openai", "m1", t0 + 1)).toBe("degraded")
    expect(registry.getLearnedPromptLimit("openai", "m1", t0 + 1)).toBeUndefined()

    // 硬失败置为 unhealthy
    const unhealthy = registry.recordHardFailure("openai", "m2", t0 + 10)
    expect(unhealthy.state).toBe("unhealthy")
    expect(unhealthy.hardFailureCount).toBe(1)
    expect(registry.getModelHealthState("openai", "m2", t0 + 11)).toBe("unhealthy")

    // 排序：healthy 优先、其次 degraded；存在健康/降权候选时跳过 unhealthy
    expect(registry.selectCandidateModels("openai", ["m2", "m1", "m3", "m1", " "], t0 + 20)).toEqual(["m3", "m1"])

    // 仅剩 degraded 候选时绝不跳过
    expect(registry.selectCandidateModels("openai", ["m1"], t0 + 20)).toEqual(["m1"])

    // 全部为 unhealthy 时保留原序兜底，绝不返回空列表
    registry.recordHardFailure("openai", "m3", t0 + 25)
    expect(registry.selectCandidateModels("openai", ["m2", "m3"], t0 + 30)).toEqual(["m2", "m3"])

    // 恢复为 healthy
    const recovered = registry.recordHealthy("openai", "m1", t0 + 40)
    expect(recovered.state).toBe("healthy")
    expect(registry.selectCandidateModels("openai", ["m2", "m1"], t0 + 45)).toEqual(["m1"])

    // TTL 过期后恢复默认 healthy；覆盖默认 now 与非法 now 兜底以及 OOM 合并
    expect(registry.getModelHealthState("openai", "m2", t0 + 70_000)).toBe("healthy")
    const liveReg = new ModelHealthRegistry()
    liveReg.recordProbeTimeout("openai", "live-m")
    liveReg.recordOomPromptLimit("openai", "live-m", 4_096)
    expect(liveReg.getModelHealthState("openai", "live-m")).toBe("degraded")
    expect(liveReg.getLearnedPromptLimit("openai", "live-m")).toBe(4_096)
    liveReg.recordHardFailure("openai", "live-m", Number.NaN)
    expect(liveReg.getModelHealthState("openai", "live-m")).toBe("unhealthy")
    liveReg.recordHealthy("openai", "live-m")
    expect(liveReg.selectCandidateModels("openai", ["live-m", "live-b"])).toEqual(["live-m", "live-b"])
    expect(liveReg.selectCandidateModels("openai", [])).toEqual([])
  })

  it("#195.6: inputLengthLimitMessage reports token units rather than character units", () => {
    const msg = inputLengthLimitMessage({ inputLength: 145000, maxLength: 128000 })
    expect(msg).toContain("145000 tokens")
    expect(msg).toContain("128000 tokens")
    expect(msg).not.toContain("字符")
  })

  it("#196.8: isolates health states, candidate routing, and OOM limits across different customEndpoints", () => {
    const registry = new ModelHealthRegistry({ ttlMs: 60_000 })
    const t0 = Date.now()
    const epA = "https://gw-a.example.com/v1/"
    const epANorm = "https://gw-a.example.com/v1"
    const epB = "https://gw-b.example.com/v1"

    // Same gateway with trailing slash normalizes to identical key
    expect(ModelHealthRegistry.keyFor("custom", "gpt-4o", epA)).toBe(
      ModelHealthRegistry.keyFor("custom", "gpt-4o", epANorm),
    )
    expect(ModelHealthRegistry.keyFor("custom", "gpt-4o", epA)).not.toBe(
      ModelHealthRegistry.keyFor("custom", "gpt-4o", epB),
    )
    // Omitted customEndpoint preserves legacy provider::model key
    expect(ModelHealthRegistry.keyFor("openai", "gpt-4o")).toBe("openai::gpt-4o")

    // Gateway A fails hard & learns OOM cap; Gateway B remains healthy and unaffected
    registry.recordHardFailure("custom", "m-primary", t0, epA)
    registry.recordOomPromptLimit("custom", "m-primary", 8_000, { now: t0, customEndpoint: epA })
    registry.recordProbeTimeout("custom", "m-backup", t0, epA)

    expect(registry.getModelHealthState("custom", "m-primary", t0 + 10, epA)).toBe("unhealthy")
    expect(registry.getModelHealthState("custom", "m-primary", t0 + 10, epB)).toBe("healthy")
    expect(registry.getLearnedPromptLimit("custom", "m-primary", t0 + 10, epA)).toBe(8_000)
    expect(registry.getLearnedPromptLimit("custom", "m-primary", t0 + 10, epB)).toBeUndefined()
    expect(resolveEffectivePromptLimit("custom", "m-primary", 16_000, registry, epA)).toBe(8_000)
    expect(resolveEffectivePromptLimit("custom", "m-primary", 16_000, registry, epB)).toBe(16_000)

    // Candidate selection skips unhealthy m-primary on epA, but keeps m-primary first on epB
    expect(registry.selectCandidateModels("custom", ["m-primary", "m-backup"], t0 + 20, epA)).toEqual(["m-backup"])
    expect(registry.selectCandidateModels("custom", ["m-primary", "m-backup"], t0 + 20, epB)).toEqual([
      "m-primary",
      "m-backup",
    ])
  })
})
