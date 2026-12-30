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
import type { ContextPack } from "../context/context-engine"
import type { ChatMessage, StreamCallbacks } from "@/lib/llm-client"
import type {
  DeepChapterGenerationCallbacks,
  DeepChapterGenerationDeps,
  DeepChapterGenerationInput,
  DeepChapterGenerationResumeCheckpoint,
} from "./deep-chapter-generation"
import {
  buildDeepChapterBriefPrompt,
  buildDeepChapterDraftPrompt,
  buildDeepChapterExpansionPrompt,
  buildStableContextPrefix,
  DEFAULT_CHAPTER_LENGTH_SPEC,
} from "./deep-chapter-prompts"
import {
  assembleContext,
  formatSceneBreakdownForPrompt,
  generateDraft,
  generateTaskBrief,
  isSceneBreakdownCheckpointComplete,
  runSceneBreakdownStage,
} from "./deep-chapter-context-assembly"
import { computeInstructionDigest } from "../pipeline/stage-output-journal"
import { createDefaultWorkflowConfig } from "../control-plane/workflow-config-store"
import { runNovelSkillHooks } from "../skills/novel-skill-hooks"
import type { UserSkill } from "../skills/skill-library"
import { ensureBuiltinSkills } from "../skills/user-skill-store"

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

vi.mock("../memory/community-summary", async () => {
  const actual = await vi.importActual<typeof import("../memory/community-summary")>("../memory/community-summary")
  return { ...actual, generateCommunitySummariesForChapter: vi.fn(async () => "") }
})

vi.mock("../skills/novel-skill-hooks", async () => {
  const actual = await vi.importActual<typeof import("../skills/novel-skill-hooks")>("../skills/novel-skill-hooks")
  return {
    ...actual,
    runNovelSkillHooks: vi.fn(async () => ({
      projectPath: "",
      stage: "pre_write_prompt",
      bag: { promptFragments: [], notes: [] },
    })),
  }
})

vi.mock("../planning", () => ({ buildChapterPlan: vi.fn(async () => null) }))

const skillStoreMocks = vi.hoisted(() => ({ loadUserSkillConfig: vi.fn() }))
vi.mock("../skills/user-skill-store", async () => {
  const actual = await vi.importActual<typeof import("../skills/user-skill-store")>("../skills/user-skill-store")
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
    const { generateCommunitySummariesForChapter } = await import("../memory/community-summary")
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

  it("Wave P0: bookRulesActive 识别 ## 书籍治理规则 与 【书籍治理规则】 并透传 temporalFactsEnabled", async () => {
    const { callbacks } = makeCallbacks()
    const pack = createPack({
      canonRulesBase: "## 书籍治理规则\n- 严禁主角死亡",
    })
    const deps1 = makeDeps(makeStreamChat("x"), pack)
    const out = await assembleContext(
      deps1,
      makeInput({ ...DEFAULT_NOVEL_CONFIG, temporalFactsEnabled: true }),
      callbacks,
      undefined,
      undefined,
      "",
      async () => null,
    )
    expect(out.contextPack.runtimeDiagnostics?.bookRulesActive).toBe(true)
    expect(deps1.contextPackToPrompt).toHaveBeenCalledWith(
      pack,
      expect.any(Number),
      expect.objectContaining({ temporalFactsEnabled: true }),
    )

    const pack2 = createPack({
      canonRules: "【书籍治理规则】\n- 严禁现代词",
    })
    const deps2 = makeDeps(makeStreamChat("x"), pack2)
    const out2 = await assembleContext(
      deps2,
      makeInput({ ...DEFAULT_NOVEL_CONFIG, temporalFactsEnabled: false }),
      callbacks,
      undefined,
      undefined,
      "",
      async () => null,
    )
    expect(out2.contextPack.runtimeDiagnostics?.bookRulesActive).toBe(true)
    expect(deps2.contextPackToPrompt).toHaveBeenCalledWith(
      pack2,
      expect.any(Number),
      expect.objectContaining({ temporalFactsEnabled: false }),
    )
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

describe("prompt-overrides.json 深章阶段2/3覆写消费与 digest 联动", () => {
  function extractPromptText(messages: ChatMessage[]): string {
    return messages
      .map((m) =>
        typeof m.content === "string"
          ? m.content
          : m.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
      )
      .join("\n")
  }

  function mockPromptOverridesFile(payload: unknown | string): void {
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("prompt-overrides.json")) {
        return typeof payload === "string" ? payload : JSON.stringify(payload)
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
      err.code = "ENOENT"
      throw err
    })
  }

  function resetFsToEnoent(): void {
    fsReadFileMock.mockImplementation(async () => {
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
      err.code = "ENOENT"
      throw err
    })
  }

  it("generateTaskBrief 消费 deepChapterBrief 覆写、保持稳定前缀，并使 computeInstructionDigest 随覆写内容变化", async () => {
    const outline = "大纲内容"
    const contextPrompt = "上下文内容"
    const stablePrefix = buildStableContextPrefix(outline, contextPrompt)
    const input = makeInput(makeNovelConfig())

    try {
      // 1) 无覆写基线
      resetFsToEnoent()
      const baselinePrompts: string[] = []
      const baselineStream = vi.fn(async (_cfg: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        baselinePrompts.push(extractPromptText(messages))
        callbacks.onToken("任务书-默认版")
        callbacks.onDone()
      })
      await generateTaskBrief(
        input,
        LLM,
        makeDeps(baselineStream),
        undefined,
        makeCallbacks().callbacks,
        outline,
        contextPrompt,
        DEFAULT_CHAPTER_LENGTH_SPEC,
        undefined,
        currentPack,
        stablePrefix,
      )
      expect(baselinePrompts[0]).toBe(
        buildDeepChapterBriefPrompt(
          outline,
          contextPrompt,
          input.userRequest,
          input.chapterNumber,
          input.goldenThreeChapter,
          DEFAULT_CHAPTER_LENGTH_SPEC,
          "",
        ),
      )

      // 2) 有 deepChapterBrief 覆写：保持稳定前缀位于最前方（缓存首块不变）且渲染模板变量
      const overrideA = [
        "【任务书覆写A】",
        "{{chapterTargetLine}}",
        "TARGET_CHAPTER_NUMBER: {{chapterNumber}}",
        "请求={{userRequest}}",
        "边界={{lengthBoundary}}",
      ].join("\n")
      mockPromptOverridesFile({
        version: 1,
        updatedAt: "2026-12-01T00:00:00.000Z",
        overrides: {
          deepChapterBrief: {
            template: overrideA,
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        },
      })

      const overrideMessages: ChatMessage[][] = []
      const overrideStream = vi.fn(async (_cfg: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        overrideMessages.push(messages)
        callbacks.onToken("任务书-覆写A")
        callbacks.onDone()
      })
      const briefA = await generateTaskBrief(
        input,
        LLM,
        makeDeps(overrideStream),
        undefined,
        makeCallbacks().callbacks,
        outline,
        contextPrompt,
        DEFAULT_CHAPTER_LENGTH_SPEC,
        undefined,
        currentPack,
        stablePrefix,
      )
      expect(briefA).toBe("任务书-覆写A")
      const renderedOverridePrompt = extractPromptText(overrideMessages[0] ?? [])
      expect(renderedOverridePrompt.startsWith(stablePrefix)).toBe(true)
      expect(renderedOverridePrompt).toContain("【任务书覆写A】")
      expect(renderedOverridePrompt).toContain("TARGET_CHAPTER_NUMBER: 3")
      expect(renderedOverridePrompt).toContain("请求=写第3章：雨夜旧屋")
      const firstContent = overrideMessages[0]?.[0]?.content
      expect(Array.isArray(firstContent)).toBe(true)
      if (Array.isArray(firstContent)) {
        const firstBlock = firstContent[0]
        expect(firstBlock?.type).toBe("text")
        expect(firstBlock?.type === "text" ? firstBlock.text : "").toBe(stablePrefix)
      }

      // 3) 损坏 JSON 时 fail-open 退回默认实现（与无覆写逐字节一致）
      mockPromptOverridesFile("{broken-brief-json")
      const corruptPrompts: string[] = []
      const corruptStream = vi.fn(async (_cfg: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        corruptPrompts.push(extractPromptText(messages))
        callbacks.onToken("任务书-退化版")
        callbacks.onDone()
      })
      await generateTaskBrief(
        input,
        LLM,
        makeDeps(corruptStream),
        undefined,
        makeCallbacks().callbacks,
        outline,
        contextPrompt,
        DEFAULT_CHAPTER_LENGTH_SPEC,
        undefined,
        currentPack,
        stablePrefix,
      )
      expect(corruptPrompts).toEqual(baselinePrompts)

      // 4) stageJournal 接线：无覆写 / 覆写A / 覆写B 的 computeInstructionDigest 均不同，防止旧任务书误复用
      const digestBase = {
        stage: "task_brief",
        outlinePrompt: outline,
        contextPrompt,
        userRequest: input.userRequest,
        chapterNumber: input.chapterNumber,
        goldenThreeChapter: null,
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
        writingTaskExtra: "",
      }
      const overrideB = "【任务书覆写B】{{chapterTargetLine}}\n请求={{userRequest}}"
      const dDefault = await computeInstructionDigest(digestBase)
      const dOverrideA = await computeInstructionDigest({ ...digestBase, promptOverride: overrideA })
      const dOverrideB = await computeInstructionDigest({ ...digestBase, promptOverride: overrideB })
      expect(dOverrideA).not.toBe(dDefault)
      expect(dOverrideB).not.toBe(dOverrideA)

      const journalStore = new Map<string, string>()
      const stageJournal = {
        projectId: "proj-brief-override",
        deps: {
          read: async (filePath: string) => journalStore.get(filePath) ?? "",
          writeFile: async (filePath: string, content: string) => {
            journalStore.set(filePath, content)
          },
          createDirectory: async () => {},
        },
        now: () => 1_700_000_000_000,
      }
      const journalInput: DeepChapterGenerationInput = { ...input, stageJournal }

      let journalReply = "任务书-缓存默认"
      const journalStream = vi.fn(async (_cfg: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
        callbacks.onToken(journalReply)
        callbacks.onDone()
      })

      resetFsToEnoent()
      const rDefault = await generateTaskBrief(
        journalInput,
        LLM,
        makeDeps(journalStream),
        undefined,
        makeCallbacks().callbacks,
        outline,
        contextPrompt,
        DEFAULT_CHAPTER_LENGTH_SPEC,
        undefined,
        currentPack,
        stablePrefix,
      )
      expect(rDefault).toBe("任务书-缓存默认")
      expect(journalStream).toHaveBeenCalledTimes(1)

      mockPromptOverridesFile({
        version: 1,
        updatedAt: "2026-12-01T00:00:00.000Z",
        overrides: { deepChapterBrief: { template: overrideA, updatedAt: "2026-12-01T00:00:00.000Z" } },
      })
      journalReply = "任务书-缓存覆写A"
      const rOverrideA = await generateTaskBrief(
        journalInput,
        LLM,
        makeDeps(journalStream),
        undefined,
        makeCallbacks().callbacks,
        outline,
        contextPrompt,
        DEFAULT_CHAPTER_LENGTH_SPEC,
        undefined,
        currentPack,
        stablePrefix,
      )
      expect(rOverrideA).toBe("任务书-缓存覆写A")
      expect(journalStream).toHaveBeenCalledTimes(2)

      // 变更覆写模板内容后再次请求：digest 变化，不复用覆写A缓存
      mockPromptOverridesFile({
        version: 1,
        updatedAt: "2026-12-01T00:00:00.000Z",
        overrides: { deepChapterBrief: { template: overrideB, updatedAt: "2026-12-01T00:00:00.000Z" } },
      })
      journalReply = "任务书-缓存覆写B"
      const rOverrideB = await generateTaskBrief(
        journalInput,
        LLM,
        makeDeps(journalStream),
        undefined,
        makeCallbacks().callbacks,
        outline,
        contextPrompt,
        DEFAULT_CHAPTER_LENGTH_SPEC,
        undefined,
        currentPack,
        stablePrefix,
      )
      expect(rOverrideB).toBe("任务书-缓存覆写B")
      expect(journalStream).toHaveBeenCalledTimes(3)

      // 同一覆写B再次调用：digest 一致，命中缓存跳过 LLM
      const { callbacks: hitCallbacks, thinking: hitThinking } = makeCallbacks()
      const rOverrideBHit = await generateTaskBrief(
        journalInput,
        LLM,
        makeDeps(journalStream),
        undefined,
        hitCallbacks,
        outline,
        contextPrompt,
        DEFAULT_CHAPTER_LENGTH_SPEC,
        undefined,
        currentPack,
        stablePrefix,
      )
      expect(rOverrideBHit).toBe("任务书-缓存覆写B")
      expect(journalStream).toHaveBeenCalledTimes(3)
      expect(hitThinking.join("\n")).toContain("缓存命中")
    } finally {
      resetFsToEnoent()
    }
  })

  it("generateDraft 消费 deepChapterDraft 与 deepChapterExpansion 覆写并保持稳定前缀不退化", async () => {
    const outline = "大纲内容"
    const contextPrompt = "上下文内容"
    const stablePrefix = buildStableContextPrefix(outline, contextPrompt)
    const taskBrief = "【章节契约】\n必须节拍：推门入祠\n禁区：勿泄露真相\n连贯核对：持有锈钥匙\n方向提示仅作参考，优先保证自然节奏。"
    const input = makeInput(makeNovelConfig())
    const shortDraft = "雨夜旧屋门扉半掩，林渊攥紧手中锈钥匙，听见走廊尽头传来一阵迟疑的脚步声。"
    const longDraft = Array.from(
      { length: 120 },
      (_, index) => `第${index + 1}段雨水沿着青石阶落下，林渊推开旧屋木门查验第${index + 1}号铜锁的刻痕与落灰。`,
    ).join("")

    try {
      // 1) 无覆写基线（过短触发一次扩写）
      resetFsToEnoent()
      const defaultPrompts: string[] = []
      let defaultCall = 0
      const defaultStream = vi.fn(async (_cfg: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        defaultPrompts.push(extractPromptText(messages))
        defaultCall += 1
        callbacks.onToken(defaultCall === 1 ? shortDraft : longDraft)
        callbacks.onDone()
      })
      const baselineResult = await generateDraft(
        input,
        LLM,
        makeDeps(defaultStream),
        undefined,
        makeCallbacks().callbacks,
        outline,
        contextPrompt,
        taskBrief,
        DEFAULT_CHAPTER_LENGTH_SPEC,
        undefined,
        stablePrefix,
        vi.fn(),
        vi.fn(),
      )
      expect(baselineResult).toBe(longDraft)
      expect(defaultPrompts).toEqual([
        buildDeepChapterDraftPrompt(
          outline,
          contextPrompt,
          taskBrief,
          input.userRequest,
          input.chapterNumber,
          input.goldenThreeChapter,
          DEFAULT_CHAPTER_LENGTH_SPEC,
          "",
          false,
        ),
        buildDeepChapterExpansionPrompt(
          outline,
          contextPrompt,
          taskBrief,
          shortDraft,
          input.userRequest,
          input.chapterNumber,
          input.goldenThreeChapter,
          DEFAULT_CHAPTER_LENGTH_SPEC,
          "",
          false,
        ),
      ])

      // 2) 配置 deepChapterDraft 与 deepChapterExpansion 覆写：
      //    a) 主初稿 + 主扩写链路均消费覆写并保持稳定前缀在最前方
      mockPromptOverridesFile({
        version: 1,
        updatedAt: "2026-12-01T00:00:00.000Z",
        overrides: {
          deepChapterDraft: {
            template: "【初稿覆写】{{chapterTargetLine}}|req={{userRequest}}|brief={{taskBrief}}",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
          deepChapterExpansion: {
            template: "【扩写覆写】{{chapterTargetLine}}|{{lengthBoundary}}|短稿={{currentContent}}",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        },
      })

      const overrideMessages: ChatMessage[][] = []
      let overrideCall = 0
      const overrideStream = vi.fn(async (_cfg: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        overrideMessages.push(messages)
        overrideCall += 1
        callbacks.onToken(overrideCall === 1 ? shortDraft : longDraft)
        callbacks.onDone()
      })
      const overrideResult = await generateDraft(
        input,
        LLM,
        makeDeps(overrideStream),
        undefined,
        makeCallbacks().callbacks,
        outline,
        contextPrompt,
        taskBrief,
        DEFAULT_CHAPTER_LENGTH_SPEC,
        undefined,
        stablePrefix,
        vi.fn(),
        vi.fn(),
      )
      expect(overrideResult).toBe(longDraft)
      expect(overrideMessages).toHaveLength(2)

      const draftPromptText = extractPromptText(overrideMessages[0] ?? [])
      const expansionPromptText = extractPromptText(overrideMessages[1] ?? [])
      expect(draftPromptText.startsWith(stablePrefix)).toBe(true)
      expect(draftPromptText).toContain("【初稿覆写】目标章节：第3章|req=写第3章：雨夜旧屋|brief=")
      expect(expansionPromptText.startsWith(stablePrefix)).toBe(true)
      expect(expansionPromptText).toContain(`【扩写覆写】目标章节：第3章|目标参考约 3000 字（参考上沿 3500 字，仅为推荐参考值、非硬性上限，严禁为凑/压字数删改有效剧情）；低于 2200 字视为正文初稿明显过短未写完。|短稿=${shortDraft}`)

      for (const msgs of overrideMessages) {
        const content = msgs[0]?.content
        expect(Array.isArray(content)).toBe(true)
        if (Array.isArray(content)) {
          const firstBlock = content[0]
          expect(firstBlock?.type).toBe("text")
          expect(firstBlock?.type === "text" ? firstBlock.text : "").toBe(stablePrefix)
        }
      }

      //    b) 阶段 3.5 meta 纠偏后正文仍过短 → 二次扩写分支同样消费 deepChapterExpansion 覆写
      const metaPrompts: string[] = []
      let metaCall = 0
      const metaRecoveryStream = vi.fn(async (_cfg: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        metaPrompts.push(extractPromptText(messages))
        metaCall += 1
        if (metaCall === 1) {
          callbacks.onToken(`[N] 请确认后续剧情\n${longDraft}`)
        } else if (metaCall === 2) {
          callbacks.onToken(shortDraft)
        } else {
          callbacks.onToken(longDraft)
        }
        callbacks.onDone()
      })
      await generateDraft(
        input,
        LLM,
        makeDeps(metaRecoveryStream),
        undefined,
        makeCallbacks().callbacks,
        outline,
        contextPrompt,
        taskBrief,
        DEFAULT_CHAPTER_LENGTH_SPEC,
        undefined,
        stablePrefix,
        vi.fn(),
        vi.fn(),
      )
      expect(metaPrompts).toHaveLength(3)
      expect(metaPrompts[2]?.startsWith(stablePrefix)).toBe(true)
      expect(metaPrompts[2]).toContain(`【扩写覆写】目标章节：第3章|`)

      // 3) 损坏 JSON 时 fail-open 退回默认模板
      mockPromptOverridesFile("{corrupt-draft-json")
      const corruptPrompts: string[] = []
      const corruptStream = vi.fn(async (_cfg: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        corruptPrompts.push(extractPromptText(messages))
        callbacks.onToken(longDraft)
        callbacks.onDone()
      })
      await generateDraft(
        input,
        LLM,
        makeDeps(corruptStream),
        undefined,
        makeCallbacks().callbacks,
        outline,
        contextPrompt,
        taskBrief,
        DEFAULT_CHAPTER_LENGTH_SPEC,
        undefined,
        stablePrefix,
        vi.fn(),
        vi.fn(),
      )
      expect(corruptPrompts).toEqual([defaultPrompts[0]])
    } finally {
      resetFsToEnoent()
    }
  })

  it("#206.7 & #171.2b: assembleContext forwards injected workflowConfig snapshot to pre_write_prompt without re-reading disk", async () => {
    const workflowSnapshot = {
      ...createDefaultWorkflowConfig(),
      workflowModeOverride: "strict" as const,
    }
    const inputWithSnapshot: DeepChapterGenerationInput = {
      ...makeInput(makeNovelConfig()),
      workflowConfig: workflowSnapshot,
    }
    const { callbacks } = makeCallbacks()
    await assembleContext(
      makeDeps(makeStreamChat("x")),
      inputWithSnapshot,
      callbacks,
      undefined,
      undefined,
      "",
      async () => null,
    )

    expect(runNovelSkillHooks).toHaveBeenCalledWith(
      "pre_write_prompt",
      expect.objectContaining({
        projectPath: "/P",
        chapterNumber: 3,
        workflowConfig: workflowSnapshot,
      }),
    )
    const workflowConfigDiskReads = fsReadFileMock.mock.calls.filter(([filePath]) =>
      String(filePath).includes("workflow-config.json"),
    )
    expect(workflowConfigDiskReads).toHaveLength(0)
  })

  it("#196.4: assembleContext 经 loadOptionalPromptEnrichments 注入拆书脱敏结构模板块且空库零污染", async () => {
    const libraryJson = JSON.stringify({
      version: 1,
      entries: [
        {
          bookId: "ref-book-1",
          title: "测试参考书",
          sourcePath: "/ref.txt",
          contentHash: "hash-1",
          totalChapters: 10,
          totalWords: 50000,
          charactersCount: 3,
          skillsCount: 1,
          status: "completed",
          createdAt: 100,
          updatedAt: 100,
        },
      ],
    })
    const structureJson = JSON.stringify({
      schemaVersion: 1,
      generatedAt: 1,
      bookTitle: "测试参考书",
      totalChapters: 10,
      analyzedChapters: 5,
      goldenThree: {
        openingHookScore: 8,
        openingHookType: "suspense",
        goldenFingerIntroChapter: 2,
        firstConflictChapter: 1,
        firstPayoffChapter: 3,
        summary: "开篇立钩",
        takeaways: ["首章立局"],
      },
      worldviewGoldfinger: {
        worldviewFramework: "玄幻",
        powerSystemSummary: "境界",
        goldfingerMechanism: "推演",
        coreRules: [],
        escalationLadder: "递进",
      },
      chapterBeats: [],
      volumePacingNotes: "每卷递进",
      desensitizedTemplate: {
        antiPlagiarismNotice: "仅借结构节拍，禁借原作设定。",
        openingBeatPattern: ["首章开局抛压迫感危机"],
        chapterMicroBeatCycle: ["章末留转折悬念"],
        volumeArcTemplate: "起承转合",
        hookDistributionGuide: "悬念为主",
      },
    })
    fsReadFileMock.mockImplementation(async (filePath: string) => {
      const p = String(filePath).replace(/\\/g, "/")
      if (p.endsWith("/book-analysis/library.json")) return libraryJson
      if (p.endsWith("/book-analysis/ref-book-1/structure-profile.json")) return structureJson
      throw new Error(`ENOENT: ${p}`)
    })
    try {
      const { callbacks } = makeCallbacks()
      const out = await assembleContext(
        makeDeps(makeStreamChat("x")),
        makeInput(makeNovelConfig()),
        callbacks,
        undefined,
        undefined,
        "",
        async () => null,
      )
      expect(out.contextPrompt).toContain("【参考商业结构节拍模板（已脱敏，严禁借用任何原作设定）】")
      expect(out.contextPrompt).toContain("首章开局抛压迫感危机")
    } finally {
      resetFsToEnoent()
    }
  })
})
