/**
 * deep-chapter-context-assembly 行为测试（新建：此前无专属 spec）。
 *
 * 覆盖目标（2026-11-05 基线：与 generation 专属 spec 合跑后仍有 19 行未覆盖）：
 *  - applyStagePromptBudget notes 播报（167）
 *  - 任务自定义技能装载成功/失败两路（270-285）
 *  - resume 已过 after_scene_breakdown 早退（350）
 *  - 场景拆解两连败 break（376）
 * 全部 LLM（streamChat 经 deps 注入）与动态导入模块均 mock；纯函数走真实实现。
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_NOVEL_CONFIG, type LlmConfig, type NovelConfig } from "@/stores/wiki-store"
import type { ContextPack } from "./context-engine"
import type { ChatMessage, StreamCallbacks } from "@/lib/llm-client"
import type {
  DeepChapterGenerationCallbacks,
  DeepChapterGenerationDeps,
  DeepChapterGenerationInput,
  DeepChapterGenerationResumeCheckpoint,
} from "./deep-chapter-generation"
import { DEFAULT_CHAPTER_LENGTH_SPEC } from "./deep-chapter-prompts"
import {
  assembleContext,
  formatSceneBreakdownForPrompt,
  generateTaskBrief,
  isSceneBreakdownCheckpointComplete,
  runSceneBreakdownStage,
} from "./deep-chapter-context-assembly"
import type { UserSkill } from "./skill-library"
import { ensureBuiltinSkills } from "./user-skill-store"

// ---- 文件 IO 统一 mock：缺省 ENOENT 空项目 ----
const fsReadFileMock = vi.hoisted(() => vi.fn<(path: string) => Promise<string>>(async () => {
  const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
  err.code = "ENOENT"
  throw err
}))
const fsListMock = vi.hoisted(() => vi.fn<() => Promise<unknown[]>>(async () => []))
vi.mock("@/commands/fs", async () => {
  const actual = await vi.importActual<typeof import("@/commands/fs")>("@/commands/fs")
  return { ...actual, readFile: fsReadFileMock, listDirectory: fsListMock }
})

const sceneMocks = vi.hoisted(() => ({
  runSceneBreakdown: vi.fn(),
  persistSceneBreakdownDraft: vi.fn(),
}))
vi.mock("./scene-breakdown", async () => {
  const actual = await vi.importActual<typeof import("./scene-breakdown")>("./scene-breakdown")
  return { ...actual, runSceneBreakdown: sceneMocks.runSceneBreakdown, persistSceneBreakdownDraft: sceneMocks.persistSceneBreakdownDraft }
})

vi.mock("./community-summary", async () => {
  const actual = await vi.importActual<typeof import("./community-summary")>("./community-summary")
  return { ...actual, generateCommunitySummariesForChapter: vi.fn(async () => "") }
})

vi.mock("./novel-skill-hooks", async () => {
  const actual = await vi.importActual<typeof import("./novel-skill-hooks")>("./novel-skill-hooks")
  return {
    ...actual,
    runNovelSkillHooks: vi.fn(async () => ({
      projectPath: "",
      stage: "pre_write_prompt",
      bag: { promptFragments: [], notes: [] },
    })),
  }
})

vi.mock("./planning", () => ({ buildChapterPlan: vi.fn(async () => null) }))

const skillStoreMocks = vi.hoisted(() => ({ loadUserSkillConfig: vi.fn() }))
vi.mock("./user-skill-store", async () => {
  const actual = await vi.importActual<typeof import("./user-skill-store")>("./user-skill-store")
  return { ...actual, loadUserSkillConfig: skillStoreMocks.loadUserSkillConfig }
})

const userMemoryMocks = vi.hoisted(() => ({ loadUserMemoryForProject: vi.fn() }))
vi.mock("@/lib/user-memory/session", async () => {
  const actual = await vi.importActual<typeof import("@/lib/user-memory/session")>("@/lib/user-memory/session")
  return { ...actual, loadUserMemoryForProject: userMemoryMocks.loadUserMemoryForProject }
})

const LLM = {
  provider: "custom",
  apiKey: "test-key",
  model: "test-model",
  ollamaUrl: "",
  customEndpoint: "https://example.test/v1",
  maxContextSize: 120000,
  reasoning: { mode: "high" },
} satisfies LlmConfig

function createPack(overrides: Partial<ContextPack> = {}): ContextPack {
  return {
    task: "生成第3章",
    chapterGoal: "目标",
    outline: "第3章大纲：雨夜旧屋",
    recentChapterContents: [],
    recentSummaries: [],
    previousChapterEnding: "",
    characterStates: "",
    soulDoc: "",
    characterAuras: "",
    cognitionStates: "",
    foreshadowingStates: "",
    timeline: "",
    relatedSettings: "",
    canonRules: "主角不能凭空知道旧屋主人身份。",
    writingStyle: "",
    searchResults: "",
    graphSearchResults: "",
    mustDo: "",
    mustAvoid: "",
    nextChapterAdvice: "",
    revisionDirectives: "",
    gaps: [],
    styleExemplars: [],
    activeEntities: [],
    ...overrides,
  } as unknown as ContextPack
}

const EMPTY_TASK_SKILL_NAMES: NovelConfig["taskSkillNames"] = {
  writing: [],
  outline: [],
  review: [],
  summary: [],
  extract: [],
}
let currentPack: ContextPack = createPack()

function makeNovelConfig(overrides: Partial<NovelConfig> = {}): NovelConfig {
  return {
    ...DEFAULT_NOVEL_CONFIG,
    autoGenerateChapterTitle: false,
    sceneBreakdownEnabled: false,
    taskSkillNames: { ...EMPTY_TASK_SKILL_NAMES },
    ...overrides,
  }
}

function makeInput(novelConfig: NovelConfig): DeepChapterGenerationInput {
  return {
    projectPath: "/P",
    userRequest: "写第3章：雨夜旧屋",
    chapterNumber: 3,
    llmConfig: LLM,
    novelConfig: novelConfig as DeepChapterGenerationInput["novelConfig"],
  }
}

function makeStreamChat(text: string) {
  return vi.fn(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
    callbacks.onToken(text)
    callbacks.onDone()
  })
}

function makeDeps(streamChat: ReturnType<typeof makeStreamChat>, pack: ContextPack = currentPack): DeepChapterGenerationDeps {
  return {
    buildContextPack: vi.fn(async () => pack),
    contextPackToPrompt: vi.fn(() => "CTX正文"),
    streamChat,
  } as unknown as DeepChapterGenerationDeps
}

function makeCallbacks() {
  const thinking: string[] = []
  const checkpoints: unknown[] = []
  const callbacks: DeepChapterGenerationCallbacks = {
    onThinking: vi.fn((content: string) => {
      thinking.push(content)
    }),
    onCheckpoint: vi.fn(async (checkpoint: DeepChapterGenerationResumeCheckpoint) => {
      checkpoints.push(checkpoint)
    }),
  }
  return { callbacks, thinking, checkpoints }
}

beforeEach(() => {
  vi.clearAllMocks()
  currentPack = createPack()
  userMemoryMocks.loadUserMemoryForProject.mockResolvedValue(null)
  skillStoreMocks.loadUserSkillConfig.mockResolvedValue({ version: 1, selectedSkillId: null, disabledSkillIds: [], skills: [], categories: [] })
  sceneMocks.runSceneBreakdown.mockResolvedValue({ scenes: [] })
  sceneMocks.persistSceneBreakdownDraft.mockResolvedValue(undefined)
})

describe("assembleContext", () => {
  it("组装 outline/上下文/cachePrefix 并落 after_context 检查点", async () => {
    const novelConfig = makeNovelConfig()
    const { callbacks, thinking, checkpoints } = makeCallbacks()
    const out = await assembleContext(
      makeDeps(makeStreamChat("x")),
      makeInput(novelConfig),
      callbacks,
      undefined,
      undefined,
      "",
      async () => null,
    )
    expect(out.contextPack).toBe(currentPack)
    expect(out.contextPack.gaps).toEqual([])
    expect(out.customDeAiSkill).toBeNull()
    expect(out.outlinePrompt).toContain("第3章大纲：雨夜旧屋")
    expect(out.contextPrompt).toContain("CTX正文")
    expect(out.cachePrefix).toContain("第3章大纲")
    expect(thinking.join("\n")).toContain("上下文")
    expect(checkpoints).toHaveLength(1)
    expect((checkpoints[0] as { stage: string }).stage).toBe("after_context")
  })

  it("loadSmartDeAiSkill 返回技能时回传 customDeAiSkill", async () => {
    const { callbacks } = makeCallbacks()
    const out = await assembleContext(
      makeDeps(makeStreamChat("x")),
      makeInput(makeNovelConfig()),
      callbacks,
      undefined,
      undefined,
      "",
      async () => "de-ai-skill",
    )
    expect(out.customDeAiSkill).toBe("de-ai-skill")
  })

  it("任务自定义技能命中时拼入不可压缩稳定前缀 outlinePrompt 与 cachePrefix（防止 64k 窗口尾切）", async () => {
    const skill = { id: "s1", name: "悬念钩子", content: "每章结尾留钩子", source: "uploaded", priority: 60 } as unknown as UserSkill
    skillStoreMocks.loadUserSkillConfig.mockResolvedValue({
      version: 1, selectedSkillId: null, disabledSkillIds: [], skills: [skill], categories: [],
    })
    const novelConfig = makeNovelConfig({ taskSkillNames: { writing: ["悬念钩子"], outline: [], review: [], summary: [], extract: [] } })
    const { callbacks } = makeCallbacks()
    const out = await assembleContext(
      makeDeps(makeStreamChat("x")),
      makeInput(novelConfig),
      callbacks,
      undefined,
      undefined,
      "",
      async () => null,
    )
    expect(out.outlinePrompt).toContain("## 任务自定义技能（用户配置）")
    expect(out.outlinePrompt).toContain("### 悬念钩子\n每章结尾留钩子")
    expect(out.cachePrefix).toContain("### 悬念钩子\n每章结尾留钩子")
  })

  it("任务技能名单命中空集时不拼段（picked 为空）", async () => {
    const novelConfig = makeNovelConfig({ taskSkillNames: { writing: ["不存在"], outline: [], review: [], summary: [], extract: [] } })
    const { callbacks } = makeCallbacks()
    const out = await assembleContext(
      makeDeps(makeStreamChat("x")),
      makeInput(novelConfig),
      callbacks,
      undefined,
      undefined,
      "",
      async () => null,
    )
    expect(out.outlinePrompt).not.toContain("任务自定义技能")
    expect(out.contextPrompt).not.toContain("任务自定义技能")
  })

  it("W2-3: input.skillsPrompt 拼入稳定前缀 outlinePrompt，并与 resolvedWritingSkills 重复时自动去重", async () => {
    const skill = { id: "s1", name: "悬念钩子", content: "每章结尾留钩子", source: "uploaded", priority: 60 } as unknown as UserSkill
    skillStoreMocks.loadUserSkillConfig.mockResolvedValue({
      version: 1, selectedSkillId: null, disabledSkillIds: [], skills: [skill], categories: [],
    })
    const novelConfig = makeNovelConfig({ taskSkillNames: { writing: ["悬念钩子"], outline: [], review: [], summary: [], extract: [] } })
    const { callbacks } = makeCallbacks()

    const outUnique = await assembleContext(
      makeDeps(makeStreamChat("x")),
      { ...makeInput(novelConfig), skillsPrompt: "## 外层注入技能\n保持冷峻叙述" },
      callbacks,
      undefined,
      undefined,
      "",
      async () => null,
    )
    expect(outUnique.outlinePrompt).toContain("## 外层注入技能\n保持冷峻叙述")
    expect(outUnique.cachePrefix).toContain("## 外层注入技能\n保持冷峻叙述")

    const outDup = await assembleContext(
      makeDeps(makeStreamChat("x")),
      { ...makeInput(novelConfig), skillsPrompt: "### 悬念钩子\n每章结尾留钩子" },
      callbacks,
      undefined,
      undefined,
      "",
      async () => null,
    )
    const occurrences = outDup.outlinePrompt.split("### 悬念钩子\n每章结尾留钩子").length - 1
    expect(occurrences).toBe(1)
  })

  it("任务技能装载失败不阻断（catch → 空片段继续）", async () => {
    skillStoreMocks.loadUserSkillConfig.mockRejectedValueOnce(new Error("skill store boom"))
    const novelConfig = makeNovelConfig({ taskSkillNames: { writing: ["悬念钩子"], outline: [], review: [], summary: [], extract: [] } })
    const { callbacks } = makeCallbacks()
    const out = await assembleContext(
      makeDeps(makeStreamChat("x")),
      makeInput(novelConfig),
      callbacks,
      undefined,
      undefined,
      "",
      async () => null,
    )
    expect(out.outlinePrompt).not.toContain("任务自定义技能")
    expect(out.contextPrompt).not.toContain("任务自定义技能")
    expect(out.contextPrompt).toContain("CTX正文")
  })

  it("拆文结构记忆与前序连贯性承接并存注入，且完全相同的指令会自动去重，空白忽略", async () => {
    const { callbacks } = makeCallbacks()
    const structureDirective = "## 参考拆文结构\n当前用户选择参考拆文作品：样板书\n- 三章反转节奏"
    const continuityDirective = "【前序连贯性前情承接】上一章正文概要/选段：\n第1章尾段冲突升级"

    const outCoexist = await assembleContext(
      makeDeps(makeStreamChat("x")),
      {
        ...makeInput(makeNovelConfig()),
        dismantlingStructureDirective: structureDirective,
        dismantlingReferenceDirective: continuityDirective,
      },
      callbacks,
      undefined,
      undefined,
      "",
      async () => null,
    )
    expect(outCoexist.contextPrompt).toContain(structureDirective)
    expect(outCoexist.contextPrompt).toContain(continuityDirective)

    const outDedup = await assembleContext(
      makeDeps(makeStreamChat("x")),
      {
        ...makeInput(makeNovelConfig()),
        dismantlingStructureDirective: `  ${structureDirective}  `,
        dismantlingReferenceDirective: structureDirective,
      },
      callbacks,
      undefined,
      undefined,
      "",
      async () => null,
    )
    expect(outDedup.contextPrompt.split(structureDirective).length - 1).toBe(1)

    const outBlank = await assembleContext(
      makeDeps(makeStreamChat("x")),
      {
        ...makeInput(makeNovelConfig()),
        dismantlingStructureDirective: "   ",
        dismantlingReferenceDirective: undefined,
      },
      callbacks,
      undefined,
      undefined,
      "",
      async () => null,
    )
    expect(outBlank.contextPrompt).toContain("CTX正文")
  })

  it("前情分析与社区摘要拼入上下文", async () => {
    const { generateCommunitySummariesForChapter } = await import("./community-summary")
    vi.mocked(generateCommunitySummariesForChapter).mockResolvedValueOnce("COMM摘要")
    const { callbacks } = makeCallbacks()
    const out = await assembleContext(
      makeDeps(makeStreamChat("x")),
      makeInput(makeNovelConfig()),
      callbacks,
      undefined,
      undefined,
      "前情：主角收到信",
      async () => null,
    )
    expect(out.communitySummaryInjection).toBe("COMM摘要")
    expect(out.contextPrompt).toContain("## 前情分析")
    expect(out.contextPrompt).toContain("## 相关社区摘要")
    expect(out.contextPack.gaps).toEqual([])
  })

  it("NB-02 / TASK-W3-06：未覆盖 taskSkillNames 且 mock skills:[] 时仅隔离记录 3 条 unavailable gaps，内置技能池就绪时自动注入默认写作技能", async () => {
    const defaultWritingCfg = {
      ...DEFAULT_NOVEL_CONFIG,
      autoGenerateChapterTitle: false,
      sceneBreakdownEnabled: false,
    }
    const isolatedMissingPack = createPack()
    const { callbacks: c1 } = makeCallbacks()
    const missingOut = await assembleContext(
      makeDeps(makeStreamChat("x"), isolatedMissingPack),
      makeInput(defaultWritingCfg),
      c1,
      undefined,
      undefined,
      "",
      async () => null,
    )
    expect(missingOut.contextPack).toBe(isolatedMissingPack)
    expect(isolatedMissingPack.gaps?.map((g) => `${g.type}:${g.ref}`)).toEqual([
      "unavailable:runtime_skill:章节承接",
      "unavailable:runtime_skill:冲突升级",
      "unavailable:runtime_skill:正文输出协议",
    ])
    expect(isolatedMissingPack.runtimeDiagnostics?.runtimeSkills?.missingNames).toEqual([
      "章节承接",
      "冲突升级",
      "正文输出协议",
    ])
    // 验证 currentPack 与后续显式空技能夹具完全隔离，不被上一用例污染
    expect(currentPack.gaps).toEqual([])

    skillStoreMocks.loadUserSkillConfig.mockResolvedValueOnce(
      ensureBuiltinSkills({ version: 1, selectedSkillId: null, disabledSkillIds: [], skills: [], categories: [] }),
    )
    const seededPack = createPack()
    const { callbacks: c2 } = makeCallbacks()
    const seededOut = await assembleContext(
      makeDeps(makeStreamChat("x"), seededPack),
      makeInput(defaultWritingCfg),
      c2,
      undefined,
      undefined,
      "",
      async () => null,
    )
    expect(seededOut.outlinePrompt).toContain("## 任务自定义技能（用户配置）")
    expect(seededOut.outlinePrompt).toContain("### 章节承接")
    expect(seededOut.outlinePrompt).toContain("### 冲突升级")
    expect(seededOut.outlinePrompt).toContain("### 正文输出协议")
    expect(seededOut.cachePrefix).toContain("### 章节承接")
    expect(seededPack.gaps).toEqual([])
    expect(seededPack.runtimeDiagnostics?.runtimeSkills?.loadedNames).toEqual([
      "章节承接",
      "冲突升级",
      "正文输出协议",
    ])
  })
})

describe("generateTaskBrief 阶段预算播报", () => {
  it("计划超 20000 字上限被截断并播报 notes", async () => {
    const streamChat = makeStreamChat("任务书正文")
    const { callbacks, thinking } = makeCallbacks()
    const input = makeInput(makeNovelConfig())
    const brief = await generateTaskBrief(
      { ...input, planBlueprint: "计".repeat(21000) },
      LLM,
      makeDeps(streamChat),
      undefined,
      callbacks,
      "大纲",
      "上下文".repeat(500),
      DEFAULT_CHAPTER_LENGTH_SPEC,
      undefined,
      currentPack,
      "CACHE",
    )
    expect(brief).toBe("任务书正文")
    expect(streamChat).toHaveBeenCalledTimes(1)
    expect(thinking.join("\n")).toContain("已截断")
  })

  it("resume 检查点已有 taskBrief 时短路，不调 LLM", async () => {
    const streamChat = makeStreamChat("任务书正文")
    const { callbacks } = makeCallbacks()
    const brief = await generateTaskBrief(
      makeInput(makeNovelConfig()),
      LLM,
      makeDeps(streamChat),
      undefined,
      callbacks,
      "大纲",
      "上下文",
      DEFAULT_CHAPTER_LENGTH_SPEC,
      { taskBrief: "  已有任务书  ", stage: "after_task_brief" } as never,
      currentPack,
      undefined,
    )
    expect(brief).toBe("已有任务书")
    expect(streamChat).not.toHaveBeenCalled()
  })
})

describe("runSceneBreakdownStage", () => {
  it("开关关闭直接返回", async () => {
    const notePartial = vi.fn()
    await runSceneBreakdownStage(
      makeInput(makeNovelConfig()),
      makeNovelConfig() as never,
      undefined,
      currentPack,
      makeCallbacks().callbacks,
      undefined,
      notePartial,
    )
    expect(sceneMocks.runSceneBreakdown).not.toHaveBeenCalled()
    expect(notePartial).not.toHaveBeenCalled()
  })

  it("resume 已过 after_scene_breakdown 时跳过（isSceneBreakdownCheckpointComplete）", async () => {
    expect(isSceneBreakdownCheckpointComplete({ stage: "after_scene_breakdown" } as never)).toBe(true)
    expect(isSceneBreakdownCheckpointComplete({ stage: "after_context" } as never)).toBe(false)
    expect(isSceneBreakdownCheckpointComplete(undefined)).toBe(false)
    const notePartial = vi.fn()
    await runSceneBreakdownStage(
      makeInput(makeNovelConfig({ sceneBreakdownEnabled: true })),
      makeNovelConfig({ sceneBreakdownEnabled: true }) as never,
      { stage: "after_scene_breakdown" } as never,
      currentPack,
      makeCallbacks().callbacks,
      undefined,
      notePartial,
    )
    expect(sceneMocks.runSceneBreakdown).not.toHaveBeenCalled()
    expect(notePartial).not.toHaveBeenCalled()
  })

  it("两连败 break：非阻断继续，不记 partial", async () => {
    sceneMocks.runSceneBreakdown.mockRejectedValue(new Error("scene boom"))
    const notePartial = vi.fn()
    const { thinking } = makeCallbacks()
    const { callbacks } = makeCallbacks()
    await runSceneBreakdownStage(
      makeInput(makeNovelConfig({ sceneBreakdownEnabled: true })),
      makeNovelConfig({ sceneBreakdownEnabled: true }) as never,
      undefined,
      currentPack,
      callbacks,
      undefined,
      notePartial,
    )
    expect(sceneMocks.runSceneBreakdown).toHaveBeenCalledTimes(2)
    expect(sceneMocks.persistSceneBreakdownDraft).not.toHaveBeenCalled()
    expect(notePartial).not.toHaveBeenCalled()
    expect(thinking.join("\n")).toBe("")
    void thinking
  })

  it("R2-W06: assembleContext 启用 G6 稳定前缀（canonRulesBase 进 outlinePrompt + excludeCanonRulesBase=true）并透传 DI", async () => {
    const packWithCanonBase: ContextPack = {
      ...currentPack,
      canonRulesBase: "主角不能凭空知道旧屋主人身份。",
      canonRules: "主角不能凭空知道旧屋主人身份。\n\n第3章新增时态约束：暴雨封路。",
    }
    const buildContextPack = vi.fn(async () => packWithCanonBase)
    const contextPackToPrompt = vi.fn(() => "CTX动态段")
    const deps = {
      buildContextPack,
      contextPackToPrompt,
      streamChat: makeStreamChat("x"),
    } as unknown as DeepChapterGenerationDeps
    const novelConfig = makeNovelConfig()
    const { callbacks } = makeCallbacks()

    const out = await assembleContext(
      deps,
      makeInput(novelConfig),
      callbacks,
      undefined,
      undefined,
      "",
      async () => null,
    )

    expect(buildContextPack).toHaveBeenCalledWith("/P", "写第3章：雨夜旧屋", 3, {
      novelMode: true,
      novelConfig,
      llmConfig: LLM,
    })
    expect(out.outlinePrompt).toContain("第3章大纲：雨夜旧屋")
    expect(out.outlinePrompt).toContain("主角不能凭空知道旧屋主人身份。")
    expect(contextPackToPrompt).toHaveBeenCalledWith(
      packWithCanonBase,
      32000,
      expect.objectContaining({
        excludeOutline: true,
        excludeCanonRulesBase: true,
      }),
    )
  })

  it("R2-W06: runSceneBreakdownStage 向 runSceneBreakdown 传 DI 并返回拆解结果；resume 回读 scenes.pending.json", async () => {
    const scenes = [
      {
        sceneId: "S1",
        sceneTitle: "雨夜推门",
        location: "旧屋门槛",
        characters: ["沈鸢", "老周"],
        goal: "核对铜钥匙归属",
        tension: "门外脚步逼近",
        beat: "开场悬念升级",
      },
    ]
    sceneMocks.runSceneBreakdown.mockResolvedValueOnce({ scenes })
    const novelConfig = makeNovelConfig({ sceneBreakdownEnabled: true })
    const inp = makeInput(novelConfig)
    const { callbacks } = makeCallbacks()

    const fresh = await runSceneBreakdownStage(
      inp,
      novelConfig as never,
      undefined,
      currentPack,
      callbacks,
      undefined,
      vi.fn(),
    )
    expect(fresh).toEqual({ scenes })
    expect(sceneMocks.runSceneBreakdown).toHaveBeenCalledWith(
      inp.userRequest,
      currentPack,
      undefined,
      { llmConfig: LLM, novelConfig },
    )

    // formatSceneBreakdownForPrompt：空输入返回空串，非空输入格式化场景细节
    expect(formatSceneBreakdownForPrompt(null)).toBe("")
    expect(formatSceneBreakdownForPrompt({ scenes: [] })).toBe("")
    const formatted = formatSceneBreakdownForPrompt(fresh)
    expect(formatted).toContain("## 阶段1.5：场景拆解蓝图")
    expect(formatted).toContain("### 场景 1：雨夜推门")
    expect(formatted).toContain("地点：旧屋门槛")
    expect(formatted).toContain("出场角色：沈鸢、老周")
    expect(formatted).toContain("场景目标：核对铜钥匙归属")
    expect(formatted).toContain("冲突张力：门外脚步逼近")
    expect(formatted).toContain("叙事节拍：开场悬念升级")

    // resume 已过 after_scene_breakdown：回读 .novel/chapters/3/scenes.pending.json
    sceneMocks.runSceneBreakdown.mockClear()
    fsReadFileMock.mockResolvedValueOnce(JSON.stringify({ scenes, partial: false, token_cost: 120, latency_ms: 80 }))
    const resumed = await runSceneBreakdownStage(
      inp,
      novelConfig as never,
      { stage: "after_scene_breakdown" } as never,
      currentPack,
      callbacks,
      undefined,
      vi.fn(),
    )
    expect(sceneMocks.runSceneBreakdown).not.toHaveBeenCalled()
    expect(resumed).toEqual({ scenes, partial: false, partialReason: undefined, tokenCost: 120, latencyMs: 80 })

    // resume 文件为空场景/损坏 JSON → 优雅返回 null
    fsReadFileMock.mockResolvedValueOnce(JSON.stringify({ scenes: [] }))
    expect(
      await runSceneBreakdownStage(
        inp,
        novelConfig as never,
        { stage: "after_scene_breakdown" } as never,
        currentPack,
        callbacks,
        undefined,
        vi.fn(),
      ),
    ).toBeNull()
  })

  it("SPEC-W25-01: runSceneBreakdownStage 将非空 traceRunId 透传给 runSceneBreakdown，空白则不注入多余字段", async () => {
    const scenes = [
      {
        sceneId: "S1",
        sceneTitle: "雪夜对峙",
        location: "古桥栈道",
        characters: ["沈鸢", "周砚"],
        goal: "截住密函",
        tension: "桥头火把逼近",
        beat: "转折冲突",
      },
    ]
    sceneMocks.runSceneBreakdown.mockClear()
    sceneMocks.runSceneBreakdown.mockResolvedValue({ scenes })
    const novelConfig = makeNovelConfig({ sceneBreakdownEnabled: true })
    const inp = makeInput(novelConfig)
    const { callbacks } = makeCallbacks()

    await runSceneBreakdownStage(
      inp,
      novelConfig as never,
      undefined,
      currentPack,
      callbacks,
      undefined,
      vi.fn(),
      "deep-ch3-trace-9",
    )
    expect(sceneMocks.runSceneBreakdown).toHaveBeenNthCalledWith(
      1,
      inp.userRequest,
      currentPack,
      undefined,
      { llmConfig: LLM, novelConfig, traceRunId: "deep-ch3-trace-9" },
    )

    await runSceneBreakdownStage(
      inp,
      novelConfig as never,
      undefined,
      currentPack,
      callbacks,
      undefined,
      vi.fn(),
      "   ",
    )
    expect(sceneMocks.runSceneBreakdown).toHaveBeenNthCalledWith(
      2,
      inp.userRequest,
      currentPack,
      undefined,
      { llmConfig: LLM, novelConfig },
    )
  })
})
