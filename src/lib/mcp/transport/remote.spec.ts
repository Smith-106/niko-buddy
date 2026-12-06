import { beforeEach, describe, expect, it, vi } from "vitest"
import { TauriRemoteMcpTransport } from "./remote"

const remoteMocks = vi.hoisted(() => ({
  connectRemote: vi.fn(),
  requestRemote: vi.fn(),
  closeRemote: vi.fn(),
}))

vi.mock("../remote-transport", () => remoteMocks)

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
})
