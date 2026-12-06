import type { StdioTransport } from "./json-rpc"
import { closeRemote, connectRemote, requestRemote, type RemoteSession } from "../remote-transport"

export interface TauriRemoteMcpTransportOptions {
  projectPath: string
  serverId: string
  transport: "http" | "sse"
  endpoint?: string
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
  } catch {
    return false
  }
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

  constructor(private readonly options: TauriRemoteMcpTransportOptions) {
    if (options.endpoint?.trim()) {
      this.lastOrigin = options.endpoint.trim()
    }
  }

  getLastOrigin(): string | undefined {
    return this.lastOrigin
  }

  private async ensureConnected(): Promise<void> {
    if (this.closed) {
      throw new Error("MCP 远程传输已关闭")
    }
    if (!this.connectPromise) {
      const endpoint = this.options.endpoint?.trim()
      const promise = connectRemote(this.options.projectPath, this.options.serverId, {
        transport: this.options.transport,
        ...(endpoint ? { endpoint } : {}),
      })
        .then(async (session) => {
          if (this.closed) {
            await closeRemote(this.options.serverId).catch(() => undefined)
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
    const response = await requestRemote(this.options.projectPath, this.options.serverId, data)
    if (this.closed) {
      throw new Error("MCP 远程传输已关闭")
    }
    if (response.origin?.trim()) {
      this.lastOrigin = response.origin.trim()
    }
    // 通知类消息（如 notifications/initialized）无 JSON-RPC id，不得把 HTTP ack 塞进下一条请求的响应队列。
    if (expectsResponse) {
      this.enqueueResponse(response.body)
    }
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
        await pendingConnect.catch(() => undefined)
      }
      if (this.connected) {
        this.connected = false
        await closeRemote(this.options.serverId)
      }
    })()
    return this.closePromise
  }
}
