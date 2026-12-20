// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import type { AgentRunCallbacks, AgentRunRecord, AgentToolEvent, Tool } from "@/lib/agent/types"
import type { LlmConfig } from "@/types/app-config"
import { useWikiStore } from "@/stores/wiki-store"
import { acquireProjectRunLease, releaseProjectRunLease } from "../lease-cas"
import type { MainControlToolMaskProfile } from "./main-control"

const {
  loadMcpConfigMock,
  loadEffectiveMcpConfigMock,
  buildMcpAgentToolsMock,
  resolveDiscoveredMcpToolsMock,
  resolveRuntimeSkillsForStageMock,
  capturedGetters,
} = vi.hoisted(() => ({
  loadMcpConfigMock: vi.fn<() => Promise<unknown>>(async () => null),
  loadEffectiveMcpConfigMock: vi.fn<(raw: unknown, projectPath: string) => Promise<unknown>>(async (raw) => raw),
  buildMcpAgentToolsMock: vi.fn<(cfg: unknown, opts: unknown) => { dispose: () => Promise<void> }>(() => ({ dispose: async () => undefined })),
  resolveDiscoveredMcpToolsMock: vi.fn<(runtime: unknown) => Promise<Array<Partial<Tool> & { name: string; description: string }>>>(async () => []),
  resolveRuntimeSkillsForStageMock: vi.fn<(...args: unknown[]) => Promise<{ renderedText: string }>>(async () => ({ renderedText: "" })),
  capturedGetters: {
    getSkillConfig: undefined as (() => unknown) | undefined,
    getUserSkills: undefined as (() => unknown) | undefined,
  },
}))

vi.mock("@/lib/project-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/project-store")>()),
  loadMcpConfig: () => loadMcpConfigMock(),
}))

vi.mock("@/lib/mcp/agent-consumer", () => ({
  loadEffectiveMcpConfig: (raw: unknown, projectPath: string) => loadEffectiveMcpConfigMock(raw, projectPath),
  buildMcpAgentTools: (cfg: unknown, opts: unknown) => buildMcpAgentToolsMock(cfg, opts),
  resolveDiscoveredMcpTools: (runtime: unknown) => resolveDiscoveredMcpToolsMock(runtime),
}))

vi.mock("../skills/runtime-skill-resolver", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../skills/runtime-skill-resolver")>()),
  resolveRuntimeSkillsForStage: (...args: unknown[]) => resolveRuntimeSkillsForStageMock(...args),
}))

vi.mock("@/lib/agent/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agent/config")>()
  return {
    ...actual,
    buildAgentConfig: (
      modelId: string,
      systemPrompt: string,
      registry: Parameters<typeof actual.buildAgentConfig>[2],
      opts: Parameters<typeof actual.buildAgentConfig>[3],
    ) => {
      capturedGetters.getSkillConfig = opts?.getSkillConfig
      capturedGetters.getUserSkills = opts?.getUserSkills
      return actual.buildAgentConfig(modelId, systemPrompt, registry, opts)
    },
  }
})

const {
  resolveMainControlToolMask,
  runMainControlAgent,
} = await import("./main-control")

const LLM: LlmConfig = {
  provider: "openai",
  apiKey: "k",
  model: "gpt-test",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 128_000,
}

afterEach(() => {
  loadMcpConfigMock.mockReset()
  loadMcpConfigMock.mockResolvedValue(null)
  loadEffectiveMcpConfigMock.mockReset()
  loadEffectiveMcpConfigMock.mockImplementation(async (raw: unknown) => raw)
  buildMcpAgentToolsMock.mockReset()
  buildMcpAgentToolsMock.mockReturnValue({ dispose: async () => undefined })
  resolveDiscoveredMcpToolsMock.mockReset()
  resolveDiscoveredMcpToolsMock.mockResolvedValue([])
  resolveRuntimeSkillsForStageMock.mockReset()
  resolveRuntimeSkillsForStageMock.mockResolvedValue({ renderedText: "" })
  capturedGetters.getSkillConfig = undefined
  capturedGetters.getUserSkills = undefined
})

describe("main-control coverage", () => {
  it("resolveMainControlToolMask falls back to full for unknown profile and includes closure/reference opt-in tools", () => {
    const unknownMask = resolveMainControlToolMask("nonexistent" as MainControlToolMaskProfile)
    const fullMask = resolveMainControlToolMask("full")
    expect(unknownMask).toEqual(fullMask)

    const withBoth = resolveMainControlToolMask("read_plan", {
      enableClosureTools: true,
      enableReferenceTools: true,
    })
    const baseRead = resolveMainControlToolMask("read_plan")
    expect(withBoth.length).toBeGreaterThan(baseRead.length)
  })

  it("finalizeMainControlSteps and onToolEvent cover approval_required/cancelled/other events, aborted step cancellation, and missing result/startedAt", async () => {
    const ac1 = new AbortController()
    const emittedSteps: Array<{ callId: string; status: string; error?: string }> = []
    const res1 = await runMainControlAgent({
      projectPath: "/",
      wikiPath: "/wiki",
      goal: "测试工具事件与中止",
      llmConfig: LLM,
      signal: ac1.signal,
      onStep: (s) => emittedSteps.push({ callId: s.callId, status: s.status, error: s.error }),
      deps: {
        now: () => 5000,
        runner: {
          async run(_c, _r, _m, cb: AgentRunCallbacks): Promise<AgentRunRecord> {
            cb.onToolEvent?.({
              type: "approval_required",
              callId: "a1",
              name: "write_chapter",
            } as unknown as AgentToolEvent)
            cb.onToolEvent?.({
              type: "cancelled",
              callId: "c1",
              name: "read_chapter",
            } as unknown as AgentToolEvent)
            cb.onToolEvent?.({
              type: "cancelled",
              callId: "c2",
              name: "read_chapter",
              params: { ch: 2 },
              timestamp: 4200,
              result: "用户取消",
            })
            cb.onToolEvent?.({
              type: "call_started",
              callId: "s1",
              name: "list_chapters",
              params: {},
              timestamp: 4300,
            })
            ac1.abort()
            return {
              toolCalls: [
                { id: "r-approval", name: "write_chapter", status: "approval_required" } as unknown as AgentRunRecord["toolCalls"][number],
                { id: "r-done", name: "list_chapters", status: "success" } as unknown as AgentRunRecord["toolCalls"][number],
              ],
              roundsUsed: 1,
              finalText: "ok",
            }
          },
        },
      },
    })
    expect(emittedSteps.find((s) => s.callId === "c1")?.error).toBeUndefined()
    expect(emittedSteps.find((s) => s.callId === "c2")?.error).toBe("用户取消")
    const rApproval = res1.steps.find((s) => s.callId === "r-approval")
    expect(rApproval?.status).toBe("cancelled")
    expect(rApproval?.at).toBe(5000)
    const rDone = res1.steps.find((s) => s.callId === "r-done")
    expect(rDone?.status).toBe("done")

    // Fallback steps path (no record.toolCalls) with aborted signal
    const ac2 = new AbortController()
    const res2 = await runMainControlAgent({
      projectPath: "/proj-fallback",
      wikiPath: "/proj-fallback/wiki",
      goal: "测试 fallback steps 中止",
      llmConfig: LLM,
      signal: ac2.signal,
      deps: {
        now: () => 6000,
        runner: {
          async run(_c, _r, _m, cb: AgentRunCallbacks): Promise<AgentRunRecord> {
            cb.onToolCall({ id: "run-1", name: "list_chapters", arguments: {} })
            cb.onToolEvent?.({ type: "approval_required", callId: "app-1", name: "write_chapter" } as unknown as AgentToolEvent)
            cb.onToolCall({ id: "done-1", name: "read_chapter", arguments: {} })
            cb.onToolResult("done-1", "content")
            ac2.abort()
            throw new Error("aborted")
          },
        },
      },
    })
    expect(res2.steps.find((s) => s.callId === "run-1")?.status).toBe("cancelled")
    expect(res2.steps.find((s) => s.callId === "app-1")?.status).toBe("cancelled")
    expect(res2.steps.find((s) => s.callId === "done-1")?.status).toBe("done")
  })

  it("loads opt-in closure/reference/user MCP tools, handles loadMcpConfig/resolveRuntimeSkills/dispose failures, invokes default skill getters, and reuses external leaseToken", async () => {
    loadMcpConfigMock.mockRejectedValueOnce(new Error("mcp config read fail"))
    resolveRuntimeSkillsForStageMock.mockRejectedValueOnce(new Error("skill pool fail"))
    const disposeMock = vi.fn(async () => {
      throw new Error("dispose fail")
    })
    buildMcpAgentToolsMock.mockReturnValueOnce({ dispose: disposeMock })
    resolveDiscoveredMcpToolsMock.mockResolvedValueOnce([
      { name: "list_chapters", description: "reserved duplicate" },
      { name: "mcp_no_exec", description: "defaults" },
      {
        name: "mcp_obj_exec",
        description: "returns obj",
        category: "read",
        permission: "confirm",
        parameters: {},
        execute: async () => ({ ok: 1 }) as unknown as string,
      },
      {
        name: "mcp_undef_exec",
        description: "returns undefined",
        execute: async () => undefined as unknown as string,
      },
    ])

    const lease = acquireProjectRunLease({
      scope: "main-control:/proj-optin",
      holder: "external-test",
      now: 1000,
      ttlMs: 60_000,
    })

    const mcpExecResults: Record<string, string> = {}
    try {
      const result = await runMainControlAgent({
        projectPath: "/proj-optin",
        wikiPath: "/proj-optin/wiki",
        goal: "测试 opt-in 工具",
        llmConfig: LLM,
        novelConfig: useWikiStore.getState().novelConfig,
        leaseToken: lease,
        enableClosureTools: true,
        enableReferenceTools: true,
        enableUserMcpTools: true,
        deps: {
          now: () => 2000,
          runner: {
            async run(_c, registry, _m, cb: AgentRunCallbacks): Promise<AgentRunRecord> {
              capturedGetters.getSkillConfig?.()
              capturedGetters.getUserSkills?.()
              const t1 = registry.get("mcp_no_exec")
              const t2 = registry.get("mcp_obj_exec")
              const t3 = registry.get("mcp_undef_exec")
              if (t1) mcpExecResults.t1 = await t1.execute({})
              if (t2) mcpExecResults.t2 = await t2.execute({})
              if (t3) mcpExecResults.t3 = await t3.execute({})
              cb.onDone()
              return { toolCalls: [], roundsUsed: 1, finalText: "done" }
            },
          },
        },
      })
      expect(result.ok).toBe(true)
      expect(mcpExecResults).toEqual({
        t1: "",
        t2: '{"ok":1}',
        t3: '""',
      })
      expect(disposeMock).toHaveBeenCalledTimes(1)
    } finally {
      releaseProjectRunLease(lease)
    }
  })

  it("handles exception before userMcpDispose is assigned", async () => {
    loadEffectiveMcpConfigMock.mockRejectedValueOnce(new Error("mcp init crash"))
    await expect(
      runMainControlAgent({
        projectPath: "/proj-crash",
        wikiPath: "/proj-crash/wiki",
        goal: "触发 MCP 初始化异常",
        llmConfig: LLM,
        enableUserMcpTools: true,
        userMcpConfig: null,
      }),
    ).rejects.toThrow("mcp init crash")
  })
})
