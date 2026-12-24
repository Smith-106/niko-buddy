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

  it("shrinks full Main Control built-in tool surface to core pinned tools and discovers deferred built-ins by Chinese & English keywords", async () => {
    const { ToolRegistry } = await import("./registry")
    const { applyWorkflowFallbackToRegistry } = await import(
      "@/lib/novel/control-plane/main-control-helpers"
    )
    const { createMainControlReferenceTools } = await import(
      "@/lib/novel/control-plane/main-control-reference-tools"
    )
    const { createMainControlClosureTools } = await import(
      "@/lib/novel/control-plane/main-control-closure-tools"
    )
    const { createMainControlMcpWriteTools } = await import(
      "@/lib/novel/control-plane/main-control-mcp-tools"
    )
    const { createMainControlStewardTools } = await import(
      "@/lib/novel/control-plane/main-control-steward-tools"
    )
    const { createMainControlAntigravitySubagentTools } = await import(
      "@/lib/novel/control-plane/main-control-antigravity-tool"
    )

    const baseCoreNames = [
      "list_chapters", "read_chapter", "write_chapter", "read_outline", "write_outline_node",
      "read_memory", "load_context", "workflow_next", "canon_query", "character_read",
      "foreshadowing_list", "gate_check_mechanical", "chapter_diff", "read_chapter_summary",
      "run_six_dim_review", "run_anti_ai_check", "run_chapter_workflow",
    ]
    const secondaryBaseNames = [
      "audit_longform_health", "skills_list", "skills_get", "read_deduction",
      "list_deductions", "read_outline_history", "apply_skill",
      "project_create", "project_open", "project_switch",
    ]
    const allBuiltInTools: Tool[] = [
      ...baseCoreNames.map((name) => makeTool(name, `核心工具 ${name}`)),
      ...secondaryBaseNames.map((name) => makeTool(name, `次级内置工具 ${name}`)),
      ...createMainControlReferenceTools("/proj"),
      ...createMainControlClosureTools("/proj"),
      ...createMainControlMcpWriteTools("/proj"),
      ...createMainControlStewardTools("/proj"),
      ...createMainControlAntigravitySubagentTools("/proj"),
    ]
    expect(allBuiltInTools.length).toBeGreaterThanOrEqual(45)

    const registry = new ToolRegistry()
    for (const tool of allBuiltInTools) registry.register(tool)
    const config: AgentConfig = {
      maxRounds: 8,
      tools: allBuiltInTools,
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
    applyWorkflowFallbackToRegistry(registry, config, () => ({}))

    const policy = applyDeferredToolPolicy(config.tools)
    expect(policy.usedDefer).toBe(true)
    expect(policy.searchTool?.name).toBe(TOOL_SEARCH_NAME)
    // 45+ 全量内置工具被显著收敛到 ~20 个核心常驻工具（含 tool_search）
    expect(policy.pinnedTools.length).toBeLessThanOrEqual(22)
    expect(policy.deferredTools.length).toBeGreaterThanOrEqual(25)
    expect(policy.pinnedTools.map((t) => t.name)).toContain("read_chapter")
    expect(policy.pinnedTools.map((t) => t.name)).toContain("write_chapter")
    expect(policy.pinnedTools.map((t) => t.name)).toContain("planning_studio")
    expect(policy.pinnedTools.map((t) => t.name)).toContain("review_impact_studio")

    // 中文关键词命中延迟加载内置工具
    const zhRef = JSON.parse(await policy.searchTool!.execute({ query: "参考包 写作技法" })) as {
      discoveredNames: string[]
    }
    expect(zhRef.discoveredNames).toContain("search_reference_pack")

    const zhExport = JSON.parse(await policy.searchTool!.execute({ query: "导出书稿 EPUB" })) as {
      discoveredNames: string[]
    }
    expect(zhExport.discoveredNames).toContain("export_book")

    const zhSoul = JSON.parse(await policy.searchTool!.execute({ query: "灵魂光环 角色声音" })) as {
      discoveredNames: string[]
    }
    expect(zhSoul.discoveredNames).toContain("character_soul_studio")

    // 英文关键词命中延迟加载内置工具
    const enSubagent = JSON.parse(await policy.searchTool!.execute({ query: "subagent delegate agy" })) as {
      discoveredNames: string[]
    }
    expect(enSubagent.discoveredNames).toContain("delegate_antigravity_subagent")

    const enBackup = JSON.parse(await policy.searchTool!.execute({ query: "maintenance backup ops" })) as {
      discoveredNames: string[]
    }
    expect(enBackup.discoveredNames).toContain("maintenance_ops_studio")

    // 发现后按首次发现顺序 append-only 追加到常驻前缀尾部（零 Prompt Cache 击穿）
    const wireAfterDiscovery = resolveWireToolsWithDeferredDiscovery(
      policy.pinnedTools,
      policy.deferredTools,
      [
        {
          role: "tool",
          name: TOOL_SEARCH_NAME,
          tool_call_id: "t1",
          content: JSON.stringify({ discoveredNames: ["export_book"] }),
        },
        {
          role: "tool",
          name: TOOL_SEARCH_NAME,
          tool_call_id: "t2",
          content: JSON.stringify({ discoveredNames: ["search_reference_pack"] }),
        },
      ],
    )
    expect(wireAfterDiscovery.slice(0, policy.pinnedTools.length).map((t) => t.name)).toEqual(
      policy.pinnedTools.map((t) => t.name),
    )
    expect(wireAfterDiscovery.slice(policy.pinnedTools.length).map((t) => t.name)).toEqual([
      "export_book",
      "search_reference_pack",
    ])
  })
})
