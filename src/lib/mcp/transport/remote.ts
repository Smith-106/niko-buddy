import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import { logger, toErrorMessage } from "@/lib/utils"
import type { JsonRpcNotification, StdioTransport } from "./json-rpc"
import { closeRemote, connectRemote, requestRemote, type RemoteSession } from "../remote-transport"

const MCP_REMOTE_NOTIFICATION_EVENT = "mcp:remote-notification"

interface McpRemoteNotificationEventPayload {
  serverId: string
  line: string
}

export interface TauriRemoteMcpTransportOptions {
  projectPath: string
  serverId: string
  transport: "http" | "sse"
  endpoint?: string
  timeoutMs?: number
  /** 服务端主动推送的 JSON-RPC 通知回调（无 `id`、含 `method` 的单包/批包/SSE 帧）。 */
  onNotification?: (notification: JsonRpcNotification) => void
}

interface PendingReceiveWaiter {
  resolve: (value: string | null) => void
  reject: (reason?: unknown) => void
  timer?: ReturnType<typeof setTimeout>
}

function hasJsonRpcId(payload: string): boolean {
  try {
    const parsed: unknown = JSON.parse(payload)
    return typeof parsed === "object" && parsed !== null && "id" in parsed && (parsed as { id?: unknown }).id !== undefined
  } catch (err) {
    logger.warn("MCP/Remote", "hasJsonRpcId failed to parse outgoing payload", {
      error: toErrorMessage(err),
    })
    return false
  }
}

function extractServerNotifications(body: string): JsonRpcNotification[] {
  const trimmed = body.trim()
  if (!trimmed) return []
  const candidates: string[] = []
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    candidates.push(trimmed)
  } else {
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (line.startsWith("data:")) {
        const data = line.slice(5).trim()
        if (data && data !== "[DONE]") candidates.push(data)
      }
    }
  }
  const notifications: JsonRpcNotification[] = []
  for (const chunk of candidates) {
    try {
      const parsed: unknown = JSON.parse(chunk)
      const items = Array.isArray(parsed) ? parsed : [parsed]
      for (const item of items) {
        if (
          typeof item === "object"
          && item !== null
          && typeof (item as { method?: unknown }).method === "string"
          && (item as { id?: unknown }).id === undefined
        ) {
          const obj = item as { method: string; params?: unknown }
          notifications.push({
            method: obj.method,
            ...(obj.params !== undefined ? { params: obj.params } : {}),
          })
        }
      }
    } catch (err) {
      logger.warn("MCP/Remote", "extractServerNotifications ignored non-JSON SSE frame", {
        error: toErrorMessage(err),
      })
    }
  }
  return notifications
}

function createRemoteAbortError(): Error {
  const err = new Error("MCP 远程请求已取消")
  err.name = "AbortError"
  return err
}

/**
 * HTTP / SSE 远程 MCP 传输适配器：实现 `StdioTransport` 接口，复用 `JsonRpcClient` 串口队列与握手链。
 * 通过 `connectRemote` / `requestRemote` / `closeRemote` 委托 Rust 远程层（opt-in 门禁由 Rust 与设置层共同执行）。
 */
export class TauriRemoteMcpTransport implements StdioTransport {
  private connectPromise: Promise<RemoteSession> | null = null
  private connected = false
  private closed = false
  private closePromise: Promise<void> | null = null
  private lastOrigin: string | undefined
  private responseQueue: string[] = []
  private pendingWaiter: PendingReceiveWaiter | null = null
  private readonly rawNotificationHandlers = new Set<(rawLine: string) => void>()
  private unlistenNotifications: UnlistenFn | null = null
  private notificationListenerPromise: Promise<void> | null = null

  constructor(private readonly options: TauriRemoteMcpTransportOptions) {
    if (options.endpoint?.trim()) {
      this.lastOrigin = options.endpoint.trim()
    }
  }

  onNotification(handler: (rawLine: string) => void): () => void {
    this.rawNotificationHandlers.add(handler)
    return () => {
      this.rawNotificationHandlers.delete(handler)
    }
  }

  private dispatchRawNotificationLine(rawLine: string): void {
    for (const handler of this.rawNotificationHandlers) {
      try {
        handler(rawLine)
      } catch (err) {
        logger.warn("MCP/Remote", "raw remote notification handler failed", {
          serverId: this.options.serverId,
          error: toErrorMessage(err),
        })
      }
    }
    this.dispatchServerNotifications(rawLine)
  }

  private async ensureNotificationListener(): Promise<void> {
    if (this.unlistenNotifications || this.closed) return
    if (!this.notificationListenerPromise) {
      this.notificationListenerPromise = Promise.resolve(
        listen<McpRemoteNotificationEventPayload>(
          MCP_REMOTE_NOTIFICATION_EVENT,
          (event) => {
            const payload = event.payload
            if (
              !payload
              || typeof payload.serverId !== "string"
              || typeof payload.line !== "string"
            ) {
              return
            }
            if (payload.serverId !== this.options.serverId) return
            this.dispatchRawNotificationLine(payload.line)
          },
        ),
      )
        .then((unlisten) => {
          if (typeof unlisten !== "function") return
          if (this.closed) {
            unlisten()
            return
          }
          this.unlistenNotifications = unlisten
        })
        .catch((err) => {
          logger.warn("MCP/Remote", "failed to subscribe to mcp:remote-notification event", {
            serverId: this.options.serverId,
            error: toErrorMessage(err),
          })
          this.notificationListenerPromise = null
        })
    }
    await this.notificationListenerPromise
  }

  getLastOrigin(): string | undefined {
    return this.lastOrigin
  }

  private async ensureConnected(): Promise<void> {
    if (this.closed) {
      throw new Error("MCP 远程传输已关闭")
    }
    if (!this.connectPromise) {
      await this.ensureNotificationListener()
      const endpoint = this.options.endpoint?.trim()
      const promise = connectRemote(this.options.projectPath, this.options.serverId, {
        transport: this.options.transport,
        ...(endpoint ? { endpoint } : {}),
      })
        .then(async (session) => {
          if (this.closed) {
            await closeRemote(this.options.serverId, this.options.projectPath).catch((err) => {
              logger.warn("MCP/Remote", "closeRemote cleanup after closed connect failed", {
                serverId: this.options.serverId,
                error: toErrorMessage(err),
              })
            })
            throw new Error("MCP 远程传输已关闭")
          }
          this.connected = true
          if (session.endpoint?.trim()) {
            this.lastOrigin = session.endpoint.trim()
          }
          return session
        })
        .catch((error) => {
          if (this.connectPromise === promise) {
            this.connectPromise = null
          }
          throw error
        })
      this.connectPromise = promise
    }
    await this.connectPromise
  }

  private dispatchServerNotifications(body: string): void {
    if (!this.options.onNotification || !body.trim()) return
    const notifications = extractServerNotifications(body)
    for (const notification of notifications) {
      try {
        this.options.onNotification(notification)
      } catch (err) {
        logger.warn("MCP/Remote", "onNotification callback threw", {
          serverId: this.options.serverId,
          method: notification.method,
          error: toErrorMessage(err),
        })
      }
    }
  }

  private enqueueResponse(body: string): void {
    if (this.pendingWaiter) {
      const waiter = this.pendingWaiter
      this.pendingWaiter = null
      if (waiter.timer !== undefined) {
        clearTimeout(waiter.timer)
      }
      waiter.resolve(body)
      return
    }
    this.responseQueue.push(body)
  }

  async send(data: string): Promise<void> {
    await this.ensureConnected()
    if (this.closed) {
      throw new Error("MCP 远程传输已关闭")
    }
    const expectsResponse = hasJsonRpcId(data)
    const response = await requestRemote(
      this.options.projectPath,
      this.options.serverId,
      data,
      this.options.timeoutMs,
    )
    if (this.closed) {
      throw new Error("MCP 远程传输已关闭")
    }
    if (response.origin?.trim()) {
      this.lastOrigin = response.origin.trim()
    }
    this.dispatchServerNotifications(response.body)
    // 通知（notifications/initialized）或 HTTP 202 空 ack（body === ""）不入队污染下一条响应。
    if (expectsResponse && response.body.trim().length > 0) {
      this.enqueueResponse(response.body)
    }
  }

  async request(
    _requestId: string,
    data: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) {
      throw createRemoteAbortError()
    }
    await this.ensureConnected()
    if (this.closed) {
      throw new Error("MCP 远程传输已关闭")
    }
    if (signal?.aborted) {
      throw createRemoteAbortError()
    }
    const effectiveTimeoutMs = timeoutMs ?? this.options.timeoutMs
    const reqPromise = requestRemote(
      this.options.projectPath,
      this.options.serverId,
      data,
      effectiveTimeoutMs,
    )
    let response: Awaited<typeof reqPromise>
    if (!signal) {
      response = await reqPromise
    } else {
      let abortListener: (() => void) | undefined
      try {
        response = await new Promise<Awaited<typeof reqPromise>>((resolve, reject) => {
          if (signal.aborted) {
            reject(createRemoteAbortError())
            return
          }
          abortListener = () => {
            reject(createRemoteAbortError())
          }
          signal.addEventListener("abort", abortListener, { once: true })
          reqPromise.then(resolve, reject)
        })
      } finally {
        if (abortListener) {
          signal.removeEventListener("abort", abortListener)
        }
      }
    }
    if (this.closed) {
      throw new Error("MCP 远程传输已关闭")
    }
    if (response.origin?.trim()) {
      this.lastOrigin = response.origin.trim()
    }
    this.dispatchServerNotifications(response.body)
    return response.body
  }

  async receive(timeoutMs?: number): Promise<string | null> {
    if (this.responseQueue.length > 0) {
      return this.responseQueue.shift() ?? null
    }
    if (this.closed) {
      throw new Error("MCP 远程传输已关闭")
    }
    return await new Promise<string | null>((resolve, reject) => {
      const waiter: PendingReceiveWaiter = { resolve, reject }
      if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          if (this.pendingWaiter === waiter) {
            this.pendingWaiter = null
          }
          resolve(null)
        }, timeoutMs)
      }
      this.pendingWaiter = waiter
    })
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise
    }
    this.closePromise = (async () => {
      this.closed = true
      if (this.unlistenNotifications) {
        const unlisten = this.unlistenNotifications
        this.unlistenNotifications = null
        try {
          unlisten()
        } catch (err) {
          logger.warn("MCP/Remote", "unlisten remote notifications failed", {
            serverId: this.options.serverId,
            error: toErrorMessage(err),
          })
        }
      }
      this.rawNotificationHandlers.clear()
      this.responseQueue.length = 0
      if (this.pendingWaiter) {
        const waiter = this.pendingWaiter
        this.pendingWaiter = null
        if (waiter.timer !== undefined) {
          clearTimeout(waiter.timer)
        }
        waiter.reject(new Error("MCP 远程传输已关闭"))
      }
      const pendingConnect = this.connectPromise
      if (pendingConnect) {
        await pendingConnect.catch((err) => {
          logger.warn("MCP/Remote", "pending connect failed during close", {
            serverId: this.options.serverId,
            error: toErrorMessage(err),
          })
        })
      }
      if (this.connected) {
        this.connected = false
        await closeRemote(this.options.serverId, this.options.projectPath)
      }
    })()
    return this.closePromise
  }
}
