import { describe, expect, it, vi } from "vitest"
import type { AgentConfig, AgentMessage, ToolCall } from "@/lib/agent/types"
import type { LlmConfig } from "@/types/app-config"
import {
  buildMainControlContinuationHandler,
  buildMainControlProviderGapActivity,
  buildMaxRoundsContinuationGoal,
  resolveCanonicalProjectLifecycleAction,
  resolveMainControlCacheTtlOverride,
  resolveMainControlProviderCapabilityGap,
} from "./main-control-helpers"

function mkLlm(overrides: Partial<LlmConfig> = {}): LlmConfig {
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

describe("main-control-helpers coverage", () => {
  it("resolveMainControlCacheTtlOverride respects explicit TTL, long-running tool presence, and Anthropic direct", () => {
    const toolsWithWorkflow = [{ name: "read_chapter" }, { name: "run_chapter_workflow" }]
    expect(resolveMainControlCacheTtlOverride(mkLlm({ promptCacheTtl: "5m" }), toolsWithWorkflow)).toEqual({})
    expect(resolveMainControlCacheTtlOverride(mkLlm(), [{ name: "read_chapter" }])).toEqual({})
    expect(resolveMainControlCacheTtlOverride(mkLlm(), toolsWithWorkflow)).toEqual({ promptCacheTtl: "1h" })
    expect(resolveMainControlCacheTtlOverride(mkLlm({ provider: "openai", model: "gpt-4o" }), toolsWithWorkflow)).toEqual({})
  })

  it("resolveCanonicalProjectLifecycleAction and buildMaxRoundsContinuationGoal handle edge inputs", () => {
    expect(resolveCanonicalProjectLifecycleAction(null)).toBeNull()
    expect(resolveCanonicalProjectLifecycleAction({ name: "project_open", params: {} })).toBe("project_open")
    expect(
      resolveCanonicalProjectLifecycleAction({ name: "maintenance_ops_studio", params: { action: " project_switch " } }),
    ).toBe("project_switch")
    expect(
      resolveCanonicalProjectLifecycleAction({ name: "maintenance_ops_studio", params: { action: "diagnostics" } }),
    ).toBeNull()
    expect(resolveCanonicalProjectLifecycleAction({ name: "read_chapter", params: {} })).toBeNull()

    expect(buildMaxRoundsContinuationGoal("写第5章", [])).not.toContain("此前已完成的工具步骤摘要")
    expect(
      buildMaxRoundsContinuationGoal("写第5章", [
        { callId: "c1", name: "read_chapter", params: {}, status: "done", result: "第4章正文", at: 1 },
      ]),
    ).toContain("- read_chapter: 第4章正文")
  })

  it("resolveMainControlProviderCapabilityGap and buildMainControlProviderGapActivity cover all provider gaps", () => {
    expect(resolveMainControlProviderCapabilityGap(null)?.kind).toBe("no_usable_llm")
    expect(resolveMainControlProviderCapabilityGap(mkLlm({ provider: "antigravity-cli" }))?.kind).toBe("antigravity_cli_retired")
    expect(resolveMainControlProviderCapabilityGap(mkLlm({ provider: "claude-code" }))?.kind).toBe("cli_no_tools")
    expect(resolveMainControlProviderCapabilityGap(mkLlm({ apiKey: "" }))?.kind).toBe("no_usable_llm")
    expect(
      resolveMainControlProviderCapabilityGap(
        mkLlm({ functionCallingEnabled: false } as Partial<LlmConfig>),
      )?.kind,
    ).toBe("function_calling_disabled")
    expect(resolveMainControlProviderCapabilityGap(mkLlm())).toBeNull()

    expect(buildMainControlProviderGapActivity(mkLlm(), () => 100)).toBeNull()
    expect(buildMainControlProviderGapActivity(mkLlm({ provider: "antigravity-cli" }), () => 100)?.content).toContain("已依据合规要求下线")
    expect(buildMainControlProviderGapActivity(mkLlm({ provider: "codex-cli" }), () => 200)?.content).toContain("codex-cli")
  })

  it("buildMainControlContinuationHandler covers missing config, dangling tool_calls patching, and non-tool-turn fallback", async () => {
    const registry = {} as unknown as import("@/lib/agent/registry").ToolRegistry
    const runMock = vi.fn()
    let currentMessages: AgentMessage[] = []
    let currentConfig: AgentConfig | undefined

    const handler = buildMainControlContinuationHandler({
      registry,
      runner: { run: runMock },
      now: () => 1000,
      options: { goal: "测试", llmConfig: mkLlm(), projectPath: "/p" } as never,
      parseDraftReceipts: () => [],
      onApprovalRequired: vi.fn(),
      getExecutionContext: () => ({ runConfig: currentConfig, runMessages: currentMessages }),
      updateRunMessages: (next) => {
        currentMessages = next
      },
      createRunCollector: () => ({
        callbacks: {
          onText: vi.fn(),
          onToolCall: vi.fn(),
          onToolResult: vi.fn(),
          onToolError: vi.fn(),
          onToolEvent: vi.fn(),
          onDone: vi.fn(),
          onError: vi.fn(),
        },
        activities: [],
        markError: vi.fn(),
        finalize: (rec) => ({
          steps: [],
          activities: [],
          finalText: rec ? "done" : "",
          error: rec ? undefined : "boom",
          roundsUsed: 1,
        }),
      }),
    })

    // 1) runConfig 未就绪
    const call: ToolCall = { id: "call-1", name: "write_chapter", arguments: {} }
    const step = { callId: "call-1", name: "write_chapter", params: {}, status: "done" as const, result: "ok", at: 1 }
    const noCfg = await handler({ call, executedStep: step, steps: [step], continuationIndex: 1 })
    expect(noCfg).toEqual({ ok: false, error: "主控续推上下文未就绪" })

    // 2) 尾部 assistant(tool_calls) 含 2 个悬空 call（1 个已批准、1 个未执行），同时验证 runner 回调转发
    currentConfig = { model: "m", tools: [], maxRounds: 3 } as unknown as AgentConfig
    currentMessages = [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "call-1", type: "function" as const, function: { name: "write_chapter", arguments: "{}" } },
          { id: "call-2", type: "function" as const, function: { name: "other_tool", arguments: "{}" } },
        ],
      },
    ]
    runMock.mockImplementationOnce(async (_cfg, _reg, msgs, cbs) => {
      cbs.onToolCall({ id: "call-1", name: "read_chapter", arguments: {} })
      cbs.onToolResult("call-1", "res")
      cbs.onToolError("call-1", "err")
      cbs.onToolEvent?.({ callId: "call-1", parentCallId: "call-2", toolName: "read_chapter", kind: "start" } as never)
      expect(msgs.some((m: AgentMessage) => m.role === "tool" && m.tool_call_id === "call-1" && m.content === "ok")).toBe(true)
      expect(msgs.some((m: AgentMessage) => m.role === "tool" && m.tool_call_id === "call-2")).toBe(true)
      return {
        finalWorkingMessages: msgs,
        toolCalls: [{ id: "call-1", parentCallId: "call-2", name: "read_chapter" }],
      }
    })
    const res1 = await handler({ call, executedStep: step, steps: [step], continuationIndex: 1 })
    expect(res1.ok).toBe(true)

    // 3) 无先前的 tool 回合 → 走 priorToolSummaries 拼接，且 runner 抛错进入 catch 分支
    currentMessages = [{ role: "user", content: "hi" }]
    runMock.mockRejectedValueOnce(new Error("runner failed"))
    const res2 = await handler({
      call,
      executedStep: { ...step, result: undefined },
      steps: [
        { callId: "prev-1", name: "list_chapters", params: {}, status: "done", result: "ch1", at: 1 },
        step,
      ],
      continuationIndex: 2,
    })
    expect(res2.ok).toBe(false)
    expect(res2.error).toBe("boom")
  })
})
