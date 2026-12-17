import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import type { ChatMessage } from "../llm-providers"
import type { StreamCallbacks } from "../llm-client"
import { ToolRegistry } from "./registry"
import type { AgentConfig, AgentRunCallbacks, Tool } from "./types"

const streamMocks = vi.hoisted(() => ({
  streamChatManaged: vi.fn(),
}))

const breakpointMocks = vi.hoisted(() => ({
  saveTaskBreakpoint: vi.fn<(projectPath: string, bp: unknown) => Promise<void>>(),
  clearTaskBreakpoint: vi.fn<(projectPath: string) => Promise<void>>(),
}))

const budgetMocks = vi.hoisted(() => ({
  overrideNextTrim: null as ((msgs: ChatMessage[]) => ChatMessage[]) | null,
}))

const replayMocks = vi.hoisted(() => ({
  forceShouldLog: null as boolean | null,
  logReasoningReplay: vi.fn(),
}))

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(),
  writeFileAtomic: vi.fn<(path: string, content: string) => Promise<void>>(),
  fileExists: vi.fn<(path: string) => Promise<boolean>>(),
  createDirectory: vi.fn<(path: string) => Promise<void>>(),
}))

const ftsMocks = vi.hoisted(() => ({
  syncWikiFtsAfterWrite: vi.fn<(projectPath: string | undefined, paths: string[]) => Promise<void>>(),
}))

vi.mock("../llm-stream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../llm-stream")>()
  return {
    ...actual,
    streamChatManaged: (...args: unknown[]) => streamMocks.streamChatManaged(...args),
  }
})

vi.mock("./task-breakpoint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./task-breakpoint")>()
  return {
    ...actual,
    saveTaskBreakpoint: (projectPath: string, bp: unknown) =>
      breakpointMocks.saveTaskBreakpoint(projectPath, bp),
    clearTaskBreakpoint: (projectPath: string) =>
      breakpointMocks.clearTaskBreakpoint(projectPath),
  }
})

vi.mock("../chat-request-budget", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chat-request-budget")>()
  return {
    ...actual,
    trimChatMessagesToTokenBudget: (messages: ChatMessage[], budget: number) => {
      if (budgetMocks.overrideNextTrim) {
        const fn = budgetMocks.overrideNextTrim
        budgetMocks.overrideNextTrim = null
        return fn(messages)
      }
      return actual.trimChatMessagesToTokenBudget(messages, budget)
    },
  }
})

vi.mock("../reasoning-replay-debug", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../reasoning-replay-debug")>()
  return {
    ...actual,
    shouldLogReasoningReplay: (stage: string, anomaly: boolean) => {
      if (replayMocks.forceShouldLog !== null) return replayMocks.forceShouldLog
      return actual.shouldLogReasoningReplay(stage, anomaly)
    },
    logReasoningReplay: (...args: unknown[]) => replayMocks.logReasoningReplay(...args),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: (path: string) => fsMocks.readFile(path),
    writeFileAtomic: (path: string, content: string) => fsMocks.writeFileAtomic(path, content),
    fileExists: (path: string) => fsMocks.fileExists(path),
    createDirectory: (path: string) => fsMocks.createDirectory(path),
  }
})

vi.mock("@/lib/wiki-fts-sync", () => ({
  syncWikiFtsAfterWrite: (projectPath: string | undefined, paths: string[]) =>
    ftsMocks.syncWikiFtsAfterWrite(projectPath, paths),
}))

import { AgentRunner } from "./runner"
import { createReadDeductionTool } from "./tools/read-deduction"
import { createWriteChapterTool, resolveChapterWritePath } from "./tools/write-chapter"
import { createWriteMemoryTool } from "./tools/write-memory"

const BASE_LLM_CONFIG: LlmConfig = {
  provider: "openai",
  apiKey: "sk-test",
  model: "gpt-4o",
  maxContextSize: 32000,
  customEndpoint: "",
  ollamaUrl: "",
}

function createCallbacks(): {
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
      onText: (t) => texts.push(t),
      onToolCall: vi.fn(),
      onToolResult: vi.fn(),
      onToolError: vi.fn(),
      onDone: () => {
        done += 1
      },
      onError: (err) => errors.push(err),
    },
  }
}

describe("coverage-ratchet: agent/runner", () => {
  beforeEach(() => {
    streamMocks.streamChatManaged.mockReset()
    breakpointMocks.saveTaskBreakpoint.mockReset().mockResolvedValue(undefined)
    breakpointMocks.clearTaskBreakpoint.mockReset().mockResolvedValue(undefined)
    budgetMocks.overrideNextTrim = null
    replayMocks.forceShouldLog = null
    replayMocks.logReasoningReplay.mockReset()
  })

  it("覆盖断点保存与清理失败的降级 warn 分支（L236 / L250）", async () => {
    breakpointMocks.saveTaskBreakpoint.mockRejectedValueOnce(new Error("save bp fail"))
    breakpointMocks.clearTaskBreakpoint.mockRejectedValueOnce(new Error("clear bp fail"))
    streamMocks.streamChatManaged.mockImplementationOnce(
      async (_cfg: unknown, _msgs: unknown, cb: StreamCallbacks) => {
        cb.onToken("完成")
        cb.onDone()
      },
    )

    const runner = new AgentRunner()
    const registry = new ToolRegistry()
    const { callbacks, doneCount } = createCallbacks()
    const config: AgentConfig = {
      maxRounds: 5,
      systemPrompt: "sys",
      llmConfig: BASE_LLM_CONFIG,
      tools: [],
      projectPath: "/proj/bp-fail",
    }

    await runner.run(config, registry, [{ role: "user", content: "测试" }], callbacks)
    expect(doneCount()).toBe(1)
    expect(breakpointMocks.saveTaskBreakpoint).toHaveBeenCalled()
    expect(breakpointMocks.clearTaskBreakpoint).toHaveBeenCalled()
  })

  it("覆盖 isToolUnsupportedError 的 AbortError / 网络错误分支与去工具重试非 Error 抛出分支（L531 / L532 / L600）", async () => {
    const readTool: Tool = {
      name: "echo_tool",
      description: "echo",
      category: "read",
      parameters: {},
      execute: async () => "ok",
    }
    const registry = new ToolRegistry()
    registry.register(readTool)
    const config: AgentConfig = {
      maxRounds: 5,
      systemPrompt: "sys",
      llmConfig: BASE_LLM_CONFIG,
      tools: [readTool],
    }
    const runner = new AgentRunner()

    // 1. AbortError：isToolUnsupportedError 返回 false，不走去工具重试
    const abortErr = new Error("user aborted")
    abortErr.name = "AbortError"
    streamMocks.streamChatManaged.mockRejectedValueOnce(abortErr)
    const cb1 = createCallbacks()
    await runner.run(config, registry, [{ role: "user", content: "q1" }], cb1.callbacks)
    expect(cb1.errors[0]?.name).toBe("AbortError")

    // 2. Fetch 网络错误（TypeError: Failed to fetch）：isFetchNetworkError 返回 true -> 不走去工具重试
    streamMocks.streamChatManaged.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    const cb2 = createCallbacks()
    await runner.run(config, registry, [{ role: "user", content: "q2" }], cb2.callbacks)
    expect(cb2.errors[0]?.message).toContain("Failed to fetch")

    // 3. 首次报不支持 tools，去工具重试抛出非 Error 字符串 -> 命中 err instanceof Error ? ... : new Error(String(err))
    streamMocks.streamChatManaged
      .mockRejectedValueOnce(new Error("model does not support tools"))
      .mockRejectedValueOnce("plain-string-retry-failure")
    const cb3 = createCallbacks()
    await runner.run(config, registry, [{ role: "user", content: "q3" }], cb3.callbacks)
    expect(cb3.errors[0]?.message).toBe("plain-string-retry-failure")
  })

  it("覆盖多轮尾断点回退（L103）、思考回放异常/正常日志（L792-803）与 resolvePermission 并发判定（L816-817）", async () => {
    const parallelTool: Tool = {
      name: "dyn_parallel",
      description: "parallel with resolvePermission",
      category: "read",
      parallelSafe: true,
      resolvePermission: () => "auto",
      parameters: {},
      execute: async () => "p-ok",
    }
    const serialTool: Tool = {
      name: "dyn_serial",
      description: "serial with resolvePermission",
      category: "read",
      parallelSafe: false,
      resolvePermission: () => "auto",
      parameters: {},
      execute: async () => "s-ok",
    }
    const registry = new ToolRegistry()
    registry.register(parallelTool)
    registry.register(serialTool)

    const runner = new AgentRunner()

    // 场景 A：reasoningMode="high" 且无思考内容，触发 reasoningAnomaly=true，同时验证 round=1 尾断点遍历无可挂载消息回退 L103
    let callIdx = 0
    streamMocks.streamChatManaged.mockImplementation(
      async (_cfg: unknown, _msgs: unknown, cb: StreamCallbacks) => {
        callIdx += 1
        if (callIdx === 1) {
          // 触发一次空 roundText + 两个带 resolvePermission 的工具（分别 parallelSafe=true/false）
          cb.onToolCallDelta?.({ index: 0, id: "tc-1", name: "dyn_parallel", arguments: "{}" })
          cb.onToolCallDelta?.({ index: 1, id: "tc-2", name: "dyn_serial", arguments: "{}" })
          cb.onDone()
          // 下一轮（round=1）返回仅 system + 空 user 消息，使 applyRollingTailCacheBreakpoint 走到 L103
          budgetMocks.overrideNextTrim = () => [
            { role: "system", content: "sys" },
            { role: "user", content: "" },
          ]
          return
        }
        if (callIdx === 2) {
          // 触发一次带非空 roundText 的 reasoningAnomaly=true，覆盖 (state.roundText || "").length 真分支
          cb.onToken("思考前说明")
          cb.onToolCallDelta?.({ index: 0, id: "tc-3", name: "dyn_parallel", arguments: "{}" })
          cb.onDone()
          return
        }
        cb.onToken("最终结论")
        cb.onDone()
      },
    )

    const cbA = createCallbacks()
    await runner.run(
      {
        maxRounds: 5,
        systemPrompt: "sys",
        llmConfig: BASE_LLM_CONFIG,
        tools: [parallelTool, serialTool],
        requestOverrides: { reasoning: { mode: "high" } },
      },
      registry,
      [{ role: "user", content: "执行工具" }],
      cbA.callbacks,
    )
    expect(cbA.doneCount()).toBe(1)
    expect(replayMocks.logReasoningReplay).toHaveBeenCalled()

    // 场景 B：reasoningAnomaly=false 但强制 shouldLogReasoningReplay 返回 true -> 命中 L803 false 分支
    replayMocks.forceShouldLog = true
    replayMocks.logReasoningReplay.mockClear()
    let callIdxB = 0
    streamMocks.streamChatManaged.mockImplementation(
      async (_cfg: unknown, _msgs: unknown, cb: StreamCallbacks) => {
        callIdxB += 1
        if (callIdxB === 1) {
          cb.onReasoningToken?.("正常推理过程")
          cb.onToolCallDelta?.({ index: 0, id: "tc-b1", name: "dyn_parallel", arguments: "{}" })
          cb.onDone()
          return
        }
        cb.onToken("场景B完成")
        cb.onDone()
      },
    )
    const cbB = createCallbacks()
    await runner.run(
      {
        maxRounds: 5,
        systemPrompt: "sys",
        llmConfig: BASE_LLM_CONFIG,
        tools: [parallelTool],
        requestOverrides: { reasoning: { mode: "high" } },
      },
      registry,
      [{ role: "user", content: "执行B" }],
      cbB.callbacks,
    )
    expect(cbB.doneCount()).toBe(1)
    expect(replayMocks.logReasoningReplay).toHaveBeenCalledWith(
      "agent.round.tool_assistant",
      expect.not.objectContaining({ anomaly: true }),
      { anomaly: false },
    )
  })
})

describe("coverage-ratchet: agent/tools (write-memory, write-chapter, read-deduction)", () => {
  beforeEach(() => {
    fsMocks.readFile.mockReset()
    fsMocks.writeFileAtomic.mockReset().mockResolvedValue(undefined)
    fsMocks.fileExists.mockReset().mockResolvedValue(true)
    fsMocks.createDirectory.mockReset().mockResolvedValue(undefined)
    ftsMocks.syncWikiFtsAfterWrite.mockReset().mockResolvedValue(undefined)
  })

  it("覆盖 write-memory 非法目录、非字符串/undefined 名称、冒号路径与 FTS 异步失败 catch", async () => {
    const emptyDirTool = createWriteMemoryTool("")
    expect(await emptyDirTool.execute({ name: "hero", content: "x" })).toContain("非法记忆名称")

    const tool = createWriteMemoryTool("/proj/wiki/memory", { projectPath: "/proj" })
    expect(await tool.generatePreview?.({ name: 123, content: "x" })).toContain("非法记忆名称「123」")
    expect(await tool.generatePreview?.({ name: undefined, content: "x" })).toContain("非法记忆名称「」")
    expect(await tool.execute({ name: 123, content: "x" })).toContain("非法记忆名称「123」")
    expect(await tool.execute({ name: undefined, content: "x" })).toContain("非法记忆名称「」")
    expect(await tool.execute({ name: "foo:bar", content: "x" })).toContain("非法记忆名称")

    ftsMocks.syncWikiFtsAfterWrite.mockRejectedValueOnce(new Error("fts sync boom"))
    fsMocks.readFile.mockResolvedValueOnce("正文内容")
    const okMsg = await tool.execute({ name: "hero", content: "正文内容" })
    expect(okMsg).toContain("读回验证通过")
    // 等待背景 FTS .catch 微任务落地
    await new Promise((r) => setTimeout(r, 0))
  })

  it("覆盖 write-chapter 路径校验边界、非字符串预览/执行参数与 FTS 异步失败 catch", async () => {
    expect(resolveChapterWritePath("", "ch01")).toBeNull()
    expect(resolveChapterWritePath("/proj/wiki/chapters", 123)).toBeNull()
    expect(resolveChapterWritePath("/proj/wiki/chapters", "/abs/ch01")).toBeNull()

    const tool = createWriteChapterTool("/proj/wiki/chapters", { projectPath: "/proj" })
    expect(await tool.generatePreview?.({ name: 123, content: 456 })).toContain("无效的章节名称「」")
    expect(await tool.execute({ name: 123, content: "body" })).toContain("无效的章节名称「」")

    ftsMocks.syncWikiFtsAfterWrite.mockRejectedValueOnce(new Error("chapter fts boom"))
    fsMocks.readFile.mockResolvedValueOnce("# 第一章")
    const okMsg = await tool.execute({ name: "ch01", content: "# 第一章" })
    expect(okMsg).toContain("读回验证通过")
    await new Promise((r) => setTimeout(r, 0))
  })

  it("覆盖 read-deduction 全部非法路径、驱动器相对路径、冒号与读盘异常分支", async () => {
    const emptyTool = createReadDeductionTool("")
    expect(await emptyTool.execute({ name: "arc1" })).toContain("无法读取推演室内容")

    const failRead = vi.fn(async () => {
      throw new Error("disk error")
    })
    const tool = createReadDeductionTool("/proj/sim", failRead)

    expect(await tool.execute({ path: "C:rel.json" })).toContain("无法读取推演室内容")
    expect(await tool.execute({ path: "sub/a:b.json" })).toContain("无法读取推演室内容")
    expect(await tool.execute({ path: "./." })).toContain("无法读取推演室内容")
    expect(await tool.execute({ name: 123 })).toContain("无法读取推演室内容「」")
    expect(await tool.execute({ name: "a:b" })).toContain("无法读取推演室内容")
    expect(await tool.execute({})).toContain("无法读取推演室内容「」")
    expect(await tool.execute({ path: "ok.json" })).toContain("无法读取推演室内容「ok.json」")
  })
})
