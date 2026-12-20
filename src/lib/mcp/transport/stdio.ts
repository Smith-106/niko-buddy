import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import { logger, toErrorMessage } from "@/lib/utils"
import type { StdioTransport } from "./json-rpc"

const MCP_STDIO_NOTIFICATION_EVENT = "mcp:stdio-notification"

interface McpStdioNotificationEventPayload {
  pid: number
  line: string
}

interface TauriStdioTransportOptions {
  command: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
}

export interface McpStdioRegisteredEntry {
  tuple_sha256: string
  command: string
  program: string
  args: string[]
  cwd: string | null
  env_keys: string[]
  registered_at: string
}

function isNotRegisteredError(error: unknown): boolean {
  const message =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : typeof error === "object" && error !== null && "message" in error
          ? String((error as { message: unknown }).message)
          : String(error)
  return message.includes("MCP_STDIO_NOT_REGISTERED")
}

function createStdioAbortError(): Error {
  const err = new Error("MCP stdio 请求已取消")
  err.name = "AbortError"
  return err
}

export class TauriStdioTransport implements StdioTransport {
  private pid: number | null = null
  private startPromise: Promise<number> | null = null
  private closed = false
  private activeReads = 0
  private readonly notificationHandlers = new Set<(rawLine: string) => void>()
  private readonly bufferedEarlyEvents: McpStdioNotificationEventPayload[] = []
  private unlistenNotifications: UnlistenFn | null = null
  private notificationListenerPromise: Promise<void> | null = null

  constructor(private readonly options: TauriStdioTransportOptions) {}

  onNotification(handler: (rawLine: string) => void): () => void {
    this.notificationHandlers.add(handler)
    return () => {
      this.notificationHandlers.delete(handler)
    }
  }

  private dispatchNotificationLine(line: string): void {
    for (const handler of this.notificationHandlers) {
      try {
        handler(line)
      } catch (err) {
        logger.warn("MCP/Stdio", "stdio notification handler failed", {
          pid: this.pid,
          error: toErrorMessage(err),
        })
      }
    }
  }

  private async ensureNotificationListener(): Promise<void> {
    if (this.unlistenNotifications || this.closed) return
    if (!this.notificationListenerPromise) {
      this.notificationListenerPromise = Promise.resolve(
        listen<McpStdioNotificationEventPayload>(
          MCP_STDIO_NOTIFICATION_EVENT,
          (event) => {
            const payload = event.payload
            if (!payload || typeof payload.pid !== "number" || typeof payload.line !== "string") {
              return
            }
            if (this.pid === null) {
              if (this.bufferedEarlyEvents.length < 128) {
                this.bufferedEarlyEvents.push(payload)
              }
              return
            }
            if (payload.pid !== this.pid) return
            this.dispatchNotificationLine(payload.line)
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
          // Non-Tauri unit test environments may not mock `@tauri-apps/api/event`.
          logger.warn("MCP/Stdio", "failed to subscribe to mcp:stdio-notification event", {
            error: toErrorMessage(err),
          })
          this.notificationListenerPromise = null
        })
    }
    await this.notificationListenerPromise
  }

  private flushBufferedEarlyEvents(pid: number): void {
    if (this.bufferedEarlyEvents.length === 0) return
    const pending = this.bufferedEarlyEvents.splice(0, this.bufferedEarlyEvents.length)
    for (const item of pending) {
      if (item.pid === pid) {
        this.dispatchNotificationLine(item.line)
      }
    }
  }

  private async spawnWithAutoRegister(): Promise<number> {
    try {
      return await invokeTyped("mcp_stdio_spawn", {
        options: this.options,
      })
    } catch (error) {
      if (!isNotRegisteredError(error)) {
        throw error
      }
      await invokeTyped("mcp_stdio_register", {
        options: this.options,
      })
      return await invokeTyped("mcp_stdio_spawn", {
        options: this.options,
      })
    }
  }

  async start(): Promise<number> {
    if (this.closed) {
      throw new Error("MCP stdio 传输已关闭")
    }
    if (this.pid !== null) return this.pid
    if (!this.startPromise) {
      const attempt = this.ensureNotificationListener()
        .then(() => this.spawnWithAutoRegister())
        .then(async (pid) => {
          if (this.closed) {
            await invokeTyped("mcp_stdio_kill", { pid }).catch((err) => {
              logger.warn("MCP/Stdio", "mcp_stdio_kill cleanup after closed start failed", {
                pid,
                error: toErrorMessage(err),
              })
            })
            throw new Error("MCP stdio 传输已关闭")
          }
          this.pid = pid
          this.flushBufferedEarlyEvents(pid)
          return pid
        })
        .catch((error) => {
          if (this.startPromise === attempt) {
            this.startPromise = null
          }
          throw error
        })
      this.startPromise = attempt
    }
    return this.startPromise
  }

  async send(data: string): Promise<void> {
    const pid = await this.start()
    await invokeTyped("mcp_stdio_write", { pid, data })
  }

  async receive(timeoutMs?: number): Promise<string | null> {
    const pid = await this.start()
    this.activeReads += 1
    try {
      return await invokeTyped("mcp_stdio_read", { pid, timeoutMs })
    } finally {
      this.activeReads = Math.max(0, this.activeReads - 1)
    }
  }

  async cancelRead(): Promise<boolean> {
    if (this.pid === null || this.activeReads <= 0) return false
    return await invokeTyped("mcp_stdio_cancel_read", { pid: this.pid })
  }

  async request(
    requestId: string,
    data: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) {
      throw createStdioAbortError()
    }
    const pid = await this.start()
    if (signal?.aborted) {
      throw createStdioAbortError()
    }
    const reqPromise = invokeTyped("mcp_stdio_request", { pid, requestId, data, timeoutMs })
    if (!signal) {
      return await reqPromise
    }
    let abortListener: (() => void) | undefined
    try {
      return await new Promise<string>((resolve, reject) => {
        if (signal.aborted) {
          reject(createStdioAbortError())
          return
        }
        abortListener = () => {
          void invokeTyped("mcp_stdio_cancel_request", { pid, requestId }).catch((err) => {
            logger.warn("MCP/Stdio", "mcp_stdio_cancel_request failed during abort", {
              pid,
              requestId,
              error: toErrorMessage(err),
            })
          })
          reject(createStdioAbortError())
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

  async close(): Promise<void> {
    this.closed = true
    this.bufferedEarlyEvents.length = 0
    if (this.unlistenNotifications) {
      this.unlistenNotifications()
      this.unlistenNotifications = null
    }
    this.notificationListenerPromise = null
    const pendingStart = this.startPromise
    if (this.pid === null && pendingStart !== null) {
      await pendingStart.catch((err) => {
        logger.warn("MCP/Stdio", "pending start failed during close", {
          error: toErrorMessage(err),
        })
        return null
      })
    }
    if (this.pid === null) return
    const pid = this.pid
    const hadActiveReads = this.activeReads > 0
    this.pid = null
    this.startPromise = null
    if (hadActiveReads) {
      await invokeTyped("mcp_stdio_cancel_read", { pid }).catch((err) => {
        logger.warn("MCP/Stdio", "mcp_stdio_cancel_read failed during close", {
          pid,
          error: toErrorMessage(err),
        })
        return false
      })
    }
    await invokeTyped("mcp_stdio_kill", { pid })
  }
}
