import { describe, expect, it } from "vitest"
import type { LlmConfig } from "@/types/app-config"
import type { ChatMessage } from "@/lib/llm-providers"
import {
  LlmRequestTraceCollector,
  buildLlmRequestCacheTrace,
  buildLlmRequestPrefixDescriptor,
  classifyPrefixDrift,
  copyLlmRequestCacheTrace,
  inferWorkspaceRoleFromCacheKey,
  isLlmRequestCacheTrace,
  type LlmRequestCacheTrace,
} from "./llm-request-trace"

describe("llm-request-trace extra branch coverage", () => {
  it("covers inferWorkspaceRoleFromCacheKey mismatch, extractToolMaskHash edge items, and CLI apiModes", () => {
    expect(inferWorkspaceRoleFromCacheKey("invalid-key")).toBeUndefined()

    const claudeTrace = buildLlmRequestCacheTrace({
      config: { provider: "claude-code", model: "claude", apiKey: "" } as LlmConfig,
      overrides: {
        tools: [null, { name: "direct_tool" }, { name: "   " }, {}] as never,
      },
      startedAt: 100,
      finishedAt: 200,
      usage: { inputTokens: 10, outputTokens: 5, cacheWriteInputTokens: 8, cachedInputTokens: 0 },
      status: "success",
    })
    expect(claudeTrace.apiMode).toBe("claude_code_cli")
    expect(claudeTrace.toolMaskHash).toBeTruthy()
    expect(copyLlmRequestCacheTrace(claudeTrace).cacheWriteTokens).toBe(8)

    const codexTrace = buildLlmRequestCacheTrace({
      config: { provider: "codex-cli", model: "codex", apiKey: "" } as LlmConfig,
      overrides: {
        tools: [null, { name: "   " }, {}] as never,
      },
      startedAt: 100,
      finishedAt: 200,
      status: "success",
    })
    expect(codexTrace.apiMode).toBe("codex_cli")
    expect(codexTrace.toolMaskHash).toBeUndefined()
  })

  it("covers array message content in buildLlmRequestPrefixDescriptor, drift without role/key, collector limit, and validation", async () => {
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: [
          { type: "text", text: "   " },
          { type: "image", mediaType: "image/png", dataBase64: "AAAA" },
        ],
      },
      { role: "user", content: "hi" },
    ]
    const desc = await buildLlmRequestPrefixDescriptor(
      { provider: "openai", model: "gpt-4o", apiKey: "k" } as LlmConfig,
      messages,
    )
    expect(desc.prefixFingerprint).toBeTruthy()

    const t1: LlmRequestCacheTrace = {
      provider: "openai",
      model: "gpt-4o",
      apiMode: "chat_completions",
      cacheHit: false,
      startedAt: 100,
      finishedAt: 120,
      durationMs: 20,
      status: "success",
    }
    const t2: LlmRequestCacheTrace = {
      ...t1,
      startedAt: 200,
      finishedAt: 220,
    }
    expect(classifyPrefixDrift(t2, [t1])).toBeUndefined()

    const collector = new LlmRequestTraceCollector({ maxTraces: 2 })
    collector.record(t1)
    collector.record(t2)
    collector.record({ ...t2, startedAt: 300, finishedAt: 320 })
    expect(collector.snapshot().omittedRequestCount).toBe(1)

    expect(isLlmRequestCacheTrace({ ...t1, prefixFingerprint: "not-sha256" })).toBe(false)
    expect(isLlmRequestCacheTrace({ ...t1, startedAt: -1 })).toBe(false)
    expect(isLlmRequestCacheTrace({ ...t1, finishedAt: 50 })).toBe(false)
  })
})
