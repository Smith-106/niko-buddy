export interface StdioTransport {
  send(data: string): Promise<void>
  receive(timeoutMs?: number): Promise<string | null>
  close(): Promise<void>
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

export const DEFAULT_JSON_RPC_TIMEOUT_MS = 90_000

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

  constructor(private readonly transport: StdioTransport) {}

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.serialTail.then(fn, fn)
    this.serialTail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  async call<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = DEFAULT_JSON_RPC_TIMEOUT_MS,
  ): Promise<T> {
    return this.runExclusive(async () => {
      const id = this.nextId++
      const request = params === undefined
        ? { jsonrpc: "2.0", id, method }
        : { jsonrpc: "2.0", id, method, params }

      let line: string | null
      try {
        await this.transport.send(JSON.stringify(request))
        line = await this.transport.receive(timeoutMs)
      } catch (err) {
        if (err instanceof JsonRpcTransportError) throw err
        throw new JsonRpcTransportError(err instanceof Error ? err.message : String(err))
      }

      if (!line) {
        throw new JsonRpcTransportError(`MCP 调用超时：${method}`)
      }

      let response: JsonRpcResponse<T>
      try {
        response = JSON.parse(line) as JsonRpcResponse<T>
      } catch {
        throw new JsonRpcTransportError(`MCP 返回格式无法解析：${method}`)
      }

      if (response.id !== id) {
        throw new JsonRpcTransportError(`MCP 返回 ID 不匹配：${method}`)
      }

      if ("error" in response) {
        throw new JsonRpcServerError(
          response.error.message || `MCP 调用失败：${method}`,
          response.error.code,
          response.error.data,
        )
      }

      return response.result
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
        throw new JsonRpcTransportError(err instanceof Error ? err.message : String(err))
      }
    })
  }

  async close(): Promise<void> {
    await this.transport.close()
  }
}
