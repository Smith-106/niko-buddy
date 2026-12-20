import { logger, toErrorMessage } from "@/lib/utils"
import mcpContracts from "../mcp-contracts.json"

export interface StdioTransport {
  send(data: string): Promise<void>
  receive(timeoutMs?: number): Promise<string | null>
  request?(requestId: string, data: string, timeoutMs?: number, signal?: AbortSignal): Promise<string>
  onNotification?(handler: (rawLine: string) => void): () => void
  cancelRead?: () => Promise<boolean | void>
  close(): Promise<void>
}

export interface JsonRpcNotification {
  method: string
  params?: unknown
  id?: string | number | null
}

export type JsonRpcNotificationHandler = (notification: JsonRpcNotification) => void

export interface JsonRpcClientOptions {
  onNotification?: JsonRpcNotificationHandler
}

interface JsonRpcSuccess<T> {
  jsonrpc: "2.0"
  id: number
  result: T
}

interface JsonRpcFailure {
  jsonrpc: "2.0"
  id: number
  error: {
    code?: number
    message?: string
    data?: unknown
  }
}

type JsonRpcResponse<T> = JsonRpcSuccess<T> | JsonRpcFailure

export const DEFAULT_JSON_RPC_TIMEOUT_MS = mcpContracts.mcpRpcDefaultTimeoutMs

export class JsonRpcTransportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "JsonRpcTransportError"
  }
}

export class JsonRpcServerError extends Error {
  readonly code?: number
  readonly data?: unknown

  constructor(message: string, code?: number, data?: unknown) {
    super(message)
    this.name = "JsonRpcServerError"
    this.code = code
    this.data = data
  }
}

export class JsonRpcClient {
  private nextId = 1
  private serialTail: Promise<void> = Promise.resolve()
  private readonly notificationHandlers = new Set<JsonRpcNotificationHandler>()
  private readonly unsubscribeTransportNotification: (() => void) | null = null

  constructor(
    private readonly transport: StdioTransport,
    options?: JsonRpcClientOptions,
  ) {
    if (options?.onNotification) {
      this.notificationHandlers.add(options.onNotification)
    }
    if (typeof transport.onNotification === "function") {
      this.unsubscribeTransportNotification = transport.onNotification((rawLine) => {
        this.handleTransportNotificationLine(rawLine)
      })
    }
  }

  private handleTransportNotificationLine(rawLine: string): void {
    const trimmed = rawLine.trim()
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return
    let items: unknown[]
    try {
      const raw: unknown = JSON.parse(trimmed)
      if (Array.isArray(raw)) {
        items = raw
      } else if (typeof raw === "object" && raw !== null) {
        items = [raw]
      } else {
        return
      }
    } catch (err) {
      logger.warn("MCP/JsonRpc", "忽略无法解析的 JSON-RPC 通知行", {
        error: toErrorMessage(err),
      })
      return
    }
    for (const item of items) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue
      const parsed = item as Record<string, unknown>
      const hasMethod = typeof parsed.method === "string"
      const hasOutcome = "result" in parsed || "error" in parsed
      if (!hasMethod || hasOutcome) continue
      this.emitNotification({
        method: parsed.method as string,
        ...(parsed.params !== undefined ? { params: parsed.params } : {}),
        ...(parsed.id !== undefined ? { id: parsed.id as string | number | null } : {}),
      })
    }
  }

  private resolveBatchOrObjectFrame(
    raw: unknown,
    id: number,
  ): { matched: Record<string, unknown> | null; emittedNotification: boolean; serverMethod?: string } {
    const items = Array.isArray(raw) ? raw : [raw]
    let matched: Record<string, unknown> | null = null
    let emittedNotification = false
    let serverMethod: string | undefined
    for (const item of items) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue
      const obj = item as Record<string, unknown>
      const hasMethod = typeof obj.method === "string"
      const hasOutcome = "result" in obj || "error" in obj
      if (hasMethod && !hasOutcome) {
        emittedNotification = true
        serverMethod ??= obj.method as string
        this.emitNotification({
          method: obj.method as string,
          ...(obj.params !== undefined ? { params: obj.params } : {}),
          ...(obj.id !== undefined ? { id: obj.id as string | number | null } : {}),
        })
        continue
      }
      if (obj.id === id) {
        matched = obj
      }
    }
    return { matched, emittedNotification, serverMethod }
  }

  onNotification(handler: JsonRpcNotificationHandler): () => void {
    this.notificationHandlers.add(handler)
    return () => {
      this.notificationHandlers.delete(handler)
    }
  }

  private emitNotification(notification: JsonRpcNotification): void {
    for (const handler of this.notificationHandlers) {
      try {
        handler(notification)
      } catch (err) {
        logger.warn("MCP/JsonRpc", "notification 处理器异常", {
          method: notification.method,
          error: toErrorMessage(err),
        })
      }
    }
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.serialTail.then(fn, fn)
    this.serialTail = next.then(
      () => undefined,
      (err) => {
        logger.warn("MCP/JsonRpc", "serialTail swallowed prior call error to preserve queue", {
          error: toErrorMessage(err),
        })
        return undefined
      },
    )
    return next
  }

  private createAbortError(method: string): JsonRpcTransportError {
    const err = new JsonRpcTransportError(`MCP 调用已取消：${method}`)
    err.name = "AbortError"
    return err
  }

  private extractResponseResult<T>(
    parsed: Record<string, unknown>,
    method: string,
    id: number,
  ): T {
    const hasMethod = typeof parsed.method === "string"
    const hasOutcome = "result" in parsed || "error" in parsed
    if (hasMethod || !hasOutcome) {
      throw new JsonRpcTransportError(
        `MCP 响应格式无效：缺少 result/error 或包含 method（method=${method}, id=${id}）`,
      )
    }

    if ("error" in parsed) {
      if (typeof parsed.error === "object" && parsed.error !== null) {
        const rpcErr = (parsed as unknown as JsonRpcFailure).error
        throw new JsonRpcServerError(
          rpcErr.message || `MCP 调用失败：${method}`,
          rpcErr.code,
          rpcErr.data,
        )
      }
      if (!("result" in parsed)) {
        throw new JsonRpcTransportError(`MCP 响应错误对象无效（method=${method}, id=${id}）`)
      }
    }

    return (parsed as unknown as JsonRpcResponse<T> & JsonRpcSuccess<T>).result
  }

  private async callPipelined<T>(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const id = this.nextId++
    const request = params === undefined
      ? { jsonrpc: "2.0", id, method }
      : { jsonrpc: "2.0", id, method, params }
    const payload = JSON.stringify(request)

    let line: string
    try {
      line = await this.transport.request!(String(id), payload, timeoutMs, signal)
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
        throw this.createAbortError(method)
      }
      if (err instanceof JsonRpcTransportError) throw err
      throw new JsonRpcTransportError(toErrorMessage(err))
    }

    if (!line) {
      throw new JsonRpcTransportError(`MCP 调用超时：${method}`)
    }

    let raw: unknown
    try {
      raw = JSON.parse(line)
      if (typeof raw !== "object" || raw === null) {
        throw new Error("non-object jsonrpc payload")
      }
    } catch {
      throw new JsonRpcTransportError(`MCP 返回格式无法解析：${method}`)
    }

    if (Array.isArray(raw)) {
      if (raw.length === 0) {
        throw new JsonRpcTransportError(`MCP 返回空批处理响应：${method}`)
      }
      const resolved = this.resolveBatchOrObjectFrame(raw, id)
      if (resolved.matched) {
        return this.extractResponseResult<T>(resolved.matched, method, id)
      }
      if (resolved.emittedNotification) {
        throw new JsonRpcTransportError(
          `MCP 收到服务端消息而非响应（method=${method}, serverMethod=${String(resolved.serverMethod ?? "")}）`,
        )
      }
      throw new JsonRpcTransportError(
        `MCP 批处理响应中未找到匹配 ID（method=${method}, expected=${id}）`,
      )
    }

    const parsed = raw as Record<string, unknown>
    const hasMethod = typeof parsed.method === "string"
    const hasOutcome = "result" in parsed || "error" in parsed
    if (hasMethod && !hasOutcome) {
      this.emitNotification({
        method: parsed.method as string,
        ...(parsed.params !== undefined ? { params: parsed.params } : {}),
        ...(parsed.id !== undefined ? { id: parsed.id as string | number | null } : {}),
      })
      throw new JsonRpcTransportError(
        `MCP 收到服务端消息而非响应（method=${method}, serverMethod=${String(parsed.method)}）`,
      )
    }

    if (parsed.id !== id) {
      throw new JsonRpcTransportError(
        `MCP 响应 ID 不匹配（method=${method}, expected=${id}, actual=${String(parsed.id)}）`,
      )
    }

    return this.extractResponseResult<T>(parsed, method, id)
  }

  async call<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = DEFAULT_JSON_RPC_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      throw this.createAbortError(method)
    }
    if (typeof this.transport.request === "function") {
      return this.callPipelined<T>(method, params, timeoutMs, signal)
    }
    return this.runExclusive(async () => {
      if (signal?.aborted) {
        throw this.createAbortError(method)
      }
      const id = this.nextId++
      const request = params === undefined
        ? { jsonrpc: "2.0", id, method }
        : { jsonrpc: "2.0", id, method, params }
      const deadline = Date.now() + Math.max(0, timeoutMs)

      try {
        await this.transport.send(JSON.stringify(request))
      } catch (err) {
        if (err instanceof JsonRpcTransportError) throw err
        throw new JsonRpcTransportError(toErrorMessage(err))
      }

      let attempt = 0
      while (true) {
        if (signal?.aborted) {
          throw this.createAbortError(method)
        }
        const remaining = attempt === 0 ? timeoutMs : deadline - Date.now()
        if (attempt > 0 && remaining <= 0) {
          throw new JsonRpcTransportError(`MCP 调用超时：${method}`)
        }
        attempt += 1

        let line: string | null
        const receivePromise = this.transport.receive(remaining)
        let abortListener: (() => void) | undefined
        try {
          line = await (signal
            ? new Promise<string | null>((resolve, reject) => {
                if (signal.aborted) {
                  reject(this.createAbortError(method))
                  return
                }
                abortListener = () => {
                  void this.transport.cancelRead?.()?.catch?.((err) => {
                    logger.warn("MCP/JsonRpc", "transport.cancelRead failed during abort", {
                      method,
                      error: toErrorMessage(err),
                    })
                  })
                  reject(this.createAbortError(method))
                }
                signal.addEventListener("abort", abortListener, { once: true })
                receivePromise.then(resolve, reject)
              })
            : receivePromise)
        } catch (err) {
          if (err instanceof JsonRpcTransportError) throw err
          throw new JsonRpcTransportError(toErrorMessage(err))
        } finally {
          if (signal && abortListener) {
            signal.removeEventListener("abort", abortListener)
          }
        }

        if (!line) {
          throw new JsonRpcTransportError(`MCP 调用超时：${method}`)
        }

        let raw: unknown
        try {
          raw = JSON.parse(line)
          if (typeof raw !== "object" || raw === null) {
            throw new Error("non-object jsonrpc payload")
          }
        } catch {
          throw new JsonRpcTransportError(`MCP 返回格式无法解析：${method}`)
        }

        if (Array.isArray(raw)) {
          const resolved = this.resolveBatchOrObjectFrame(raw, id)
          if (resolved.matched) {
            return this.extractResponseResult<T>(resolved.matched, method, id)
          }
          continue
        }

        const parsed = raw as Record<string, unknown>

        const hasMethod = typeof parsed.method === "string"
        const hasOutcome = "result" in parsed || "error" in parsed
        const msgId = parsed.id

        // 任何携带 method 且无 result/error 的帧（服务端通知或服务端主动请求，即使 id 与客户端冲突）
        // 绝不可作为客户端待决请求的响应，统一路由给 onNotification 后继续等待
        if (hasMethod && !hasOutcome) {
          this.emitNotification({
            method: parsed.method as string,
            ...(parsed.params !== undefined ? { params: parsed.params } : {}),
            ...(msgId !== undefined ? { id: msgId as string | number | null } : {}),
          })
          continue
        }

        if (msgId !== id) {
          console.debug(
            `[MCP/JsonRpc] 丢弃 ID 不匹配消息（method=${method}, expected=${id}, actual=${String(msgId)}）`,
          )
          continue
        }

        return this.extractResponseResult<T>(parsed, method, id)
      }
    })
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    return this.runExclusive(async () => {
      const notification = params === undefined
        ? { jsonrpc: "2.0", method }
        : { jsonrpc: "2.0", method, params }
      try {
        await this.transport.send(JSON.stringify(notification))
      } catch (err) {
        if (err instanceof JsonRpcTransportError) throw err
        throw new JsonRpcTransportError(toErrorMessage(err))
      }
    })
  }

  async close(): Promise<void> {
    this.unsubscribeTransportNotification?.()
    await this.transport.close()
  }
}
