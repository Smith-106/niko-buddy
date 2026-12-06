import type { AiCapability } from "./types"
import type { Tool } from "./types"
import { adaptMcpTool } from "./adapter"
import type { McpConfig } from "./config"
import type { McpToolCaller, McpToolDescriptor } from "./types"
import type { RealMcpConnector } from "./real-connector"

interface McpRuntime {
  mcpTools: Tool[]
  mcpCapabilities: AiCapability[]
  warnings: string[]
}

export const defaultUnavailableMcpCaller: McpToolCaller = async (request) => ({
  status: "error",
  content: "",
  summary: "",
  message: `MCP 服务“${request.serverName}”尚未连接，普通 AI 会话可以继续。本次未使用该 MCP 的外部结果。`,
})

export function buildMcpRuntime(
  config: McpConfig | null | undefined,
  caller: McpToolCaller = defaultUnavailableMcpCaller,
  realConnector?: Pick<RealMcpConnector, "caller"> & Partial<Pick<RealMcpConnector, "mergeRemoteTools">>,
): McpRuntime {
  const mcpTools: Tool[] = []
  const mcpCapabilities: AiCapability[] = []
  const warnings: string[] = []

  for (const server of config?.servers ?? []) {
    if (!server.enabled) continue

    const descriptors =
      typeof realConnector?.mergeRemoteTools === "function"
        ? realConnector.mergeRemoteTools(server.id, server.tools)
        : server.tools

    for (const descriptor of descriptors) {
      const normalized: McpToolDescriptor = {
        ...descriptor,
        serverId: descriptor.serverId || server.id,
        serverName: descriptor.serverName || server.name,
      }
      const selectedCaller =
        realConnector && (Boolean(server.command?.trim()) || isRemoteMcpServer(server))
          ? realConnector.caller
          : caller
      const result = adaptMcpTool(normalized, selectedCaller)
      if (!result.ok) {
        warnings.push(`MCP 工具“${server.name}/${descriptor.name}”未启用：${result.error}`)
        continue
      }

      mcpTools.push(result.tool)
      mcpCapabilities.push(toMcpCapability(normalized, result.tool))
    }
  }

  return { mcpTools, mcpCapabilities, warnings }
}

function isRemoteMcpServer(server: McpConfig["servers"][number]): boolean {
  return server.transport === "http" || server.transport === "sse"
}

const READ_ONLY_MCP_OPERATIONS = new Set(["read", "analysis", "suggestion"])

function toMcpCapability(descriptor: McpToolDescriptor, tool: Tool): AiCapability {
  const isReadOnly = tool.category !== "write" && READ_ONLY_MCP_OPERATIONS.has(descriptor.operation)
  return {
    id: `mcp:${descriptor.serverId}:${descriptor.name}`,
    name: `${descriptor.serverName} / ${descriptor.name}`,
    kind: "mcp_tool",
    permission: tool.permission ?? (tool.category === "write" ? "confirm" : "auto"),
    // Phase 2：只读查询类 MCP 工具在 standard 与 strict 模式均可用；写/删/覆盖类仍严格限定 strict。
    modes: isReadOnly ? ["standard", "strict"] : ["strict"],
    intents: ["character_query", "setting_query", "search_plot", "general"],
    toolName: tool.name,
    source: "mcp",
  }
}
