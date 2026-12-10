import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { registerNovelHostPorts, resetNovelHostPortsForTest } from "@/lib/novel/host-port"
import type { StateRequestPayload } from "./state-bridge-types"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  handleStateRequest: vi.fn(),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}))

vi.mock("@tauri-apps/api/event", () => ({
  listen: mocks.listen,
}))

vi.mock("./state-bridge", () => ({
  handleStateRequest: mocks.handleStateRequest,
}))

import { installStateBridge } from "./state-bridge-bootstrap"

describe("state-bridge-bootstrap", () => {
  let listener: ((event: { payload: StateRequestPayload }) => Promise<void>) | null = null

  beforeEach(() => {
    vi.clearAllMocks()
    listener = null
    mocks.invoke.mockResolvedValue(undefined)
    mocks.listen.mockImplementation(async (_eventName, cb) => {
      listener = cb
      return () => {}
    })
  })

  afterEach(() => {
    resetNovelHostPortsForTest()
  })

  it("TC-013: op=project 走零重依赖快路径且不加载 state-bridge", async () => {
    registerNovelHostPorts({
      wikiStore: {
        getState: () => ({ project: { path: "D:/BookOne" } }),
        setState: vi.fn(),
      } as never,
    })

    await installStateBridge()
    expect(listener).not.toBeNull()

    await listener!({ payload: { id: "req-proj", op: "project" } })

    expect(mocks.handleStateRequest).not.toHaveBeenCalled()
    expect(mocks.invoke).toHaveBeenCalledWith("mcp_state_respond", {
      id: "req-proj",
      ok: true,
      value: { projectPath: "D:/BookOne" },
      error: null,
    })
  })

  it("Contract C: bootstrap 在动态导入前即拦截项目漂移并回传 __MCP_BRIDGE_PROJECT_DRIFT__", async () => {
    registerNovelHostPorts({
      wikiStore: {
        getState: () => ({ project: { path: "D:/BookCurrent" } }),
        setState: vi.fn(),
      } as never,
    })

    await installStateBridge()
    await listener!({
      payload: {
        id: "req-drift",
        op: "chapter-list",
        expectedProjectPath: "D:/BookOld",
      },
    })

    expect(mocks.handleStateRequest).not.toHaveBeenCalled()
    expect(mocks.invoke).toHaveBeenCalledWith("mcp_state_respond", {
      id: "req-drift",
      ok: false,
      value: null,
      error: "__MCP_BRIDGE_PROJECT_DRIFT__:D:/BookCurrent",
    })
  })

  it("非快路径请求且项目匹配时按需委派给 state-bridge.handleStateRequest", async () => {
    registerNovelHostPorts({
      wikiStore: {
        getState: () => ({ project: { path: "D:/BookCurrent" } }),
        setState: vi.fn(),
      } as never,
    })
    mocks.handleStateRequest.mockResolvedValueOnce({ ok: true, value: { chapters: [] } })

    await installStateBridge()
    await listener!({
      payload: {
        id: "req-ok",
        op: "chapter-list",
        expectedProjectPath: "D:/BookCurrent",
      },
    })

    expect(mocks.handleStateRequest).toHaveBeenCalledTimes(1)
    expect(mocks.invoke).toHaveBeenCalledWith("mcp_state_respond", {
      id: "req-ok",
      ok: true,
      value: { chapters: [] },
      error: null,
    })
  })
})
