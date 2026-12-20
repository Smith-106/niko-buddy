import { describe, expect, it, vi } from "vitest"
import {
  DEFAULT_JSON_RPC_TIMEOUT_MS,
  JsonRpcClient,
  JsonRpcServerError,
  JsonRpcTransportError,
  type StdioTransport,
} from "./json-rpc"

function createTransport(lines: Array<string | null>) {
  const sent: string[] = []
  const transport: StdioTransport = {
    send: vi.fn(async (data: string) => {
      sent.push(data)
    }),
    receive: vi.fn(async () => lines.shift() ?? null),
    close: vi.fn(async () => {}),
  }
  return { transport, sent }
}

describe("JsonRpcClient", () => {
  it("call 方法发送正确格式的 request", async () => {
    const { transport, sent } = createTransport([
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }),
    ])
    const client = new JsonRpcClient(transport)

    await client.call("initialize", { client: "niko-buddy" })

    expect(JSON.parse(sent[0])).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { client: "niko-buddy" },
    })
  })

  it("收到 response 时解析 result", async () => {
    const { transport } = createTransport([
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }),
    ])
    const client = new JsonRpcClient(transport)

    await expect(client.call("tools/list")).resolves.toEqual({ tools: [] })
  })

  it("收到 error 时抛出中文错误", async () => {
    const { transport } = createTransport([
      JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "工具失败" } }),
    ])
    const client = new JsonRpcClient(transport)

    await expect(client.call("tools/call")).rejects.toThrow("工具失败")
  })
})

describe("JsonRpcClient 覆盖补齐", () => {
  it("收不到回包时抛出超时错误", async () => {
    const { transport } = createTransport([])
    const client = new JsonRpcClient(transport)

    await expect(client.call("tools/list", undefined, 10)).rejects.toThrow("MCP 调用超时：tools/list")
  })

  it("回包不是 JSON 时抛出格式错误", async () => {
    const { transport } = createTransport(["this is not json"])
    const client = new JsonRpcClient(transport)

    await expect(client.call("tools/list")).rejects.toThrow("MCP 返回格式无法解析：tools/list")
  })

  it("回包 ID 不匹配时丢弃并打 debug 日志，继续等待目标响应", async () => {
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {})
    try {
      const { transport } = createTransport([
        JSON.stringify({ jsonrpc: "2.0", id: 999, result: { stale: true } }),
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: ["ok"] } }),
      ])
      const client = new JsonRpcClient(transport)

      await expect(client.call("tools/list")).resolves.toEqual({ tools: ["ok"] })
      expect(transport.receive).toHaveBeenCalledTimes(2)
      expect(debugSpy).toHaveBeenCalledTimes(1)
    } finally {
      debugSpy.mockRestore()
    }
  })

  it("先收到 notifications/progress 与 notifications/tools/list_changed 时路由到 onNotification 后继续等待目标响应", async () => {
    const { transport } = createTransport([
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 40, total: 100 } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }),
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "done" }] } }),
    ])
    const ctorNotes: string[] = []
    const subscribedNotes: Array<{ method: string; params?: unknown }> = []
    const client = new JsonRpcClient(transport, {
      onNotification: (n) => {
        ctorNotes.push(n.method)
      },
    })
    const unsubscribe = client.onNotification((n) => {
      subscribedNotes.push({ method: n.method, params: n.params })
    })

    const res = await client.call("tools/call", { name: "query" })
    expect(res).toEqual({ content: [{ type: "text", text: "done" }] })
    expect(ctorNotes).toEqual(["notifications/progress", "notifications/tools/list_changed"])
    expect(subscribedNotes).toEqual([
      { method: "notifications/progress", params: { progress: 40, total: 100 } },
      { method: "notifications/tools/list_changed", params: undefined },
    ])

    unsubscribe()
  })

  it("持续收到无关消息直到总 deadline 到期时抛出超时错误", async () => {
    const nowSpy = vi.spyOn(Date, "now")
    let fakeNow = 1000
    nowSpy.mockImplementation(() => fakeNow)
    try {
      const transport: StdioTransport = {
        send: vi.fn(async () => {}),
        receive: vi.fn(async () => {
          fakeNow += 30
          return JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })
        }),
        close: vi.fn(async () => {}),
      }
      const client = new JsonRpcClient(transport)
      await expect(client.call("tools/call", undefined, 50)).rejects.toThrow("MCP 调用超时：tools/call")
    } finally {
      nowSpy.mockRestore()
    }
  })

  it("error 回包无 message 时使用默认失败文案", async () => {
    const { transport } = createTransport([
      JSON.stringify({ jsonrpc: "2.0", id: 1, error: {} }),
    ])
    const client = new JsonRpcClient(transport)

    await expect(client.call("tools/call")).rejects.toThrow("MCP 调用失败：tools/call")
  })

  it("无 params 调用省略 params 字段", async () => {
    const { transport, sent } = createTransport([
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }),
    ])
    const client = new JsonRpcClient(transport)

    await client.call("ping")

    expect(JSON.parse(sent[0])).toEqual({ jsonrpc: "2.0", id: 1, method: "ping" })
  })

  it("notify 无 params 时只发送 method", async () => {
    const { transport, sent } = createTransport([])
    const client = new JsonRpcClient(transport)

    await client.notify("session/started")

    expect(JSON.parse(sent[0])).toEqual({ jsonrpc: "2.0", method: "session/started" })
  })

  it("notify 有 params 时携带 params", async () => {
    const { transport, sent } = createTransport([])
    const client = new JsonRpcClient(transport)

    await client.notify("progress", { percent: 50 })

    expect(JSON.parse(sent[0])).toEqual({ jsonrpc: "2.0", method: "progress", params: { percent: 50 } })
  })

  it("close 转调底层传输关闭", async () => {
    const { transport } = createTransport([])
    const client = new JsonRpcClient(transport)

    await client.close()

    expect(transport.close).toHaveBeenCalledTimes(1)
  })

  it("默认超时为 90_000ms，并区分 JsonRpcTransportError 与 JsonRpcServerError", async () => {
    expect(DEFAULT_JSON_RPC_TIMEOUT_MS).toBe(90_000)

    const { transport: timeoutTransport } = createTransport([])
    const timeoutClient = new JsonRpcClient(timeoutTransport)
    await expect(timeoutClient.call("ping")).rejects.toBeInstanceOf(JsonRpcTransportError)
    expect(timeoutTransport.receive).toHaveBeenCalledWith(90_000)

    const { transport: errTransport } = createTransport([
      JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "bad param" } }),
    ])
    const errClient = new JsonRpcClient(errTransport)
    await expect(errClient.call("tools/call")).rejects.toBeInstanceOf(JsonRpcServerError)
  })

  it("同一客户端并发 call 严格串行排队且异常不阻塞后续请求", async () => {
    const events: string[] = []
    let releaseFirst: (() => void) | undefined
    const transport: StdioTransport = {
      send: vi.fn(async (data: string) => {
        const parsed = JSON.parse(data) as { id: number; method: string }
        events.push(`send:${parsed.id}:${parsed.method}`)
      }),
      receive: vi.fn(async () => {
        const callIndex = (transport.receive as ReturnType<typeof vi.fn>).mock.calls.length
        events.push(`recv-start:${callIndex}`)
        if (callIndex === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
          return JSON.stringify({ jsonrpc: "2.0", id: 1, result: "first" })
        }
        return JSON.stringify({ jsonrpc: "2.0", id: 2, result: "second" })
      }),
      close: vi.fn(async () => {}),
    }

    const client = new JsonRpcClient(transport)
    const firstPromise = client.call("slow")
    const secondPromise = client.call("fast")

    await Promise.resolve()
    await Promise.resolve()
    // 第二个请求在第一个结束前不得提前 send
    expect(events).toEqual(["send:1:slow", "recv-start:1"])

    releaseFirst?.()
    await expect(Promise.all([firstPromise, secondPromise])).resolves.toEqual(["first", "second"])
    expect(events).toEqual(["send:1:slow", "recv-start:1", "send:2:fast", "recv-start:2"])

    // 显式触发首个 queued call 失败时，第二个 queued call 仍按序执行并正常 resolve
    const failEvents: string[] = []
    const errTransport: StdioTransport = {
      send: vi.fn(async (data: string) => {
        const parsed = JSON.parse(data) as { id: number; method: string }
        failEvents.push(`send:${parsed.id}:${parsed.method}`)
      }),
      receive: vi.fn(async () => {
        const idx = (errTransport.receive as ReturnType<typeof vi.fn>).mock.calls.length
        failEvents.push(`recv:${idx}`)
        if (idx === 1) {
          return JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "boom" } })
        }
        return JSON.stringify({ jsonrpc: "2.0", id: 2, result: "recovered" })
      }),
      close: vi.fn(async () => {}),
    }
    const recoveryClient = new JsonRpcClient(errTransport)
    const p1 = recoveryClient.call("fail_first")
    const p2 = recoveryClient.call("ok_second")
    await expect(p1).rejects.toBeInstanceOf(JsonRpcServerError)
    await expect(p2).resolves.toBe("recovered")
    expect(failEvents).toEqual(["send:1:fail_first", "recv:1", "send:2:ok_second", "recv:2"])
  })

  it("call 与 notify 在传输层抛错时透传或包装为 JsonRpcTransportError", async () => {
    const sendTransportErr: StdioTransport = {
      send: vi.fn(async () => {
        throw new JsonRpcTransportError("send transport boom")
      }),
      receive: vi.fn(async () => null),
      close: vi.fn(async () => {}),
    }
    await expect(new JsonRpcClient(sendTransportErr).call("ping")).rejects.toThrow("send transport boom")

    const sendPlainErr: StdioTransport = {
      send: vi.fn(async () => {
        throw new Error("send plain boom")
      }),
      receive: vi.fn(async () => null),
      close: vi.fn(async () => {}),
    }
    await expect(new JsonRpcClient(sendPlainErr).call("ping")).rejects.toThrow("send plain boom")

    const recvTransportErr: StdioTransport = {
      send: vi.fn(async () => {}),
      receive: vi.fn(async () => {
        throw new JsonRpcTransportError("recv transport boom")
      }),
      close: vi.fn(async () => {}),
    }
    await expect(new JsonRpcClient(recvTransportErr).call("ping")).rejects.toThrow("recv transport boom")

    const recvPlainErr: StdioTransport = {
      send: vi.fn(async () => {}),
      receive: vi.fn(async () => {
        throw new Error("recv plain boom")
      }),
      close: vi.fn(async () => {}),
    }
    await expect(new JsonRpcClient(recvPlainErr).call("ping")).rejects.toThrow("recv plain boom")

    const notifyTransportErr: StdioTransport = {
      send: vi.fn(async () => {
        throw new JsonRpcTransportError("notify transport boom")
      }),
      receive: vi.fn(async () => null),
      close: vi.fn(async () => {}),
    }
    await expect(new JsonRpcClient(notifyTransportErr).notify("ping")).rejects.toThrow("notify transport boom")

    const notifyPlainErr: StdioTransport = {
      send: vi.fn(async () => {
        throw new Error("notify plain boom")
      }),
      receive: vi.fn(async () => null),
      close: vi.fn(async () => {}),
    }
    await expect(new JsonRpcClient(notifyPlainErr).notify("ping")).rejects.toThrow("notify plain boom")
  })

  it("W5-2: pre-aborted AbortSignal 在发送前直接抛 AbortError；在途中断后不阻塞后续队列请求", async () => {
    const { transport } = createTransport([
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: "after-abort" }),
    ])
    const client = new JsonRpcClient(transport)
    const preAborted = new AbortController()
    preAborted.abort()

    await expect(client.call("pre_abort", undefined, 1000, preAborted.signal)).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(transport.send).not.toHaveBeenCalled()

    let releasePending!: (val: string | null) => void
    let callCount = 0
    const inflightTransport: StdioTransport = {
      send: vi.fn(async () => {}),
      receive: vi.fn(async () => {
        callCount += 1
        if (callCount === 1) {
          return await new Promise<string | null>((resolve) => {
            releasePending = resolve
          })
        }
        return JSON.stringify({ jsonrpc: "2.0", id: 2, result: "ok-after" })
      }),
      close: vi.fn(async () => {}),
    }
    const inflightClient = new JsonRpcClient(inflightTransport)
    const inflightController = new AbortController()
    const first = inflightClient.call("slow_op", undefined, 5000, inflightController.signal)
    await Promise.resolve()
    await Promise.resolve()
    inflightController.abort()

    await expect(first).rejects.toMatchObject({ name: "AbortError" })
    releasePending(null)

    await expect(inflightClient.call("next_op", undefined, 5000)).resolves.toBe("ok-after")
  })

  it("在途请求触发 AbortSignal 时调用 transport.cancelRead 且不关闭 transport", async () => {
    let releaseRead!: (v: string | null) => void
    const cancelRead = vi.fn().mockResolvedValue(true)
    const close = vi.fn().mockResolvedValue(undefined)
    const transport: StdioTransport = {
      send: vi.fn().mockResolvedValue(undefined),
      receive: vi.fn().mockImplementation(
        () =>
          new Promise<string | null>((resolve) => {
            releaseRead = resolve
          }),
      ),
      cancelRead,
      close,
    }
    const client = new JsonRpcClient(transport)
    const controller = new AbortController()
    const pending = client.call("slow_call", {}, 5000, controller.signal)
    await Promise.resolve()
    await Promise.resolve()
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(cancelRead).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
    releaseRead(null)
  })

  it("Contract D: transport.request 存在时并发 call 绕过 runExclusive 实现 N 路管线化与乱序返回", async () => {
    const started: string[] = []
    const resolvers = new Map<string, (value: string) => void>()
    const requestFn = vi.fn(
      (requestId: string, _data: string) =>
        new Promise<string>((resolve) => {
          started.push(requestId)
          resolvers.set(requestId, resolve)
        }),
    )
    const transport: StdioTransport = {
      send: vi.fn(async () => {}),
      receive: vi.fn(async () => null),
      request: requestFn,
      close: vi.fn(async () => {}),
    }

    const client = new JsonRpcClient(transport)
    const p1 = client.call("slow_tool", { n: 1 }, 5000)
    const p2 = client.call("fast_tool", { n: 2 }, 5000)

    await Promise.resolve()
    // 两个请求同时进入 transport.request（未被 runExclusive 串行阻塞）
    expect(started).toEqual(["1", "2"])
    expect(transport.send).not.toHaveBeenCalled()

    // 乱序返回：id=2 先于 id=1 完成
    resolvers.get("2")?.(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { order: "second-first" } }))
    resolvers.get("1")?.(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { order: "first-second" } }))

    await expect(Promise.all([p1, p2])).resolves.toEqual([
      { order: "first-second" },
      { order: "second-first" },
    ])

    // 保留 JsonRpcServerError 与 JsonRpcTransportError 语义区分
    requestFn.mockResolvedValueOnce(
      JSON.stringify({ jsonrpc: "2.0", id: 3, error: { code: -32602, message: "bad arg" } }),
    )
    await expect(client.call("err_server")).rejects.toBeInstanceOf(JsonRpcServerError)

    requestFn.mockRejectedValueOnce(new Error("pipe broken"))
    await expect(client.call("err_transport")).rejects.toBeInstanceOf(JsonRpcTransportError)
  })

  it("DISC-004: serial call ignores server-initiated request with colliding id=1 and strict-checks id type", async () => {
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {})
    try {
      const { transport } = createTransport([
        // Server-initiated JSON-RPC request whose id (1) collides with client's first call id (1)
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "roots/list", params: { scope: "workspace" } }),
        // String id "1" must not match numeric id 1
        JSON.stringify({ jsonrpc: "2.0", id: "1", result: { wrongType: true } }),
        // Real response for client's id=1
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: ["ok"] } }),
      ])
      const serverMessages: Array<{ method: string; params?: unknown; id?: string | number | null }> = []
      const client = new JsonRpcClient(transport, {
        onNotification: (msg) => serverMessages.push(msg),
      })

      await expect(client.call("tools/list")).resolves.toEqual({ tools: ["ok"] })
      expect(serverMessages).toEqual([
        { method: "roots/list", params: { scope: "workspace" }, id: 1 },
      ])
      expect(transport.receive).toHaveBeenCalledTimes(3)
      expect(debugSpy).toHaveBeenCalledTimes(1)
    } finally {
      debugSpy.mockRestore()
    }
  })

  it("DISC-004: serial call rejects malformed frame with matching id lacking result/error or carrying method", async () => {
    const { transport: noOutcomeTransport } = createTransport([
      JSON.stringify({ jsonrpc: "2.0", id: 1 }),
    ])
    await expect(new JsonRpcClient(noOutcomeTransport).call("tools/list")).rejects.toBeInstanceOf(
      JsonRpcTransportError,
    )

    const { transport: hybridTransport } = createTransport([
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "roots/list", result: { bogus: true } }),
    ])
    await expect(new JsonRpcClient(hybridTransport).call("tools/list")).rejects.toBeInstanceOf(
      JsonRpcTransportError,
    )
  })

  it("DISC-004: callPipelined rejects server-initiated request with colliding id=1, string id mismatch, and malformed frames", async () => {
    const serverMessages: Array<{ method: string; params?: unknown; id?: string | number | null }> = []
    const requestFn = vi.fn()
    const transport: StdioTransport = {
      send: vi.fn(async () => {}),
      receive: vi.fn(async () => null),
      request: requestFn,
      close: vi.fn(async () => {}),
    }
    const client = new JsonRpcClient(transport, {
      onNotification: (msg) => serverMessages.push(msg),
    })

    // 1. Server-initiated request colliding with id=1 must NOT resolve as undefined
    requestFn.mockResolvedValueOnce(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sampling/createMessage", params: { maxTokens: 10 } }),
    )
    await expect(client.call("tools/list")).rejects.toBeInstanceOf(JsonRpcTransportError)
    expect(serverMessages).toEqual([
      { method: "sampling/createMessage", params: { maxTokens: 10 }, id: 1 },
    ])

    // 2. String id "2" must not collide with numeric id 2
    requestFn.mockResolvedValueOnce(
      JSON.stringify({ jsonrpc: "2.0", id: "2", result: { ok: true } }),
    )
    await expect(client.call("tools/call")).rejects.toBeInstanceOf(JsonRpcTransportError)

    // 3. Frame with matching id=3 but missing both result and error
    requestFn.mockResolvedValueOnce(JSON.stringify({ jsonrpc: "2.0", id: 3 }))
    await expect(client.call("tools/call")).rejects.toBeInstanceOf(JsonRpcTransportError)

    // 4. Hybrid frame with matching id=4 containing both method and result
    requestFn.mockResolvedValueOnce(
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "roots/list", result: { ok: true } }),
    )
    await expect(client.call("tools/call")).rejects.toBeInstanceOf(JsonRpcTransportError)
  })

  it("Wave 8C-1: supports JSON-RPC 2.0 batch response arrays with embedded notifications", async () => {
    const notifications: Array<{ method: string; params?: unknown; id?: string | number | null }> = []
    const requestFn = vi.fn().mockResolvedValueOnce(
      JSON.stringify([
        { jsonrpc: "2.0", method: "notifications/tools/list_changed" },
        { jsonrpc: "2.0", id: 1, result: { batched: true } },
      ]),
    )
    const transport: StdioTransport = {
      send: vi.fn(async () => {}),
      receive: vi.fn(async () => null),
      request: requestFn,
      close: vi.fn(async () => {}),
    }
    const client = new JsonRpcClient(transport, {
      onNotification: (msg) => notifications.push(msg),
    })
    const res = await client.call("tools/list")
    expect(res).toEqual({ batched: true })
    expect(notifications).toEqual([{ method: "notifications/tools/list_changed", params: undefined }])
  })

  it("covers pipelined/serial batch edge cases, empty/malformed frames, and abort/timeout errors", async () => {
    const notifications: Array<{ method: string; params?: unknown; id?: string | number | null }> = []
    const requestFn = vi.fn()
    const pipelinedTransport: StdioTransport = {
      send: vi.fn(async () => {}),
      receive: vi.fn(async () => null),
      request: requestFn,
      close: vi.fn(async () => {}),
    }
    const client = new JsonRpcClient(pipelinedTransport, {
      onNotification: (msg) => notifications.push(msg),
    })

    // Empty batch array
    requestFn.mockResolvedValueOnce("[]")
    await expect(client.call("tools/list")).rejects.toBeInstanceOf(JsonRpcTransportError)

    // Batch containing only server notification (no matching id)
    requestFn.mockResolvedValueOnce(JSON.stringify([null, { jsonrpc: "2.0", method: "notifications/ping", params: { n: 1 } }]))
    await expect(client.call("tools/list")).rejects.toBeInstanceOf(JsonRpcTransportError)

    // Batch containing unmatched response id
    requestFn.mockResolvedValueOnce(JSON.stringify([{ jsonrpc: "2.0", id: 999, result: {} }]))
    await expect(client.call("tools/list")).rejects.toBeInstanceOf(JsonRpcTransportError)

    // Empty string response -> timeout error
    requestFn.mockResolvedValueOnce("")
    await expect(client.call("tools/list")).rejects.toBeInstanceOf(JsonRpcTransportError)

    // Non-object JSON scalar -> parse error
    requestFn.mockResolvedValueOnce("123")
    await expect(client.call("tools/list")).rejects.toBeInstanceOf(JsonRpcTransportError)

    // Pipelined abort via AbortError
    const abortErr = new Error("aborted")
    abortErr.name = "AbortError"
    requestFn.mockRejectedValueOnce(abortErr)
    await expect(client.call("tools/list")).rejects.toMatchObject({ name: "AbortError" })

    // Pipelined JsonRpcTransportError passthrough
    requestFn.mockRejectedValueOnce(new JsonRpcTransportError("passthrough"))
    await expect(client.call("tools/list")).rejects.toThrow("passthrough")

    // Serial batch response: first batch has only notification (continues), second batch has matching id=1
    const { transport: serialBatch } = createTransport([
      JSON.stringify([{ jsonrpc: "2.0", method: "notifications/batch_only" }]),
      JSON.stringify([{ jsonrpc: "2.0", id: 1, result: { serialBatch: true } }]),
    ])
    const serialClient = new JsonRpcClient(serialBatch, {
      onNotification: (msg) => notifications.push(msg),
    })
    await expect(serialClient.call("tools/list")).resolves.toEqual({ serialBatch: true })

    // Serial non-object JSON payload -> parse error
    const { transport: badJson } = createTransport(["42"])
    await expect(new JsonRpcClient(badJson).call("tools/list")).rejects.toBeInstanceOf(JsonRpcTransportError)

    // cancelRead rejection during abort logs warning without breaking AbortError
    let release!: (v: string | null) => void
    const abortTransport: StdioTransport = {
      send: vi.fn(async () => {}),
      receive: vi.fn(() => new Promise<string | null>((r) => { release = r })),
      cancelRead: vi.fn().mockRejectedValue(new Error("cancel failed")),
      close: vi.fn(async () => {}),
    }
    const ac = new AbortController()
    const p = new JsonRpcClient(abortTransport).call("slow", undefined, 5000, ac.signal)
    await Promise.resolve()
    await Promise.resolve()
    ac.abort()
    await expect(p).rejects.toMatchObject({ name: "AbortError" })
    release(null)
  })
})
