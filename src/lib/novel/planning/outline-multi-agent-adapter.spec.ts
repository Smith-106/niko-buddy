import { describe, expect, it, vi } from "vitest"
import {
  buildInjectedSkillsBlock,
  runOutlineMultiAgentGeneration,
} from "./outline-multi-agent-adapter"
import type { ContextPack } from "../context/context-engine"
import type { OutlineSubAgentPlan } from "./outline-multi-agent-orchestrator"

vi.mock("@/lib/llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-client")>()
  return {
    ...actual,
    streamChat: vi.fn(),
    streamChatWithFailover: vi.fn(),
  }
})

import { streamChat, streamChatWithFailover } from "@/lib/llm-client"

const mockStreamChat = vi.mocked(streamChat)
const mockStreamChatWithFailover = vi.mocked(streamChatWithFailover)

function makePack(): ContextPack {
  return {
    task: "生成第一卷大纲",
    chapterGoal: "",
    outline: "主线：少年觉醒",
    recentChapterContents: [],
    recentSummaries: ["第一章：觉醒"],
    previousChapterEnding: "",
    characterStates: "主角：初醒",
    soulDoc: "作品灵魂：热血成长",
    characterAuras: "",
    cognitionStates: "",
    foreshadowingStates: "伏笔：身世",
    timeline: "",
    relatedSettings: "设定：学院",
    canonRules: "硬规则：魔法守恒",
    writingStyle: "",
    searchResults: "",
    graphSearchResults: "",
    mustDo: "",
    mustAvoid: "",
    nextChapterAdvice: "",
    revisionDirectives: "",
  }
}

function makePlan(): OutlineSubAgentPlan[] {
  return [
    {
      id: "a1",
      name: "主线子智能体",
      kind: "outline",
      skillNames: ["主线大纲"],
      taskPrompt: "生成主线大纲",
      writeToolsEnabled: false,
    },
    {
      id: "a2",
      name: "角色子智能体",
      kind: "character",
      skillNames: ["角色大纲"],
      taskPrompt: "生成角色大纲",
      dependencies: ["a1"],
      writeToolsEnabled: false,
    },
  ]
}

describe("outline-multi-agent-adapter", () => {
  it("多智能体模式：子智能体输出经合并后返回", async () => {
    mockStreamChat.mockImplementation(async (_config, messages, callbacks) => {
      const prompt = String(messages[0].content)
      if (prompt.includes("你是大纲子智能体")) {
        const id = prompt.includes("主线子智能体") ? "a1" : "a2"
        callbacks.onToken?.(id === "a1" ? "## 主线大纲\n第一卷：觉醒" : "## 角色大纲\n主角：林澈")
      } else if (prompt.includes("合并")) {
        callbacks.onToken?.("## 合并大纲\n第一卷：觉醒\n主角：林澈")
      }
    })

    const result = await runOutlineMultiAgentGeneration({
      llmConfig: { provider: "mock" } as never,
      userRequest: "生成第一卷大纲",
      contextPack: makePack(),
      plan: makePlan(),
      maxConcurrency: 2,
      onStatusChange: () => {},
    })

    expect(result.mode).toBe("multi-agent")
    expect(result.finalText).toContain("合并大纲")
    expect(result.successfulAgents).toEqual(["a1", "a2"])
    expect(result.failedAgents).toEqual([])
    // 子智能体上下文裁剪：角色子智能体应注入角色状态
    const characterPrompt = mockStreamChat.mock.calls.find(
      (c) => String(c[1][0].content).includes("角色子智能体"),
    )?.[1][0].content
    expect(characterPrompt).toContain("主角：初醒")
  })

  it("全部子智能体失败时降级为单智能体（deep-outline 流水线）", async () => {
    mockStreamChat.mockImplementation(async (_config, messages, callbacks) => {
      const prompt = String(messages[0].content)
      if (prompt.includes("你是大纲子智能体")) {
        // 子智能体全部失败：不输出
      } else {
        // 降级路径（deep-outline 流水线各阶段）统一输出
        callbacks.onToken?.("## 单智能体大纲\n降级生成")
        callbacks.onDone?.()
      }
    })

    const result = await runOutlineMultiAgentGeneration({
      llmConfig: { provider: "mock" } as never,
      userRequest: "生成第一卷大纲",
      contextPack: makePack(),
      plan: makePlan(),
      maxConcurrency: 2,
      onStatusChange: () => {},
    })

    expect(result.mode).toBe("single-agent-fallback")
    expect(result.finalText).toContain("降级生成")
  })

  it("编排层：非法计划（环依赖）被拒绝", async () => {
    const { validateOutlineSubAgentPlan } = await import("./outline-multi-agent-orchestrator")
    const cyclic = [
      { id: "x", name: "x", kind: "outline", skillNames: [], taskPrompt: "t", dependencies: ["y"], writeToolsEnabled: false },
      { id: "y", name: "y", kind: "outline", skillNames: [], taskPrompt: "t", dependencies: ["x"], writeToolsEnabled: false },
    ]
    const check = validateOutlineSubAgentPlan(cyclic as OutlineSubAgentPlan[])
    expect(check.ok).toBe(false)
    expect(check.errors.length).toBeGreaterThan(0)
  })

  it("编排层：简单任务强制单 Agent", async () => {
    const { isSimpleOutlineTask } = await import("./outline-multi-agent-orchestrator")
    expect(isSimpleOutlineTask("把第三章标题改名《夜袭》")).toBe(true)
    expect(isSimpleOutlineTask("生成包含主线、角色、伏笔的完整第一卷大纲")).toBe(false)
  })

  it("传入 resolvedSkills 时剥离 YAML frontmatter 注入真实技能正文，遵守单条/总量上限并附显式截断标记", async () => {
    mockStreamChat.mockReset()
    mockStreamChat.mockImplementation(async (_config, messages, callbacks) => {
      const prompt = String(messages[0].content)
      if (prompt.includes("你是大纲子智能体")) {
        callbacks.onToken?.("## 子智能体产出\n内容")
      } else {
        callbacks.onToken?.("## 合并终稿\n内容")
      }
    })

    const resolvedSkills = [
      {
        id: "skillhub:outline-master-builder",
        name: "主线大纲",
        content: "---\nname: outline-master-builder\ndescription: FM_SHOULD_BE_STRIPPED\n---\n\n# 核心三幕结构\n" + "甲".repeat(260),
      },
      {
        id: "skillhub:story-goal-ladder",
        name: "目标阶梯",
        content: "乙".repeat(260),
      },
      {
        id: "skillhub:outline-final-assembler",
        name: "终稿装配",
        content: "丙".repeat(260),
      },
      {
        id: "skillhub:character-design",
        name: "角色大纲",
        content: "---\nname: character-design\n---\n人物动机必须由核心缺陷驱动。",
      },
    ]

    const planWithMultiSkills: OutlineSubAgentPlan[] = [
      {
        id: "a1",
        name: "主线子智能体",
        kind: "outline",
        skillNames: [
          "skillhub:outline-master-builder",
          "skillhub:story-goal-ladder",
          "skillhub:outline-final-assembler",
        ],
        taskPrompt: "生成主线大纲",
        writeToolsEnabled: false,
      },
      {
        id: "a2",
        name: "角色子智能体",
        kind: "character",
        skillNames: ["角色大纲"],
        taskPrompt: "生成角色大纲",
        dependencies: ["a1"],
        writeToolsEnabled: false,
      },
    ]

    const result = await runOutlineMultiAgentGeneration({
      llmConfig: { provider: "mock" } as never,
      userRequest: "生成第一卷大纲",
      contextPack: makePack(),
      plan: planWithMultiSkills,
      resolvedSkills,
      maxCharsPerSkill: 120,
      maxSkillCharsPerAgent: 200,
    })

    expect(result.mode).toBe("multi-agent")
    const outlinePrompt = String(
      mockStreamChat.mock.calls.find((c) => String(c[1][0].content).includes("主线子智能体"))?.[1][0].content ?? "",
    )
    const characterPrompt = String(
      mockStreamChat.mock.calls.find((c) => String(c[1][0].content).includes("角色子智能体"))?.[1][0].content ?? "",
    )

    // 剥离 YAML frontmatter，注入真实正文且附截断/省略标记
    expect(outlinePrompt).toContain("# 核心三幕结构")
    expect(outlinePrompt).not.toContain("FM_SHOULD_BE_STRIPPED")
    expect(outlinePrompt).toContain("[已截断]")
    expect(outlinePrompt).toContain("终稿装配")
    expect(outlinePrompt).toContain("超出单子智能体技能总预算 200 字符")

    // 角色子智能体按 name 解析并剥离 frontmatter
    expect(characterPrompt).toContain("人物动机必须由核心缺陷驱动。")
    expect(characterPrompt).not.toContain("name: character-design")
    // #194.2：子智能体提示词不得附带「不要输出 JSON 包装」以破坏 orchestrator 的 JSON 协议
    expect(outlinePrompt).not.toContain("不要输出 JSON 包装")
    expect(characterPrompt).not.toContain("不要输出 JSON 包装")

    // 纯函数向后兼容：未传 resolvedSkills 时回退旧版名称行
    expect(buildInjectedSkillsBlock(["主线大纲", "角色大纲"])).toBe("\n可用技能：主线大纲、角色大纲")
  })
})

vi.mock("@/lib/mcp/agent-consumer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/agent-consumer")>()
  return {
    ...actual,
    runMcpToolLoop: vi.fn(async (options: { prompt: string }) => ({
      finalText: `[mcp] ${options.prompt.slice(0, 8)}`,
      turns: 1,
    })),
  }
})

describe("MCP 工具回路", () => {
  it("传入 mcpTools → 子智能体走 runMcpToolLoop 并回填其 finalText", async () => {
    const { runMcpToolLoop } = await import("@/lib/mcp/agent-consumer")
    vi.mocked(runMcpToolLoop).mockClear()

    const result = await runOutlineMultiAgentGeneration({
      llmConfig: { provider: "mock" } as never,
      userRequest: "生成第一卷大纲",
      contextPack: makePack(),
      plan: makePlan(),
      maxConcurrency: 1,
      onStatusChange: () => {},
      mcpTools: [{ name: "search" }] as never,
    })

    expect(vi.mocked(runMcpToolLoop).mock.calls.length).toBeGreaterThanOrEqual(1)
    expect(String(vi.mocked(runMcpToolLoop).mock.calls[0]?.[0]?.prompt)).toContain("子智能体")
    // 子智能体成功走 MCP 回路 → 不落进失败清单
    expect(result.failedAgents).toEqual([])
    expect(result.successfulAgents).toEqual(["a1", "a2"])
  })

  it("C-12: 自动过滤 write/action/confirm 类 MCP 工具，W2 大纲子智能体绝不拿到写权限", async () => {
    const { runMcpToolLoop } = await import("@/lib/mcp/agent-consumer")
    vi.mocked(runMcpToolLoop).mockClear()

    await runOutlineMultiAgentGeneration({
      llmConfig: { provider: "mock" } as never,
      userRequest: "生成第一卷大纲",
      contextPack: makePack(),
      plan: makePlan(),
      maxConcurrency: 1,
      onStatusChange: () => {},
      mcpTools: [
        { name: "read_lore", description: "read", category: "read", permission: "auto" },
        { name: "write_chapter", description: "write", category: "write", permission: "confirm" },
        { name: "steward_mutate", description: "action", category: "action", permission: "auto" },
        { name: "confirm_tool", description: "confirm", category: "read", permission: "confirm" },
      ] as never,
    })

    expect(vi.mocked(runMcpToolLoop)).toHaveBeenCalled()
    const passedTools = vi.mocked(runMcpToolLoop).mock.calls[0]?.[0]?.mcpTools ?? []
    expect(passedTools.map((t) => t.name)).toEqual(["read_lore"])
  })
})

describe("failover 与错误透传", () => {
  it("claudeCliFailoverEnabled=true 时多智能体与合并全路径走 streamChatWithFailover", async () => {
    mockStreamChat.mockReset()
    mockStreamChatWithFailover.mockReset()
    mockStreamChatWithFailover.mockImplementation(async (_config, messages, callbacks) => {
      callbacks.onStatus?.("主接口切换")
      const prompt = String(messages[0].content)
      if (prompt.includes("你是大纲子智能体")) {
        callbacks.onToken?.("## 子段\n推进")
      } else {
        callbacks.onToken?.("## 合并大纲\n第一卷：重启")
      }
      callbacks.onDone?.()
    })

    const result = await runOutlineMultiAgentGeneration({
      llmConfig: { provider: "mock", claudeCliFailoverEnabled: true } as never,
      userRequest: "生成第一卷大纲",
      contextPack: makePack(),
      plan: makePlan(),
    })

    expect(mockStreamChatWithFailover).toHaveBeenCalledTimes(3)
    expect(mockStreamChat).not.toHaveBeenCalled()
    expect(result.mode).toBe("multi-agent")
    expect(result.finalText).toContain("重启")
  })

  it("onError 回调失败显式抛出并触发单智能体回退，不再静默返回空串", async () => {
    mockStreamChat.mockReset()
    mockStreamChatWithFailover.mockReset()
    mockStreamChatWithFailover.mockImplementation(async (_config, messages, callbacks) => {
      const prompt = String(messages[0]?.content ?? "")
      if (prompt.includes("你是大纲子智能体")) {
        callbacks.onError(new Error("upstream 502"))
        return
      }
      callbacks.onToken("## 回退大纲\n第一卷：容灾恢复")
      callbacks.onDone?.()
    })

    const result = await runOutlineMultiAgentGeneration({
      llmConfig: { provider: "mock", claudeCliFailoverEnabled: true } as never,
      userRequest: "生成第一卷大纲",
      contextPack: makePack(),
      plan: makePlan(),
    })

    // 多智能体阶段 4 次失败后进入单智能体回退（DeepOutlineGeneration 同样尊重 failover：brief/draft/selfCheck 共 3 次）
    expect(mockStreamChatWithFailover).toHaveBeenCalledTimes(7)
    expect(mockStreamChat).not.toHaveBeenCalled()
    expect(result.mode).toBe("single-agent-fallback")
    expect(result.failedAgents).toEqual(["a1", "a2"])
    expect(result.finalText).toContain("容灾恢复")
  })
})
