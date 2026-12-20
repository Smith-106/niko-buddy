import { describe, expect, it, vi } from "vitest"
import { JsonRpcClient, type JsonRpcNotification, type StdioTransport } from "./json-rpc"

describe("JsonRpcClient transport notification & abort branches", () => {
  it("handles non-JSON, malformed JSON, primitive, and batch array transport notification lines", () => {
    let listener: ((line: string) => void) | null = null
    const transport: StdioTransport = {
      send: vi.fn(async () => {}),
      receive: vi.fn(async () => null),
      close: vi.fn(async () => {}),
      onNotification: vi.fn((cb) => {
        listener = cb
        return () => {
          listener = null
        }
      }),
    }
    const received: JsonRpcNotification[] = []
    const client = new JsonRpcClient(transport, {
      onNotification: (n) => received.push(n),
    })

    expect(listener).not.toBeNull()
    listener!("plain log line")
    listener!("{broken json")
    listener!("[1, null, \"str\", {\"method\":\"resp\",\"result\":{}}, {\"method\":\"notify/one\",\"params\":{\"a\":1},\"id\":\"r1\"}]")
    listener!(JSON.stringify({ jsonrpc: "2.0", method: "notify/two" }))

    expect(received).toEqual([
      { method: "notify/one", params: { a: 1 }, id: "r1" },
      { method: "notify/two" },
    ])
    void client.close()
  })

  it("aborts cleanly on second loop iteration after receiving a notification frame", async () => {
    const controller = new AbortController()
    let calls = 0
    const transport: StdioTransport = {
      send: vi.fn(async () => {}),
      receive: vi.fn(async () => {
        calls += 1
        if (calls === 1) {
          controller.abort()
          return JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { p: 1 } })
        }
        return JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } })
      }),
      close: vi.fn(async () => {}),
    }
    const client = new JsonRpcClient(transport)
    await expect(client.call("tools/list", undefined, 5000, controller.signal)).rejects.toThrow()
  })
})
