import { invoke } from "@tauri-apps/api/core"
import { logger, toErrorMessage } from "@/lib/utils"
import type { StdioTransport } from "./json-rpc"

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

export class TauriStdioTransport implements StdioTransport {
  private pid: number | null = null
  private startPromise: Promise<number> | null = null
  private closed = false
  private activeReads = 0

  constructor(private readonly options: TauriStdioTransportOptions) {}

  private async spawnWithAutoRegister(): Promise<number> {
    try {
      return await invoke<number>("mcp_stdio_spawn", {
        options: this.options,
      })
    } catch (error) {
      if (!isNotRegisteredError(error)) {
        throw error
      }
      await invoke<McpStdioRegisteredEntry>("mcp_stdio_register", {
        options: this.options,
      })
      return await invoke<number>("mcp_stdio_spawn", {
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
      const attempt = this.spawnWithAutoRegister()
        .then(async (pid) => {
          if (this.closed) {
            await invoke<void>("mcp_stdio_kill", { pid }).catch((err) => {
              logger.warn("MCP/Stdio", "mcp_stdio_kill cleanup after closed start failed", {
                pid,
                error: toErrorMessage(err),
              })
            })
            throw new Error("MCP stdio 传输已关闭")
          }
          this.pid = pid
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
    await invoke<void>("mcp_stdio_write", { pid, data })
  }

  async receive(timeoutMs?: number): Promise<string | null> {
    const pid = await this.start()
    this.activeReads += 1
    try {
      return await invoke<string | null>("mcp_stdio_read", { pid, timeoutMs })
    } finally {
      this.activeReads = Math.max(0, this.activeReads - 1)
    }
  }

  async cancelRead(): Promise<boolean> {
    if (this.pid === null || this.activeReads <= 0) return false
    return await invoke<boolean>("mcp_stdio_cancel_read", { pid: this.pid })
  }

  async close(): Promise<void> {
    this.closed = true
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
      await invoke<boolean>("mcp_stdio_cancel_read", { pid }).catch((err) => {
        logger.warn("MCP/Stdio", "mcp_stdio_cancel_read failed during close", {
          pid,
          error: toErrorMessage(err),
        })
        return false
      })
    }
    await invoke<void>("mcp_stdio_kill", { pid })
  }
}
