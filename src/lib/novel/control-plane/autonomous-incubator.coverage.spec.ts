// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChatMessage, StreamCallbacks } from "@/lib/llm-client"
import type { LlmConfig } from "@/stores/wiki-store"

const mockLlmConfig: LlmConfig = {
  provider: "openai",
  apiKey: "key",
  model: "gpt-4o",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 128000,
}

const mocks = vi.hoisted(() => ({
  createDirectory: vi.fn(),
  writeFileAtomic: vi.fn(),
  writeSoulDoc: vi.fn(),
  saveWorldBlueprint: vi.fn(),
  saveBinding: vi.fn(),
  unpackOutlineToChapterFiles: vi.fn(),
  runAutonomousDraftCampaign: vi.fn(),
  generateOutlineFileMultiAgent: vi.fn(),
  appendStageMetric: vi.fn(),
  saveDirectorPersisted: vi.fn(),
  streamChat: vi.fn(),
  streamChatWithFailover: vi.fn(),
  validateWorldBlueprint: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/commands/fs")>()),
  createDirectory: mocks.createDirectory,
  writeFileAtomic: mocks.writeFileAtomic,
}))

vi.mock("../tools/soul-doc", () => ({
  writeSoulDoc: mocks.writeSoulDoc,
}))

vi.mock("../planning/world-blueprint", async () => {
  const actual = await vi.importActual<typeof import("../planning/world-blueprint")>("../planning/world-blueprint")
  mocks.validateWorldBlueprint.mockImplementation(actual.validateWorldBlueprint)
  return {
    ...actual,
    saveWorldBlueprint: mocks.saveWorldBlueprint,
    validateWorldBlueprint: (...args: Parameters<typeof actual.validateWorldBlueprint>) =>
      mocks.validateWorldBlueprint(...args),
  }
})

vi.mock("../story-simulation/framework-binding", () => ({
  saveBinding: mocks.saveBinding,
}))

vi.mock("../planning/outline-chapter-unpack", () => ({
  unpackOutlineToChapterFiles: mocks.unpackOutlineToChapterFiles,
}))

vi.mock("./campaign-runner", () => ({
  runAutonomousDraftCampaign: mocks.runAutonomousDraftCampaign,
}))

vi.mock("../planning/outline-generation", () => ({
  generateOutlineFileMultiAgent: mocks.generateOutlineFileMultiAgent,
}))

vi.mock("../planning/director-pipeline-store", () => ({
  saveDirectorPersisted: mocks.saveDirectorPersisted,
}))

vi.mock("../novel-session-status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../novel-session-status")>()
  return {
    ...actual,
    appendStageMetric: async (...args: Parameters<typeof actual.appendStageMetric>) => {
      mocks.appendStageMetric(...args)
      return actual.appendStageMetric(...args)
    },
  }
})

vi.mock("@/lib/llm-client", () => ({
  streamChat: mocks.streamChat,
  streamChatWithFailover: mocks.streamChatWithFailover,
  combineAbortSignals: vi.fn((a?: AbortSignal) => a),
  DEFAULT_LLM_REQUEST_TIMEOUT_MS: 30000,
}))

import { runAutonomousNovelIncubator } from "./autonomous-incubator"

function validWorldPayload(): Record<string, unknown> {
  return {
    worldType: "",
    layers: {
      axioms: ["灵气受热力学制约"],
      background: ["末法百年后的现代修真"],
      geography: ["东海沉渊"],
      cultures: ["宗门以律法立世"],
      conflicts: ["新法派与古宗派争夺灵脉"],
    },
    crossRefs: [
      null,
      { from: "axioms", to: "conflicts", term: "灵气" },
      { from: "badLayer", to: "conflicts", term: "ignored" },
    ],
  }
}

function validCharsPayload(): unknown[] {
  return [
    { name: "CON", role: "主角", profile: "# CON\n主角档案" },
    { name: "林渊", role: "对手", profile: "# 林渊\n对手一" },
    { name: "林渊", role: "盟友", profile: "# 林渊\n重名测试" },
  ]
}

function validFrameworkPayload(): Record<string, unknown> {
  return {
    nodes: [
      {
        phase: "起",
        title: "初逢",
        coreConflict: "c1",
        involvedCharacters: ["CON"],
        goal: "g1",
        causeFromPrev: "p1",
        expectedOutcome: "o1",
      },
      {
        phase: "承",
        title: "入局",
        coreConflict: "c2",
        involvedCharacters: ["CON", "林渊"],
        goal: "g2",
        causeFromPrev: "p2",
        expectedOutcome: "o2",
      },
      {
        phase: "转",
        title: "裂变",
        coreConflict: "c3",
        involvedCharacters: ["CON"],
        goal: "g3",
        causeFromPrev: "p3",
        expectedOutcome: "o3",
      },
      {
        phase: "合",
        title: "终局",
        coreConflict: "c4",
        involvedCharacters: ["CON", "林渊"],
        goal: "g4",
        causeFromPrev: "p4",
        expectedOutcome: "o4",
      },
    ],
  }
}

function mockStageStream(overrides: {
  world?: string
  chars?: string
  outline?: string
  framework?: string
  useFailover?: boolean
  abortController?: AbortController
  abortOnCall?: number
} = {}) {
  let count = 0
  const impl = async (_cfg: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
    count += 1
    if (overrides.abortController && overrides.abortOnCall === count) {
      overrides.abortController.abort()
    }
    const prompt = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n")
    let payload = "# SoulDoc\n主旨：因果守恒"
    if (prompt.includes("【世界观蓝图】")) {
      payload = overrides.world ?? `说明文字\n${JSON.stringify({ ...validWorldPayload(), note: '转义\\"引号 } 内嵌' })}\n结束说明`
    } else if (prompt.includes("【核心角色档案】")) {
      payload = overrides.chars ?? `前置说明：\n${JSON.stringify(validCharsPayload())}\n尾注`
    } else if (prompt.includes("【宏观总纲与分章规划】")) {
      payload = overrides.outline ?? "### 第1章 起势\n开篇"
    } else if (prompt.includes("【起承转合故事模拟框架】")) {
      payload = overrides.framework ?? JSON.stringify(validFrameworkPayload())
    }
    callbacks.onToken(payload)
    callbacks.onDone()
  }
  if (overrides.useFailover) {
    mocks.streamChatWithFailover.mockImplementation(impl)
  } else {
    mocks.streamChat.mockImplementation(impl)
  }
}

describe("autonomous-incubator coverage", () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    mocks.createDirectory.mockResolvedValue(undefined)
    mocks.writeFileAtomic.mockResolvedValue(undefined)
    mocks.writeSoulDoc.mockResolvedValue(undefined)
    mocks.saveWorldBlueprint.mockResolvedValue(undefined)
    mocks.saveDirectorPersisted.mockResolvedValue(undefined)
    mocks.saveBinding.mockImplementation(async (_pp, fw, targetChapters) => ({
      frameworkId: fw.id,
      frameworkTitle: fw.title,
      targetChapterCount: targetChapters,
      chapterAllocation: [],
      boundAt: "2026-01-01T00:00:00.000Z",
    }))
    mocks.unpackOutlineToChapterFiles.mockResolvedValue({
      totalParsed: 1,
      createdCount: 1,
      skippedCount: 0,
      createdFiles: ["/p/wiki/chapters/chapter-001.md"],
      chapters: [],
    })
    const actual = await vi.importActual<typeof import("../planning/world-blueprint")>("../planning/world-blueprint")
    mocks.validateWorldBlueprint.mockImplementation(actual.validateWorldBlueprint)
  })

  it("covers pre-aborted & mid-stream abort signals and failover stream", async () => {
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      runAutonomousNovelIncubator({
        projectPath: "/p",
        idea: "构思",
        llmConfig: mockLlmConfig,
        signal: preAborted.signal,
      }),
    ).rejects.toThrow("孵化已被取消")

    const midController = new AbortController()
    mockStageStream({ abortController: midController, abortOnCall: 1 })
    await expect(
      runAutonomousNovelIncubator({
        projectPath: "/p",
        idea: "构思",
        llmConfig: mockLlmConfig,
        signal: midController.signal,
      }),
    ).rejects.toThrow("孵化已被取消")
  })

  it("covers prose-wrapped JSON parser, Windows reserved/duplicate character sanitization, targetChapters fallback, single-char director stop & non-fatal director persist", async () => {
    mockStageStream({
      useFailover: true,
      world: `请看：\n${JSON.stringify({ ...validWorldPayload(), layers: { ...validWorldPayload().layers as object, background: ["末法"], geography: ["东海"], cultures: ["律法"], conflicts: ["   "] } }).replace('转义', '')} 注意引号: {"x":"a\\"b } c"}`,
      chars: undefined,
    })
    // Simplify prose-wrapped JSON with escaped quote directly on stage 2, single character on stage 3
    mockStageStream({
      useFailover: true,
      world: `前言：{"worldType":"","layers":{"axioms":["法则"],"background":["时代"],"geography":["地理"],"cultures":["文化"],"conflicts":["冲突"]},"crossRefs":[null,{"from":"axioms","to":"conflicts","term":"法则\\"含括号}"},{"from":"invalid","to":"conflicts","term":"x"}]} 结束`,
      chars: JSON.stringify([{ name: "CON", role: "主角", profile: "档案" }]),
    })
    mocks.saveDirectorPersisted.mockRejectedValueOnce(new Error("director disk full"))

    const res = await runAutonomousNovelIncubator({
      projectPath: "/p",
      idea: "测试灵感",
      targetChapters: 0,
      llmConfig: { ...mockLlmConfig, claudeCliFailoverEnabled: true },
    })
    expect(res.characters[0].filePath).toContain("char-CON")
    expect(mocks.streamChatWithFailover).toHaveBeenCalled()
    expect(mocks.saveDirectorPersisted).toHaveBeenCalled()
  })

  it("exercises duplicate character collision and empty-conflicts fallback in director persistence", async () => {
    mockStageStream({
      world: JSON.stringify({
        worldType: "玄幻",
        layers: {
          axioms: ["a"],
          background: ["b"],
          geography: ["g"],
          cultures: ["c"],
          conflicts: ["   "],
        },
      }),
    })
    // Allow incomplete conflicts array during validateWorldBlueprint once so conflicts.find().trim() hits fallback
    mocks.validateWorldBlueprint.mockReturnValue({ verdict: "complete", findings: [] })
    const res = await runAutonomousNovelIncubator({
      projectPath: "/p",
      idea: "   ",
      title: "冷启动",
      targetChapters: 25,
      llmConfig: mockLlmConfig,
    })
    expect(res.characters.map((c) => c.filePath.split("/").pop()?.replace(/\.md$/, ""))).toEqual(["char-CON", "林渊", "林渊-2"])
    expect(mocks.saveDirectorPersisted).toHaveBeenCalled()
  })

  it("covers all JSON / worldBlueprint / character / framework validation error branches and AbortError propagation", async () => {
    const runWith = async (overrides: Parameters<typeof mockStageStream>[0]) => {
      mockStageStream(overrides)
      return runAutonomousNovelIncubator({
        projectPath: "/p",
        idea: "报错分支",
        llmConfig: mockLlmConfig,
      })
    }

    await expect(runWith({ world: `prefix {"unclosed": true` })).rejects.toThrow("缺少合法 JSON 对象")
    await expect(runWith({ world: `prefix {invalid json} tail` })).rejects.toThrow("非法 JSON")
    await expect(runWith({ world: `prefix [1, 2] tail` })).rejects.toThrow("缺少合法 JSON 对象")
    await expect(runWith({ world: JSON.stringify({ layers: null }) })).rejects.toThrow("缺少 layers 对象")
    await expect(
      runWith({ world: JSON.stringify({ worldType: "科幻", layers: { axioms: ["仅一层"] } }) }),
    ).rejects.toThrow("完备性校验失败")

    await expect(runWith({ chars: `prefix {"not": "array"} tail` })).rejects.toThrow("缺少合法 JSON 数组")
    await expect(runWith({ chars: "[]" })).rejects.toThrow("角色列表为空")
    await expect(runWith({ chars: "[123]" })).rejects.toThrow("不是合法对象")

    // Multi-agent outline AbortError propagates via isAbortOrCancelError
    mockStageStream()
    const abortErr = new Error("user aborted")
    abortErr.name = "AbortError"
    mocks.generateOutlineFileMultiAgent.mockRejectedValueOnce(abortErr)
    await expect(
      runAutonomousNovelIncubator({
        projectPath: "/p",
        idea: "多智能体中止",
        llmConfig: mockLlmConfig,
        novelConfig: { enableMultiAgentOutline: true } as never,
      }),
    ).rejects.toThrow("user aborted")

    // Framework node errors
    await expect(
      runWith({ framework: JSON.stringify({ nodes: [null, null, null, null] }) }),
    ).rejects.toThrow("不是合法对象")
    await expect(
      runWith({ framework: JSON.stringify({ nodes: [{ phase: "bad" }, {}, {}, {}] }) }),
    ).rejects.toThrow("phase 非法")
    await expect(
      runWith({
        framework: JSON.stringify({
          nodes: [{ phase: "起", title: "" }, { phase: "承" }, { phase: "转" }, { phase: "合" }],
        }),
      }),
    ).rejects.toThrow("缺少必填字段")

    const dupeNodes = validFrameworkPayload().nodes as Array<Record<string, unknown>>
    dupeNodes[3] = { ...dupeNodes[3], phase: "起" }
    await expect(
      runWith({ framework: JSON.stringify({ nodes: dupeNodes }) }),
    ).rejects.toThrow("框架缺少必需阶段：合")
  })
})
