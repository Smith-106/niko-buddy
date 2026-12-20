import { beforeEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import type { ContextPack } from "../context/context-engine"
import { DEFAULT_CHAPTER_LENGTH_SPEC } from "./deep-chapter-prompts"
import type {
  DeepChapterGenerationCallbacks,
  DeepChapterGenerationDeps,
  DeepChapterGenerationInput,
  DeepChapterGenerationResumeCheckpoint,
} from "./deep-chapter-types"
import type { Scene } from "./scene-breakdown"

const mocks = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(),
  listDirectory: vi.fn(async () => []),
  loadOutlineModel: vi.fn(),
  buildChapterPlan: vi.fn(async () => null),
  resolveStageOutputOverride: null as null | (() => Promise<{ hit: boolean; record?: { payload?: unknown } }>),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: mocks.readFile,
    listDirectory: mocks.listDirectory,
  }
})

vi.mock("../memory/community-summary", () => ({
  generateCommunitySummariesForChapter: vi.fn(async () => ""),
}))

vi.mock("../skills/novel-skill-hooks", () => ({
  runNovelSkillHooks: vi.fn(async () => ({ bag: { promptFragments: [] } })),
}))

vi.mock("../planning", () => ({
  buildChapterPlan: mocks.buildChapterPlan,
}))

vi.mock("../planning/outline-model-store", () => ({
  loadOutlineModel: mocks.loadOutlineModel,
}))

vi.mock("../skills/runtime-skill-resolver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../skills/runtime-skill-resolver")>()
  return {
    ...actual,
    resolveRuntimeSkillsForStage: vi.fn(async () => ({
      renderedText: "",
      skills: [],
      missingNames: [],
      truncatedNames: [],
      droppedNames: [],
      usedTokens: 0,
      budgetTokens: 2000,
    })),
  }
})

vi.mock("@/lib/user-memory/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/user-memory/session")>()
  return {
    ...actual,
    loadUserMemoryForProject: vi.fn(async () => ({ items: [] })),
  }
})

vi.mock("../pipeline/stage-output-journal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pipeline/stage-output-journal")>()
  return {
    ...actual,
    resolveStageOutput: (...args: Parameters<typeof actual.resolveStageOutput>) =>
      mocks.resolveStageOutputOverride
        ? mocks.resolveStageOutputOverride()
        : actual.resolveStageOutput(...args),
  }
})

import {
  assembleContext,
  formatSceneBreakdownForPrompt,
  generateTaskBrief,
  runSceneBreakdownStage,
} from "./deep-chapter-context-assembly"

const LLM: LlmConfig = {
  provider: "custom",
  apiKey: "k",
  model: "m",
  ollamaUrl: "",
  customEndpoint: "https://example.test/v1",
  maxContextSize: 120_000,
}

function makePack(overrides: Partial<ContextPack> = {}): ContextPack {
  return {
    task: "写第3章",
    chapterGoal: "目标",
    outline: "第3章大纲",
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
    canonRules: "",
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

function makeDeps(pack: ContextPack, briefOutput = "## 任务书\n- 目标：推进雨夜旧屋线索\n- 节拍：潜入→对峙→撤离"): DeepChapterGenerationDeps {
  return {
    buildContextPack: vi.fn(async () => pack),
    contextPackToPrompt: vi.fn(() => "ctx-prompt"),
    streamChat: vi.fn(async (_cfg, _msgs, cb) => {
      cb.onToken?.(briefOutput)
      cb.onDone?.(briefOutput)
    }),
  } as unknown as DeepChapterGenerationDeps
}

function makeInput(overrides: Partial<DeepChapterGenerationInput> = {}): DeepChapterGenerationInput {
  const novelConfig: NovelConfig = {
    ...DEFAULT_NOVEL_CONFIG,
    autoGenerateChapterTitle: false,
    sceneBreakdownEnabled: false,
  }
  return {
    projectPath: "/proj-dc",
    userRequest: "写第3章：雨夜旧屋",
    chapterNumber: 3,
    llmConfig: LLM,
    novelConfig,
    ...overrides,
  }
}

describe("deep-chapter-context-assembly branch coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.resolveStageOutputOverride = null
    mocks.readFile.mockRejectedValue(new Error("ENOENT"))
    mocks.loadOutlineModel.mockResolvedValue({ model: null, error: null })
    mocks.buildChapterPlan.mockResolvedValue(null)
  })

  it("formatSceneBreakdownForPrompt falls back to sceneId and omits empty optional scene fields", () => {
    const bareScene = {
      sceneId: "sc-01",
      sceneTitle: "",
      location: "",
      characters: [],
      goal: "",
      tension: "",
      beat: "",
    } as unknown as Scene
    const formatted = formatSceneBreakdownForPrompt({ scenes: [bareScene] })
    expect(formatted).toContain("### 场景 1：sc-01")
    expect(formatted).not.toContain("地点：")
    expect(formatted).not.toContain("出场角色：")
    expect(formatted).not.toContain("场景目标：")
    expect(formatted).not.toContain("冲突张力：")
    expect(formatted).not.toContain("叙事节拍：")
  })

  it("runSceneBreakdownStage parses scenes.pending.json with non-boolean/non-number meta and string partial_reason", async () => {
    mocks.readFile.mockResolvedValueOnce(
      JSON.stringify({
        scenes: [{ sceneId: "s1", sceneTitle: "雨夜", location: "", characters: [], goal: "", tension: "", beat: "" }],
        partial: "yes",
        partial_reason: "timeout_fallback",
        token_cost: "n/a",
        latency_ms: null,
      }),
    )
    const novelConfig: NovelConfig = { ...DEFAULT_NOVEL_CONFIG, sceneBreakdownEnabled: true }
    const resume = {
      stage: "after_scene_breakdown",
      chapterNumber: 3,
    } as unknown as DeepChapterGenerationResumeCheckpoint
    const res = await runSceneBreakdownStage(
      makeInput({ novelConfig }),
      novelConfig,
      resume,
      makePack(),
      {},
      undefined,
      vi.fn(),
    )
    expect(res?.partial).toBeUndefined()
    expect(res?.partialReason).toBe("timeout_fallback")
    expect(res?.tokenCost).toBeUndefined()
    expect(res?.latencyMs).toBeUndefined()
  })

  it("assembleContext records activeCraftPresetId inside runtimeDiagnostics", async () => {
    const pack = makePack()
    const novelConfig: NovelConfig = {
      ...DEFAULT_NOVEL_CONFIG,
      activeCraftPresetId: "craft-noir",
    }
    await assembleContext(
      makeDeps(pack),
      makeInput({ novelConfig }),
      {},
      undefined,
      undefined,
      "",
      async () => null,
    )
    expect(pack.runtimeDiagnostics?.activeCraftPresetId).toBe("craft-noir")
  })

  it("generateTaskBrief covers windowTokens=0, compressed cachePrefix rebuild, stageJournal default now/planBlueprint/empty payload, autoPlanningEnabled fallback, and outline literaryContract branches", async () => {
    const pack = makePack()
    const callbacks: DeepChapterGenerationCallbacks = {
      onThinking: vi.fn(),
      onCheckpoint: vi.fn(async () => {}),
    }

    // 1. maxContextSize=0 (windowTokens=0) + stageJournal 无 now + 有 planBlueprint + lookup.record.payload 为 undefined
    //    + autoPlanningEnabled=undefined (?? true) + loadOutlineModel 非 literaryContract 错误
    mocks.resolveStageOutputOverride = async () => ({ hit: true, record: { payload: undefined } })
    mocks.loadOutlineModel.mockResolvedValueOnce({ model: null, error: "disk io denied" })
    const ncUndefinedPlan = { ...DEFAULT_NOVEL_CONFIG } as Partial<NovelConfig>
    delete ncUndefinedPlan.autoPlanningEnabled

    const brief1 = await generateTaskBrief(
      makeInput({
        novelConfig: ncUndefinedPlan as NovelConfig,
        planBlueprint: "卷一第3章计划蓝图",
        stageJournal: {
          projectId: "p1",
          deps: {} as NonNullable<DeepChapterGenerationInput["stageJournal"]>["deps"],
        },
      }),
      { ...LLM, maxContextSize: 0 },
      makeDeps(pack),
      undefined,
      callbacks,
      "outline",
      "ctx",
      DEFAULT_CHAPTER_LENGTH_SPEC,
      undefined,
      pack,
      "initial-prefix",
    )
    expect(typeof brief1).toBe("string")
    expect(mocks.buildChapterPlan).toHaveBeenCalled()

    // 2. 超小 maxContextSize + 超长 contextPrompt 触发 outcome.contextCompressed = true (buildStableContextPrefix)
    //    + loadOutlineModel 有 model 但对应章无 literaryContract
    mocks.resolveStageOutputOverride = null
    mocks.loadOutlineModel.mockResolvedValueOnce({
      model: {
        schemaVersion: 1,
        volumes: [{ id: "v1", title: "卷一", chapters: [{ chapter: 3, title: "雨夜旧屋", summary: "潜入" }] }],
      },
      error: null,
    })
    const brief2 = await generateTaskBrief(
      makeInput({ novelConfig: { ...DEFAULT_NOVEL_CONFIG, autoPlanningEnabled: false } }),
      { ...LLM, maxContextSize: 2048 },
      makeDeps(pack),
      undefined,
      callbacks,
      "大纲前缀",
      "旧屋背景设定与长上下文。".repeat(1500),
      DEFAULT_CHAPTER_LENGTH_SPEC,
      undefined,
      pack,
      "old-cache-prefix",
    )
    expect(brief2.length).toBeGreaterThan(0)

    // 3. loadOutlineModel 返回合法 literaryContract 且 resumeCheckpoint 已达 after_draft -> 跳过二次 onCheckpoint
    const cpSpy = vi.fn(async () => {})
    mocks.loadOutlineModel.mockResolvedValueOnce({
      model: {
        schemaVersion: 1,
        volumes: [
          {
            id: "v1",
            title: "卷一",
            chapters: [
              {
                chapter: 3,
                title: "雨夜旧屋",
                literaryContract: {
                  conflict: "林默在雨夜旧屋遭黑衣刺客围堵，必须夺回半块断玉",
                  hook: "旧屋地窖暗门突然开启，传出失踪师兄的咳嗽声",
                },
              },
            ],
          },
        ],
      },
      error: null,
    })
    const resumeAfterDraft = {
      stage: "after_draft",
      chapterNumber: 3,
      taskBrief: "## 任务书\n- 目标：林默夜探旧屋\n- 节拍：潜入→夺玉→遇暗门",
      draft: "已生成的正文",
    } as unknown as DeepChapterGenerationResumeCheckpoint

    const brief3 = await generateTaskBrief(
      makeInput({ novelConfig: { ...DEFAULT_NOVEL_CONFIG, autoPlanningEnabled: false } }),
      LLM,
      makeDeps(pack),
      undefined,
      { onCheckpoint: cpSpy, onThinking: vi.fn() },
      "大纲",
      "上下文",
      DEFAULT_CHAPTER_LENGTH_SPEC,
      resumeAfterDraft,
      pack,
      undefined,
    )
    expect(brief3).toContain("林默在雨夜旧屋")
    expect(cpSpy).not.toHaveBeenCalled()
  })
})
