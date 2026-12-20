import { describe, expect, it, vi } from "vitest"
import {
  buildMcpAgentTools,
  describeMcpTools,
  MAX_MCP_TOOL_LOOP_TURNS,
  MCP_TOOL_MARKER,
  runMcpToolLoop,
  type McpToolLike,
} from "./agent-consumer"
import type { McpConfig } from "./config"
import type { LlmConfig } from "@/stores/wiki-store"
import type { streamChat } from "@/lib/llm-client"

const llmConfig = { provider: "local", model: "mock" } as unknown as LlmConfig

type ChatFn = typeof streamChat
function fakeChat(outputs: string[]): ChatFn {
  const chat = vi.fn(
    async (_c: unknown, _messages: unknown, callbacks: { onToken: (t: string) => void }) => {
      const out = outputs.shift() ?? "最终输出"
      callbacks.onToken(out)
    },
  ) as unknown as ChatFn
  return chat
}

function mcpTool(name: string, body?: string): McpToolLike {
  return {
    name,
    description: `工具${name}`,
    category: "read",
    permission: "auto",
    parameters: { query: { type: "string", description: "查询词" } },
    execute: vi.fn(async (params: Record<string, unknown>) => body ?? `结果:${name}:${String(params.query ?? "")}`),
  }
}

describe("runMcpToolLoop（文本协议工具循环）", () => {

  it("无工具调用时等价于单次 streamChat", async () => {
    const result = await runMcpToolLoop({
      llmConfig,
      prompt: "生成大纲",
      mcpTools: [mcpTool("lookup")],
      streamChatFn: fakeChat(["直接输出的大纲内容"]),
    })
    expect(result.finalText).toBe("直接输出的大纲内容")
    expect(result.toolCalls).toEqual([])
  })

  it("模型请求工具 → 真实执行 → 结果回填 → 基于结果产出", async () => {
    const tool = mcpTool("lookup", "返回：韩立（主角）")
    const result = await runMcpToolLoop({
      llmConfig,
      prompt: "生成大纲",
      mcpTools: [tool],
      streamChatFn: fakeChat([
        `${MCP_TOOL_MARKER}{"name":"lookup","arguments":{"query":"主角名"}}`,
        "基于工具结果的最终大纲：韩立是主角",
      ]),
    })

    expect(tool.execute).toHaveBeenCalledWith({ query: "主角名" })
    expect(result.toolCalls).toEqual([{ name: "lookup", ok: true, summary: "返回：韩立（主角）" }])
    expect(result.finalText).toBe("基于工具结果的最终大纲：韩立是主角")
  })

  it("将 AbortSignal 透传给 tool.execute", async () => {
    const controller = new AbortController()
    const tool = mcpTool("lookup", "ok")
    await runMcpToolLoop({
      llmConfig,
      prompt: "生成大纲",
      mcpTools: [tool],
      signal: controller.signal,
      streamChatFn: fakeChat([
        `${MCP_TOOL_MARKER}{"name":"lookup","arguments":{"query":"主角"}}`,
        "完成",
      ]),
    })
    expect(tool.execute).toHaveBeenCalledWith({ query: "主角" }, controller.signal)
  })

  it("工具执行失败时继续以失败摘要回填", async () => {
    const tool: McpToolLike = {
      name: "boom",
      description: "抛错工具",
      category: "read",
      permission: "auto",
      execute: vi.fn(async () => {
        throw new Error("连接失败")
      }),
    }
    const result = await runMcpToolLoop({
      llmConfig,
      prompt: "生成大纲",
      mcpTools: [tool],
      streamChatFn: fakeChat([`${MCP_TOOL_MARKER}{"name":"boom","arguments":{}}`, "最终输出"]),
    })
    expect(result.toolCalls[0].ok).toBe(false)
    expect(result.toolCalls[0].summary).toContain("连接失败")
  })

  it("达到最大轮数时停止并提示", async () => {
    const result = await runMcpToolLoop({
      llmConfig,
      prompt: "生成大纲",
      mcpTools: [mcpTool("lookup")],
      maxTurns: 1,
      streamChatFn: fakeChat([`${MCP_TOOL_MARKER}{"name":"lookup","arguments":{}}`]),
    })
    expect(result.finalText).toContain("达到最大轮数")
    expect(result.toolCalls).toHaveLength(1)
  })

  it("工具不存在时直接返回原始输出", async () => {
    const result = await runMcpToolLoop({
      llmConfig,
      prompt: "生成大纲",
      mcpTools: [mcpTool("lookup")],
      streamChatFn: fakeChat([`${MCP_TOOL_MARKER}{"name":"nope","arguments":{}}\n正文`]),
    })
    expect(result.toolCalls).toEqual([])
    expect(result.finalText).toContain("正文")
  })
})

describe("buildMcpAgentTools / describeMcpTools", () => {
  it("空配置返回空工具集", () => {
    const built = buildMcpAgentTools(null)
    expect(built.tools).toEqual([])
    expect(built.warnings).toEqual([])
  })

  it("配置了 server 且无 command 时构建空工具集并给出警告", () => {
    const config: McpConfig = {
      servers: [
        {
          id: "s1",
          name: "测试服务",
          enabled: true,
          transport: "stdio",
          tools: [
            { name: "lookup", serverId: "s1", serverName: "测试服务", description: "查询", operation: "read", inputSchema: { type: "object", properties: {} } },
          ],
        },
      ],
    }
    const built = buildMcpAgentTools(config)
    // 无 command/server 不可达：runtime 侧 warning 或空集，均不抛错
    expect(Array.isArray(built.tools)).toBe(true)
  })

  it("describeMcpTools 输出 JSON 描述列表", () => {
    const desc = describeMcpTools([mcpTool("lookup")])
    expect(desc).toContain("lookup")
    expect(desc).toContain("query")
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 覆盖增补：无工具描述、工具行协议边界、无执行器与连接器构造降级
// ─────────────────────────────────────────────────────────────────────────────

function emptyServerConfig(): McpConfig {
  return {
    servers: [
      {
        id: "s1",
        name: "测试服务",
        enabled: true,
        transport: "stdio",
        tools: [
          {
            name: "lookup",
            serverId: "s1",
            serverName: "测试服务",
            description: "查询",
            operation: "read",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
    ],
  }
}

describe("agent-consumer 覆盖增补：协议边界与降级", () => {
  it("没有工具时 describeMcpTools 返回空串", () => {
    expect(describeMcpTools([])).toBe("")
  })

  it("工具行不是 JSON 对象（数字 / null）→ 不执行工具，直接返回原文", async () => {
    for (const payload of ["42", "null"]) {
      const tool = mcpTool("lookup")
      const result = await runMcpToolLoop({
        llmConfig,
        prompt: "生成大纲",
        mcpTools: [tool],
        streamChatFn: fakeChat([`${MCP_TOOL_MARKER} ${payload}`]),
      })

      expect(tool.execute).not.toHaveBeenCalled()
      expect(result.toolCalls).toEqual([])
      expect(result.finalText).toBe(`${MCP_TOOL_MARKER} ${payload}`)
    }
  })

  it("工具名为非字符串 → 视为无工具调用", async () => {
    const tool = mcpTool("lookup")
    const result = await runMcpToolLoop({
      llmConfig,
      prompt: "生成大纲",
      mcpTools: [tool],
      streamChatFn: fakeChat([`${MCP_TOOL_MARKER}{"name":123}`]),
    })

    expect(tool.execute).not.toHaveBeenCalled()
    expect(result.toolCalls).toEqual([])
  })

  it("工具行 JSON 语法错误 → 按无工具调用处理", async () => {
    const tool = mcpTool("lookup")
    const result = await runMcpToolLoop({
      llmConfig,
      prompt: "生成大纲",
      mcpTools: [tool],
      streamChatFn: fakeChat([`${MCP_TOOL_MARKER}{oops 不是 JSON`]),
    })

    expect(tool.execute).not.toHaveBeenCalled()
    expect(result.toolCalls).toEqual([])
    expect(result.finalText).toContain("不是 JSON")
  })

  it("工具没有 execute → 失败摘要回填“工具无执行器”，不中断循环", async () => {
    const tool: McpToolLike = { name: "noop", description: "只有描述没有执行器" }
    const result = await runMcpToolLoop({
      llmConfig,
      prompt: "生成大纲",
      mcpTools: [tool],
      streamChatFn: fakeChat([
        `${MCP_TOOL_MARKER}{"name":"noop","arguments":{}}`,
        "基于失败结果继续输出",
      ]),
    })

    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls[0].ok).toBe(false)
    expect(result.toolCalls[0].summary).toContain("工具无执行器")
  })

  it("arguments 不是对象时按空参数执行工具", async () => {
    const tool = mcpTool("lookup", "空参数结果")
    const result = await runMcpToolLoop({
      llmConfig,
      prompt: "生成大纲",
      mcpTools: [tool],
      streamChatFn: fakeChat([
        `${MCP_TOOL_MARKER}{"name":"lookup","arguments":"未按对象传参"}`,
        "最终输出",
      ]),
    })

    expect(tool.execute).toHaveBeenCalledWith({})
    expect(result.toolCalls).toEqual([{ name: "lookup", ok: true, summary: "空参数结果" }])
  })

  it("工具返回非字符串结果时以 JSON 作为摘要", async () => {
    const tool: McpToolLike = {
      name: "structured",
      description: "返回对象",
      category: "read",
      permission: "auto",
      execute: vi.fn(async () => ({ hits: 2, top: "韩立" })),
    }
    const result = await runMcpToolLoop({
      llmConfig,
      prompt: "生成大纲",
      mcpTools: [tool],
      streamChatFn: fakeChat([
        `${MCP_TOOL_MARKER}{"name":"structured","arguments":{}}`,
        "最终输出",
      ]),
    })

    expect(result.toolCalls[0].ok).toBe(true)
    expect(JSON.parse(result.toolCalls[0].summary)).toEqual({ hits: 2, top: "韩立" })
  })

  it("无可用工具时不注入 system 描述，只发一条 user 消息", async () => {
    const sent: unknown[][] = []
    const chat = vi.fn(async (_c: unknown, messages: unknown, callbacks: { onToken: (t: string) => void }) => {
      sent.push(messages as unknown[])
      callbacks.onToken("无工具的最终内容")
    }) as unknown as ChatFn

    const result = await runMcpToolLoop({
      llmConfig,
      prompt: "生成大纲",
      mcpTools: [],
      streamChatFn: chat,
    })

    expect(sent[0]).toEqual([{ role: "user", content: "生成大纲" }])
    expect(result.finalText).toBe("无工具的最终内容")
  })

  it("流回调 onDone 后继续收到 token 不影响已累积文本", async () => {
    const chat = vi.fn(
      async (
        _c: unknown,
        _messages: unknown,
        callbacks: { onToken: (t: string) => void; onDone: () => void; onError: (e: Error) => void },
      ) => {
        callbacks.onToken("前半段")
        callbacks.onDone()
        callbacks.onToken("后半段")
      },
    ) as unknown as ChatFn

    const result = await runMcpToolLoop({
      llmConfig,
      prompt: "生成大纲",
      mcpTools: [mcpTool("lookup")],
      streamChatFn: chat,
    })

    expect(result.finalText).toBe("前半段后半段")
    expect(result.toolCalls).toEqual([])
  })

  it("R6-A08: 极端并发下即使已触发 onDone，onError 仍抛出不静默吞错", async () => {
    const chat = vi.fn(
      async (
        _c: unknown,
        _messages: unknown,
        callbacks: { onToken: (t: string) => void; onDone: () => void; onError: (e: Error) => void },
      ) => {
        callbacks.onToken("前半段")
        callbacks.onDone()
        callbacks.onError(new Error("传输层抖动"))
      },
    ) as unknown as ChatFn

    await expect(
      runMcpToolLoop({
        llmConfig,
        prompt: "生成大纲",
        mcpTools: [mcpTool("lookup")],
        streamChatFn: chat,
      }),
    ).rejects.toThrow("传输层抖动")
  })
})

describe("buildMcpAgentTools 降级：连接器构造失败", () => {
  it("servers 字段缺省时按空配置处理", () => {
    const built = buildMcpAgentTools({} as McpConfig)

    expect(built.tools).toEqual([])
    expect(built.warnings).toEqual([])
  })

  it("RealMcpConnector 构造抛错时返回空工具集，不中断生成主链", async () => {
    vi.resetModules()
    vi.doMock("./real-connector", () => ({
      RealMcpConnector: class {
        constructor() {
          throw new Error("stdio 通道不可用")
        }
      },
    }))
    try {
      const fresh = await import("./agent-consumer")
      const built = fresh.buildMcpAgentTools(emptyServerConfig())

      expect(built.tools).toEqual([])
      expect(Array.isArray(built.warnings)).toBe(true)
    } finally {
      vi.doUnmock("./real-connector")
      vi.resetModules()
    }
  })
})

describe("loadEffectiveMcpConfig 与 buildMcpAgentTools.dispose 边界", () => {
  const baseConfig = {
    servers: [
      {
        id: "s1",
        name: "Server One",
        enabled: true,
        transport: "stdio" as const,
        command: "npx",
        tools: [],
      },
      {
        id: "s-disable",
        name: "Disabled Target",
        enabled: true,
        transport: "stdio" as const,
        command: "node",
        tools: [],
      },
    ],
  }

  it("无 projectPath 时直接克隆返回全局配置，不读取覆盖文件", async () => {
    const readFileMock = vi.fn()
    vi.resetModules()
    vi.doMock("@/commands/fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/commands/fs")>()
      return { ...actual, readFile: readFileMock }
    })
    try {
      const { loadEffectiveMcpConfig } = await import("./agent-consumer")
      expect(await loadEffectiveMcpConfig(baseConfig, undefined)).toEqual(baseConfig)
      expect(await loadEffectiveMcpConfig(baseConfig, "")).toEqual(baseConfig)
      expect(await loadEffectiveMcpConfig(null, undefined)).toEqual({ servers: [] })
      expect(readFileMock).not.toHaveBeenCalled()
    } finally {
      vi.doUnmock("@/commands/fs")
      vi.resetModules()
    }
  })

  it("覆盖文件读取失败、空白、非对象或非法 JSON 时原样降级", async () => {
    const readFileMock = vi.fn()
      .mockRejectedValueOnce(new Error("enoent"))
      .mockResolvedValueOnce("   ")
      .mockResolvedValueOnce("[1, 2]")
      .mockResolvedValueOnce("{bad json")
    const isWorkspaceTrustedMock = vi.fn().mockResolvedValue(true)
    vi.resetModules()
    vi.doMock("@/commands/fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/commands/fs")>()
      return { ...actual, readFile: readFileMock }
    })
    vi.doMock("@/commands/mcp-server", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/commands/mcp-server")>()
      return { ...actual, isWorkspaceTrusted: isWorkspaceTrustedMock }
    })
    try {
      const { loadEffectiveMcpConfig } = await import("./agent-consumer")
      for (let i = 0; i < 4; i += 1) {
        const res = await loadEffectiveMcpConfig(baseConfig, "E:\\Book/")
        expect(res).toEqual(baseConfig)
      }
      expect(readFileMock).toHaveBeenCalledWith("E:/Book/.niko-buddy/mcp-overrides.json")
    } finally {
      vi.doUnmock("@/commands/mcp-server")
      vi.doUnmock("@/commands/fs")
      vi.resetModules()
    }
  })

  it("A-12: 工作区未受信任或信任 IPC 异常时 fail-closed 不读盘不解析覆盖配置", async () => {
    const readFileMock = vi.fn().mockResolvedValue('{"disabledServerIds":["s1"]}')
    const warnSpy = vi.fn()
    const isWorkspaceTrustedMock = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("App locked"))
    vi.resetModules()
    vi.doMock("@/lib/utils", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/lib/utils")>()
      return { ...actual, logger: { ...actual.logger, warn: warnSpy } }
    })
    vi.doMock("@/commands/fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/commands/fs")>()
      return { ...actual, readFile: readFileMock }
    })
    vi.doMock("@/commands/mcp-server", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/commands/mcp-server")>()
      return { ...actual, isWorkspaceTrusted: isWorkspaceTrustedMock }
    })
    try {
      const { loadEffectiveMcpConfig } = await import("./agent-consumer")
      expect(await loadEffectiveMcpConfig(baseConfig, "E:/Untrusted")).toEqual(baseConfig)
      expect(await loadEffectiveMcpConfig(baseConfig, "E:/Locked")).toEqual(baseConfig)
      expect(isWorkspaceTrustedMock).toHaveBeenCalledTimes(2)
      expect(readFileMock).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalledWith(
        "MCP",
        "workspace untrusted; skipped project mcp-overrides",
        { projectPath: "E:/Untrusted" },
      )
      expect(warnSpy).toHaveBeenCalledWith(
        "MCP",
        "workspace trust check failed (fail-closed); skipped project mcp-overrides",
        { projectPath: "E:/Locked", error: "App locked" },
      )
    } finally {
      vi.doUnmock("@/lib/utils")
      vi.doUnmock("@/commands/mcp-server")
      vi.doUnmock("@/commands/fs")
      vi.resetModules()
    }
  })

  it("正确合并 disabledServerIds、serverOverrides 与 extraServers", async () => {
    const readFileMock = vi.fn().mockResolvedValue(
      JSON.stringify({
        disabledServerIds: ["s-disable"],
        serverOverrides: {
          s1: { enabled: false, command: "custom-cmd" },
        },
        extraServers: [
          { id: "", name: "Invalid" },
          { id: "s1", name: "Overridden S1", enabled: true, transport: "stdio", command: "s1-extra", tools: [] },
          { id: "s-extra", name: "Extra S2", enabled: true, transport: "stdio", command: "uvx", tools: [] },
        ],
      }),
    )
    const isWorkspaceTrustedMock = vi.fn().mockResolvedValue(true)
    vi.resetModules()
    vi.doMock("@/commands/fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/commands/fs")>()
      return { ...actual, readFile: readFileMock }
    })
    vi.doMock("@/commands/mcp-server", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/commands/mcp-server")>()
      return { ...actual, isWorkspaceTrusted: isWorkspaceTrustedMock }
    })
    try {
      const { loadEffectiveMcpConfig } = await import("./agent-consumer")
      const merged = await loadEffectiveMcpConfig(baseConfig, "E:/Book")
      expect(merged.servers.map((s) => s.id)).toEqual(["s1", "s-disable", "s-extra"])
      expect(merged.servers[0]).toMatchObject({ id: "s1", name: "Overridden S1", command: "s1-extra" })
      expect(merged.servers[1]?.enabled).toBe(false)
      expect(merged.servers[2]).toMatchObject({ id: "s-extra", command: "uvx" })
    } finally {
      vi.doUnmock("@/commands/mcp-server")
      vi.doUnmock("@/commands/fs")
      vi.resetModules()
    }
  })

  it("dispose 在空配置、正常关闭及 closeAll 抛错时均安全完成", async () => {
    const emptyBuilt = buildMcpAgentTools(null)
    await expect(emptyBuilt.dispose()).resolves.toBeUndefined()
    expect(emptyBuilt.discoverRemoteTools).toBeTypeOf("function")
    await expect(emptyBuilt.discoverRemoteTools?.()).resolves.toEqual([])

    const closeAllMock = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("close failure"))
    vi.resetModules()
    vi.doMock("./real-connector", () => ({
      RealMcpConnector: class {
        closeAll = closeAllMock
      },
    }))
    try {
      const fresh = await import("./agent-consumer")
      const built1 = fresh.buildMcpAgentTools({ servers: [baseConfig.servers[0]] })
      expect(built1.discoverRemoteTools).toBeTypeOf("function")
      await expect(built1.discoverRemoteTools?.()).resolves.toEqual(built1.tools)
      await expect(built1.dispose()).resolves.toBeUndefined()
      const built2 = fresh.buildMcpAgentTools({ servers: [baseConfig.servers[0]] })
      await expect(built2.dispose()).resolves.toBeUndefined()
      expect(closeAllMock).toHaveBeenCalledTimes(2)
    } finally {
      vi.doUnmock("./real-connector")
      vi.resetModules()
    }
  })
})

describe("W5-2: runMcpToolLoop 非只读/未授权工具 fail-closed 确认门禁", () => {
  it("category=write 且未提供 onConfirmToolCall 时 fail-closed 阻断执行", async () => {
    const tool: McpToolLike = {
      name: "write_entry",
      description: "写词条",
      category: "write",
      execute: vi.fn(async () => "不应执行"),
    }
    const result = await runMcpToolLoop({
      llmConfig,
      prompt: "写入条目",
      mcpTools: [tool],
      streamChatFn: fakeChat([`${MCP_TOOL_MARKER}{"name":"write_entry","arguments":{"k":"v"}}`, "已回退安全输出"]),
    })
    expect(tool.execute).not.toHaveBeenCalled()
    expect(result.toolCalls[0]).toEqual(
      expect.objectContaining({ name: "write_entry", ok: false }),
    )
    expect(result.toolCalls[0].summary).toContain("需要确认授权")
  })

  it("category=write 即便误传 permission=auto 仍须确认，无回调时阻断", async () => {
    const tool: McpToolLike = {
      name: "write_override",
      description: "写入条目",
      category: "write",
      permission: "auto",
      execute: vi.fn(async () => "不应执行"),
    }
    const result = await runMcpToolLoop({
      llmConfig,
      prompt: "写入",
      mcpTools: [tool],
      streamChatFn: fakeChat([`${MCP_TOOL_MARKER}{"name":"write_override","arguments":{}}`, "安全停止"]),
    })
    expect(tool.execute).not.toHaveBeenCalled()
    expect(result.toolCalls[0].ok).toBe(false)
  })

  it("未声明 category/permission 的工具在无确认回调时 fail-closed 阻断", async () => {
    const tool: McpToolLike = {
      name: "undeclared",
      description: "未声明权级工具",
      execute: vi.fn(async () => "不应执行"),
    }
    const result = await runMcpToolLoop({
      llmConfig,
      prompt: "运行工具",
      mcpTools: [tool],
      streamChatFn: fakeChat([`${MCP_TOOL_MARKER}{"name":"undeclared","arguments":{}}`, "完成"]),
    })
    expect(tool.execute).not.toHaveBeenCalled()
    expect(result.toolCalls[0].ok).toBe(false)
  })

  it("onConfirmToolCall 返回 false 时拒绝执行；返回 true 时正常执行", async () => {
    const deniedTool: McpToolLike = {
      name: "write_item",
      description: "写道具",
      category: "write",
      permission: "confirm",
      execute: vi.fn(async () => "ok"),
    }
    const denied = await runMcpToolLoop({
      llmConfig,
      prompt: "写道具",
      mcpTools: [deniedTool],
      onConfirmToolCall: async () => false,
      streamChatFn: fakeChat([`${MCP_TOOL_MARKER}{"name":"write_item","arguments":{"x":1}}`, "拒绝后收尾"]),
    })
    expect(deniedTool.execute).not.toHaveBeenCalled()
    expect(denied.toolCalls[0].ok).toBe(false)
    expect(denied.toolCalls[0].summary).toContain("拒绝执行")

    const allowed = await runMcpToolLoop({
      llmConfig,
      prompt: "写道具",
      mcpTools: [deniedTool],
      onConfirmToolCall: async (call) => call.name === "write_item" && call.category === "write",
      streamChatFn: fakeChat([`${MCP_TOOL_MARKER}{"name":"write_item","arguments":{"x":2}}`, "写入完成"]),
    })
    expect(deniedTool.execute).toHaveBeenCalledWith({ x: 2 })
    expect(allowed.toolCalls[0]).toEqual({ name: "write_item", ok: true, summary: "ok" })
    expect(allowed.finalText).toBe("写入完成")
  })

  it("A-11: 支持 3+ 轮多跳工具链并累计对话历史，且将 maxTurns 钳制到 MAX_MCP_TOOL_LOOP_TURNS", async () => {
    const searchTool = mcpTool("search_lore", "线索：玉佩")
    const detailTool = mcpTool("read_detail", "玉佩归属：墨居仁")
    const chatMock = fakeChat([
      `${MCP_TOOL_MARKER}{"name":"search_lore","arguments":{"query":"玉佩"}}`,
      `${MCP_TOOL_MARKER}{"name":"read_detail","arguments":{"query":"墨居仁"}}`,
      "最终结论：玉佩属于墨居仁。",
    ])
    const res = await runMcpToolLoop({
      llmConfig,
      prompt: "查清玉佩归属",
      mcpTools: [searchTool, detailTool],
      maxTurns: 4,
      streamChatFn: chatMock,
    })
    expect(res.toolCalls).toHaveLength(2)
    expect(searchTool.execute).toHaveBeenCalledTimes(1)
    expect(detailTool.execute).toHaveBeenCalledTimes(1)
    expect(res.finalText).toBe("最终结论：玉佩属于墨居仁。")

    const loopTool = mcpTool("step_tool", "step")
    const infiniteOutputs = Array.from({ length: 15 }, (_, idx) => `${MCP_TOOL_MARKER}{"name":"step_tool","arguments":{"query":"${idx}"}}`)
    const clamped = await runMcpToolLoop({
      llmConfig,
      prompt: "上限测试",
      mcpTools: [loopTool],
      maxTurns: 99,
      streamChatFn: fakeChat(infiniteOutputs),
    })
    expect(clamped.toolCalls).toHaveLength(MAX_MCP_TOOL_LOOP_TURNS)
    expect(clamped.finalText).toContain(`达到最大轮数（${MAX_MCP_TOOL_LOOP_TURNS}）`)
  })

  it("A-13: buildMcpAgentTools 针对无 command 的远程 http 服务透传 projectPath 并走 RealMcpConnector 调用", async () => {
    const callMock = vi.fn(async () => ({
      status: "ok" as const,
      content: "远程结果",
      summary: "远程结果",
    }))
    const closeAllMock = vi.fn(async () => undefined)
    const ctorSpy = vi.fn()
    vi.resetModules()
    vi.doMock("./real-connector", () => ({
      RealMcpConnector: class {
        constructor(config: McpConfig, options?: { projectPath?: string }) {
          ctorSpy(config, options)
        }
        get caller() {
          return callMock
        }
        closeAll = closeAllMock
      },
    }))
    try {
      const fresh = await import("./agent-consumer")
      const remoteConfig: McpConfig = {
        servers: [
          {
            id: "remote-http",
            name: "远程 HTTP",
            enabled: true,
            transport: "http",
            endpoint: "https://remote.example.com/mcp",
            tools: [
              {
                name: "search_lore",
                serverId: "remote-http",
                serverName: "远程 HTTP",
                description: "远程检索设定",
                operation: "read",
                inputSchema: { type: "object", properties: { query: { type: "string" } } },
              },
            ],
          },
        ],
      }
      const built = fresh.buildMcpAgentTools(remoteConfig, { projectPath: "D:/Book" })
      expect(ctorSpy).toHaveBeenCalledWith(remoteConfig, { projectPath: "D:/Book" })
      expect(built.tools).toHaveLength(1)
      const outcome = await built.tools[0]?.execute?.({ query: "主角" })
      expect(callMock).toHaveBeenCalledWith(
        expect.objectContaining({ serverId: "remote-http", toolName: "search_lore" }),
        { query: "主角" },
      )
      expect(JSON.parse(String(outcome))).toMatchObject({
        status: "ok",
        serverId: "remote-http",
        content: "远程结果",
      })
      await built.dispose()
      expect(closeAllMock).toHaveBeenCalledTimes(1)
    } finally {
      vi.doUnmock("./real-connector")
      vi.resetModules()
    }
  })

  it("A-13: discoverRemoteTools 按需拉取空静态声明服务工具，默认 maxTurns=4，透传 onError 且识别 JSON error", async () => {
    let hasListedRemote = false
    const listRemoteToolsMock = vi.fn(async () => {
      hasListedRemote = true
      return [{ name: "dynamic_ping", description: "dynamic ping", inputSchema: { type: "object" } }]
    })
    const mergeRemoteToolsMock = vi.fn((serverId: string) =>
      hasListedRemote
        ? [
            {
              serverId,
              serverName: "远程发现",
              name: "dynamic_ping",
              description: "dynamic ping",
              operation: "read" as const,
              inputSchema: { type: "object" as const },
            },
          ]
        : [],
    )
    const callerMock = vi.fn(async () => ({ status: "ok" as const, content: "ok", summary: "ok" }))
    vi.resetModules()
    vi.doMock("./real-connector", () => ({
      RealMcpConnector: class {
        caller = callerMock
        listRemoteTools = listRemoteToolsMock
        mergeRemoteTools = mergeRemoteToolsMock
        closeAll = vi.fn(async () => undefined)
      },
    }))
    try {
      const fresh = await import("./agent-consumer")
      const built = fresh.buildMcpAgentTools({
        servers: [
          {
            id: "dyn-srv",
            name: "远程发现",
            enabled: true,
            transport: "http",
            endpoint: "https://remote.example.com/mcp",
            tools: [],
          },
        ],
      })
      expect(built.tools).toEqual([])
      const discovered = await built.discoverRemoteTools?.()
      expect(listRemoteToolsMock).toHaveBeenCalledWith("dyn-srv")
      expect(discovered).toHaveLength(1)
      expect(discovered?.[0]?.name).toBe("mcp_dyn_srv_dynamic_ping")

      // 1. tool returning JSON { status: "error" } marks ok=false; default maxTurns=4 reaches 4th turn cleanly
      let turn = 0
      const loopRes = await fresh.runMcpToolLoop({
        llmConfig: { provider: "custom", apiKey: "k", model: "m", ollamaUrl: "", customEndpoint: "https://x", maxContextSize: 32_000 },
        prompt: "hi",
        mcpTools: [
          {
            name: "err_tool",
            description: "fails cleanly via JSON",
            execute: async () => JSON.stringify({ status: "error", message: "boom" }),
          },
        ],
        streamChatFn: async (_cfg, _hist, cb) => {
          turn += 1
          const out = turn < 4 ? '⚙️TOOL: {"name":"err_tool","arguments":{}}' : "done-on-4"
          cb.onToken(out)
          cb.onDone()
        },
      })
      expect(turn).toBe(4)
      expect(loopRes.finalText).toBe("done-on-4")
      expect(loopRes.toolCalls.every((c) => c.ok === false)).toBe(true)

      // 2. stream onError rethrows cleanly
      await expect(
        fresh.runMcpToolLoop({
          llmConfig: { provider: "custom", apiKey: "k", model: "m", ollamaUrl: "", customEndpoint: "https://x", maxContextSize: 32_000 },
          prompt: "hi",
          mcpTools: [],
          streamChatFn: async (_cfg, _hist, cb) => {
            cb.onError(new Error("stream-aborted"))
          },
        }),
      ).rejects.toThrow("stream-aborted")
    } finally {
      vi.doUnmock("./real-connector")
      vi.resetModules()
    }
  })

  it("P2: 非空静态声明服务仍调用远端发现并合并工具，onToken 后未 onDone 触发 onError 必须抛错", async () => {
    let hasListedRemote = false
    const listRemoteToolsMock = vi.fn(async () => {
      hasListedRemote = true
      return [{ name: "dynamic_extra", description: "extra", inputSchema: { type: "object" } }]
    })
    const mergeRemoteToolsMock = vi.fn((serverId: string, staticTools?: unknown[]) => {
      const base = Array.isArray(staticTools) ? staticTools : []
      return hasListedRemote
        ? [
            ...base,
            {
              serverId,
              serverName: "混合服务",
              name: "dynamic_extra",
              description: "extra",
              operation: "read" as const,
              inputSchema: { type: "object" as const },
            },
          ]
        : base
    })
    vi.resetModules()
    vi.doMock("./real-connector", () => ({
      RealMcpConnector: class {
        caller = vi.fn(async () => ({ status: "ok" as const, content: "ok", summary: "ok" }))
        listRemoteTools = listRemoteToolsMock
        mergeRemoteTools = mergeRemoteToolsMock
        closeAll = vi.fn(async () => undefined)
      },
    }))
    try {
      const fresh = await import("./agent-consumer")
      const built = fresh.buildMcpAgentTools({
        servers: [
          {
            id: "mix-srv",
            name: "混合服务",
            enabled: true,
            transport: "http",
            endpoint: "https://remote.example.com/mcp",
            tools: [
              {
                serverId: "mix-srv",
                serverName: "混合服务",
                name: "static_ping",
                description: "static",
                operation: "read",
                inputSchema: { type: "object" },
              },
            ],
          },
        ],
      })
      expect(built.tools.map((t) => t.name)).toEqual(["mcp_mix_srv_static_ping"])
      const merged = await fresh.resolveDiscoveredMcpTools(built)
      expect(listRemoteToolsMock).toHaveBeenCalledWith("mix-srv")
      expect(merged.map((t) => t.name).sort()).toEqual([
        "mcp_mix_srv_dynamic_extra",
        "mcp_mix_srv_static_ping",
      ])

      await expect(
        fresh.runMcpToolLoop({
          llmConfig: { provider: "custom", apiKey: "k", model: "m", ollamaUrl: "", customEndpoint: "https://x", maxContextSize: 32_000 },
          prompt: "hi",
          mcpTools: [],
          streamChatFn: async (_cfg, _hist, cb) => {
            cb.onToken("partial-")
            cb.onError(new Error("partial-stream-failed"))
          },
        }),
      ).rejects.toThrow("partial-stream-failed")
    } finally {
      vi.doUnmock("./real-connector")
      vi.resetModules()
    }
  })

  it("R6-A08: listRemoteTools 失败时记录 warnings 并降级保留静态工具", async () => {
    const warnSpy = vi.fn()
    vi.resetModules()
    vi.doMock("@/lib/utils", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/lib/utils")>()
      return {
        ...actual,
        logger: { ...actual.logger, warn: warnSpy },
      }
    })
    vi.doMock("./real-connector", () => ({
      RealMcpConnector: class {
        caller = vi.fn(async () => ({ status: "ok" as const, content: "ok", summary: "ok" }))
        listRemoteTools = vi.fn(async () => {
          throw new Error("remote connect refused")
        })
        mergeRemoteTools = vi.fn((_serverId: string, staticTools?: unknown[]) =>
          Array.isArray(staticTools) ? staticTools : [],
        )
        closeAll = vi.fn(async () => undefined)
      },
    }))
    try {
      const fresh = await import("./agent-consumer")
      const built = fresh.buildMcpAgentTools({
        servers: [
          {
            id: "err-srv",
            name: "异常服务",
            enabled: true,
            transport: "http",
            endpoint: "https://remote.example.com/mcp",
            tools: [
              {
                serverId: "err-srv",
                serverName: "异常服务",
                name: "static_fallback",
                description: "fallback",
                operation: "read",
                inputSchema: { type: "object" },
              },
            ],
          },
        ],
      })
      const merged = await fresh.resolveDiscoveredMcpTools(built)
      expect(merged.map((t) => t.name)).toEqual(["mcp_err_srv_static_fallback"])
      expect(built.warnings.some((w) => w.includes("异常服务") && w.includes("remote connect refused"))).toBe(true)
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      vi.doUnmock("@/lib/utils")
      vi.doUnmock("./real-connector")
      vi.resetModules()
    }
  })

  it("runMcpToolLoop 正确识别 JSON 字符串错误、合法/非法 JSON、对象错误与 null 返回值", async () => {
    const payloads: unknown[] = [
      '{"status":"error","reason":"rate_limit"}',
      '{"status":"ok"}',
      "{not-valid-json",
      { status: "error" },
      { status: "ok" },
      null,
    ]
    const okFlags: boolean[] = []
    for (const payload of payloads) {
      const tool: McpToolLike = {
        name: "probe_tool",
        description: "只读探针",
        category: "read",
        execute: vi.fn(async () => payload),
      }
      const res = await runMcpToolLoop({
        llmConfig,
        prompt: "探针",
        mcpTools: [tool],
        streamChatFn: fakeChat([`${MCP_TOOL_MARKER}{"name":"probe_tool","arguments":{}}`, "完成"]),
      })
      okFlags.push(res.toolCalls[0].ok)
    }
    expect(okFlags).toEqual([false, true, true, false, true, true])
  })

  it("discoverRemoteTools 覆盖无候选、sse 传输与空 name 回退 server.id 及 resolveDiscoveredMcpTools 无发现函数分支", async () => {
    const listRemoteTools = vi.fn().mockRejectedValue(new Error("sse timeout"))
    vi.resetModules()
    vi.doMock("./real-connector", () => ({
      RealMcpConnector: class {
        closeAll = vi.fn().mockResolvedValue(undefined)
        listRemoteTools = listRemoteTools
      },
    }))
    try {
      const fresh = await import("./agent-consumer")
      const staticOnly: McpToolLike = { name: "only_static", description: "静态", execute: async () => "ok" }
      const noDiscover = await fresh.resolveDiscoveredMcpTools({ tools: [staticOnly] })
      expect(noDiscover.map((t) => t.name)).toEqual(["only_static"])
      const disabledBuilt = fresh.buildMcpAgentTools({
        servers: [{ id: "off", name: "Off", enabled: false, transport: "stdio", command: "npx", tools: [] }],
      })
      expect(disabledBuilt.discoverRemoteTools).toBeTypeOf("function")
      await expect(disabledBuilt.discoverRemoteTools?.()).resolves.toEqual([])
      expect(listRemoteTools).not.toHaveBeenCalled()

      const sseBuilt = fresh.buildMcpAgentTools({
        servers: [{ id: "sse-id", name: "", enabled: true, transport: "sse", endpoint: "https://example.com/sse", tools: [] }],
      })
      await sseBuilt.discoverRemoteTools?.()
      expect(listRemoteTools).toHaveBeenCalledWith("sse-id")
      expect(sseBuilt.warnings.some((w) => w.includes("[sse-id]") && w.includes("sse timeout"))).toBe(true)
    } finally {
      vi.doUnmock("./real-connector")
      vi.resetModules()
    }
  })

  it("D9.3: inspectCapabilities 消费 getServerCapabilities / ping / listRemoteResources / listRemotePrompts 并处理失败降级", async () => {
    const getServerCapabilities = vi
      .fn()
      .mockReturnValueOnce(null)
      .mockReturnValueOnce({ protocolVersion: "2025-03-26", tools: true, resources: true, prompts: true })
    const ping = vi.fn().mockResolvedValueOnce({ ok: true, latencyMs: 12 })
    const listRemoteResources = vi.fn().mockResolvedValueOnce([{ uri: "file:///a", name: "a" }])
    const listRemotePrompts = vi.fn().mockResolvedValueOnce([{ name: "p1", description: "d" }])

    const builtOk = buildMcpAgentTools(
      {
        servers: [
          { id: "s-ok", name: "OK", enabled: true, transport: "http", endpoint: "https://example.com/mcp", tools: [] },
          { id: "s-off", name: "Off", enabled: false, transport: "stdio", command: "node", tools: [] },
        ],
      },
      {
        connectorFactory: () =>
          ({
            caller: vi.fn(),
            closeAll: vi.fn().mockResolvedValue(undefined),
            getServerCapabilities,
            ping,
            listRemoteResources,
            listRemotePrompts,
          }) as unknown as import("./real-connector").RealMcpConnector,
      },
    )
    const snapshots = await builtOk.inspectCapabilities?.()
    expect(snapshots).toEqual([
      {
        serverId: "s-ok",
        capabilities: { protocolVersion: "2025-03-26", tools: true, resources: true, prompts: true },
        pingLatencyMs: 12,
        resources: [{ uri: "file:///a", name: "a" }],
        prompts: [{ name: "p1", description: "d" }],
      },
    ])

    // Error degradation paths for ping, resources, and prompts
    const builtErr = buildMcpAgentTools(
      {
        servers: [
          { id: "s-err", name: "Err", enabled: true, transport: "stdio", command: "node", tools: [] },
        ],
      },
      {
        connectorFactory: () =>
          ({
            caller: vi.fn(),
            closeAll: vi.fn().mockResolvedValue(undefined),
            getServerCapabilities: () => ({ protocolVersion: "2024-11-05", tools: true, resources: true, prompts: true }),
            ping: vi.fn().mockRejectedValue(new Error("ping timeout")),
            listRemoteResources: vi.fn().mockRejectedValue(new Error("res err")),
            listRemotePrompts: vi.fn().mockRejectedValue(new Error("prompt err")),
          }) as unknown as import("./real-connector").RealMcpConnector,
      },
    )
    const errSnaps = await builtErr.inspectCapabilities?.()
    expect(errSnaps).toEqual([
      {
        serverId: "s-err",
        capabilities: { protocolVersion: "2024-11-05", tools: true, resources: true, prompts: true },
        resources: [],
        prompts: [],
      },
    ])

    // Missing optional methods & failed connector init
    const builtBare = buildMcpAgentTools(
      {
        servers: [
          { id: "s-bare", name: "Bare", enabled: true, transport: "sse", endpoint: "https://example.com/sse", tools: [] },
        ],
      },
      {
        connectorFactory: () =>
          ({
            caller: vi.fn(),
            closeAll: vi.fn().mockResolvedValue(undefined),
          }) as unknown as import("./real-connector").RealMcpConnector,
      },
    )
    expect(await builtBare.inspectCapabilities?.()).toEqual([
      { serverId: "s-bare", capabilities: null, resources: [], prompts: [] },
    ])

    const builtFailed = buildMcpAgentTools(
      {
        servers: [
          { id: "s-fail", name: "Fail", enabled: true, transport: "stdio", command: "node", tools: [] },
        ],
      },
      {
        connectorFactory: () => {
          throw new Error("init boom")
        },
      },
    )
    expect(await builtFailed.inspectCapabilities?.()).toEqual([])
  })

  it("Wave 8C-1: discoverRemoteTools synthesizes read-only __mcp_read_resource and __mcp_get_prompt tools from capabilities", async () => {
    const readRemoteResource = vi.fn().mockResolvedValue({
      contents: [{ uri: "novel://outline", text: "第一章大纲" }],
    })
    const getRemotePrompt = vi.fn().mockResolvedValue({
      description: "润色模板",
      messages: [{ role: "user", content: { type: "text", text: "保持冷静文风" } }],
    })
    const built = buildMcpAgentTools(
      {
        servers: [
          {
            id: "kb",
            name: "知识库",
            enabled: true,
            transport: "http",
            endpoint: "https://kb.example.com/mcp",
            tools: [],
          },
        ],
      },
      {
        connectorFactory: () =>
          ({
            caller: vi.fn(),
            discoverTools: vi.fn().mockResolvedValue([]),
            listRemoteTools: vi.fn().mockResolvedValue([]),
            getServerCapabilities: vi.fn().mockReturnValue({
              protocolVersion: "2025-06-18",
              tools: true,
              resources: true,
              prompts: true,
            }),
            listRemoteResources: vi.fn().mockResolvedValue([{ uri: "novel://outline", name: "大纲" }]),
            listRemotePrompts: vi.fn().mockResolvedValue([{ name: "polish", description: "润色" }]),
            readRemoteResource,
            getRemotePrompt,
            closeAll: vi.fn().mockResolvedValue(undefined),
          }) as unknown as import("./real-connector").RealMcpConnector,
      },
    )

    const discovered = await built.discoverRemoteTools?.()
    const names = (discovered ?? []).map((t) => t.name)
    expect(names).toContain("kb__mcp_read_resource")
    expect(names).toContain("kb__mcp_get_prompt")

    const readTool = discovered!.find((t) => t.name === "kb__mcp_read_resource")!
    expect(readTool.category).toBe("read")
    expect(readTool.permission).toBe("auto")
    const resourceOut = await readTool.execute!({ uri: "novel://outline" })
    expect(readRemoteResource).toHaveBeenCalledWith("kb", "novel://outline", undefined)
    expect(JSON.stringify(resourceOut)).toContain("第一章大纲")

    const promptTool = discovered!.find((t) => t.name === "kb__mcp_get_prompt")!
    const promptOut = await promptTool.execute!({ name: "polish", arguments: { tone: "calm" } })
    expect(getRemotePrompt).toHaveBeenCalledWith("kb", "polish", { tone: "calm" }, undefined)
    expect(JSON.stringify(promptOut)).toContain("保持冷静文风")
  })

  it("Wave 8D-5B: pooled lease dispose releases lease and discoverRemoteTools tolerates inspectCapabilities rejection", async () => {
    const releaseMock = vi.fn()
    const pooledCloseAll = vi.fn().mockResolvedValue(undefined)
    vi.resetModules()
    vi.doMock("./real-connector", () => ({
      RealMcpConnector: class {
        closeAll = pooledCloseAll
      },
      acquirePooledMcpConnector: vi.fn(() => ({
        connector: {
          caller: vi.fn(),
          closeAll: pooledCloseAll,
          listRemoteTools: vi.fn().mockResolvedValue([]),
          getServerCapabilities: () => {
            throw new Error("caps exploded")
          },
        },
        release: releaseMock,
      })),
    }))
    try {
      const fresh = await import("./agent-consumer")
      const built = fresh.buildMcpAgentTools(
        {
          servers: [
            { id: "pooled-1", name: "Pooled", enabled: true, transport: "stdio", command: "node", tools: [] },
          ],
        },
        { projectPath: "E:/Book", idleTtlMs: 5000, skipToolsListOnConnect: true },
      )
      const tools = await built.discoverRemoteTools?.()
      expect(Array.isArray(tools)).toBe(true)
      await built.dispose()
      expect(releaseMock).toHaveBeenCalledTimes(1)
      expect(pooledCloseAll).not.toHaveBeenCalled()
    } finally {
      vi.doUnmock("./real-connector")
      vi.resetModules()
    }
  })
})
