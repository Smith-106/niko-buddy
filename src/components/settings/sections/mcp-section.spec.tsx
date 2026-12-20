// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT
//
// Spec for src/components/settings/sections/mcp-section.tsx — focuses on the
// transport-type selector added by audit ①-6 (stdio default, SSE reserved).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, waitFor, within } from "@/test-helpers/component-test-utils"
import { McpSection } from "./mcp-section"
import type { McpConfig } from "@/lib/mcp/config"
import type { McpStdioRegisteredEntry } from "@/lib/mcp/transport/stdio"
import { resetConfirmDialogForTests, setConfirmDialogHandler } from "@/lib/confirm-dialog"

const mocks = vi.hoisted(() => {
  const setMcpConfig = vi.fn()
  return {
    t: vi.fn((key: string, _options?: Record<string, unknown>) => key),
    runtimeWarnings: null as string[] | null,
    setMcpConfig,
    saveMcpConfig: vi.fn(async () => {}),
    invoke: vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => true),
    testConnection: vi.fn(),
    mergeRemoteTools: vi.fn((_serverId: string, tools: unknown) => tools),
    closeAll: vi.fn(async () => {}),
    getServerCapabilities: vi.fn((): { protocolVersion: string; tools: boolean; resources: boolean; prompts: boolean } | null => null),
    ping: vi.fn(async (): Promise<{ ok: boolean; latencyMs: number }> => ({ ok: false, latencyMs: 0 })),
    listRemoteResources: vi.fn(async (): Promise<unknown[]> => []),
    listRemotePrompts: vi.fn(async (): Promise<unknown[]> => []),
    state: {
      mcpConfig: null as McpConfig | null,
      setMcpConfig,
    },
  }
})

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: (selector: (s: typeof mocks.state) => unknown) => selector(mocks.state),
    
  }
})

vi.mock("@/lib/mcp/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/runtime")>()
  return {
    ...actual,
    buildMcpRuntime: (...args: Parameters<typeof actual.buildMcpRuntime>) => {
      const real = actual.buildMcpRuntime(...args)
      return mocks.runtimeWarnings ? { ...real, warnings: mocks.runtimeWarnings } : real
    },
  }
})

vi.mock("@/lib/project-store", () => ({
  saveMcpConfig: mocks.saveMcpConfig,
}))

vi.mock("@/lib/mcp/real-connector", () => ({
  RealMcpConnector: class {
    testConnection = mocks.testConnection
    mergeRemoteTools = mocks.mergeRemoteTools
    closeAll = mocks.closeAll
    getServerCapabilities = mocks.getServerCapabilities
    ping = mocks.ping
    listRemoteResources = mocks.listRemoteResources
    listRemotePrompts = mocks.listRemotePrompts
  },
}))

const SERVER = {
  id: "graph",
  name: "Graph",
  enabled: true,
  transport: "stdio" as const,
  command: "node",
  args: ["server.js"],
  tools: [
    {
      serverId: "graph",
      serverName: "Graph",
      name: "query_graph",
      description: "Query the graph",
      operation: "read" as const,
      inputSchema: { type: "object" as const },
    },
  ],
}

beforeEach(() => {
  mocks.t.mockClear()
  mocks.setMcpConfig.mockClear()
  mocks.saveMcpConfig.mockClear()
  mocks.invoke.mockReset()
  mocks.invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "mcp_stdio_list_registered") return []
    return true
  })
  mocks.testConnection.mockClear()
  mocks.closeAll.mockClear()
  mocks.state.mcpConfig = { servers: [{ ...SERVER }] }
  mocks.runtimeWarnings = null
})

afterEach(() => {
  cleanup()
  resetConfirmDialogForTests()
})

describe("McpSection — transport type selector (audit ①-6 & A-13)", () => {
  it("renders a transport select defaulting to stdio with selectable http and sse options", () => {
    render(<McpSection />)
    // 服务卡内的传输选择器在 DOM 中先于远程传输面板（后者挂在区块末尾）；
    // 用 getAllByRole 取第一个，避免与远程面板的 select 多匹配。
    const select = screen.getAllByRole("combobox")[0] as HTMLSelectElement
    expect(select).toBeInTheDocument()
    expect(select.value).toBe("stdio")
    const httpOption = Array.from(select.options).find((o) => o.value === "http")
    const sseOption = Array.from(select.options).find((o) => o.value === "sse")
    expect(httpOption).toBeDefined()
    expect(httpOption!.disabled).toBe(false)
    expect(sseOption).toBeDefined()
    expect(sseOption!.disabled).toBe(false)
  })

  it("switches to remote endpoint input when transport is changed to http", async () => {
    render(<McpSection />)
    const select = screen.getAllByRole("combobox")[0] as HTMLSelectElement
    fireEvent.change(select, { target: { value: "http" } })
    await waitFor(() => {
      expect(mocks.saveMcpConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          servers: expect.arrayContaining([expect.objectContaining({ transport: "http" })]),
        }),
      )
    })
  })

  it("transport hint is shown below the selector", () => {
    render(<McpSection />)
    expect(screen.getByText("settings.sections.mcp.transportHint")).toBeInTheDocument()
  })

  it("persists the config when the transport is changed to stdio", async () => {
    render(<McpSection />)
    // 服务卡内的传输选择器 = 页面上第一个 combobox；远程面板的 select 在其后。
    const select = screen.getAllByRole("combobox")[0] as HTMLSelectElement
    fireEvent.change(select, { target: { value: "stdio" } })
    await waitFor(() => {
      expect(mocks.setMcpConfig).toHaveBeenCalled()
    })
    expect(mocks.saveMcpConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        servers: expect.arrayContaining([expect.objectContaining({ transport: "stdio" })]),
      }),
    )
  })
})

describe("远程传输接线（F-005）", () => {
  it("MCP 设置区块内挂载远程传输面板", () => {
    render(<McpSection />)
    expect(screen.getByTestId("mcp-remote-transport-section")).toBeInTheDocument()
    expect(screen.getByTestId("mcp-transport-settings")).toBeInTheDocument()
    expect(screen.getByTestId("mcp-transport-mode")).toBeInTheDocument()
  })

  it("四个动作按钮各有真实文案（回归：曾全部复用 mcp.transport.mode 占位）", () => {
    render(<McpSection />)
    const labels = ["save", "connect", "request", "close"].map((name) =>
      screen.getByTestId(`mcp-transport-${name}`).textContent?.trim() ?? "",
    )
    // 每次调用都必须命中自己的键（t 被 mock 成恒等函数，故断言键名本身）
    expect(labels).toEqual([
      "mcp.transport.save",
      "mcp.transport.connect",
      "mcp.transport.request",
      "mcp.transport.close",
    ])
    expect(new Set(labels).size).toBe(4)
    expect(labels).not.toContain("mcp.transport.mode")
  })
})

describe("McpSection a11y", () => {
  it("运行时警告框 role=note、前景色可读（不再 text-warning 叠 bg-warning）", () => {
    mocks.runtimeWarnings = ["warn-1"]
    render(<McpSection />)
    const box = screen.getByRole("note")
    expect(box).toHaveAttribute("data-testid", "mcp-runtime-warnings")
    expect(box.className).toContain("text-foreground")
    expect(box.className).not.toMatch(/(^|\s)text-warning(\s|$)/)
    expect(box).toHaveTextContent("warn-1")
  })

  it("服务启用开关是 role=switch，名称固定、状态走 aria-checked", async () => {
    render(<McpSection />)
    const sw = screen.getByRole("switch", { name: "settings.sections.mcp.enableServer" })
    expect(sw).toHaveAttribute("aria-checked", "true")
    expect(mocks.t).toHaveBeenCalledWith("settings.sections.mcp.enableServer", { name: "Graph" })
    fireEvent.click(sw)
    await waitFor(() => {
      expect(mocks.setMcpConfig).toHaveBeenCalledWith(
        expect.objectContaining({ servers: [expect.objectContaining({ enabled: false })] }),
      )
    })
  })

  it("服务字段 label 通过 htmlFor 关联", () => {
    render(<McpSection />)
    expect(screen.getByLabelText("settings.sections.mcp.startup")).toBeInTheDocument()
    expect(screen.getByLabelText("settings.sections.mcp.serverId")).toBeInTheDocument()
  })
})

describe("McpSection persist/增删/测试/JSON（覆盖战役补齐）", () => {
  const VALID_TOOLS_JSON = JSON.stringify([
    {
      serverId: "graph",
      serverName: "Graph",
      name: "query_graph_v2",
      description: "v2",
      operation: "read",
      inputSchema: { type: "object" },
    },
  ])

  beforeEach(() => {
    // 顶层 beforeEach 只 mockClear（实现会泄漏），这里重置为确定默认。
    mocks.testConnection.mockReset()
    mocks.testConnection.mockResolvedValue({ status: "ok", toolCount: 1, message: "fine" })
    mocks.closeAll.mockReset()
    mocks.closeAll.mockResolvedValue(undefined)
    mocks.saveMcpConfig.mockReset()
    mocks.saveMcpConfig.mockResolvedValue(undefined)
  })

  function setConfig(servers: unknown[]) {
    mocks.state.mcpConfig = { servers } as McpConfig
  }

  function testButton() {
    return screen.getByRole("button", { name: "settings.sections.mcp.testConnection" })
  }

  it("新增示例服：id 冲突时自动顺延 graph_2，并落盘 2 个服务", async () => {
    render(<McpSection />)
    fireEvent.click(screen.getByText("settings.sections.mcp.addSample"))
    await waitFor(() => {
      expect(mocks.saveMcpConfig).toHaveBeenCalledTimes(1)
    })
    const saved = (mocks.saveMcpConfig.mock.calls as unknown as Array<[McpConfig]>)[0][0]
    expect(saved.servers).toHaveLength(2)
    expect(saved.servers[1].id).toBe("graph_2")
    expect(saved.servers[1].tools[0].serverId).toBe("graph_2")
  })

  it("空配置：显示空态，新增直接用 graph id（无冲突循环）", async () => {
    setConfig([])
    render(<McpSection />)
    expect(screen.getByText("settings.sections.mcp.empty")).toBeInTheDocument()
    fireEvent.click(screen.getByText("settings.sections.mcp.addSample"))
    await waitFor(() => {
      expect(mocks.saveMcpConfig).toHaveBeenCalledTimes(1)
    })
    const saved = (mocks.saveMcpConfig.mock.calls as unknown as Array<[McpConfig]>)[0][0]
    expect(saved.servers).toHaveLength(1)
    expect(saved.servers[0].id).toBe("graph")
  })

  it("mcpConfig 为 null 时回退 DEFAULT（空态）", () => {
    mocks.state.mcpConfig = null
    render(<McpSection />)
    expect(screen.getByText("settings.sections.mcp.empty")).toBeInTheDocument()
  })

  it("persist 成功：saved 提示出现，1.5s 后消失", async () => {
    render(<McpSection />)
    fireEvent.click(screen.getByText("settings.sections.mcp.addSample"))
    await waitFor(() => {
      expect(screen.getByText("settings.sections.mcp.saved")).toBeInTheDocument()
    })
    await waitFor(
      () => {
        expect(screen.queryByText("settings.sections.mcp.saved")).toBeNull()
      },
      { timeout: 4000 },
    )
  })

  it("persist 失败：落盘错误可见（role=alert），saved 不出现", async () => {
    mocks.saveMcpConfig.mockRejectedValueOnce(new Error("disk-down"))
    render(<McpSection />)
    fireEvent.click(screen.getByText("settings.sections.mcp.addSample"))
    await waitFor(() => {
      expect(screen.getByTestId("mcp-save-error")).toBeInTheDocument()
    })
    // t 被 mock 为恒等函数，只断言键名命中；message 透传不断言 DOM 而断言调用参数。
    const saveFailedCalls = mocks.t.mock.calls.filter((c) => c[0] === "settings.sections.mcp.saveFailed")
    expect(saveFailedCalls.length).toBeGreaterThan(0)
    expect(String((saveFailedCalls[0][1] as Record<string, unknown>).message)).toContain("disk-down")
    expect(screen.queryByText("settings.sections.mcp.saved")).toBeNull()
  })

  it("删除：confirm 取消则不落盘；确认则移除服务、注销白名单并清理草稿", async () => {
    const confirmSpy = vi.fn(() => false)
    setConfirmDialogHandler(confirmSpy)
    try {
      render(<McpSection />)
      fireEvent.click(screen.getByTitle("settings.sections.mcp.delete"))
      await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1))
      expect(mocks.saveMcpConfig).not.toHaveBeenCalled()
      expect(mocks.invoke).not.toHaveBeenCalledWith("mcp_stdio_unregister", expect.anything())
    } finally {
      cleanup()
      confirmSpy.mockReturnValue(true)
    }
    render(<McpSection />)
    fireEvent.click(screen.getByTitle("settings.sections.mcp.delete"))
    await waitFor(() => {
      expect(mocks.saveMcpConfig).toHaveBeenCalledTimes(1)
    })
    const saved = (mocks.saveMcpConfig.mock.calls as unknown as Array<[McpConfig]>)[0][0]
    expect(saved.servers).toHaveLength(0)
    expect(mocks.invoke).toHaveBeenCalledWith("mcp_stdio_unregister", {
      options: {
        command: "node",
        args: ["server.js"],
        cwd: undefined,
        env: undefined,
      },
    })
  })

  it("删除无启动命令的服务：不调用 mcp_stdio_unregister，仍正常移除并落盘", async () => {
    const { command: _omit, ...noCommand } = SERVER
    setConfig([{ ...noCommand }])
    setConfirmDialogHandler(() => true)
    render(<McpSection />)
    fireEvent.click(screen.getByTitle("settings.sections.mcp.delete"))
    await waitFor(() => {
      expect(mocks.saveMcpConfig).toHaveBeenCalledTimes(1)
    })
    expect(mocks.invoke).not.toHaveBeenCalledWith("mcp_stdio_unregister", expect.anything())
  })

  it("删除服务时 mcp_stdio_unregister 失败：best-effort 静默降级，不阻塞移除", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "mcp_stdio_unregister") {
        throw new Error("ipc-down")
      }
      if (cmd === "mcp_stdio_list_registered") return []
      return true
    })
    setConfirmDialogHandler(() => true)
    render(<McpSection />)
    fireEvent.click(screen.getByTitle("settings.sections.mcp.delete"))
    await waitFor(() => {
      expect(mocks.saveMcpConfig).toHaveBeenCalledTimes(1)
    })
    const saved = (mocks.saveMcpConfig.mock.calls as unknown as Array<[McpConfig]>)[0][0]
    expect(saved.servers).toHaveLength(0)
    expect(mocks.invoke).toHaveBeenCalledWith("mcp_stdio_unregister", {
      options: {
        command: "node",
        args: ["server.js"],
        cwd: undefined,
        env: undefined,
      },
    })
  })

  it("改 id：工具的 serverId 跟着重映射（patch.id 分支）", async () => {
    render(<McpSection />)
    fireEvent.change(screen.getByLabelText("settings.sections.mcp.serverId"), {
      target: { value: "graph_x" },
    })
    await waitFor(() => {
      expect(mocks.setMcpConfig).toHaveBeenCalled()
    })
    const last = (mocks.setMcpConfig.mock.calls[mocks.setMcpConfig.mock.calls.length - 1][0] as unknown) as McpConfig
    expect(last.servers[0].id).toBe("graph_x")
    expect(last.servers[0].tools[0].serverId).toBe("graph_x")
  })

  it("改 name：工具的 serverName 跟着重映射（patch.name 分支）", async () => {
    render(<McpSection />)
    fireEvent.change(screen.getByLabelText("settings.sections.mcp.serverName"), {
      target: { value: "GraphX" },
    })
    await waitFor(() => {
      expect(mocks.setMcpConfig).toHaveBeenCalled()
    })
    const last = (mocks.setMcpConfig.mock.calls[mocks.setMcpConfig.mock.calls.length - 1][0] as unknown) as McpConfig
    expect(last.servers[0].name).toBe("GraphX")
    expect(last.servers[0].tools[0].serverName).toBe("GraphX")
  })

  it("服务名为空时启用开关 label 回退到 id", () => {
    setConfig([{ ...SERVER, name: "" }])
    render(<McpSection />)
    const calls = mocks.t.mock.calls.filter((c) => c[0] === "settings.sections.mcp.enableServer")
    expect(calls.length).toBeGreaterThan(0)
    expect(calls[0][1]).toEqual({ name: "graph" })
  })

  it("禁用服务点测试：直接报 testNotAllowed，不调连接器", async () => {
    setConfig([{ ...SERVER, enabled: false }])
    render(<McpSection />)
    fireEvent.click(testButton())
    await waitFor(() => {
      expect(screen.getByText(/settings\.sections\.mcp\.testNotAllowed/)).toBeTruthy()
    })
    expect(mocks.testConnection).not.toHaveBeenCalled()
  })

  it("无启动命令点测试：报 testNeedCommand，不调连接器", async () => {
    const { command: _omit, ...noCommand } = SERVER
    setConfig([{ ...noCommand }])
    render(<McpSection />)
    expect((screen.getByLabelText("settings.sections.mcp.startup") as HTMLInputElement).value).toBe("")
    fireEvent.click(testButton())
    await waitFor(() => {
      expect(screen.getByText(/settings\.sections\.mcp\.testNeedCommand/)).toBeTruthy()
    })
    expect(mocks.testConnection).not.toHaveBeenCalled()
  })

  it("测试中：loading 文案 + spinner + 按钮禁用；成功后显示 testOk 且 closeAll", async () => {
    let resolveTest!: (v: unknown) => void
    mocks.testConnection.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveTest = resolve
      }),
    )
    render(<McpSection />)
    const btn = testButton()
    fireEvent.click(btn)
    await waitFor(() => {
      expect(screen.getByText("settings.sections.mcp.testing")).toBeTruthy()
    })
    expect(btn.hasAttribute("disabled")).toBe(true)
    resolveTest({ status: "ok", toolCount: 3, message: "fine" })
    await waitFor(() => {
      expect(screen.getByText("settings.sections.mcp.testOk")).toBeTruthy()
    })
    await waitFor(() => {
      expect(mocks.closeAll).toHaveBeenCalled()
    })
  })

  it("测试连接成功后调用 mergeRemoteTools 将远端新工具写回配置", async () => {
    const mergedList = [
      ...SERVER.tools,
      {
        serverId: "graph",
        serverName: "Graph",
        name: "ping_remote",
        description: "Ping remote",
        operation: "read" as const,
        inputSchema: { type: "object" as const },
      },
    ]
    mocks.testConnection.mockResolvedValueOnce({ status: "ok", toolCount: 2, message: "ok" })
    mocks.mergeRemoteTools.mockReturnValueOnce(mergedList)
    render(<McpSection />)
    fireEvent.click(testButton())
    await waitFor(() => {
      expect(mocks.mergeRemoteTools).toHaveBeenCalledWith("graph", SERVER.tools)
      expect(mocks.setMcpConfig).toHaveBeenCalled()
    })
    const latest = mocks.setMcpConfig.mock.calls[mocks.setMcpConfig.mock.calls.length - 1][0] as McpConfig
    expect(latest.servers[0].tools.map((t) => t.name)).toContain("ping_remote")
  })

  it("测试返回 error：显示 testFail 前缀 + 服务端消息", async () => {
    mocks.testConnection.mockResolvedValueOnce({ status: "error", toolCount: 0, message: "nope" })
    render(<McpSection />)
    fireEvent.click(testButton())
    await waitFor(() => {
      expect(screen.getByText(/nope/)).toBeTruthy()
    })
    expect(screen.getByText(/settings\.sections\.mcp\.testFail/)).toBeTruthy()
  })

  it("连接器抛错：复位 loading 并显示 testFailed，closeAll 照常跑", async () => {
    mocks.testConnection.mockRejectedValueOnce(new Error("conn-down"))
    render(<McpSection />)
    const btn = testButton()
    fireEvent.click(btn)
    await waitFor(() => {
      // 错误行是 `testFail：testFailed` 拼接（同一 span 多文本节点），用正则子串匹配。
      expect(screen.getByText(/settings\.sections\.mcp\.testFailed/)).toBeTruthy()
    })
    await waitFor(() => {
      expect(mocks.closeAll).toHaveBeenCalled()
    })
    // loading 已复位：按钮恢复可用
    expect(btn.hasAttribute("disabled")).toBe(false)
  })

  it("启动参数：空格分隔写入数组；清空则回退 undefined", async () => {
    setConfig([{ ...SERVER, args: undefined }])
    render(<McpSection />)
    const argsInput = screen.getByPlaceholderText(
      "settings.sections.mcp.startupArgsHint",
    ) as HTMLInputElement
    expect(argsInput.value).toBe("")
    fireEvent.change(argsInput, { target: { value: "a b  c" } })
    await waitFor(() => {
      expect(mocks.setMcpConfig).toHaveBeenCalled()
    })
    expect(((mocks.setMcpConfig.mock.calls[mocks.setMcpConfig.mock.calls.length - 1][0] as unknown) as McpConfig).servers[0].args).toEqual(["a", "b", "c"])
    fireEvent.change(argsInput, { target: { value: "   " } })
    await waitFor(() => {
      const last = (mocks.setMcpConfig.mock.calls[mocks.setMcpConfig.mock.calls.length - 1][0] as unknown) as McpConfig
      expect(last.servers[0].args).toBeUndefined()
    })
  })

  it("清空启动命令：回退为 undefined（|| undefined 分支）", async () => {
    render(<McpSection />)
    fireEvent.change(screen.getByLabelText("settings.sections.mcp.startup"), {
      target: { value: "" },
    })
    await waitFor(() => {
      expect(mocks.setMcpConfig).toHaveBeenCalled()
    })
    expect(((mocks.setMcpConfig.mock.calls[mocks.setMcpConfig.mock.calls.length - 1][0] as unknown) as McpConfig).servers[0].command).toBeUndefined()
  })

  it("工具 JSON 合法：错误清空并回写 tools", async () => {
    render(<McpSection />)
    fireEvent.change(screen.getByLabelText("settings.sections.mcp.toolsJson"), {
      target: { value: VALID_TOOLS_JSON },
    })
    await waitFor(() => {
      expect(mocks.setMcpConfig).toHaveBeenCalled()
    })
    const last = (mocks.setMcpConfig.mock.calls[mocks.setMcpConfig.mock.calls.length - 1][0] as unknown) as McpConfig
    expect(last.servers[0].tools).toHaveLength(1)
    expect(last.servers[0].tools[0].name).toBe("query_graph_v2")
    expect(screen.queryByText("settings.sections.mcp.invalidJson")).toBeNull()
  })

  it("工具 JSON 非法：显示解析错误，不写盘", async () => {
    render(<McpSection />)
    fireEvent.change(screen.getByLabelText("settings.sections.mcp.toolsJson"), {
      target: { value: "{bad" },
    })
    // JSON.parse 抛 SyntaxError（Error 实例）：界面直接展示其 message（含 JSON 字样）。
    await waitFor(() => {
      expect(screen.getByText(/JSON/)).toBeTruthy()
    })
    expect(mocks.setMcpConfig).not.toHaveBeenCalled()
  })

  it("工具 JSON 合法但服务归一化失败（空 id）：显示 invalidTools", async () => {
    setConfig([{ ...SERVER, id: "", name: "" }])
    render(<McpSection />)
    fireEvent.change(screen.getByLabelText("settings.sections.mcp.toolsJson"), {
      target: { value: VALID_TOOLS_JSON },
    })
    await waitFor(() => {
      expect(screen.getByText("settings.sections.mcp.invalidTools")).toBeTruthy()
    })
  })

  it("多服务更新其一：map 经过其它服务走原样返回分支", async () => {
    setConfig([
      { ...SERVER, command: "node-a" },
      { ...SERVER, id: "graph2", name: "Graph2", command: "node-b" },
    ])
    render(<McpSection />)
    const startupInputs = screen.getAllByLabelText("settings.sections.mcp.startup")
    fireEvent.change(startupInputs[0], { target: { value: "node-a2" } })
    await waitFor(() => {
      expect(mocks.setMcpConfig).toHaveBeenCalled()
    })
    const last = (mocks.setMcpConfig.mock.calls[mocks.setMcpConfig.mock.calls.length - 1][0] as unknown) as McpConfig
    expect(last.servers[0].command).toBe("node-a2")
    expect(last.servers[1].command).toBe("node-b")
  })

  it("归一化失败的服务更新：normalize 返回 null 时保留原服务（?? 右侧分支）", async () => {
    // id 为空的服务无法通过归一化：updateServer 保留原对象但仍走 persist。
    setConfig([{ ...SERVER, id: "", name: "" }])
    render(<McpSection />)
    fireEvent.change(screen.getAllByLabelText("settings.sections.mcp.startup")[0], {
      target: { value: "node-x" },
    })
    await waitFor(() => {
      expect(mocks.saveMcpConfig).toHaveBeenCalledTimes(1)
    })
    const saved = (mocks.saveMcpConfig.mock.calls as unknown as Array<[McpConfig]>)[0][0]
    // updateServer 内 `?? server` 保留原对象后 persist；顶层 normalizeMcpConfig
    // 再把空 id 服务滤掉，故最终落盘为空数组——不断言中间态，只钉住「尝试落盘且不崩」。
    expect(saved.servers).toHaveLength(0)
  })

  it("closeAll 抛错：catch 吞掉，不影响错误展示", async () => {
    mocks.testConnection.mockRejectedValueOnce(new Error("conn-down"))
    mocks.closeAll.mockRejectedValueOnce(new Error("close-down"))
    render(<McpSection />)
    fireEvent.click(testButton())
    await waitFor(() => {
      expect(screen.getByText(/settings\.sections\.mcp\.testFailed/)).toBeTruthy()
    })
    await waitFor(() => {
      expect(mocks.closeAll).toHaveBeenCalled()
    })
  })

  it("已授权子进程列表：渲染指纹摘要与 env_keys，不渲染敏感 env 值", async () => {
    setConfig([{ ...SERVER, env: { SECRET_API_KEY: "super-secret-value-123" } }])
    const registered: McpStdioRegisteredEntry[] = [
      {
        tuple_sha256: "abcdef0123456789abcdef0123456789",
        command: "node",
        program: "C:/Program Files/nodejs/node.exe",
        args: ["server.js", "--port", "9000"],
        cwd: "D:/Books/MyBook",
        env_keys: ["SECRET_API_KEY", "MCP_MODE"],
        registered_at: "2026-12-02T12:00:00Z",
      },
    ]
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "mcp_stdio_list_registered") return registered
      return true
    })

    render(<McpSection />)
    const listContainer = screen.getByTestId("mcp-registered-list")
    const row = await within(listContainer).findByTestId("mcp-registered-row")
    expect(within(row).getByText("node")).toBeInTheDocument()
    expect(within(row).getByText("C:/Program Files/nodejs/node.exe")).toBeInTheDocument()
    expect(within(row).getByText("server.js --port 9000")).toBeInTheDocument()
    expect(within(row).getByText("abcdef012345")).toBeInTheDocument()
    expect(within(row).getByText("2026-12-02T12:00:00Z")).toBeInTheDocument()
    expect(within(row).getByText(/SECRET_API_KEY, MCP_MODE/)).toBeInTheDocument()
    expect(listContainer.textContent).not.toContain("super-secret-value-123")
  })

  it("已授权子进程撤销：确认后以 tupleSha256 调用 mcp_stdio_unregister 并刷新列表", async () => {
    let entries: McpStdioRegisteredEntry[] = [
      {
        tuple_sha256: "deadbeef12345678deadbeef12345678",
        command: "npx",
        program: "C:/Program Files/nodejs/node.exe",
        args: ["-y", "mcp-server"],
        cwd: null,
        env_keys: [],
        registered_at: "2026-12-02T12:05:00Z",
      },
    ]
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "mcp_stdio_list_registered") return entries
      if (cmd === "mcp_stdio_unregister") {
        entries = []
        return true
      }
      return true
    })
    setConfirmDialogHandler(() => true)
    render(<McpSection />)
    const revokeBtn = await screen.findByTestId("mcp-registered-revoke")
    fireEvent.click(revokeBtn)
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("mcp_stdio_unregister", {
        tupleSha256: "deadbeef12345678deadbeef12345678",
      })
    })
    await waitFor(() => {
      expect(screen.getByTestId("mcp-registered-empty")).toBeInTheDocument()
    })
  })

  it("已授权子进程列表加载异常：展示 mcp-registered-error 而非空态，并在后续成功加载时清除错误", async () => {
    let shouldFail = true
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "mcp_stdio_list_registered") {
        if (shouldFail) throw new Error("tauri-not-available")
        return [
          {
            tuple_sha256: "fedcba9876543210fedcba9876543210",
            command: "npx",
            program: "C:/Program Files/nodejs/npx.cmd",
            args: ["-y", "mcp-server"],
            cwd: null,
            env_keys: [],
            registered_at: "2026-12-02T12:15:00Z",
          },
        ] satisfies McpStdioRegisteredEntry[]
      }
      return true
    })

    render(<McpSection />)
    const errBox = await screen.findByTestId("mcp-registered-error")
    expect(errBox).toHaveAttribute("role", "alert")
    expect(errBox).toHaveTextContent("settings.sections.mcp.registeredLoadFailed")
    expect(screen.queryByTestId("mcp-registered-empty")).toBeNull()

    const loadFailedCalls = mocks.t.mock.calls.filter(
      (c) => c[0] === "settings.sections.mcp.registeredLoadFailed",
    )
    expect(loadFailedCalls.length).toBeGreaterThan(0)
    expect(String((loadFailedCalls[0][1] as Record<string, unknown>).message)).toContain(
      "tauri-not-available",
    )

    shouldFail = false
    fireEvent.click(testButton())

    await waitFor(() => {
      expect(screen.queryByTestId("mcp-registered-error")).toBeNull()
    })
    const row = await within(screen.getByTestId("mcp-registered-list")).findByTestId("mcp-registered-row")
    expect(within(row).getByText("fedcba987654")).toBeInTheDocument()
  })

  it("测试连接完成后刷新已授权子进程列表并展示新增登记项", async () => {
    let registered: McpStdioRegisteredEntry[] = []
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "mcp_stdio_list_registered") return registered
      return true
    })
    mocks.testConnection.mockImplementationOnce(async () => {
      registered = [
        {
          tuple_sha256: "11223344556677889900aabbccddeeff",
          command: "node",
          program: "C:/Program Files/nodejs/node.exe",
          args: ["server.js"],
          cwd: null,
          env_keys: ["API_KEY"],
          registered_at: "2026-12-02T12:10:00Z",
        },
      ]
      return { status: "ok", toolCount: 2, message: "fine" }
    })

    render(<McpSection />)
    await waitFor(() => {
      expect(screen.getByTestId("mcp-registered-empty")).toBeInTheDocument()
    })

    fireEvent.click(testButton())

    const listContainer = screen.getByTestId("mcp-registered-list")
    const row = await within(listContainer).findByTestId("mcp-registered-row")
    expect(within(row).getByText("node")).toBeInTheDocument()
    expect(within(row).getByText("112233445566")).toBeInTheDocument()
    expect(within(row).getByText(/API_KEY/)).toBeInTheDocument()
    expect(screen.queryByTestId("mcp-registered-empty")).toBeNull()
  })

  it("乱序返回的 mcp_stdio_list_registered 不会用旧响应覆盖新结果", async () => {
    function createDeferred<T>() {
      let resolve!: (value: T) => void
      let reject!: (reason?: unknown) => void
      const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
      })
      return { promise, resolve, reject }
    }

    const firstListDeferred = createDeferred<McpStdioRegisteredEntry[]>()
    const secondListDeferred = createDeferred<McpStdioRegisteredEntry[]>()
    let listCallCount = 0

    mocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "mcp_stdio_list_registered") {
        listCallCount += 1
        if (listCallCount === 1) return firstListDeferred.promise
        return secondListDeferred.promise
      }
      return Promise.resolve(true)
    })

    render(<McpSection />)
    expect(listCallCount).toBe(1)

    fireEvent.click(testButton())
    await waitFor(() => {
      expect(listCallCount).toBe(2)
    })

    const newerEntry: McpStdioRegisteredEntry = {
      tuple_sha256: "222222222222aaaaaaaaaaaa11111111",
      command: "newer-cmd",
      program: "C:/tools/newer.exe",
      args: ["--new"],
      cwd: null,
      env_keys: [],
      registered_at: "2026-12-02T12:20:00Z",
    }
    const staleEntry: McpStdioRegisteredEntry = {
      tuple_sha256: "111111111111bbbbbbbbbbbb22222222",
      command: "stale-cmd",
      program: "C:/tools/stale.exe",
      args: ["--stale"],
      cwd: null,
      env_keys: [],
      registered_at: "2026-12-02T12:19:00Z",
    }

    secondListDeferred.resolve([newerEntry])
    const listContainer = screen.getByTestId("mcp-registered-list")
    await within(listContainer).findByText("newer-cmd")

    firstListDeferred.resolve([staleEntry])
    await Promise.resolve()
    await Promise.resolve()

    expect(within(listContainer).getByText("newer-cmd")).toBeInTheDocument()
    expect(within(listContainer).queryByText("stale-cmd")).toBeNull()
    expect(screen.queryByTestId("mcp-registered-error")).toBeNull()
  })

  it("组件卸载后忽略未决异步响应并清理 savedAt 定时器", async () => {
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout")
    let rejectList!: (err: unknown) => void
    let resolveTest!: (v: { status: "ok" | "error"; toolCount: number; message: string }) => void
    let listCalls = 0

    mocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "mcp_stdio_list_registered") {
        listCalls += 1
        return new Promise<McpStdioRegisteredEntry[]>((_resolve, reject) => {
          rejectList = reject
        })
      }
      return Promise.resolve(true)
    })
    mocks.testConnection.mockReturnValueOnce(
      new Promise<{ status: "ok" | "error"; toolCount: number; message: string }>((resolve) => {
        resolveTest = resolve
      }),
    )

    try {
      const { unmount } = render(<McpSection />)
      fireEvent.click(screen.getByText("settings.sections.mcp.addSample"))
      await waitFor(() => {
        expect(screen.getByText("settings.sections.mcp.saved")).toBeInTheDocument()
      })

      fireEvent.click(testButton())
      const callsBeforeUnmount = listCalls
      unmount()
      expect(clearTimeoutSpy).toHaveBeenCalled()

      rejectList(new Error("after-unmount"))
      resolveTest({ status: "ok", toolCount: 1, message: "late" })
      await new Promise((r) => setTimeout(r, 20))

      expect(listCalls).toBe(callsBeforeUnmount)
    } finally {
      clearTimeoutSpy.mockRestore()
    }
  })

  it("W5-2: 渲染许可证字段、SPDX preset datalist 并在 stdio 缺许可证时显示警告", async () => {
    render(<McpSection />)

    const licenseInput = screen.getByLabelText("settings.sections.mcp.license") as HTMLInputElement
    expect(licenseInput).toBeInTheDocument()
    const listId = licenseInput.getAttribute("list")
    expect(listId).toBeTruthy()
    const datalist = document.getElementById(listId!)
    expect(datalist).not.toBeNull()
    const values = Array.from(datalist!.querySelectorAll("option")).map((o) => o.getAttribute("value"))
    expect(values).toEqual(["MIT", "Apache-2.0", "BSD-3-Clause", "CC-BY-4.0", "CC0"])

    const warning = screen.getByTestId("mcp-license-warning-0")
    expect(warning).toBeInTheDocument()
    expect(warning).toHaveTextContent("settings.sections.mcp.licenseMissingWarning")

    fireEvent.change(licenseInput, { target: { value: "MIT" } })
    await waitFor(() => {
      expect(mocks.setMcpConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          servers: expect.arrayContaining([expect.objectContaining({ id: "graph", license: "MIT" })]),
        }),
      )
    })

    mocks.state.mcpConfig = { servers: [{ ...SERVER, license: "MIT" }] }
    cleanup()
    render(<McpSection />)
    expect(screen.queryByTestId("mcp-license-warning-0")).toBeNull()
  })

  it("W5-6: 使用 i18n 键渲染启动参数补充说明及 cwd/env 字段", () => {
    render(<McpSection />)
    expect(screen.getByText(/settings\.sections\.mcp\.startupArgsQuotingNote/)).toBeInTheDocument()
    expect(screen.getByLabelText("settings.sections.mcp.cwd")).toBeInTheDocument()
    expect(screen.getByPlaceholderText("settings.sections.mcp.cwdPlaceholder")).toBeInTheDocument()
    expect(screen.getByLabelText("settings.sections.mcp.env")).toBeInTheDocument()
    expect(screen.getByPlaceholderText("settings.sections.mcp.envPlaceholder")).toBeInTheDocument()
  })

  it("W6-3: 环境变量输入非对象 JSON 时显示 i18n 报错且不写盘", async () => {
    render(<McpSection />)
    fireEvent.change(screen.getByLabelText("settings.sections.mcp.env"), {
      target: { value: "[1, 2]" },
    })
    await waitFor(() => {
      expect(screen.getByText("settings.sections.mcp.envJsonObjectError")).toBeInTheDocument()
    })
    expect(mocks.setMcpConfig).not.toHaveBeenCalled()
  })

  it("W7-test: 支持 JSON 数组形式解析 startupArgs，并支持修改与清空 cwd", async () => {
    render(<McpSection />)
    fireEvent.change(screen.getByLabelText("settings.sections.mcp.startupArgs"), {
      target: { value: '["--port", "3000", ""]' },
    })
    await waitFor(() => {
      expect(mocks.setMcpConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          servers: [expect.objectContaining({ args: ["--port", "3000"] })],
        }),
      )
    })

    fireEvent.change(screen.getByLabelText("settings.sections.mcp.cwd"), {
      target: { value: "/workspace/mcp" },
    })
    await waitFor(() => {
      expect(mocks.setMcpConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          servers: [expect.objectContaining({ cwd: "/workspace/mcp" })],
        }),
      )
    })

    fireEvent.change(screen.getByLabelText("settings.sections.mcp.cwd"), {
      target: { value: "" },
    })
    await waitFor(() => {
      expect(mocks.setMcpConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          servers: [expect.objectContaining({ cwd: undefined })],
        }),
      )
    })
  })

  it("W7-test: 环境变量输入合法对象 JSON 保留字符串键值，清空时清除错误并置 undefined", async () => {
    render(<McpSection />)
    const envInput = screen.getByLabelText("settings.sections.mcp.env")
    fireEvent.change(envInput, { target: { value: "[1, 2]" } })
    await waitFor(() => {
      expect(screen.getByText("settings.sections.mcp.envJsonObjectError")).toBeInTheDocument()
    })

    fireEvent.change(envInput, { target: { value: '{"API_KEY":"secret","NUM":1}' } })
    await waitFor(() => {
      expect(screen.queryByText("settings.sections.mcp.envJsonObjectError")).toBeNull()
      expect(mocks.setMcpConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          servers: [expect.objectContaining({ env: { API_KEY: "secret" } })],
        }),
      )
    })

    fireEvent.change(envInput, { target: { value: "" } })
    await waitFor(() => {
      expect(mocks.setMcpConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          servers: [expect.objectContaining({ env: undefined })],
        }),
      )
    })
  })

  it("W7-test: 撤销已授权子进程取消时不调用 unregister，失败时展示 mcp-registered-revoke-error", async () => {
    const registered: McpStdioRegisteredEntry[] = [
      {
        tuple_sha256: "aaaa1111bbbb2222cccc3333dddd4444",
        command: "npx",
        program: "C:/Program Files/nodejs/node.exe",
        args: ["-y", "mcp-server"],
        cwd: null,
        env_keys: [],
        registered_at: "2026-12-02T12:30:00Z",
      },
    ]
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "mcp_stdio_list_registered") return registered
      if (cmd === "mcp_stdio_unregister") throw new Error("revoke boom")
      return true
    })

    setConfirmDialogHandler(() => false)
    render(<McpSection />)
    const revokeBtn = await screen.findByTestId("mcp-registered-revoke")
    fireEvent.click(revokeBtn)
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("mcp_stdio_list_registered")
    })
    await Promise.resolve()
    expect(mocks.invoke).not.toHaveBeenCalledWith("mcp_stdio_unregister", expect.anything())

    setConfirmDialogHandler(() => true)
    fireEvent.click(revokeBtn)
    const errAlert = await screen.findByTestId("mcp-registered-revoke-error")
    expect(errAlert).toBeInTheDocument()
  })

  it("A-13: 远程 http 服务渲染 OS Credential Vault Bearer 凭据控件并可写入凭据", async () => {
    setConfig([{ ...SERVER, transport: "http", endpoint: "https://remote.example.com/mcp" }])
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "mcp_remote_has_credential") return false
      if (cmd === "mcp_remote_set_credential") return true
      return true
    })

    render(<McpSection />)
    const saveBtn = await screen.findByRole("button", { name: "mcp.transport.credential.save" })
    const input = screen.getByLabelText("mcp.transport.credential.label") as HTMLInputElement
    expect(input.type).toBe("password")
    fireEvent.change(input, { target: { value: "vault-secret-123" } })
    fireEvent.click(saveBtn)

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("mcp_remote_set_credential", {
        serverId: "graph",
        token: "vault-secret-123",
      })
    })
  })

  it("P2: stdio 显示进程参数与环境变量字段，http 与 sse 隐藏这些本地进程字段", () => {
    render(<McpSection />)
    expect(screen.getByLabelText("settings.sections.mcp.startupArgs")).toBeInTheDocument()
    expect(screen.getByLabelText("settings.sections.mcp.cwd")).toBeInTheDocument()
    expect(screen.getByLabelText("settings.sections.mcp.env")).toBeInTheDocument()

    cleanup()
    setConfig([{ ...SERVER, transport: "http", endpoint: "https://remote.example.com/mcp" }])
    render(<McpSection />)
    expect(screen.queryByLabelText("settings.sections.mcp.startupArgs")).toBeNull()
    expect(screen.queryByLabelText("settings.sections.mcp.cwd")).toBeNull()
    expect(screen.queryByLabelText("settings.sections.mcp.env")).toBeNull()

    cleanup()
    setConfig([{ ...SERVER, transport: "sse", endpoint: "https://remote.example.com/sse" }])
    render(<McpSection />)
    expect(screen.queryByLabelText("settings.sections.mcp.startupArgs")).toBeNull()
    expect(screen.queryByLabelText("settings.sections.mcp.cwd")).toBeNull()
    expect(screen.queryByLabelText("settings.sections.mcp.env")).toBeNull()
  })

  it("D9.3: 连接测试成功后探测 capabilities/ping/resources/prompts 并处理探针异常降级", async () => {
    mocks.ping.mockClear()
    mocks.listRemoteResources.mockClear()
    mocks.listRemotePrompts.mockClear()
    mocks.testConnection.mockResolvedValue({ status: "ok", toolCount: 2, message: "ok" })
    mocks.getServerCapabilities.mockReturnValue({
      protocolVersion: "2025-03-26",
      tools: true,
      resources: true,
      prompts: true,
    })
    mocks.ping.mockResolvedValueOnce({ ok: true, latencyMs: 18 })
    mocks.listRemoteResources.mockResolvedValueOnce([{ uri: "file:///doc", name: "doc" }])
    mocks.listRemotePrompts.mockResolvedValueOnce([{ name: "outline" }])

    render(<McpSection />)
    const testBtn = screen.getByRole("button", { name: "settings.sections.mcp.testConnection" })
    fireEvent.click(testBtn)
    await waitFor(() => {
      expect(screen.getByText(/settings\.sections\.mcp\.testCapabilitiesSummary/)).toBeInTheDocument()
    })

    // 探针全部抛错时仍展示主连接成功，不中断 UI
    mocks.ping.mockRejectedValueOnce(new Error("ping fail"))
    mocks.listRemoteResources.mockRejectedValueOnce(new Error("res fail"))
    mocks.listRemotePrompts.mockRejectedValueOnce(new Error("prompt fail"))
    fireEvent.click(testBtn)
    await waitFor(() => {
      expect(mocks.ping).toHaveBeenCalledTimes(2)
      expect(mocks.listRemoteResources).toHaveBeenCalledTimes(2)
      expect(mocks.listRemotePrompts).toHaveBeenCalledTimes(2)
    })
    mocks.getServerCapabilities.mockReturnValue(null)
  })
})
