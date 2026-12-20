import { beforeEach, describe, expect, it, vi } from "vitest"

const invokeMock = vi.hoisted(() => vi.fn())

vi.mock("@/lib/tauri-ipc-contracts.generated", () => ({
  invokeTyped: invokeMock,
}))

import {
  getTransportMode,
  requestRemote,
  setServerTransportOverride,
} from "./remote-transport"

describe("remote-transport extra branch coverage", () => {
  beforeEach(() => {
    invokeMock.mockReset()
  })

  it("normalizes unknown transport mode and sparse server override entries", async () => {
    invokeMock.mockResolvedValueOnce({
      transport: "unknown-proto",
      allow_http: false,
      servers: {
        empty: {},
        badMode: { transport: "grpc" },
      },
    })

    const cfg = await getTransportMode("/proj")
    expect(cfg.transport).toBe("stdio")
    expect(cfg.servers?.empty).toEqual({})
    expect(cfg.servers?.badMode).toEqual({})
  })

  it("handles setServerTransportOverride with empty object and requestRemote with explicit timeoutMs", async () => {
    invokeMock.mockResolvedValueOnce({
      transport: "stdio",
      allow_http: false,
    })
    await setServerTransportOverride("/proj", "srv-1", {})
    expect(invokeMock).toHaveBeenLastCalledWith("mcp_transport_set_server_override", {
      projectPath: "/proj",
      serverId: "srv-1",
      overrideCfg: {},
    })

    invokeMock.mockResolvedValueOnce({
      server_id: "srv-1",
      transport: "http",
      body: "ok",
      audit_pending: true,
      origin: "https://example.com",
    })
    const res = await requestRemote("/proj", "srv-1", "{}", 4500)
    expect(res.body).toBe("ok")
    expect(invokeMock).toHaveBeenLastCalledWith("mcp_remote_request", {
      projectPath: "/proj",
      serverId: "srv-1",
      payload: "{}",
      timeoutMs: 4500,
    })
  })
})
