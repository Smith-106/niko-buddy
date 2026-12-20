/**
 * MCP 会话消费端（v2 MVP）
 *
 * v2 streamChat 不支持 OpenAI tools 参数，这里用文本协议实现工具循环：
 * - 把 MCP 工具以 JSON 描述注入 system prompt，指示模型在需要时输出一行
 *   `⚙️TOOL: {"name": "...", "arguments": {...}}`；
 * - 解析到工具调用行则经 RealMcpConnector stdio 通道真实执行 MCP 工具，
 *   把结果作为后续 user 消息回填，请求模型基于工具结果产出最终回答。
 *
 * 与 v3 chat-panel 的 agent pipeline 消费等价：用户配置 MCP server 后，
 * 生成流程的子智能体（大纲多智能体）可实际调用外部工具获取信息并产出结果。
 */
import { readFile } from "@/commands/fs"
import { isWorkspaceTrusted } from "@/commands/mcp-server"
import { normalizePath } from "@/lib/path-utils"
import type { StreamCallbacks, streamChat } from "@/lib/llm-client"
import { createManagedStreamChat } from "@/lib/llm-stream"
import type { ChatMessage } from "@/lib/llm-providers"
import type { LlmConfig } from "@/stores/wiki-store"
import { buildMcpRuntime } from "./runtime"
import * as realConnectorModule from "./real-connector"
import type {
  McpServerCapabilities,
  PooledMcpConnectorLease,
  RealMcpConnector,
  RemotePromptInfo,
  RemoteResourceInfo,
} from "./real-connector"
import { normalizeMcpServerConfig, type McpConfig, type McpServerConfig } from "./config"
import type { ToolCategory, ToolPermission } from "./types"
import { logger, toErrorMessage } from "@/lib/utils"

export const PROJECT_MCP_OVERRIDES_FILE = ".niko-buddy/mcp-overrides.json"

export interface ProjectMcpOverrides {
  version?: 1
  disabledServerIds?: string[]
  serverOverrides?: Record<string, Partial<McpServerConfig>>
  extraServers?: McpServerConfig[]
}

/** 结构兼容接口：mcp/types.Tool 与 agent/types.Tool 均可传入。 */
export interface McpToolLike {
  name: string
  description: string
  category?: ToolCategory
  permission?: ToolPermission
  parameters?: Record<string, unknown>
  execute?: (params: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>
}

export interface McpServerCapabilitySnapshot {
  serverId: string
  capabilities: McpServerCapabilities | null
  pingLatencyMs?: number
  resources: RemoteResourceInfo[]
  prompts: RemotePromptInfo[]
}

export interface McpAgentTools {
  tools: McpToolLike[]
  warnings: string[]
  /** Phase 2：显式释放本次构建所启动的 RealMcpConnector 子进程，防止进程泄漏。 */
  dispose: () => Promise<void>
  /** 按需拉取远端/未静态声明工具的异步发现入口（保留 buildMcpAgentTools 同步签名兼容）。 */
  discoverRemoteTools?: () => Promise<McpToolLike[]>
  /** 按需探测已启用 MCP 服务的能力协商、ping 探活以及 resources / prompts 目录。 */
  inspectCapabilities?: (signal?: AbortSignal) => Promise<McpServerCapabilitySnapshot[]>
}

/**
 * Phase 2：合并全局 MCP 配置与可选项目级覆盖 `.niko-buddy/mcp-overrides.json`。
 * 无项目路径或覆盖文件不存在时原样返回全局配置（零副作用）。
 */
export async function loadEffectiveMcpConfig(
  globalConfig: McpConfig | null | undefined,
  projectPath?: string | null,
): Promise<McpConfig> {
  const baseServers = [...(globalConfig?.servers ?? [])]
  if (!projectPath) return { servers: baseServers }
  const normalizedProject = normalizePath(projectPath).replace(/\/+$/, "")
  if (!normalizedProject) return { servers: baseServers }
  try {
    // A-12 fail-closed：未列入受信任工作区白名单或信任校验失败时，禁止读取/解析项目级 mcp-overrides.json。
    const trusted = await isWorkspaceTrusted(normalizedProject)
    if (trusted !== true) {
      logger.warn("MCP", "workspace untrusted; skipped project mcp-overrides", {
        projectPath: normalizedProject,
      })
      return { servers: baseServers }
    }
  } catch (err) {
    logger.warn("MCP", "workspace trust check failed (fail-closed); skipped project mcp-overrides", {
      projectPath: normalizedProject,
      error: toErrorMessage(err),
    })
    return { servers: baseServers }
  }
  try {
    const filePath = `${normalizedProject}/${PROJECT_MCP_OVERRIDES_FILE}`
    const raw = await readFile(filePath)
    if (!raw.trim()) return { servers: baseServers }
    const parsed = JSON.parse(raw) as ProjectMcpOverrides
    if (!parsed || typeof parsed !== "object") return { servers: baseServers }

    const disabled = new Set(Array.isArray(parsed.disabledServerIds) ? parsed.disabledServerIds : [])
    const overrides = parsed.serverOverrides && typeof parsed.serverOverrides === "object" ? parsed.serverOverrides : {}
    const merged: McpServerConfig[] = []
    const seenIds = new Set<string>()

    for (const server of baseServers) {
      seenIds.add(server.id)
      const patch = overrides[server.id]
      const next = patch
        ? (normalizeMcpServerConfig({ ...server, ...patch, id: server.id }) ?? server)
        : server
      merged.push(disabled.has(server.id) ? { ...next, enabled: false } : next)
    }
    if (Array.isArray(parsed.extraServers)) {
      for (const extra of parsed.extraServers) {
        const normalized = normalizeMcpServerConfig(extra)
        if (!normalized) continue
        if (seenIds.has(normalized.id)) {
          const idx = merged.findIndex((s) => s.id === normalized.id)
          if (idx >= 0) merged[idx] = disabled.has(normalized.id) ? { ...normalized, enabled: false } : normalized
        } else {
          seenIds.add(normalized.id)
          merged.push(disabled.has(normalized.id) ? { ...normalized, enabled: false } : normalized)
        }
      }
    }
    return { servers: merged }
  } catch (err) {
    logger.warn("MCP", "load project mcp-overrides fallback to global", { projectPath, error: toErrorMessage(err) })
    return { servers: baseServers }
  }
}

/**
 * 从全局 MCP 配置构建可供 agent 会话消费的 MCP 工具集。
 * 工具声明缺失时返回空集 + 警告（不阻断生成主链）。
 * 调用方在多智能体会话结束后必须调用 `dispose()` 关闭底层 stdio 子进程。
 */
export interface BuildMcpAgentToolsOptions {
  projectPath?: string
  pooled?: boolean
  idleTtlMs?: number
  skipToolsListOnConnect?: boolean
  connectorFactory?: (config: McpConfig, options?: { projectPath?: string }) => RealMcpConnector
}

function listEnabledRemoteMcpServers(mcpConfig: McpConfig): McpServerConfig[] {
  return (mcpConfig.servers ?? []).filter(
    (server) =>
      server.enabled &&
      (Boolean(server.command?.trim()) || server.transport === "http" || server.transport === "sse"),
  )
}

function buildCapabilityBridgeTools(
  connector: RealMcpConnector,
  snapshots: McpServerCapabilitySnapshot[],
  seenToolNames: Set<string>,
): McpToolLike[] {
  const bridgeTools: McpToolLike[] = []
  for (const snap of snapshots) {
    if (snap.capabilities?.resources && typeof connector.readRemoteResource === "function") {
      const toolName = `${snap.serverId}__mcp_read_resource`
      if (!seenToolNames.has(toolName)) {
        seenToolNames.add(toolName)
        const previewUris = snap.resources.slice(0, 8).map((r) => r.uri).join(", ")
        bridgeTools.push({
          name: toolName,
          description: previewUris
            ? `Read a read-only MCP resource from server "${snap.serverId}". Known URIs: ${previewUris}`
            : `Read a read-only MCP resource by URI from server "${snap.serverId}".`,
          category: "read",
          permission: "auto",
          parameters: {
            type: "object",
            properties: { uri: { type: "string", description: "Resource URI to read" } },
            required: ["uri"],
          },
          execute: async (params, signal) => {
            const uri = typeof params.uri === "string" ? params.uri.trim() : ""
            if (!uri) return { status: "error", message: "Missing required parameter: uri" }
            return connector.readRemoteResource(snap.serverId, uri, signal)
          },
        })
      }
    }
    if (snap.capabilities?.prompts && typeof connector.getRemotePrompt === "function") {
      const toolName = `${snap.serverId}__mcp_get_prompt`
      if (!seenToolNames.has(toolName)) {
        seenToolNames.add(toolName)
        const previewPrompts = snap.prompts.slice(0, 8).map((p) => p.name).join(", ")
        bridgeTools.push({
          name: toolName,
          description: previewPrompts
            ? `Fetch a read-only MCP prompt template from server "${snap.serverId}". Known prompts: ${previewPrompts}`
            : `Fetch a read-only MCP prompt template by name from server "${snap.serverId}".`,
          category: "read",
          permission: "auto",
          parameters: {
            type: "object",
            properties: {
              name: { type: "string", description: "Prompt template name" },
              arguments: { type: "object", description: "Optional string arguments map" },
            },
            required: ["name"],
          },
          execute: async (params, signal) => {
            const name = typeof params.name === "string" ? params.name.trim() : ""
            if (!name) return { status: "error", message: "Missing required parameter: name" }
            const rawArgs = params.arguments
            const stringArgs: Record<string, string> | undefined =
              rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
                ? Object.fromEntries(
                    Object.entries(rawArgs as Record<string, unknown>).map(([k, v]) => [k, String(v ?? "")]),
                  )
                : undefined
            return connector.getRemotePrompt(snap.serverId, name, stringArgs, signal)
          },
        })
      }
    }
  }
  return bridgeTools
}

async function inspectSingleMcpServerCapabilities(
  connector: RealMcpConnector,
  server: McpServerConfig,
  signal?: AbortSignal,
): Promise<McpServerCapabilitySnapshot> {
  const capabilities =
    typeof connector.getServerCapabilities === "function" ? connector.getServerCapabilities(server.id) : null
  let pingLatencyMs: number | undefined
  if (typeof connector.ping === "function") {
    const pingRes = await connector.ping(server.id, signal).catch((err: unknown) => {
      logger.warn("MCP", "inspectCapabilities ping failed", { serverId: server.id, error: toErrorMessage(err) })
      return null
    })
    if (pingRes?.ok) pingLatencyMs = pingRes.latencyMs
  }
  const effectiveCaps =
    capabilities ??
    (typeof connector.getServerCapabilities === "function" ? connector.getServerCapabilities(server.id) : null)
  const resources =
    effectiveCaps?.resources && typeof connector.listRemoteResources === "function"
      ? await connector.listRemoteResources(server.id, signal).catch((err: unknown) => {
          logger.warn("MCP", "inspectCapabilities listRemoteResources failed", {
            serverId: server.id,
            error: toErrorMessage(err),
          })
          return []
        })
      : []
  const prompts =
    effectiveCaps?.prompts && typeof connector.listRemotePrompts === "function"
      ? await connector.listRemotePrompts(server.id, signal).catch((err: unknown) => {
          logger.warn("MCP", "inspectCapabilities listRemotePrompts failed", {
            serverId: server.id,
            error: toErrorMessage(err),
          })
          return []
        })
      : []
  return {
    serverId: server.id,
    capabilities: effectiveCaps,
    ...(pingLatencyMs !== undefined ? { pingLatencyMs } : {}),
    resources,
    prompts,
  }
}

export function buildMcpAgentTools(
  mcpConfig: McpConfig | null | undefined,
  options?: BuildMcpAgentToolsOptions,
): McpAgentTools {
  if (!mcpConfig || (mcpConfig.servers ?? []).length === 0) {
    return {
      tools: [],
      warnings: [],
      dispose: async () => {},
      discoverRemoteTools: async () => [],
      inspectCapabilities: async () => [],
    }
  }
  let connector: RealMcpConnector | null = null
  let pooledLease: PooledMcpConnectorLease | null = null
  const acquirePooled = Object.keys(realConnectorModule).includes("acquirePooledMcpConnector")
    ? realConnectorModule.acquirePooledMcpConnector
    : undefined
  const shouldUsePool = !options?.connectorFactory && options?.pooled !== false && typeof acquirePooled === "function"
  try {
    if (shouldUsePool && acquirePooled) {
      pooledLease = acquirePooled(mcpConfig, {
        ...(options?.projectPath !== undefined ? { projectPath: options.projectPath } : {}),
        ...(options?.idleTtlMs !== undefined ? { idleTtlMs: options.idleTtlMs } : {}),
        ...(options?.skipToolsListOnConnect !== undefined ? { skipToolsListOnConnect: options.skipToolsListOnConnect } : {}),
      })
      connector = pooledLease.connector
    } else if (options?.connectorFactory) {
      connector = options.connectorFactory(
        mcpConfig,
        options.projectPath !== undefined ? { projectPath: options.projectPath } : undefined,
      )
    } else {
      connector = new realConnectorModule.RealMcpConnector(mcpConfig, options)
    }
  } catch (err) {
    logger.warn("MCP", "RealMcpConnector init failed (fallback to static)", { error: toErrorMessage(err) })
    connector = null
    pooledLease = null
  }
  const { mcpTools, warnings } = buildMcpRuntime(mcpConfig, undefined, connector ?? undefined)
  const dispose = async () => {
    if (pooledLease) {
      pooledLease.release()
      return
    }
    if (!connector) return
    await connector.closeAll().catch((err) => {
      logger.warn("MCP", "connector.closeAll failed", { error: toErrorMessage(err) })
    })
  }
  const inspectCapabilities = async (signal?: AbortSignal): Promise<McpServerCapabilitySnapshot[]> => {
    if (!connector) return []
    const activeConnector = connector
    return Promise.all(
      listEnabledRemoteMcpServers(mcpConfig).map((server) =>
        inspectSingleMcpServerCapabilities(activeConnector, server, signal),
      ),
    )
  }
  const discoverRemoteTools = async (): Promise<McpToolLike[]> => {
    if (!connector || typeof connector.listRemoteTools !== "function") return mcpTools as McpToolLike[]
    const activeConnector = connector
    const candidates = listEnabledRemoteMcpServers(mcpConfig)
    if (candidates.length === 0) return mcpTools as McpToolLike[]
    await Promise.all(
      candidates.map((server) =>
        activeConnector.listRemoteTools(server.id).catch((err: unknown) => {
          const msg = toErrorMessage(err)
          logger.warn("MCP", `[discoverRemoteTools] listRemoteTools failed for ${server.id}: ${msg}`)
          warnings.push(`[${server.name || server.id}] 远端工具发现失败: ${msg}`)
          return []
        }),
      ),
    )
    const runtimeTools = buildMcpRuntime(mcpConfig, undefined, activeConnector).mcpTools as McpToolLike[]
    const snapshots = await inspectCapabilities().catch((err: unknown) => {
      logger.warn("MCP", "discoverRemoteTools inspectCapabilities failed", { error: toErrorMessage(err) })
      return []
    })
    const seenToolNames = new Set(runtimeTools.map((t) => t.name))
    const bridgeTools = buildCapabilityBridgeTools(activeConnector, snapshots, seenToolNames)
    return [...runtimeTools, ...bridgeTools]
  }
  return {
    tools: (connector ? mcpTools : []) as McpToolLike[],
    warnings,
    dispose,
    discoverRemoteTools,
    inspectCapabilities,
  }
}

/**
 * 执行动态 MCP 工具发现并将结果与构建期静态工具按名合并（避免 static tools > 0 时短路远端发现）。
 */
export async function resolveDiscoveredMcpTools(
  built: Pick<McpAgentTools, "tools" | "discoverRemoteTools">,
): Promise<McpToolLike[]> {
  const discovered =
    typeof built.discoverRemoteTools === "function"
      ? await built.discoverRemoteTools()
      : built.tools
  const seenNames = new Set(discovered.map((t) => t.name))
  return [
    ...discovered,
    ...built.tools.filter((t) => !seenNames.has(t.name)),
  ]
}

/** 把 MCP 工具集转成模型可见的 JSON 描述。 */
export function describeMcpTools(tools: McpToolLike[]): string {
  if (tools.length === 0) return ""
  return tools
    .map((tool) =>
      JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }),
    )
    .join("\n")
}

export const MCP_TOOL_MARKER = "⚙️TOOL:"

interface ParsedToolCall {
  name: string
  arguments: Record<string, unknown>
}

function parseToolLine(line: string): ParsedToolCall | null {
  const payload = line.slice(MCP_TOOL_MARKER.length).trim()
  try {
    const parsed: unknown = JSON.parse(payload)
    if (typeof parsed !== "object" || parsed === null) return null
    const obj = parsed as Record<string, unknown>
    if (typeof obj.name !== "string") return null
    const args = obj.arguments
    return {
      name: obj.name,
      arguments: typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {},
    }
  } catch (err) {
    logger.warn("MCP", "parse tool call JSON failed", { error: toErrorMessage(err) })
    return null
  }
}

/** 从模型输出中提取工具调用行（模型只应输出一行，取第一个出现的）。 */
function extractToolCallLine(text: string): string | null {
  const idx = text.indexOf(MCP_TOOL_MARKER)
  if (idx < 0) return null
  const lineStart = text.lastIndexOf("\n", idx) + 1
  const lineEnd = text.indexOf("\n", idx)
  return text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd).trim()
}

export interface RunMcpToolLoopOptions {
  llmConfig: LlmConfig
  prompt: string
  mcpTools: McpToolLike[]
  maxTurns?: number
  signal?: AbortSignal
  /** W5-2：写操作等非只读工具调用前的显式确认回调；未提供或返回 false 时 fail-closed 阻断执行。 */
  onConfirmToolCall?: (call: {
    name: string
    arguments: Record<string, unknown>
    category?: ToolCategory
    permission?: ToolPermission
  }) => boolean | Promise<boolean>
  /** 测试注入点：默认使用真实 streamChat。 */
  streamChatFn?: typeof streamChat
}

function requiresToolCallConfirmation(tool: McpToolLike): boolean {
  if (tool.permission === "confirm" || tool.category === "write") return true
  if (tool.category === "read") return false
  return tool.permission !== "auto"
}

export interface RunMcpToolLoopResult {
  finalText: string
  toolCalls: Array<{ name: string; ok: boolean; summary: string }>
}

/** A-11：runMcpToolLoop 允许的最多循环轮次（防失控无限递归）。 */
export const MAX_MCP_TOOL_LOOP_TURNS = 10

function isMcpToolErrorResult(result: unknown): boolean {
  if (typeof result === "string") {
    const trimmed = result.trim()
    if (!trimmed.startsWith("{")) return false
    try {
      const parsed: unknown = JSON.parse(trimmed)
      return (
        typeof parsed === "object" &&
        parsed !== null &&
        (parsed as { status?: unknown }).status === "error"
      )
    } catch (err) {
      logger.warn("MCP", "parse tool error JSON fallback false", { error: toErrorMessage(err) })
      return false
    }
  }
  return (
    typeof result === "object" &&
    result !== null &&
    (result as { status?: unknown }).status === "error"
  )
}

/**
 * 文本协议工具循环：streamChat → 解析 ⚙️TOOL: 行 → 执行 MCP 工具 → 回填结果再请求。
 * 无工具调用（或无可执行工具）时等价于单次 streamChat；支持多跳工具连续调用直到输出终稿或到达 maxTurns 上限。
 */
export async function runMcpToolLoop(options: RunMcpToolLoopOptions): Promise<RunMcpToolLoopResult> {
  const { llmConfig, prompt, mcpTools, signal } = options
  const chat = options.streamChatFn ?? createManagedStreamChat("McpAgentConsumer")
  const maxTurns = Math.min(MAX_MCP_TOOL_LOOP_TURNS, Math.max(1, Math.floor(options.maxTurns ?? 4)))
  const toolByName = new Map(mcpTools.map((tool) => [tool.name, tool]))

  const systemIntro =
    mcpTools.length > 0
      ? [
          "你是生成子智能体。以下外部工具可用（MCP）：",
          describeMcpTools(mcpTools),
          `如需使用工具，在回复中只用单独一行输出 ${MCP_TOOL_MARKER}{"name":"工具名","arguments":{...}}，不要输出其它内容；工具结果回填后请基于结果输出最终内容或继续调用下一个工具。不需要工具时直接输出最终内容。`,
        ].join("\n")
      : ""

  const toolCalls: RunMcpToolLoopResult["toolCalls"] = []
  const history: ChatMessage[] = [
    ...(systemIntro ? [{ role: "system" as const, content: systemIntro }] : []),
    { role: "user", content: prompt },
  ]
  let lastOutput = ""

  for (let turn = 0; turn < maxTurns; turn++) {
    let current = ""
    let streamError: unknown = null
    const callbacks: StreamCallbacks = {
      onToken: (token) => {
        current += token
      },
      onDone: () => undefined,
      onError: (err) => {
        streamError = err
      },
    }
    await chat(llmConfig, history, callbacks, signal)
    if (streamError) {
      throw streamError instanceof Error ? streamError : new Error(String(streamError))
    }
    lastOutput = current

    const line = extractToolCallLine(lastOutput)
    const parsed = line ? parseToolLine(line) : null
    const tool = parsed ? toolByName.get(parsed.name) : undefined
    if (!parsed || !tool) {
      return { finalText: lastOutput, toolCalls }
    }
    let ok = false
    let summary = ""
    try {
      if (typeof tool.execute !== "function") throw new Error("工具无执行器")
      if (requiresToolCallConfirmation(tool)) {
        if (typeof options.onConfirmToolCall !== "function") {
          throw new Error(`MCP 工具“${parsed.name}”需要确认授权（未提供确认回调，已拒绝执行）`)
        }
        const approved = await options.onConfirmToolCall({
          name: parsed.name,
          arguments: parsed.arguments,
          category: tool.category,
          permission: tool.permission,
        })
        if (!approved) {
          throw new Error(`用户拒绝执行 MCP 工具“${parsed.name}”`)
        }
      }
      const result =
        signal !== undefined
          ? await tool.execute(parsed.arguments, signal)
          : await tool.execute(parsed.arguments)
      ok = !isMcpToolErrorResult(result)
      summary = typeof result === "string" ? result.slice(0, 4000) : JSON.stringify(result).slice(0, 4000)
    } catch (error) {
      ok = false
      summary = `工具执行失败：${toErrorMessage(error)}`
    }
    const callRecord = { name: parsed.name, ok, summary }
    toolCalls.push(callRecord)
    if (turn + 1 >= maxTurns) {
      return { finalText: `[MCP 工具 ${parsed.name} 已执行，但达到最大轮数（${maxTurns}），无法继续生成]`, toolCalls }
    }
    history.push(
      { role: "assistant", content: `[工具调用] ${MCP_TOOL_MARKER}${JSON.stringify(parsed)}` },
      { role: "user", content: `工具结果：${JSON.stringify(callRecord)}\n请基于以上结果输出最终内容或继续调用下一个工具。` },
    )
  }
  return { finalText: lastOutput, toolCalls }
}
