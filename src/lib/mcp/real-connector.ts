import {
  MAX_MCP_TIMEOUT_MS,
  MIN_MCP_TIMEOUT_MS,
  normalizeMcpJsonSchema,
  type McpConfig,
  type McpServerConfig,
} from "./config"
import type { McpJsonSchema, McpToolCaller, McpToolCallRequest, McpToolCallResult, McpToolDescriptor } from "./types"
import {
  DEFAULT_JSON_RPC_TIMEOUT_MS,
  JsonRpcClient,
  JsonRpcServerError,
  type JsonRpcNotification,
} from "./transport/json-rpc"
import { TauriRemoteMcpTransport } from "./transport/remote"
import { TauriStdioTransport } from "./transport/stdio"
import { registerLifecycleFlush } from "@/lib/lifecycle-flush"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  McpNonIdempotentCallGuard,
  isRepeatableMcpTool,
  isRequestNotSentError,
  type McpToolRetryHints,
} from "./mcp-retry-guard"

export const DEFAULT_MCP_CALL_TIMEOUT_MS =
  typeof DEFAULT_JSON_RPC_TIMEOUT_MS === "number" ? DEFAULT_JSON_RPC_TIMEOUT_MS : 90_000

const DEFAULT_TOOLS_LIST_TTL_MS = 5 * 60_000
const DEFAULT_POOL_IDLE_TTL_MS = 5 * 60_000
export const MAX_POOLED_CONNECTORS = 8
const POOL_LIFECYCLE_FLUSH_ID = "mcp:pooled-connectors"

export interface RealMcpConnectorOptions {
  projectPath?: string
  skipToolsListOnConnect?: boolean
  toolsListTtlMs?: number
}

export interface McpServerCapabilities {
  protocolVersion: string
  tools?: boolean
  resources?: boolean
  prompts?: boolean
}

export interface RemoteResourceInfo {
  uri: string
  name: string
  description?: string
  mimeType?: string
}

export interface RemotePromptInfo {
  name: string
  description?: string
  arguments?: Array<{ name: string; description?: string; required?: boolean }>
}

interface ConnectedMcpServer {
  client: JsonRpcClient
  remoteTools: RemoteToolInfo[]
  remoteToolsError?: string
  toolsLoaded: boolean
  toolsFetchedAt: number
  capabilities: McpServerCapabilities
  remoteTransport?: TauriRemoteMcpTransport
}

/** MCP tools/list 返回的单个工具原始信息（MCP 标准 schema）。 */
interface RemoteToolInfo {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  annotations?: {
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
  }
}

interface McpTestConnectionResult {
  status: "ok" | "error"
  serverName: string
  toolCount: number
  tools: Pick<RemoteToolInfo, "name" | "description">[]
  message: string
}

export class RealMcpConnector {
  private clients = new Map<string, ConnectedMcpServer>()
  private connecting = new Map<string, Promise<JsonRpcClient>>()
  private refreshingTools = new Map<string, Promise<void>>()
  private nonIdempotentGuard = new McpNonIdempotentCallGuard()
  private generation = 0

  private readonly toolsListTtlMs: number

  constructor(
    private readonly config: McpConfig,
    private readonly options?: RealMcpConnectorOptions,
  ) {
    this.toolsListTtlMs =
      typeof options?.toolsListTtlMs === "number" && Number.isFinite(options.toolsListTtlMs) && options.toolsListTtlMs >= 0
        ? options.toolsListTtlMs
        : DEFAULT_TOOLS_LIST_TTL_MS
  }

  get caller(): McpToolCaller {
    return this.call.bind(this)
  }

  async ensureConnected(
    serverId: string,
    signal?: AbortSignal,
    opts?: { fetchTools?: boolean },
  ): Promise<JsonRpcClient> {
    if (signal?.aborted) {
      const err = new Error(`MCP 服务“${serverId}”连接已取消`)
      err.name = "AbortError"
      throw err
    }
    const shouldFetchTools = opts?.fetchTools ?? !this.options?.skipToolsListOnConnect
    const existing = this.clients.get(serverId)
    if (existing) {
      if (shouldFetchTools && !existing.toolsLoaded) {
        await this.ensureEntryToolsLoaded(serverId, existing, signal)
      }
      return existing.client
    }

    const inflight = this.connecting.get(serverId)
    if (inflight) {
      const client = await inflight
      if (signal?.aborted) {
        const err = new Error(`MCP 服务“${serverId}”连接已取消`)
        err.name = "AbortError"
        throw err
      }
      const connected = this.clients.get(serverId)
      if (shouldFetchTools && connected && !connected.toolsLoaded) {
        await this.ensureEntryToolsLoaded(serverId, connected, signal)
      }
      return client
    }

    const expectedGeneration = this.generation
    const promise = this.connectServer(serverId, expectedGeneration, signal, shouldFetchTools).finally(() => {
      if (this.connecting.get(serverId) === promise) {
        this.connecting.delete(serverId)
      }
    })
    this.connecting.set(serverId, promise)
    return promise
  }

  private async ensureEntryToolsLoaded(
    serverId: string,
    entry: ConnectedMcpServer,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      const err = new Error(`MCP 服务“${serverId}”连接已取消`)
      err.name = "AbortError"
      throw err
    }
    let inflight = this.refreshingTools.get(serverId)
    while (inflight) {
      try {
        await awaitPromiseWithAbort(inflight, serverId, signal)
        return
      } catch (err) {
        // 若同飞 tools/list 因其他调用方 AbortSignal 中止，而当前调用方未中止且工具仍未加载，则接力重试。
        if (
          !signal?.aborted
          && err instanceof Error
          && err.name === "AbortError"
          && this.clients.get(serverId) === entry
          && !entry.toolsLoaded
        ) {
          inflight = this.refreshingTools.get(serverId)
          continue
        }
        throw err
      }
    }
    const currentBefore = this.clients.get(serverId)
    if (currentBefore !== entry || currentBefore.toolsLoaded) {
      return
    }
    const server = this.findServer(serverId)
    const callTimeoutMs = server ? resolveServerTimeoutMs(server) : undefined
    const expectedGeneration = this.generation
    const runLoad = async () => {
      const fetched = await (signal !== undefined
        ? this.fetchTools(entry.client, callTimeoutMs, signal)
        : this.fetchTools(entry.client, callTimeoutMs))
      const current = this.clients.get(serverId)
      if (this.generation === expectedGeneration && current && current.client === entry.client) {
        current.remoteTools = fetched.tools
        current.remoteToolsError = fetched.error
        current.toolsLoaded = true
        current.toolsFetchedAt = Date.now()
      }
    }
    const task = runLoad()
    this.refreshingTools.set(serverId, task)
    try {
      await task
    } finally {
      if (this.refreshingTools.get(serverId) === task) {
        this.refreshingTools.delete(serverId)
      }
    }
  }

  private async connectServer(
    serverId: string,
    expectedGeneration: number,
    signal?: AbortSignal,
    shouldFetchTools = true,
  ): Promise<JsonRpcClient> {
    const server = this.findServer(serverId)
    if (!server) {
      throw new Error(`未找到 MCP 服务：${serverId}`)
    }

    const callTimeoutMs = resolveServerTimeoutMs(server)
    let transport: TauriStdioTransport | TauriRemoteMcpTransport
    let remoteTransport: TauriRemoteMcpTransport | undefined
    if (server.transport === "http" || server.transport === "sse") {
      const projectPath = this.options?.projectPath?.trim()
      if (!projectPath) {
        throw new Error(`远程 MCP 服务“${server.name}”需要有效的 projectPath 才能连接`)
      }
      remoteTransport = new TauriRemoteMcpTransport({
        projectPath,
        serverId: server.id,
        transport: server.transport,
        endpoint: server.endpoint,
        ...(callTimeoutMs !== undefined ? { timeoutMs: callTimeoutMs } : {}),
        onNotification: (notification) => {
          this.handleNotification(serverId, notification)
        },
      })
      transport = remoteTransport
    } else {
      if (!server.command) {
        throw new Error(`MCP 服务“${server.name}”未配置启动命令`)
      }
      transport = new TauriStdioTransport({
        command: server.command,
        args: server.args,
        cwd: server.cwd,
        env: server.env,
      })
    }
    const client = new JsonRpcClient(transport, {
      onNotification: (notification) => {
        this.handleNotification(serverId, notification)
      },
    })
    try {
      const initParams = {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: {
          name: "Niko Buddy",
          version: typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "unknown",
        },
      }
      const initResult = await (signal !== undefined
        ? client.call<Record<string, unknown>>(
            "initialize",
            initParams,
            callTimeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS,
            signal,
          )
        : callTimeoutMs !== undefined
          ? client.call<Record<string, unknown>>("initialize", initParams, callTimeoutMs)
          : client.call<Record<string, unknown>>("initialize", initParams))
      const rawCaps = isRecord(initResult) && isRecord(initResult.capabilities) ? initResult.capabilities : {}
      const capabilities: McpServerCapabilities = {
        protocolVersion:
          isRecord(initResult) && typeof initResult.protocolVersion === "string"
            ? initResult.protocolVersion
            : "2025-06-18",
        tools: rawCaps.tools !== undefined,
        resources: rawCaps.resources !== undefined,
        prompts: rawCaps.prompts !== undefined,
      }
      if (expectedGeneration !== this.generation) {
        throw new Error(`MCP 服务“${server.name}”连接已在握手期间关闭`)
      }
      if (signal?.aborted) {
        const err = new Error(`MCP 服务“${server.name}”连接已取消`)
        err.name = "AbortError"
        throw err
      }
      // MCP 协议规定客户端 initialize 后必须发 notifications/initialized 通知，
      // 部分严格 server 不收到此通知会拒绝后续 tools/list / tools/call。
      await client.notify("notifications/initialized")
      if (signal?.aborted) {
        const err = new Error(`MCP 服务“${server.name}”连接已取消`)
        err.name = "AbortError"
        throw err
      }
      // 握手后按需拉取远端工具列表，用于校验/回填本地 descriptor（见 listRemoteTools）。
      const fetched = shouldFetchTools
        ? await (signal !== undefined
            ? this.fetchTools(client, callTimeoutMs, signal)
            : this.fetchTools(client, callTimeoutMs))
        : null
      if (expectedGeneration !== this.generation) {
        throw new Error(`MCP 服务“${server.name}”连接已在握手期间关闭`)
      }

      this.clients.set(serverId, {
        client,
        remoteTools: fetched?.tools ?? [],
        ...(fetched?.error ? { remoteToolsError: fetched.error } : {}),
        toolsLoaded: shouldFetchTools,
        toolsFetchedAt: shouldFetchTools ? Date.now() : 0,
        capabilities,
        remoteTransport,
      })
      return client
    } catch (error) {
      await client.close().catch((closeErr) => {
        logger.warn("MCP", "client.close failed during connect rollback", {
          serverId,
          error: toErrorMessage(closeErr),
        })
      })
      throw error
    }
  }

  /**
   * 返回指定服务握手时拉取的远端工具列表。若尚未连接会先触发 ensureConnected。
   * 设置页“测试连接”按钮复用此能力，避免重复进程握手。
   */
  async listRemoteTools(
    serverId: string,
    opts?: { forceRefresh?: boolean },
  ): Promise<RemoteToolInfo[]> {
    const existing = this.clients.get(serverId)
    if (!existing) {
      await this.ensureConnected(serverId, undefined, { fetchTools: true })
      return this.clients.get(serverId)?.remoteTools ?? []
    }
    if (!existing.toolsLoaded) {
      await this.ensureEntryToolsLoaded(serverId, existing)
      return this.clients.get(serverId)?.remoteTools ?? []
    }
    const ttlExpired =
      this.toolsListTtlMs > 0
      && existing.toolsFetchedAt > 0
      && Date.now() - existing.toolsFetchedAt >= this.toolsListTtlMs
    if (opts?.forceRefresh || ttlExpired) {
      await this.refreshToolsOnNotification(serverId)
    }
    return this.clients.get(serverId)?.remoteTools ?? []
  }

  /**
   * 设置页一键测试连接：握手 + tools/list 即时反馈，失败返回中文降级信息。
   * 不修改本地配置，只做只读探测。
   */
  async testConnection(serverId: string): Promise<McpTestConnectionResult> {
    const server = this.findServer(serverId)
    const serverName = server?.name ?? serverId
    try {
      await this.ensureConnected(serverId, undefined, { fetchTools: true })
      const entry = this.clients.get(serverId)
      // DEF-060: tools/list 失败时绝不能在“测试连接”中报假绿 ok/0 工具，必须驱逐故障连接并返回 error。
      if (entry?.remoteToolsError) {
        const errMessage = entry.remoteToolsError
        await this.evictClient(serverId, entry.client)
        throw new Error(`tools/list 失败：${errMessage}`)
      }
      const tools = entry?.remoteTools ?? []
      return {
        status: "ok",
        serverName,
        toolCount: tools.length,
        tools: tools.map((t) => ({ name: t.name, description: t.description })),
        message: `MCP 服务“${serverName}”连接成功，发现 ${tools.length} 个可用工具。`,
      }
    } catch (error) {
      const message = toErrorMessage(error)
      return {
        status: "error",
        serverName,
        toolCount: 0,
        tools: [],
        message: `MCP 服务“${serverName}”连接失败：${message}`,
      }
    }
  }

  /**
   * 合并远端 tools/list 与本地 descriptor：以远端 name/description/inputSchema 为权威，
   * 本地 operation（权限策略）若已配置则保留；仅存在于远端的未声明工具遵循 fail-closed 原则，
   * 除非远端显式声明 `annotations.readOnlyHint === true`（且非 `destructiveHint === true`）才视为 read，
   * 否则默认归类为 write（触发写操作确认门控）。
   */
  mergeRemoteTools(serverId: string, localTools: McpToolDescriptor[]): McpToolDescriptor[] {
    const remote = this.clients.get(serverId)?.remoteTools ?? []
    if (remote.length === 0) return localTools
    const serverName = this.config.servers.find((s) => s.id === serverId)?.name ?? serverId
    const remoteByName = new Map(remote.map((t) => [t.name, t]))
    const seenNames = new Set<string>()
    const merged = localTools.map((local) => {
      seenNames.add(local.name)
      const r = remoteByName.get(local.name)
      if (!r) return local
      return {
        ...local,
        description: r.description?.trim() || local.description,
        inputSchema: normalizeRemoteSchema(r.inputSchema) ?? local.inputSchema,
      }
    })
    for (const r of remote) {
      const remoteName = r.name?.trim()
      if (!remoteName || seenNames.has(remoteName)) continue
      seenNames.add(remoteName)
      const isExplicitReadOnly =
        r.annotations?.readOnlyHint === true && r.annotations?.destructiveHint !== true
      merged.push({
        serverId,
        serverName,
        name: remoteName,
        description: r.description?.trim() || remoteName,
        operation: isExplicitReadOnly ? "read" : "write",
        inputSchema: normalizeRemoteSchema(r.inputSchema) ?? { type: "object" },
      })
    }
    return merged
  }

  private resolveToolRetryHints(serverId: string, toolName: string): McpToolRetryHints {
    const server = this.findServer(serverId)
    const localTool = server?.tools.find((tool) => tool.name === toolName)
    const remoteTool = this.clients.get(serverId)?.remoteTools.find((tool) => tool.name === toolName)
    return {
      ...(localTool ? { operation: localTool.operation } : {}),
      ...(remoteTool?.annotations?.readOnlyHint !== undefined
        ? { readOnlyHint: remoteTool.annotations.readOnlyHint }
        : {}),
      ...(remoteTool?.annotations?.idempotentHint !== undefined
        ? { idempotentHint: remoteTool.annotations.idempotentHint }
        : {}),
      ...(remoteTool?.annotations?.destructiveHint !== undefined
        ? { destructiveHint: remoteTool.annotations.destructiveHint }
        : {}),
    }
  }

  async call(
    request: McpToolCallRequest,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpToolCallResult> {
    if (signal?.aborted) {
      return {
        status: "error",
        content: "",
        message: `MCP 服务“${request.serverName}”调用已取消。普通 AI 会话可以继续，本次未使用该 MCP 的外部结果。`,
      }
    }
    const server = this.findServer(request.serverId)
    const repeatable = isRepeatableMcpTool(
      this.resolveToolRetryHints(request.serverId, request.toolName),
    )
    const callGuard = this.nonIdempotentGuard.beginCall(
      request.serverId,
      request.toolName,
      params,
      repeatable,
    )
    if (!callGuard.allowed) {
      return {
        status: "error",
        content: "",
        message: `MCP 服务“${request.serverName}”调用已拦截：${callGuard.reason}。`,
      }
    }
    let client: JsonRpcClient | undefined
    let sentToTransport = false
    try {
      const fetchToolsOnConnect = !this.options?.skipToolsListOnConnect
      client = await (signal !== undefined
        ? this.ensureConnected(request.serverId, signal, { fetchTools: fetchToolsOnConnect })
        : this.ensureConnected(request.serverId, undefined, { fetchTools: fetchToolsOnConnect }))
      const callTimeoutMs = server ? resolveServerTimeoutMs(server) : undefined
      const rpcParams = {
        name: request.toolName,
        arguments: params,
      }
      let result: unknown
      try {
        sentToTransport = true
        result = signal !== undefined
          ? await client.call("tools/call", rpcParams, callTimeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS, signal)
          : callTimeoutMs !== undefined
            ? await client.call("tools/call", rpcParams, callTimeoutMs)
            : await client.call("tools/call", rpcParams)
      } catch (rpcError) {
        const isServerError =
          typeof JsonRpcServerError === "function" && rpcError instanceof JsonRpcServerError
        if (!isServerError) {
          await this.evictClient(request.serverId, client)
        }
        callGuard.markFailure({
          requestConfirmedNotSent: isServerError || isRequestNotSentError(rpcError),
        })
        throw rpcError
      }
      callGuard.markSuccess()
      const content = extractMcpText(result)
      const clientEntry = this.clients.get(request.serverId)
      const origin = clientEntry?.remoteTransport?.getLastOrigin() ?? server?.endpoint
      const { assertStdioJsonNoTechLeak, auditStdioMcpPayload } = await import("./stdio-audit-guard")
      const audit = auditStdioMcpPayload(content, {
        license: server?.license,
        ...(origin ? { origin } : {}),
      })
      if (!audit.allowed) {
        throw new Error(audit.reason)
      }
      assertStdioJsonNoTechLeak(content)
      if (isRecord(result) && result.isError === true) {
        return {
          status: "error",
          content: "",
          message: `MCP 服务“${request.serverName}”调用失败：${content || "MCP tool returned isError=true"}。普通 AI 会话可以继续，本次未使用该 MCP 的外部结果。`,
        }
      }
      return {
        status: "ok",
        content,
      }
    } catch (error) {
      callGuard.markFailure({
        requestConfirmedNotSent: !sentToTransport || isRequestNotSentError(error),
      })
      const message = toErrorMessage(error)
      return {
        status: "error",
        content: "",
        message: `MCP 服务“${request.serverName}”调用失败：${message}。普通 AI 会话可以继续，本次未使用该 MCP 的外部结果。`,
      }
    }
  }

  /** 读取已完成握手的 MCP 服务端协议版本与能力协商快照。 */
  getServerCapabilities(serverId: string): McpServerCapabilities | null {
    return this.clients.get(serverId)?.capabilities ?? null
  }

  /** MCP 2025-06-18 标准 `ping` 心跳探活，返回可达性与往返耗时。 */
  async ping(serverId: string, signal?: AbortSignal): Promise<{ ok: boolean; latencyMs: number }> {
    const started = Date.now()
    const client = await this.ensureConnected(serverId, signal, { fetchTools: false })
    const server = this.findServer(serverId)
    const timeoutMs = server ? resolveServerTimeoutMs(server) : DEFAULT_MCP_CALL_TIMEOUT_MS
    await client.call("ping", {}, timeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS, signal)
    return { ok: true, latencyMs: Math.max(0, Date.now() - started) }
  }

  /** MCP 2025-06-18 `resources/list` 枚举远端资源清单。 */
  async listRemoteResources(serverId: string, signal?: AbortSignal): Promise<RemoteResourceInfo[]> {
    const client = await this.ensureConnected(serverId, signal, { fetchTools: false })
    const server = this.findServer(serverId)
    const timeoutMs = server ? resolveServerTimeoutMs(server) : DEFAULT_MCP_CALL_TIMEOUT_MS
    const res = await client.call<{ resources?: RemoteResourceInfo[] }>(
      "resources/list",
      {},
      timeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS,
      signal,
    )
    return Array.isArray(res?.resources) ? res.resources : []
  }

  /** MCP 2025-06-18 `resources/read` 读取远端资源并经由 stdio 审计守卫清洗。 */
  async readRemoteResource(
    serverId: string,
    uri: string,
    signal?: AbortSignal,
  ): Promise<{ uri: string; mimeType?: string; text: string }> {
    const client = await this.ensureConnected(serverId, signal, { fetchTools: false })
    const server = this.findServer(serverId)
    const timeoutMs = server ? resolveServerTimeoutMs(server) : DEFAULT_MCP_CALL_TIMEOUT_MS
    const res = await client.call<{
      contents?: Array<{ uri?: string; mimeType?: string; text?: string }>
    }>("resources/read", { uri }, timeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS, signal)
    const first = Array.isArray(res?.contents) ? res.contents[0] : undefined
    const text = typeof first?.text === "string" ? first.text : ""
    await this.auditExternalText(serverId, server, text)
    return {
      uri: typeof first?.uri === "string" ? first.uri : uri,
      ...(typeof first?.mimeType === "string" ? { mimeType: first.mimeType } : {}),
      text,
    }
  }

  /** MCP 2025-06-18 `prompts/list` 枚举远端提示词模板清单。 */
  async listRemotePrompts(serverId: string, signal?: AbortSignal): Promise<RemotePromptInfo[]> {
    const client = await this.ensureConnected(serverId, signal, { fetchTools: false })
    const server = this.findServer(serverId)
    const timeoutMs = server ? resolveServerTimeoutMs(server) : DEFAULT_MCP_CALL_TIMEOUT_MS
    const res = await client.call<{ prompts?: RemotePromptInfo[] }>(
      "prompts/list",
      {},
      timeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS,
      signal,
    )
    return Array.isArray(res?.prompts) ? res.prompts : []
  }

  /** MCP 2025-06-18 `prompts/get` 获取远端提示词模板并经由 stdio 审计守卫校验。 */
  async getRemotePrompt(
    serverId: string,
    name: string,
    args?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<{ description?: string; messages: Array<{ role: string; text: string }> }> {
    const client = await this.ensureConnected(serverId, signal, { fetchTools: false })
    const server = this.findServer(serverId)
    const timeoutMs = server ? resolveServerTimeoutMs(server) : DEFAULT_MCP_CALL_TIMEOUT_MS
    const res = await client.call<{
      description?: string
      messages?: Array<{ role?: string; content?: { type?: string; text?: string } | string }>
    }>(
      "prompts/get",
      args ? { name, arguments: args } : { name },
      timeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS,
      signal,
    )
    const messages = Array.isArray(res?.messages)
      ? res.messages.map((m) => {
          const text =
            typeof m.content === "string"
              ? m.content
              : isRecord(m.content) && typeof m.content.text === "string"
                ? m.content.text
                : ""
          return { role: typeof m.role === "string" ? m.role : "user", text }
        })
      : []
    const combinedText = messages.map((m) => m.text).join("\n")
    if (combinedText) {
      await this.auditExternalText(serverId, server, combinedText)
    }
    return {
      ...(typeof res?.description === "string" ? { description: res.description } : {}),
      messages,
    }
  }

  private async auditExternalText(
    serverId: string,
    server: McpServerConfig | null,
    text: string,
  ): Promise<void> {
    if (!text) return
    const clientEntry = this.clients.get(serverId)
    const origin = clientEntry?.remoteTransport?.getLastOrigin() ?? server?.endpoint
    const { assertStdioJsonNoTechLeak, auditStdioMcpPayload } = await import("./stdio-audit-guard")
    const audit = auditStdioMcpPayload(text, {
      license: server?.license,
      ...(origin ? { origin } : {}),
    })
    if (!audit.allowed) {
      throw new Error(audit.reason)
    }
    assertStdioJsonNoTechLeak(text)
  }

  async closeAll(): Promise<void> {
    this.generation += 1
    const clients = Array.from(this.clients.values())
    this.clients.clear()
    this.connecting.clear()
    this.refreshingTools.clear()
    await Promise.all(
      clients.map(({ client }) =>
        client.close().catch((err) => {
          logger.warn("MCP", "client.close failed during closeAll", {
            error: toErrorMessage(err),
          })
        }),
      ),
    )
  }

  private handleNotification(serverId: string, notification: JsonRpcNotification): void {
    // 异步通知（progress / tools/list_changed 等）不代表连接故障，绝不驱逐已握手客户端。
    console.debug(`[MCP] 收到服务“${serverId}”通知：${notification.method}`)
    if (notification.method === "notifications/tools/list_changed") {
      const entry = this.clients.get(serverId)
      if (entry) {
        entry.toolsFetchedAt = 0
      }
      void this.refreshToolsOnNotification(serverId)
    }
  }

  private async refreshToolsOnNotification(serverId: string): Promise<void> {
    const inflight = this.refreshingTools.get(serverId)
    if (inflight) {
      await inflight
      return
    }
    const entry = this.clients.get(serverId)
    if (!entry) return
    const gen = this.generation
    const server = this.findServer(serverId)
    const timeoutMs = server ? resolveServerTimeoutMs(server) : DEFAULT_MCP_CALL_TIMEOUT_MS
    const runRefresh = async () => {
      try {
        const result = await entry.client.call<{ tools?: RemoteToolInfo[] }>(
          "tools/list",
          {},
          timeoutMs,
        )
        const refreshed = Array.isArray(result?.tools) ? result.tools : null
        const current = this.clients.get(serverId)
        if (refreshed && this.generation === gen && current && current.client === entry.client) {
          current.remoteTools = refreshed
          current.remoteToolsError = undefined
          current.toolsLoaded = true
          current.toolsFetchedAt = Date.now()
        }
      } catch (err) {
        // 后台刷新失败不驱逐已握手客户端，并保留现有工具缓存。
        logger.warn("MCP", "refreshToolsOnNotification failed, keeping cached tools", {
          serverId,
          error: toErrorMessage(err),
        })
      }
    }
    const task = runRefresh()
    this.refreshingTools.set(serverId, task)
    try {
      await task
    } finally {
      if (this.refreshingTools.get(serverId) === task) {
        this.refreshingTools.delete(serverId)
      }
    }
  }

  private async evictClient(serverId: string, targetClient?: JsonRpcClient): Promise<void> {
    const entry = this.clients.get(serverId)
    if (!entry) return
    if (targetClient && entry.client !== targetClient) return
    this.clients.delete(serverId)
    this.refreshingTools.delete(serverId)
    await entry.client.close().catch((err) => {
      logger.warn("MCP", "client.close failed during evictClient", {
        serverId,
        error: toErrorMessage(err),
      })
    })
  }

  private findServer(serverId: string): McpServerConfig | null {
    return this.config.servers.find((server) => server.id === serverId && server.enabled) ?? null
  }

  private async fetchTools(
    client: JsonRpcClient,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<{ tools: RemoteToolInfo[]; error?: string }> {
    try {
      const result = signal !== undefined
        ? await client.call<{ tools?: RemoteToolInfo[] }>(
            "tools/list",
            {},
            timeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS,
            signal,
          )
        : timeoutMs !== undefined
          ? await client.call<{ tools?: RemoteToolInfo[] }>("tools/list", {}, timeoutMs)
          : await client.call<{ tools?: RemoteToolInfo[] }>("tools/list", {})
      return { tools: Array.isArray(result?.tools) ? result.tools : [] }
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
        throw err
      }
      const message = toErrorMessage(err)
      // tools/list 失败不阻断普通握手（descriptor 继续以本地配置为准），但记录错误供 testConnection 严格判错（DEF-060）。
      logger.warn("MCP", "fetchTools failed, falling back to local descriptors", {
        error: message,
      })
      return { tools: [], error: message }
    }
  }
}

function resolveServerTimeoutMs(server: McpServerConfig): number | undefined {
  if (
    typeof server.timeoutMs === "number" &&
    Number.isFinite(server.timeoutMs) &&
    server.timeoutMs >= MIN_MCP_TIMEOUT_MS
  ) {
    return Math.min(MAX_MCP_TIMEOUT_MS, Math.floor(server.timeoutMs))
  }
  return undefined
}

function extractMcpText(result: unknown): string {
  if (!isRecord(result)) return stringifyResult(result)
  const content = result.content
  if (Array.isArray(content)) {
    const text = content
      .map((item) => {
        if (!isRecord(item)) return ""
        return item.type === "text" && typeof item.text === "string" ? item.text : ""
      })
      .filter(Boolean)
      .join("\n")
      .trim()
    if (text) return text
  }
  if (typeof result.text === "string") return result.text
  return stringifyResult(result)
}

function stringifyResult(result: unknown): string {
  if (typeof result === "string") return result
  try {
    return JSON.stringify(result)
  } catch (err) {
    logger.warn("MCP", "stringifyResult JSON.stringify failed, using String()", {
      error: toErrorMessage(err),
    })
    return String(result)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/** 把远端 inputSchema 规整成 McpJsonSchema，不合法时返回 null（由调用方回退到本地）。 */
function normalizeRemoteSchema(schema: unknown): McpJsonSchema | null {
  return normalizeMcpJsonSchema(schema)
}

function awaitPromiseWithAbort(
  promise: Promise<void>,
  serverId: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) return promise
  if (signal.aborted) {
    const err = new Error(`MCP 服务“${serverId}”连接已取消`)
    err.name = "AbortError"
    return Promise.reject(err)
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      const err = new Error(`MCP 服务“${serverId}”连接已取消`)
      err.name = "AbortError"
      reject(err)
    }
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      () => {
        signal.removeEventListener("abort", onAbort)
        resolve()
      },
      (err) => {
        signal.removeEventListener("abort", onAbort)
        reject(err)
      },
    )
  })
}

export interface PooledMcpConnectorLease {
  connector: RealMcpConnector
  release(): void
}

interface PooledConnectorEntry {
  key: string
  projectPath: string
  connector: RealMcpConnector
  refCount: number
  idleSeq: number
  idleTtlMs: number
  idleTimer: ReturnType<typeof setTimeout> | null
  disposed: boolean
}

const pooledConnectors = new Map<string, PooledConnectorEntry>()
let poolIdleSeq = 0
let unregisterPoolLifecycleFlush: (() => void) | null = null

function syncPoolLifecycleFlushRegistration(): void {
  if (pooledConnectors.size > 0) {
    unregisterPoolLifecycleFlush = registerLifecycleFlush(POOL_LIFECYCLE_FLUSH_ID, () =>
      closeAllPooledMcpConnectors(),
    )
  } else if (unregisterPoolLifecycleFlush) {
    const unregister = unregisterPoolLifecycleFlush
    unregisterPoolLifecycleFlush = null
    unregister()
  }
}

function evictPooledEntry(entry: PooledConnectorEntry, logMessage: string): void {
  if (entry.disposed) return
  if (entry.idleTimer !== null) {
    clearTimeout(entry.idleTimer)
    entry.idleTimer = null
  }
  entry.disposed = true
  if (pooledConnectors.get(entry.key) === entry) {
    pooledConnectors.delete(entry.key)
  }
  syncPoolLifecycleFlushRegistration()
  void entry.connector.closeAll().catch((err) => {
    logger.warn("MCP", logMessage, {
      projectPath: entry.projectPath,
      error: toErrorMessage(err),
    })
  })
}

function evictOldestIdlePooledEntries(maxRemaining: number): void {
  while (pooledConnectors.size > maxRemaining) {
    let oldestIdle: PooledConnectorEntry | null = null
    for (const candidate of pooledConnectors.values()) {
      if (candidate.disposed || candidate.refCount > 0) continue
      if (!oldestIdle || candidate.idleSeq < oldestIdle.idleSeq) {
        oldestIdle = candidate
      }
    }
    if (!oldestIdle) break
    evictPooledEntry(oldestIdle, "pooled connector capacity eviction closeAll failed")
  }
}

function normalizePoolProjectPath(projectPath?: string): string {
  const trimmed = projectPath?.trim() ?? ""
  if (!trimmed) return ""
  let normalized = normalizePath(trimmed)
  // 剥离 Windows 逐字长路径前缀（\\?\ / //?/ 及 \\?\UNC\ / //?/UNC/），对齐 Rust canonical_project_key。
  if (/^\/\/\?\/UNC\//i.test(normalized)) {
    normalized = `//${normalized.slice(8)}`
  } else if (normalized.startsWith("//?/")) {
    normalized = normalized.slice(4)
  }
  const isWindowsPath =
    /^[A-Za-z]:(?:\/|$)/.test(normalized)
    || (normalized.startsWith("//") && !normalized.startsWith("///"))
  if (isWindowsPath) {
    normalized = normalized.toLowerCase()
  }
  return normalized.replace(/\/+$/, "")
}

function buildConnectorPoolKey(
  config: McpConfig,
  projectPath: string,
): string {
  const servers = (config.servers ?? [])
    .filter((server) => server.enabled)
    .map((server) => ({
      id: server.id,
      name: server.name,
      transport: server.transport ?? "stdio",
      command: server.command ?? "",
      args: server.args ?? [],
      cwd: server.cwd ?? "",
      env: server.env
        ? Object.keys(server.env)
            .sort()
            .map((k) => [k, server.env![k]])
        : [],
      endpoint: server.endpoint ?? "",
      license: server.license ?? "",
      timeoutMs: server.timeoutMs ?? null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
  return JSON.stringify({ projectPath, servers })
}

export function acquirePooledMcpConnector(
  config: McpConfig,
  options?: { projectPath?: string; idleTtlMs?: number; skipToolsListOnConnect?: boolean },
): PooledMcpConnectorLease {
  const projectPath = normalizePoolProjectPath(options?.projectPath)
  const skipToolsListOnConnect = options?.skipToolsListOnConnect ?? true
  const idleTtlMs =
    typeof options?.idleTtlMs === "number" && Number.isFinite(options.idleTtlMs) && options.idleTtlMs >= 0
      ? options.idleTtlMs
      : DEFAULT_POOL_IDLE_TTL_MS
  const key = buildConnectorPoolKey(config, projectPath)

  let entry = pooledConnectors.get(key)
  if (!entry || entry.disposed) {
    if (pooledConnectors.size >= MAX_POOLED_CONNECTORS) {
      evictOldestIdlePooledEntries(MAX_POOLED_CONNECTORS - 1)
    }
    const connector = new RealMcpConnector(config, {
      ...(projectPath ? { projectPath } : {}),
      skipToolsListOnConnect,
    })
    entry = {
      key,
      projectPath,
      connector,
      refCount: 0,
      idleSeq: 0,
      idleTtlMs,
      idleTimer: null,
      disposed: false,
    }
    pooledConnectors.set(key, entry)
  } else {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = null
    }
    entry.idleSeq = 0
    if (options?.idleTtlMs !== undefined) {
      entry.idleTtlMs = idleTtlMs
    }
  }

  syncPoolLifecycleFlushRegistration()
  entry.refCount += 1
  const leasedEntry = entry
  let released = false

  return {
    connector: leasedEntry.connector,
    release(): void {
      if (released) return
      released = true
      leasedEntry.refCount = Math.max(0, leasedEntry.refCount - 1)
      if (leasedEntry.refCount > 0 || leasedEntry.disposed) return

      leasedEntry.idleSeq = ++poolIdleSeq

      if (leasedEntry.idleTtlMs <= 0) {
        evictPooledEntry(leasedEntry, "pooled connector idle closeAll failed")
        return
      }

      if (pooledConnectors.size > MAX_POOLED_CONNECTORS) {
        evictOldestIdlePooledEntries(MAX_POOLED_CONNECTORS)
        if (leasedEntry.disposed) return
      }

      leasedEntry.idleTimer = setTimeout(() => {
        if (leasedEntry.disposed || leasedEntry.refCount > 0) return
        evictPooledEntry(leasedEntry, "pooled connector idle closeAll failed")
      }, leasedEntry.idleTtlMs)
      if (
        typeof leasedEntry.idleTimer === "object"
        && "unref" in leasedEntry.idleTimer
        && typeof leasedEntry.idleTimer.unref === "function"
      ) {
        leasedEntry.idleTimer.unref()
      }
    },
  }
}

export async function closeAllPooledMcpConnectors(projectPath?: string): Promise<void> {
  const filterProject = projectPath !== undefined ? normalizePoolProjectPath(projectPath) : undefined
  const targets: PooledConnectorEntry[] = []
  for (const [key, entry] of pooledConnectors.entries()) {
    if (filterProject !== undefined && entry.projectPath !== filterProject) continue
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = null
    }
    entry.disposed = true
    pooledConnectors.delete(key)
    targets.push(entry)
  }
  syncPoolLifecycleFlushRegistration()
  await Promise.all(
    targets.map((entry) =>
      entry.connector.closeAll().catch((err) => {
        logger.warn("MCP", "closeAllPooledMcpConnectors entry close failed", {
          projectPath: entry.projectPath,
          error: toErrorMessage(err),
        })
      }),
    ),
  )
}
