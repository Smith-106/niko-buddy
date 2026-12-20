// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import type { StreamCallbacks } from "../llm-client"
import type { ToolCall as LlmToolCall } from "../llm-providers"
import type { AgentConfig, AgentMessage, AgentRunCallbacks, Tool } from "./types"

const mocks = vi.hoisted(() => ({
  streamChat: vi.fn(),
  accumulateOverride: vi.fn<() => LlmToolCall[] | null>(() => null),
  fallbackOverride: vi.fn<
    (args: { record: { requiredToolDiagnostics?: unknown } }) => Promise<{
      attempted: boolean
      toolName?: string
      satisfiedTools: string[]
      finalContent?: string
      error?: Error
    }> | null
  >(() => null),
}))

vi.mock("../llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../llm-client")>()
  return { ...actual, streamChat: mocks.streamChat }
})

vi.mock("./tool-call-parser", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tool-call-parser")>()
  return {
    ...actual,
    accumulateToolCalls: (deltas: Parameters<typeof actual.accumulateToolCalls>[0]) => {
      const custom = mocks.accumulateOverride()
      return custom ?? actual.accumulateToolCalls(deltas)
    },
  }
})

vi.mock("./required-tool-fallback", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./required-tool-fallback")>()
  return {
    ...actual,
    executeRequiredToolFallback: async (
      args: Parameters<typeof actual.executeRequiredToolFallback>[0],
    ) => {
      const custom = await mocks.fallbackOverride(args)
      return custom ?? actual.executeRequiredToolFallback(args)
    },
  }
})

import { AgentRunner } from "./runner"
import { ToolRegistry } from "./registry"

const llmConfig: LlmConfig = {
  provider: "openai",
  apiKey: "test-key",
  model: "gpt-4o-mini",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 128_000,
}

function makeCallbacks(): {
  callbacks: AgentRunCallbacks
  errors: Error[]
  texts: string[]
  doneCount: () => number
} {
  const errors: Error[] = []
  const texts: string[] = []
  let done = 0
  return {
    errors,
    texts,
    doneCount: () => done,
    callbacks: {
      onText: (t) => {
        texts.push(t)
      },
      onToolCall: () => {},
      onToolResult: () => {},
      onToolError: () => {},
      onToolEvent: () => {},
      onDone: () => {
        done += 1
      },
      onError: (err) => {
        errors.push(err)
      },
    },
  }
}

function makeTool(name: string, category: "read" | "write"): Tool {
  return {
    name,
    description: name,
    category,
    permission: "auto",
    parameters: {},
    execute: async () => `ok:${name}`,
  }
}

beforeEach(() => {
  mocks.streamChat.mockReset()
  mocks.accumulateOverride.mockReset()
  mocks.accumulateOverride.mockReturnValue(null)
  mocks.fallbackOverride.mockReset()
  mocks.fallbackOverride.mockReturnValue(null)
})

describe("runner.ts w30 coverage branches", () => {
  it("injectTaskContractIntoFirstUser 覆盖首条 user content 为空串分支", async () => {
    const sent: AgentMessage[][] = []
    mocks.streamChat.mockImplementationOnce(
      async (_llm: unknown, messages: AgentMessage[], cb: StreamCallbacks) => {
        sent.push(JSON.parse(JSON.stringify(messages)) as AgentMessage[])
        cb.onToken("完成")
        cb.onDone()
      },
    )

    const registry = new ToolRegistry()
    const runner = new AgentRunner()
    const { callbacks, doneCount } = makeCallbacks()
    const config: AgentConfig = {
      llmConfig,
      systemPrompt: "",
      tools: [],
      maxRounds: 2,
      taskGoal: "校验契约",
    }

    await runner.run(config, registry, [{ role: "user", content: "" }], callbacks)
    expect(doneCount()).toBe(1)
    const firstUserContent = sent[0]?.find((m) => m.role === "user")?.content
    expect(typeof firstUserContent).toBe("string")
    expect(firstUserContent).toContain("## 任务契约")
    expect(firstUserContent).toContain("校验契约")
  })

  it("applyRollingTailCacheBreakpoint / attachTailBreakpoint 覆盖多模态数组消息（无 text 块 & 含 text + 非 text 块）", async () => {
    const sent: AgentMessage[][] = []
    const reqTool = makeTool("req_tool", "read")
    const registry = new ToolRegistry()
    registry.register(reqTool)
    const runner = new AgentRunner()

    const runWithMessages = async (inputMessages: AgentMessage[]) => {
      sent.length = 0
      let call = 0
      mocks.streamChat.mockImplementation(
        async (_llm: unknown, messages: AgentMessage[], cb: StreamCallbacks) => {
          sent.push(JSON.parse(JSON.stringify(messages)) as AgentMessage[])
          call += 1
          if (call === 1) {
            // 第 0 轮返回空文本 -> 仅追加 system nudge，不追加 assistant，使第 1 轮回溯到末尾数组 user 消息
            cb.onDone()
            return
          }
          cb.onToken("结束")
          cb.onDone()
        },
      )
      const { callbacks } = makeCallbacks()
      await runner.run(
        {
          llmConfig,
          systemPrompt: "",
          tools: [reqTool],
          maxRounds: 2,
          requiredToolsOnce: ["req_tool"],
        },
        registry,
        inputMessages,
        callbacks,
      )
    }

    // 1) 末尾 user 消息全为非 text 块（首条 user 承接任务契约注入）-> lastTextIndex < 0 返回 null
    await runWithMessages([
      { role: "user", content: "前置消息" },
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
        ] as unknown as AgentMessage["content"],
      },
    ])
    expect(sent.length).toBeGreaterThanOrEqual(2)

    // 2) 单条数组 user 消息含 text 块后跟非 text 块 -> 首部注入契约文本块后，反向扫描跳过非 text 命中 index 1 并挂 cacheControl: true
    await runWithMessages([
      {
        role: "user",
        content: [
          { type: "text", text: "请看附图" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
        ] as unknown as AgentMessage["content"],
      },
    ])
    const round2User = sent[1]?.find((m) => m.role === "user")
    expect(Array.isArray(round2User?.content)).toBe(true)
    if (Array.isArray(round2User?.content)) {
      const patchedBlock = round2User.content[1] as { type: string; text?: string; cacheControl?: boolean }
      expect(patchedBlock.text).toBe("请看附图")
      expect(patchedBlock.cacheControl).toBe(true)
    }
  })

  it("attemptRequiredToolFallbackForRun 覆盖 diagnostics 缺失四路径与部分满足仍返回 unavailable", async () => {
    const toolA = makeTool("tool_a", "read")
    const toolB = makeTool("tool_b", "read")
    const registry = new ToolRegistry()
    registry.register(toolA)
    registry.register(toolB)
    const runner = new AgentRunner()

    const runFallback = async (
      mode: "unattempted" | "error" | "partial_success",
    ) => {
      mocks.fallbackOverride.mockImplementationOnce(async ({ record }) => {
        // 模拟外部 fallback 未保留诊断对象，覆盖 4 处 if (diagnostics) 假分支
        record.requiredToolDiagnostics = undefined
        if (mode === "unattempted") {
          return { attempted: false, satisfiedTools: [] }
        }
        if (mode === "error") {
          return { attempted: true, toolName: "tool_a", satisfiedTools: [], error: new Error("fb crash") }
        }
        // 仅满足 tool_a，仍缺 tool_b 且无 finalContent -> L316 返回 "unavailable"
        return { attempted: true, toolName: "tool_a", satisfiedTools: ["tool_a"] }
      })
      mocks.streamChat.mockImplementationOnce(
        async (_llm: unknown, _messages: AgentMessage[], cb: StreamCallbacks) => {
          cb.onDone()
        },
      )
      const h = makeCallbacks()
      await runner.run(
        {
          llmConfig,
          systemPrompt: "",
          tools: [toolA, toolB],
          maxRounds: 1,
          requiredToolsOnce: ["tool_a", "tool_b"],
          forceRequiredToolsImmediately: true,
        },
        registry,
        [{ role: "user", content: "执行" }],
        h.callbacks,
      )
      return h
    }

    const r1 = await runFallback("unattempted")
    expect(r1.errors).toHaveLength(1)

    const r2 = await runFallback("error")
    expect(r2.errors[0]?.message).toContain("fb crash")

    const r3 = await runFallback("partial_success")
    expect(r3.errors).toHaveLength(1)
  })

  it("recordAssistantToolCallMessage 与 executePreparedToolCalls 覆盖缺省 tool_call.id（4 条执行路径）", async () => {
    const readTool = makeTool("read_doc", "read")
    const writeTool = makeTool("write_doc", "write")
    const registry = new ToolRegistry()
    registry.register(readTool)
    registry.register(writeTool)
    const runner = new AgentRunner()

    const noIdCall = (name: string, args: string): LlmToolCall =>
      ({
        id: undefined,
        type: "function",
        function: { name, arguments: args },
      }) as unknown as LlmToolCall

    // 单轮覆盖：
    // 1. 单个 parallelSafeRead（L822）
    // 2. 串行 write 合法参数（L804）
    // 3. 串行非法 JSON 参数（L799）
    // 4. 两个连续 parallelSafeRead 并发批次（L830）
    // 全部缺省 id，同时覆盖 L705
    mocks.accumulateOverride.mockReturnValueOnce([
      noIdCall("read_doc", "{}"),
      noIdCall("write_doc", "{}"),
      noIdCall("write_doc", "{bad-json"),
      noIdCall("read_doc", "{}"),
      noIdCall("read_doc", "{}"),
    ])

    let round = 0
    mocks.streamChat.mockImplementation(
      async (_llm: unknown, _messages: AgentMessage[], cb: StreamCallbacks) => {
        round += 1
        if (round === 2) {
          cb.onToken("全部工具完成")
        }
        cb.onDone()
      },
    )

    const { callbacks, doneCount } = makeCallbacks()
    const rec = await runner.run(
      {
        llmConfig,
        systemPrompt: "",
        tools: [readTool, writeTool],
        maxRounds: 3,
      },
      registry,
      [{ role: "user", content: "调用工具" }],
      callbacks,
    )

    expect(doneCount()).toBe(1)
    expect(rec.toolCalls).toHaveLength(5)
    expect(rec.toolCalls[2]?.status).toBe("error")
  })

  it("覆盖 reasoning 显式开启但工具轮无思考内容告警、非空 roundText 以及 resolvePermission+parallelSafe 分支", async () => {
    const dynTool: Tool = {
      name: "dyn_read",
      description: "dynamic permission read",
      category: "read",
      permission: "confirm",
      parallelSafe: true,
      resolvePermission: () => "auto",
      parameters: {},
      execute: async () => "ok:dyn",
    }
    const registry = new ToolRegistry()
    registry.register(dynTool)
    const runner = new AgentRunner()

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      mocks.accumulateOverride
        .mockReturnValueOnce([
          { id: "tc-dyn-1", type: "function", function: { name: "dyn_read", arguments: "{}" } },
          { id: "tc-dyn-2", type: "function", function: { name: "dyn_read", arguments: "{}" } },
        ])
        .mockReturnValueOnce(null)

      let round = 0
      mocks.streamChat.mockImplementation(
        async (_llm: unknown, _messages: AgentMessage[], cb: StreamCallbacks) => {
          round += 1
          if (round === 1) {
            cb.onToken("先查一下")
            cb.onDone()
            return
          }
          cb.onToken("最终答案")
          cb.onDone()
        },
      )

      const { callbacks, doneCount } = makeCallbacks()
      const rec = await runner.run(
        {
          llmConfig: { ...llmConfig, reasoning: { mode: "high" } },
          systemPrompt: "",
          tools: [dynTool],
          maxRounds: 3,
        },
        registry,
        [{ role: "user", content: "测试思考告警与动态权限" }],
        callbacks,
      )

      expect(doneCount()).toBe(1)
      expect(rec.toolCalls).toHaveLength(2)
      expect(rec.toolCalls.every((c) => c.status === "done")).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("覆盖 reasoning 显式开启且工具轮携带空 roundText 与空 reasoning 时异常日志分支", async () => {
    const readTool = makeTool("quiet_read", "read")
    const registry = new ToolRegistry()
    registry.register(readTool)
    const runner = new AgentRunner()
    mocks.accumulateOverride.mockReturnValueOnce([
      { id: "tc-q1", type: "function", function: { name: "quiet_read", arguments: "{}" } },
    ])
    let round = 0
    mocks.streamChat.mockImplementation(
      async (_llm: unknown, _messages: AgentMessage[], cb: StreamCallbacks) => {
        round += 1
        if (round === 2) cb.onToken("完成")
        cb.onDone()
      },
    )
    const { callbacks, doneCount } = makeCallbacks()
    await runner.run(
      {
        llmConfig: { ...llmConfig, reasoning: { mode: "medium" } },
        systemPrompt: "",
        tools: [readTool],
        maxRounds: 2,
      },
      registry,
      [{ role: "user", content: "静默工具轮" }],
      callbacks,
    )
    expect(doneCount()).toBe(1)
  })
})
