import { describe, expect, it, vi } from "vitest"
import { buildMcpRuntime, defaultUnavailableMcpCaller } from "./runtime"
import type { McpConfig } from "./config"
import type { McpToolDescriptor } from "./types"

function descriptor(operation: McpToolDescriptor["operation"], name = "query_graph"): McpToolDescriptor {
  return {
    serverId: "graph",
    serverName: "Knowledge Graph",
    name,
    description: "Query graph",
    operation,
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "Query" } },
      required: ["query"],
    },
  }
}

describe("buildMcpRuntime", () => {
  it("ignores disabled servers", () => {
    const config: McpConfig = {
      servers: [{ id: "graph", name: "Graph", enabled: false, transport: "stdio", tools: [descriptor("read")] }],
    }

    const runtime = buildMcpRuntime(config)

    expect(runtime.mcpTools).toEqual([])
    expect(runtime.mcpCapabilities).toEqual([])
    expect(runtime.warnings).toEqual([])
  })

  it("builds tools and capabilities for enabled read and analysis MCP descriptors", () => {
    const config: McpConfig = {
      servers: [{
        id: "graph",
        name: "Graph",
        enabled: true,
        transport: "stdio",
        tools: [descriptor("read"), descriptor("analysis", "analyze_relation")],
      }],
    }

    const runtime = buildMcpRuntime(config)

    expect(runtime.mcpTools.map((tool) => tool.name)).toEqual([
      "mcp_graph_query_graph",
      "mcp_graph_analyze_relation",
    ])
    expect(runtime.mcpCapabilities).toContainEqual(expect.objectContaining({
      kind: "mcp_tool",
      toolName: "mcp_graph_query_graph",
      source: "mcp",
    }))
    expect(runtime.mcpCapabilities).toContainEqual(expect.objectContaining({
      kind: "mcp_tool",
      toolName: "mcp_graph_analyze_relation",
      source: "mcp",
    }))
  })

  it("rejects destructive and unsupported MCP descriptors with Chinese warnings", () => {
    const badSchema: McpToolDescriptor = {
      ...descriptor("read", "bad"),
      inputSchema: {
        type: "object",
        properties: { cb: { type: "function" } },
      },
    }
    const config: McpConfig = {
      servers: [{
        id: "graph",
        name: "Graph",
        enabled: true,
        transport: "stdio",
        tools: [descriptor("delete"), descriptor("overwrite"), badSchema],
      }],
    }

    const runtime = buildMcpRuntime(config)

    expect(runtime.mcpTools).toEqual([])
    expect(runtime.mcpCapabilities).toEqual([])
    expect(runtime.warnings.join("\n")).toContain("MCP")
    expect(runtime.warnings.join("\n")).toContain("未启用")
  })

  it("default caller returns Chinese unavailable degradation", async () => {
    const result = await defaultUnavailableMcpCaller({
      serverId: "graph",
      serverName: "Knowledge Graph",
      toolName: "query_graph",
      nikoBuddyToolName: "mcp_graph_query_graph",
    }, { query: "主角关系" })

    expect(result.status).toBe("error")
    expect(result.message).toContain("MCP")
    expect(result.message).toContain("未连接")
  })

  it("server 配置 command 且提供 realConnector 时使用真实 caller", async () => {
    const realCaller = vi.fn(async () => ({
      status: "ok" as const,
      content: "真实结果",
      summary: "真实结果",
    }))
    const config: McpConfig = {
      servers: [{
        id: "graph",
        name: "Graph",
        enabled: true,
        command: "node",
        transport: "stdio",
        tools: [descriptor("read")],
      }],
    }

    const runtime = buildMcpRuntime(config, defaultUnavailableMcpCaller, { caller: realCaller } as any)
    await runtime.mcpTools[0]?.execute?.({ query: "主角" })

    expect(realCaller).toHaveBeenCalledWith(
      expect.objectContaining({ serverId: "graph", toolName: "query_graph" }),
      { query: "主角" },
    )
  })

  it("A-13: 远程 http 与 sse 服务（无 command）提供 realConnector 时路由真实 caller，缺失 command 的 stdio 仍降级", async () => {
    const realCaller = vi.fn(async () => ({
      status: "ok" as const,
      content: "远程结果",
      summary: "远程结果",
    }))
    const config: McpConfig = {
      servers: [
        {
          id: "remote-http",
          name: "Remote HTTP",
          enabled: true,
          transport: "http",
          endpoint: "https://mcp.example.com/rpc",
          tools: [{ ...descriptor("read"), serverId: "remote-http", serverName: "Remote HTTP" }],
        },
        {
          id: "remote-sse",
          name: "Remote SSE",
          enabled: true,
          transport: "sse",
          tools: [{ ...descriptor("read"), serverId: "remote-sse", serverName: "Remote SSE", name: "stream_graph" }],
        },
        {
          id: "broken-stdio",
          name: "Broken Stdio",
          enabled: true,
          transport: "stdio",
          command: "   ",
          tools: [{ ...descriptor("read"), serverId: "broken-stdio", serverName: "Broken Stdio", name: "local_only" }],
        },
      ],
    }

    const runtime = buildMcpRuntime(config, defaultUnavailableMcpCaller, { caller: realCaller })
    expect(runtime.mcpTools).toHaveLength(3)

    await runtime.mcpTools[0]?.execute?.({ query: "http" })
    expect(realCaller).toHaveBeenLastCalledWith(
      expect.objectContaining({ serverId: "remote-http", toolName: "query_graph" }),
      { query: "http" },
    )

    await runtime.mcpTools[1]?.execute?.({ query: "sse" })
    expect(realCaller).toHaveBeenLastCalledWith(
      expect.objectContaining({ serverId: "remote-sse", toolName: "stream_graph" }),
      { query: "sse" },
    )

    const fallbackRaw = await runtime.mcpTools[2]?.execute?.({ query: "stdio" })
    const fallback = JSON.parse(String(fallbackRaw)) as { status: string; message?: string }
    expect(realCaller).toHaveBeenCalledTimes(2)
    expect(fallback.status).toBe("error")
    expect(fallback.message).toContain("尚未连接")
  })

  it("merges dynamically discovered tools via realConnector.mergeRemoteTools when static server.tools is empty", async () => {
    const realCaller = vi.fn(async () => ({ status: "ok" as const, content: "dynamic-ok", summary: "ok" }))
    const mergeRemoteTools = vi.fn((_serverId: string, _local: McpToolDescriptor[]) => [
      { ...descriptor("read"), serverId: "remote-http", serverName: "Remote HTTP", name: "discovered_tool" },
    ])
    const config: McpConfig = {
      servers: [
        {
          id: "remote-http",
          name: "Remote HTTP",
          enabled: true,
          transport: "http",
          endpoint: "https://remote.example.com/mcp",
          tools: [],
        },
      ],
    }

    const runtime = buildMcpRuntime(config, defaultUnavailableMcpCaller, { caller: realCaller, mergeRemoteTools })
    expect(mergeRemoteTools).toHaveBeenCalledWith("remote-http", [])
    expect(runtime.mcpTools).toHaveLength(1)
    expect(runtime.mcpTools[0]?.name).toBe("mcp_remote_http_discovered_tool")
    await runtime.mcpTools[0]?.execute?.({ query: "lore" })
    expect(realCaller).toHaveBeenCalledWith(
      expect.objectContaining({ serverId: "remote-http", toolName: "discovered_tool" }),
      { query: "lore" },
    )
  })

  it("handles null/undefined config, blank descriptor serverId/serverName fallbacks, and write operation strict-only capability", () => {
    expect(buildMcpRuntime(null)).toEqual({ mcpTools: [], mcpCapabilities: [], warnings: [] })
    expect(buildMcpRuntime(undefined)).toEqual({ mcpTools: [], mcpCapabilities: [], warnings: [] })

    const fallbackConfig: McpConfig = {
      servers: [
        {
          id: "srv-fallback",
          name: "Fallback Server",
          enabled: true,
          transport: "stdio",
          tools: [
            { ...descriptor("suggestion", "suggest_plot"), serverId: "", serverName: "" },
            { ...descriptor("read", "explicit_srv"), serverId: "custom-id", serverName: "Custom Name" },
          ],
        },
      ],
    }
    const rt = buildMcpRuntime(fallbackConfig)
    expect(rt.mcpTools).toHaveLength(2)
    expect(rt.mcpCapabilities[0]).toMatchObject({
      id: "mcp:srv-fallback:suggest_plot",
      name: "Fallback Server / suggest_plot",
      modes: ["standard", "strict"],
    })
    expect(rt.mcpCapabilities[1]).toMatchObject({
      id: "mcp:custom-id:explicit_srv",
      name: "Custom Name / explicit_srv",
    })
  })
})
