import { MAX_SCHEMA_DEPTH, type McpJsonSchema, type McpJsonSchemaProperty, type McpToolCaller, type McpToolDescriptor, type McpToolOperation, type McpToolPolicy, type Tool, type ToolParameter } from "./types"
import { toErrorMessage } from "@/lib/utils"

const SUPPORTED_PARAMETER_TYPES = new Set<ToolParameter["type"]>([
  "string",
  "number",
  "boolean",
  "object",
  "array",
  "integer",
])

type AdaptMcpToolResult =
  | { ok: true; tool: Tool }
  | { ok: false; error: string }

export function mapMcpOperationToToolPolicy(operation: McpToolOperation): McpToolPolicy {
  if (operation === "read") {
    return { category: "read", permission: "auto", blocked: false }
  }
  if (operation === "analysis" || operation === "suggestion") {
    return { category: "action", permission: "auto", blocked: false }
  }
  if (operation === "write") {
    return { category: "write", permission: "confirm", blocked: false }
  }
  return { category: "write", permission: "confirm", blocked: true }
}

export function adaptMcpTool(
  descriptor: McpToolDescriptor,
  caller: McpToolCaller,
): AdaptMcpToolResult {
  const policy = mapMcpOperationToToolPolicy(descriptor.operation)
  if (policy.blocked) {
    return {
      ok: false,
      error: "高风险 MCP 工具暂未启用。删除或覆盖类 MCP 操作需要单独安全设计。",
    }
  }

  const converted = mcpSchemaToToolParameters(descriptor.inputSchema)
  if (!converted.ok) return converted

  return {
    ok: true,
    tool: createMcpToolFromParameters(descriptor, caller, converted.parameters),
  }
}

function mcpToolName(descriptor: McpToolDescriptor): string {
  return `mcp_${sanitizeName(descriptor.serverId)}_${sanitizeName(descriptor.name)}`
}

function createMcpToolFromParameters(
  descriptor: McpToolDescriptor,
  caller: McpToolCaller,
  parameters: Record<string, ToolParameter>,
): Tool {
  const policy = mapMcpOperationToToolPolicy(descriptor.operation)
  const nikoBuddyToolName = mcpToolName(descriptor)
  return {
    name: nikoBuddyToolName,
    description: descriptor.description,
    category: policy.category,
    permission: policy.permission,
    parameters,
    execute: async (params: Record<string, unknown>, signal?: AbortSignal) => {
      try {
        const req = {
          serverId: descriptor.serverId,
          serverName: descriptor.serverName,
          toolName: descriptor.name,
          nikoBuddyToolName,
        }
        const result =
          signal !== undefined
            ? await caller(req, params, signal)
            : await caller(req, params)
        return JSON.stringify({
          status: result.status,
          serverId: descriptor.serverId,
          serverName: descriptor.serverName,
          toolName: descriptor.name,
          content: result.content,
          ...(result.summary !== undefined &&
          result.summary !== "" &&
          result.summary !== result.content
            ? { summary: result.summary }
            : {}),
          ...(result.message !== undefined ? { message: result.message } : {}),
        })
      } catch (error) {
        return JSON.stringify({
          status: "error",
          serverId: descriptor.serverId,
          serverName: descriptor.serverName,
          toolName: descriptor.name,
          content: "",
          message: `MCP 调用失败，普通 AI 会话可以继续。原因：${toErrorMessage(error)}`,
        })
      }
    },
  }
}

function mcpSchemaToToolParameters(schema: McpJsonSchema): { ok: true; parameters: Record<string, ToolParameter> } | { ok: false; error: string } {
  if (!schema.properties) {
    return { ok: true, parameters: {} }
  }
  return convertPropertiesMap(schema.properties, new Set(schema.required ?? []), 1)
}

function convertPropertiesMap(
  rawProperties: Record<string, McpJsonSchemaProperty>,
  required: Set<string>,
  depth: number,
): { ok: true; parameters: Record<string, ToolParameter> } | { ok: false; error: string } {
  if (depth > MAX_SCHEMA_DEPTH) {
    return { ok: false, error: `MCP 参数 Schema 嵌套深度超过上限（>${MAX_SCHEMA_DEPTH}）` }
  }
  const parameters: Record<string, ToolParameter> = {}
  for (const [name, property] of Object.entries(rawProperties)) {
    const converted = convertProperty(name, property, required.has(name), depth)
    if (!converted.ok) return converted
    parameters[name] = converted.parameter
  }
  return { ok: true, parameters }
}

function convertProperty(
  name: string,
  property: McpJsonSchemaProperty,
  isRequired: boolean | undefined,
  depth: number,
): { ok: true; parameter: ToolParameter } | { ok: false; error: string } {
  if (depth > MAX_SCHEMA_DEPTH) {
    return { ok: false, error: `MCP 参数 Schema 嵌套深度超过上限（>${MAX_SCHEMA_DEPTH}）：${name}` }
  }
  if (!property || typeof property !== "object") {
    return { ok: false, error: `无效的 MCP 参数定义：${name}` }
  }
  if (!SUPPORTED_PARAMETER_TYPES.has(property.type as ToolParameter["type"])) {
    return { ok: false, error: `不支持的 MCP 参数类型：${name}=${property.type}` }
  }
  if (
    property.enum !== undefined &&
    (!Array.isArray(property.enum) || property.enum.some((item) => typeof item !== "string"))
  ) {
    return { ok: false, error: `不支持的 MCP 枚举参数：${name}` }
  }

  let nestedProperties: Record<string, ToolParameter> | undefined
  if (property.type === "object" && property.properties !== undefined) {
    if (typeof property.properties !== "object" || property.properties === null) {
      return { ok: false, error: `无效的 MCP 嵌套对象属性：${name}` }
    }
    const nested = convertPropertiesMap(
      property.properties,
      new Set(Array.isArray(property.required) ? property.required : []),
      depth + 1,
    )
    if (!nested.ok) return nested
    nestedProperties = nested.parameters
  }

  let convertedItems: ToolParameter | undefined
  if (property.type === "array" && property.items !== undefined) {
    if (typeof property.items !== "object" || property.items === null) {
      return { ok: false, error: `不支持的 MCP 数组元素 Schema：${name}` }
    }
    const itemRes = convertProperty(`${name}[]`, property.items, undefined, depth + 1)
    if (!itemRes.ok) return itemRes
    convertedItems = itemRes.parameter
  }

  return {
    ok: true,
    parameter: {
      type: property.type as ToolParameter["type"],
      description: property.description ?? name,
      ...(isRequired !== undefined ? { required: isRequired } : {}),
      enum: property.enum,
      ...(nestedProperties !== undefined ? { properties: nestedProperties } : {}),
      ...(convertedItems !== undefined ? { items: convertedItems } : {}),
    },
  }
}

function sanitizeName(value: string): string {
  const sanitized = value.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "")
  return sanitized || "tool"
}
