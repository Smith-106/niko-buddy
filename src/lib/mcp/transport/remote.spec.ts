import { beforeEach, describe, expect, it, vi } from "vitest"
import { TauriRemoteMcpTransport } from "./remote"

const remoteMocks = vi.hoisted(() => ({
  connectRemote: vi.fn(),
  requestRemote: vi.fn(),
  closeRemote: vi.fn(),
  listen: vi.fn(),
}))

vi.mock("../remote-transport", () => ({
  connectRemote: remoteMocks.connectRemote,
  requestRemote: remoteMocks.requestRemote,
  closeRemote: remoteMocks.closeRemote,
}))

vi.mock("@tauri-apps/api/event", () => ({
  listen: remoteMocks.listen,
}))

describe("TauriRemoteMcpTransport", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    remoteMocks.connectRemote.mockResolvedValue({
      server_id: "srv-http",
      transport: "http",
      endpoint: "https://mcp.example.com/rpc",
      credential_present: false,
      opt_in: true,
    })
    remoteMocks.closeRemote.mockResolvedValue(true)
  })

  it("仅将带 id 的 JSON-RPC 请求响应入队，通知（无 id）响应不污染下一条 receive", async () => {
    remoteMocks.requestRemote
      .mockResolvedValueOnce({
        server_id: "srv-http",
        transport: "http",
        body: '{"jsonrpc":"2.0","id":1,"result":{"capabilities":{}}}',
        audit_pending: true,
        origin: "https://origin.example.com/mcp",
      })
      .mockResolvedValueOnce({
        server_id: "srv-http",
        transport: "http",
        body: "",
        audit_pending: true,
        origin: "https://origin.example.com/mcp",
      })
      .mockResolvedValueOnce({
        server_id: "srv-http",
        transport: "http",
        body: '{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}',
        audit_pending: true,
        origin: "https://origin.example.com/mcp",
      })

    const transport = new TauriRemoteMcpTransport({
      projectPath: "D:/Book",
      serverId: "srv-http",
      transport: "http",
      endpoint: "https://mcp.example.com/rpc",
    })

    await transport.send('{"jsonrpc":"2.0","id":1,"method":"initialize"}')
    expect(remoteMocks.connectRemote).toHaveBeenCalledWith("D:/Book", "srv-http", {
      transport: "http",
      endpoint: "https://mcp.example.com/rpc",
    })
    expect(await transport.receive(1000)).toBe('{"jsonrpc":"2.0","id":1,"result":{"capabilities":{}}}')

    // 通知（notifications/initialized）无 id：发送成功但不入队空 body
    await transport.send('{"jsonrpc":"2.0","method":"notifications/initialized"}')
    await transport.send('{"jsonrpc":"2.0","id":2,"method":"tools/list"}')
    expect(await transport.receive(1000)).toBe('{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}')
    expect(transport.getLastOrigin()).toBe("https://origin.example.com/mcp")

    await transport.close()
    await transport.close()
    expect(remoteMocks.closeRemote).toHaveBeenCalledTimes(1)
    expect(remoteMocks.closeRemote).toHaveBeenCalledWith("srv-http", "D:/Book")
  })

  it("connectRemote 进行中调用 close() 时等待落定后自动 closeRemote 并拒绝挂起请求", async () => {
    let resolveConnect!: (v: unknown) => void
    remoteMocks.connectRemote.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveConnect = resolve
        }),
    )
    const transport = new TauriRemoteMcpTransport({
      projectPath: "D:/Book",
      serverId: "srv-sse",
      transport: "sse",
    })

    const sendPromise = transport.send('{"jsonrpc":"2.0","id":1,"method":"initialize"}')
    await vi.waitFor(() => expect(resolveConnect).toBeTypeOf("function"))
    expect(remoteMocks.connectRemote).toHaveBeenCalledWith("D:/Book", "srv-sse", {
      transport: "sse",
    })

    const closePromise = transport.close()
    resolveConnect({
      server_id: "srv-sse",
      transport: "sse",
      endpoint: "https://sse.example.com",
      credential_present: false,
      opt_in: true,
    })

    await expect(sendPromise).rejects.toThrow("已关闭")
    await closePromise
    expect(remoteMocks.closeRemote).toHaveBeenCalledTimes(1)
    expect(remoteMocks.closeRemote).toHaveBeenCalledWith("srv-sse", "D:/Book")
  })

  it("receive 超时返回 null 且在 close 时唤醒并清理计时器", async () => {
    const transport = new TauriRemoteMcpTransport({
      projectPath: "D:/Book",
      serverId: "srv-timeout",
      transport: "http",
    })
    await expect(transport.receive(10)).resolves.toBeNull()

    const pending = transport.receive(10_000)
    await transport.close()
    await expect(pending).rejects.toThrow("已关闭")
  })

  it("HTTP 202 空 ack 响应不污染 receive 队列", async () => {
    remoteMocks.requestRemote.mockResolvedValueOnce({
      server_id: "srv-ack",
      transport: "http",
      body: "   ",
      audit_pending: true,
      origin: "https://origin.example.com/mcp",
    })
    const transport = new TauriRemoteMcpTransport({
      projectPath: "D:/Book",
      serverId: "srv-ack",
      transport: "http",
    })
    await transport.send('{"jsonrpc":"2.0","id":7,"method":"ping"}')
    await expect(transport.receive(10)).resolves.toBeNull()
  })

  it("覆盖非法 JSON 报文、并发 receive 立即唤醒、建连失败重置重试、关闭后拒绝及清理异常降级", async () => {
    // 1) connectRemote 首次失败后清空 connectPromise，二次 send 可重试成功
    remoteMocks.connectRemote.mockRejectedValueOnce(new Error("connect refused"))
    const transport = new TauriRemoteMcpTransport({
      projectPath: "D:/Book",
      serverId: "srv-edge",
      transport: "http",
    })
    await expect(transport.send('{"jsonrpc":"2.0","id":1}')).rejects.toThrow("connect refused")

    // 2) receive 先挂起等待，随后 send 到达立即唤醒 waiter 并清理 timer
    remoteMocks.requestRemote
      .mockResolvedValueOnce({
        server_id: "srv-edge",
        transport: "http",
        body: '{"jsonrpc":"2.0","id":2,"result":"ok"}',
        audit_pending: false,
        origin: "https://edge.example.com",
      })
      .mockResolvedValueOnce({
        server_id: "srv-edge",
        transport: "http",
        body: '{"ignored":true}',
        audit_pending: false,
        origin: "",
      })
    const waiting = transport.receive(5_000)
    await transport.send('{"jsonrpc":"2.0","id":2,"method":"ping"}')
    await expect(waiting).resolves.toBe('{"jsonrpc":"2.0","id":2,"result":"ok"}')

    // 3) 非法 JSON payload 触发 hasJsonRpcId catch 降级（不入队）
    await transport.send("{not-valid-json")
    await expect(transport.receive(10)).resolves.toBeNull()

    // 4) requestRemote 进行中触发 close() 拒绝写回，且关闭后 send/receive 均抛错
    let resolveReq!: (v: unknown) => void
    remoteMocks.requestRemote.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReq = resolve
        }),
    )
    const inflightSend = transport.send('{"jsonrpc":"2.0","id":3}')
    await vi.waitFor(() => expect(resolveReq).toBeTypeOf("function"))
    const closeTask = transport.close()
    resolveReq({
      server_id: "srv-edge",
      transport: "http",
      body: '{"jsonrpc":"2.0","id":3,"result":1}',
      audit_pending: false,
      origin: "https://edge.example.com",
    })
    await expect(inflightSend).rejects.toThrow("已关闭")
    await closeTask
    await expect(transport.send('{"jsonrpc":"2.0","id":4}')).rejects.toThrow("已关闭")
    await expect(transport.receive()).rejects.toThrow("已关闭")

    // 5) connectRemote 进行中 close() 且 closeRemote 清理失败时记录日志并安全结束
    let resolveLateConnect!: (v: unknown) => void
    remoteMocks.connectRemote.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLateConnect = resolve
        }),
    )
    remoteMocks.closeRemote.mockRejectedValueOnce(new Error("cleanup failed"))
    const lateTransport = new TauriRemoteMcpTransport({
      projectPath: "D:/Book",
      serverId: "srv-late",
      transport: "http",
    })
    const lateSend = lateTransport.send('{"jsonrpc":"2.0","id":9}')
    await vi.waitFor(() => expect(resolveLateConnect).toBeTypeOf("function"))
    const lateClose = lateTransport.close()
    resolveLateConnect({
      server_id: "srv-late",
      transport: "http",
      endpoint: "",
      credential_present: false,
      opt_in: true,
    })
    await expect(lateSend).rejects.toThrow("已关闭")
    await expect(lateClose).resolves.toBeUndefined()
  })

  it("Contract D: request() 直返 requestRemote body 且不写入 receive 响应队列", async () => {
    remoteMocks.requestRemote.mockResolvedValueOnce({
      server_id: "srv-direct",
      transport: "http",
      body: '{"jsonrpc":"2.0","id":5,"result":{"fast":true}}',
      audit_pending: false,
      origin: "https://direct.example.com/mcp",
    })
    const transport = new TauriRemoteMcpTransport({
      projectPath: "D:/Book",
      serverId: "srv-direct",
      transport: "http",
    })

    const raw = await transport.request("5", '{"jsonrpc":"2.0","id":5,"method":"tools/call"}', 2500)
    expect(raw).toBe('{"jsonrpc":"2.0","id":5,"result":{"fast":true}}')
    expect(transport.getLastOrigin()).toBe("https://direct.example.com/mcp")
    expect(remoteMocks.requestRemote).toHaveBeenCalledWith(
      "D:/Book",
      "srv-direct",
      '{"jsonrpc":"2.0","id":5,"method":"tools/call"}',
      2500,
    )
    // 不经过 responseQueue，后续 receive 应为空超时
    await expect(transport.receive(10)).resolves.toBeNull()
  })

  it("covers remote notification event listener, serverId filtering, handler errors, close race, and unlisten errors", async () => {
    let eventCb: ((e: { payload: unknown }) => void) | undefined
    const unlistenThrow = vi.fn(() => {
      throw new Error("unlisten boom")
    })
    remoteMocks.listen.mockImplementationOnce(async (_evt: string, cb: (e: { payload: unknown }) => void) => {
      eventCb = cb
      return unlistenThrow
    })

    const transport = new TauriRemoteMcpTransport({
      projectPath: "D:/Book",
      serverId: "srv-notif",
      transport: "sse",
    })
    remoteMocks.requestRemote.mockResolvedValue({
      server_id: "srv-notif",
      transport: "sse",
      body: "",
      audit_pending: false,
      origin: "https://notif.example.com/mcp",
    })
    const seen: string[] = []
    const offOk = transport.onNotification((line) => seen.push(line))
    transport.onNotification(() => {
      throw new Error("handler boom")
    })
    await transport.send('{"jsonrpc":"2.0","method":"notifications/initialized"}')

    // Invalid payload / mismatched serverId ignored
    eventCb?.({ payload: null })
    eventCb?.({ payload: { serverId: "other-srv", line: '{"jsonrpc":"2.0","method":"x"}' } })
    // Matching serverId dispatches to handlers despite one throwing
    eventCb?.({ payload: { serverId: "srv-notif", line: '{"jsonrpc":"2.0","method":"notifications/ping"}' } })
    expect(seen).toEqual(['{"jsonrpc":"2.0","method":"notifications/ping"}'])
    offOk()

    // Close handles throwing unlisten cleanly
    await expect(transport.close()).resolves.toBeUndefined()
    expect(unlistenThrow).toHaveBeenCalledTimes(1)

    // Listen rejects gracefully
    remoteMocks.listen.mockRejectedValueOnce(new Error("event bus unavailable"))
    const failTransport = new TauriRemoteMcpTransport({
      projectPath: "D:/Book",
      serverId: "srv-listen-fail",
      transport: "http",
    })
    failTransport.onNotification(() => {})
    await failTransport.send('{"jsonrpc":"2.0","method":"notifications/initialized"}')
    await expect(failTransport.close()).resolves.toBeUndefined()

    // Close before listen resolves immediately invokes returned unlisten
    let resolveListen!: (fn: () => void) => void
    const lateUnlisten = vi.fn()
    remoteMocks.listen.mockImplementationOnce(
      () => new Promise<() => void>((r) => { resolveListen = r }),
    )
    const raceTransport = new TauriRemoteMcpTransport({
      projectPath: "D:/Book",
      serverId: "srv-race",
      transport: "http",
    })
    raceTransport.onNotification(() => {})
    const sendPromise = raceTransport.send('{"jsonrpc":"2.0","method":"notifications/initialized"}')
    await vi.waitFor(() => expect(resolveListen).toBeTypeOf("function"))
    const closePromise = raceTransport.close()
    resolveListen(lateUnlisten)
    await expect(sendPromise).rejects.toThrow("已关闭")
    await closePromise
    expect(lateUnlisten).toHaveBeenCalledTimes(1)
  })
})
