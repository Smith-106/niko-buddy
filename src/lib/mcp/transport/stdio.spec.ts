import { beforeEach, describe, expect, it, vi } from "vitest"
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { TauriStdioTransport } from "./stdio"
import { JsonRpcClient } from "./json-rpc"

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}))

const eventListeners = new Map<string, Set<(event: { payload: unknown }) => void>>()
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (eventName: string, handler: (event: { payload: unknown }) => void) => {
    let bucket = eventListeners.get(eventName)
    if (!bucket) {
      bucket = new Set()
      eventListeners.set(eventName, bucket)
    }
    bucket.add(handler)
    return () => {
      bucket?.delete(handler)
    }
  }),
}))

describe("TauriStdioTransport", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("start 调用 mcp_stdio_spawn", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(123)
    const transport = new TauriStdioTransport({ command: "node", args: ["server.js"] })

    await transport.start()

    expect(invoke).toHaveBeenCalledWith("mcp_stdio_spawn", {
      options: { command: "node", args: ["server.js"] },
    })
  })

  it("send 调用 mcp_stdio_write", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(123).mockResolvedValueOnce(undefined)
    const transport = new TauriStdioTransport({ command: "node" })

    await transport.send('{"jsonrpc":"2.0"}')

    expect(invoke).toHaveBeenCalledWith("mcp_stdio_write", {
      pid: 123,
      data: '{"jsonrpc":"2.0"}',
    })
  })

  it("receive 调用 mcp_stdio_read", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(123).mockResolvedValueOnce('{"ok":true}')
    const transport = new TauriStdioTransport({ command: "node" })

    await expect(transport.receive(1000)).resolves.toBe('{"ok":true}')
    expect(invoke).toHaveBeenCalledWith("mcp_stdio_read", {
      pid: 123,
      timeoutMs: 1000,
    })
  })

  it("close 调用 mcp_stdio_kill", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(123).mockResolvedValueOnce(undefined)
    const transport = new TauriStdioTransport({ command: "node" })

    await transport.start()
    await transport.close()

    expect(invoke).toHaveBeenCalledWith("mcp_stdio_kill", { pid: 123 })
  })
})

describe("TauriStdioTransport 生命周期幂等", () => {
  it("start 幂等：已启动后再次 start 直接返回缓存 pid，不重复 spawn", async () => {
    vi.mocked(invoke).mockReset()
    vi.mocked(invoke).mockResolvedValueOnce(456)
    const transport = new TauriStdioTransport({ command: "node" })

    expect(await transport.start()).toBe(456)
    expect(await transport.start()).toBe(456)
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(1)
  })

  it("未启动即 close → 空操作，不调用 kill", async () => {
    vi.mocked(invoke).mockReset()
    const transport = new TauriStdioTransport({ command: "node" })

    await expect(transport.close()).resolves.toBeUndefined()
    expect(vi.mocked(invoke)).not.toHaveBeenCalled()
  })
})

describe("TauriStdioTransport 登记制与至多一次重试", () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset()
  })

  it("首次 spawn 报 MCP_STDIO_NOT_REGISTERED 时调用 mcp_stdio_register 并重试 spawn 一次成功", async () => {
    vi.mocked(invoke)
      .mockRejectedValueOnce(new Error("MCP_STDIO_NOT_REGISTERED: unregistered"))
      .mockResolvedValueOnce({
        tuple_sha256: "abc123",
        command: "node",
        program: "/usr/bin/node",
        args: ["server.js"],
        cwd: null,
        env_keys: [],
        registered_at: "2026-12-02T00:00:00Z",
      })
      .mockResolvedValueOnce(789)

    const options = { command: "node", args: ["server.js"] }
    const transport = new TauriStdioTransport(options)

    await expect(transport.start()).resolves.toBe(789)
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(3)
    expect(vi.mocked(invoke)).toHaveBeenNthCalledWith(1, "mcp_stdio_spawn", { options })
    expect(vi.mocked(invoke)).toHaveBeenNthCalledWith(2, "mcp_stdio_register", { options })
    expect(vi.mocked(invoke)).toHaveBeenNthCalledWith(3, "mcp_stdio_spawn", { options })
  })

  it("重试 spawn 仍返回 MCP_STDIO_NOT_REGISTERED 时不再二次登记，并复位 startPromise", async () => {
    vi.mocked(invoke)
      .mockRejectedValueOnce("MCP_STDIO_NOT_REGISTERED: first")
      .mockResolvedValueOnce({ tuple_sha256: "abc123" })
      .mockRejectedValueOnce("MCP_STDIO_NOT_REGISTERED: still missing")
      .mockResolvedValueOnce(901)

    const options = { command: "node", args: ["server.js"] }
    const transport = new TauriStdioTransport(options)

    await expect(transport.start()).rejects.toBe("MCP_STDIO_NOT_REGISTERED: still missing")
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(3)

    // startPromise 复位后，再次调用 start 可以重新发起一次正常 spawn
    await expect(transport.start()).resolves.toBe(901)
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(4)
  })

  it("用户拒绝登记（MCP_STDIO_REGISTER_DECLINED）时直接失败不重试 spawn，并复位 startPromise", async () => {
    vi.mocked(invoke)
      .mockRejectedValueOnce(new Error("MCP_STDIO_NOT_REGISTERED: missing"))
      .mockRejectedValueOnce(new Error("MCP_STDIO_REGISTER_DECLINED: cancelled"))
      .mockResolvedValueOnce(555)

    const options = { command: "node" }
    const transport = new TauriStdioTransport(options)

    await expect(transport.start()).rejects.toThrow("MCP_STDIO_REGISTER_DECLINED")
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(2)

    await expect(transport.start()).resolves.toBe(555)
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(3)
  })

  it("非 MCP_STDIO_NOT_REGISTERED 错误不触发登记且复位 startPromise", async () => {
    vi.mocked(invoke)
      .mockRejectedValueOnce(new Error("GATE_DENIED: protected"))
      .mockResolvedValueOnce(666)

    const transport = new TauriStdioTransport({ command: "node" })

    await expect(transport.start()).rejects.toThrow("GATE_DENIED")
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(invoke)).not.toHaveBeenCalledWith("mcp_stdio_register", expect.anything())

    await expect(transport.start()).resolves.toBe(666)
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(2)
  })

  it("并发 start() 共享同一次登记与 spawn Promise", async () => {
    let resolveRegister!: (value: unknown) => void
    vi.mocked(invoke)
      .mockRejectedValueOnce(new Error("MCP_STDIO_NOT_REGISTERED: missing"))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRegister = resolve
          }),
      )
      .mockResolvedValueOnce(321)

    const transport = new TauriStdioTransport({ command: "node" })
    const p1 = transport.start()
    const p2 = transport.start()

    await vi.waitFor(() => {
      expect(resolveRegister).toBeTypeOf("function")
    })
    resolveRegister({ tuple_sha256: "abc123" })

    await expect(Promise.all([p1, p2])).resolves.toEqual([321, 321])
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(3)
  })

  it("spawn 进行中调用 close() 时等 PID 到位后立即 mcp_stdio_kill 且不重复 kill", async () => {
    vi.mocked(invoke).mockReset()
    let resolveSpawn!: (pid: number) => void
    vi.mocked(invoke)
      .mockImplementationOnce(
        () =>
          new Promise<number>((resolve) => {
            resolveSpawn = resolve
          }),
      )
      .mockResolvedValue(undefined)

    const transport = new TauriStdioTransport({ command: "node" })
    const startPromise = transport.start()
    await vi.waitFor(() => expect(resolveSpawn).toBeTypeOf("function"))

    const close1 = transport.close()
    const close2 = transport.close()
    resolveSpawn(9981)

    await expect(startPromise).rejects.toThrow("已关闭")
    await Promise.all([close1, close2])
    const killCalls = vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "mcp_stdio_kill")
    expect(killCalls).toEqual([["mcp_stdio_kill", { pid: 9981 }]])
    await expect(transport.start()).rejects.toThrow("已关闭")
  })

  it("存在在途 receive 时 close 与 cancelRead 会触发 mcp_stdio_cancel_read，空闲时跳过", async () => {
    const transport = new TauriStdioTransport({ command: "node" })
    let resolveRead!: (v: string | null) => void
    const invokeOrder: string[] = []
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      invokeOrder.push(String(cmd))
      if (cmd === "mcp_stdio_spawn") return 4242
      if (cmd === "mcp_stdio_read") {
        return await new Promise<string | null>((resolve) => {
          resolveRead = resolve
        })
      }
      if (cmd === "mcp_stdio_cancel_read") return true
      return undefined
    })

    await expect(transport.cancelRead()).resolves.toBe(false)
    const pendingRead = transport.receive(5000)
    await vi.waitFor(() => expect(invokeOrder).toContain("mcp_stdio_read"))
    await expect(transport.cancelRead()).resolves.toBe(true)
    const closing = transport.close()
    await Promise.resolve()
    resolveRead(null)
    await Promise.all([pendingRead, closing])

    const cancelIdx = invokeOrder.indexOf("mcp_stdio_cancel_read")
    const killIdx = invokeOrder.indexOf("mcp_stdio_kill")
    expect(cancelIdx).toBeGreaterThan(-1)
    expect(killIdx).toBeGreaterThan(cancelIdx)
  })

  it("Contract D: request() 调用 mcp_stdio_request 并在 signal.abort 时触发 mcp_stdio_cancel_request", async () => {
    vi.mocked(invoke).mockReset()
    let resolveReq!: (v: string) => void
    const calls: Array<[string, unknown]> = []
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      calls.push([String(cmd), args])
      if (cmd === "mcp_stdio_spawn") return 7788
      if (cmd === "mcp_stdio_request") {
        return await new Promise<string>((resolve) => {
          resolveReq = resolve
        })
      }
      if (cmd === "mcp_stdio_cancel_request") return true
      return undefined
    })

    const transport = new TauriStdioTransport({ command: "node", args: ["srv.js"] })

    // 1. 正常完成：调用 mcp_stdio_spawn + mcp_stdio_request 并返回响应
    const okPending = transport.request("41", '{"jsonrpc":"2.0","id":41,"method":"ping"}', 3000)
    await vi.waitFor(() => expect(resolveReq).toBeTypeOf("function"))
    resolveReq('{"jsonrpc":"2.0","id":41,"result":{"ok":true}}')
    await expect(okPending).resolves.toBe('{"jsonrpc":"2.0","id":41,"result":{"ok":true}}')

    // 2. 在途取消：signal.abort() 触发 mcp_stdio_cancel_request 并立即以 AbortError 拒绝
    const controller = new AbortController()
    const pending = transport.request("42", '{"jsonrpc":"2.0","id":42,"method":"ping"}', 3000, controller.signal)
    await vi.waitFor(() =>
      expect(calls).toContainEqual([
        "mcp_stdio_request",
        {
          pid: 7788,
          requestId: "42",
          data: '{"jsonrpc":"2.0","id":42,"method":"ping"}',
          timeoutMs: 3000,
        },
      ]),
    )

    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    await vi.waitFor(() =>
      expect(calls).toContainEqual(["mcp_stdio_cancel_request", { pid: 7788, requestId: "42" }]),
    )
    resolveReq('{"jsonrpc":"2.0","id":42,"result":{"late":true}}')
  })

  it("P1-6: callPipelined 模式下通过 mcp:stdio-notification 实时分发无 id 的 tools/list_changed 通知", async () => {
    vi.mocked(invoke).mockReset()
    vi.mocked(listen).mockClear()
    eventListeners.clear()
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "mcp_stdio_spawn") return 9001
      if (cmd === "mcp_stdio_request") return '{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}'
      if (cmd === "mcp_stdio_kill") return undefined
      return undefined
    })

    const received: Array<{ method: string; params?: unknown }> = []
    const transport = new TauriStdioTransport({ command: "node", args: ["mcp.js"] })
    const client = new JsonRpcClient(transport, {
      onNotification: (n) => received.push(n),
    })

    const res = await client.call("tools/list")
    expect(res).toEqual({ tools: [] })

    const listeners = eventListeners.get("mcp:stdio-notification")
    expect(listeners && listeners.size).toBeGreaterThan(0)
    // Emit notification for unrelated pid (ignored) and matching pid (dispatched)
    for (const cb of listeners!) {
      cb({
        payload: {
          pid: 1234,
          line: '{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}',
        },
      })
      cb({
        payload: {
          pid: 9001,
          line: '{"jsonrpc":"2.0","method":"notifications/tools/list_changed","params":{"reason":"reload"}}',
        },
      })
    }

    expect(received).toEqual([
      { method: "notifications/tools/list_changed", params: { reason: "reload" } },
    ])

    await client.close()
    expect(eventListeners.get("mcp:stdio-notification")?.size ?? 0).toBe(0)
  })
})
