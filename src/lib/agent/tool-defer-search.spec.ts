// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import type { AgentConfig, AgentMessage, Tool } from "./types"
import { toOpenAIToolsWithDeferred } from "./tools-schema"
import {
  DEFAULT_DEFER_TOOL_THRESHOLD,
  applyDeferredToolPolicy,
  resolveWireToolsWithDeferredDiscovery,
} from "./tool-defer-search"

const TOOL_SEARCH_NAME = "tool_search"

function makeTool(name: string, description: string, extras: Partial<Tool> = {}): Tool {
  return {
    name,
    description,
    category: "read",
    permission: "auto",
    parameters: {
      query: { type: "string", description: "检索词" },
    },
    execute: async () => "ok",
    ...extras,
  }
}

describe("tool-defer-search (W2-3)", () => {
  it("keeps tools untouched when <= threshold and no explicit deferLoading", async () => {
    const tools = [
      makeTool("read_chapter", "读章节", {
        parameters: {
          mode: { type: "string", description: "读取模式", enum: ["full", "summary"], required: true },
        },
      }),
      makeTool("mcp:notion_search", "Notion 搜索"),
    ]
    const res = applyDeferredToolPolicy(tools)
    expect(res.usedDefer).toBe(false)
    expect(res.searchTool).toBeNull()
    expect(res.deferredTools).toEqual([])
    expect(res.pinnedTools.map((t) => t.name)).toEqual(["read_chapter", "mcp:notion_search"])
    const openAiDefs = toOpenAIToolsWithDeferred(res.pinnedTools, res.deferredTools, [])
    expect(openAiDefs[0]!.function.parameters.properties).toMatchObject({
      mode: { type: "string", enum: ["full", "summary"] },
    })

    // 自定义 threshold 与 deferPredicate，以及同分按字典序破平局
    const custom = applyDeferredToolPolicy(
      [
        makeTool("core_a", "核心"),
        makeTool("mcp:z_tool", "相同描述", { parameters: {} }),
        makeTool("mcp:a_tool", "相同描述", { parameters: {} }),
      ],
      { threshold: 2 },
    )
    expect(custom.usedDefer).toBe(true)
    const tiedOut = JSON.parse(await custom.searchTool!.execute({ query: "相同描述" })) as {
      discoveredNames: string[]
    }
    expect(tiedOut.discoveredNames).toEqual(["mcp:a_tool", "mcp:z_tool"])
    const missOut = JSON.parse(await custom.searchTool!.execute({ query: "完全不存在的词xyz" })) as {
      discoveredNames: string[]
    }
    expect(missOut.discoveredNames).toEqual([])
  })

  it("defers external MCP tools when exceeding threshold and supports BM25 tool_search", async () => {
    const coreTools = Array.from({ length: DEFAULT_DEFER_TOOL_THRESHOLD }, (_, i) =>
      makeTool(`core_tool_${i}`, `核心工具 ${i}`),
    )
    const mcpTools = [
      makeTool("mcp_weather_forecast", "查询天气预报与降雨概率", {
        searchHints: ["meteorology", "rain"],
      }),
      makeTool("mcp_calendar_events", "读取日历日程与提醒"),
    ]
    const policy = applyDeferredToolPolicy([...coreTools, ...mcpTools])
    expect(policy.usedDefer).toBe(true)
    expect(policy.deferredTools.map((t) => t.name)).toEqual([
      "mcp_weather_forecast",
      "mcp_calendar_events",
    ])
    expect(policy.pinnedTools[policy.pinnedTools.length - 1]!.name).toBe(TOOL_SEARCH_NAME)

    const hitsOut = JSON.parse(
      await policy.searchTool!.execute({ query: "天气 降雨 rain" }),
    ) as { discoveredNames: string[] }
    expect(hitsOut.discoveredNames[0]).toBe("mcp_weather_forecast")

    const emptyOut = JSON.parse(await policy.searchTool!.execute({ query: "   " })) as {
      discoveredNames: string[]
    }
    expect(emptyOut.discoveredNames).toEqual([])

    const searchOut = JSON.parse(
      await policy.searchTool!.execute({ query: "日历 日程", limit: 3 }),
    ) as { discoveredNames: string[]; matchedTools: Array<{ name: string }> }
    expect(searchOut.discoveredNames).toEqual(["mcp_calendar_events"])
    expect(searchOut.matchedTools[0]!.name).toBe("mcp_calendar_events")

    const defaultLimitOut = JSON.parse(
      await policy.searchTool!.execute({ query: "weather" }),
    ) as { discoveredNames: string[] }
    expect(defaultLimitOut.discoveredNames).toContain("mcp_weather_forecast")

    const nonStringQueryOut = JSON.parse(
      await policy.searchTool!.execute({ query: 123 }),
    ) as { discoveredNames: string[] }
    expect(nonStringQueryOut.discoveredNames).toEqual([])

    // 传入已有 tool_search 与 deferLoading: false 时正确跳过重复 tool_search 与显式常驻工具
    const withExisting = applyDeferredToolPolicy([
      policy.searchTool!,
      makeTool("mcp_pinned", "显式常驻", { deferLoading: false }),
      makeTool("custom_deferred", "显式延迟", { deferLoading: true }),
    ])
    expect(withExisting.usedDefer).toBe(true)
    expect(withExisting.pinnedTools.map((t) => t.name)).toContain("mcp_pinned")
    expect(withExisting.deferredTools.map((t) => t.name)).toEqual(["custom_deferred"])
  })

  it("preserves Prompt Cache prefix invariant by strictly appending discovered tools at tail in discovery order", () => {
    const pinned = [makeTool("a_core", "核心 A"), makeTool("b_core", "核心 B")]
    const deferred = [
      makeTool("mcp_z_last", "Z 工具", { deferLoading: true }),
      makeTool("mcp_a_first", "A 工具", { deferLoading: true }),
    ]

    const messagesRound1: AgentMessage[] = [{ role: "user", content: "先查 Z" }]
    const round1Wire = toOpenAIToolsWithDeferred(pinned, deferred, messagesRound1)
    expect(round1Wire.map((t) => t.function.name)).toEqual(["a_core", "b_core"])

    const messagesRound2: AgentMessage[] = [
      ...messagesRound1,
      {
        role: "tool",
        name: TOOL_SEARCH_NAME,
        tool_call_id: "tc1",
        content: JSON.stringify({ discoveredNames: ["mcp_z_last", "a_core"] }),
      },
      {
        role: "tool",
        name: "other_tool",
        tool_call_id: "tc_other",
        content: JSON.stringify({ discoveredNames: ["mcp_a_first"] }),
      },
      {
        role: "tool",
        name: TOOL_SEARCH_NAME,
        tool_call_id: "tc_bad",
        content: "{not valid json discoveredNames",
      },
      {
        role: "tool",
        name: TOOL_SEARCH_NAME,
        tool_call_id: "tc_non_array",
        content: JSON.stringify({ discoveredNames: "not-an-array" }),
      },
      {
        role: "tool",
        name: TOOL_SEARCH_NAME,
        tool_call_id: "tc_no_brace",
        content: "discoveredNames without braces",
      },
      {
        role: "tool",
        name: TOOL_SEARCH_NAME,
        tool_call_id: "tc_non_string",
        content: null as unknown as string,
      },
      {
        role: "tool",
        name: TOOL_SEARCH_NAME,
        tool_call_id: "tc_unknown_tool",
        content: JSON.stringify({ discoveredNames: ["nonexistent_deferred_tool"] }),
      },
    ]
    const round2Wire = toOpenAIToolsWithDeferred(pinned, deferred, messagesRound2)
    expect(round2Wire.map((t) => t.function.name)).toEqual(["a_core", "b_core", "mcp_z_last"])
    expect(resolveWireToolsWithDeferredDiscovery(pinned, [], messagesRound2)).toEqual(pinned)

    // 第二次发现 mcp_a_first（字典序虽早于 mcp_z_last，但必须严格 append 在尾部不重排！）
    const messagesRound3: AgentMessage[] = [
      ...messagesRound2,
      {
        role: "tool",
        name: TOOL_SEARCH_NAME,
        tool_call_id: "tc2",
        content: `前缀说明 ${JSON.stringify({ discoveredNames: ["mcp_a_first", "mcp_z_last"] })}`,
      },
    ]
    const round3Wire = resolveWireToolsWithDeferredDiscovery(pinned, deferred, messagesRound3)
    expect(round3Wire.map((t) => t.name)).toEqual([
      "a_core",
      "b_core",
      "mcp_z_last",
      "mcp_a_first",
    ])
  })

  it("wires deferred tool policy cleanly via applyWorkflowFallbackToRegistry", async () => {
    const { ToolRegistry } = await import("./registry")
    const { applyWorkflowFallbackToRegistry } = await import(
      "@/lib/novel/control-plane/main-control-helpers"
    )
    const registry = new ToolRegistry()
    const core = makeTool("read_chapter", "读章节")
    const mcp = makeTool("mcp_notion_query", "查询 Notion", { deferLoading: true })
    registry.register(core)
    registry.register(mcp)

    const configNoDefer: AgentConfig = {
      maxRounds: 5,
      tools: [core],
      systemPrompt: "sys",
      llmConfig: {
        provider: "openai",
        model: "gpt-4o",
        apiKey: "k",
        customEndpoint: "",
        ollamaUrl: "",
        maxContextSize: 128000,
      },
    }
    applyWorkflowFallbackToRegistry(registry, configNoDefer, () => ({}))
    expect(registry.get(TOOL_SEARCH_NAME)).toBeUndefined()

    const configWithDefer: AgentConfig = { ...configNoDefer, tools: [core, mcp] }
    applyWorkflowFallbackToRegistry(registry, configWithDefer, () => ({}))
    expect(registry.get(TOOL_SEARCH_NAME)).toBeDefined()
    expect(configWithDefer.tools.map((t) => t.name)).toEqual([
      "read_chapter",
      TOOL_SEARCH_NAME,
      "mcp_notion_query",
    ])
  })
})
