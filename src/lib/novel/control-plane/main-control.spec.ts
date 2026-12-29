import { beforeEach, describe, expect, it, vi } from "vitest"
import { ToolRegistry } from "@/lib/agent/registry"
import { missingRequiredToolsOnce } from "@/lib/agent/required-tools-gate"
import type { AgentConfig, AgentMessage, AgentRunCallbacks, AgentRunRecord } from "@/lib/agent/types"
import { DEFAULT_NOVEL_CONFIG, useWikiStore, type LlmConfig } from "@/stores/wiki-store"
import { useOutlineChatStore } from "@/stores/outline-chat-store"
import { createDirectory, fileExists, listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import * as mainControl from "./main-control"
import {
  DISALLOWED_MAIN_CONTROL_TOOLS,
  MAIN_CONTROL_ANTIGRAVITY_SUBAGENT_TOOL_NAMES,
  MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES,
  MAIN_CONTROL_STAGE2_TOOL_MASKS,
  MAIN_CONTROL_SYSTEM_PROMPT,
  MAIN_CONTROL_TOOL_MASKS,
  MAIN_CONTROL_TOOLS,
  classifyMainControlIntent,
  loadOutlineConversations,
  parseDraftReceipts,
  resolveMainControlToolMask,
  resolveWikiPath,
  runMainControlAgent,
} from "./main-control"
import { toWorkflowToolCalls } from "../telemetry/main-control-trace"
import { resolveMainControlCacheTtlOverride } from "./main-control-helpers"
import { createMainControlConfirmController } from "./main-control-confirm"
import { approveConfirmedToolCall, resetApprovedToolCalls } from "@/lib/agent/tool-executor"
import {
  MAIN_CONTROL_MCP_TOOL_NAMES,
  MAIN_CONTROL_MCP_WRITE_TOOL_NAMES,
} from "./main-control-mcp-tools"
import type { RunMainControlOptions } from "./main-control"
import { routeTask } from "./task-router"
// 真实交接文案的生产者（纯字符串函数，无 React 依赖）：用例锁「生产者 → 门控」整条链。
import { buildChapterDraftGoal } from "@/components/novel/main-control-handoff"
import { setModuleHeatSink } from "../telemetry/module-heat"
import { acquireProjectRunLease, releaseProjectRunLease, resetProjectRunLeasesForTest } from "../lease-cas"

// F04 断言需要真实大纲目录内容（list_outlines 的默认章号只在非空清单里输出）；
// RV-03 会执行 run_chapter_workflow 触发 writeDraft，需一并隔离 fileExists/createDirectory/writeFileAtomic。
vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: vi.fn(),
    readFile: vi.fn(),
    fileExists: vi.fn(),
    createDirectory: vi.fn(),
    writeFileAtomic: vi.fn(),
  }
})

vi.mock("@tauri-apps/api/path", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tauri-apps/api/path")>()
  return {
    ...actual,
    join: (...parts: string[]) => Promise.resolve(parts.join("/").replace(/\/+/g, "/")),
  }
})

const LLM = { provider: "openai", model: "gpt-test", apiKey: "k", baseUrl: "" } as unknown as LlmConfig

/** 造一个假 runner：按预设顺序触发回调并发起工具调用。 */
function fakeRunner(
  plan: Array<{ id: string; name: string; arguments?: Record<string, unknown>; result?: string; error?: string }>,
  finalText = "已完成。",
): { run: (config: unknown, reg: unknown, msgs: unknown, cb: AgentRunCallbacks) => Promise<AgentRunRecord> } {
  return {
    async run(_config, _registry, _messages, callbacks) {
      const toolCalls: AgentRunRecord["toolCalls"] = []
      for (const step of plan) {
        callbacks.onToolCall({ id: step.id, name: step.name, arguments: step.arguments ?? {} })
        if (step.error) {
          callbacks.onToolError(step.id, step.error)
          toolCalls.push({
            id: step.id,
            name: step.name,
            params: step.arguments ?? {},
            result: "",
            status: "error",
            startedAt: 0,
            finishedAt: 0,
          })
          continue
        }
        callbacks.onToolResult(step.id, step.result ?? "ok")
        toolCalls.push({
          id: step.id,
          name: step.name,
          params: step.arguments ?? {},
          result: step.result ?? "ok",
          status: "done",
          startedAt: 0,
          finishedAt: 0,
        })
      }
      callbacks.onText(finalText)
      callbacks.onDone()
      return { toolCalls, roundsUsed: 2, finalText }
    },
  }
}

beforeEach(() => {
  setModuleHeatSink(null)
  // RV-11：`clearAllMocks` 只清调用记录、不清实现，某个用例的 `mockResolvedValue` 会泄漏到
  // 后续用例（fs mock 与各用例自建的 vi.fn 都受影响）。`resetAllMocks` 连实现一起重置，
  // 再在这里重设 fs 的两个安全默认值（空目录 / 空文本），每个用例从同一个干净起点开始。
  vi.resetAllMocks()
  vi.mocked(listDirectory).mockResolvedValue([])
  vi.mocked(readFile).mockResolvedValue("")
  vi.mocked(fileExists).mockResolvedValue(false)
  vi.mocked(createDirectory).mockResolvedValue(undefined)
  vi.mocked(writeFileAtomic).mockResolvedValue(undefined)
  // F08 数据源隔离：store 是全局单例，逐个用例重置，避免串味。
  useOutlineChatStore.setState({ conversations: [], activeConversationId: null, loaded: false })
  resetProjectRunLeasesForTest()
})

describe("parseDraftReceipts", () => {
  it("解析草稿回执的 ID、章节名与字数", () => {
    const drafts = parseDraftReceipts([
      "已生成章节草稿「第12章 旧梦」，等待确认保存。\n草稿ID: draft_1700000000_ab12cd\n字数：3200字",
      "无关回执",
    ])
    expect(drafts).toEqual([{ id: "draft_1700000000_ab12cd", chapterName: "第12章 旧梦", words: 3200 }])
  })

  it("忽略没有草稿 ID 的文本", () => {
    expect(parseDraftReceipts(["读取成功", ""])).toEqual([])
  })
})

describe("resolveWikiPath", () => {
  it("存在 <project>/wiki 时用它", async () => {
    const exists = vi.fn(async (p: string) => p === "/proj/wiki")
    await expect(resolveWikiPath("/proj", exists)).resolves.toBe("/proj/wiki")
  })

  it("缺省回退到项目根（单目录布局）", async () => {
    const exists = vi.fn(async () => false)
    await expect(resolveWikiPath("/proj/", exists)).resolves.toBe("/proj")
  })
})

describe("runMainControlAgent", () => {
  it("空目标直接失败，不调用模型", async () => {
    const run = vi.fn()
    const out = await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "   ",
      llmConfig: LLM,
      deps: { runner: { run } },
    })
    expect(out.ok).toBe(false)
    expect(out.error).toContain("目标")
    expect(run).not.toHaveBeenCalled()
  })

  it("注册白名单：包含只读/门控/技能/大纲节点/草稿写入共 22 项，正式记忆写工具严格排除", async () => {
    const registry = new ToolRegistry()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "读第 3 章",
      llmConfig: LLM,
      deps: { runner: fakeRunner([]), registry },
    })
    const names = registry.list().map((tool) => tool.name)
    expect(names).toContain("read_chapter")
    expect(names).toContain("write_chapter")
    expect(names).toContain("apply_skill")
    expect(names).toContain("write_outline_node")
    expect(names).toContain("skills_list")
    expect(names).toContain("skills_get")
    for (const mcpName of MAIN_CONTROL_MCP_TOOL_NAMES) {
      expect(names).toContain(mcpName)
      expect(registry.get(mcpName)?.category).toBe("read")
    }
    expect(names).not.toContain("write_memory")
    // run_chapter_workflow 需要注入深章流水线，阶段 1 未注入 → 不注册
    expect(names).not.toContain("run_chapter_workflow")
    for (const name of names) expect(MAIN_CONTROL_TOOLS).toContain(name)
  })

  it("收集轨迹、解析草稿并返回终稿", async () => {
    const out = await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "给第 12 章写个开头",
      llmConfig: LLM,
      deps: {
        runner: fakeRunner([
          { id: "c1", name: "list_chapters" },
          { id: "c2", name: "read_chapter", arguments: { name: "第12章" } },
          {
            id: "c3",
            name: "write_chapter",
            arguments: { name: "第12章 旧梦" },
            result: "已生成章节草稿「第12章 旧梦」，等待确认保存。\n草稿ID: draft_91_x\n字数：1800字",
          },
        ]),
      },
    })
    expect(out.ok).toBe(true)
    expect(out.steps.map((s) => s.name)).toEqual(["list_chapters", "read_chapter", "write_chapter"])
    expect(out.drafts).toEqual([{ id: "draft_91_x", chapterName: "第12章 旧梦", words: 1800 }])
    expect(out.finalText).toBe("已完成。")
    expect(out.roundsUsed).toBe(2)
  })

  it("工具失败被记录为 error 步骤，run 抛错时返回 error", async () => {
    const failing = {
      async run() {
        throw new Error("模型不可用")
      },
    }
    const out = await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "读第 1 章",
      llmConfig: LLM,
      deps: { runner: failing, registry: new ToolRegistry() },
    })
    expect(out.ok).toBe(false)
    expect(out.error).toContain("模型不可用")
  })

  it("onStep 回调拿到每次工具调用状态", async () => {
    const seen: string[] = []
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "读第 2 章",
      llmConfig: LLM,
      onStep: (step) => seen.push(`${step.name}:${step.status}`),
      deps: { runner: fakeRunner([{ id: "c1", name: "read_chapter" }]) },
    })
    expect(seen).toEqual(["read_chapter:running", "read_chapter:done"])
  })

  it("D5=A：onActivityEvent 进 activities 通道，不污染 steps/toolCalls", async () => {
    const baseRunner = fakeRunner([{ id: "c1", name: "read_chapter" }])
    const withActivity = {
      async run(config: unknown, reg: unknown, msgs: unknown, callbacks: AgentRunCallbacks) {
        callbacks.onActivityEvent?.({
          id: "a1",
          stageId: "s1",
          kind: "stage_started",
          title: "阶段开始",
          content: "go",
          timestamp: 5,
        })
        return baseRunner.run(config, reg, msgs, callbacks)
      },
    }
    const options = {
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "读第 2 章",
      llmConfig: LLM,
    } as const

    const withEvent = await runMainControlAgent({ ...options, deps: { runner: withActivity } })
    expect(withEvent.activities).toHaveLength(1)
    expect(withEvent.activities?.[0].kind).toBe("stage_started")

    // steps 与不触发活动时逐字相同（activities 未进 steps；时间戳不可比，故剔去）
    const withoutEvent = await runMainControlAgent({ ...options, deps: { runner: fakeRunner([{ id: "c1", name: "read_chapter" }]) } })
    const stripTimes = (steps: typeof withEvent.steps) =>
      steps.map(({ at: _at, finishedAt: _finishedAt, ...rest }) => rest)
    expect(stripTimes(withEvent.steps)).toEqual(stripTimes(withoutEvent.steps))
    // 负例：没收到活动时结果对象不带 activities 键（不伪造空数组）
    expect("activities" in withoutEvent).toBe(false)
  })
})

describe("深章流水线工具注入", () => {
  it("G3：stageJournal 与 onActivityEvent 一路透传到 run_chapter_workflow，活动进 activities 通道", async () => {
    const registry = new ToolRegistry()
    const stageJournal = { projectId: "p1", deps: {} as never, ttlMs: 1000 }
    const runDeepChapterGeneration = vi.fn()
    // fakeRunner 内部触发一次阶段活动：证明主控收集器被工具层共用（同一函数引用）
    const runner = {
      async run(_config: unknown, _registry: unknown, _messages: unknown, callbacks: AgentRunCallbacks) {
        callbacks.onActivityEvent?.({
          id: "a1",
          stageId: "run_chapter_workflow",
          kind: "stage_output",
          title: "深章阶段产出",
          content: "任务书片段",
          timestamp: 7,
        })
        callbacks.onText("完成")
        callbacks.onDone()
        return { toolCalls: [], roundsUsed: 1, finalText: "完成" } as AgentRunRecord
      },
    }

    const out = await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "写第 3 章",
      llmConfig: LLM,
      runDeepChapterGeneration,
      stageJournal,
      aiWorkflowMode: "standard",
      deps: { runner, registry },
    })

    // 工具确实注册（说明 aiWorkflowMode + runDeepChapterGeneration 组合生效）
    expect(registry.list().some((tool) => tool.name === "run_chapter_workflow")).toBe(true)
    // 活动经同一收集器回到主控通道
    expect(out.activities).toHaveLength(1)
    expect(out.activities?.[0].kind).toBe("stage_output")
  })

  it("未注入 runDeepChapterGeneration 时不注册 run_chapter_workflow", async () => {
    const registry = new ToolRegistry()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "写第 1 章",
      llmConfig: LLM,
      aiWorkflowMode: "standard",
      deps: { runner: fakeRunner([]), registry },
    })
    expect(registry.list().map((t) => t.name)).not.toContain("run_chapter_workflow")
  })

  it("注入深章流水线后注册 run_chapter_workflow，且不因此放宽正式写入边界", async () => {
    const registry = new ToolRegistry()
    const runDeepChapterGeneration = vi.fn(async () => ({ ok: true })) as never
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "写第 1 章",
      llmConfig: LLM,
      aiWorkflowMode: "standard",
      runDeepChapterGeneration,
      deps: { runner: fakeRunner([]), registry },
    })
    const names = registry.list().map((t) => t.name)
    expect(names).toContain("run_chapter_workflow")
    expect(names).not.toContain("write_memory")
    expect(names).toContain("write_outline_node")
    expect(names).toContain("write_chapter")
  })

  it("注入 quality 与深章流水线时两套工具并存（白名单取并集）", async () => {
    const registry = new ToolRegistry()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "写第 1 章并评分",
      llmConfig: LLM,
      aiWorkflowMode: "standard",
      runDeepChapterGeneration: vi.fn(async () => ({ ok: true })) as never,
      quality: { scoreChapter: async () => ({ thrill: 8 }), reviseChapter: async (c) => c },
      deps: { runner: fakeRunner([]), registry },
    })
    const names = registry.list().map((t) => t.name)
    for (const name of ["run_chapter_workflow", "score_chapter", "revise_chapter", "write_chapter"]) {
      expect(names).toContain(name)
    }
    for (const name of names) {
      const allowed = [...MAIN_CONTROL_TOOLS, "score_chapter", "revise_chapter", "run_chapter_workflow"]
      expect(allowed).toContain(name)
    }
  })
})

describe("工具白名单收窄", () => {
  it("F05：白名单只收窄不放大——不含 route_task / trim_context，保留 load_context", () => {
    expect(MAIN_CONTROL_TOOLS).toContain("load_context")
    expect(MAIN_CONTROL_TOOLS).not.toContain("route_task")
    expect(MAIN_CONTROL_TOOLS).not.toContain("trim_context")
  })

  it("F05 + TASK-005 + Wave 2：主控内 route_task / trim_context / write_memory 不注册，基础白名单固定 22 项", async () => {
    const registry = new ToolRegistry()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "写第 12 章",
      llmConfig: LLM,
      deps: { runner: fakeRunner([]), registry },
    })
    const names = registry.list().map((tool) => tool.name)
    expect(names).not.toContain("route_task")
    expect(names).not.toContain("trim_context")
    expect(names).not.toContain("write_memory")
    expect(names).toContain("skills_list")
    expect(names).toContain("skills_get")
    // RV-10：钉死字面量（12 原有 + apply_skill + write_outline_node + 8 零 LLM MCP 门面 = 22）
    expect(MAIN_CONTROL_TOOLS).toHaveLength(22)
    expect(names).toHaveLength(22)
  })

  it("显式点名工具后只注册这些（含依赖工具）", async () => {
    const registry = new ToolRegistry()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "只打分",
      llmConfig: LLM,
      quality: { scoreChapter: async () => ({ thrill: 8 }), reviseChapter: async (c) => c },
      enabledToolNames: ["score_chapter", "write_chapter"],
      deps: { runner: fakeRunner([]), registry },
    })
    const names = registry.list().map((tool) => tool.name).sort()
    expect(names).toEqual(["score_chapter", "write_chapter"])
  })

  it("点名未注入依赖的工具被剔除，且不能借白名单越权", async () => {
    const registry = new ToolRegistry()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "越权尝试",
      llmConfig: LLM,
      enabledToolNames: ["revise_chapter", "run_chapter_workflow", "write_memory", "read_chapter"],
      deps: { runner: fakeRunner([]), registry },
    })
    const names = registry.list().map((tool) => tool.name)
    expect(names).toEqual(["read_chapter"])
    expect(names).not.toContain("write_memory")
    expect(names).not.toContain("revise_chapter")
  })

  it("空提名回落为默认全量白名单", async () => {
    const registry = new ToolRegistry()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "默认",
      llmConfig: LLM,
      enabledToolNames: [],
      deps: { runner: fakeRunner([]), registry },
    })
    const names = registry.list().map((tool) => tool.name)
    expect(names).toContain("list_chapters")
    expect(names).toContain("write_chapter")
  })
})

describe("装配层：taskRoute 注入（F04）与大纲历史数据源（F08）", () => {
  it("F04：taskRoute 注入后 load_context 真正注册（注册条件就是 vtc.taskRoute 存在），轮次预算不变", async () => {
    const registry = new ToolRegistry()
    const base = fakeRunner([])
    let maxRounds: number | undefined
    const capturingRunner = {
      async run(config: unknown, reg: unknown, msgs: unknown, callbacks: AgentRunCallbacks) {
        maxRounds = (config as { maxRounds?: number }).maxRounds
        return base.run(config, reg, msgs, callbacks)
      },
    }
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "写第 12 章",
      llmConfig: LLM,
      deps: { runner: capturingRunner, registry },
    })
    expect(registry.list().map((tool) => tool.name)).toContain("load_context")
    // 多一个可用工具不得放宽轮次预算（load_context 只是「一轮里的一个调用」；默认总管家轮次为 24）
    expect(maxRounds).toBe(24)
  })

  it("F04：list_outlines 的默认章号来自 routeTask 的顶层 chapterNumber（装配层无补丁）", async () => {
    vi.mocked(listDirectory).mockResolvedValue([
      { name: "章纲-第12章.md", path: "/proj/wiki/outlines/章纲-第12章.md", is_dir: false },
    ])
    vi.mocked(readFile).mockResolvedValue("---\ntype: 章纲\n---\n# 第12章 旧梦\n")
    const registry = new ToolRegistry()
    // 章节页交接的真实目标文案（buildChapterDraftGoal 同一句式）。TASK-002 前该文案落在
    // `routeTask` 的 general_chat 早退分支、顶层章号为空，靠装配层 `buildMainControlTaskRoute`
    // 补回；TASK-001 让早退分支同样带顶层 `chapterNumber`，TASK-002 删掉补丁后本断言仍成立。
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "为「第12章 旧梦」生成本章草稿",
      llmConfig: LLM,
      deps: { runner: fakeRunner([]), registry },
    })
    const tool = registry.get("list_outlines")
    expect(tool).toBeDefined()
    const out = await tool!.execute({})
    expect(out).toContain("章纲-第12章.md")
    expect(out).toContain("本次目标章号：第 12 章")
  })

  it("F08：read_outline_history 读真实大纲会话（outline-chat-store），不再恒返回空", async () => {
    useOutlineChatStore.setState({
      conversations: [
        {
          id: "oc1",
          title: "大纲对话 10:00",
          createdAt: 1,
          messages: [
            { id: "m1", role: "user", content: "帮我排第 3 章大纲" },
            { id: "m2", role: "assistant", content: "第 3 章：旧梦重临，转折点放在结尾。" },
          ],
        },
      ],
      activeConversationId: "oc1",
      loaded: true,
    })
    const registry = new ToolRegistry()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "读第 3 章大纲历史",
      llmConfig: LLM,
      deps: { runner: fakeRunner([]), registry },
    })
    const tool = registry.get("read_outline_history")
    expect(tool).toBeDefined()
    const out = await tool!.execute({ conversationId: "oc1" })
    expect(out).toContain("第 3 章：旧梦重临")
    expect(out).toContain("[用户]: 帮我排第 3 章大纲")
  })

  it("F08：无大纲会话时如实返回未找到（不伪造）", async () => {
    await expect(loadOutlineConversations()).resolves.toEqual([])
    const registry = new ToolRegistry()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "读第 1 章大纲历史",
      llmConfig: LLM,
      deps: { runner: fakeRunner([]), registry },
    })
    const tool = registry.get("read_outline_history")
    await expect(tool!.execute({ conversationId: "missing" })).resolves.toContain("未找到大纲会话")
  })

  it("C-07：loadOutlineConversations 拒绝跨项目泄漏，路径归一化一致时正常返回", async () => {
    useOutlineChatStore.setState({
      conversations: [
        {
          id: "oc-other",
          title: "另一本书的大纲",
          createdAt: 1,
          messages: [{ id: "m1", role: "user", content: "机密跨书大纲内容" }],
        },
      ],
      activeConversationId: "oc-other",
      loaded: true,
      loadedProjectPath: "C:\\books\\book-a\\",
    })

    // 不同项目必须返回空数组，防止串书
    await expect(loadOutlineConversations("C:/books/book-b")).resolves.toEqual([])
    // 同一项目（斜杠与尾部斜杠归一化一致）正常返回
    const matched = await loadOutlineConversations("C:/books/book-a")
    expect(matched).toHaveLength(1)
    expect(matched[0]?.id).toBe("oc-other")
  })
})

describe("质量闭环工具注入", () => {
  it("默认不注册 score_chapter / revise_chapter", async () => {
    const registry = new ToolRegistry()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "读第 1 章",
      llmConfig: LLM,
      deps: { runner: fakeRunner([]), registry },
    })
    const names = registry.list().map((tool) => tool.name)
    expect(names).not.toContain("score_chapter")
    expect(names).not.toContain("revise_chapter")
  })

  it("注入 quality 后注册两个工具并可被 Agent 调用", async () => {
    const registry = new ToolRegistry()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "把第 3 章改到 9 分",
      llmConfig: LLM,
      quality: {
        scoreChapter: async () => ({ thrill: 8, consistency: 9, pacing: 8.4, character: 9, continuity: 9, pull: 8 }),
        reviseChapter: async (content, brief) => `${content}
<!-- ${brief} -->`,
      },
      deps: { runner: fakeRunner([]), registry },
    })
    const names = registry.list().map((tool) => tool.name)
    expect(names).toContain("score_chapter")
    expect(names).toContain("revise_chapter")
    // 仍然不含正式记忆写入工具（Draft-first 边界不因注入而放宽）
    expect(names).not.toContain("write_memory")
    expect(names).toContain("write_outline_node")

    const scoreTool = registry.get("score_chapter")
    const scored = await scoreTool!.execute({ content: "正文内容" })
    expect(JSON.parse(scored)).toMatchObject({ median: 8.7 })

    const reviseTool = registry.get("revise_chapter")
    await expect(reviseTool!.execute({ content: "正文", brief: "提升 pacing" })).resolves.toContain("提升 pacing")
    await expect(reviseTool!.execute({ content: "正文", brief: "" })).resolves.toContain("错误")
  })
})

/**
 * NF-01：确定性门控的**武装点**。
 *
 * 这组用例锁的是「装配层把 resolveRequiredToolsOnce 的结果真的写进 config」——
 * 门控函数本身（required-tools-gate.spec）与 runner 四道接线都不在这里重复验证。
 * 关键点：断言的是**折算后**的 armed 值，而不是硬编码数组的复制；因此每一条
 * 「不武装」的分支（fast / 未注入深章 / 非章节意图 / 白名单收窄 / 非小说模式）
 * 都能反过来证明赋值确实走了 resolveRequiredToolsOnce，而非写死。
 */
describe("NF-01 门控武装：config.requiredToolsOnce", () => {
  /** 捕获装配层交给 runner 的 config（fakeRunner 的 config 形参是 unknown，读不到字段）。 */
  function captureRunner() {
    const captured: { config?: AgentConfig } = {}
    const runner = {
      async run(
        config: AgentConfig,
        _registry: ToolRegistry,
        _messages: AgentMessage[],
        callbacks: AgentRunCallbacks,
      ): Promise<AgentRunRecord> {
        captured.config = config
        callbacks.onText("已完成。")
        callbacks.onDone()
        return { toolCalls: [], roundsUsed: 1, finalText: "已完成。" }
      },
    }
    return { captured, runner }
  }

  /** 深章流水线注入桩：只有注入它，run_chapter_workflow 才会注册。 */
  const deepRunner = () => vi.fn(async () => ({ ok: true })) as never

  it("章节写作意图 + 深章注入 + standard：requiredToolsOnce 武装为 run_chapter_workflow", async () => {
    const { captured, runner } = captureRunner()
    const registry = new ToolRegistry()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "写第 3 章",
      llmConfig: LLM,
      aiWorkflowMode: "standard",
      runDeepChapterGeneration: deepRunner(),
      deps: { runner, registry },
    })
    expect(captured.config?.requiredToolsOnce).toEqual(["run_chapter_workflow"])
    // 武装的名字必须落在**真的注册了**的工具上：否则 missingRequiredToolsOnce 会把
    // 不可用项过滤掉，门控永远放行（等于没武装）。
    expect(captured.config?.tools.map((tool) => tool.name)).toContain("run_chapter_workflow")
  })

  it("装配 → 门控闭环：未调用该工具时 missingRequiredToolsOnce 非空", async () => {
    const { captured, runner } = captureRunner()
    const registry = new ToolRegistry()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "续写第 3 章",
      llmConfig: LLM,
      aiWorkflowMode: "strict",
      runDeepChapterGeneration: deepRunner(),
      deps: { runner, registry },
    })
    const availableToolNames = captured.config?.tools.map((tool) => tool.name) ?? []
    const gateInput = {
      requiredToolsOnce: captured.config?.requiredToolsOnce,
      availableToolNames,
      toolsEnabled: true,
    }
    // 一次都没调用 → 拒绝无 tool 终稿
    expect(missingRequiredToolsOnce({ ...gateInput, calledToolNames: [] })).toEqual(["run_chapter_workflow"])
    // 调用过 → 放行
    expect(missingRequiredToolsOnce({ ...gateInput, calledToolNames: ["run_chapter_workflow"] })).toEqual([])
  })

  it("fast 模式不武装（快速模式允许主 Agent 直接出稿）", async () => {
    const { captured, runner } = captureRunner()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "写第 3 章",
      llmConfig: LLM,
      aiWorkflowMode: "fast",
      runDeepChapterGeneration: deepRunner(),
      deps: { runner, registry: new ToolRegistry() },
    })
    expect(captured.config?.requiredToolsOnce).toBeUndefined()
  })

  it("未注入深章流水线不武装（工具没注册就不要求）", async () => {
    const { captured, runner } = captureRunner()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "写第 3 章",
      llmConfig: LLM,
      aiWorkflowMode: "standard",
      deps: { runner, registry: new ToolRegistry() },
    })
    expect(captured.config?.requiredToolsOnce).toBeUndefined()
    expect(captured.config?.tools.map((tool) => tool.name)).not.toContain("run_chapter_workflow")
  })

  it("非章节写作意图不武装（审稿/读取不该被要求走章节工作流）", async () => {
    const { captured, runner } = captureRunner()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "检查第 3 章有没有矛盾",
      llmConfig: LLM,
      aiWorkflowMode: "standard",
      runDeepChapterGeneration: deepRunner(),
      deps: { runner, registry: new ToolRegistry() },
    })
    expect(captured.config?.requiredToolsOnce).toBeUndefined()
  })

  it("白名单收窄掉 run_chapter_workflow 后不武装", async () => {
    const { captured, runner } = captureRunner()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "写第 3 章",
      llmConfig: LLM,
      aiWorkflowMode: "standard",
      runDeepChapterGeneration: deepRunner(),
      enabledToolNames: ["read_chapter", "write_chapter"],
      deps: { runner, registry: new ToolRegistry() },
    })
    expect(captured.config?.requiredToolsOnce).toBeUndefined()
  })

  it("非小说模式不武装（novelMode 显式关闭时不要求章节工作流）", async () => {
    const { captured, runner } = captureRunner()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "写第 3 章",
      llmConfig: LLM,
      aiWorkflowMode: "standard",
      runDeepChapterGeneration: deepRunner(),
      // RV-08：novelMode 已是显式入参，不再读全局 wiki store（store 侧状态与本用例无关）。
      novelMode: false,
      deps: { runner, registry: new ToolRegistry() },
    })
    expect(captured.config?.requiredToolsOnce).toBeUndefined()
  })
})

/**
 * RV-01：门控武装只认**结构化意图**（`options.gateIntent ?? taskRoute.intent`），装配层不做任何文本推断。
 *
 * 旧实现在装配层用三个正则（草稿生成动词 / 章节引用 / 否定前缀）猜自由文本，
 * 复核实测 30 条反例中 13 条误命中；误武装的代价是兜底真的跑完整条深章流水线
 * （数分钟 + LLM 成本）并把正文当答案交付给提问者。现在：
 * - 不传 `gateIntent` → 只认 `routeTask` 的结构化路由结果（`taskRoute.intent`）；
 * - 交接模板「为「第N章 X」生成本章草稿」自 TASK-001 起由路由本体识别（锚定模板形状的正则），
 *   因此不需要 `gateIntent` 也武装——这是路由判定，不是文本猜测；
 * - `gateIntent` 保留给「路由本体判不出、调用方却确知意图」的场景，仍然不给就不武装。
 */
describe("RV-01 门控武装：结构化 gateIntent，无文本推断", () => {
  function captureArmedRunner() {
    const captured: { config?: AgentConfig } = {}
    const runner = {
      async run(
        config: AgentConfig,
        _registry: ToolRegistry,
        _messages: AgentMessage[],
        callbacks: AgentRunCallbacks,
      ): Promise<AgentRunRecord> {
        captured.config = config
        callbacks.onText("已完成。")
        callbacks.onDone()
        return { toolCalls: [], roundsUsed: 1, finalText: "已完成。" }
      },
    }
    return { captured, runner }
  }

  const deepRunner = () => vi.fn(async () => ({ ok: true })) as never

  /** 走真实装配（`runMainControlAgent`），返回门控武装值与注册的工具名。 */
  async function armFor(goal: string, extra: Partial<RunMainControlOptions> = {}) {
    const { captured, runner } = captureArmedRunner()
    const registry = new ToolRegistry()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal,
      llmConfig: LLM,
      aiWorkflowMode: "standard",
      runDeepChapterGeneration: deepRunner(),
      ...extra,
      deps: { runner, registry },
    })
    return {
      requiredToolsOnce: captured.config?.requiredToolsOnce,
      toolNames: captured.config?.tools.map((tool) => tool.name) ?? [],
      registry,
      config: captured.config,
    }
  }

  it("装配层不再导出任何意图推断函数（回归锁：正则归一化不得复活）", () => {
    expect("resolveMainControlGateIntent" in mainControl).toBe(false)
    expect("isChapterDraftGoal" in mainControl).toBe(false)
  })

  it("章节页交接文案：显式 gateIntent 仍然可用（真实生产者文案）", async () => {
    // 用真实生产者（buildChapterDraftGoal）而不是手抄文案：文案若改，本用例立刻失败。
    const goal = buildChapterDraftGoal("第12章 旧梦")
    expect(goal).toBe("为「第12章 旧梦」生成本章草稿")
    // TASK-002：路由本体已能识别该模板（见下一条用例），但调用方显式给 gateIntent 的通道
    // 必须继续有效——它服务于「路由判不出、调用方却确知意图」的场景。
    const { requiredToolsOnce, toolNames } = await armFor(goal, { gateIntent: "write_chapter" })
    expect(requiredToolsOnce).toEqual(["run_chapter_workflow"])
    // 武装的名字必须真的注册了，否则 missingRequiredToolsOnce 会把不可用项过滤掉。
    expect(toolNames).toContain("run_chapter_workflow")
  })

  it("交接模板由路由本体识别：不给 gateIntent 也武装（路由判定，不是文本猜测）", async () => {
    const goal = buildChapterDraftGoal("第12章 旧梦")
    // TASK-001：路由本体已能判出这条交接文案（锚定模板形状的正则），且顶层章号不再是空。
    expect(routeTask(goal).intent).toBe("write_chapter")
    expect(routeTask(goal).chapterNumber).toBe(12)
    // 因此不靠 `gateIntent` 也武装——原因是路由本体识别，而不是装配层对文本做猜测放大。
    const { requiredToolsOnce, toolNames } = await armFor(goal)
    expect(requiredToolsOnce).toEqual(["run_chapter_workflow"])
    // 反证：工具确实注册了，武装是判定结果而非工具缺失。
    expect(toolNames).toContain("run_chapter_workflow")
  })

  it("路由本身判得出写作意图时仍武装（结构化回落，不需要调用方补 gateIntent）", async () => {
    const { requiredToolsOnce } = await armFor("写第 3 章")
    expect(requiredToolsOnce).toEqual(["run_chapter_workflow"])
  })

  it("复核的 7 条误命中目标：不传 gateIntent 全部不武装", async () => {
    const misfires = [
      "不需要生成本章草稿",
      "请勿生成第7章草稿",
      "暂停生成本章草稿",
      "为什么要生成本章草稿？",
      "生成本章草稿的验收标准有哪些？",
      "输出第8章草稿的字数统计",
      "他说「生成本章草稿」是什么意思",
    ]
    for (const goal of misfires) {
      const { requiredToolsOnce, toolNames } = await armFor(goal)
      expect(requiredToolsOnce, goal).toBeUndefined()
      // 反证：工具在，判定为「不武装」而非「工具缺失」。
      expect(toolNames, goal).toContain("run_chapter_workflow")
    }
  })

  it("检索/提及类目标不被误武装（旧反例清单全量回归，无 gateIntent）", async () => {
    const nonArming = [
      "读第 3 章",
      "第12章 旧梦",
      "第 12 章的大纲是什么",
      "把第12章翻译成英文",
      "列出第 3 章的所有人物",
      "帮我看看第12章写得怎么样",
      "本章草稿在哪",
      "把草稿区清空",
      "写一份草稿给编辑",
    ]
    for (const goal of nonArming) {
      const { requiredToolsOnce } = await armFor(goal)
      expect(requiredToolsOnce, goal).toBeUndefined()
    }
  })

  it("意图类别回归：门控直接吃 taskRoute.intent（审稿/大纲不武装，四类写作意图武装）", async () => {
    const cases: Array<[string, string, boolean]> = [
      ["检查第 3 章有没有矛盾", "review_chapter", false],
      // 四类章节写作意图（write/continue/rewrite/polish）都会武装，这是门控既有语义，
      // RV-01 只删了「自由文本 → 意图」的猜测层，不改 `resolveRequiredToolsOnce` 的意图集。
      ["润色第 3 章", "polish_chapter", true],
      // 「生成大纲草稿」路由到 generate_outline：不在四类章节写作意图里，不武装。
      ["生成大纲草稿", "generate_outline", false],
      ["续写第 3 章", "write_chapter", true],
      ["写第 3 章", "write_chapter", true],
    ]
    for (const [goal, intent, shouldArm] of cases) {
      expect(routeTask(goal).intent, goal).toBe(intent)
      const { requiredToolsOnce } = await armFor(goal)
      expect(requiredToolsOnce, goal).toEqual(shouldArm ? ["run_chapter_workflow"] : undefined)
    }
  })

  it("RV-07：planExecuteActive 透传——计划收集阶段不武装", async () => {
    const goal = buildChapterDraftGoal("第12章 旧梦")
    const { requiredToolsOnce } = await armFor(goal, {
      gateIntent: "write_chapter",
      planExecuteActive: true,
    })
    expect(requiredToolsOnce).toBeUndefined()
  })

  it("RV-08：novelMode 是显式入参，不再另读全局 store（store 关闭但入参开启 → 仍武装）", async () => {
    const previous = useWikiStore.getState().novelMode
    useWikiStore.setState({ novelMode: false })
    try {
      const { requiredToolsOnce } = await armFor("写第 3 章", { novelMode: true })
      expect(requiredToolsOnce).toEqual(["run_chapter_workflow"])
    } finally {
      useWikiStore.setState({ novelMode: previous })
    }
  })

  it("RV-08：novelMode: false 显式关闭时不武装（与工具注册同源）", async () => {
    const { requiredToolsOnce } = await armFor("写第 3 章", { novelMode: false })
    expect(requiredToolsOnce).toBeUndefined()
  })

  it("RV-03：getPlanBlueprint 接通到已注册的 run_chapter_workflow（不再是死代码）", async () => {
    const deepRunnerWithInput = vi.fn(async () => ({
      finalContent: "正文",
      taskBrief: "任务书",
      draftContent: "初稿",
      reviewResults: [],
      decisionGates: {},
      manualReviewRequired: false,
      retryCount: 0,
      partial: false,
      partialReason: null,
      status: "passed",
      verdict: "pass",
      findings: [],
      revised: false,
    })) as never
    const { registry } = await armFor("写第 3 章", {
      runDeepChapterGeneration: deepRunnerWithInput,
      getPlanBlueprint: () => "会话层已确认计划：场景序列 1→2→3",
    })
    const tool = registry.get("run_chapter_workflow")
    expect(tool).toBeDefined()
    await tool!.execute({ userRequest: "写第 3 章", chapterNumber: 3 })
    expect(deepRunnerWithInput).toHaveBeenCalledWith(
      expect.objectContaining({ planBlueprint: "会话层已确认计划：场景序列 1→2→3" }),
      expect.any(Object),
      undefined,
      undefined,
      expect.any(Function),
    )
  })

  it("RV-02：兜底参数携带章节号与计划（getFallbackParams 优先）", async () => {
    const { registry } = await armFor("写第 3 章", {
      getFallbackParams: () => ({ chapterNumber: 7, planBlueprint: "已确认计划：七章" }),
    })
    const tool = registry.get("run_chapter_workflow")
    expect(tool?.buildRequiredToolFallbackParams).toBeDefined()
    expect(tool!.buildRequiredToolFallbackParams!({ taskGoal: "写第 3 章" })).toEqual({
      userRequest: "写第 3 章",
      chapterNumber: 7,
      planBlueprint: "已确认计划：七章",
    })
  })

  it("RV-02：未给 getFallbackParams 时章号回落到 taskRoute，计划回落到 getPlanBlueprint", async () => {
    const { registry } = await armFor("写第 12 章", {
      getPlanBlueprint: () => "会话层计划",
    })
    const tool = registry.get("run_chapter_workflow")
    expect(tool!.buildRequiredToolFallbackParams!({ taskGoal: "写第 12 章" })).toEqual({
      userRequest: "写第 12 章",
      chapterNumber: 12,
      planBlueprint: "会话层计划",
    })
  })
})

describe("TASK-005：技能预加载、apply_skill 空参列表与系统提示词文档", () => {
  it("显式注入 getUserSkills / getSkillConfig 后 apply_skill 可返回模板，空参返回排序清单", async () => {
    const registry = new ToolRegistry()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "润色第 5 章对话",
      llmConfig: LLM,
      getSkillConfig: () => null,
      getUserSkills: () => [
        {
          id: "skill:b",
          name: "白描对白",
          description: "",
          kind: ["style"],
          stages: ["drafting"],
          modes: ["standard"],
          content: "对白简短克制，拒绝说明书式台词。",
          source: "project",
        },
        {
          id: "skill:a",
          name: "暗流铺垫",
          description: "",
          kind: ["structure"],
          stages: ["planning"],
          modes: ["standard"],
          content: "每场戏结尾留一个未闭合信息差。",
          source: "project",
        },
      ] as any,
      deps: { runner: fakeRunner([]), registry },
    })

    const applyTool = registry.get("apply_skill")
    expect(applyTool).toBeDefined()

    const listOutput = await applyTool!.execute({})
    expect(listOutput).not.toContain("undefined")
    expect(listOutput).toContain("暗流铺垫")
    expect(listOutput).toContain("白描对白")
    expect(listOutput).toContain("skill:a")
    expect(listOutput).toContain("skill:b")

    const blankOutput = await applyTool!.execute({ skillName: "   ", skillId: "" })
    expect(blankOutput).toContain("当前可用写作 Skill")
    expect(blankOutput).not.toContain("未找到 Skill「undefined」")

    const templateOutput = await applyTool!.execute({ skillName: "白描对白" })
    expect(templateOutput).toContain("对白简短克制，拒绝说明书式台词。")
  })

  it("MAIN_CONTROL_SYSTEM_PROMPT 列出新增只读/门控/技能/大纲工具并保留 Draft-first 禁令", () => {
    for (const toolName of [
      "workflow_next",
      "canon_query",
      "character_read",
      "foreshadowing_list",
      "audit_longform_health",
      "gate_check_mechanical",
      "apply_skill",
      "write_outline_node",
      "write_chapter",
    ]) {
      expect(MAIN_CONTROL_SYSTEM_PROMPT).toContain(toolName)
    }
    expect(MAIN_CONTROL_SYSTEM_PROMPT).toContain("tool_search")
    expect(MAIN_CONTROL_SYSTEM_PROMPT).toContain("草稿区")
    expect(MAIN_CONTROL_SYSTEM_PROMPT).toContain("严禁直写正式记忆")
  })
})

describe("TASK-003：3 档固定主控工具掩码与 write_memory 严格排除", () => {
  it("DISALLOWED_MAIN_CONTROL_TOOLS 与 3 个固定掩码均严格排除 write_memory/route_task/trim_context", () => {
    expect(DISALLOWED_MAIN_CONTROL_TOOLS).toContain("write_memory")
    expect(DISALLOWED_MAIN_CONTROL_TOOLS).toContain("route_task")
    expect(DISALLOWED_MAIN_CONTROL_TOOLS).toContain("trim_context")

    for (const profile of ["read_plan", "write_edit", "full"] as const) {
      const mask = resolveMainControlToolMask(profile)
      expect(mask).toBe(MAIN_CONTROL_TOOL_MASKS[profile])
      for (const forbidden of DISALLOWED_MAIN_CONTROL_TOOLS) {
        expect(mask).not.toContain(forbidden)
      }
      // 稳定字典序保证相同档位跨轮逐字节一致
      const sorted = [...mask].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      expect([...mask]).toEqual(sorted)
    }

    expect(MAIN_CONTROL_TOOL_MASKS.read_plan).toContain("read_chapter")
    expect(MAIN_CONTROL_TOOL_MASKS.read_plan).toContain("write_outline_node")
    expect(MAIN_CONTROL_TOOL_MASKS.read_plan).not.toContain("write_chapter")
    expect(MAIN_CONTROL_TOOL_MASKS.read_plan).not.toContain("run_chapter_workflow")

    expect(MAIN_CONTROL_TOOL_MASKS.write_edit).toContain("write_chapter")
    expect(MAIN_CONTROL_TOOL_MASKS.write_edit).toContain("run_chapter_workflow")
    expect(MAIN_CONTROL_TOOL_MASKS.write_edit).not.toContain("write_outline_node")

    expect(MAIN_CONTROL_TOOL_MASKS.full).toContain("write_chapter")
    expect(MAIN_CONTROL_TOOL_MASKS.full).toContain("write_outline_node")
    expect(MAIN_CONTROL_TOOL_MASKS.full).toContain("run_chapter_workflow")
  })

  it("同档位不同目标生成逐字节一致的 enabledToolNames 切片并正确收窄主控注册表", async () => {
    const maskA = resolveMainControlToolMask(classifyMainControlIntent("审稿第 3 章"))
    const maskB = resolveMainControlToolMask(classifyMainControlIntent("生成大纲"))
    expect(JSON.stringify(maskA)).toBe(JSON.stringify(maskB))

    const registry = new ToolRegistry()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "审稿第 3 章",
      llmConfig: LLM,
      aiWorkflowMode: "standard",
      runDeepChapterGeneration: vi.fn(async () => ({ ok: true })) as never,
      quality: { scoreChapter: async () => ({ thrill: 8 }), reviseChapter: async (c) => c },
      enabledToolNames: maskA,
      deps: { runner: fakeRunner([]), registry },
    })

    const names = registry.list().map((tool) => tool.name)
    expect(names).toContain("read_chapter")
    expect(names).toContain("score_chapter")
    expect(names).toContain("write_outline_node")
    expect(names).not.toContain("write_chapter")
    expect(names).not.toContain("run_chapter_workflow")
    expect(names).not.toContain("write_memory")
  })

  it("intentToolMask: true 按 goal 自动派生 read_plan / write_edit / full，显式 enabledToolNames 优先且永不含 write_memory", async () => {
    const deepRunner = vi.fn(async () => ({ ok: true })) as never
    const qualityDeps = { scoreChapter: async () => ({ thrill: 8 }), reviseChapter: async (c: string) => c }

    const runAndCollect = async (extra: Record<string, unknown>) => {
      const registry = new ToolRegistry()
      await runMainControlAgent({
        projectPath: "/proj",
        wikiPath: "/proj/wiki",
        goal: "审稿第 3 章",
        llmConfig: LLM,
        aiWorkflowMode: "standard",
        runDeepChapterGeneration: deepRunner,
        quality: qualityDeps,
        deps: { runner: fakeRunner([]), registry },
        ...extra,
      } as never)
      return registry.list().map((t) => t.name).sort()
    }

    // 1. 读审类 goal -> read_plan
    const readNames = await runAndCollect({ goal: "审稿第 3 章", intentToolMask: true })
    expect(readNames).toEqual([...MAIN_CONTROL_TOOL_MASKS.read_plan].sort())
    expect(readNames).not.toContain("write_memory")

    // 2. 写作类 goal -> write_edit
    const writeNames = await runAndCollect({ goal: "写第 5 章", intentToolMask: true })
    expect(writeNames).toEqual([...MAIN_CONTROL_TOOL_MASKS.write_edit].sort())
    expect(writeNames).not.toContain("write_memory")

    // 3. 通用 goal -> full
    const fullNames = await runAndCollect({ goal: "任意自由目标", intentToolMask: true })
    expect(fullNames).toEqual([...MAIN_CONTROL_TOOL_MASKS.full].sort())
    expect(fullNames).not.toContain("write_memory")

    // 4. 显式 enabledToolNames 优先于 intentToolMask（且仍屏蔽 write_memory）
    const overrideNames = await runAndCollect({
      goal: "写第 5 章",
      intentToolMask: true,
      enabledToolNames: ["read_chapter", "write_memory"],
    })
    expect(overrideNames).toEqual(["read_chapter"])
  })
})

describe("TASK-002：主控 confirm 审批、取消与中止语义", () => {
  beforeEach(() => {
    resetApprovedToolCalls()
  })

  it("完整保留 approval_required 与 cancelled 状态到 steps 与 toWorkflowToolCalls，且未批准步骤不产出草稿", async () => {
    const runner = {
      async run(_cfg: unknown, _reg: unknown, _msgs: unknown, cb: AgentRunCallbacks): Promise<AgentRunRecord> {
        cb.onToolCall({ id: "call_confirm_1", name: "write_chapter", arguments: { name: "第1章" } })
        cb.onToolEvent?.({
          type: "approval_required",
          callId: "call_confirm_1",
          name: "write_chapter",
          params: { name: "第1章" },
          preview: "即将写入草稿「第1章」（字数：10字）",
          result: "尚未执行：需要确认",
          timestamp: 10,
        })
        cb.onToolCall({ id: "call_cancel_1", name: "write_outline_node", arguments: { id: "n1" } })
        cb.onToolEvent?.({
          type: "cancelled",
          callId: "call_cancel_1",
          name: "write_outline_node",
          params: { id: "n1" },
          result: "操作已取消",
          timestamp: 20,
        })
        return {
          roundsUsed: 1,
          finalText: "等待用户确认。",
          toolCalls: [
            {
              id: "call_confirm_1",
              name: "write_chapter",
              params: { name: "第1章" },
              result: "已生成章节草稿「第1章」，等待确认保存。\n草稿ID: draft_fake_preview\n字数：10字",
              preview: "即将写入草稿「第1章」（字数：10字）",
              status: "approval_required",
              startedAt: 1,
              finishedAt: 10,
            },
            {
              id: "call_cancel_1",
              name: "write_outline_node",
              params: { id: "n1" },
              result: "操作已取消",
              status: "cancelled",
              startedAt: 11,
              finishedAt: 20,
            },
          ],
        }
      },
    }

    const out = await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "写第1章",
      llmConfig: LLM,
      deps: { runner, registry: new ToolRegistry() },
    })

    expect(out.steps.map((s) => ({ callId: s.callId, status: s.status, preview: s.preview }))).toEqual([
      {
        callId: "call_confirm_1",
        status: "approval_required",
        preview: "即将写入草稿「第1章」（字数：10字）",
      },
      {
        callId: "call_cancel_1",
        status: "cancelled",
        preview: undefined,
      },
    ])
    expect(out.drafts).toEqual([])
    const wfCalls = toWorkflowToolCalls(out.steps)
    expect(wfCalls.map((c) => c.status)).toEqual(["approval_required", "cancelled"])
  })

  it("approveToolCall 复用 approveConfirmedToolCall 真实执行待确认写入并更新 steps/drafts，rejectToolCall 将步骤转为 cancelled", async () => {
    const registry = new ToolRegistry()
    const realWriteExec = vi.fn(async () => "已生成章节草稿「第2章」，等待确认保存。\n草稿ID: draft_approved_2\n字数：88字")

    const runner = {
      async run(_cfg: unknown, reg: ToolRegistry, _msgs: unknown, cb: AgentRunCallbacks): Promise<AgentRunRecord> {
        // buildAgentConfig 完成后在 runner 执行期覆盖 write_chapter 以挂接 spy（与生产共用同一 registry 实例）
        expect(reg.get("write_chapter")?.permission).toBe("confirm")
        reg.register({
          name: "write_chapter",
          description: "写草稿",
          category: "write",
          permission: "confirm",
          parameters: {},
          generatePreview: async () => "预览第2章",
          execute: realWriteExec,
        })
        cb.onToolCall({ id: "call_ok_2", name: "write_chapter", arguments: { name: "第2章", content: "正文" } })
        cb.onToolEvent?.({
          type: "approval_required",
          callId: "call_ok_2",
          name: "write_chapter",
          params: { name: "第2章", content: "正文" },
          preview: "预览第2章",
          result: "尚未执行",
          timestamp: 50,
        })
        cb.onToolCall({ id: "call_rej_3", name: "write_chapter", arguments: { name: "第3章", content: "正文" } })
        cb.onToolEvent?.({
          type: "approval_required",
          callId: "call_rej_3",
          name: "write_chapter",
          params: { name: "第3章", content: "正文" },
          preview: "预览第3章",
          result: "尚未执行",
          timestamp: 60,
        })
        return {
          roundsUsed: 1,
          finalText: "待确认",
          toolCalls: [
            {
              id: "call_ok_2",
              name: "write_chapter",
              params: { name: "第2章", content: "正文" },
              result: "尚未执行",
              preview: "预览第2章",
              status: "approval_required",
              startedAt: 40,
              finishedAt: 50,
            },
            {
              id: "call_rej_3",
              name: "write_chapter",
              params: { name: "第3章", content: "正文" },
              result: "尚未执行",
              preview: "预览第3章",
              status: "approval_required",
              startedAt: 55,
              finishedAt: 60,
            },
          ],
        }
      },
    }

    const out = await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "写草稿",
      llmConfig: LLM,
      deps: { runner, registry },
    })

    expect(realWriteExec).not.toHaveBeenCalled()
    expect(out.drafts).toEqual([])

    const approveOutcome = await out.approveToolCall!("call_ok_2")
    expect(realWriteExec).toHaveBeenCalledTimes(1)
    expect(approveOutcome.ok).toBe(true)
    expect(approveOutcome.approved).toBe(true)
    expect(approveOutcome.step?.status).toBe("done")
    expect(approveOutcome.drafts.map((d) => d.id)).toEqual(["draft_approved_2"])

    // 幂等防重：同一 callId 不得重复执行
    const dupOutcome = await out.approveToolCall!("call_ok_2")
    expect(dupOutcome.approved).toBe(false)
    expect(realWriteExec).toHaveBeenCalledTimes(1)

    // 拒绝：变为 cancelled，且不得触发 execute
    expect(out.rejectToolCall!("call_rej_3", "用户取消")).toBe(true)
    expect(realWriteExec).toHaveBeenCalledTimes(1)
    expect(out.steps.find((s) => s.callId === "call_rej_3")?.status).toBe("cancelled")
  })

  it("signal 已中止时 out.ok 为 false 且未完步骤收敛为 cancelled", async () => {
    const controller = new AbortController()
    const runner = {
      async run(_cfg: unknown, _reg: unknown, _msgs: unknown, cb: AgentRunCallbacks): Promise<AgentRunRecord> {
        cb.onToolCall({ id: "call_aborted", name: "read_chapter", arguments: { name: "第1章" } })
        controller.abort()
        return {
          roundsUsed: 1,
          finalText: "中断前残余输出",
          toolCalls: [
            {
              id: "call_aborted",
              name: "read_chapter",
              params: {},
              result: "",
              status: "running",
              startedAt: 1,
              finishedAt: 0,
            },
          ],
        }
      },
    }

    const out = await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "读第1章",
      llmConfig: LLM,
      signal: controller.signal,
      deps: { runner, registry: new ToolRegistry() },
    })

    expect(out.ok).toBe(false)
    expect(out.error).toBe("操作已取消")
    expect(out.steps[0]?.status).toBe("cancelled")
  })

  it("approveConfirmedToolCall 幂等返回 null 时步骤状态退化为 error 且不得卡在 running", async () => {
    const registry = new ToolRegistry()
    const execSpy = vi.fn(async () => "已写入")
    registry.register({
      name: "write_chapter",
      category: "write",
      description: "写章",
      permission: "confirm",
      parameters: {},
      execute: execSpy,
    })
    const emitted: string[] = []
    const steps: mainControl.MainControlStep[] = [
      {
        callId: "call_dup_ext",
        name: "write_chapter",
        params: { name: "第9章" },
        status: "approval_required",
        result: "待确认",
        at: 1,
      },
    ]
    const controller = createMainControlConfirmController({
      registry,
      steps,
      drafts: [],
      now: () => 42,
      onStep: (s) => emitted.push(s.status),
      extractDrafts: () => [],
    })
    const call = { id: "call_dup_ext", name: "write_chapter", arguments: { name: "第9章" } }
    controller.registerPendingCall(call)

    // 先由外部幂等集合消费掉该 callId，使控制器内 approveConfirmedToolCall 返回 null
    await approveConfirmedToolCall(call, registry, {
      onText: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      onToolError: () => {},
      onDone: () => {},
      onError: () => {},
    })

    const outcome = await controller.approveToolCall("call_dup_ext")
    expect(outcome.ok).toBe(false)
    expect(outcome.approved).toBe(false)
    expect(outcome.step?.status).toBe("error")
    expect(outcome.step?.finishedAt).toBe(42)
    expect(emitted).toEqual(["running", "error"])
    expect(execSpy).toHaveBeenCalledTimes(1)
  })

  it("STD-W15-LOW-02：存在 approval_required 或 running 步骤时即使有文本回复 out.ok 仍为 false", async () => {
    const runner = {
      async run(_cfg: unknown, _reg: unknown, _msgs: unknown, cb: AgentRunCallbacks): Promise<AgentRunRecord> {
        cb.onToolEvent?.({
          type: "approval_required",
          callId: "call_pending_1",
          name: "write_chapter",
          params: { name: "第2章" },
          result: "等待确认",
          timestamp: 1,
        })
        return {
          roundsUsed: 1,
          finalText: "已请求写入审批，等待确认",
          toolCalls: [
            {
              id: "call_pending_1",
              name: "write_chapter",
              params: { name: "第2章" },
              result: "",
              status: "approval_required",
              startedAt: 1,
              finishedAt: 0,
            },
          ],
        }
      },
    }

    const out = await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "写第2章",
      llmConfig: LLM,
      deps: { runner, registry: new ToolRegistry() },
    })

    expect(out.steps.some((s) => s.status === "approval_required")).toBe(true)
    expect(out.finalText).toBe("已请求写入审批，等待确认")
    expect(out.ok).toBe(false)
  })

  it("W2-2: runMainControlAgent 将 novelMode 透传给 buildAgentConfig（使 headless load_context 不丢失模式标记）", async () => {
    const agentConfig = await import("@/lib/agent/config")
    const spy = vi.spyOn(agentConfig, "buildAgentConfig")
    try {
      await runMainControlAgent({
        projectPath: "/proj",
        wikiPath: "/proj/wiki",
        goal: "写第3章",
        llmConfig: LLM,
        novelMode: true,
        buildContextOptions: { offlineMode: true },
        deps: { runner: fakeRunner([]), registry: new ToolRegistry() },
      })
      expect(spy).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.any(ToolRegistry),
        expect.objectContaining({
          novelMode: true,
          buildContextOptions: { offlineMode: true },
        }),
      )

      spy.mockClear()
      await runMainControlAgent({
        projectPath: "/proj",
        wikiPath: "/proj/wiki",
        goal: "写第3章",
        llmConfig: LLM,
        novelMode: false,
        runDeepChapterGeneration: vi.fn(),
        deps: { runner: fakeRunner([]), registry: new ToolRegistry() },
      })
      expect(spy).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.any(ToolRegistry),
        expect.objectContaining({
          novelMode: false,
        }),
      )
    } finally {
      spy.mockRestore()
    }
  })

  it("W2-3: enableStage2WriteTools 为 true 时注册 4 项 confirm 写工具并启用 Stage 2 掩码，默认保持 22 基础工具不变", async () => {
    expect(resolveMainControlToolMask("read_plan")).toBe(MAIN_CONTROL_TOOL_MASKS.read_plan)
    expect(resolveMainControlToolMask("read_plan", { enableStage2WriteTools: true })).toBe(
      MAIN_CONTROL_STAGE2_TOOL_MASKS.read_plan,
    )
    expect(MAIN_CONTROL_STAGE2_TOOL_MASKS.write_edit).toBe(MAIN_CONTROL_TOOL_MASKS.write_edit)
    for (const writeTool of MAIN_CONTROL_MCP_WRITE_TOOL_NAMES) {
      expect(MAIN_CONTROL_STAGE2_TOOL_MASKS.read_plan).toContain(writeTool)
      expect(MAIN_CONTROL_STAGE2_TOOL_MASKS.full).toContain(writeTool)
      expect(MAIN_CONTROL_TOOL_MASKS.full).not.toContain(writeTool)
    }
    expect(MAIN_CONTROL_STAGE2_TOOL_MASKS.full).not.toContain("write_memory")

    const registryDefault = new ToolRegistry()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "审计全书健康与规划设定",
      llmConfig: LLM,
      deps: { runner: fakeRunner([]), registry: registryDefault },
    })
    expect(registryDefault.list().map((t) => t.name)).toHaveLength(22)

    const registryStage2ReadPlan = new ToolRegistry()
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "审稿并规划第 3 章设定",
      llmConfig: LLM,
      intentToolMask: true,
      enableStage2WriteTools: true,
      deps: { runner: fakeRunner([]), registry: registryStage2ReadPlan },
    })
    for (const writeTool of MAIN_CONTROL_MCP_WRITE_TOOL_NAMES) {
      const registered = registryStage2ReadPlan.get(writeTool)
      expect(registered).toBeTruthy()
      expect(registered?.category).toBe("write")
      expect(registered?.permission).toBe("confirm")
    }
    expect(registryStage2ReadPlan.has("write_memory")).toBe(false)

    // 审批确认 Stage 2 写工具可通过 approveToolCall 执行 mcpWriteDeps 并转为 done
    const runDirectorUpsertWorld = vi.fn(async () => ({
      projectPath: "/proj",
      path: "/proj/.novel/world-blueprint.json",
      worldType: "悬疑",
    }) as any)
    const approvalRunner = {
      async run(_cfg: unknown, reg: ToolRegistry, _msgs: unknown, callbacks: AgentRunCallbacks) {
        expect(reg.get("director_upsert_world")?.permission).toBe("confirm")
        callbacks.onToolCall({
          id: "call_world_1",
          name: "director_upsert_world",
          arguments: { worldType: "悬疑" },
        })
        callbacks.onToolEvent?.({
          type: "approval_required",
          callId: "call_world_1",
          name: "director_upsert_world",
          params: { worldType: "悬疑" },
          preview: "待确认更新世界观",
          result: "尚未执行",
          timestamp: 1,
        })
        return {
          toolCalls: [
            {
              id: "call_world_1",
              name: "director_upsert_world",
              params: { worldType: "悬疑" },
              result: "尚未执行",
              preview: "待确认更新世界观",
              status: "approval_required" as const,
              startedAt: 1,
              finishedAt: 2,
            },
          ],
          roundsUsed: 1,
          finalText: "请确认世界观更新",
        }
      },
    }
    const approvalOut = await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "更新世界观设定",
      llmConfig: LLM,
      enableStage2WriteTools: true,
      deps: {
        runner: approvalRunner as never,
        registry: new ToolRegistry(),
        mcpWriteDeps: { runDirectorUpsertWorld },
      },
    })
    expect(runDirectorUpsertWorld).not.toHaveBeenCalled()
    const outcome = await approvalOut.approveToolCall!("call_world_1")
    expect(outcome.ok).toBe(true)
    expect(outcome.approved).toBe(true)
    expect(outcome.step?.status).toBe("done")
    expect(runDirectorUpsertWorld).toHaveBeenCalledWith("/proj", { worldType: "悬疑" })
  })

  it("W2-3: getSelectedSkillsPrompt 仅注入首条 user 消息与 run_chapter_workflow，system prompt 保持静态不变", async () => {
    const capturedMessages: AgentMessage[][] = []
    const deepRunner = vi.fn(async () => ({
      finalContent: "正文",
      taskBrief: "brief",
      draftContent: "draft",
      reviewResults: [],
      revised: false,
      decisionGates: {} as never,
      manualReviewRequired: false,
      retryCount: 0,
      partial: false,
      partialReason: null,
    }))
    const capturingRunner = {
      async run(_cfg: AgentConfig, reg: ToolRegistry, messages: AgentMessage[], callbacks: AgentRunCallbacks) {
        capturedMessages.push(messages)
        const wfTool = reg.get("run_chapter_workflow")
        if (wfTool) {
          await wfTool.execute({ intent: "write_chapter", userRequest: "写第3章", chapterNumber: 3 })
        }
        callbacks.onText("完成。")
        callbacks.onDone()
        return { toolCalls: [], roundsUsed: 1, finalText: "完成。" }
      },
    }

    // 1. 显式回调优先级最高
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "写第 3 章",
      llmConfig: LLM,
      aiWorkflowMode: "standard",
      runDeepChapterGeneration: deepRunner as never,
      getSelectedSkillsPrompt: () => "## 激活写作技能\n少用形容词",
      deps: { runner: capturingRunner as never, registry: new ToolRegistry() },
    })

    expect(capturedMessages[0]?.[0]).toEqual({
      role: "system",
      content: [{ type: "text", text: MAIN_CONTROL_SYSTEM_PROMPT, cacheControl: true }],
    })
    expect(capturedMessages[0]?.[1]).toEqual({
      role: "user",
      content: "## 激活写作技能\n少用形容词\n\n写第 3 章",
    })
    expect(deepRunner).toHaveBeenCalledWith(
      expect.objectContaining({ skillsPrompt: "## 激活写作技能\n少用形容词" }),
      expect.any(Object),
      undefined,
      undefined,
      expect.any(Function),
    )

    // 2. 未显式提供 getSelectedSkillsPrompt 但传入 novelConfig 时，按 stage=chat 自动解析写作技能
    vi.mocked(readFile).mockImplementation(async (filePath: string) => {
      if (filePath.replace(/\\/g, "/").endsWith(".niko-buddy/writing-skills.json")) {
        return JSON.stringify({
          version: 1,
          selectedSkillId: null,
          disabledSkillIds: [],
          skills: [
            {
              id: "skill_custom_1",
              name: "潜行描写",
              content: "环境细节优先于心理独白。",
              source: "uploaded",
              priority: 80,
            },
          ],
          categories: [],
        })
      }
      return ""
    })

    const { DEFAULT_NOVEL_CONFIG } = await import("@/stores/wiki-store")
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "继续写第 4 章",
      llmConfig: LLM,
      novelConfig: {
        ...DEFAULT_NOVEL_CONFIG,
        taskSkillNames: {
          ...DEFAULT_NOVEL_CONFIG.taskSkillNames,
          writing: ["潜行描写"],
        },
      },
      deps: { runner: capturingRunner as never, registry: new ToolRegistry() },
    })

    expect(capturedMessages[1]?.[0]).toEqual({
      role: "system",
      content: [{ type: "text", text: MAIN_CONTROL_SYSTEM_PROMPT, cacheControl: true }],
    })
    expect(capturedMessages[1]?.[1]?.content).toContain("潜行描写")
    expect(capturedMessages[1]?.[1]?.content).toContain("环境细节优先于心理独白。")
    expect(capturedMessages[1]?.[1]?.content).toContain("继续写第 4 章")
  })
})

describe("W3-4 MainControl Opt-in 项目生命周期工具门控", () => {
  it("保持 MAIN_CONTROL_TOOLS 恒为 22 项，默认及未开启时不挂载 project_create / project_open / project_switch", async () => {
    expect(MAIN_CONTROL_TOOLS).toHaveLength(22)
    expect(MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES).toEqual([
      "project_create",
      "project_open",
      "project_switch",
    ])
    for (const toolName of MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES) {
      expect(MAIN_CONTROL_TOOLS).not.toContain(toolName)
      expect(MAIN_CONTROL_TOOL_MASKS.read_plan).not.toContain(toolName)
      expect(MAIN_CONTROL_TOOL_MASKS.write_edit).not.toContain(toolName)
      expect(MAIN_CONTROL_TOOL_MASKS.full).not.toContain(toolName)
      expect(MAIN_CONTROL_STAGE2_TOOL_MASKS.full).not.toContain(toolName)
    }

    expect(resolveMainControlToolMask("full")).not.toContain("project_create")
    expect(
      resolveMainControlToolMask("read_plan", { enableProjectLifecycleTools: true }),
    ).toEqual(expect.arrayContaining([...MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES]))

    let capturedTools: string[] = []
    const runner = {
      run: vi.fn(async (config: AgentConfig, _reg: ToolRegistry) => {
        capturedTools = config.tools.map((tool) => tool.name)
        return {
          toolCalls: [],
          roundsUsed: 1,
          finalText: "ok",
        }
      }),
    }

    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "检查当前项目状态",
      llmConfig: LLM,
      intentToolMask: true,
      deps: { runner: runner as never, registry: new ToolRegistry() },
    })

    for (const toolName of MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES) {
      expect(capturedTools).not.toContain(toolName)
    }
  })

  it("enableProjectLifecycleTools: true 时在运行时动态挂载并严格经 confirm 预览与受信任边界校验后激活", async () => {
    const createProjectMock = vi.fn(async (name: string, parentDir: string) => ({
      id: "id_new_book",
      name,
      path: `${parentDir}/${name}`,
    }))
    const activateProjectMock = vi.fn(async ({ project, mode }) => ({
      projectPath: project.path,
      projectId: project.id,
      name: project.name,
      mode,
    }))

    let capturedTools: string[] = []
    const registry = new ToolRegistry()
    const runner = {
      run: vi.fn(async (config: AgentConfig, reg: ToolRegistry, _msgs: AgentMessage[], callbacks: AgentRunCallbacks) => {
        capturedTools = config.tools.map((tool) => tool.name)
        expect(capturedTools).toEqual(
          expect.arrayContaining([...MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES]),
        )
        const createTool = reg.get("project_create")!
        expect(createTool.category).toBe("write")
        expect(createTool.permission).toBe("confirm")

        const args = { name: "NewWorldBook", parentDir: "D:/TrustedWorkspaces" }
        const preview = await createTool.generatePreview!(args)
        expect(preview).toContain("D:/TrustedWorkspaces/NewWorldBook")
        expect(createProjectMock).not.toHaveBeenCalled()

        callbacks.onToolCall({
          id: "call_proj_create",
          name: "project_create",
          arguments: args,
        })
        callbacks.onToolEvent?.({
          type: "approval_required",
          callId: "call_proj_create",
          name: "project_create",
          params: args,
          preview,
          result: preview,
          timestamp: 1,
        })
        return {
          toolCalls: [
            {
              id: "call_proj_create",
              name: "project_create",
              params: args,
              result: preview,
              preview,
              status: "approval_required" as const,
              startedAt: 1,
              finishedAt: 2,
            },
          ],
          roundsUsed: 1,
          finalText: "等待用户确认创建项目",
        }
      }),
    }

    const res = await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "在受信任目录新建项目 NewWorldBook",
      llmConfig: LLM,
      intentToolMask: true,
      enableProjectLifecycleTools: true,
      deps: {
        runner: runner as never,
        registry,
        projectToolsDeps: {
          getTrustedWorkspaceRoots: async () => ["D:/TrustedWorkspaces"],
          createProject: createProjectMock,
          activateProject: activateProjectMock,
        },
      },
    })

    expect(MAIN_CONTROL_TOOLS).toHaveLength(22)
    expect(capturedTools).toContain("project_create")
    expect(res.steps[0]?.status).toBe("approval_required")
    expect(res.steps[0]?.preview).toContain("D:/TrustedWorkspaces/NewWorldBook")
    expect(createProjectMock).not.toHaveBeenCalled()
    expect(activateProjectMock).not.toHaveBeenCalled()

    const outcome = await res.approveToolCall!("call_proj_create")
    expect(outcome.ok).toBe(true)
    expect(createProjectMock).toHaveBeenCalledWith("NewWorldBook", "D:/TrustedWorkspaces")
    expect(activateProjectMock).toHaveBeenCalledWith({
      project: {
        id: "id_new_book",
        name: "NewWorldBook",
        path: "D:/TrustedWorkspaces/NewWorldBook",
      },
      mode: "create",
    })
  })

  it("delegate_antigravity_subagent 默认关闭；enableAntigravitySubagentTool: true 时动态挂载并经 confirm 审批后执行受控委派", async () => {
    expect(resolveMainControlToolMask("full")).not.toContain("delegate_antigravity_subagent")
    expect(
      resolveMainControlToolMask("read_plan", { enableAntigravitySubagentTool: true }),
    ).toEqual(expect.arrayContaining([...MAIN_CONTROL_ANTIGRAVITY_SUBAGENT_TOOL_NAMES]))

    const runSubagentMock = vi.fn(async () => ({
      ok: true,
      role: "reviewer",
      sandbox: true,
      workspacePath: "/proj",
      binaryPath: "agy",
      status: "SUCCESS",
      conversationId: "conv-sub-1",
      response: "未发现设定冲突",
      error: null,
      stderrSummary: null,
      durationSeconds: 1.5,
      numTurns: 1,
      usage: null,
      exitCode: 0,
    }))

    let capturedDefaultTools: string[] = []
    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "检查现状",
      llmConfig: LLM,
      intentToolMask: true,
      deps: {
        registry: new ToolRegistry(),
        runner: {
          run: vi.fn(async (config: AgentConfig) => {
            capturedDefaultTools = config.tools.map((tool) => tool.name)
            return { toolCalls: [], roundsUsed: 1, finalText: "ok" }
          }),
        } as never,
      },
    })
    expect(capturedDefaultTools).not.toContain("delegate_antigravity_subagent")

    const registry = new ToolRegistry()
    let capturedOptInTools: string[] = []
    const runner = {
      run: vi.fn(async (config: AgentConfig, reg: ToolRegistry, _msgs: AgentMessage[], callbacks: AgentRunCallbacks) => {
        capturedOptInTools = config.tools.map((tool) => tool.name)
        const subagentTool = reg.get("delegate_antigravity_subagent")!
        expect(subagentTool.category).toBe("action")
        expect(subagentTool.permission).toBe("confirm")

        const args = { task: "审校第 12 章连续性", role: "reviewer" }
        const preview = await subagentTool.generatePreview!(args)
        expect(preview).toContain("开启（--sandbox）")
        expect(runSubagentMock).not.toHaveBeenCalled()

        callbacks.onToolCall({
          id: "call_agy_subagent_1",
          name: "delegate_antigravity_subagent",
          arguments: args,
        })
        callbacks.onToolEvent?.({
          type: "approval_required",
          callId: "call_agy_subagent_1",
          name: "delegate_antigravity_subagent",
          params: args,
          preview,
          result: preview,
          timestamp: 1,
        })
        return {
          toolCalls: [
            {
              id: "call_agy_subagent_1",
              name: "delegate_antigravity_subagent",
              params: args,
              result: preview,
              preview,
              status: "approval_required" as const,
              startedAt: 1,
              finishedAt: 2,
            },
          ],
          roundsUsed: 1,
          finalText: "等待用户确认委派受控子智能体",
        }
      }),
    }

    const res = await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "让受控 Antigravity 子智能体审校第 12 章",
      llmConfig: LLM,
      intentToolMask: true,
      enableAntigravitySubagentTool: true,
      deps: {
        runner: runner as never,
        registry,
        antigravitySubagentDeps: {
          isDesktop: () => true,
          runSubagent: runSubagentMock,
        },
      },
    })

    expect(MAIN_CONTROL_TOOLS).toHaveLength(22)
    expect(capturedOptInTools).toContain("delegate_antigravity_subagent")
    expect(res.steps[0]?.status).toBe("approval_required")
    expect(runSubagentMock).not.toHaveBeenCalled()

    const outcome = await res.approveToolCall!("call_agy_subagent_1")
    expect(outcome.ok).toBe(true)
    expect(outcome.continuationFinalText).toBeUndefined()
    expect(runner.run).toHaveBeenCalledTimes(1)
    expect(runSubagentMock).toHaveBeenCalledWith(
      expect.objectContaining({
        task: "审校第 12 章连续性",
        role: "reviewer",
        workspacePath: "/proj",
        sandbox: true,
        runId: expect.any(String),
      }),
      { signal: undefined },
    )
    expect(outcome.step?.result).toContain("未发现设定冲突")
  })

  it("continueAfterApproval: true 时批准 delegate_antigravity_subagent 回流 AgentRunner 生成 continuationFinalText，且严守 maxPostApprovalContinuations 与 Draft-first", async () => {
    const runSubagentMock = vi.fn(async () => ({
      ok: true,
      role: "reviewer",
      sandbox: true,
      workspacePath: "/proj",
      binaryPath: "agy",
      status: "SUCCESS",
      conversationId: "conv-sub-cont",
      response: "第 12 章第 3 段发现时间线倒错，建议调整出场顺序。",
      error: null,
      stderrSummary: null,
      durationSeconds: 1.8,
      numTurns: 1,
      usage: null,
      exitCode: 0,
    }))

    const capturedRuns: Array<{ config: AgentConfig; messages: AgentMessage[] }> = []
    const runner = {
      run: vi.fn(async (config: AgentConfig, reg: ToolRegistry, messages: AgentMessage[], callbacks: AgentRunCallbacks) => {
        capturedRuns.push({ config, messages })
        const callIndex = capturedRuns.length
        if (callIndex === 1) {
          const args = { task: "审校第 12 章连续性", role: "reviewer" }
          callbacks.onToolCall({ id: "call_sub_cont_1", name: "delegate_antigravity_subagent", arguments: args })
          callbacks.onToolEvent?.({
            type: "approval_required",
            callId: "call_sub_cont_1",
            name: "delegate_antigravity_subagent",
            params: args,
            preview: "预览1",
            result: "预览1",
            timestamp: 1,
          })
          return {
            toolCalls: [
              {
                id: "call_sub_cont_1",
                name: "delegate_antigravity_subagent",
                params: args,
                result: "预览1",
                preview: "预览1",
                status: "approval_required" as const,
                startedAt: 1,
                finishedAt: 2,
              },
            ],
            roundsUsed: 1,
            finalText: "",
          }
        }
        if (callIndex === 2) {
          // 续推回合1：发起另一个待确认委派（绝不得被自动批准）并返回阶段汇报
          expect(config.requiredToolsOnce).toBeUndefined()
          expect(reg.get("write_chapter")?.permission).toBe("confirm")
          const args2 = { task: "复核第 13 章衔接", role: "reviewer" }
          callbacks.onToolCall({ id: "call_sub_cont_2", name: "delegate_antigravity_subagent", arguments: args2 })
          callbacks.onToolEvent?.({
            type: "approval_required",
            callId: "call_sub_cont_2",
            name: "delegate_antigravity_subagent",
            params: args2,
            preview: "预览2",
            result: "预览2",
            timestamp: 10,
          })
          return {
            toolCalls: [
              {
                id: "call_sub_cont_2",
                name: "delegate_antigravity_subagent",
                params: args2,
                result: "预览2",
                preview: "预览2",
                status: "approval_required" as const,
                startedAt: 9,
                finishedAt: 10,
              },
            ],
            roundsUsed: 1,
            finalText: "## 审校汇总\n已收到第 12 章问题清单；第 13 章复核待确认。",
          }
        }
        return { toolCalls: [], roundsUsed: 1, finalText: "不应再次续推" }
      }),
    }

    const res = await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "让受控子智能体审校第 12 章并汇总",
      llmConfig: LLM,
      enableAntigravitySubagentTool: true,
      continueAfterApproval: true,
      maxPostApprovalContinuations: 1,
      deps: {
        runner: runner as never,
        registry: new ToolRegistry(),
        antigravitySubagentDeps: {
          isDesktop: () => true,
          runSubagent: runSubagentMock,
        },
      },
    })

    expect(res.steps[0]?.status).toBe("approval_required")
    expect(runSubagentMock).not.toHaveBeenCalled()

    const firstSignal = new AbortController().signal
    const outcome1 = await res.approveToolCall!("call_sub_cont_1", firstSignal)
    expect(outcome1.ok).toBe(true)
    expect(outcome1.approved).toBe(true)
    expect(outcome1.continuationFinalText).toContain("已收到第 12 章问题清单")
    expect(outcome1.continuationRoundsUsed).toBe(1)
    expect(outcome1.continuationSteps?.[0]?.callId).toBe("call_sub_cont_2")
    expect(outcome1.continuationSteps?.[0]?.status).toBe("approval_required")
    expect(runSubagentMock).toHaveBeenCalledTimes(1)
    expect(runSubagentMock).toHaveBeenCalledWith(
      expect.objectContaining({ runId: expect.any(String) }),
      { signal: firstSignal },
    )
    expect(runner.run).toHaveBeenCalledTimes(2)
    const continuationMsgs = capturedRuns[1]?.messages ?? []
    expect(String(continuationMsgs[continuationMsgs.length - 1]?.content ?? "")).toContain("时间线倒错")

    // 续推留下的第二个 confirm 步骤仍可由人工批准执行，但已达 maxPostApprovalContinuations=1 上限，不得触发第 2 次续推
    const outcome2 = await res.approveToolCall!("call_sub_cont_2")
    expect(outcome2.ok).toBe(true)
    expect(outcome2.approved).toBe(true)
    expect(outcome2.continuationFinalText).toBeUndefined()
    expect(runSubagentMock).toHaveBeenCalledTimes(2)
    expect(runner.run).toHaveBeenCalledTimes(2)
  })

  it("CORR-002：AgentRunner 续推重用 call_0 时隔离命名空间且不覆盖首轮步骤、不触发 approvedCallIds 碰撞", async () => {
    const runSubagentMock = vi.fn(async () => ({
      ok: true,
      role: "reviewer",
      sandbox: true,
      workspacePath: "/proj",
      binaryPath: "agy",
      status: "SUCCESS",
      conversationId: "conv-reused-id",
      response: "发现冲突",
      error: null,
      stderrSummary: null,
      durationSeconds: 1.0,
      numTurns: 1,
      usage: null,
      exitCode: 0,
    }))

    let runCount = 0
    const runner = {
      run: vi.fn(async (_config: AgentConfig, _reg: ToolRegistry, _messages: AgentMessage[], callbacks: AgentRunCallbacks) => {
        runCount += 1
        const args = { task: runCount === 1 ? "首轮审校" : "二轮复核", role: "reviewer" }
        callbacks.onToolCall({ id: "call_0", name: "delegate_antigravity_subagent", arguments: args })
        callbacks.onToolEvent?.({
          type: "approval_required",
          callId: "call_0",
          name: "delegate_antigravity_subagent",
          params: args,
          preview: `预览${runCount}`,
          result: `预览${runCount}`,
          timestamp: runCount * 10,
        })
        return {
          toolCalls: [
            {
              id: "call_0",
              name: "delegate_antigravity_subagent",
              params: args,
              result: `预览${runCount}`,
              preview: `预览${runCount}`,
              status: "approval_required" as const,
              startedAt: runCount * 10,
              finishedAt: runCount * 10 + 1,
            },
          ],
          roundsUsed: 1,
          finalText: runCount === 2 ? "二轮待确认" : "",
        }
      }),
    }

    const liveSteps: Array<{ callId: string; status: string }> = []
    const res = await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "测试续推 callId 隔离",
      llmConfig: LLM,
      enableAntigravitySubagentTool: true,
      continueAfterApproval: true,
      maxPostApprovalContinuations: 2,
      onStep: (step) => liveSteps.push({ callId: step.callId, status: step.status }),
      deps: {
        runner: runner as never,
        registry: new ToolRegistry(),
        antigravitySubagentDeps: {
          isDesktop: () => true,
          runSubagent: runSubagentMock,
        },
      },
    })

    const outcome1 = await res.approveToolCall!("call_0")
    expect(outcome1.ok).toBe(true)
    expect(outcome1.step?.callId).toBe("call_0")
    expect(outcome1.step?.status).toBe("done")
    expect(outcome1.continuationSteps?.[0]?.callId).toBe("call_0#cont-1")
    expect(outcome1.continuationSteps?.[0]?.status).toBe("approval_required")
    expect(liveSteps.some((s) => s.callId === "call_0#cont-1" && s.status === "approval_required")).toBe(true)

    // 首轮步骤必须保留，二轮隔离步骤可顺利批准执行
    const outcome2 = await res.approveToolCall!("call_0#cont-1")
    expect(outcome2.ok).toBe(true)
    expect(outcome2.step?.callId).toBe("call_0#cont-1")
    expect(outcome2.step?.status).toBe("done")
    expect(runSubagentMock).toHaveBeenCalledTimes(2)
  })
})

describe("TASK-W3-06：MainControl 使用 DEFAULT_NOVEL_CONFIG 自动注入默认内置技能", () => {
  it("按 writing / outline / review 任务类型自动注入对应内置技能正文，summary/extract 保持空注入", async () => {
    const capturedMessages: AgentMessage[][] = []
    const deepRunner = vi.fn(async () => ({
      finalContent: "正文",
      taskBrief: "brief",
      draftContent: "draft",
      reviewResults: [],
      revised: false,
      decisionGates: {} as never,
      manualReviewRequired: false,
      retryCount: 0,
      partial: false,
      partialReason: null,
    }))
    const capturingRunner = {
      async run(_cfg: AgentConfig, reg: ToolRegistry, messages: AgentMessage[], callbacks: AgentRunCallbacks) {
        capturedMessages.push(messages)
        const wfTool = reg.get("run_chapter_workflow")
        if (wfTool) {
          await wfTool.execute({ intent: "write_chapter", userRequest: "写第 3 章", chapterNumber: 3 })
        }
        callbacks.onText("完成。")
        callbacks.onDone()
        return { toolCalls: [], roundsUsed: 1, finalText: "完成。" }
      },
    }

    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "写第 3 章",
      llmConfig: LLM,
      aiWorkflowMode: "standard",
      novelConfig: DEFAULT_NOVEL_CONFIG,
      runDeepChapterGeneration: deepRunner as never,
      deps: { runner: capturingRunner as never, registry: new ToolRegistry() },
    })

    const writingUserMsg = String(capturedMessages[0]?.[1]?.content ?? "")
    expect(capturedMessages[0]?.[0]).toEqual({
      role: "system",
      content: [{ type: "text", text: MAIN_CONTROL_SYSTEM_PROMPT, cacheControl: true }],
    })
    expect(writingUserMsg).toContain("## 任务自定义技能（用户配置）")
    expect(writingUserMsg).toContain("### 章节承接")
    expect(writingUserMsg).toContain("确保本章与上一章在人物、情节、情绪、设定四维无缝衔接")
    expect(writingUserMsg).toContain("### 冲突升级")
    expect(writingUserMsg).toContain("让本章在关系、利益、心理或环境层面持续加压")
    expect(writingUserMsg).toContain("### 正文输出协议")
    expect(writingUserMsg).toContain("确保最终回复只包含纯净章节正文")
    expect(writingUserMsg).not.toContain("### 下一章计划")
    expect(writingUserMsg).not.toContain("### 剧情自检")
    expect(writingUserMsg.endsWith("写第 3 章")).toBe(true)
    expect(deepRunner).toHaveBeenCalledWith(
      expect.objectContaining({
        skillsPrompt: expect.stringContaining("### 章节承接"),
      }),
      expect.any(Object),
      undefined,
      undefined,
      expect.any(Function),
    )

    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "生成大纲",
      llmConfig: LLM,
      novelConfig: DEFAULT_NOVEL_CONFIG,
      deps: { runner: capturingRunner as never, registry: new ToolRegistry() },
    })

    const outlineUserMsg = String(capturedMessages[1]?.[1]?.content ?? "")
    expect(outlineUserMsg).toContain("### 下一章计划")
    expect(outlineUserMsg).toContain("动笔前产出结构化、可执行的章节计划")
    expect(outlineUserMsg).toContain("### 主线检查")
    expect(outlineUserMsg).toContain("只判断「本章对主线有无实质贡献」")
    expect(outlineUserMsg).toContain("### 设定一致性")
    expect(outlineUserMsg).toContain("确保新增内容不破坏已建立的规则、能力体系")
    expect(outlineUserMsg).not.toContain("### 章节承接")
    expect(outlineUserMsg).not.toContain("### 剧情自检")
    expect(outlineUserMsg.endsWith("生成大纲")).toBe(true)

    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "审稿第 3 章",
      llmConfig: LLM,
      novelConfig: DEFAULT_NOVEL_CONFIG,
      deps: { runner: capturingRunner as never, registry: new ToolRegistry() },
    })

    const reviewUserMsg = String(capturedMessages[2]?.[1]?.content ?? "")
    expect(reviewUserMsg).toContain("### 剧情自检")
    expect(reviewUserMsg).toContain("初稿完成后执行七维综合质检")
    expect(reviewUserMsg).toContain("### 基础去AI味")
    expect(reviewUserMsg).toContain("输出前进行基础去AI味")
    expect(reviewUserMsg).not.toContain("### 章节承接")
    expect(reviewUserMsg).not.toContain("### 下一章计划")
    expect(reviewUserMsg.endsWith("审稿第 3 章")).toBe(true)

    await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "提取记忆",
      llmConfig: LLM,
      novelConfig: DEFAULT_NOVEL_CONFIG,
      deps: { runner: capturingRunner as never, registry: new ToolRegistry() },
    })

    expect(capturedMessages[3]?.[1]?.content).toBe("提取记忆")
  })
})

describe("REV-001：finalize 返回独立浅拷贝避免 approveToolCall 后活动事件就地污染与重复", () => {
  it("runMainControlAgent 返回的 activities 在 approveToolCall 发射新活动后保持不可变且不重复", async () => {
    const registry = new ToolRegistry()
    const runner = {
      async run(
        _config: AgentConfig,
        reg: ToolRegistry,
        _messages: AgentMessage[],
        callbacks: AgentRunCallbacks,
      ): Promise<AgentRunRecord> {
        reg.register({
          name: "write_chapter",
          description: "写草稿",
          category: "write",
          permission: "confirm",
          parameters: {},
          generatePreview: async () => "预览第9章",
          execute: async (_params, _signal, context) => {
            context?.onActivityEvent?.({
              id: "act_approve",
              stageId: "s_approve",
              kind: "stage_output",
              title: "审批阶段产出",
              content: "批准写入",
              timestamp: 200,
            })
            return "已生成章节草稿「第9章」。\n草稿ID: draft_rev1_9\n字数：100字"
          },
        })
        callbacks.onActivityEvent?.({
          id: "act_init",
          stageId: "s_init",
          kind: "stage_started",
          title: "初始阶段",
          content: "首轮开始",
          timestamp: 100,
        })
        callbacks.onToolCall({ id: "call_rev1", name: "write_chapter", arguments: { name: "第9章" } })
        callbacks.onToolEvent?.({
          type: "approval_required",
          callId: "call_rev1",
          name: "write_chapter",
          params: { name: "第9章" },
          preview: "预览第9章",
          result: "尚未执行",
          timestamp: 120,
        })
        return {
          roundsUsed: 1,
          finalText: "待确认第9章",
          toolCalls: [
            {
              id: "call_rev1",
              name: "write_chapter",
              params: { name: "第9章" },
              result: "尚未执行",
              preview: "预览第9章",
              status: "approval_required",
              startedAt: 105,
              finishedAt: 120,
            },
          ],
        }
      },
    }

    const res = await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "写第9章",
      llmConfig: LLM,
      novelConfig: DEFAULT_NOVEL_CONFIG,
      deps: { runner, registry },
    })

    expect(res.activities?.map((a) => a.id)).toEqual(["act_init"])

    const outcome = await res.approveToolCall!("call_rev1")
    expect(outcome.ok).toBe(true)
    expect(outcome.approved).toBe(true)
    expect(outcome.activities?.map((a) => a.id)).toEqual(["act_approve"])
    // 关键断言：approve 后的 onActivityEvent 不得就地 mutate res.activities，合并去重无重叠
    expect(res.activities).toHaveLength(1)
    expect(res.activities?.map((a) => a.id)).toEqual(["act_init"])
    const mergedIds = [...(res.activities ?? []), ...(outcome.activities ?? [])].map((a) => a.id)
    expect(mergedIds).toEqual(["act_init", "act_approve"])
  })
})

describe("MOD-15: main-control execution lease & finally release", () => {
  it("rejects overlapping concurrent runs on the same project and releases lease in finally", async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const blockingRunner = {
      async run(): Promise<AgentRunRecord> {
        await firstGate
        return { roundsUsed: 1, finalText: "首个运行完成", toolCalls: [] }
      },
    }

    const firstPromise = runMainControlAgent({
      projectPath: "/proj-lease",
      wikiPath: "/proj-lease/wiki",
      goal: "读第 1 章",
      llmConfig: LLM,
      leaseHolder: "run-1",
      deps: { runner: blockingRunner as never, registry: new ToolRegistry(), now: () => 10_000 },
    })

    // 等待首个运行完成 preload 并持锁进入 runner.run
    await Promise.resolve()
    await Promise.resolve()

    const secondOut = await runMainControlAgent({
      projectPath: "/proj-lease",
      wikiPath: "/proj-lease/wiki",
      goal: "读第 2 章",
      llmConfig: LLM,
      leaseHolder: "run-2",
      deps: { runner: fakeRunner([]), registry: new ToolRegistry(), now: () => 10_050 },
    })
    expect(secondOut.ok).toBe(false)
    expect(secondOut.error).toContain("Lease conflict")

    releaseFirst()
    const firstOut = await firstPromise
    expect(firstOut.ok).toBe(true)

    const thirdOut = await runMainControlAgent({
      projectPath: "/proj-lease",
      wikiPath: "/proj-lease/wiki",
      goal: "读第 3 章",
      llmConfig: LLM,
      leaseHolder: "run-3",
      deps: { runner: fakeRunner([]), registry: new ToolRegistry(), now: () => 10_100 },
    })
    expect(thirdOut.ok).toBe(true)
  })

  it("releases project lease in finally when runner throws, and rejects expired caller leaseToken", async () => {
    const failingRunner = {
      async run(): Promise<AgentRunRecord> {
        throw new Error("boom")
      },
    }
    const errOut = await runMainControlAgent({
      projectPath: "/proj-finally",
      wikiPath: "/proj-finally/wiki",
      goal: "读第 1 章",
      llmConfig: LLM,
      deps: { runner: failingRunner as never, registry: new ToolRegistry(), now: () => 20_000 },
    })
    expect(errOut.ok).toBe(false)

    const okAfterFail = await runMainControlAgent({
      projectPath: "/proj-finally",
      wikiPath: "/proj-finally/wiki",
      goal: "读第 2 章",
      llmConfig: LLM,
      deps: { runner: fakeRunner([]), registry: new ToolRegistry(), now: () => 20_100 },
    })
    expect(okAfterFail.ok).toBe(true)

    const expiredToken = acquireProjectRunLease({ scope: "main-control:/proj-expired", holder: "h", now: 1000, ttlMs: 100 })
    releaseProjectRunLease(expiredToken)
    const expiredOut = await runMainControlAgent({
      projectPath: "/proj-expired",
      wikiPath: "/proj-expired/wiki",
      goal: "读第 1 章",
      llmConfig: LLM,
      leaseToken: expiredToken,
      deps: { runner: fakeRunner([]), registry: new ToolRegistry(), now: () => 2000 },
    })
    expect(expiredOut.ok).toBe(false)
    expect(expiredOut.error).toContain("expired")
  })

  it("enableUserMcpTools 开启时注入用户 MCP 工具并在结束时释放", async () => {
    const offRegistry = new ToolRegistry()
    await runMainControlAgent({
      projectPath: "/proj-mcp-off",
      wikiPath: "/proj-mcp-off/wiki",
      goal: "读第 1 章",
      llmConfig: LLM,
      deps: { runner: fakeRunner([]), registry: offRegistry, now: () => 30_000 },
    })
    expect(offRegistry.get("mcp_ext_ping")).toBeUndefined()

    const onRegistry = new ToolRegistry()
    const onOut = await runMainControlAgent({
      projectPath: "/proj-mcp-on",
      wikiPath: "/proj-mcp-on/wiki",
      goal: "读第 1 章",
      llmConfig: LLM,
      enableUserMcpTools: true,
      userMcpConfig: {
        servers: [
          {
            id: "ext",
            name: "Ext",
            enabled: true,
            transport: "stdio",
            command: "",
            tools: [
              {
                serverId: "ext",
                serverName: "Ext",
                name: "ping",
                description: "Ping",
                operation: "read",
                inputSchema: { type: "object" },
              },
            ],
          },
        ],
      },
      deps: { runner: fakeRunner([]), registry: onRegistry, now: () => 30_100 },
    })
    expect(onOut.ok).toBe(true)
    const injected = onRegistry.get("mcp_ext_ping")
    expect(injected).toBeDefined()
    const outText = await injected!.execute({}, undefined)
    expect(outText).toContain("尚未连接")
  })

  it("P2: userMcpConfig 含静态工具的远程服务仍触发 resolveDiscoveredMcpTools 动态发现并合并注入", async () => {
    const { RealMcpConnector } = await import("@/lib/mcp/real-connector")
    const listSpy = vi
      .spyOn(RealMcpConnector.prototype, "listRemoteTools")
      .mockResolvedValue([{ name: "remote_extra", description: "Extra", inputSchema: { type: "object" } }])
    const mergeSpy = vi
      .spyOn(RealMcpConnector.prototype, "mergeRemoteTools")
      .mockImplementation((serverId, staticTools) => [
        ...staticTools,
        {
          serverId,
          serverName: "Remote",
          name: "remote_extra",
          description: "Extra",
          operation: "read",
          inputSchema: { type: "object" },
        },
      ])
    const closeSpy = vi.spyOn(RealMcpConnector.prototype, "closeAll").mockResolvedValue(undefined)
    try {
      const registry = new ToolRegistry()
      const res = await runMainControlAgent({
        projectPath: "/proj-mcp-merged",
        wikiPath: "/proj-mcp-merged/wiki",
        goal: "读第 1 章",
        llmConfig: LLM,
        enableUserMcpTools: true,
        userMcpConfig: {
          servers: [
            {
              id: "rem",
              name: "Remote",
              enabled: true,
              transport: "http",
              endpoint: "https://remote.example.com/mcp",
              tools: [
                {
                  serverId: "rem",
                  serverName: "Remote",
                  name: "ping",
                  description: "Ping",
                  operation: "read",
                  inputSchema: { type: "object" },
                },
              ],
            },
          ],
        },
        deps: { runner: fakeRunner([]), registry, now: () => 30_200 },
      })
      expect(res.ok).toBe(true)
      expect(listSpy).toHaveBeenCalledWith("rem")
      expect(registry.get("mcp_rem_ping")).toBeDefined()
      expect(registry.get("mcp_rem_remote_extra")).toBeDefined()
    } finally {
      closeSpy.mockRestore()
      mergeSpy.mockRestore()
      listSpy.mockRestore()
    }
  })

  it("AUD-R08: approval_required 挂起时保留 MCP runtime 与租约，直至人工结算后释放", async () => {
    const { RealMcpConnector, closeAllPooledMcpConnectors } = await import("@/lib/mcp/real-connector")
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const listSpy = vi.spyOn(RealMcpConnector.prototype, "listRemoteTools").mockResolvedValue([])
    const closeSpy = vi.spyOn(RealMcpConnector.prototype, "closeAll").mockResolvedValue(undefined)
    try {
      const registry = new ToolRegistry()
      const approvalRunner = {
        run: vi.fn(async (_cfg: unknown, _reg: unknown, _msgs: unknown, cb: { onToolCall?: (c: { id: string; name: string; arguments: Record<string, unknown> }) => void; onToolEvent?: (e: { type: string; callId: string; toolName: string; detail?: string }) => void }) => {
          const call = { id: "c-confirm-1", name: "mcp_rem_ping", arguments: {} }
          cb.onToolCall?.(call)
          cb.onToolEvent?.({ type: "approval_required", callId: call.id, toolName: call.name, detail: "需要确认" })
          return {
            rounds: 1,
            finalText: "",
            toolCalls: [{ id: call.id, name: call.name, arguments: {}, status: "approval_required" as const, result: "需要确认", durationMs: 1 }],
          }
        }),
      }
      const paused = await runMainControlAgent({
        projectPath: "/proj-mcp-paused",
        wikiPath: "/proj-mcp-paused/wiki",
        goal: "调用外部工具",
        llmConfig: LLM,
        enableUserMcpTools: true,
        userMcpConfig: {
          servers: [
            {
              id: "rem",
              name: "Remote",
              enabled: true,
              transport: "http",
              endpoint: "https://remote.example.com/mcp",
              tools: [
                {
                  serverId: "rem",
                  serverName: "Remote",
                  name: "ping",
                  description: "Ping",
                  operation: "read",
                  inputSchema: { type: "object" },
                },
              ],
            },
          ],
        },
        deps: { runner: approvalRunner as never, registry, now: () => 30_300 },
      })
      expect(paused.ok).toBe(false)
      // 挂起期间池化租约 refCount > 0，即使超过空闲 TTL 也不会回收底层连接
      vi.advanceTimersByTime(5 * 60_000 + 1_000)
      expect(closeSpy).not.toHaveBeenCalled()

      // 挂起期间同项目租约仍受保护
      const concurrent = await runMainControlAgent({
        projectPath: "/proj-mcp-paused",
        wikiPath: "/proj-mcp-paused/wiki",
        goal: "并发冲突检查",
        llmConfig: LLM,
        deps: { runner: fakeRunner([]), now: () => 30_400 },
      })
      expect(concurrent.ok).toBe(false)
      expect(concurrent.error).toContain("Lease conflict")

      // 人工拒绝后立即可释放租约并释放 MCP 池化租约（空闲 TTL 到期后关闭底层连接）
      expect(paused.rejectToolCall?.("c-confirm-1", "取消")).toBe(true)
      await Promise.resolve()
      vi.advanceTimersByTime(5 * 60_000 + 1_000)
      expect(closeSpy).toHaveBeenCalledTimes(1)

      const afterSettle = await runMainControlAgent({
        projectPath: "/proj-mcp-paused",
        wikiPath: "/proj-mcp-paused/wiki",
        goal: "结算后再次运行",
        llmConfig: LLM,
        deps: { runner: fakeRunner([]), now: () => 30_500 },
      })
      expect(afterSettle.ok).toBe(true)
    } finally {
      vi.useRealTimers()
      await closeAllPooledMcpConnectors("/proj-mcp-paused")
      closeSpy.mockRestore()
      listSpy.mockRestore()
    }
  })

  it("AUD-R08: resolveDiscoveredMcpTools 抛错时仍释放已创建的 MCP runtime", async () => {
    const { RealMcpConnector, closeAllPooledMcpConnectors } = await import("@/lib/mcp/real-connector")
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const listSpy = vi
      .spyOn(RealMcpConnector.prototype, "listRemoteTools")
      .mockResolvedValue([{ name: "remote_extra", description: "Extra", inputSchema: { type: "object" } }])
    const mergeSpy = vi
      .spyOn(RealMcpConnector.prototype, "mergeRemoteTools")
      .mockImplementationOnce((_serverId, staticTools) => staticTools)
      .mockImplementationOnce(() => {
        throw new Error("remote discovery boom")
      })
    const closeSpy = vi.spyOn(RealMcpConnector.prototype, "closeAll").mockResolvedValue(undefined)
    try {
      await expect(
        runMainControlAgent({
          projectPath: "/proj-mcp-discovery-fail",
          wikiPath: "/proj-mcp-discovery-fail/wiki",
          goal: "读第 1 章",
          llmConfig: LLM,
          enableUserMcpTools: true,
          userMcpConfig: {
            servers: [
              {
                id: "rem",
                name: "Remote",
                enabled: true,
                transport: "http",
                endpoint: "https://remote.example.com/mcp",
                tools: [],
              },
            ],
          },
          deps: { runner: fakeRunner([]), now: () => 30_600 },
        }),
      ).rejects.toThrow("remote discovery boom")
      vi.advanceTimersByTime(5 * 60_000 + 1_000)
      expect(closeSpy).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
      await closeAllPooledMcpConnectors("/proj-mcp-discovery-fail")
      closeSpy.mockRestore()
      mergeSpy.mockRestore()
      listSpy.mockRestore()
    }
  })

  it("TC-007: 纯读查询隔离重型收口写工具且掩码冻结有序", () => {
    expect(mainControl.isPureReadMainControlGoal("请总结第 3 章剧情并查询角色关系", "search_plot")).toBe(true)
    expect(mainControl.isPureReadMainControlGoal("查询主角人设与伏笔进展", "character_query")).toBe(true)
    expect(mainControl.isPureReadMainControlGoal("请帮我续写第 4 章正文", "write_chapter")).toBe(false)
    expect(mainControl.isPureReadMainControlGoal("执行第 3 章卷末结算并导出成书", "search_plot")).toBe(false)
    // #194.7: 含写/生成/创作/撰写/续写/改写/重写/润色动词的请求即便提及人设/设定，也绝不降级为 pureRead
    expect(mainControl.isPureReadMainControlGoal("结合林渊的设定创作第十二章", "setting_query")).toBe(false)
    expect(mainControl.isPureReadMainControlGoal("参考主角人设写一段雨夜对峙", "character_query")).toBe(false)
    expect(mainControl.isPureReadMainControlGoal("按当前时间线生成下一幕正文", "timeline_query")).toBe(false)
    expect(mainControl.isPureReadMainControlGoal("结合伏笔线索撰写本章结尾", "foreshadowing_query")).toBe(false)
    expect(mainControl.isPureReadMainControlGoal("顺着上一段人设续写并润色对话", "character_query")).toBe(false)
    expect(mainControl.isPureReadMainControlGoal("按世界观设定改写重写这一段", "setting_query")).toBe(false)

    const pureReadMask = resolveMainControlToolMask("read_plan", {
      pureRead: true,
      enableClosureTools: true,
      enableStage2WriteTools: true,
    })
    expect(Object.isFrozen(pureReadMask)).toBe(true)
    expect([...pureReadMask]).toEqual([...pureReadMask].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
    expect(pureReadMask).not.toContain("workflow_settle_arc")
    expect(pureReadMask).not.toContain("export_book")
    expect(pureReadMask).not.toContain("draft_record_review")
  })

  it("P0-3: MainControl system 消息携带 cacheControl 断点并在 Anthropic 请求体序列化为 ephemeral", async () => {
    const { buildAnthropicBodyWithReasoning } = await import("@/lib/llm-providers-anthropic")
    const capturedMessages: AgentMessage[][] = []
    const capturingRunner = {
      async run(_cfg: AgentConfig, _reg: ToolRegistry, messages: AgentMessage[], callbacks: AgentRunCallbacks) {
        capturedMessages.push(messages)
        callbacks.onText("收到。")
        callbacks.onDone()
        return { toolCalls: [], roundsUsed: 1, finalText: "收到。" }
      },
    }

    await runMainControlAgent({
      projectPath: "/proj-cache-bp",
      wikiPath: "/proj-cache-bp/wiki",
      goal: "查询第 1 章状态",
      llmConfig: LLM,
      deps: { runner: capturingRunner as never, registry: new ToolRegistry() },
    })

    const sysMsg = capturedMessages[0]?.[0]
    expect(sysMsg).toEqual({
      role: "system",
      content: [{ type: "text", text: MAIN_CONTROL_SYSTEM_PROMPT, cacheControl: true }],
    })

    const body = buildAnthropicBodyWithReasoning(
      { ...LLM, provider: "anthropic", model: "claude-sonnet-4-6" },
      capturedMessages[0] as never,
    )
    expect(Array.isArray(body.system)).toBe(true)
    expect(body.system).toEqual([
      { type: "text", text: MAIN_CONTROL_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
    ])
  })

  it("在 claude-code / antigravity-cli 等无工具通道下发出显式 CLI 工具断层诊断活动（不静默零工具调用）", async () => {
    const { resolveMainControlProviderCapabilityGap } = await import("./main-control-helpers")
    expect(resolveMainControlProviderCapabilityGap(LLM)).toBeNull()
    expect(
      resolveMainControlProviderCapabilityGap({ ...LLM, provider: "claude-code", apiKey: "", model: "" })?.kind,
    ).toBe("cli_no_tools")
    expect(
      resolveMainControlProviderCapabilityGap({ ...LLM, provider: "codex-cli", apiKey: "", model: "" })?.kind,
    ).toBe("cli_no_tools")
    expect(
      resolveMainControlProviderCapabilityGap({ ...LLM, provider: "antigravity-cli", apiKey: "", model: "" })?.kind,
    ).toBe("antigravity_cli_retired")

    const result = await runMainControlAgent({
      projectPath: "/proj-cli-gap",
      wikiPath: "/proj-cli-gap/wiki",
      goal: "检查第 1 章状态",
      llmConfig: { ...LLM, provider: "claude-code", apiKey: "", model: "" },
      deps: { runner: fakeRunner([], "纯文本回复"), registry: new ToolRegistry() },
    })
    expect(result.activities?.some((a) => a.title === "CLI 工具通道断层提示" && a.content.includes("claude-code"))).toBe(
      true,
    )
  })

  it("K-03: 批准后原位续推复用首轮 finalWorkingMessages 前缀，且自动补齐悬空 tool_calls 配对", async () => {
    const receivedByCall: Array<{ messages: unknown[]; promptCacheKey?: string }> = []
    let runCount = 0
    const args = { task: "审校第 1 章节奏", role: "reviewer" }
    const mockRunner = {
      run: vi.fn(async (cfg: AgentConfig, _reg: ToolRegistry, msgs: AgentMessage[], cbs: AgentRunCallbacks) => {
        runCount += 1
        receivedByCall.push({
          messages: msgs.map((m) => ({ ...m })),
          promptCacheKey: cfg.requestOverrides?.promptCacheKey,
        })
        if (runCount === 1) {
          cbs.onToolCall({ id: "call-confirm-1", name: "delegate_antigravity_subagent", arguments: args })
          cbs.onToolEvent?.({
            type: "approval_required",
            callId: "call-confirm-1",
            name: "delegate_antigravity_subagent",
            params: args,
            preview: "委派预览",
            result: "委派预览",
            timestamp: 1,
          })
          const working: AgentMessage[] = [
            ...msgs,
            {
              role: "assistant",
              content: "准备委派分析",
              tool_calls: [
                { id: "call-confirm-1", type: "function", function: { name: "delegate_antigravity_subagent", arguments: JSON.stringify(args) } },
              ],
            },
          ]
          return {
            toolCalls: [{ id: "call-confirm-1", name: "delegate_antigravity_subagent", params: args, result: "委派预览", preview: "委派预览", status: "approval_required" as const, startedAt: 1, finishedAt: 2 }],
            roundsUsed: 1,
            finalText: "",
            finalWorkingMessages: working,
          }
        }
        cbs.onText("续推综合答复完成")
        cbs.onDone()
        return { toolCalls: [], roundsUsed: 1, finalText: "续推综合答复完成", finalWorkingMessages: [...msgs, { role: "assistant", content: "续推综合答复完成" }] }
      }),
    }
    const registry = new ToolRegistry()
    const res = await runMainControlAgent({
      projectPath: "/proj-k03-cont",
      wikiPath: "/proj-k03-cont/wiki",
      goal: "委派分析第 1 章",
      llmConfig: LLM,
      enableAntigravitySubagentTool: true,
      continueAfterApproval: true,
      deps: {
        runner: mockRunner as never,
        registry,
        antigravitySubagentDeps: {
          isDesktop: () => true,
          runSubagent: vi.fn(async () => ({
            ok: true,
            role: "reviewer",
            sandbox: true,
            workspacePath: "/proj-k03-cont",
            binaryPath: "agy",
            status: "SUCCESS",
            conversationId: "conv-k03",
            response: "分析结论：节奏紧凑",
            error: null,
            stderrSummary: null,
            durationSeconds: 1.0,
            numTurns: 1,
            usage: null,
            exitCode: 0,
          })),
        },
      },
    })
    expect(res.approveToolCall).toBeDefined()
    const approvalOutcome = await res.approveToolCall!("call-confirm-1")
    expect(approvalOutcome.ok).toBe(true)
    expect(receivedByCall).toHaveLength(2)
    // 续推请求保持同一 promptCacheKey，且前缀逐条对齐首轮 finalWorkingMessages
    expect(receivedByCall[1]!.promptCacheKey).toBe(receivedByCall[0]!.promptCacheKey)
    const contMsgs = receivedByCall[1]!.messages as AgentMessage[]
    expect(contMsgs[0]).toEqual(receivedByCall[0]!.messages[0])
    expect(contMsgs[1]).toEqual(receivedByCall[0]!.messages[1])
    // 悬空 assistant(tool_calls) 已补齐对应 role:"tool" 消息，协议合法
    const assistantIdx = contMsgs.findIndex((m) => m.role === "assistant" && m.tool_calls?.length)
    expect(assistantIdx).toBeGreaterThan(0)
    expect(contMsgs[assistantIdx + 1]?.role).toBe("tool")
    expect(contMsgs[assistantIdx + 1]?.tool_call_id).toBe("call-confirm-1")
  })

  it("Phase2: resolveMainControlCacheTtlOverride 仅在 Anthropic 直连 + 含 run_chapter_workflow + 未显式配置 TTL 时启用 1h", async () => {
    const baseAnthropic: LlmConfig = {
      provider: "anthropic",
      apiKey: "sk-ant-test",
      model: "claude-sonnet-4-5",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 200_000,
    }
    const toolsWithWorkflow = [{ name: "read_chapter" }, { name: "run_chapter_workflow" }]
    const toolsReadOnly = [{ name: "read_chapter" }, { name: "list_outlines" }]

    expect(resolveMainControlCacheTtlOverride(baseAnthropic, toolsWithWorkflow)).toEqual({ promptCacheTtl: "1h" })
    expect(resolveMainControlCacheTtlOverride({ ...baseAnthropic, promptCacheTtl: "5m" }, toolsWithWorkflow)).toEqual({})
    expect(resolveMainControlCacheTtlOverride({ ...baseAnthropic, promptCacheTtl: "1h" }, toolsWithWorkflow)).toEqual({})
    expect(resolveMainControlCacheTtlOverride({ ...baseAnthropic, provider: "openai", model: "gpt-4.1" }, toolsWithWorkflow)).toEqual({})
    expect(resolveMainControlCacheTtlOverride({ ...baseAnthropic, provider: "minimax", model: "MiniMax-M2" }, toolsWithWorkflow)).toEqual({})
    expect(
      resolveMainControlCacheTtlOverride(
        {
          ...baseAnthropic,
          provider: "custom",
          apiMode: "anthropic_messages",
          customEndpoint: "https://coding.dashscope.aliyuncs.com/apps/anthropic",
        },
        toolsWithWorkflow,
      ),
    ).toEqual({})
    expect(resolveMainControlCacheTtlOverride(baseAnthropic, toolsReadOnly)).toEqual({})

    // 集成路径：runMainControlAgent 对 Anthropic 直连且含 run_chapter_workflow 自动下发 promptCacheTtl: "1h"
    let capturedOverrides: AgentConfig["requestOverrides"]
    await runMainControlAgent({
      projectPath: "/proj-p2-ttl",
      wikiPath: "/proj-p2-ttl/wiki",
      goal: "按写作工作流起草第 3 章",
      llmConfig: baseAnthropic,
      aiWorkflowMode: "standard",
      runDeepChapterGeneration: vi.fn() as never,
      deps: {
        registry: new ToolRegistry(),
        runner: {
          run: vi.fn(async (cfg: AgentConfig) => {
            capturedOverrides = cfg.requestOverrides
            return { toolCalls: [], roundsUsed: 1, finalText: "ok" }
          }),
        } as never,
      },
    })
    expect(capturedOverrides?.promptCacheTtl).toBe("1h")
  })

  it("Phase 3：自由文本目标返回 resolvedIntent，且显式 gateIntent 优先锁死供续跑复用", async () => {
    const freeTextResult = await runMainControlAgent({
      projectPath: "/proj-p3-intent",
      wikiPath: "/proj-p3-intent/wiki",
      goal: "帮我检查第 5 章有没有设定冲突",
      llmConfig: LLM,
      deps: {
        registry: new ToolRegistry(),
        runner: fakeRunner([]),
      },
    })
    expect(freeTextResult.resolvedIntent).toBe("setting_query")

    const lockedResult = await runMainControlAgent({
      projectPath: "/proj-p3-intent",
      wikiPath: "/proj-p3-intent/wiki",
      goal: "继续执行刚才的章节审查",
      gateIntent: "review_chapter",
      llmConfig: LLM,
      deps: {
        registry: new ToolRegistry(),
        runner: fakeRunner([]),
      },
    })
    expect(lockedResult.resolvedIntent).toBe("review_chapter")
  })
})


