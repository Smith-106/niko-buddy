import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { registerNovelHostPorts, resetNovelHostPortsForTest } from "@/lib/novel/host-port"
import { BRIDGE_UNLOADING_SIGNAL_ID, type StateRequestPayload } from "./state-bridge-types"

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

    listener!({ payload: { id: "req-proj", op: "project" } })

    await vi.waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("mcp_state_respond", {
        id: "req-proj",
        ok: true,
        value: { projectPath: "D:/BookOne" },
        error: null,
      })
    })
    expect(mocks.handleStateRequest).not.toHaveBeenCalled()
  })

  it("Contract C: bootstrap 在动态导入前即拦截项目漂移并回传 __MCP_BRIDGE_PROJECT_DRIFT__", async () => {
    registerNovelHostPorts({
      wikiStore: {
        getState: () => ({ project: { path: "D:/BookCurrent" } }),
        setState: vi.fn(),
      } as never,
    })

    await installStateBridge()
    listener!({
      payload: {
        id: "req-drift",
        op: "chapter-list",
        expectedProjectPath: "D:/BookOld",
      },
    })

    await vi.waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("mcp_state_respond", {
        id: "req-drift",
        ok: false,
        value: null,
        error: "__MCP_BRIDGE_PROJECT_DRIFT__:D:/BookCurrent",
      })
    })
    expect(mocks.handleStateRequest).not.toHaveBeenCalled()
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
    listener!({
      payload: {
        id: "req-ok",
        op: "chapter-list",
        expectedProjectPath: "D:/BookCurrent",
      },
    })

    await vi.waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("mcp_state_respond", {
        id: "req-ok",
        ok: true,
        value: { chapters: [] },
        error: null,
      })
    })
    expect(mocks.handleStateRequest).toHaveBeenCalledTimes(1)
  })

  it("REV-023: bootstrap 对 Windows 斜杠/大小写与 //?/ 前缀视作同项目并放行", async () => {
    registerNovelHostPorts({
      wikiStore: {
        getState: () => ({ project: { path: "D:\\Books\\Current\\" } }),
        setState: vi.fn(),
      } as never,
    })
    mocks.handleStateRequest.mockResolvedValueOnce({ ok: true, value: { chapters: [] } })

    await installStateBridge()
    listener!({
      payload: {
        id: "req-win-norm",
        op: "chapter-list",
        expectedProjectPath: "//?/d:/books/current",
      },
    })

    await vi.waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("mcp_state_respond", {
        id: "req-win-norm",
        ok: true,
        value: { chapters: [] },
        error: null,
      })
    })
    expect(mocks.handleStateRequest).toHaveBeenCalledTimes(1)
  })

  it("REV-023: 未打开项目时 bootstrap 返回统一漂移哨兵 __MCP_BRIDGE_PROJECT_DRIFT__:", async () => {
    registerNovelHostPorts({
      wikiStore: {
        getState: () => ({ project: null }),
        setState: vi.fn(),
      } as never,
    })

    await installStateBridge()
    listener!({
      payload: {
        id: "req-no-proj",
        op: "chapter-list",
        expectedProjectPath: "D:/BookExpected",
      },
    })

    await vi.waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("mcp_state_respond", {
        id: "req-no-proj",
        ok: false,
        value: null,
        error: "__MCP_BRIDGE_PROJECT_DRIFT__:",
      })
    })
    expect(mocks.handleStateRequest).not.toHaveBeenCalled()
  })

  it("REV-022: pipeline-status 在 bootstrap 阶段即受 expectedProjectPath 漂移拦截", async () => {
    registerNovelHostPorts({
      wikiStore: {
        getState: () => ({ project: { path: "D:/BookB" } }),
        setState: vi.fn(),
      } as never,
    })

    await installStateBridge()
    listener!({
      payload: {
        id: "req-pipe-drift",
        op: "pipeline-status",
        params: { taskId: "ptask_1" },
        expectedProjectPath: "D:/BookA",
      },
    })

    await vi.waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("mcp_state_respond", {
        id: "req-pipe-drift",
        ok: false,
        value: null,
        error: "__MCP_BRIDGE_PROJECT_DRIFT__:D:/BookB",
      })
    })
    expect(mocks.handleStateRequest).not.toHaveBeenCalled()
  })

  it("CWE-532: installStateBridge 回传失败时仅输出脱敏字符串，不透传原始 Error 或凭据", async () => {
    registerNovelHostPorts({
      wikiStore: {
        getState: () => ({ project: { path: "D:/BookOne" } }),
        setState: vi.fn(),
      } as never,
    })
    mocks.invoke.mockRejectedValueOnce(
      new Error(
        'ipc failed Authorization: Basic dXNlcjpwYXNz Bearer secret-tok-999 https://alice:pw@host.local/v1?api_key=k123&ok=1 {"authorization":"Basic [REDACTED]","x-api-key":"raw-key"}',
      ),
    )
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      await installStateBridge()
      listener!({ payload: { id: "req-err", op: "project" } })
      await vi.waitFor(() => {
        expect(errSpy).toHaveBeenCalledTimes(1)
      })
      const [prefix, detail] = errSpy.mock.calls[0] ?? []
      expect(prefix).toBe("[mcp-state-bridge] 回传响应失败")
      expect(typeof detail).toBe("string")
      expect(detail).not.toBeInstanceOf(Error)
      expect(detail).not.toContain("dXNlcjpwYXNz")
      expect(detail).not.toContain("secret-tok-999")
      expect(detail).not.toContain("alice:pw")
      expect(detail).not.toContain("k123")
      expect(detail).not.toContain("raw-key")
      expect(detail).toContain("Authorization: Basic ***")
      expect(detail).toContain("Bearer ***")
      expect(detail).toContain("https://***@host.local/v1?api_key=***&ok=1")
      expect(detail).toContain('{"authorization":"Basic [REDACTED]","x-api-key":"***"}')
    } finally {
      errSpy.mockRestore()
    }
  })

  it("AUD-P01: state-bridge-bootstrap 保持零静态 @/lib/utils 依赖", () => {
    const source = readFileSync(resolve(__dirname, "state-bridge-bootstrap.ts"), "utf8")
    expect(source).not.toContain("@/lib/utils")
    expect(source).not.toMatch(/from\s+["'][^"']*\/utils["']/)
  })

  it("STD-002 / AUD-P01: state-bridge-bootstrap 复用零依赖叶子 redact-log-text 且不再内联重复脱敏管线", () => {
    const bootstrapSource = readFileSync(resolve(__dirname, "state-bridge-bootstrap.ts"), "utf8")
    expect(bootstrapSource).toMatch(/from\s+["']@\/lib\/redact-log-text["']/)
    expect(bootstrapSource).not.toContain("redactBootstrapText")
    expect(bootstrapSource).not.toContain("BOOTSTRAP_REDACTED_PLACEHOLDER_RE")
    expect(bootstrapSource).not.toContain("BOOTSTRAP_AUTH_SCHEME_RE")
    expect(bootstrapSource).not.toContain("redactBootstrapHeaderValue")

    const leafSource = readFileSync(resolve(__dirname, "../redact-log-text.ts"), "utf8")
    expect(leafSource).not.toMatch(/^\s*import\b/m)
    expect(leafSource).not.toMatch(/\bimport\s*\(/)
    expect(leafSource).not.toMatch(/\brequire\s*\(/)
  })

  it("覆盖快路径缺 id、空项目、未注册宿主端口异常、无 expectedProjectPath 与非 Error 异常脱敏", async () => {
    await installStateBridge()

    // 1. 缺失或空 id（含 null payload 兜底）
    listener!({ payload: { id: "", op: "project" } })
    await vi.waitFor(() => {
      expect(mocks.invoke).toHaveBeenLastCalledWith("mcp_state_respond", {
        id: "",
        ok: false,
        value: null,
        error: "请求缺少 id",
      })
    })
    listener!({ payload: null as unknown as StateRequestPayload })
    await vi.waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledTimes(2)
    })
    expect(mocks.invoke).toHaveBeenLastCalledWith("mcp_state_respond", {
      id: "",
      ok: false,
      value: null,
      error: "请求缺少 id",
    })

    // 2. 宿主端口未注册：op=project 与漂移校验均进入 catch 并脱敏返回
    listener!({ payload: { id: "req-no-port-proj", op: "project" } })
    await vi.waitFor(() => {
      expect(mocks.invoke).toHaveBeenLastCalledWith(
        "mcp_state_respond",
        expect.objectContaining({ id: "req-no-port-proj", ok: false, value: null }),
      )
    })
    listener!({
      payload: { id: "req-no-port-drift", op: "chapter-list", expectedProjectPath: "D:/BookA" },
    })
    await vi.waitFor(() => {
      expect(mocks.invoke).toHaveBeenLastCalledWith(
        "mcp_state_respond",
        expect.objectContaining({ id: "req-no-port-drift", ok: false, value: null }),
      )
    })

    // 3. op=project 但未打开项目（project 为 null）
    registerNovelHostPorts({
      wikiStore: {
        getState: () => ({ project: null }),
        setState: vi.fn(),
      } as never,
    })
    listener!({ payload: { id: "req-empty-proj", op: "project" } })
    await vi.waitFor(() => {
      expect(mocks.invoke).toHaveBeenLastCalledWith("mcp_state_respond", {
        id: "req-empty-proj",
        ok: false,
        value: null,
        error: "未打开项目：请先在应用中打开一个项目",
      })
    })

    // 4. 非快路径且未传 expectedProjectPath → 委派 handleStateRequest；非 Error 拒绝时脱敏输出
    mocks.handleStateRequest.mockRejectedValueOnce("raw failure Bearer secret-non-err-1")
    listener!({ payload: { id: "req-non-err", op: "chapter-list" } })
    await vi.waitFor(() => {
      expect(mocks.invoke).toHaveBeenLastCalledWith("mcp_state_respond", {
        id: "req-non-err",
        ok: false,
        value: null,
        error: "raw failure Bearer ***",
      })
    })
  })

  it("P1-4: installStateBridge 卸载时移除 beforeunload/pagehide 监听，且双事件触发只发送一次卸载信号", async () => {
    const handlers = new Map<string, Set<() => void>>()
    const origWindow = globalThis.window
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        __TAURI_INTERNALS__: {},
        addEventListener: (evt: string, fn: () => void) => {
          if (!handlers.has(evt)) handlers.set(evt, new Set())
          handlers.get(evt)!.add(fn)
        },
        removeEventListener: (evt: string, fn: () => void) => {
          handlers.get(evt)?.delete(fn)
        },
      },
    })
    try {
      mocks.invoke.mockClear()
      const unlisten1 = await installStateBridge()
      expect(handlers.get("beforeunload")?.size).toBe(1)
      expect(handlers.get("pagehide")?.size).toBe(1)
      // 卸载必须移除监听器
      unlisten1()
      expect(handlers.get("beforeunload")?.size).toBe(0)
      expect(handlers.get("pagehide")?.size).toBe(0)

      // 再次安装后连续触发 beforeunload + pagehide，仅发送一次 __mcp_bridge_unloading__
      mocks.invoke.mockClear()
      const unlisten2 = await installStateBridge()
      for (const fn of [...(handlers.get("beforeunload") ?? [])]) fn()
      for (const fn of [...(handlers.get("pagehide") ?? [])]) fn()
      const unloadCalls = mocks.invoke.mock.calls.filter(
        (c) => c[0] === "mcp_state_respond" && (c[1] as { id?: string })?.id === BRIDGE_UNLOADING_SIGNAL_ID,
      )
      expect(unloadCalls).toHaveLength(1)
      unlisten2()
    } finally {
      Object.defineProperty(globalThis, "window", { configurable: true, value: origWindow })
    }
  })

  it("宿主端口 getState 抛错时快路径 project 与漂移校验均脱敏回传错误，生命周期信号失败记录 warn", async () => {
    registerNovelHostPorts({
      wikiStore: {
        getState: () => {
          throw new Error("store crashed Bearer secret-port-1")
        },
        setState: vi.fn(),
      } as never,
    })

    const origWindow = globalThis.window
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        __TAURI_INTERNALS__: {},
      },
    })
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      mocks.invoke.mockRejectedValueOnce(new Error("signal ipc failed Bearer secret-sig-1"))
      const unlisten = await installStateBridge()
      await vi.waitFor(() => {
        expect(warnSpy).toHaveBeenCalledWith(
          "[mcp-state-bridge] 生命周期信号回传跳过",
          "signal ipc failed Bearer ***",
        )
      })

      listener!({ payload: { id: "req-port-proj-err", op: "project" } })
      await vi.waitFor(() => {
        expect(mocks.invoke).toHaveBeenLastCalledWith("mcp_state_respond", {
          id: "req-port-proj-err",
          ok: false,
          value: null,
          error: "store crashed Bearer ***",
        })
      })

      listener!({
        payload: { id: "req-port-drift-err", op: "chapter-list", expectedProjectPath: "D:/BookA" },
      })
      await vi.waitFor(() => {
        expect(mocks.invoke).toHaveBeenLastCalledWith("mcp_state_respond", {
          id: "req-port-drift-err",
          ok: false,
          value: null,
          error: "store crashed Bearer ***",
        })
      })
      unlisten()
    } finally {
      warnSpy.mockRestore()
      Object.defineProperty(globalThis, "window", { configurable: true, value: origWindow })
    }
  })

  it("动态导入 state-bridge 瞬时失败时清除缓存并允许后续重试成功", async () => {
    let isolatedListener: ((event: { payload: StateRequestPayload }) => Promise<void>) | null = null
    const isolatedInvoke = vi.fn().mockResolvedValue(undefined)
    const isolatedListen = vi.fn(async (_evt: string, cb: (event: { payload: StateRequestPayload }) => Promise<void>) => {
      isolatedListener = cb
      return () => {}
    })
    let shouldFailImport = true

    vi.resetModules()
    vi.doMock("@tauri-apps/api/core", () => ({ invoke: isolatedInvoke }))
    vi.doMock("@tauri-apps/api/event", () => ({ listen: isolatedListen }))
    vi.doMock("./state-bridge", () => {
      if (shouldFailImport) {
        throw new Error("chunk load failed Bearer secret-chunk-1")
      }
      return {
        handleStateRequest: vi.fn(async () => ({ ok: true, value: { recovered: true } })),
      }
    })

    try {
      const freshBootstrap = await import("./state-bridge-bootstrap")
      const unlisten = await freshBootstrap.installStateBridge()
      expect(isolatedListener).not.toBeNull()

      // 首次动态导入抛错 → 清除 stateBridgeModulePromise 并脱敏回报
      isolatedListener!({ payload: { id: "req-chunk-fail", op: "chapter-list" } })
      await vi.waitFor(() => {
        expect(isolatedInvoke).toHaveBeenLastCalledWith(
          "mcp_state_respond",
          expect.objectContaining({
            id: "req-chunk-fail",
            ok: false,
            value: null,
            error: expect.any(String),
          }),
        )
      })

      // 再次请求时可重新加载恢复，不永久锁死
      shouldFailImport = false
      vi.doMock("./state-bridge", () => ({
        handleStateRequest: vi.fn(async () => ({ ok: true, value: { recovered: true } })),
      }))
      isolatedListener!({ payload: { id: "req-chunk-ok", op: "chapter-list" } })
      await vi.waitFor(() => {
        expect(isolatedInvoke).toHaveBeenLastCalledWith("mcp_state_respond", {
          id: "req-chunk-ok",
          ok: true,
          value: { recovered: true },
          error: null,
        })
      })
      unlisten()
    } finally {
      vi.doUnmock("./state-bridge")
      vi.doUnmock("@tauri-apps/api/core")
      vi.doUnmock("@tauri-apps/api/event")
      vi.resetModules()
    }
  })
})
