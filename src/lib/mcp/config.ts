import { MAX_SCHEMA_DEPTH, type McpJsonSchema, type McpJsonSchemaProperty, type McpToolDescriptor, type McpToolOperation } from "./types"
import mcpContracts from "./mcp-contracts.json"

export const MIN_MCP_TIMEOUT_MS = mcpContracts.mcpRpcMinTimeoutMs
export const MAX_MCP_TIMEOUT_MS = mcpContracts.mcpRpcMaxTimeoutMs
export const DEFAULT_MCP_TIMEOUT_MS = mcpContracts.mcpRpcDefaultTimeoutMs

/** MCP transport kinds: local stdio subprocess or opt-in remote HTTP/SSE. */
export type McpTransport = "stdio" | "http" | "sse"

export interface McpServerConfig {
  id: string
  name: string
  enabled: boolean
  /** stdio (spawn command) by default; http/sse dispatch through TauriRemoteMcpTransport. */
  transport: McpTransport
  endpoint?: string
  command?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  /** 来源许可证标识（供 stdio C6 审计使用，如 `"MIT"` / `"Apache-2.0"`）。 */
  license?: string
  /** 覆盖该 MCP 服务的默认调用超时时间（毫秒）。 */
  timeoutMs?: number
  tools: McpToolDescriptor[]
}

export interface McpConfig {
  servers: McpServerConfig[]
}

export const DEFAULT_MCP_CONFIG: McpConfig = {
  servers: [],
}

const MCP_OPERATIONS: McpToolOperation[] = ["read", "analysis", "suggestion", "write", "delete", "overwrite"]

export function normalizeMcpConfig(input?: unknown): McpConfig {
  if (!isRecord(input) || !Array.isArray(input.servers)) return DEFAULT_MCP_CONFIG
  return {
    servers: input.servers
      .map((server) => normalizeMcpServerConfig(server))
      .filter((server): server is McpServerConfig => Boolean(server)),
  }
}

export function normalizeMcpServerConfig(input: unknown): McpServerConfig | null {
  if (!isRecord(input)) return null
  const id = readTrimmedString(input.id)
  const name = readTrimmedString(input.name)
  if (!id || !name) return null

  const tools = Array.isArray(input.tools)
    ? input.tools
      .map((tool) => normalizeMcpToolDescriptor(tool, id, name))
      .filter((tool): tool is McpToolDescriptor => Boolean(tool))
    : []

  const license = readOptionalTrimmedString(input.license)
  const timeoutMs = readOptionalPositiveTimeoutMs(input.timeoutMs)
  const endpoint = readOptionalTrimmedString(input.endpoint)
  const transport: McpTransport =
    input.transport === "http" ? "http" : input.transport === "sse" ? "sse" : "stdio"

  return {
    id,
    name,
    enabled: input.enabled !== false,
    transport,
    ...(endpoint !== undefined ? { endpoint } : {}),
    command: readOptionalTrimmedString(input.command),
    args: readStringArray(input.args),
    cwd: readOptionalTrimmedString(input.cwd),
    env: readStringRecord(input.env),
    ...(license !== undefined ? { license } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    tools,
  }
}

export function createSampleGraphMcpServer(): McpServerConfig {
  return {
    id: "graph",
    name: "Knowledge Graph",
    enabled: true,
    transport: "stdio",
    license: "MIT",
    tools: [
      {
        serverId: "graph",
        serverName: "Knowledge Graph",
        name: "query_graph",
        description: "Query relationship and setting facts from a graph MCP service.",
        operation: "read",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search query" },
          },
          required: ["query"],
        },
      },
      {
        serverId: "graph",
        serverName: "Knowledge Graph",
        name: "analyze_relation",
        description: "Analyze character or plot relationships from graph context.",
        operation: "analysis",
        inputSchema: {
          type: "object",
          properties: {
            subject: { type: "string", description: "Subject to analyze" },
            target: { type: "string", description: "Optional target" },
          },
          required: ["subject"],
        },
      },
    ],
  }
}

function normalizeMcpToolDescriptor(input: unknown, serverId: string, serverName: string): McpToolDescriptor | null {
  if (!isRecord(input)) return null
  const name = readTrimmedString(input.name)
  const description = readTrimmedString(input.description)
  const operation = readOperation(input.operation)
  const inputSchema = normalizeMcpJsonSchema(input.inputSchema)
  if (!name || !description || !operation || !inputSchema) return null

  return {
    serverId: readTrimmedString(input.serverId) || serverId,
    serverName: readTrimmedString(input.serverName) || serverName,
    name,
    description,
    operation,
    inputSchema,
  }
}

/** 规范化 MCP 工具入参 JSON Schema，支持递归 object/array/enum（超过 MAX_SCHEMA_DEPTH 返回 null）。 */
export function normalizeMcpJsonSchema(input: unknown): McpJsonSchema | null {
  if (!isRecord(input) || input.type !== "object") return null
  const required = Array.isArray(input.required)
    ? input.required.filter((item): item is string => typeof item === "string")
    : undefined
  if (!isRecord(input.properties)) {
    return { type: "object", properties: undefined, required }
  }
  const properties = normalizePropertiesMap(input.properties, 1)
  if (!properties) return null
  return { type: "object", properties, required }
}

function normalizePropertiesMap(
  rawProps: Record<string, unknown>,
  depth: number,
): Record<string, McpJsonSchemaProperty> | null {
  if (depth > MAX_SCHEMA_DEPTH) return null
  const properties: Record<string, McpJsonSchemaProperty> = {}
  for (const [key, rawProp] of Object.entries(rawProps)) {
    const normalized = normalizeSchemaProperty(rawProp, depth)
    if (!normalized) return null
    properties[key] = normalized
  }
  return properties
}

function normalizeSchemaProperty(input: unknown, depth: number): McpJsonSchemaProperty | null {
  if (depth > MAX_SCHEMA_DEPTH || !isRecord(input)) return null
  const type = readTrimmedString(input.type)
  if (!type) return null
  const description = readOptionalTrimmedString(input.description)
  const enumValues = Array.isArray(input.enum)
    ? input.enum.filter((item): item is string => typeof item === "string")
    : undefined

  let properties: Record<string, McpJsonSchemaProperty> | undefined
  let required: string[] | undefined
  if (type === "object" && isRecord(input.properties)) {
    const nested = normalizePropertiesMap(input.properties, depth + 1)
    if (!nested) return null
    properties = nested
    if (Array.isArray(input.required)) {
      required = input.required.filter((item): item is string => typeof item === "string")
    }
  }

  let items: McpJsonSchemaProperty | undefined
  if (type === "array" && input.items !== undefined) {
    const normalizedItems = normalizeSchemaProperty(input.items, depth + 1)
    if (!normalizedItems) return null
    items = normalizedItems
  }

  return {
    type,
    ...(description !== undefined ? { description } : {}),
    ...(enumValues !== undefined ? { enum: enumValues } : {}),
    ...(properties !== undefined ? { properties } : {}),
    ...(required !== undefined ? { required } : {}),
    ...(items !== undefined ? { items } : {}),
  }
}

function readOperation(input: unknown): McpToolOperation | null {
  return MCP_OPERATIONS.includes(input as McpToolOperation) ? input as McpToolOperation : null
}

function readTrimmedString(input: unknown): string {
  return typeof input === "string" ? input.trim() : ""
}

function readOptionalTrimmedString(input: unknown): string | undefined {
  const value = readTrimmedString(input)
  return value || undefined
}

function readStringArray(input: unknown): string[] | undefined {
  if (!Array.isArray(input)) return undefined
  const values = input.filter((item): item is string => typeof item === "string")
  return values.length > 0 ? values : undefined
}

function readStringRecord(input: unknown): Record<string, string> | undefined {
  if (!isRecord(input)) return undefined
  const entries = Object.entries(input)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null
}

function readOptionalPositiveTimeoutMs(input: unknown): number | undefined {
  if (typeof input !== "number" || !Number.isFinite(input)) {
    return undefined
  }
  const floored = Math.floor(input)
  if (floored < MIN_MCP_TIMEOUT_MS) {
    return undefined
  }
  return Math.min(MAX_MCP_TIMEOUT_MS, floored)
}
