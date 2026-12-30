import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// RV-001：标题生成走的是 chapter-title-generator 里的真实 streamChat（不经 deps 注入）。
// 要测「标题路径真的被调到 / 失败降级」，只能在模块边界上接管：
// 默认直通真实实现（其余 160 个用例零影响），用例需要时才装假实现。
const titleGeneratorStub = vi.hoisted(() => ({
  impl: undefined as
    | undefined
    | ((content: string, chapterNumber: number, cfg?: LlmConfig, signal?: AbortSignal, traceRunId?: string) => Promise<string>),
  calls: 0,
}))

vi.mock("./chapter-title-generator", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chapter-title-generator")>()
  return {
    ...actual,
    generateChapterTitle: async (
      content: string,
      chapterNumber: number,
      cfg: LlmConfig,
      signal?: AbortSignal,
      traceRunId?: string,
    ) => {
      titleGeneratorStub.calls += 1
      if (titleGeneratorStub.impl) return titleGeneratorStub.impl(content, chapterNumber, cfg, signal, traceRunId)
      return traceRunId
        ? actual.generateChapterTitle(content, chapterNumber, cfg, signal, traceRunId)
        : actual.generateChapterTitle(content, chapterNumber, cfg, signal)
    },
  }
})


// C1 真接线 (ISS-20260719-002) 后 runFullReviewWithSixDim 无条件真实执行
// runContinuityMechanicalPreflight；node 测试环境无 tauri invoke，loader 的
// readFile 抛 ReferenceError(window is not defined)，loadCharacterStates 对非-ENOENT
// 错误 rethrow → preflight degraded 产出多余 engine_error 日志，破坏 ARCH-001
// 非阻断测试“仅 1 次 error 调用”断言。mock readFile 抛 ENOENT（模拟首运行空项目）
// 让 4 个 loader 走正常降级返空 store，preflight 静默返回空 findings。
const fsReadFileMock = vi.hoisted(() => vi.fn<(path: string) => Promise<string>>(async () => {
  const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
  err.code = "ENOENT"
  throw err
}))
const fsListMock = vi.hoisted(() => vi.fn<() => Promise<unknown[]>>(async () => []))
vi.mock("@/commands/fs", async () => {
  const actual = await vi.importActual<typeof import("@/commands/fs")>("@/commands/fs")
  return {
    ...actual,
    readFile: fsReadFileMock,
    listDirectory: fsListMock,
  }
})

// ─────────────────────────────────────────────────────────────────────────
// 覆盖率 100% 攻坚补充 mock：LLM 直连 / 动态导入模块默认降级为空实现（行为
// 与真实模块在 ENOENT 空项目下一致），具体用例再用 vi.mocked(...) 覆写单次行为。
// 全部经 importActual 保留其余 export，避免破坏依赖同一模块的其它调用点。
// ─────────────────────────────────────────────────────────────────────────
// avoid-ai-patterns 默认直通真实实现；单测按需让 analyze 抛错，
// 覆盖深章终稿后外层 catch（审计整体跳过仍不阻断返回）。
const avoidAiStub = vi.hoisted(() => ({ throwOnAnalyze: false, resultOverride: null as null | unknown }))
vi.mock("../de-ai/avoid-ai-patterns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../de-ai/avoid-ai-patterns")>()
  return {
    ...actual,
    analyzeAvoidAiPatterns: (...a: never[]) => {
      if (avoidAiStub.throwOnAnalyze) throw new Error("avoid-ai boom")
      if (avoidAiStub.resultOverride !== null) return avoidAiStub.resultOverride
      return (actual.analyzeAvoidAiPatterns as (...a: never[]) => unknown)(...a)
    },
  }
})

// novel-session-status 默认行为与 ENOENT 空项目一致：load → null（跳过持久化分支），
// save 仅在用例显式给出 status 时才被调用到；updateNovelSessionStatus 默认透传 load→mutator→save。
const sessionStatusMocks = vi.hoisted(() => {
  const loadNovelSessionStatus = vi.fn<
    (projectPath: string) => Promise<import("../novel-session-status").NovelSessionStatus | null>
  >(async () => null)
  const saveNovelSessionStatus = vi.fn<
    (projectPath: string, status: import("../novel-session-status").NovelSessionStatus) => Promise<void>
  >(async () => {})
  const defaultUpdateImpl = async (
    projectPath: string,
    mutator: import("../novel-session-status").NovelSessionStatusMutator,
  ): Promise<import("../novel-session-status").NovelSessionStatus | null> => {
    const cur = await loadNovelSessionStatus(projectPath)
    const next = await mutator(cur)
    if (next) await saveNovelSessionStatus(projectPath, next)
    return next
  }
  const updateNovelSessionStatus = vi.fn<
    (
      projectPath: string,
      mutator: import("../novel-session-status").NovelSessionStatusMutator,
    ) => Promise<import("../novel-session-status").NovelSessionStatus | null>
  >(defaultUpdateImpl)
  return {
    loadNovelSessionStatus,
    saveNovelSessionStatus,
    updateNovelSessionStatus,
    defaultUpdateImpl,
  }
})
vi.mock("../novel-session-status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../novel-session-status")>()
  return {
    ...actual,
    loadNovelSessionStatus: (...a: [projectPath: string]) => sessionStatusMocks.loadNovelSessionStatus(...a),
    saveNovelSessionStatus: (
      ...a: [projectPath: string, status: import("../novel-session-status").NovelSessionStatus]
    ) => sessionStatusMocks.saveNovelSessionStatus(...a),
    updateNovelSessionStatus: (
      ...a: [projectPath: string, mutator: import("../novel-session-status").NovelSessionStatusMutator]
    ) => sessionStatusMocks.updateNovelSessionStatus(...a),
  }
})

vi.mock("./scene-breakdown", async () => {
  const actual = await vi.importActual<typeof import("./scene-breakdown")>("./scene-breakdown")
  return {
    ...actual,
    runSceneBreakdown: vi.fn(async () => ({ scenes: [] })),
    persistSceneBreakdownDraft: vi.fn(async () => {}),
  }
})
vi.mock("./previous-chapters-analysis", async () => {
  const actual = await vi.importActual<typeof import("./previous-chapters-analysis")>("./previous-chapters-analysis")
  return { ...actual, analyzePreviousChapters: vi.fn(async () => "") }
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
vi.mock("../planning/outline-thrill-checkpoints", async () => {
  const actual = await vi.importActual<typeof import("../planning/outline-thrill-checkpoints")>("../planning/outline-thrill-checkpoints")
  return {
    ...actual,
    runOutlineThrillSoftGate: vi.fn((outlineText: string, chapter?: number) =>
      actual.runOutlineThrillSoftGate(outlineText, chapter),
    ),
  }
})
vi.mock("../review/deterministic-continuity-engine", async () => {
  const actual = await vi.importActual<typeof import("../review/deterministic-continuity-engine")>("../review/deterministic-continuity-engine")
  return {
    ...actual,
    checkContinuity: vi.fn((store: unknown, config: unknown, overrideStore?: unknown) =>
      (actual.checkContinuity as (...a: unknown[]) => unknown)(store, config, overrideStore),
    ),
  }
})
vi.mock("../review/continuity-overrides-store", async () => {
  const actual = await vi.importActual<typeof import("../review/continuity-overrides-store")>("../review/continuity-overrides-store")
  return {
    ...actual,
    loadContinuityOverrides: vi.fn(async () => ({ overrides: [], lastUpdated: "" })),
  }
})

vi.mock("@/lib/llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-client")>()
  return {
    ...actual,
    flushMetrics: vi.fn(actual.flushMetrics),
    flushContinuityMetrics: vi.fn(actual.flushContinuityMetrics),
    streamChat: vi.fn(actual.streamChat),
    streamChatWithFailover: vi.fn(actual.streamChatWithFailover),
  }
})

import type { LlmConfig, NovelConfig } from "@/stores/wiki-store"
import { useWikiStore, DEFAULT_NOVEL_CONFIG } from "@/stores/wiki-store"
import { flushContinuityMetrics, flushMetrics, getMetricsTraceId, setMetricsTraceId, streamChat, streamChatWithFailover, type ChatMessage, type StreamCallbacks } from "@/lib/llm-client"
import { getLogTraceId, setLogTraceId } from "@/lib/utils"
import { buildLlmRequestCacheTrace } from "@/lib/llm-request-trace"
import type { ContextPack } from "../context/context-engine"
import type { NovelReviewResult } from "../review/review-adapter"
import { ReviewParseError } from "../review/review-adapter"
import type { DimensionReviewResult, SixReviewDimensionKey } from "../review/dimension-review-adapter"
import {
  runDeepChapterGeneration,
  runFullReviewWithSixDim,
  collectLiteraryPolishIssues,
  resolveStructurePlanForResidual,
  evaluateResidualPolicyForInput,
  buildDecisionGates,
  collectRepairIssues,
  stageShortLabelForDisplay,
  DEFAULT_DEEP_CHAPTER_DEPS,
  type DeepChapterGenerationDeps,
  type DeepChapterGenerationResumeCheckpoint,
  type DeepChapterGenerationInput,
  type DeepChapterDecisionGates,
  applyCachePrefix,
  applyChapterContractCheck,
} from "./deep-chapter-generation"
import { decideDraftAdoptionGate } from "./deep-chapter-decision-gates"
import { buildChapterContractSection } from "./deep-chapter-task-brief"
import { createWatchdog, pollWatchdog } from "../kernel/watchdog"
import { createDefaultStructureThrilPacingPlan } from "./chapter-structure-plan"
import { RESIDUAL_OVERALL_MEDIAN_THRESHOLD } from "./residual-rewrite-policy"
import {
  runSceneBreakdown,
  persistSceneBreakdownDraft,
  type SceneBreakdownResult,
} from "./scene-breakdown"
import { analyzePreviousChapters } from "./previous-chapters-analysis"
import { generateCommunitySummariesForChapter } from "../memory/community-summary"
import { runNovelSkillHooks } from "../skills/novel-skill-hooks"
import { createDefaultWorkflowConfig } from "../control-plane/workflow-config-store"
import { runOutlineThrillSoftGate } from "../planning/outline-thrill-checkpoints"
import { checkContinuity } from "../review/deterministic-continuity-engine"
import { loadContinuityOverrides } from "../review/continuity-overrides-store"
import {
  buildDeepChapterBriefPrompt,
  buildDeepChapterDraftPrompt,
  buildDeepChapterFinalPolishPrompt,
  buildDeepChapterRevisionPrompt,
  DEEP_CHAPTER_DRAFT_MAX_CHARS,
  DEEP_CHAPTER_MIN_CHARS,
} from "./deep-chapter-prompts"

const llmConfig = {
  provider: "custom",
  apiKey: "test-key",
  model: "test-model",
  ollamaUrl: "",
  customEndpoint: "https://example.test/v1",
  maxContextSize: 120000,
  reasoning: { mode: "high" },
} satisfies LlmConfig

// ISS-20260709-042: novelConfig now injected via DeepChapterGenerationInput
// (no longer read from useWikiStore inside the generator).
// RV-001：本基线显式关掉自动标题——这些用例锁的是「正文逐字节」与阶段调用顺序，
// 开关开着会多一次标题 LLM 调用并在正文前加 H1（标题路径另有用例覆盖）。
const novelConfig = { ...DEFAULT_NOVEL_CONFIG, autoGenerateChapterTitle: false } satisfies NovelConfig

const contextPack: ContextPack = {
  task: "生成第3章",
  chapterGoal: "第3章目标：主角进入雨夜旧屋，发现第一条线索。",
  outline: "第3章：雨夜旧屋，发现线索，结尾留下危险钩子。",
  recentSummaries: ["第1章：主角收到匿名信。", "第2章：主角抵达旧城区。"],
  previousChapterEnding: "门缝里传来金属拖拽声。",
  characterStates: "主角谨慎，但急于确认真相。",
  soulDoc: "",
  characterAuras: "",
  cognitionStates: "主角不知道旧屋主人真实身份。",
  foreshadowingStates: "匿名信、锈钥匙尚未回收。",
  timeline: "雨夜，当晚十点。",
  relatedSettings: "旧屋位于停电后的城区边缘。",
  canonRules: "主角不能凭空知道旧屋主人身份。",
  writingStyle: "悬疑、克制、画面感强。",
  searchResults: "旧屋相关记忆片段。",
  graphSearchResults: "匿名信 -> 旧屋 -> 锈钥匙。",
  mustDo: "承接上一章门缝声，推进锈钥匙线索。",
  mustAvoid: "不要提前揭露旧屋主人身份。",
  nextChapterAdvice: "结尾引出屋内第二个人影。",
  revisionDirectives: "",
  // Wave 5 (v2.5.0): 上下文用量快照（装配自 buildContextPack 的 additive 字段）
  contextUsage: {
    memoryChars: 80,
    retrievalChars: 5120,
    graphChars: 2048,
    bodyChars: 51200,
    otherChars: 25600,
    maxCtx: 100000,
  },
}

function chapterText(prefix: string, count = 3000): string {
  const scenes = [
    "雨水沿着瓦檐落下，旧屋里的灯影忽明忽暗，主角先确认门缝后的动静。",
    "他没有急着开口，而是把锈钥匙压在掌心，听见墙后传来短促的摩擦声。",
    "小晴醒来时仍有些发冷，她的回答补上了上一章留下的疑点，却也带出新的矛盾。",
    "两人沿着走廊往里走，地板下的空响让他们意识到这间屋子被人提前动过手脚。",
    "主角试探着推开柜门，里面没有想象中的尸体，只有一封被雨气浸软的旧信。",
    "信纸上的字迹和匿名信相互呼应，但关键名字被刻意刮掉，线索所以变得更危险。",
    "屋外的脚步声突然停住，像有人贴着门听他们说话，空气一下子绷紧。",
    "主角把小晴挡到身后，打定主意先带走信纸，却在箱底摸到第二把完全陌生的钥匙。",
  ]
  let text = prefix
  let index = 0
  while (text.length < count) {
    text += `${scenes[index % scenes.length]}第${index + 1}个细节把人物选择继续往前推。`
    index += 1
  }
  return text.slice(0, count)
}

// 写作阶段现在可能把 user 消息内容拆成带 cache_control 的文本块（见 applyCachePrefix）；
// provider 侧会把纯文本块拼回字符串，这里在测试桩里也照做，保持按关键字匹配阶段的逻辑。
function messagesPromptText(messages: ChatMessage[]): string {
  return messages
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
    )
    .join("\n")
}

function createDeps(reviewResults: NovelReviewResult[] | NovelReviewResult[][] = []): DeepChapterGenerationDeps {
  const responses = [
    "写作任务书内容",
    chapterText("初稿正文内容"),
    chapterText("返修正文内容"),
    chapterText("最终去AI味正文"),
  ]
  const reviewSequence = Array.isArray(reviewResults[0])
    ? reviewResults as NovelReviewResult[][]
    : [reviewResults as NovelReviewResult[], []]
  let reviewCallIndex = 0
  return {
    buildContextPack: vi.fn(async () => contextPack),
    contextPackToPrompt: vi.fn(() => "上下文包内容"),
    reviewChapter: vi.fn(async () => reviewSequence[Math.min(reviewCallIndex++, reviewSequence.length - 1)] ?? []),
    streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      const prompt = messagesPromptText(messages)
      const content = prompt.includes("简单审查") || prompt.includes("去AI味")
        ? responses[3]
        : prompt.includes("返修")
          ? responses[2]
          : prompt.includes("正文")
            ? responses[1]
            : responses[0]
      callbacks.onToken(content)
      callbacks.onDone()
    }),
  }
}

describe("runDeepChapterGeneration", () => {
  it("keeps the word-count target in planning and draft prompts without forcing later review stages", () => {
    const reviewResults: NovelReviewResult[] = [{
      severity: "error",
      type: "plot",
      message: "测试问题",
      evidence: "",
      relatedMemory: "",
      suggestion: "",
    }]

    const planningPrompt = buildDeepChapterBriefPrompt("", "上下文包内容", "生成第3章", 3)
    const draftPrompt = buildDeepChapterDraftPrompt("", "上下文包内容", "写作任务书内容", "生成第3章", 3)
    const revisionPrompt = buildDeepChapterRevisionPrompt("", "上下文包内容", "写作任务书内容", "初稿正文内容", reviewResults, "生成第3章", 3)
    const finalPolishPrompt = buildDeepChapterFinalPolishPrompt("", "上下文包内容", "写作任务书内容", "返修正文内容", "生成第3章", 3)

    for (const prompt of [planningPrompt, draftPrompt]) {
      expect(prompt).toContain(`低于 ${DEEP_CHAPTER_MIN_CHARS} 字`)
      expect(prompt).toContain("目标参考约 3000 字")
      expect(prompt).not.toContain("2200-3200 字")
      expect(prompt).not.toContain("阶段4优化")
    }
    expect(draftPrompt).toContain(`参考上沿 ${DEEP_CHAPTER_DRAFT_MAX_CHARS} 字，仅为推荐参考值而非硬性上限`)
    for (const prompt of [revisionPrompt, finalPolishPrompt]) {
      expect(prompt).not.toContain(`低于 ${DEEP_CHAPTER_MIN_CHARS} 字`)
      expect(prompt).not.toContain("目标参考约 3000 字")
      expect(prompt).not.toContain("全文安全上限")
      expect(prompt).not.toContain("2200-3200 字")
    }
    expect(finalPolishPrompt).toContain("中文小说去 AI 味补充规则")
    expect(finalPolishPrompt).toContain("角色声线")
    expect(finalPolishPrompt).toContain("不要按非虚构文章规则硬删副词")
  })

  it("publishes stage results into thinking and returns the final simple review result when review passes", async () => {
    const deps = createDeps()
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(result.finalContent).toContain("最终去AI味正文")
    expect(result.revised).toBe(false)
    expect(thinking.join("\n")).toContain("阶段1：上下文分析")
    expect(thinking.join("\n")).toContain("阶段2：写作任务书")
    expect(thinking.join("\n")).toContain("阶段3：正文初稿")
    expect(thinking.join("\n")).toContain("阶段4：AI审稿")
    expect(thinking.join("\n")).toContain("阶段6：简单审查与去AI味")
    expect(thinking.join("\n")).toContain("未发现阻断问题")
  })

  it("54 ②: format-normalizer 机械层接线——草稿中 AI 腔词被替换且 onThinking 提示", async () => {
    const deps = createDeps()
    const thinking: string[] = []
    // 模拟 LLM 输出含 AI 腔词 (因此/决定), 规范化后应被替换
    const aiFlavoredDraft = chapterText("纠偏后正文", 3000).replace("所以变得更危险", "因此变得更危险").replace("打定主意先带走", "决定先带走")
    vi.mocked(deps.streamChat).mockImplementation(async (_config, messages, callbacks) => {
      const prompt = messagesPromptText(messages)
      if (prompt.includes("正文初稿")) {
        callbacks.onToken(aiFlavoredDraft)
      } else if (prompt.includes("去AI味")) {
        // 终验（GLM P2）：旧分支名「最终去AI味」永不命中（真实提示词为
        // 「最终质检与去AI味助手」/「待最终简单审查与去AI味正文」）→ 断言空转。
        // 修正为真实串，断言目标改为 draftContent（规范化层输出；final 是 LLM
        // 去 AI 输出，不再过机械层）。
        callbacks.onToken(chapterText("最终质检后的正文", 3000))
      } else {
        callbacks.onToken("可执行任务书内容")
      }
      callbacks.onDone()
    })
    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )
    expect(thinking.join("\n")).toContain("阶段3.5：机械层规范化")
    expect(thinking.join("\n")).toContain("替换")
    // 规范化后的草稿不含 AI 腔词（draftContent = formatNormalize 输出，真实断言目标）
    expect(result.draftContent).not.toContain("因此变得更危险")
    expect(result.draftContent).not.toContain("决定先带走")
  })

  it("injects the enabled writing style into the stage 3 draft prompt", async () => {
    const capturedPrompts: string[] = []
    const enabledStyleContext = "目标文风来源：《长夜书》\n风格硬约束：冷峻克制、短句推进、少解释"
    const deps = createDeps()
    vi.mocked(deps.contextPackToPrompt).mockImplementation((pack) => {
      expect(pack.writingStyle).toContain("悬疑")
      return enabledStyleContext
    })
    vi.mocked(deps.streamChat).mockImplementation(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      const prompt = messagesPromptText(messages)
      capturedPrompts.push(prompt)
      const content = prompt.includes("简单审查") || prompt.includes("去AI味")
        ? chapterText("最终文风正文", 3000)
        : prompt.includes("返修")
          ? chapterText("返修文风正文", 3000)
          : prompt.includes("正文")
            ? chapterText("初稿文风正文", 3000)
            : "写作任务书内容"
      callbacks.onToken(content)
      callbacks.onDone()
    })

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第三章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
    )

    expect(capturedPrompts[1]).toContain("目标文风来源：《长夜书》")
    expect(capturedPrompts[1]).toContain("冷峻克制")
  })

  it("shows a visible golden-three hint in thinking when generating the first chapter", async () => {
    const deps = createDeps()
    const thinking: string[] = []

    await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "给我生成第1章内容",
        chapterNumber: 1,
        llmConfig,

        novelConfig,
        goldenThreeChapter: {
          enabled: true,
          targetChapter: 1,
          outputMode: "first_chapter_with_directions",
          requestedFirstThree: false,
        },
      },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(thinking.join("\n")).toContain("黄金三章：已启用")
    expect(thinking.join("\n")).toContain("当前按黄金三章规则生成第1章正文")
  })

  it("uses safe defaults when a context pack is missing optional array fields", async () => {
    const deps = createDeps()
    vi.mocked(deps.buildContextPack).mockResolvedValueOnce({
      ...contextPack,
      recentSummaries: undefined as unknown as string[],
      chapterGoal: undefined as unknown as string,
      characterStates: undefined as unknown as string,
    })
    const thinking: string[] = []

    await expect(runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )).resolves.toMatchObject({ finalContent: expect.any(String), partial: false, partialReason: null, contextUsage: expect.objectContaining({ memoryChars: 80, maxCtx: 100000 }) })

    expect(thinking.join("\n")).toContain("近期剧情")
  })

  it("falls back to an empty context pack when context building throws", async () => {
    const deps = createDeps()
    vi.mocked(deps.buildContextPack).mockRejectedValueOnce(new Error("context failed"))
    const thinking: string[] = []

    await expect(runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "???3?", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )).resolves.toMatchObject({ finalContent: expect.any(String) })

    expect(thinking.length).toBeGreaterThan(0)
  })

  it("revises once when review returns blocking errors", async () => {
    const deps = createDeps([
      {
        severity: "error",
        type: "plot",
        message: "没有承接上一章门缝声。",
        evidence: "初稿正文内容",
        relatedMemory: "上一章结尾",
        suggestion: "补上门缝声的承接。",
      },
    ])
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(result.finalContent).toContain("最终去AI味正文")
    expect(result.revised).toBe(true)
    expect(deps.streamChat).toHaveBeenCalledTimes(4)
    expect(thinking.join("\n")).toContain("阶段5：自动返修")
    expect(thinking.join("\n")).toContain("阶段6：简单审查与去AI味")
    expect(thinking.join("\n")).toContain("没有承接上一章门缝声")
  })

  it("rewrites meta task briefs and meta drafts before review", async () => {
    const prompts: string[] = []
    const repairedTaskBrief = "可执行任务书内容：主角必须当场进入屋内，暂定屋主已失踪，线索来自门后异响。"
    const repairedDraft = chapterText("纠偏后正文", 3000)
    const finalPolished = chapterText("最终去AI味正文", 3000)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        prompts.push(prompt)
        if (prompt.includes("不可执行任务书")) {
          callbacks.onToken(repairedTaskBrief)
        } else if (prompt.includes("错误草稿（仅用于识别错误模式")) {
          callbacks.onToken(repairedDraft)
        } else if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(finalPolished)
        } else if (prompt.includes("章节正文")) {
          callbacks.onToken("[N]\n你给我那五句话，我就继续写正文。本轮只给任务书，不写正文。")
        } else {
          callbacks.onToken("请先补充五句话，本轮只给任务书，不写正文。")
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
    )

    expect(result.taskBrief).toBe(repairedTaskBrief)
    expect(result.draftContent).toBe(repairedDraft)
    expect(result.finalContent).toBe(finalPolished)
    expect(deps.reviewChapter).toHaveBeenCalledWith("E:/Novel", repairedDraft, 3, expect.objectContaining({}))
    expect(prompts.some((prompt) => prompt.includes("不可执行任务书"))).toBe(true)
    expect(prompts.some((prompt) => prompt.includes("错误草稿（仅用于识别错误模式"))).toBe(true)
    expect(prompts.some((prompt) => prompt.includes("[TASK_BRIEF_MARKER]") && prompt.includes("不可执行任务书"))).toBe(true)
    expect(prompts.some((prompt) => prompt.includes("[DRAFT_STAGE_MARKER]") && prompt.includes("错误草稿（仅用于识别错误模式"))).toBe(true)
  })

  it("rewrites task briefs that drift into chapter prose before drafting", async () => {
    const prompts: string[] = []
    const draftLikeTaskBrief = [
      "[N]",
      "",
      "# 第7章 旧门之后",
      "",
      "廊灯没点，他靠着门框，把第二枚钥匙凑到窗缝漏进来的那点雨光里。",
      "",
      "“这把，不是这屋的。”他说。",
      "",
      "小青没接话，呼吸却顿了一拍。",
    ].join("\n")
    const repairedTaskBrief = [
      "本章必须完成：确认第二枚钥匙不属于旧屋，并逼出小青对钥匙来源的首次承认。",
      "禁止违背：主角仍不知道幕后真相；不能新增超出既有设定的第三方目击者。",
      "角色状态：主角保持审慎逼问；小青在回避与承认之间摇摆。",
      "伏笔推进：把“西院库房”升级成下一章明确调查目标。",
      "结尾钩子：以两人转向西院库房作为章节收束。",
    ].join("\n")
    const repairedDraft = chapterText("修正后正文", 3000)
    const finalPolished = chapterText("最终正文", 3000)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        prompts.push(prompt)
        if (prompt.includes("不可直接执行")) {
          callbacks.onToken(repairedTaskBrief)
        } else if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(finalPolished)
        } else if (prompt.includes("章节正文")) {
          callbacks.onToken(repairedDraft)
        } else {
          callbacks.onToken(draftLikeTaskBrief)
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第7章正文", chapterNumber: 7, llmConfig, novelConfig },
      {},
      deps,
    )

    expect(result.taskBrief).toBe(repairedTaskBrief)
    expect(result.draftContent).toBe(repairedDraft)
    expect(result.finalContent).toBe(finalPolished)
    expect(prompts.some((prompt) => prompt.includes("[TASK_BRIEF_MARKER]") && prompt.includes("不可直接执行"))).toBe(true)
  })

  it("skips extra task-brief repair calls when the generated brief is already a long chapterized spec", async () => {
    const prompts: string[] = []
    const longChapterizedTaskBrief = [
      "# 第7章 雨门之后",
      "",
      "## 一、本章定位",
      "本章承接上一章门缝异响后的追查动作，主角必须带着旧信与第二把钥匙继续推进，同时让外部窥听者的压力持续贴身。".repeat(10),
      "",
      "## 二、本章必须完成",
      "1. 穿过停电后的旧城区边缘，确认旧屋内外都有人抢先动过。".repeat(8),
      "2. 让主角与小青围绕送钥匙的人发生第一次正面争执。".repeat(8),
      "3. 让结尾明确指向下一章的门内第二人影。".repeat(8),
      "",
      "## 三、禁止违背",
      "不得提前揭露旧屋主人的真实身份，不得把匿名信解释成已经证实的真相。".repeat(8),
      "",
      "## 四、角色状态",
      "主角谨慎但急于确认真相；小青处于回避与松动之间；跟踪者始终没有离开。".repeat(8),
      "",
      "## 五、伏笔推进",
      "匿名信、锈钥匙、门后第二人影这三条线索必须同时被推进，但不能一次性揭晓。".repeat(8),
      "",
      "## 六、结尾钩子",
      "以屋内第二个人影的短暂显形结束，让下一章能直接承接。".repeat(8),
    ].join("\n")
    const repairedDraft = chapterText("direct fallback draft", 3000)
    const finalPolished = chapterText("direct fallback final", 3000)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        prompts.push(prompt)
        if (prompt.includes("不可执行任务书：")) {
          throw new Error("unexpected task-brief repair call")
        }
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(finalPolished)
        } else if (prompt.includes("[DRAFT_STAGE_MARKER]")) {
          callbacks.onToken(repairedDraft)
        } else {
          callbacks.onToken(longChapterizedTaskBrief)
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第7章正文", chapterNumber: 7, llmConfig, novelConfig },
      {},
      deps,
    )

    expect(result.taskBrief).toContain(`本章必须完成：${contextPack.mustDo}`)
    expect(result.taskBrief).toContain(`禁止违背：${contextPack.mustAvoid}`)
    expect(result.taskBrief).toContain(`角色状态：${contextPack.characterStates}`)
    expect(result.taskBrief).toContain(`伏笔推进：${contextPack.foreshadowingStates}`)
    expect(result.taskBrief).toContain(`结尾钩子：${contextPack.nextChapterAdvice}`)
    expect(result.taskBrief).not.toContain("# 第7章")
    expect(result.draftContent).toBe(repairedDraft)
    expect(result.finalContent).toBe(finalPolished)
    expect(prompts.some((prompt) => prompt.includes("不可执行任务书："))).toBe(false)
  })

  it("uses local fallback for a resumed after_task_brief checkpoint when the saved taskBrief is actually prose", async () => {
    const prompts: string[] = []
    const invalidCheckpointBrief = [
      "[N]",
      "",
      "# 第7章 旧门之后",
      "",
      "廊灯没点，他靠着门框，把第二枚钥匙凑到窗缝漏进来的那点雨光里。",
      "",
      "“这把，不是这屋的。”他说。",
    ].join("\n")
    const repairedTaskBrief = [
      "本章必须完成：确认第二枚钥匙与旧屋无关，并逼出小青给出“西院库房”这一新线索。",
      "禁止违背：主角仍不能直接知道幕后身份；不得引入不存在的见证人。",
      "角色状态：主角继续追问；小青从回避转向有限承认。",
      "伏笔推进：将第二枚钥匙和西院库房绑定为下一章调查入口。",
      "结尾钩子：以两人转向西院库房作为收束。",
    ].join("\n")
    const repairedDraft = chapterText("恢复后正文", 3000)
    const finalPolished = chapterText("恢复后最终正文", 3000)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        prompts.push(prompt)
        if (prompt.includes("不可直接执行")) {
          callbacks.onToken(repairedTaskBrief)
        } else if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(finalPolished)
        } else {
          callbacks.onToken(repairedDraft)
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "生成第7章正文",
        chapterNumber: 7,
        llmConfig,

        novelConfig,
        resumeCheckpoint: {
          version: 1,
          originalRequest: "生成第7章正文",
          chapterNumber: 7,
          stage: "after_task_brief",
          taskBrief: invalidCheckpointBrief,
        },
      },
      {},
      deps,
    )

    expect(result.taskBrief).not.toBe(repairedTaskBrief)
    expect(result.taskBrief).toContain(`本章必须完成：${contextPack.mustDo}`)
    expect(result.taskBrief).toContain(`禁止违背：${contextPack.mustAvoid}`)
    expect(result.draftContent).toBe(repairedDraft)
    expect(result.finalContent).toBe(finalPolished)
    expect(prompts.some((prompt) => prompt.includes("[TASK_BRIEF_MARKER]"))).toBe(false)
    const draftPrompt = prompts.find((prompt) => prompt.includes("[DRAFT_STAGE_MARKER]"))
    expect(draftPrompt).toContain(`本章必须完成：${contextPack.mustDo}`)
    expect(draftPrompt).not.toContain(invalidCheckpointBrief)
  })

  it("falls back to a deterministic structured task brief when fresh repair attempts still return prose", async () => {
    const prompts: string[] = []
    const stillInvalidTaskBrief = [
      "[N]",
      "",
      "# 第7章 旧门之后",
      "",
      "雨势没减，廊下灯笼被风吹得摇了半圈，他借着那点晃动的光，把第二枚钥匙凑近眉心。",
      "",
      "“这把，不是这屋的。”他说。",
      "",
      "小青没接话，呼吸却顿了一拍。",
    ].join("\n")
    const repairedDraft = chapterText("fallback 后正文", 3000)
    const finalPolished = chapterText("fallback 后最终正文", 3000)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        prompts.push(prompt)
        if (prompt.includes("不可直接执行")) {
          callbacks.onToken(stillInvalidTaskBrief)
        } else if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(finalPolished)
        } else if (prompt.includes("章节正文")) {
          callbacks.onToken(repairedDraft)
        } else {
          callbacks.onToken(stillInvalidTaskBrief)
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "生成第7章正文",
        chapterNumber: 7,
        llmConfig,

        novelConfig,
      },
      {},
      deps,
    )

    expect(result.taskBrief).toContain(`本章必须完成：${contextPack.mustDo}`)
    expect(result.taskBrief).toContain(`禁止违背：${contextPack.mustAvoid}`)
    expect(result.taskBrief).toContain(`角色状态：${contextPack.characterStates}`)
    expect(result.taskBrief).toContain(`伏笔推进：${contextPack.foreshadowingStates}`)
    expect(result.taskBrief).toContain(`结尾钩子：${contextPack.nextChapterAdvice}`)
    expect(result.taskBrief).toContain(`暂定设定：${contextPack.relatedSettings}`)
    expect(result.taskBrief).toContain("长度要求：目标约 3000 字；低于 2200 字视为未完成。")
    expect(result.taskBrief).toContain("原始请求对齐：生成第7章正文")
    expect(result.draftContent).toBe(repairedDraft)
    expect(result.finalContent).toBe(finalPolished)
    expect(prompts.filter((prompt) => prompt.includes("不可直接执行")).length).toBe(2)
    const draftPrompt = prompts.find((prompt) => prompt.includes("[DRAFT_STAGE_MARKER]"))
    expect(draftPrompt).toContain(`本章必须完成：${contextPack.mustDo}`)
    expect(draftPrompt).not.toContain(stillInvalidTaskBrief)
  })

  it("sanitizes fallback task brief so resumed checkpoints do not persist structured-memory dumps", async () => {
    const prompts: string[] = []
    const stillInvalidTaskBrief = [
      "[N]",
      "",
      "# 第7章 旧门之后",
      "",
      "雨势没减，廊下灯笼被风吹得摇了半圈，他借着那点晃动的光，把第二枚钥匙凑近眉心。",
      "",
      "“这把，不是这屋的。”他说。",
      "",
      "小青没接话，呼吸却顿了一拍。",
    ].join("\n")
    const noisyContextPack: ContextPack = {
      ...contextPack,
      characterStates: [
        "--- type: structured-memory",
        'memory_type: character-states',
        'snapshot_id: "chapter-5-r2"',
        'sources: ["005.snapshot.json"]',
        "# 人物状态记忆",
        "### 主角",
        "- 当前状态：主角对第二把钥匙的来源起疑，但还没有越界知道幕后人身份。",
        "### 小青",
        "- 当前状态：小青读到旧信警告后明显迟疑，开始暴露与旧屋过去的关系。",
      ].join("\n"),
      foreshadowingStates: [
        "--- type: entity",
        'title: "Second Key"',
        "# Second Key",
        "- 新增伏笔：旧信警告“不要相信送钥匙的人”。",
        "- 推进伏笔：第二把钥匙的陌生齿纹与更冷分量。",
      ].join("\n"),
      relatedSettings: [
        "--- type: entity",
        'title: "Old House"',
        'snapshot_id: "chapter-5-r2"',
        "sources: [\"005.snapshot.json\", \"004.snapshot.json\"]",
        "# Old House",
        "- 旧屋位于停电后的城区边缘，西院库房和走廊都能作为下一步调查入口。",
      ].join("\n"),
      searchResults: [
        "--- type: chapter",
        "chapter_number: 5",
        "chapter_status: final",
        "# Chapter 5",
        "Rain tapped along the broken tiles in steady layers.",
        "The protagonist finds the old letter and a second unfamiliar key.",
      ].join("\n"),
    }
    const repairedDraft = chapterText("净化 fallback 后正文", 3000)
    const finalPolished = chapterText("净化 fallback 后最终正文", 3000)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => noisyContextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        prompts.push(prompt)
        if (prompt.includes("不可直接执行")) {
          callbacks.onToken(stillInvalidTaskBrief)
        } else if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(finalPolished)
        } else if (prompt.includes("章节正文")) {
          callbacks.onToken(repairedDraft)
        } else {
          callbacks.onToken(stillInvalidTaskBrief)
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "生成第7章正文",
        chapterNumber: 7,
        llmConfig,

        novelConfig,
      },
      {},
      deps,
    )

    expect(result.taskBrief).toContain("角色状态：主角对第二把钥匙的来源起疑")
    expect(result.taskBrief).toContain("伏笔推进：新增伏笔：旧信警告“不要相信送钥匙的人”")
    expect(result.taskBrief).toContain("暂定设定：旧屋位于停电后的城区边缘")
    expect(result.taskBrief).not.toContain("--- type:")
    expect(result.taskBrief).not.toContain("snapshot_id:")
    expect(result.taskBrief).not.toContain("sources: [")
    expect(result.taskBrief).not.toContain("# Chapter 5")
    expect(result.taskBrief.length).toBeLessThan(420)
    const draftPrompt = prompts.find((prompt) => prompt.includes("[DRAFT_STAGE_MARKER]"))
    expect(draftPrompt).toBeDefined()
    expect(draftPrompt).not.toContain("--- type:")
    expect(draftPrompt).not.toContain("snapshot_id:")
    expect(draftPrompt).not.toContain("sources: [")
  })

  it("compresses the real-world long fallback task brief shape instead of reusing memory-dump lines", async () => {
    const realWorldCheckpointBrief = [
      "本章必须完成：- 优先承接上一章结尾：主角握住陌生钥匙，门下光带变暗，门外的偷听者悄然撤退，黑暗的房间像是一个迟迟未开口的答案。",
      "禁止违背：- 不要违背既有设定：--- type: structured-memory memory_type: canon-facts title: \"正式设定记忆\" --- # 正式设定记忆 ## 正式事实 - The old house had already been searched before the protagonists arrived.（来源：第3章、第4章） - 旧宅内藏有旧信，末两行被水渍模糊（来源：第5章） - 旧信中存有一条明确警告：不要相信送钥匙的人（来源：第5章）",
      "角色状态：第5章：主角对钥匙的掌控感加深，开始警惕送钥匙之人 第5章：小青因旧信警告暴露出与旧宅历史的隐秘联系，情绪出现破绽 --- type: entity title: \"Protagonist\" created: 2026-06-27 updated: 2026-06-30 tags: [character] aliases: [\"he\"] related: [Old House, Second Key] snapshot_id: \"chapter-5-r2\" source_type: \"chapter\" source_sequence: 5 source_revision: 2 is_historical: false sources: [\"005.snapshot.json\", \"004.snapshot.json\", \"003.snapshot.json\"] --- # Protagonist",
      "伏笔推进：新增伏笔：旧信警告‘不要相信送钥匙的人’ 新增伏笔：第二把钥匙的陌生齿纹与更冷分量 推进伏笔：小青对旧信警告的反应暗示其知情 --- type: chapter chapter_number: '5' chapter_status: final title: Chapter 5 created: '2026-06-30' --- # Chapter 5",
      "结尾钩子：- 优先延续上一章结尾带出的悬念或动作：主角握住陌生钥匙，门下光带变暗，门外的偷听者悄然撤退，黑暗的房间像是一个迟迟未开口的答案。 - 保持时间线连续：第5章：雨夜：主角与小青进入旧宅 第5章：同夜：发现旧信与第二把钥匙",
      "暂定设定：--- type: entity title: \"Old House\" created: 2026-06-27 updated: 2026-06-30 tags: [location] aliases: [] related: [Protagonist, Xiaoqing] snapshot_id: \"chapter-5-r2\" source_type: \"chapter\" source_sequence: 5 source_revision: 2 is_historical: false sources: [\"005.snapshot.json\", \"004.snapshot.json\", \"003.snapshot.json\"] --- # Old House - [[Protagonist]] — occurs_in - [[Xiaoqing]] — occurs_in",
      "长度要求：目标约 3500 字；低于 2567 字视为未完成。",
      "原始请求对齐：请生成第7章正文，只输出可直接保存到章节库的完整章节正文，约300字。",
    ].join("\n")
    const repairedDraft = chapterText("真实样本净化后正文", 3000)
    const finalPolished = chapterText("真实样本净化后最终正文", 3000)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(finalPolished)
        } else {
          callbacks.onToken(repairedDraft)
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "请生成第7章正文，只输出可直接保存到章节库的完整章节正文，约300字。",
        chapterNumber: 7,
        llmConfig,

        novelConfig,
        resumeCheckpoint: {
          version: 1,
          originalRequest: "请生成第7章正文，只输出可直接保存到章节库的完整章节正文，约300字。",
          chapterNumber: 7,
          stage: "after_task_brief",
          taskBrief: realWorldCheckpointBrief,
        },
      },
      {},
      deps,
    )

    expect(result.taskBrief).not.toContain("--- type:")
    expect(result.taskBrief).not.toContain("snapshot_id:")
    expect(result.taskBrief).not.toContain("sources: [")
    expect(result.taskBrief).toContain(`本章必须完成：${contextPack.mustDo}`)
    expect(result.taskBrief).toContain(`禁止违背：${contextPack.mustAvoid}`)
    expect(result.taskBrief).toContain(`角色状态：${contextPack.characterStates}`)
    expect(result.taskBrief).toContain(`伏笔推进：${contextPack.foreshadowingStates}`)
    expect(result.taskBrief).toContain(`结尾钩子：${contextPack.nextChapterAdvice}`)
    expect(result.taskBrief).toContain(`暂定设定：${contextPack.relatedSettings}`)
    expect(result.taskBrief.length).toBeLessThan(520)
  })

  it("strips residual label and frontmatter fragments from the resumed fallback task brief shape seen in desktop UAT", async () => {
    const contaminatedContextPack: ContextPack = {
      ...contextPack,
      mustDo: "优先承接上一章结尾：主角握住陌生钥匙，门下光带变暗，门外的偷听者悄然撤退，黑暗的房间像是一个迟迟未开口的答案。；注意推进或回应相关伏笔：新增伏笔：旧信警告‘不要相信送钥匙的人’",
      mustAvoid: "不要违背既有设定：--- type: structured-memory memory_type: canon-facts title: \"正式设定记忆\" --- # 正式设定记忆 ## 正式事实 - The old house had already been searched before the protagonists arrived.（来源：第3章、第4章） - 旧宅内藏有旧信，末两行被水渍模糊（来源：第5章）",
      characterStates: "角色状态：主角对钥匙的掌控感加深，开始警惕送钥匙之人；小青因旧信警告暴露出与旧宅历史的隐秘联系，情绪出现破绽",
      foreshadowingStates: "伏笔推进：新增伏笔：旧信警告‘不要相信送钥匙的人’；新增伏笔：第二把钥匙的陌生齿纹与更冷分量",
      nextChapterAdvice: "优先延续上一章结尾带出的悬念或动作：主角握住陌生钥匙，门下光带变暗，门外的偷听者悄然撤退，黑暗的房间像是一个迟迟未开口的答案。；结合近期伏笔决定是否继续铺设、推进或回收：新增伏笔：旧信警告‘不要相信送钥匙的人’",
      relatedSettings: "暂定设定：The old house had already been searched before the protagonists arrived....；旧宅内藏有旧信，末两行被水渍模糊（来源：第5章）",
    }
    const repairedDraft = chapterText("桌面残片净化后正文", 3000)
    const finalPolished = chapterText("桌面残片净化后最终正文", 3000)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contaminatedContextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(finalPolished)
        } else {
          callbacks.onToken(repairedDraft)
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "请生成第7章正文，只输出可直接保存到章节库的完整章节正文，约300字。",
        chapterNumber: 7,
        llmConfig,

        novelConfig,
        resumeCheckpoint: {
          version: 1,
          originalRequest: "请生成第7章正文，只输出可直接保存到章节库的完整章节正文，约300字。",
          chapterNumber: 7,
          stage: "after_task_brief",
          taskBrief: [
            "本章必须完成：优先承接上一章结尾：主角握住陌生钥匙，门下光带变暗，门外的偷听者悄然撤退，黑暗的房间像是一个迟迟未开口的答案。；注意推进或回应相关伏笔：新增伏笔：旧信警告‘不要相信送钥匙的人’",
            "禁止违背：不要违背既有设定：--- type: structured-memory memory_type: canon-facts title: \"正式设定记忆\" --- # 正式设定记忆 ## 正式事实 - The old house had already been searched before the protagonists arrived.（来源：第3章、第4章）",
            "角色状态：主角对钥匙的掌控感加深，开始警惕送钥匙之人；小青因旧信警告暴露出与旧宅历史的隐秘联系，情绪出现破绽",
            "伏笔推进：新增伏笔：旧信警告‘不要相信送钥匙的人’；新增伏笔：第二把钥匙的陌生齿纹与更冷分量",
            "结尾钩子：优先延续上一章结尾带出的悬念或动作：主角握住陌生钥匙，门下光带变暗，门外的偷听者悄然撤退，黑暗的房间像是一个迟迟未开口的答案。；结合近期伏笔决定是否继续铺设、推进或回收：新增伏笔：旧信警告‘不要相信送钥匙的人’",
            "暂定设定：The old house had already been searched before the protagonists arrived....；旧宅内藏有旧信，末两行被水渍模糊（来源：第5章）",
            "长度要求：目标约 3500 字；低于 2567 字视为未完成。",
            "原始请求对齐：请生成第7章正文，只输出可直接保存到章节库的完整章节正文，约300字。",
          ].join("\n"),
        },
      },
      {},
      deps,
    )

    expect(result.taskBrief).toContain("本章必须完成：主角握住陌生钥匙")
    expect(result.taskBrief).toContain("禁止违背：旧宅内藏有旧信")
    expect(result.taskBrief).toContain("角色状态：主角对钥匙的掌控感加深")
    expect(result.taskBrief).toContain("伏笔推进：新增伏笔：旧信警告‘不要相信送钥匙的人’")
    expect(result.taskBrief).toContain("结尾钩子：主角握住陌生钥匙")
    expect(result.taskBrief).toContain("暂定设定：旧宅内藏有旧信")
    expect(result.taskBrief).not.toContain("The old house had already been searched before the protagonists arrived")
    expect(result.taskBrief).not.toContain("不要违背既有设定：")
    expect(result.taskBrief).not.toContain("优先延续上一章结尾带出的悬念或动作：")
    expect(result.taskBrief).not.toContain("暂定设定：The old house")
    expect(result.taskBrief).not.toContain("---")
    // T25b: canonHash 行（正史指纹 + 64 字 hex）约 77 字，计入长度上限
    expect(result.taskBrief.length).toBeLessThan(520)
  })

  it("re-fallbacks a resumed half-sanitized task brief that still contains bare frontmatter dividers", async () => {
    const repairedDraft = chapterText("二次 fallback 后正文", 3000)
    const finalPolished = chapterText("二次 fallback 后最终正文", 3000)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(finalPolished)
        } else {
          callbacks.onToken(repairedDraft)
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "请生成第7章正文，只输出可直接保存到章节库的完整章节正文，约300字。",
        chapterNumber: 7,
        llmConfig,

        novelConfig,
        resumeCheckpoint: {
          version: 1,
          originalRequest: "请生成第7章正文，只输出可直接保存到章节库的完整章节正文，约300字。",
          chapterNumber: 7,
          stage: "after_task_brief",
          taskBrief: [
            "本章必须完成：优先承接上一章结尾：主角握住陌生钥匙，门下光带变暗，门外的偷听者悄然撤退，黑暗的房间像是一个迟迟未开口的答案。；注意推进或回应相关伏笔：新增伏笔：旧信警告‘不要相信送钥匙的人’",
            "禁止违背：不要违背既有设定：---；The old house had already been searched before the protagonists arrived....",
            "角色状态：主角对钥匙的掌控感加深，开始警惕送钥匙之人；小青因旧信警告暴露出与旧宅历史的隐秘联系，情绪出现破绽",
            "伏笔推进：新增伏笔：旧信警告‘不要相信送钥匙的人’；新增伏笔：第二把钥匙的陌生齿纹与更冷分量",
            "结尾钩子：优先延续上一章结尾带出的悬念或动作：主角握住陌生钥匙，门下光带变暗，门外的偷听者悄然撤退，黑暗的房间像是一个迟迟未开口的答案。；结合近期伏笔决定是否继续铺设、推进或回收：新增伏笔：旧信警告‘不要相信送钥匙的人’",
            "暂定设定：The old house had already been searched before the protagonists arrived....；旧宅内藏有旧信，末两行被水渍模糊（来源：第5章）",
            "长度要求：目标约 3500 字；低于 2567 字视为未完成。",
            "原始请求对齐：请生成第7章正文，只输出可直接保存到章节库的完整章节正文，约300字。",
          ].join("\n"),
        },
      },
      {},
      deps,
    )

    expect(result.taskBrief).toContain(`本章必须完成：${contextPack.mustDo}`)
    expect(result.taskBrief).toContain(`禁止违背：${contextPack.mustAvoid}`)
    expect(result.taskBrief).toContain(`角色状态：${contextPack.characterStates}`)
    expect(result.taskBrief).not.toContain("The old house had already been searched before the protagonists arrived")
    expect(result.taskBrief).not.toContain("---；")
    expect(result.taskBrief).not.toContain("优先延续上一章结尾带出的悬念或动作：")
    expect(result.taskBrief.length).toBeLessThan(420)
  })

  it("transfers to manual review after three failed auto-retries", async () => {
    const blockingIssue: NovelReviewResult = {
      severity: "error",
      type: "character_consistency",
      message: "主角知道了不该知道的信息。",
      evidence: "主角直接说出了尚未揭露的真相。",
      relatedMemory: "主角尚未知晓幕后人身份",
      suggestion: "删除越界信息，保留角色当前认知边界。",
    }
    const deps = createDeps([
      [blockingIssue],
      [blockingIssue],
      [blockingIssue],
      [blockingIssue],
    ])

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onCheckpoint: () => {} },
      deps,
    )

    expect(result.manualReviewRequired).toBe(true)
    expect(result.retryCount).toBe(3)
    expect(result.decisionGates.consistency.status).toBe("failed")
    expect(result.decisionGates.consistency.manual_review_required).toBe(true)
    expect(result.decisionGates.overall).toBe("manual_review")
  })

  it("propagates initial review failures instead of treating them as a clean pass", async () => {
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => {
        throw new Error("review stalled")
      }),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        const content = prompt.includes("章节正文")
          ? chapterText("初稿正文内容", 3000)
          : "写作任务书内容"
        callbacks.onToken(content)
        callbacks.onDone()
      }),
    }

    await expect(runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
    )).rejects.toThrow("review stalled")
  })

  it("automatically expands a too-short draft before review and final output", async () => {
    const shortDraft = chapterText("短稿", 800)
    const expandedDraft = chapterText("扩写后正文", 3000)
    const finalPolished = chapterText("最终去AI味正文", 3000)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        const content = prompt.includes("简单审查") || prompt.includes("去AI味")
          ? finalPolished
          : prompt.includes("扩写补足")
          ? expandedDraft
          : prompt.includes("章节正文")
            ? shortDraft
            : "写作任务书内容"
        callbacks.onToken(content)
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(result.finalContent).toBe(finalPolished)
    expect(deps.streamChat).toHaveBeenCalledTimes(4)
    expect(deps.reviewChapter).toHaveBeenCalledWith("E:/Novel", expandedDraft, 3, expect.objectContaining({}))
    expect(thinking.join("\n")).toContain("阶段3：正文扩写补足")
    expect(thinking.join("\n")).toContain("阶段6：简单审查与去AI味")
  })

  it("does not force expansion after final polish even when the result is short", async () => {
    const draft = Array.from(
      { length: 120 },
      (_, i) => `雨夜旧屋里的灯影忽明忽暗，主角沿着木梯核对${"甲乙丙丁戊己庚辛壬癸"[i % 10]}${"子丑寅卯辰巳午未申酉戌亥"[i % 12]}处暗记。`,
    ).join("").slice(0, 3000)
    const shortFinal = Array.from(
      { length: 75 },
      (_, i) => `终稿去AI味后节奏克制，主角收拢${"甲乙丙丁戊己庚辛壬癸"[i % 10]}${"子丑寅卯辰巳午未申酉戌亥"[i % 12]}处暗记。`,
    ).join("").slice(0, 1800)
    const responses = [
      "写作任务书内容",
      draft,
      shortFinal,
    ]
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const content = responses.shift()
        callbacks.onToken(content ?? "")
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成首章", chapterNumber: 1, llmConfig, novelConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(result.finalContent).toBe(shortFinal)
    expect(deps.streamChat).toHaveBeenCalledTimes(3)
    expect(thinking.join("\n")).toContain("阶段5：无需自动返修")
    expect(thinking.join("\n")).toContain("阶段6：简单审查与去AI味")
    expect(thinking.join("\n")).not.toContain("阶段6：字数检查未达标")
    expect(thinking.join("\n")).not.toContain("阶段3：正文扩写补足")
  })

  it("trims runaway repeated chapter output before review and final polish", async () => {
    const repeatUnit = "屋外雨声小了些，风还从门缝挤进来。旧木箱的盖子松松地合上，那东西还在。小晴在床上动了动，掌心湿热，像两股不同的水在交汇。\n"
    const runawayDraft = repeatUnit.repeat(900)
    const optimizedDraft = chapterText("阶段4优化后正文", 3000)
    const finalPolished = chapterText("最终去AI味正文", 3000)
    const responses = [
      "写作任务书内容",
      runawayDraft,
      optimizedDraft,
      finalPolished,
    ]
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
        callbacks.onToken(responses.shift() ?? "")
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(result.draftContent).toBe(optimizedDraft)
    expect(result.finalContent).toBe(finalPolished)
    expect(deps.reviewChapter).toHaveBeenCalledWith("E:/Novel", optimizedDraft, 3, expect.objectContaining({}))
    expect(thinking.join("\n")).toContain("检测到模型重复输出")
  })

  it("does not stop the AI chat stream at the old chapter hard max", async () => {
    const longDraft = chapterText("超过旧硬上限但不是重复输出的正文", 6500)
    const finalPolished = chapterText("最终去AI味正文", 3000)
    const responses = [
      "写作任务书内容",
      longDraft,
      finalPolished,
    ]
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
        callbacks.onToken(responses.shift() ?? "")
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(result.draftContent).toBe(longDraft)
    expect(deps.reviewChapter).toHaveBeenCalledWith("E:/Novel", longDraft, 3, expect.objectContaining({}))
    expect(thinking.join("\n")).not.toContain("已达到本章字数上限")
    expect(thinking.join("\n")).not.toContain("内容已达到安全上限")
  })

  it("sends long drafts directly to review without a stage 4 length rewrite", async () => {
    const overlongDraft = chapterText("过长初稿正文", 5200)
    const finalPolished = chapterText("最终去AI味正文", 3000)
    const responses = [
      "写作任务书内容",
      overlongDraft,
      finalPolished,
    ]
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
        callbacks.onToken(responses.shift() ?? "")
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(deps.reviewChapter).toHaveBeenCalledWith("E:/Novel", overlongDraft, 3, expect.objectContaining({}))
    expect(deps.streamChat).toHaveBeenCalledTimes(3)
    expect(thinking.join("\n")).not.toContain("2200-3200")
    expect(thinking.join("\n")).not.toContain("字数优化")
  })

  it("does not optimize the stage 3 draft in stage 4 before review", async () => {
    const draft = chapterText("阶段3较长初稿", 5500)
    const finalPolished = chapterText("最终去AI味正文", 3000)
    const responses = [
      "写作任务书内容",
      draft,
      finalPolished,
    ]
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
        callbacks.onToken(responses.shift() ?? "")
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(deps.reviewChapter).toHaveBeenCalledWith("E:/Novel", draft, 3, expect.objectContaining({}))
    expect(deps.streamChat).toHaveBeenCalledTimes(3)
    expect(thinking.join("\n")).not.toContain("2200-3200")
  })

  it("does not retry stage 4 length optimization when the draft stays long", async () => {
    const segA = "甲乙丙丁戊己庚辛壬癸乾坤震巽坎离"
    const segB = "青赤黄白黑玄朱翠苍碧绛紫黛素绯彤"
    const draft = Array.from(
      { length: 220 },
      (_, i) => `超长初稿沿旧街推进，主角核对${segA[Math.floor(i / 16) % 16]}${segB[i % 16]}处线索并记下异样。`,
    ).join("").slice(0, 5500)
    const finalPolished = Array.from(
      { length: 120 },
      (_, i) => `终稿去AI味正文干脆利落，主角收拢${segA[Math.floor(i / 16) % 16]}${segB[i % 16]}处线索。`,
    ).join("").slice(0, 3000)
    const responses = [
      "写作任务书内容",
      draft,
      finalPolished,
    ]
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
        callbacks.onToken(responses.shift() ?? "")
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(result.finalContent).toBe(finalPolished)
    expect(deps.reviewChapter).toHaveBeenCalledWith("E:/Novel", draft, 3, expect.objectContaining({}))
    expect(deps.streamChat).toHaveBeenCalledTimes(3)
    expect(thinking.join("\n")).not.toContain("2200-3200")
    expect(thinking.join("\n")).not.toContain("连续尝试")
  })

  it("does not force a length rewrite after final polish", async () => {
    const draft = chapterText("初稿正文内容", 3000)
    const overlongFinal = chapterText("简单审查后过长正文", 5200)
    const responses = [
      "写作任务书内容",
      draft,
      overlongFinal,
    ]
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
        callbacks.onToken(responses.shift() ?? "")
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(result.finalContent).toBe(overlongFinal)
    expect(deps.streamChat).toHaveBeenCalledTimes(3)
    expect(thinking.join("\n")).toContain("阶段6：简单审查与去AI味")
    expect(thinking.join("\n")).not.toContain("2200-3200")
    expect(thinking.join("\n")).not.toContain("字数检查与正文优化")
  })

  it("resumes from a saved review checkpoint instead of regenerating earlier stages", async () => {
    const finalPolished = chapterText("恢复后的最终正文", 3000)
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "生成第3章",
      chapterNumber: 3,
      stage: "after_review",
      taskBrief: "写作任务书内容",
      draftContent: chapterText("阶段4完成后的正文草稿", 3000),
      reviewResults: [],
    }
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => {
        throw new Error("resume should not rerun review")
      }),
      streamChat: vi.fn(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
        callbacks.onToken(finalPolished)
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "生成第3章",
        chapterNumber: 3,
        llmConfig,

        novelConfig,
        resumeCheckpoint: checkpoint,
      },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(result.finalContent).toBe(finalPolished)
    expect(result.revised).toBe(false)
    expect(deps.streamChat).toHaveBeenCalledTimes(1)
    expect(deps.reviewChapter).not.toHaveBeenCalled()
    expect(thinking.join("\n")).not.toContain("阶段1：上下文分析")
    expect(thinking.join("\n")).not.toContain("阶段2：写作任务书")
    expect(thinking.join("\n")).toContain("阶段5：无需自动返修")
    expect(thinking.join("\n")).toContain("阶段7：完成")
  })

  it("still treats provider-side cancellation as an error when there is no local length cutoff", async () => {
    const longDraft = chapterText("供应商取消前已返回的长正文", 4700)
    let callIndex = 0
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
        callIndex += 1
        if (callIndex === 2) {
          callbacks.onToken(longDraft)
          callbacks.onError(new Error("Request cancelled"))
          return
        }
        callbacks.onToken("写作任务书内容")
        callbacks.onDone()
      }),
    }

    await expect(runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
    )).rejects.toThrow("Request cancelled")
  })

  it("preserves partial draft content when the transport stalls with an inactivity timeout instead of discarding it", async () => {
    const priorNovelConfig = useWikiStore.getState().novelConfig
    useWikiStore.setState({
      novelConfig: { ...priorNovelConfig, deepChapterReview: false, deepPreviousChaptersAnalysis: false },
    })
    try {
      // Stage 3 draft streams a long-enough partial (>= minChars) so expansion
      // is skipped, then the transport reports a 30s inactivity stall. The
      // partial must survive so `continue-unfinished` can resume from real
      // progress instead of an empty draft.
      const partialDraft = chapterText("运输超时前已返回的部分正文", 3000)
      const inactivityError = new Error(
        "Claude Code CLI produced no additional stream output within 30 seconds. The local runtime may still be hanging during startup or MCP bootstrap, or the upstream provider may be stalling before the first token. Try enabling local CLI isolation, or run `claude -p ... --verbose` in a terminal to inspect the environment.",
      )
      let callIndex = 0
      const deps: DeepChapterGenerationDeps = {
        buildContextPack: vi.fn(async () => contextPack),
        contextPackToPrompt: vi.fn(() => "上下文包内容"),
        reviewChapter: vi.fn(async () => []),
        streamChat: vi.fn(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
          callIndex += 1
          if (callIndex === 2) {
            callbacks.onToken(partialDraft)
            callbacks.onError(inactivityError)
            return
          }
          callbacks.onToken("写作任务书内容")
          callbacks.onDone()
        }),
      }

      const result = await runDeepChapterGeneration(
        { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
        {},
        deps,
      )

      // The partial draft survived the transport timeout. Without the fix,
      // collectModelText would have thrown the inactivity error and the run
      // would have rejected; instead the partial flowed through to draftContent
      // so `continue-unfinished` can resume from real progress.
      expect(result.draftContent).toBe(partialDraft)
      // The result must surface partiality so the caller (chat-panel) routes to
      // pauseDeepChapterSession (draft_status "pending" / continue-unfinished)
      // instead of completeDeepChapterSession ("ready"), which would persist a
      // truncated chapter as completed (Draft-first boundary violation).
      expect(result.partial).toBe(true)
      expect(result.partialReason).toContain("produced no additional stream output")
    } finally {
      useWikiStore.setState({ novelConfig: priorNovelConfig })
    }
  })

  it("marks a partial result when stage-3 draft expansion stalls with a transport inactivity timeout", async () => {
    const priorNovelConfig = useWikiStore.getState().novelConfig
    useWikiStore.setState({
      novelConfig: { ...priorNovelConfig, deepChapterReview: false, deepPreviousChaptersAnalysis: false },
    })
    try {
      // Stage 3 draft is short (< minChars) so expansion runs; expansion then
      // stalls mid-stream and partial-preserves. The result must be partial.
      const shortDraft = chapterText("短初稿", 50)
      const partialExpansion = chapterText("扩写阶段被截断的部分正文", 2000)
      const inactivityError = new Error(
        "Claude Code CLI produced no additional stream output within 30 seconds. The local runtime may still be hanging during startup or MCP bootstrap, or the upstream provider may be stalling before the first token.",
      )
      let callIndex = 0
      const deps: DeepChapterGenerationDeps = {
        buildContextPack: vi.fn(async () => contextPack),
        contextPackToPrompt: vi.fn(() => "上下文包内容"),
        reviewChapter: vi.fn(async () => []),
        streamChat: vi.fn(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
          callIndex += 1
          if (callIndex === 2) {
            callbacks.onToken(shortDraft)
            callbacks.onDone()
            return
          }
          if (callIndex === 3) {
            callbacks.onToken(partialExpansion)
            callbacks.onError(inactivityError)
            return
          }
          callbacks.onToken("写作任务书内容")
          callbacks.onDone()
        }),
      }

      const result = await runDeepChapterGeneration(
        { projectPath: "E:/Novel", userRequest: "生成第4章", chapterNumber: 4, llmConfig, novelConfig },
        {},
        deps,
      )

      expect(result.partial).toBe(true)
      expect(result.partialReason).toContain("produced no additional stream output")
    } finally {
      useWikiStore.setState({ novelConfig: priorNovelConfig })
    }
  })

  it("still throws when the transport stalls before any output arrives (genuine hang, nothing to preserve)", async () => {
    const priorNovelConfig = useWikiStore.getState().novelConfig
    useWikiStore.setState({
      novelConfig: { ...priorNovelConfig, deepChapterReview: false, deepPreviousChaptersAnalysis: false },
    })
    try {
      const startupTimeoutError = new Error(
        "Claude Code CLI started but produced no meaningful stream output within 90 seconds. The local runtime may still be hanging during startup or MCP bootstrap, or the upstream provider may be stalling before the first token. Try enabling local CLI isolation, or run `claude -p ... --verbose` in a terminal to inspect the environment.",
      )
      let callIndex = 0
      const deps: DeepChapterGenerationDeps = {
        buildContextPack: vi.fn(async () => contextPack),
        contextPackToPrompt: vi.fn(() => "上下文包内容"),
        reviewChapter: vi.fn(async () => []),
        streamChat: vi.fn(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
          callIndex += 1
          if (callIndex === 2) {
            // No token emitted before the timeout — genuine zero-output hang.
            callbacks.onError(startupTimeoutError)
            return
          }
          callbacks.onToken("写作任务书内容")
          callbacks.onDone()
        }),
      }

      await expect(runDeepChapterGeneration(
        { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
        {},
        deps,
      )).rejects.toThrow("no meaningful stream output within 90 seconds")
    } finally {
      useWikiStore.setState({ novelConfig: priorNovelConfig })
    }
  })

  it("stops before review when the user cancels during draft streaming", async () => {
    const controller = new AbortController()
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        callbacks.onToken(prompt.includes("章节正文") ? chapterText("被停止的正文", 3000) : "写作任务书内容")
        if (prompt.includes("章节正文")) controller.abort()
        callbacks.onDone()
      }),
    }

    await expect(runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
      controller.signal,
    )).rejects.toThrow("已停止生成")

    expect(deps.reviewChapter).not.toHaveBeenCalled()
  })
  it("forwards the stop signal into the review stage", async () => {
    const deps = createDeps()
    const controller = new AbortController()

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
      controller.signal,
    )

    expect(deps.reviewChapter).toHaveBeenCalledWith(
      "E:/Novel",
      expect.any(String),
      3,
      expect.objectContaining({}),
      controller.signal,
    )
  })

  it("failure path still awaits flushMetrics and flushContinuityMetrics in finally", async () => {
    vi.mocked(flushMetrics).mockClear()
    vi.mocked(flushContinuityMetrics).mockClear()
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => {
        throw new Error("review stalled")
      }),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        const content = prompt.includes("章节正文")
          ? chapterText("初稿正文内容", 3000)
          : "写作任务书内容"
        callbacks.onToken(content)
        callbacks.onDone()
      }),
    }

    await expect(runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
    )).rejects.toThrow("review stalled")

    expect(flushMetrics).toHaveBeenCalledTimes(1)
    expect(flushContinuityMetrics).toHaveBeenCalledTimes(1)
  })
})

describe("ARCH-001: 6-dim review wiring at all 3 review points (ISS-20260708-005)", () => {
  // Helper that builds a non-empty 6-dimension result map for a single dim,
  // carrying one issue. Used to prove the helper merges 6-dim findings into
  // reviewResults (the ARCH-001 regression — the 2 resume/repair paths
  // previously skipped the 6-dim review entirely).
  function makeDimResult(
    key: SixReviewDimensionKey,
    overrides: Partial<DimensionReviewResult> = {},
  ): DimensionReviewResult {
    // §GAP-88-03 举证作用域纪律适配：生产链传入 content 作 chapterBody 后，
    // issue evidence 必须逐字命中 content 否则被丢弃。此处 evidence 取三处
    // content 的公共子串（"正文内容" ⊂ 初稿/返修/章节正文内容），使桩通过
    // 机械举证校验 —— 旧 "正文片段" 无出处会被硬门丢弃。
    return {
      dimensionKey: key,
      score: 40,
      status: "medium",
      summary: `${key}摘要`,
      thinking: "",
      issues: [{
        severity: "warning",
        type: key,
        dimensionKey: key,
        message: `${key} 维度问题`,
        evidence: "正文内容",
        relatedMemory: "",
        suggestion: "修正",
      }],
      ...overrides,
    }
  }

  function reviewOnlyDeps(reviewSequence: NovelReviewResult[][]): DeepChapterGenerationDeps {
    let reviewCallIndex = 0
    return {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => reviewSequence[Math.min(reviewCallIndex++, reviewSequence.length - 1)] ?? []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        const content = prompt.includes("简单审查") || prompt.includes("去AI味")
          ? chapterText("最终去AI味正文", 3000)
          : prompt.includes("返修")
            ? chapterText("返修正文内容", 3000)
            : prompt.includes("正文")
              ? chapterText("初稿正文内容", 3000)
              : "写作任务书内容"
        callbacks.onToken(content)
        callbacks.onDone()
      }),
    }
  }

  it("stage-5 post-repair re-review invokes runSixDimensionReview and feeds dimension findings into buildDecisionGates", async () => {
    // Drive the repair loop: stage-4 returns a blocking error → while-loop
    // runs ≥1 repair iteration → stage-5 post-repair re-review fires. The
    // re-review must invoke runSixDimensionReview (ARCH-001 regression: it
    // previously called reviewChapter only, silently skipping 6-dim on the
    // revised content).
    const blockingIssue: NovelReviewResult = {
      severity: "error",
      type: "plot",
      message: "没有承接上一章门缝声。",
      evidence: "初稿正文内容",
      relatedMemory: "上一章结尾",
      suggestion: "补上门缝声的承接。",
    }
    // reviewSequence: [stage-4 initial review, stage-5 post-repair re-review]
    // — both go through runFullReviewWithSixDim. The first returns the
    // blocking issue (drives the repair loop); the second returns [] so the
    // loop exits after one repair.
    const deps = reviewOnlyDeps([[blockingIssue], []])
    const runSixDim = vi.fn<(args: { projectPath: string, chapterContent: string, chapterNumber?: number }) => Promise<Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>>>(async () => ({
      // A pacing-dimension finding with status "medium" → flattened to a
      // warning-severity NovelReviewResult of type "plot" (quality gate).
      pacing: makeDimResult("pacing"),
    }))
    deps.runSixDimensionReview = runSixDim

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
    )

    // The repair loop ran (revised=true) and resolved to a final polish.
    expect(result.revised).toBe(true)
    expect(result.finalContent).toContain("最终去AI味正文")
    // runSixDimensionReview fired at least twice: stage-4 + stage-5
    // post-repair. (It may fire more if the loop iterates; here it exits
    // after one repair so exactly 2.)
    expect(runSixDim).toHaveBeenCalledTimes(2)
    // The stage-5 post-repair call passed the REVISED content (返修正文内容),
    // not the original draft — proving the 6-dim review runs on revised
    // content, which was the ARCH-001 blindness.
    const secondCall = runSixDim.mock.calls[1][0] as { chapterContent: string }
    expect(secondCall.chapterContent).toContain("返修正文内容")
    // A dimension-tagged finding reached the final reviewResults (the pacing
    // issue message is present), proving the 6-dim merge happened at the
    // post-repair re-review and the finding reached buildDecisionGates.
    expect(result.reviewResults.some((r) => r.message.includes("pacing 维度问题"))).toBe(true)
  })

  it("runFullReviewWithSixDim helper invokes runSixDimensionReview and merges dimension findings (covers the stage-5.5-resume contract)", async () => {
    // The stage-5.5-resume path (hasCheckpointRevision + overall === "pending")
    // is structurally hard to reach end-to-end because buildDecisionGates
    // never returns overall "pending" — line 1087 resets decisionGates from
    // the empty (pending) state to pass/fail/warning before the stage-5.5
    // guard at line 1097 can fire. So we test the shared helper directly:
    // it is the exact code the stage-5.5-resume path calls, and proving it
    // merges 6-dim findings proves the stage-5.5 contract holds whenever
    // that path does fire.
    const reviewChapter = vi.fn(async (...args: unknown[]) => {
      // A01: 调用方注入的语义审查完成回调——实跑语义审查必须置位。
      (args[3] as { onSemanticReviewCompleted?: () => void } | undefined)?.onSemanticReviewCompleted?.()
      return [
        {
          severity: "info",
          type: "plot",
          message: "reviewChapter 基础发现",
          evidence: "",
          relatedMemory: "",
          suggestion: "",
        },
      ] as NovelReviewResult[]
    })
    const runSixDim = vi.fn<(args: { projectPath: string, chapterContent: string, chapterNumber?: number }) => Promise<Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>>>(async () => ({
      character: makeDimResult("character"),
    }))
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter,
      runSixDimensionReview: runSixDim,
      streamChat: vi.fn(async () => {}),
    }

    const { reviewResults, dimensionResults, semanticReviewCompleted } = await runFullReviewWithSixDim(
      "章节正文内容",
      3,
      "E:/Novel",
      deps,
      undefined,
      contextPack,
      {},
    )

    expect(runSixDim).toHaveBeenCalledTimes(1)
    expect(runSixDim).toHaveBeenCalledWith(expect.objectContaining({
      projectPath: "E:/Novel",
      chapterContent: "章节正文内容",
      chapterNumber: 3,
    }))
    // The 6-dim result map is returned for checkpoint persistence.
    expect(dimensionResults.character).toBeDefined()
    // The flattened dimension finding is merged into reviewResults alongside
    // the reviewChapter finding. character → character_consistency type
    // (DIM_TO_GATE_TYPE), so it lands in the CONSISTENCY gate downstream.
    expect(reviewResults.some((r) => r.message.includes("character 维度问题"))).toBe(true)
    expect(reviewResults.some((r) => r.type === "character_consistency")).toBe(true)
    expect(reviewResults.some((r) => r.message.includes("reviewChapter 基础发现"))).toBe(true)
    // A01: 实跑语义审查（回调被注入端调用）⇒ semanticReviewCompleted=true。
    expect(semanticReviewCompleted).toBe(true)
  })

  it("runFullReviewWithSixDim reports semanticReviewCompleted=false when the stub never invokes the callback", async () => {
    const reviewChapter = vi.fn(async () => [] as NovelReviewResult[])
    const runSixDim = vi.fn<(args: { projectPath: string, chapterContent: string, chapterNumber?: number }) => Promise<Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>>>(async () => ({
      character: makeDimResult("character"),
    }))
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter,
      runSixDimensionReview: runSixDim,
      streamChat: vi.fn(async () => {}),
    }

    const { semanticReviewCompleted } = await runFullReviewWithSixDim(
      "章节正文内容",
      3,
      "E:/Novel",
      deps,
      undefined,
      contextPack,
      {},
    )

    expect(semanticReviewCompleted).toBe(false)
  })

  it("runFullReviewWithSixDim keeps the main review flow alive when runSixDimensionReview throws (non-blocking)", async () => {
    // The 6-dim try/catch MUST be non-blocking: a 6-dim failure must not
    // break the main review flow (preserved from the original stage-4
    // pattern). The helper returns reviewChapter's results and an empty
    // dimensionResults map; the caller proceeds normally.
    const reviewChapter = vi.fn(async () => [
      {
        severity: "info",
        type: "plot",
        message: "基础发现",
        evidence: "",
        relatedMemory: "",
        suggestion: "",
      },
    ] as NovelReviewResult[])
    const runSixDim = vi.fn<(args: { projectPath: string, chapterContent: string, chapterNumber?: number }) => Promise<Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>>>(async () => { throw new Error("6-dim stalled") })
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter,
      runSixDimensionReview: runSixDim,
      streamChat: vi.fn(async () => {}),
    }
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    const { reviewResults, dimensionResults } = await runFullReviewWithSixDim(
      "章节正文内容",
      3,
      "E:/Novel",
      deps,
      undefined,
      contextPack,
      {},
    )

    // reviewChapter's findings survive; the 6-dim failure did not propagate.
    expect(reviewResults.some((r) => r.message.includes("基础发现"))).toBe(true)
    expect(dimensionResults).toEqual({})
    // F-16 (CWE-532): the error is logged as its .message string, not the full
    // Error object, so provider request details are not leaked to stderr.
    // ISS-20260709-019: logger.error formats as "[scope] message {context}";
    // verify the message + sanitized error string are present and no raw
    // Error object was passed to console.error.
    expect(errorSpy).toHaveBeenCalledTimes(1)
    const logged = errorSpy.mock.calls[0][0] as string
    expect(logged).toContain("[Deep Chapter]")
    expect(logged).toContain("6-dimension review failed (non-blocking)")
    expect(logged).toContain("6-dim stalled")
    // No raw Error object leaked — only the formatted string arg.
    expect(errorSpy.mock.calls[0].length).toBe(1)
    errorSpy.mockRestore()
  })
})

describe("collectLiteraryPolishIssues (Track B)", () => {
  it("keeps thril/pacing/pull warnings and drops consistency errors", () => {
    const gates: DeepChapterDecisionGates = {
      consistency: {
        status: "passed",
        verdict: "pass",
        findings: [{ severity: "error", type: "consistency", message: "设定冲突", evidence: "", relatedMemory: "", suggestion: "" }],
        repair_suggestions: [],
        retry_count: 0,
      },
      anti_ai: {
        status: "passed",
        verdict: "pass",
        findings: [],
        repair_suggestions: [],
        retry_count: 0,
      },
      quality: {
        status: "passed",
        verdict: "pass",
        findings: [
          { severity: "warning", type: "plot", message: "爽点偏弱", evidence: "", relatedMemory: "", suggestion: "" },
          { severity: "warning", type: "pull", message: "章末钩不足", evidence: "", relatedMemory: "", suggestion: "" },
        ],
        repair_suggestions: [],
        retry_count: 0,
      },
      overall: "pass",
    }
    const issues = collectLiteraryPolishIssues(gates)
    expect(issues.some((i) => i.message.includes("爽点"))).toBe(true)
    expect(issues.some((i) => i.message.includes("章末"))).toBe(true)
    expect(issues.some((i) => i.type === "consistency")).toBe(false)
  })
})

// ═════════════════════════════════════════════════════════════════════════
// 覆盖率 100% 攻坚补充用例（r6dc）：错误路径 / 空输入 / 边界 / 降级 / 重试 /
// guard 全覆盖。只新增用例，不改源文件。
// ═════════════════════════════════════════════════════════════════════════

const defaultFsReadFileImpl = fsReadFileMock.getMockImplementation()

afterEach(() => {
  if (defaultFsReadFileImpl) {
    fsReadFileMock.mockImplementation(defaultFsReadFileImpl)
  }
})

/** 让 @/commands/fs.readFile 对指定 store 文件返回内容，其余路径仍 ENOENT。 */
function mockStoreFile(relativePath: string, content: unknown | string): void {
  fsReadFileMock.mockImplementation(async (path: string) => {
    if (path.includes(`/.novel/${relativePath}`)) {
      return typeof content === "string" ? content : JSON.stringify(content)
    }
    const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
    err.code = "ENOENT"
    throw err
  })
}

function residualBaseInput(extra: Partial<DeepChapterGenerationInput> = {}): DeepChapterGenerationInput {
  return {
    projectPath: "E:/Novel",
    userRequest: "生成第3章",
    chapterNumber: 3,
    llmConfig,
    novelConfig,
    ...extra,
  }
}

describe("coverage-100: residual helpers (Medium-deepen E2/E3)", () => {
  it("resolveStructurePlanForResidual: explicit plan wins over median-derived default", () => {
    const explicit = createDefaultStructureThrilPacingPlan(3)
    const result = resolveStructurePlanForResidual(residualBaseInput({ chapterStructurePlan: explicit }))
    expect(result).toBe(explicit)
  })

  it("resolveStructurePlanForResidual: high residual median creates the default plan", () => {
    const result = resolveStructurePlanForResidual(residualBaseInput({ residualOverallMedian: 9.2 }))
    expect(result).toBeDefined()
    expect(result?.beats.length).toBeGreaterThan(0)
  })

  it("resolveStructurePlanForResidual: below-threshold median yields undefined (fail-open)", () => {
    const result = resolveStructurePlanForResidual(
      residualBaseInput({ residualOverallMedian: RESIDUAL_OVERALL_MEDIAN_THRESHOLD - 1, residualLengthPreserving: true }),
    )
    expect(result).toBeUndefined()
  })

  it("evaluateResidualPolicyForInput: no residual opt-in returns null", () => {
    expect(evaluateResidualPolicyForInput(residualBaseInput())).toBeNull()
  })

  it("evaluateResidualPolicyForInput: opt-in without a finite median returns null", () => {
    expect(evaluateResidualPolicyForInput(residualBaseInput({ residualLengthPreserving: true }))).toBeNull()
    expect(evaluateResidualPolicyForInput(residualBaseInput({ residualOverallMedian: Number.NaN }))).toBeNull()
  })

  it("evaluateResidualPolicyForInput: finite high median yields a residual_high decision", () => {
    const decision = evaluateResidualPolicyForInput(residualBaseInput({ residualOverallMedian: 9.2 }))
    expect(decision).not.toBeNull()
    expect(decision?.residualBand).toBe("residual_high")
  })
})

describe("coverage-100: decision gate folding", () => {
  it("buildDecisionGates routes anti_ai-style findings into the anti_ai gate", () => {
    const gates = buildDecisionGates([
      { severity: "warning", type: "anti_ai", message: "AI 味偏重", evidence: "", relatedMemory: "", suggestion: "" },
    ], 0)
    expect(gates.anti_ai.verdict).toBe("warning")
    expect(gates.anti_ai.status).toBe("passed")
    expect(gates.overall).toBe("warning")
  })
})

describe("coverage-100: collectLiteraryPolishIssues edge branches", () => {
  it("drops quality-gate error findings and dedupes repeated literary warnings", () => {
    const gates = {
      consistency: { status: "passed" as const, findings: [
        { severity: "warning" as const, type: "plot", message: "爽点偏弱", evidence: "", relatedMemory: "", suggestion: "" },
      ] },
      anti_ai: { status: "passed" as const, findings: [] },
      quality: { status: "passed" as const, findings: [
        { severity: "error" as const, type: "plot", message: "情节断裂", evidence: "", relatedMemory: "", suggestion: "" },
        { severity: "warning" as const, type: "thrill", message: "爽点偏弱", evidence: "", relatedMemory: "", suggestion: "" },
      ] },
      overall: "pass" as const,
    }
    const issues = collectLiteraryPolishIssues(gates as never)
    // 实现真实行为：跨门（consistency+quality）的 warning 都会进入（不跨门去重），
    // 只有 quality 门二次拉取时才做同消息去重；error 一律丢弃。
    expect(issues).toHaveLength(2)
    expect(issues.every((i) => i.message === "爽点偏弱")).toBe(true)
    expect(issues.some((i) => i.message.includes("情节断裂"))).toBe(false)
  })
})

describe("coverage-100: runDeepChapterGeneration stage guards", () => {
  it("emits resume checkpoints at each stage when onCheckpoint is wired", async () => {
    const checkpoints: DeepChapterGenerationResumeCheckpoint[] = []
    const deps = createDeps()
    await runDeepChapterGeneration(
      residualBaseInput(),
      { onCheckpoint: (cp) => { checkpoints.push(cp) } },
      deps,
    )
    const stages = checkpoints.map((c) => c.stage)
    expect(stages).toContain("after_context")
    expect(stages).toContain("after_task_brief")
    expect(stages).toContain("after_draft")
    expect(stages).toContain("after_review")
    expect(checkpoints[0].originalRequest).toBe("生成第3章")
    expect(checkpoints[0].chapterNumber).toBe(3)
  })

  it("skips the outline thril soft-gate when disabled", async () => {
    const thinking: string[] = []
    const deps = createDeps()
    const result = await runDeepChapterGeneration(
      residualBaseInput({ novelConfig: { ...novelConfig, outlineThrillSoftGateEnabled: false } }),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    expect(thinking.join("\n")).not.toContain("阶段1.2")
  })

  it("flags a FIX-1 spoiler conflict from the outline in the soft-gate log", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const deps = createDeps()
      vi.mocked(deps.buildContextPack).mockResolvedValueOnce({
        ...contextPack,
        outline: "第3章：凶手就是屋主。主角在雨夜旧屋发现第一条线索，结尾留下危险钩子。",
      })
      await runDeepChapterGeneration(residualBaseInput(), {}, deps)
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("outline thril soft-gate: FIX-1 conflict cue")
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("keeps generation alive when the outline thril soft-gate throws", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const deps = createDeps()
      vi.mocked(runOutlineThrillSoftGate).mockImplementationOnce(() => { throw new Error("soft gate boom") })
      const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
      expect(result.finalContent).toContain("最终去AI味正文")
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("outline thril soft-gate failed (non-fatal)")
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("skips the post-draft StateDelta light-check when disabled", async () => {
    const deps = createDeps()
    const result = await runDeepChapterGeneration(
      residualBaseInput({ novelConfig: { ...novelConfig, stateDeltaLightCheckEnabled: false } }),
      {},
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
  })

  it("reports many state-delta issues with the truncated issue list", async () => {
    const structuredDelta = {
      inventoryChanges: Array.from({ length: 10 }, (_, i) => ({
        entity: `路人甲${i}`,
        item: `物品${i}`,
        op: "lose" as const,
      })),
    }
    const draftWithDelta = chapterText("初稿正文内容", 3000)
      + "\n```json state-delta\n"
      + JSON.stringify(structuredDelta)
      + "\n```\n"
    const deps = createDeps()
    vi.mocked(deps.streamChat).mockImplementation(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      const prompt = messagesPromptText(messages)
      const content = prompt.includes("简单审查") || prompt.includes("去AI味")
        ? chapterText("最终去AI味正文", 3000)
        : prompt.includes("章节正文")
          ? draftWithDelta
          : "写作任务书内容"
      callbacks.onToken(content)
      callbacks.onDone()
    })
    const thinking: string[] = []
    const result = await runDeepChapterGeneration(
      residualBaseInput(),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    expect(thinking.join("\n")).toContain("发现 10 条状态提示")
    expect(thinking.join("\n")).toContain("另有 2 条")
  })

  it("degrades gracefully when character-states.json is corrupt (non-ENOENT rethrow)", async () => {
    mockStoreFile("character-states.json", "{broken json")
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const blockingIssue: NovelReviewResult = {
        severity: "error",
        type: "plot",
        message: "没有承接上一章门缝声。",
        evidence: "",
        relatedMemory: "",
        suggestion: "",
      }
      const deps = createDeps([[blockingIssue], [blockingIssue]])
      const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
      // loadCharacterStates 解析失败 rethrow → StateDelta 轻检记录失败日志。
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("StateDelta light-check failed")
      // 修复循环 retryCount>0 时 checkContinuityCritical 的 loader .catch 同样降级。
      expect(result.manualReviewRequired).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("runs previous-chapters analysis for later chapters when enabled", async () => {
    vi.mocked(analyzePreviousChapters).mockResolvedValueOnce("前3章分析：主角收到匿名信，抵达旧城区。")
    const thinking: string[] = []
    const deps = createDeps()
    const result = await runDeepChapterGeneration(
      residualBaseInput({ novelConfig: { ...novelConfig, deepPreviousChaptersAnalysis: true } }),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    expect(thinking.join("\n")).toContain("阶段0：前情分析")
    expect(thinking.join("\n")).toContain("已完成前情分析")
    expect(thinking.join("\n")).toContain("前3章分析：主角收到匿名信")
  })

  it("continues when previous-chapters analysis fails", async () => {
    vi.mocked(analyzePreviousChapters).mockRejectedValueOnce(new Error("analysis stalled"))
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const deps = createDeps()
      const result = await runDeepChapterGeneration(
        residualBaseInput({ novelConfig: { ...novelConfig, deepPreviousChaptersAnalysis: true } }),
        {},
        deps,
      )
      expect(result.finalContent).toContain("最终去AI味正文")
      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("前情分析失败")
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("continues when community summary generation fails (non-blocking)", async () => {
    vi.mocked(generateCommunitySummariesForChapter).mockRejectedValueOnce(new Error("wiki graph stalled"))
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const deps = createDeps()
      const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
      expect(result.finalContent).toContain("最终去AI味正文")
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("社区摘要生成失败（非阻断）")
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("injects Track B skill hook fragments into the context prompt", async () => {
    vi.mocked(runNovelSkillHooks).mockResolvedValueOnce({
      projectPath: "E:/Novel",
      chapterNumber: 3,
      stage: "pre_write_prompt",
      bag: { promptFragments: ["角色声线提醒：主角保持克制。"], notes: [] },
    } as never)
    const capturedPrompts: string[] = []
    const deps = createDeps()
    vi.mocked(deps.streamChat).mockImplementation(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      const prompt = messagesPromptText(messages)
      capturedPrompts.push(prompt)
      const content = prompt.includes("简单审查") || prompt.includes("去AI味")
        ? chapterText("最终去AI味正文", 3000)
        : prompt.includes("正文")
          ? chapterText("初稿正文内容", 3000)
          : "写作任务书内容"
      callbacks.onToken(content)
      callbacks.onDone()
    })
    const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
    expect(result.finalContent).toContain("最终去AI味正文")
    expect(capturedPrompts.some((p) => p.includes("## Track B skill hooks (pre_write_prompt · soft)"))).toBe(true)
    expect(capturedPrompts.some((p) => p.includes("角色声线提醒"))).toBe(true)
  })

  it("keeps generation alive when pre_write skill hooks soft-fail", async () => {
    vi.mocked(runNovelSkillHooks).mockRejectedValueOnce(new Error("hook crashed"))
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const deps = createDeps()
      const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
      expect(result.finalContent).toContain("最终去AI味正文")
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("pre_write skill hooks soft-failed")
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe("coverage-100: scene breakdown stage (ADR-30 / EPIC-002)", () => {
  it("clears the scene partial when a later full draft succeeds (CORR-107 first-wins + 成功清除)", async () => {
    // CORR-107 修正：scene partial 后初稿完整成功（长初稿 ≥ minChars、无 partial-preserve）
    // 应清除早期 partial，不再误路由 pause；旧断言 partial=true 系残留 bug（初稿未转发 clear），此处按注释语义纠正（等严格度，不弱化）。
    const sceneResult: SceneBreakdownResult = {
      scenes: [
        { sceneId: "scene-1", sceneTitle: "雨夜抵达", location: "旧屋门前", characters: ["主角"], goal: "确认门内动静", tension: "门外脚步声逼近", beat: "紧张" },
        { sceneId: "scene-2", sceneTitle: "发现锈钥匙", location: "屋内", characters: ["主角", "小晴"], goal: "找到线索", tension: "第二把钥匙出现", beat: "转折" },
      ],
      partial: true,
      partialReason: "transport stalled mid-scene",
      tokenCost: 1234,
      latencyMs: 5678,
    }
    vi.mocked(runSceneBreakdown).mockResolvedValueOnce(sceneResult)
    const thinking: string[] = []
    const checkpoints: DeepChapterGenerationResumeCheckpoint[] = []
    const deps = createDeps()
    const result = await runDeepChapterGeneration(
      residualBaseInput({ novelConfig: { ...novelConfig, sceneBreakdownEnabled: true } }),
      {
        onThinking: (c) => thinking.push(c),
        onCheckpoint: (cp) => { checkpoints.push(cp) },
      },
      deps,
    )
    // CORR-107：后续完整成功 supersede 早期 partial → complete 路由（partial=false），不再误留 scene 残留。
    expect(result.partial).toBe(false)
    expect(result.partialReason).toBeNull()
    expect(thinking.join("\n")).toContain("阶段1.5：场景拆解")
    expect(thinking.join("\n")).toContain("已完成场景拆解（2个场景，部分保留）")
    expect(checkpoints.some((c) => c.stage === "after_scene_breakdown")).toBe(true)
    expect(vi.mocked(persistSceneBreakdownDraft)).toHaveBeenCalledWith("E:/Novel", "3", sceneResult)
  })

  it("skips stage 1.5 when the breakdown call throws (non-blocking)", async () => {
    vi.mocked(runSceneBreakdown).mockRejectedValueOnce(new Error("scene boom"))
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const deps = createDeps()
      const result = await runDeepChapterGeneration(
        residualBaseInput({ novelConfig: { ...novelConfig, sceneBreakdownEnabled: true } }),
        {},
        deps,
      )
      expect(result.finalContent).toContain("最终去AI味正文")
      expect(result.partial).toBe(false)
      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("场景拆解失败（非阻断，跳过阶段1.5）")
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("continues when scene breakdown persistence fails (non-blocking)", async () => {
    vi.mocked(runSceneBreakdown).mockResolvedValueOnce({
      scenes: [{ sceneId: "scene-1", sceneTitle: "雨夜抵达", location: "旧屋门前", characters: ["主角"], goal: "确认动静", tension: "逼近", beat: "紧张" }],
    })
    vi.mocked(persistSceneBreakdownDraft).mockRejectedValueOnce(new Error("persist boom"))
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const deps = createDeps()
      const result = await runDeepChapterGeneration(
        residualBaseInput({ novelConfig: { ...novelConfig, sceneBreakdownEnabled: true } }),
        {},
        deps,
      )
      expect(result.finalContent).toContain("最终去AI味正文")
      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("场景拆解持久化失败（非阻断）")
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("skips scene persistence when the breakdown yields no scenes", async () => {
    // mockReset 清空前序用例的 once 队列与调用记录，避免陈旧状态被本用例消费
    vi.mocked(runSceneBreakdown).mockReset()
    vi.mocked(runSceneBreakdown).mockResolvedValue({ scenes: [] })
    vi.mocked(persistSceneBreakdownDraft).mockReset()
    vi.mocked(persistSceneBreakdownDraft).mockResolvedValue(undefined)
    const deps = createDeps()
    const result = await runDeepChapterGeneration(
      residualBaseInput({ novelConfig: { ...novelConfig, sceneBreakdownEnabled: true } }),
      {},
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    expect(vi.mocked(persistSceneBreakdownDraft)).not.toHaveBeenCalled()
  })
})

describe("coverage-100: task brief / draft edge paths", () => {
  it("appends the residual structure plan to the generated task brief", async () => {
    const deps = createDeps()
    const result = await runDeepChapterGeneration(
      residualBaseInput({ residualOverallMedian: 9.2 }),
      {},
      deps,
    )
    expect(result.taskBrief).toContain("【ChapterStructurePlan")
  })

  it("Wave 3: planningPlan 注入【本章确定性范围】块（marker 守卫防重复）", async () => {
    const deps = createDeps()
    const plan = {
      chapterNumber: 3,
      generatedAt: "2026-08-18T00:00:00.000Z",
      foreshadowing: {
        status: "ok" as const,
        report: {
          debtScore: 12,
          totalUnresolved: 1,
          criticalCount: 1,
          warningCount: 0,
          thresholds: { plantedStale: 5, advancedStale: 10, densityLimit: 5 },
          items: [
            {
              id: "f1",
              name: "青铜古戒",
              description: "",
              status: "planted" as const,
              plantedChapter: 2,
              chaptersSincePlanted: 1,
              debtLevel: "critical" as const,
            },
          ],
        },
        overdueFindings: [],
      },
      characters: {
        status: "ok" as const,
        items: [
          {
            name: "林动",
            lastSeenChapter: 2,
            inCurrentOutline: true,
            chaptersSinceSeen: 1,
          },
        ],
      },
      threads: {
        status: "ok" as const,
        items: [],
        openCount: 0,
      },
      summary: { debtScore: 12, criticalForeshadowing: 1, openThreads: 0, charactersDue: 0 },
    }
    const result = await runDeepChapterGeneration(
      residualBaseInput({ planningPlan: plan }),
      {},
      deps,
    )
    expect(result.taskBrief).toContain("【本章确定性范围】")
    expect(result.taskBrief).toContain("青铜古戒")
    // 注入点守卫：resume 检查点已含预填块时不二次注入（append-only 语义）
    const again = await runDeepChapterGeneration(
      residualBaseInput({ planningPlan: plan }),
      {},
      deps,
    )
    expect(again.taskBrief.split("【本章确定性范围】").length - 1).toBe(1)
  })

  it("Wave 3: planningPlan 缺省 → task-brief 零行为变化（fail-open）", async () => {
    const deps = createDeps()
    const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
    expect(result.taskBrief).not.toContain("【本章确定性范围】")
  })

  it("expands a short recovery rewrite after meta-draft correction", async () => {
    const prompts: string[] = []
    const expandedDraft = chapterText("扩写后正文", 3000)
    const finalPolished = chapterText("最终去AI味正文", 3000)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        prompts.push(prompt)
        const content = prompt.includes("简单审查") || prompt.includes("去AI味")
          ? finalPolished
          : prompt.includes("错误草稿（仅用于识别错误模式")
            ? chapterText("纠偏短稿", 100)
            : prompt.includes("扩写补足")
              ? expandedDraft
              : prompt.includes("章节正文")
                // 长元文本（非重复句，避免重复尾检测截断）：长度达标跳过扩写，且 [N] 前缀触发阶段3.5 草稿纠偏
                ? "[N]\n" + Array.from({ length: 800 }, (_, i) => `请补充第${i}句话。`).join("")
                : "写作任务书内容"
        callbacks.onToken(content)
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []
    const result = await runDeepChapterGeneration(
      residualBaseInput(),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.draftContent).toBe(expandedDraft)
    expect(result.finalContent).toBe(finalPolished)
    expect(prompts.some((p) => p.includes("扩写补足"))).toBe(true)
    expect(thinking.join("\n")).toContain("纠偏后正文约")
  })

  it("announces the skipped review stage when AI review is disabled", async () => {
    const thinking: string[] = []
    const deps = createDeps()
    const result = await runDeepChapterGeneration(
      residualBaseInput({ novelConfig: { ...novelConfig, deepChapterReview: false } }),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    expect(thinking.join("\n")).toContain("阶段4-5：已跳过审稿与返修")
    expect(deps.reviewChapter).not.toHaveBeenCalled()
  })
})

describe("coverage-100: fix-loop guards (emotion CB / continuity critical / regression)", () => {
  const blockingIssue: NovelReviewResult = {
    severity: "error",
    type: "plot",
    message: "没有承接上一章门缝声。",
    evidence: "初稿正文内容",
    relatedMemory: "上一章结尾",
    suggestion: "补上门缝声的承接。",
  }

  it("hands off to manual review when the emotion-ledger circuit breaker trips", async () => {
    mockStoreFile("emotion-ledger.json", {
      entries: [{
        characterName: "主角",
        netValue: -1,
        valence: -1,
        arousal: -1,
        dominance: -1,
        lastUpdatedChapter: 3,
        history: [{ chapter: 2, delta: -0.4, reason: "承压" }],
      }],
      lastUpdated: "",
    })
    const deps = createDeps([[blockingIssue], [blockingIssue]])
    const thinking: string[] = []
    const result = await runDeepChapterGeneration(
      residualBaseInput(),
      {
        onThinking: (c) => thinking.push(c),
        onCheckpoint: () => {},
      },
      deps,
    )
    expect(result.manualReviewRequired).toBe(true)
    expect(result.decisionGates.overall).toBe("manual_review")
    expect(thinking.join("\n")).toContain("阶段5.5：情绪债务熔断转人工")
  })

  it("hands off to manual review on mechanical continuity critical findings", async () => {
    mockStoreFile("foreshadowing-tracker.json", {
      items: [{
        id: "f1",
        name: "锈钥匙",
        description: "旧屋锈钥匙",
        status: "planted",
        plantedChapter: 1,
        advancedChapters: [],
        relatedCharacters: ["主角"],
        relatedEvents: [],
        notes: "",
      }],
      lastUpdated: "",
    })
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const deps = createDeps([[blockingIssue], [blockingIssue]])
      const thinking: string[] = []
      const result = await runDeepChapterGeneration(
        residualBaseInput({ chapterNumber: 8 }),
        {
          onThinking: (c) => thinking.push(c),
          onCheckpoint: () => {},
        },
        deps,
      )
      expect(result.manualReviewRequired).toBe(true)
      expect(result.decisionGates.overall).toBe("manual_review")
      expect(thinking.join("\n")).toContain("阶段5.5：连续性机械 critical 转人工")
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("critical continuity findings, manual handoff")
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("rolls back a regressed revision to the previous candidate", async () => {
    const deps = createDeps([[blockingIssue], []])
    const highSlopRevision = Array.from(
      { length: 120 },
      (_, idx) => `第${idx + 1}段：综上所述，然而，值得注意的是，这一切都显得理所当然。`,
    ).join("\n")
    vi.mocked(deps.streamChat).mockImplementation(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      const prompt = messagesPromptText(messages)
      const content = prompt.includes("简单审查") || prompt.includes("去AI味")
        ? chapterText("最终去AI味正文", 3000)
        : prompt.includes("返修")
          ? highSlopRevision
          : prompt.includes("正文")
            ? chapterText("干净初稿正文", 3000)
            : "写作任务书内容"
      callbacks.onToken(content)
      callbacks.onDone()
    })
    const thinking: string[] = []
    const result = await runDeepChapterGeneration(
      residualBaseInput(),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.revised).toBe(true)
    expect(result.retryCount).toBe(3)
    expect(result.manualReviewRequired).toBe(true)
    expect(deps.reviewChapter).toHaveBeenCalledTimes(1)
    expect(thinking.join("\n")).toContain("阶段5：返修退化回退")
    expect(thinking.join("\n")).toContain("跳过无效复审")
  })
})

describe("coverage-100: Track B literary polish (阶段5.7)", () => {
  function polishDeps(polishedContent: string): DeepChapterGenerationDeps {
    const reviewWarning: NovelReviewResult = {
      severity: "warning",
      type: "thrill",
      message: "爽点密度偏弱",
      evidence: "初稿正文内容",
      relatedMemory: "",
      suggestion: "强化章末钩。",
    }
    const deps = createDeps([[reviewWarning], [reviewWarning]])
    vi.mocked(deps.streamChat).mockImplementation(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      const prompt = messagesPromptText(messages)
      const content = prompt.includes("简单审查") || prompt.includes("去AI味")
        ? chapterText("最终去AI味正文", 3000)
        : prompt.includes("多目标护栏")
          ? polishedContent
          : prompt.includes("正文")
            ? chapterText("初稿正文内容", 3000)
            : "写作任务书内容"
      callbacks.onToken(content)
      callbacks.onDone()
    })
    return deps
  }

  it("accepts a clean polish pass under the multi-objective guard", async () => {
    const thinking: string[] = []
    const deps = polishDeps(chapterText("抛光后正文", 3000))
    const result = await runDeepChapterGeneration(
      residualBaseInput({ novelConfig: { ...novelConfig, literaryPolishAfterGate: true } }),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.revised).toBe(true)
    expect(thinking.join("\n")).toContain("阶段5.7：Track B 文学抛光")
    expect(thinking.join("\n")).toContain("阶段5.7：Track B 多目标通过")
  })

  it("rejects a FIX-1-violating polish and keeps the gated draft", async () => {
    const thinking: string[] = []
    const deps = polishDeps(chapterText("抛光后正文", 3000) + "\n最终存活者是屋主。")
    const result = await runDeepChapterGeneration(
      residualBaseInput({ novelConfig: { ...novelConfig, literaryPolishAfterGate: true } }),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.revised).toBe(false)
    expect(thinking.join("\n")).toContain("阶段5.7：文学抛光回退")
    expect(thinking.join("\n")).toContain("（FIX-1）")
  })

  it("runs a residual structure-first polish when the campaign opts in", async () => {
    const thinking: string[] = []
    // reviewChapter 返回空 → 无 thril/pacing 告警；residualOptIn 命中后
    // literaryIssues 为空 → 走「Residual structure 抛光」消息分支
    const deps = createDeps()
    vi.mocked(deps.streamChat).mockImplementation(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      const prompt = messagesPromptText(messages)
      const content = prompt.includes("简单审查") || prompt.includes("去AI味")
        ? chapterText("最终去AI味正文", 3000)
        : prompt.includes("多目标护栏")
          ? chapterText("抛光后正文", 3000)
          : prompt.includes("正文")
            ? chapterText("初稿正文内容", 3000)
            : "写作任务书内容"
      callbacks.onToken(content)
      callbacks.onDone()
    })
    const result = await runDeepChapterGeneration(
      residualBaseInput({ residualOverallMedian: 9.2 }),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.revised).toBe(true)
    expect(thinking.join("\n")).toContain("阶段5.7：Residual structure 抛光")
    expect(result.taskBrief).toContain("【ChapterStructurePlan")
  })
})

describe("coverage-100: collectModelText streaming paths", () => {
  it("flushes reasoning tokens for progress display when content is empty", async () => {
    let callIndex = 0
    const deps = createDeps()
    vi.mocked(deps.streamChat).mockImplementation(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      callIndex += 1
      if (callIndex === 1) {
        callbacks.onReasoningToken?.("推理内容".repeat(80))
        callbacks.onDone()
        return
      }
      const prompt = messagesPromptText(messages)
      const content = prompt.includes("简单审查") || prompt.includes("去AI味")
        ? chapterText("最终去AI味正文", 3000)
        : prompt.includes("正文")
          ? chapterText("初稿正文内容", 3000)
          : "写作任务书内容"
      callbacks.onToken(content)
      callbacks.onDone()
    })
    const thinking: string[] = []
    const result = await runDeepChapterGeneration(
      residualBaseInput(),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    expect(thinking.join("\n")).toContain("推理内容".repeat(80))
  })

  it("stops streaming immediately when the user cancels mid-token", async () => {
    const controller = new AbortController()
    const deps = createDeps()
    vi.mocked(deps.streamChat).mockImplementation(async (_c: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
      callbacks.onToken("前段内容")
      controller.abort()
      callbacks.onToken("abort 后 token")
      callbacks.onReasoningToken?.("abort 后推理")
      callbacks.onToken("再次 token")
      callbacks.onDone()
    })
    await expect(runDeepChapterGeneration(
      residualBaseInput(),
      {},
      deps,
      controller.signal,
    )).rejects.toThrow("已停止生成")
  })
})

describe("coverage-100: resume / thinking formatting", () => {
  it("resumes from an after_revision checkpoint without re-running earlier stages", async () => {
    const deps = createDeps()
    const result = await runDeepChapterGeneration(
      {
        ...residualBaseInput(),
        resumeCheckpoint: {
          version: 1,
          originalRequest: "生成第3章",
          chapterNumber: 3,
          stage: "after_revision",
          taskBrief: "写作任务书内容",
          draftContent: chapterText("已返修草稿", 3000),
          reviewResults: [],
          currentContent: chapterText("返修后内容", 3000),
          retryCount: 1,
        },
      },
      {},
      deps,
    )
    expect(result.revised).toBe(true)
    expect(result.finalContent).toContain("最终去AI味正文")
  })
  it.each([
    { stage: "after_review", pending: undefined, reviewCalls: 0 },
    { stage: "after_revision", pending: undefined, reviewCalls: 1 },
    { stage: "after_revision", pending: false, reviewCalls: 0 },
    { stage: "after_revision", pending: true, reviewCalls: 1 },
  ] as const)("resumes the selected revision at $stage (pending: $pending)", async ({ stage, pending, reviewCalls }) => {
    const deps = createDeps()
    const repaired = chapterText("Selected revision marker", 3000)
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "Draft chapter 3",
      chapterNumber: 3,
      stage,
      taskBrief: "The chapter brief",
      draftContent: chapterText("Superseded initial marker", 3000),
      currentContent: repaired,
      revisionReviewPending: pending,
      reviewResults: [],
      decisionGates: buildDecisionGates([], 1),
      retryCount: 1,
    }

    const result = await runDeepChapterGeneration(
      residualBaseInput({ novelConfig: { ...novelConfig, deepChapterReview: true }, resumeCheckpoint: checkpoint }),
      {},
      deps,
    )

    expect(result.revised).toBe(true)
    expect(result.finalConsistencyReviewed).toBeUndefined()
    expect(deps.reviewChapter).toHaveBeenCalledTimes(reviewCalls)
    const calls = vi.mocked(deps.streamChat).mock.calls
    const finalPrompt = messagesPromptText(calls[calls.length - 1][1])
    expect(finalPrompt).toContain("Selected revision marker")
    expect(finalPrompt).not.toContain("Superseded initial marker")
  })

  it("surfaces character-consistency issues in the stage-4 thinking with severity labels", async () => {
    const deps = createDeps([
      [
        { severity: "warning", type: "character_consistency", message: "主角认知越界", evidence: "", relatedMemory: "", suggestion: "" },
        { severity: "info", type: "plot", message: "节奏提示", evidence: "", relatedMemory: "", suggestion: "" },
      ],
    ])
    const thinking: string[] = []
    const result = await runDeepChapterGeneration(
      residualBaseInput(),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    const joined = thinking.join("\n")
    expect(joined).toContain("【角色命中记忆库报告】")
    expect(joined).toContain("[提醒] 主角认知越界")
    expect(joined).toContain("[信息] 节奏提示")
  })

  it("truncates long context fields in the stage-1 thinking", async () => {
    const deps = createDeps()
    vi.mocked(deps.buildContextPack).mockResolvedValueOnce({
      ...contextPack,
      chapterGoal: "长目标".repeat(120),
      characterStates: "长状态".repeat(120),
    })
    const thinking: string[] = []
    const result = await runDeepChapterGeneration(
      residualBaseInput(),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    const joined = thinking.join("\n")
    expect(joined).toContain("章节目标：")
    expect(joined).toContain("人物状态：")
    expect(joined).toContain("...")
  })

  it("shows golden-three hints for chapter_only output mode", async () => {
    const thinking: string[] = []
    const deps = createDeps()
    const result = await runDeepChapterGeneration(
      {
        ...residualBaseInput(),
        goldenThreeChapter: {
          enabled: true,
          targetChapter: 1,
          outputMode: "chapter_only",
          requestedFirstThree: false,
        },
      },
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    expect(thinking.join("\n")).toContain("当前按黄金三章规则生成第1章正文")
  })
})

describe("coverage-100: continuity engine degraded paths", () => {
  it("degrades the override-store load inside the precheck (non-fatal)", async () => {
    vi.mocked(loadContinuityOverrides).mockRejectedValueOnce(new Error("override load failed"))
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const deps = createDeps()
      const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
      expect(result.finalContent).toContain("最终去AI味正文")
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("override store load degraded")
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("degrades the precheck when the continuity engine throws", async () => {
    vi.mocked(checkContinuity).mockImplementationOnce(() => { throw new Error("engine boom") })
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const deps = createDeps()
      const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
      expect(result.finalContent).toContain("最终去AI味正文")
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("precheck degraded")
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("degrades override load and engine errors inside the fix-loop critical check", async () => {
    // 调用序：precheck(1) → stage-4 preflight(2) → re-review preflight(3) → critical(4)。
    // loadContinuityOverrides 前 4 次全部 reject：precheck 与 critical 的 catch 均覆盖。
    vi.mocked(loadContinuityOverrides).mockRejectedValueOnce(new Error("o1"))
      .mockRejectedValueOnce(new Error("o2"))
      .mockRejectedValueOnce(new Error("o3"))
      .mockRejectedValueOnce(new Error("o4"))
    let engineCalls = 0
    vi.mocked(checkContinuity).mockImplementation((() => {
      engineCalls += 1
      if (engineCalls === 4) throw new Error("critical engine boom")
      return []
    }) as never)
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const blockingIssue: NovelReviewResult = {
        severity: "error",
        type: "plot",
        message: "阻断问题",
        evidence: "",
        relatedMemory: "",
        suggestion: "",
      }
      const deps = createDeps([[blockingIssue], [blockingIssue], []])
      const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
      // DEF-007: fix-loop 关键连续性检查引擎异常按 fail-closed 触发熔断转人工，禁止跳过检查进入润色。
      expect(result.manualReviewRequired).toBe(true)
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("override store load degraded")
      expect(logged).toContain("critical check failed (fail-closed)")
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe("coverage-100: runFullReviewWithSixDim guards", () => {
  it("cascade-aborts the 6-dim review when reviewChapter throws", async () => {
    const reviewChapter = vi.fn(async () => { throw new Error("review stalled") })
    const runSixDim = vi.fn(async () => ({}))
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter,
      runSixDimensionReview: runSixDim,
      streamChat: vi.fn(async () => {}),
    }
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      await expect(runFullReviewWithSixDim(
        "章节正文内容",
        3,
        "E:/Novel",
        deps,
        undefined,
        contextPack,
        {},
      )).rejects.toThrow("review stalled")
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("6-dimension review aborted after reviewChapter failure")
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("logs the continuity short-circuit signal when mechanical findings and 6-dim continuity coexist", async () => {
    const reviewChapter = vi.fn(async () => [
      {
        severity: "info",
        type: "consistency_mechanical",
        message: "机械预检发现 dormant_thread",
        evidence: "",
        relatedMemory: "",
        suggestion: "",
      },
    ] as NovelReviewResult[])
    const runSixDim = vi.fn(async () => ({
      continuity: {
        dimensionKey: "continuity" as const,
        score: 90,
        status: "pass" as const,
        summary: "连续性通过",
        thinking: "",
        issues: [],
      },
    }))
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter,
      runSixDimensionReview: runSixDim,
      streamChat: vi.fn(async () => {}),
    }
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const { reviewResults, dimensionResults } = await runFullReviewWithSixDim(
        "章节正文内容",
        3,
        "E:/Novel",
        deps,
        undefined,
        contextPack,
        {},
      )
      expect(reviewResults.some((r) => r.type === "consistency_mechanical")).toBe(true)
      expect(dimensionResults.continuity).toBeDefined()
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("ISS-20260719-002 continuity 短路接线运行信号")
    } finally {
      warnSpy.mockRestore()
    }
  })
})

// ═════════════════════════════════════════════════════════════════════════
// 覆盖率 100% 攻坚补充用例（f5 战役）：剩余可达分支补齐。只新增用例 + 最小
// 修改既有用例的 callbacks（补 onCheckpoint 以评估 checkpoint 三元表达式）。
// 断言全部对照真实实现；确不可达分支不进用例（另记录清单）。
// ═════════════════════════════════════════════════════════════════════════

describe("coverage-100-f5: runFullReviewWithSixDim error-path guards", () => {
  function sixDimDeps(overrides: {
    reviewChapter?: DeepChapterGenerationDeps["reviewChapter"]
    runSixDim?: DeepChapterGenerationDeps["runSixDimensionReview"]
  }): DeepChapterGenerationDeps {
    return {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: overrides.reviewChapter ?? (async () => [] as NovelReviewResult[]),
      runSixDimensionReview: overrides.runSixDim,
      streamChat: vi.fn(async () => {}),
    }
  }

  it("logs a non-Error reviewChapter throw via String(err) and rethrows it", async () => {
    const deps = sixDimDeps({ reviewChapter: vi.fn(async () => { throw "plain string failure" }) })
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      await expect(runFullReviewWithSixDim(
        "章节正文内容", 3, "E:/Novel", deps, undefined, contextPack, {},
      )).rejects.toBe("plain string failure")
      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("plain string failure")
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("coalesces a null reviewChapter result into an empty reviewResults array", async () => {
    const deps = sixDimDeps({ reviewChapter: vi.fn(async () => null as never) })
    const { reviewResults, dimensionResults } = await runFullReviewWithSixDim(
      "章节正文内容", 3, "E:/Novel", deps, undefined, contextPack, {},
    )
    expect(reviewResults).toEqual([])
    expect(dimensionResults).toEqual({})
  })

  it("records a non-Error 6-dim rejection via String(err) as an info finding", async () => {
    const deps = sixDimDeps({ runSixDim: () => Promise.reject("six-dim string failure") })
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const { reviewResults } = await runFullReviewWithSixDim(
        "章节正文内容", 3, "E:/Novel", deps, undefined, contextPack, {},
      )
      expect(reviewResults).toEqual([
        expect.objectContaining({
          severity: "info",
          type: "quality",
          message: "[6-dim review unavailable: six-dim string failure]",
        }),
      ])
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("keeps dimensionResults empty when the 6-dim review resolves an empty object", async () => {
    const deps = sixDimDeps({ runSixDim: () => Promise.resolve({}) })
    const { reviewResults, dimensionResults } = await runFullReviewWithSixDim(
      "章节正文内容", 3, "E:/Novel", deps, undefined, contextPack, {},
    )
    expect(reviewResults).toEqual([])
    expect(dimensionResults).toEqual({})
  })
})

describe("coverage-100-f5: continuity precheck / critical guard variants", () => {
  const override = {
    ref: "character:主角",
    reasonCode: "intentional_death" as const,
    note: "测试覆盖 override 非空分支",
    severity: "warning" as const,
  }

  it("passes a non-empty override store through precheck and critical check", async () => {
    vi.mocked(loadContinuityOverrides).mockResolvedValue({ overrides: [override], lastUpdated: "" })
    const blockingIssue: NovelReviewResult = {
      severity: "error",
      type: "plot",
      message: "阻断问题",
      evidence: "",
      relatedMemory: "",
      suggestion: "",
    }
    const deps = createDeps([[blockingIssue], [blockingIssue], []])
    const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
    expect(result.finalContent).toContain("最终去AI味正文")
  })

  it("degrades override-store load that rejects with a plain string", async () => {
    vi.mocked(loadContinuityOverrides).mockRejectedValue("override string failure")
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const deps = createDeps()
      const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
      expect(result.finalContent).toContain("最终去AI味正文")
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("override string failure")
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe("coverage-100-f5: undefined chapterNumber run (?? fallbacks)", () => {
  it("runs the whole chain with chapterNumber undefined (ch? / ??0 / ??'' fallbacks)", async () => {
    const blockingIssue: NovelReviewResult = {
      severity: "error",
      type: "plot",
      message: "阻断问题",
      evidence: "",
      relatedMemory: "",
      suggestion: "",
    }
    const thinking: string[] = []
    const deps = createDeps([[blockingIssue], [blockingIssue], []])
    const result = await runDeepChapterGeneration(
      residualBaseInput({
        chapterNumber: undefined,
        novelConfig: { ...novelConfig, sceneBreakdownEnabled: true },
      }),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    expect(thinking.join("\n")).toContain("目标章节：从用户请求中识别")
    expect(result.retryCount).toBeGreaterThan(0)
  })
})

describe("coverage-100-f5: state-delta light check branch variants", () => {
  it("uses the heuristic extraction source when the draft has no structured JSON block", async () => {
    const thinking: string[] = []
    const deps = createDeps()
    const result = await runDeepChapterGeneration(
      residualBaseInput(),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    const joined = thinking.join("\n")
    // 真实实现：无结构化块 → heuristic 源（0 条告警时输出「无状态告警。」）
    expect(joined).toContain("阶段3.7：StateDelta 轻检")
    expect(joined).toContain("无状态告警")
  })

  it("reports 1-8 state-delta issues with Track A blocking enabled", async () => {
    const structuredDelta = {
      inventoryChanges: [
        { entity: "主角", item: "锈钥匙", op: "gain" as const },
        { entity: "主角", item: "旧信", op: "gain" as const },
      ],
    }
    const draftWithDelta = chapterText("初稿正文内容", 3000)
      + "\n```json state-delta\n"
      + JSON.stringify(structuredDelta)
      + "\n```\n"
    const deps = createDeps()
    vi.mocked(deps.streamChat).mockImplementation(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      const prompt = messagesPromptText(messages)
      const content = prompt.includes("简单审查") || prompt.includes("去AI味")
        ? chapterText("最终去AI味正文", 3000)
        : prompt.includes("章节正文")
          ? draftWithDelta
          : "写作任务书内容"
      callbacks.onToken(content)
      callbacks.onDone()
    })
    const thinking: string[] = []
    const result = await runDeepChapterGeneration(
      residualBaseInput({ novelConfig: { ...novelConfig, stateDeltaBlocksTrackA: true } }),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    const joined = thinking.join("\n")
    expect(joined).toContain("可阻断 Track A")
    expect(joined).not.toContain("另有")
  })

  it("defaults missing store.characters via ?? [] in the light check", async () => {
    mockStoreFile("character-states.json", {})
    const deps = createDeps()
    const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
    expect(result.finalContent).toContain("最终去AI味正文")
  })

  it("labels the extraction source as skipped when the draft is empty", async () => {
    const deps = createDeps()
    vi.mocked(deps.streamChat).mockImplementation(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      const prompt = messagesPromptText(messages)
      const content = prompt.includes("简单审查") || prompt.includes("去AI味")
        ? chapterText("最终去AI味正文", 3000)
        : prompt.includes("正文")
          ? "" // 初稿与扩写都产出空内容 → 空草稿 light check（source=empty → 「跳过」）
          : "写作任务书内容"
      callbacks.onToken(content)
      callbacks.onDone()
    })
    const thinking: string[] = []
    const result = await runDeepChapterGeneration(
      residualBaseInput(),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    expect(thinking.join("\n")).toContain("抽取源：跳过")
  })
})

describe("coverage-100-f5: context assembly degraded paths (String(err))", () => {
  it("runs previous-chapters analysis with an empty result (no thinking)", async () => {
    // analyzePreviousChapters 默认 mock 返回 "" → if(previousChaptersAnalysis) false 分支
    const thinking: string[] = []
    const deps = createDeps()
    const result = await runDeepChapterGeneration(
      residualBaseInput({
        chapterNumber: 3,
        novelConfig: { ...novelConfig, deepPreviousChaptersAnalysis: true },
      }),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    expect(thinking.join("\n")).not.toContain("已完成前情分析")
  })

  it("logs a string previous-chapters failure via String(err)", async () => {
    vi.mocked(analyzePreviousChapters).mockRejectedValueOnce("previous chapters boom")
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const deps = createDeps()
      const result = await runDeepChapterGeneration(
        residualBaseInput({
          chapterNumber: 3,
          novelConfig: { ...novelConfig, deepPreviousChaptersAnalysis: true },
        }),
        {},
        deps,
      )
      expect(result.finalContent).toContain("最终去AI味正文")
      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("previous chapters boom")
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("injects a non-empty community summary into the context prompt", async () => {
    vi.mocked(generateCommunitySummariesForChapter).mockResolvedValueOnce("社区摘要：主角收到第二封信。")
    const deps = createDeps()
    const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
    expect(result.finalContent).toContain("最终去AI味正文")
  })

  it("logs a string community-summary failure via String(err)", async () => {
    vi.mocked(generateCommunitySummariesForChapter).mockRejectedValueOnce("community boom")
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const deps = createDeps()
      const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
      expect(result.finalContent).toContain("最终去AI味正文")
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("community boom")
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("logs a string skill-hooks failure via String(err)", async () => {
    vi.mocked(runNovelSkillHooks).mockRejectedValueOnce("hooks boom")
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const deps = createDeps()
      const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
      expect(result.finalContent).toContain("最终去AI味正文")
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("hooks boom")
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("logs a string context-pack failure via String(err) and continues with empty context", async () => {
    const deps = createDeps()
    vi.mocked(deps.buildContextPack).mockRejectedValueOnce("context boom")
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
      expect(result.finalContent).toContain("最终去AI味正文")
      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("context boom")
    } finally {
      errorSpy.mockRestore()
    }
  })
})

describe("coverage-100-f5: review thinking + outline soft-gate variants", () => {
  it("logs a string outline soft-gate throw via String(err)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const deps = createDeps()
      vi.mocked(runOutlineThrillSoftGate).mockImplementationOnce(() => { throw "soft gate string boom" })
      const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
      expect(result.finalContent).toContain("最终去AI味正文")
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("soft gate string boom")
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("omits the other-issues section when review findings are all character_consistency", async () => {
    const characterIssue: NovelReviewResult = {
      severity: "error",
      type: "character_consistency",
      message: "主角认知越界",
      evidence: "",
      relatedMemory: "",
      suggestion: "",
    }
    const thinking: string[] = []
    const deps = createDeps([[characterIssue], []])
    const result = await runDeepChapterGeneration(
      residualBaseInput(),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    const joined = thinking.join("\n")
    expect(joined).toContain("【角色命中记忆库报告】")
    expect(joined).not.toContain("【其他审查问题】")
  })
})

describe("coverage-100-f5: task brief deterministic fallback / repair loop", () => {
  // 含噪声标记 "---" + ≥2 结构标记 + 长度≥240 → containsPollutedTaskBriefMarkers true
  const pollutedBrief = "---\n"
    + "必须完成：承接门缝声。禁止违背：不揭屋主。角色状态：谨慎。伏笔推进：锈钥匙。结尾钩子：人影。"
      .repeat(8)

  it("switches to the deterministic fallback for a polluted model brief (no resume)", async () => {
    let callIndex = 0
    const deps = createDeps()
    vi.mocked(deps.streamChat).mockImplementation(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      callIndex += 1
      const prompt = messagesPromptText(messages)
      const content = prompt.includes("简单审查") || prompt.includes("去AI味")
        ? chapterText("最终去AI味正文", 3000)
        : callIndex === 1
          ? pollutedBrief
          : prompt.includes("正文")
            ? chapterText("初稿正文内容", 3000)
            : "写作任务书内容"
      callbacks.onToken(content)
      callbacks.onDone()
    })
    const thinking: string[] = []
    const result = await runDeepChapterGeneration(
      residualBaseInput(),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    const joined = thinking.join("\n")
    expect(joined).toContain("检测到任务书已经膨胀成超长章节化说明")
    expect(joined).toContain("这次直接切换到本地结构化 fallback 任务书，绕过额外的阶段2.5 模型调用")
  })

  it("switches to the deterministic fallback on a resume checkpoint with a polluted brief", async () => {
    const deps = createDeps()
    const thinking: string[] = []
    const result = await runDeepChapterGeneration(
      {
        ...residualBaseInput(),
        resumeCheckpoint: {
          version: 1,
          originalRequest: "生成第3章",
          chapterNumber: 3,
          stage: "after_task_brief",
          taskBrief: pollutedBrief,
        },
      },
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    const joined = thinking.join("\n")
    expect(joined).toContain("检测到恢复检查点里的任务书已经漂移成正文或元说明")
    expect(joined).toContain("为避免恢复链再次卡在一次额外的模型纠偏调用")
  })

  it("repairs a narrative task brief up to the attempt cap then falls back locally", async () => {
    let callIndex = 0
    const deps = createDeps()
    vi.mocked(deps.streamChat).mockImplementation(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      callIndex += 1
      const prompt = messagesPromptText(messages)
      const content = prompt.includes("简单审查") || prompt.includes("去AI味")
        ? chapterText("最终去AI味正文", 3000)
        : prompt.includes("[TASK_BRIEF_MARKER]")
          ? "[N]\n修复后仍是正文型任务书，无法直接开写。"
          : callIndex === 1
            ? "[N]\n模型输出了正文型任务书而不是结构化任务书。"
            : prompt.includes("正文")
              ? chapterText("初稿正文内容", 3000)
              : "写作任务书内容"
      callbacks.onToken(content)
      callbacks.onDone()
    })
    const thinking: string[] = []
    const result = await runDeepChapterGeneration(
      residualBaseInput(),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    const joined = thinking.join("\n")
    expect(joined).toContain("检测到任务书不可直接执行，或已经漂移成正文片段")
    expect(joined).toContain("第 2 次重试")
    expect(joined).toContain("模型连续 2 次仍输出正文型任务书")
  })
})

describe("coverage-100-f5: manual-handoff checkpoint ternaries on resume", () => {
  const blockingIssue: NovelReviewResult = {
    severity: "error",
    type: "plot",
    message: "没有承接上一章门缝声。",
    evidence: "初稿正文内容",
    relatedMemory: "上一章结尾",
    suggestion: "补上门缝声的承接。",
  }
  const emotionStore = {
    entries: [{
      characterName: "主角",
      netValue: -1,
      valence: -1,
      arousal: -1,
      dominance: -1,
      lastUpdatedChapter: 3,
      history: [{ chapter: 2, delta: -0.4, reason: "承压" }],
    }],
    lastUpdated: "",
  }

  function afterReviewCheckpoint(retryCount: number): DeepChapterGenerationResumeCheckpoint {
    return {
      version: 1,
      originalRequest: "生成第3章",
      chapterNumber: 3,
      stage: "after_review",
      taskBrief: "写作任务书内容",
      draftContent: chapterText("已审查草稿", 3000),
      reviewResults: [blockingIssue],
      retryCount,
    }
  }

  it("trips the emotion CB with revised=false on resume (after_review checkpoint)", async () => {
    mockStoreFile("emotion-ledger.json", emotionStore)
    const thinking: string[] = []
    const checkpoints: DeepChapterGenerationResumeCheckpoint[] = []
    const deps = createDeps()
    const result = await runDeepChapterGeneration(
      {
        ...residualBaseInput(),
        resumeCheckpoint: afterReviewCheckpoint(1),
      },
      {
        onThinking: (c) => thinking.push(c),
        onCheckpoint: (cp) => { checkpoints.push(cp) },
      },
      deps,
    )
    expect(result.manualReviewRequired).toBe(true)
    expect(thinking.join("\n")).toContain("阶段5.5：情绪债务熔断转人工")
    expect(checkpoints.some((c) => c.stage === "after_review")).toBe(true)
  })

  it("trips the continuity critical handoff with revised=false on resume", async () => {
    // 前序用例（continuity engine degraded paths）可能遗留计数 mockImplementation，
    // 恢复为工厂默认的 pass-through，确保真实引擎从 foreshadowing store 检出 critical。
    vi.mocked(checkContinuity).mockRestore()
    mockStoreFile("foreshadowing-tracker.json", {
      items: [{
        id: "f1",
        name: "锈钥匙",
        description: "旧屋锈钥匙",
        status: "planted",
        plantedChapter: 1,
        advancedChapters: [],
        relatedCharacters: ["主角"],
        relatedEvents: [],
        notes: "",
      }],
      lastUpdated: "",
    })
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const thinking: string[] = []
      const checkpoints: DeepChapterGenerationResumeCheckpoint[] = []
      const deps = createDeps()
      const result = await runDeepChapterGeneration(
        {
          ...residualBaseInput({ chapterNumber: 8 }),
          resumeCheckpoint: afterReviewCheckpoint(1),
        },
        {
          onThinking: (c) => thinking.push(c),
          onCheckpoint: (cp) => { checkpoints.push(cp) },
        },
        deps,
      )
      expect(result.manualReviewRequired).toBe(true)
      expect(thinking.join("\n")).toContain("阶段5.5：连续性机械 critical 转人工")
      expect(checkpoints.some((c) => c.stage === "after_review")).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("reaches the max-retry handoff with revised=false on resume", async () => {
    const thinking: string[] = []
    const deps = createDeps()
    const result = await runDeepChapterGeneration(
      {
        ...residualBaseInput(),
        resumeCheckpoint: afterReviewCheckpoint(3),
      },
      {
        onThinking: (c) => thinking.push(c),
        onCheckpoint: () => {},
      },
      deps,
    )
    expect(result.manualReviewRequired).toBe(true)
    expect(result.decisionGates.overall).toBe("manual_review")
    expect(thinking.join("\n")).toContain("阻断问题在 3 次自动返修后仍未解除")
  })
})

describe("coverage-100-f5: Track B polish branch variants", () => {
  function polishStreamChat(
    deps: DeepChapterGenerationDeps,
    polishResponse: (prompt: string) => string,
  ): void {
    vi.mocked(deps.streamChat).mockImplementation(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      const prompt = messagesPromptText(messages)
      const content = prompt.includes("简单审查") || prompt.includes("去AI味")
        ? chapterText("最终去AI味正文", 3000)
        : prompt.includes("多目标护栏")
          ? polishResponse(prompt)
          : prompt.includes("正文")
            ? chapterText("初稿正文内容", 3000)
            : "写作任务书内容"
      callbacks.onToken(content)
      callbacks.onDone()
    })
  }

  it("skips the polish block entirely when no literary issues and no residual opt-in", async () => {
    const thinking: string[] = []
    const deps = createDeps()
    const result = await runDeepChapterGeneration(
      residualBaseInput({ novelConfig: { ...novelConfig, literaryPolishAfterGate: true } }),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    expect(thinking.join("\n")).not.toContain("阶段5.7：Track B 文学抛光")
  })

  it("runs residual structure polish with mode-only opt-in (median ?? n/a)", async () => {
    const thinking: string[] = []
    const deps = createDeps()
    polishStreamChat(deps, () => chapterText("抛光后正文", 3000))
    const result = await runDeepChapterGeneration(
      residualBaseInput({ residualRewriteMode: "structure_thril_pacing" }),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.revised).toBe(true)
    const joined = thinking.join("\n")
    expect(joined).toContain("阶段5.7：Residual structure 抛光")
    expect(joined).toContain("residualOverallMedian=n/a")
  })

  it("annotates the residual constraint when literary issues coexist with mode-only opt-in", async () => {
    const reviewWarning: NovelReviewResult = {
      severity: "warning",
      type: "thrill",
      message: "爽点密度偏弱",
      evidence: "初稿正文内容",
      relatedMemory: "",
      suggestion: "强化章末钩。",
    }
    const thinking: string[] = []
    const deps = createDeps([[reviewWarning], []])
    polishStreamChat(deps, () => chapterText("抛光后正文", 3000))
    const result = await runDeepChapterGeneration(
      residualBaseInput({ residualRewriteMode: "structure_thril_pacing" }),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.revised).toBe(true)
    const joined = thinking.join("\n")
    expect(joined).toContain("阶段5.7：Track B 文学抛光")
    expect(joined).toContain("（同时启用 residual structure-first 约束）")
  })

  it("keeps the gated draft when the polish pass returns blank output", async () => {
    const reviewWarning: NovelReviewResult = {
      severity: "warning",
      type: "thrill",
      message: "爽点密度偏弱",
      evidence: "初稿正文内容",
      relatedMemory: "",
      suggestion: "强化章末钩。",
    }
    const thinking: string[] = []
    const deps = createDeps([[reviewWarning], []])
    polishStreamChat(deps, () => "   ")
    const result = await runDeepChapterGeneration(
      residualBaseInput({ novelConfig: { ...novelConfig, literaryPolishAfterGate: true } }),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.revised).toBe(false)
    expect(result.finalContent).toContain("最终去AI味正文")
  })

  it("rejects a polish pass that regresses slop without FIX-1 (回退 without （FIX-1）)", async () => {
    const reviewWarning: NovelReviewResult = {
      severity: "warning",
      type: "thrill",
      message: "爽点密度偏弱",
      evidence: "初稿正文内容",
      relatedMemory: "",
      suggestion: "强化章末钩。",
    }
    const thinking: string[] = []
    const deps = createDeps([[reviewWarning], []])
    polishStreamChat(deps, () => chapterText("综上所述，然而，值得注意的是，这一切都显得理所当然。", 3000))
    const result = await runDeepChapterGeneration(
      residualBaseInput({ novelConfig: { ...novelConfig, literaryPolishAfterGate: true } }),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.revised).toBe(false)
    const joined = thinking.join("\n")
    expect(joined).toContain("阶段5.7：文学抛光回退")
    expect(joined).not.toContain("（FIX-1）")
  })

  it("falls back to currentContent when the final polish returns blank", async () => {
    const deps = createDeps()
    vi.mocked(deps.streamChat).mockImplementation(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      const prompt = messagesPromptText(messages)
      const content = prompt.includes("简单审查") || prompt.includes("去AI味")
        ? "   "
        : prompt.includes("正文")
          ? chapterText("初稿正文内容", 3000)
          : "写作任务书内容"
      callbacks.onToken(content)
      callbacks.onDone()
    })
    const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
    expect(result.finalContent).toContain("初稿正文内容")
  })
})

describe("coverage-100-f5: collectModelText remaining guards", () => {
  it("does not flush reasoning while content is already non-empty", async () => {
    let callIndex = 0
    const deps = createDeps()
    vi.mocked(deps.streamChat).mockImplementation(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      callIndex += 1
      if (callIndex === 1) {
        callbacks.onToken("已有正文内容")
        callbacks.onReasoningToken?.("推理内容".repeat(80))
        callbacks.onDone()
        return
      }
      const prompt = messagesPromptText(messages)
      const content = prompt.includes("简单审查") || prompt.includes("去AI味")
        ? chapterText("最终去AI味正文", 3000)
        : prompt.includes("正文")
          ? chapterText("初稿正文内容", 3000)
          : "写作任务书内容"
      callbacks.onToken(content)
      callbacks.onDone()
    })
    const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
    expect(result.finalContent).toContain("最终去AI味正文")
  })

  it("treats a cancelled-request error after a repeat-cutoff as expected (no throw)", async () => {
    let callIndex = 0
    const deps = createDeps()
    vi.mocked(deps.streamChat).mockImplementation(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      callIndex += 1
      if (callIndex === 1) {
        // 触发重复尾检测 → stopStream(cutoffReason)；随后 onError(request cancelled)
        // 真实实现：cutoff 已主动停止流，后续 cancelled 错误视为预期（不抛），
        // 返回截断后的部分内容走 cutoff 最终 flush。
        callbacks.onToken("完全相同的内容".repeat(100))
        callbacks.onError(new Error("request cancelled"))
        callbacks.onDone()
        return
      }
      const prompt = messagesPromptText(messages)
      const content = prompt.includes("简单审查") || prompt.includes("去AI味")
        ? chapterText("最终去AI味正文", 3000)
        : prompt.includes("正文")
          ? chapterText("初稿正文内容", 3000)
          : "写作任务书内容"
      callbacks.onToken(content)
      callbacks.onDone()
    })
    const result = await runDeepChapterGeneration(residualBaseInput(), {}, deps)
    expect(result.finalContent).toContain("最终去AI味正文")
    // 任务书被重复尾检测截断（远短于原始 700 字符）
    expect(result.taskBrief.length).toBeLessThan(300)
  })
})

describe("coverage-100-f5: abort + scene breakdown variants", () => {
  it("aborts before the first LLM stage when the signal is already aborted", async () => {
    const controller = new AbortController()
    controller.abort()
    const deps = createDeps()
    await expect(runDeepChapterGeneration(
      residualBaseInput(),
      {},
      deps,
      controller.signal,
    )).rejects.toThrow("已停止生成")
  })

  it("logs a string scene-breakdown failure via String(err) and continues", async () => {
    vi.mocked(runSceneBreakdown).mockRejectedValueOnce("scene string boom")
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const deps = createDeps()
      const result = await runDeepChapterGeneration(
        residualBaseInput({ novelConfig: { ...novelConfig, sceneBreakdownEnabled: true } }),
        {},
        deps,
      )
      expect(result.finalContent).toContain("最终去AI味正文")
      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("scene string boom")
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("logs a string scene-persistence failure via String(err) and continues", async () => {
    vi.mocked(runSceneBreakdown).mockResolvedValueOnce({
      scenes: [{ sceneId: "scene-1", sceneTitle: "雨夜抵达", location: "旧屋门前", characters: ["主角"], goal: "确认动静", tension: "逼近", beat: "紧张" }],
    })
    vi.mocked(persistSceneBreakdownDraft).mockRejectedValueOnce("persist string boom")
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const deps = createDeps()
      const result = await runDeepChapterGeneration(
        residualBaseInput({ novelConfig: { ...novelConfig, sceneBreakdownEnabled: true } }),
        {},
        deps,
      )
      expect(result.finalContent).toContain("最终去AI味正文")
      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join("\n")
      expect(logged).toContain("persist string boom")
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("renders the non-partial scene summary when onThinking is wired", async () => {
    vi.mocked(runSceneBreakdown).mockResolvedValueOnce({
      scenes: [{ sceneId: "scene-1", sceneTitle: "雨夜抵达", location: "旧屋门前", characters: ["主角"], goal: "确认动静", tension: "逼近", beat: "紧张" }],
    })
    const thinking: string[] = []
    const deps = createDeps()
    const result = await runDeepChapterGeneration(
      residualBaseInput({ novelConfig: { ...novelConfig, sceneBreakdownEnabled: true } }),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(result.finalContent).toContain("最终去AI味正文")
    expect(thinking.join("\n")).toContain("已完成场景拆解（1个场景）")
  })

  it("keeps the first partial reason when a later stage also reports partial", async () => {
    vi.mocked(runSceneBreakdown).mockResolvedValueOnce({
      scenes: [{ sceneId: "scene-1", sceneTitle: "雨夜抵达", location: "旧屋门前", characters: ["主角"], goal: "确认动静", tension: "逼近", beat: "紧张" }],
      partial: true,
      partialReason: "transport stalled mid-scene",
      tokenCost: 1,
      latencyMs: 2,
    })
    const deps = createDeps()
    vi.mocked(deps.streamChat).mockImplementation(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      const prompt = messagesPromptText(messages)
      if (prompt.includes("章节正文")) {
        // 初稿阶段：长内容 + 传输不活跃错误 → partial-preserve → 第二次 notePartial
        callbacks.onToken(chapterText("部分草稿内容", 4000))
        callbacks.onError(new Error("produced no meaningful stream output within 120 seconds"))
        callbacks.onDone()
        return
      }
      const content = prompt.includes("简单审查") || prompt.includes("去AI味")
        ? chapterText("最终去AI味正文", 3000)
        : "写作任务书内容"
      callbacks.onToken(content)
      callbacks.onDone()
    })
    const result = await runDeepChapterGeneration(
      residualBaseInput({ novelConfig: { ...novelConfig, sceneBreakdownEnabled: true } }),
      {},
      deps,
    )
    // 真实实现：first-partial-reason-wins → scene 的 reason 保留（草稿 partial 被忽略）
    expect(result.partial).toBe(true)
    expect(result.partialReason).toContain("scene-breakdown: transport stalled mid-scene")
  })
})

describe("coverage-100-f5: collectLiteraryPolishIssues reachable branch sides", () => {
  const baseFinding = (severity: "error" | "warning" | "info", type: string, message: string) => ({
    severity, type, message, evidence: "", relatedMemory: "", suggestion: "",
  })

  it("drops non-literary warnings from the repair-issue pass (all chain operands false)", () => {
    const gates = {
      consistency: { status: "passed" as const, findings: [baseFinding("warning", "consistency", "非文学警告")] },
      anti_ai: { status: "passed" as const, findings: [] },
      quality: { status: "passed" as const, findings: [] },
      overall: "pass" as const,
    }
    const issues = collectLiteraryPolishIssues(gates as never)
    expect(issues).toHaveLength(0)
  })

  it("matches substring literary types in the repair-issue pass (thrill/pacing/pull/plot)", () => {
    const gates = {
      consistency: { status: "passed" as const, findings: [] },
      anti_ai: { status: "passed" as const, findings: [] },
      quality: {
        status: "passed" as const,
        findings: [
          baseFinding("warning", "thrill-gap", "m1"),
          baseFinding("warning", "pacing-gap", "m2"),
          baseFinding("warning", "pull-gap", "m3"),
          baseFinding("warning", "plot-gap", "m4"),
        ],
      },
      overall: "pass" as const,
    }
    const issues = collectLiteraryPolishIssues(gates as never)
    expect(issues.map((i) => i.message)).toEqual(["m1", "m2", "m3", "m4"])
  })

  it("pulls info-severity literary findings from the quality gate with dedupe (push side)", () => {
    const gates = {
      consistency: { status: "passed" as const, findings: [] },
      anti_ai: { status: "passed" as const, findings: [] },
      quality: {
        status: "passed" as const,
        findings: [
          baseFinding("info", "thrill-gap", "i1"),
          baseFinding("info", "pacing-gap", "i2"),
          baseFinding("info", "pull-gap", "i3"),
          baseFinding("info", "plot-gap", "i4"),
        ],
      },
      overall: "pass" as const,
    }
    const issues = collectLiteraryPolishIssues(gates as never)
    expect(issues.map((i) => i.message)).toEqual(["i1", "i2", "i3", "i4"])
  })
})

describe("coverage-100: applyCachePrefix branch sides", () => {
  it("returns messages unchanged when cachePrefix is absent", () => {
    const msgs: ChatMessage[] = [{ role: "user", content: "hi" }]
    expect(applyCachePrefix(msgs)).toBe(msgs)
  })
  it("splits a user message that starts with the cache prefix", () => {
    const out = applyCachePrefix(
      [{ role: "user", content: "PREFIX-body" }],
      "PREFIX",
    )
    expect(out[0].content).toEqual([
      { type: "text", text: "PREFIX", cacheControl: true },
      { type: "text", text: "-body" },
    ])
  })
  it("leaves non-user messages and non-matching user messages untouched (return message fall-through)", () => {
    const out = applyCachePrefix(
      [
        { role: "assistant", content: "earlier turn" },
        { role: "user", content: "does not start with prefix" },
      ],
      "PREFIX",
    )
    expect(out[0]).toEqual({ role: "assistant", content: "earlier turn" })
    expect(out[1]).toEqual({ role: "user", content: "does not start with prefix" })
  })
})

describe("coverage-100-f6: collectLiteraryPolishIssues continue + type-undefined defensive paths", () => {
  const baseFinding = (severity: "error" | "warning" | "info", type: string, message: string) => ({
    severity, type, message, evidence: "", relatedMemory: "", suggestion: "",
  })

  it("skips error-severity literary findings via the continue guard (severity !== warning && !== info)", () => {
    const gates = {
      consistency: { status: "passed" as const, findings: [] },
      anti_ai: { status: "passed" as const, findings: [] },
      quality: {
        status: "passed" as const,
        findings: [
          baseFinding("error", "thrill-gap", "should be skipped"),
          baseFinding("warning", "pacing-gap", "kept"),
        ],
      },
      overall: "pass" as const,
    }
    const issues = collectLiteraryPolishIssues(gates as never)
    expect(issues.map((i) => i.message)).toEqual(["kept"])
  })

  it("tolerates a finding whose type is undefined (|| '' defensive lower-case)", () => {
    const gates = {
      consistency: { status: "passed" as const, findings: [] },
      anti_ai: { status: "passed" as const, findings: [] },
      quality: {
        status: "passed" as const,
        findings: [
          { ...baseFinding("warning", "thrill", "x"), type: undefined as unknown as string },
        ],
      },
      overall: "pass" as const,
    }
    // type undefined → (type || "") = "" → not literary → skipped (no throw)
    expect(collectLiteraryPolishIssues(gates as never)).toHaveLength(0)
  })
})

describe("coverage-100-f7: runFullReviewWithSixDim cascade-cancel on reviewChapter failure", () => {
  it("aborts an in-flight six-dim review and owns the orphan (terminal .catch fires) when reviewChapter throws", async () => {
    const reviewChapter = vi.fn(async () => { throw new Error("review boom") })
    const runSixDim = vi.fn((args: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        args.signal?.addEventListener("abort", () => reject(new Error("six-dim aborted")))
      }),
    )
    const deps = {
      buildContextPack: vi.fn(async () => ({} as ContextPack)),
      contextPackToPrompt: vi.fn(() => ""),
      reviewChapter,
      runSixDimensionReview: runSixDim as never,
      streamChat: vi.fn(async () => {}),
    } as unknown as DeepChapterGenerationDeps

    await expect(
      runFullReviewWithSixDim("章节内容", 3, "E:/Novel", deps, undefined, {} as ContextPack, {}),
    ).rejects.toThrow("review boom")

    // six-dim was launched (abortable promise) and then cascade-aborted.
    expect(runSixDim).toHaveBeenCalledTimes(1)
    expect(runSixDim.mock.calls[0][0]).toHaveProperty("signal")
  })
})

describe("F-003 retryCountCircuitBreaker 三分支 (双轨并存)", () => {
  it("retryCount < MAX_GATE_RETRY (3) 时 retryCountCircuitBreakerTripped 为 false (不触发)", async () => {
    const blockingIssue: NovelReviewResult = {
      severity: "error",
      type: "character_consistency",
      message: "主角知道了不该知道的信息。",
      evidence: "证据",
      relatedMemory: "",
      suggestion: "修正。",
    }
    // 1 次 blocking 后修复 → 不会触发 retryCount >= 3
    const deps = createDeps([[blockingIssue], []])
    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onCheckpoint: () => {} },
      deps,
    )
    expect(result.retryCount).toBeLessThan(3)
    expect(result.manualReviewRequired).toBe(false)
    expect(result.decisionGates.overall).not.toBe("manual_review")
  })

  it("retryCount >= MAX_GATE_RETRY (3) 时 retryCountCircuitBreaker 触发 SUSPEND (manualReviewRequired)", async () => {
    const blockingIssue: NovelReviewResult = {
      severity: "error",
      type: "character_consistency",
      message: "主角知道了不该知道的信息。",
      evidence: "证据",
      relatedMemory: "",
      suggestion: "修正。",
    }
    const deps = createDeps([
      [blockingIssue],
      [blockingIssue],
      [blockingIssue],
      [blockingIssue],
    ])
    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onCheckpoint: () => {} },
      deps,
    )
    expect(result.manualReviewRequired).toBe(true)
    expect(result.retryCount).toBe(3)
    expect(result.decisionGates.overall).toBe("manual_review")
  })

  it("emotion CB + retryCountCB 双轨同时触发时仍走 manualHandoff (双轨并存不改 manualHandoff)", async () => {
    // retryCount=3 时 retryCountCB 触发, 同时 emotion CB 在 retryCount>0 时也可能触发。
    // 任一路径生效都走 manualHandoff。
    const blockingIssue: NovelReviewResult = {
      severity: "error",
      type: "character_consistency",
      message: "主角知道了不该知道的信息。",
      evidence: "证据",
      relatedMemory: "",
      suggestion: "修正。",
    }
    const deps = createDeps([
      [blockingIssue],
      [blockingIssue],
      [blockingIssue],
      [blockingIssue],
    ])
    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onCheckpoint: () => {} },
      deps,
    )
    expect(result.manualReviewRequired).toBe(true)
    expect(result.retryCount).toBe(3)
    expect(result.decisionGates.overall).toBe("manual_review")
  })

  // ─────────────────────────────────────────────────────────────────────────
  // DEBT-20260822-t34-wiring: watchdog + status-write-merger 接线测试
  // ─────────────────────────────────────────────────────────────────────────
  it("injecting watchdog polls at stage boundaries without snapshotWriter does not throw", async () => {
    const deps = createDeps()
    const watchdog = createWatchdog({ stallTimeoutMs: 99999, now: Date.now() })
    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig,
        watchdog,
      },
      { onCheckpoint: () => {} },
      deps,
    )
    expect(result.finalContent).toBeTruthy()
    // watchdog 被 feedToken 消耗过（token 流处喂入）
    expect(watchdog.lastTokenAtMs).not.toBeNull()
    // watchdog 未触发（stallTimeoutMs 远大于生成时长）
    expect(watchdog.triggered).toBe(false)
  })

  it("injecting snapshotWriter creates merger and does not block normal generation", async () => {
    const deps = createDeps()
    const writtenPayloads: string[] = []
    const snapshotWriter = async (payload: string) => {
      writtenPayloads.push(payload)
    }
    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig,
        snapshotWriter,
      },
      { onCheckpoint: () => {} },
      deps,
    )
    expect(result.finalContent).toBeTruthy()
    // merger 的 drain/flush 在阶段边界/完成时被调用；不阻塞正常生成
    // （payload 内容由调用方决定，generator 只管理 merger 生命周期）
    expect(result.finalContent).toContain("最终去AI味正文")
  })

  it("injecting both watchdog and snapshotWriter works together without breaking generation", async () => {
    const deps = createDeps()
    const watchdog = createWatchdog({ stallTimeoutMs: 99999, now: Date.now() })
    const writtenPayloads: string[] = []
    const snapshotWriter = async (payload: string) => {
      writtenPayloads.push(payload)
    }
    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig,
        watchdog,
        snapshotWriter,
      },
      { onCheckpoint: () => {} },
      deps,
    )
    expect(result.finalContent).toBeTruthy()
    expect(watchdog.lastTokenAtMs).not.toBeNull()
    expect(watchdog.triggered).toBe(false)
    expect(result.finalContent).toContain("最终去AI味正文")
  })

  it("watchdog feedToken is called on each stream token (watchdog.lastTokenAtMs advances)", async () => {
    const deps = createDeps()
    const startMs = Date.now()
    const watchdog = createWatchdog({ stallTimeoutMs: 99999, now: startMs })
    await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig,
        watchdog,
      },
      { onCheckpoint: () => {} },
      deps,
    )
    // lastTokenAtMs 应在 startMs 之后（token 流已喂入）
    expect(watchdog.lastTokenAtMs).toBeGreaterThanOrEqual(startMs)
    // triggerCount 保持 0（未触发卡死）
    expect(watchdog.triggerCount).toBe(0)
  })

  it("pollWatchdog at stage boundaries returns continue when not stalled", async () => {
    const deps = createDeps()
    const watchdog = createWatchdog({ stallTimeoutMs: 99999, now: Date.now() })
    await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig,
        watchdog,
      },
      { onCheckpoint: () => {} },
      deps,
    )
    // 轮询返回 continue（未超时）
    const verdict = pollWatchdog(watchdog, Date.now())
    expect(verdict.action).toBe("continue")
    expect(verdict.triggered).toBe(false)
  })
})

describe("48/49 号 §六-⑥ parseFailed 防误修订 (50 号报告 S0 spec 锁定)", () => {
  it("runFullReviewWithSixDim 捕获 ReviewParseError → 返回 reviewParseFailed=true 而非 rethrow", async () => {
    const reviewChapter = vi.fn(async () => { throw new ReviewParseError("not-json", "bad json") })
    const runSixDim = vi.fn((args: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        args.signal?.addEventListener("abort", () => reject(new Error("six-dim aborted")))
      }),
    )
    const deps = {
      buildContextPack: vi.fn(async () => ({} as ContextPack)),
      contextPackToPrompt: vi.fn(() => ""),
      reviewChapter,
      runSixDimensionReview: runSixDim as never,
      streamChat: vi.fn(async () => {}),
    } as unknown as DeepChapterGenerationDeps

    const result = await runFullReviewWithSixDim("章节内容", 3, "E:/Novel", deps, undefined, {} as ContextPack, {})
    expect(result.reviewParseFailed).toBe(true)
    expect(result.reviewResults).toHaveLength(1)
    expect(result.reviewResults[0].type).toBe("review_parse_failed")
    expect(result.reviewResults[0].severity).toBe("warning")
    // 六维级联取消未造成未处理拒绝
    expect(runSixDim).toHaveBeenCalledTimes(1)
  })

  it("reviewParseFailed 时 runReviewAndRepair 跳 fix-loop → manualHandoff=true 且零返修流式调用", async () => {
    // reviewChapter 始终抛 ReviewParseError（重试耗尽语义）→ parseFailed 防误修订短路
    const reviewChapter = vi.fn(async () => { throw new ReviewParseError("broken", "broken") })
    const streamChat = vi.fn(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
      callbacks.onToken("兜底正文")
      callbacks.onDone()
    })
    const deps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter,
      streamChat,
    } as unknown as DeepChapterGenerationDeps

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onCheckpoint: () => {} },
      deps,
    )
    expect(result.manualReviewRequired).toBe(true)
    // 防误修订：不进 fix-loop 则「返修」阶段 streamChat 零调用
    const revisionCalls = streamChat.mock.calls.filter((c) =>
      messagesPromptText(c[1]).includes("返修"),
    )
    expect(revisionCalls).toHaveLength(0)
  })
})

// ============================================================================
// 53 号报告 P0-3: inkos 4 纯函数接线 (题材级门控路由, additive)
// ============================================================================

describe("53 P0-3 题材级接线 (buildDecisionGates / collectRepairIssues)", () => {
  const mkFinding = (severity: "error" | "warning" | "info", type: string, i: number): NovelReviewResult => ({
    severity,
    type,
    message: `msg-${i}`,
    evidence: `ev-${i}`,
    relatedMemory: "",
    suggestion: "",
  })
  const qualityWarnings = (n: number) =>
    Array.from({ length: n }, (_, i) => mkFinding("warning", "quality_issue", i))

  it("genre 未传 → 现状零行为变更 (warn 不升级)", () => {
    const gates = buildDecisionGates(qualityWarnings(5), 0)
    expect(gates.quality.status).toBe("passed")
    expect(gates.quality.verdict).toBe("warning")
    expect(gates.overall).toBe("warning")
  })

  it("getUpgradeThreshold 接线: genre 已传且 warn 数 ≥ 阈值 → quality 门升 fail", () => {
    // tuili 的 quality 首维未注册阈值 → DEFAULT_UPGRADE_THRESHOLD=3
    const gates = buildDecisionGates(qualityWarnings(3), 0, false, "tuili")
    expect(gates.quality.status).toBe("failed")
    expect(gates.quality.verdict).toBe("fail")
    expect(gates.overall).toBe("fail")
  })

  it("getUpgradeThreshold 接线: warn 数 < 阈值 → 不升级", () => {
    const gates = buildDecisionGates(qualityWarnings(2), 0, false, "tuili")
    expect(gates.quality.verdict).toBe("warning")
    expect(gates.quality.status).toBe("passed")
  })

  it("getRepairScope 接线: resettle_only 门的 warning 不进自动修复集合", () => {
    // tuili 的 consistency 门 scope=resettle_only → consistency warning 被跳过
    const gates = buildDecisionGates(
      [mkFinding("warning", "timeline_consistency", 1)],
      0,
      false,
      "tuili",
    )
    const repaired = collectRepairIssues(gates, "tuili")
    expect(repaired).toHaveLength(0)
  })

  it("getRepairScope 接线: genre 未传 → 全量进修复 (现状)", () => {
    const gates = buildDecisionGates(
      [mkFinding("warning", "timeline_consistency", 1)],
      0,
    )
    const repaired = collectRepairIssues(gates, undefined)
    expect(repaired).toHaveLength(1)
  })
})

describe("55 W1-4 终稿回流幂等再规范化 (stage6 finalPolish 后)", () => {
  it("finalPolish 输出含全角连发感叹号 → finalContent 已降级 (审计对象 = 交付物)", async () => {
    const finalPolished = chapterText("最终去AI味正文！！！！！", 3000)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(finalPolished)
        } else if (prompt.includes("章节正文")) {
          callbacks.onToken("[N]\n你给我那五句话，我就继续写正文。本轮只给任务书，不写正文。")
        } else {
          callbacks.onToken("请先补充五句话，本轮只给任务书，不写正文。")
        }
        callbacks.onDone()
      }),
    }
    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
    )
    // 全角连发感叹号被降级 (format-normalizer 感叹号 ≤5 规则)
    expect(result.finalContent).not.toContain("！！！！！")
    expect(result.finalContent).toContain("最终去AI味正文")
  })

  it("干净终稿 → finalContent 逐字节不变 (幂等 no-op 路径)", async () => {
    const finalPolished = chapterText("最终去AI味正文", 3000)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(finalPolished)
        } else if (prompt.includes("章节正文")) {
          callbacks.onToken("[N]\n你给我那五句话，我就继续写正文。本轮只给任务书，不写正文。")
        } else {
          callbacks.onToken("请先补充五句话，本轮只给任务书，不写正文。")
        }
        callbacks.onDone()
      }),
    }
    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
    )
    expect(result.finalContent).toBe(finalPolished)
  })

  it("顺序守卫: avoid-ai 审计 onThinking 在终稿规范化之后 (审计对象 = 最终交付物)", async () => {
    const finalPolished = chapterText("最终去AI味正文！！！！！", 3000)
    const thinking: string[] = []
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(finalPolished)
        } else if (prompt.includes("章节正文")) {
          callbacks.onToken("[N]\n你给我那五句话，我就继续写正文。本轮只给任务书，不写正文。")
        } else {
          callbacks.onToken("请先补充五句话，本轮只给任务书，不写正文。")
        }
        callbacks.onDone()
      }),
    }
    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )
    const auditIdx = thinking.findIndex((t) => t.includes("avoid-ai 审计"))
    const normalizeIdx = thinking.findIndex((t) => t.includes("终稿规范化"))
    // 规范化在审计之前 (审计对象 = 最终交付物)
    expect(normalizeIdx).toBeGreaterThanOrEqual(0)
    expect(auditIdx).toBeGreaterThan(normalizeIdx)
  })
})

describe("55 W2-5 数值事实检查接线 (.novel/chapters/{n}/draft.md)", () => {
  it("接线真实生效: 读正式章节目录 + 末章替换交付物 + onThinking 提示 (防空转)", async () => {
    // 正式章节目录: .novel/chapters/{n}/draft.md (context-data-sources.ts:67)
    vi.mocked(fsListMock).mockResolvedValue([
      { name: "1", path: "/proj/.novel/chapters/1", is_dir: true, children: [] },
      { name: "2", path: "/proj/.novel/chapters/2", is_dir: true, children: [] },
      { name: "scenes.pending.json", path: "/proj/.novel/chapters/scenes.pending.json", is_dir: false },
    ])
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("/1/draft.md")) return "第1章: 他有三把剑。"
      if (path.endsWith("/2/draft.md")) return "第2章: 他有三把剑。"
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })
    const thinking: string[] = []
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(chapterText("最终正文：他有三把剑。", 200))
        } else if (prompt.includes("章节正文")) {
          callbacks.onToken("[N]\n你给我那五句话，我就继续写正文。本轮只给任务书，不写正文。")
        } else {
          callbacks.onToken("请先补充五句话，本轮只给任务书，不写正文。")
        }
        callbacks.onDone()
      }),
    }
    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )
    // 末章 (第2章) 被替换为最终交付物, 与第1章同值 → 数值检查应提示矛盾候选
    const numericIdx = thinking.findIndex((t) => t.includes("数值一致性检查"))
    expect(numericIdx).toBeGreaterThanOrEqual(0)
    expect(thinking[numericIdx]).toContain("warn-only")
  })
})

describe("§GAP-88-01 applyChapterContractCheck（DEBT-89b 关闭：过渡章自声明透传）", () => {
  const briefOf = (transitional?: boolean) =>
    `任务书正文\n${buildChapterContractSection({
      requiredBeats: ["主角握住陌生钥匙"],
      forbiddenMoves: ["不得提前揭露屋主身份"],
      continuityChecks: [],
      emotionTarget: "悬疑克制",
      ...(transitional ? { transitional: true as const } : {}),
    })}\n后续段落`
  const body = "主角握住陌生钥匙，推门而入。"

  it("非过渡：方向提示未兑现出 warning、无 info 取舍", () => {
    const out = applyChapterContractCheck(briefOf(), body, [])
    expect(out.some((f) => f.type === "contract" && f.severity === "warning")).toBe(true)
    expect(out.some((f) => f.type === "contract" && f.severity === "info")).toBe(false)
  })

  it("过渡章：方向提示未兑现记 info 取舍，不出 warning（禁区仍 error）", () => {
    const out = applyChapterContractCheck(briefOf(true), body, [])
    expect(out.some((f) => f.type === "contract" && f.severity === "warning")).toBe(false)
    const info = out.filter((f) => f.type === "contract" && f.severity === "info")
    expect(info.length).toBeGreaterThan(0)
    expect(info.every((f) => f.relatedMemory === "chapter_contract.transitional")).toBe(true)
    // 必需节拍命中 + 禁区未触犯 → passed 语义不受 info 影响（仅 error 阻断）
    expect(out.some((f) => f.severity === "error")).toBe(false)
  })

  it("无契约段：原样返回，不伪造 findings", () => {
    const seed: NovelReviewResult[] = [{
      severity: "warning", type: "x", message: "m", evidence: "",
      relatedMemory: "", suggestion: "",
    }]
    expect(applyChapterContractCheck("本章必须完成：推进线索", body, seed)).toBe(seed)
  })
})

describe("F8 journal 接线：阶段2任务书 digest-keyed 缓存（默认关闭/启用命中跳 LLM）", () => {
  it("默认关闭：stageJournal 缺席 → 直调 LLM（零行为变化）", async () => {
    const deps = createDeps()
    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
    )
    expect(vi.mocked(deps.streamChat)).toHaveBeenCalled()
    expect(typeof result.taskBrief).toBe("string")
    expect(result.taskBrief.length).toBeGreaterThan(0)
  })

  it("启用未命中：producer 跑 LLM 并落盘；同 digest 重入即命中跳过 LLM", async () => {
    const store = new Map<string, string>()
    const journal = {
      projectId: "proj-f8",
      deps: {
        read: async () => [...store.values()].join(""),
        writeFile: async (path: string, contents: string) => { store.set(path, contents) },
        createDirectory: async () => {},
      },
      now: () => 1_000_000_000_000,
    }
    const deps1 = createDeps()
    const r1 = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig, stageJournal: journal },
      {},
      deps1,
    )
    expect(typeof r1.taskBrief).toBe("string")
    const callsAfterMiss = vi.mocked(deps1.streamChat).mock.calls.length
    expect(callsAfterMiss).toBeGreaterThan(0)
    expect(store.size).toBe(1)

    // 同 digest 重入：任务书阶段跳过 LLM（streamChat 调用数不再为任务书增长）。
    // 以 streamChat 总调用数度量：命中轮次 ≤ 未命中轮次（任务书那一次被省掉）。
    const deps2 = createDeps()
    const thinking: string[] = []
    const r2 = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig, stageJournal: journal },
      { onThinking: (c) => thinking.push(c) },
      deps2,
    )
    expect(r2.taskBrief).toBe(r1.taskBrief)
    expect(vi.mocked(deps2.streamChat).mock.calls.length).toBeLessThan(callsAfterMiss)
    expect(thinking.some((t) => t.includes("缓存命中"))).toBe(true)
  })

  it("F10-1：goldenThreeChapter 变更 → digest 变更 → 缓存未命中（不读脏任务书）", async () => {
    const store = new Map<string, string>()
    const journal = {
      projectId: "proj-f10-golden",
      deps: {
        read: async () => [...store.values()].join(""),
        writeFile: async (path: string, contents: string) => { store.set(path, contents) },
        createDirectory: async () => {},
      },
      now: () => 1_000_000_000_000,
    }
    const base = { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig }
    const deps1 = createDeps()
    await runDeepChapterGeneration({ ...base, stageJournal: journal }, {}, deps1)
    const callsMiss = vi.mocked(deps1.streamChat).mock.calls.length
    expect(callsMiss).toBeGreaterThan(0)
    expect(store.size).toBe(1)

    // 仅 goldenThreeChapter 变化（其余输入完全相同）：digest 必须不同 → 未命中，
    // 重新走 LLM 落第二行，不复用 golden-off 旧任务书。
    const deps2 = createDeps()
    const thinking: string[] = []
    await runDeepChapterGeneration(
      {
        ...base,
        stageJournal: journal,
        goldenThreeChapter: {
          enabled: true,
          targetChapter: 3,
          outputMode: "chapter_only",
          requestedFirstThree: false,
        },
      },
      { onThinking: (c) => thinking.push(c) },
      deps2,
    )
    expect(vi.mocked(deps2.streamChat).mock.calls.length).toBe(callsMiss)
    expect(store.size).toBe(2)
    expect(thinking.some((t) => t.includes("缓存命中"))).toBe(false)
  })

  it("启用但 TTL 过期：视为未命中，重新走 LLM", async () => {
    let now = 1_000_000_000_000
    const store = new Map<string, string>()
    const journal = {
      projectId: "proj-f8-ttl",
      deps: {
        read: async () => [...store.values()].join(""),
        writeFile: async (path: string, contents: string) => { store.set(path, contents) },
        createDirectory: async () => {},
      },
      now: () => now,
      ttlMs: 1000,
    }
    const deps1 = createDeps()
    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig, stageJournal: journal },
      {},
      deps1,
    )
    const callsMiss = vi.mocked(deps1.streamChat).mock.calls.length
    now += 2000 // TTL(1000ms)过期
    const deps2 = createDeps()
    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig, stageJournal: journal },
      {},
      deps2,
    )
    // 过期 → 任务书重新走 LLM，总调用数与未命中轮一致（不省）
    expect(vi.mocked(deps2.streamChat).mock.calls.length).toBe(callsMiss)
  })
})

describe("A6 stageShortLabelForDisplay（UI 阶段短标签统一出口）", () => {
  it("after_* 恢复阶段与端点映射中文短标签", () => {
    expect(stageShortLabelForDisplay("after_context")).toBe("上下文")
    expect(stageShortLabelForDisplay("after_scene_breakdown")).toBe("场景拆解")
    expect(stageShortLabelForDisplay("after_task_brief")).toBe("任务简报")
    expect(stageShortLabelForDisplay("after_draft")).toBe("草稿")
    expect(stageShortLabelForDisplay("after_review")).toBe("审稿")
    expect(stageShortLabelForDisplay("after_revision")).toBe("修订")
    expect(stageShortLabelForDisplay("started")).toBe("上下文")
    expect(stageShortLabelForDisplay("completed")).toBe("完成")
  })
  it("规范阶段（canonical stages）映射各自中文短标签", () => {
    expect(stageShortLabelForDisplay("context")).toBe("上下文")
    expect(stageShortLabelForDisplay("scene_breakdown")).toBe("场景拆解")
    expect(stageShortLabelForDisplay("task_brief")).toBe("任务简报")
    expect(stageShortLabelForDisplay("draft")).toBe("草稿")
    expect(stageShortLabelForDisplay("review")).toBe("审稿")
    expect(stageShortLabelForDisplay("revision")).toBe("修订")
    expect(stageShortLabelForDisplay("done")).toBe("完成")
  })
  it("未知值与原型属性名标为未知阶段，空串/null/undefined 降级上下文", () => {
    expect(stageShortLabelForDisplay("bogus-stage")).toBe("未知阶段(bogus-stage)")
    for (const protoKey of ["constructor", "toString", "__proto__", "valueOf", "hasOwnProperty"]) {
      expect(stageShortLabelForDisplay(protoKey), `stage=${protoKey}`).toBe(`未知阶段(${protoKey})`)
    }
    expect(stageShortLabelForDisplay("")).toBe("上下文")
    expect(stageShortLabelForDisplay("   ")).toBe("上下文")
    expect(stageShortLabelForDisplay(null)).toBe("上下文")
    expect(stageShortLabelForDisplay(undefined)).toBe("上下文")
  })
})

describe("RV-001 标题生成真接线（autoGenerateChapterTitle 真值驱动）", () => {
  beforeEach(() => {
    titleGeneratorStub.impl = undefined
    titleGeneratorStub.calls = 0
  })

  it("开关开 + 正文无标题 → 调标题模型并补 H1", async () => {
    titleGeneratorStub.impl = async () => "第3章 雨夜旧屋"
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "生成第3章",
        chapterNumber: 3,
        llmConfig,
        novelConfig: { ...DEFAULT_NOVEL_CONFIG, autoGenerateChapterTitle: true },
      },
      { onThinking: (content) => thinking.push(content) },
      createDeps(),
    )

    expect(titleGeneratorStub.calls).toBe(1)
    expect(result.finalContent.startsWith("# 第3章 雨夜旧屋")).toBe(true)
    expect(result.finalContent).toContain("最终去AI味正文")
    expect(thinking.join("\n")).toContain("阶段7.5：章节标题")
  })

  it("标题模型失败 → 降级「第N章」，正文照常交付（绝不阻断）", async () => {
    titleGeneratorStub.impl = async () => {
      throw new Error("标题上游 500")
    }

    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "生成第3章",
        chapterNumber: 3,
        llmConfig,
        novelConfig: { ...DEFAULT_NOVEL_CONFIG, autoGenerateChapterTitle: true },
      },
      {},
      createDeps(),
    )

    expect(titleGeneratorStub.calls).toBe(1)
    expect(result.finalContent.startsWith("# 第3章")).toBe(true)
    expect(result.finalContent).toContain("最终去AI味正文")
  })

  it("开关关 → 不多跑标题模型，正文不含 H1", async () => {
    titleGeneratorStub.impl = async () => "不该出现的标题"

    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "生成第3章",
        chapterNumber: 3,
        llmConfig,
        novelConfig: { ...DEFAULT_NOVEL_CONFIG, autoGenerateChapterTitle: false },
      },
      {},
      createDeps(),
    )

    expect(titleGeneratorStub.calls).toBe(0)
    expect(result.finalContent.startsWith("# ")).toBe(false)
    expect(result.finalContent).toContain("最终去AI味正文")
  })
})

describe("覆盖增补：终稿后接线（avoid-ai 锁内持久化 / 数值检查容错 / Draft-first 不写 chase_debt）", () => {
  beforeEach(() => {
    sessionStatusMocks.loadNovelSessionStatus.mockReset()
    sessionStatusMocks.loadNovelSessionStatus.mockResolvedValue(null)
    sessionStatusMocks.saveNovelSessionStatus.mockReset()
    sessionStatusMocks.saveNovelSessionStatus.mockResolvedValue(undefined)
    sessionStatusMocks.updateNovelSessionStatus.mockReset()
    sessionStatusMocks.updateNovelSessionStatus.mockImplementation(sessionStatusMocks.defaultUpdateImpl)
  })

  const validStatus = () => ({
    schema_version: "1",
    session_id: "s1",
    source: "deep_chapter_generation",
    created_at: "2026-11-05T00:00:00.000Z",
    updated_at: "2026-11-05T00:00:00.000Z",
    status: "running",
    active_step_index: null,
    current_task: { task_id: "t", conversation_id: "c", user_request: "生成第3章", status: "running" },
    draft: { draft_id: "d", file_path: "f", draft_status: "pending" },
    evidence_refs: [],
    chase_debt: {
      debts: [
        {
          id: "chase-1-1",
          debt_type: "hook_strength",
          original_amount: 1,
          current_amount: 1,
          interest_rate: 0.1,
          source_chapter: 1,
          due_chapter: 4,
          status: "active" as const,
          ref: "ending-hook",
        },
      ],
      debt_events: [],
      updated_at: "2026-11-05T00:00:00.000Z",
    },
  })

  function polishDeps(polish: string): DeepChapterGenerationDeps {
    return {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(polish)
        } else if (prompt.includes("章节正文")) {
          callbacks.onToken("[N]\n只给任务书，不写正文。")
        } else {
          callbacks.onToken("任务书正文")
        }
        callbacks.onDone()
      }),
    } as unknown as DeepChapterGenerationDeps
  }

  it("status 存在 → avoid-ai 摘要经 updateNovelSessionStatus 锁内原子更新 1 次，且草稿期绝不写入或计息 chase_debt", async () => {
    const initialStatus = validStatus()
    sessionStatusMocks.loadNovelSessionStatus.mockResolvedValue(initialStatus as never)
    avoidAiStub.resultOverride = {
      schemaVersion: 1,
      score: 0.9,
      label: "Suspicious",
      issues: [{ type: "repetition" }, { type: "repetition" }],
    }
    const polish = `${"终稿正文句。".repeat(60)}他必须在三天后回来揭开真相。`
    const thinking: string[] = []
    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (content) => thinking.push(content) },
      polishDeps(polish),
    )
    avoidAiStub.resultOverride = null
    expect(result.finalContent).toContain("揭开真相")
    // avoid-ai 摘要持久化成功（无跳过提示）
    expect(thinking.join("\n")).not.toContain("摘要写入跳过")
    // N-5a: 仅经 updateNovelSessionStatus 锁内原子更新 1 次（写入 avoid_ai_summary）
    expect(sessionStatusMocks.updateNovelSessionStatus).toHaveBeenCalledTimes(1)
    expect(sessionStatusMocks.updateNovelSessionStatus.mock.calls[0][0]).toBe("E:/Novel")
    expect(sessionStatusMocks.saveNovelSessionStatus).toHaveBeenCalledTimes(1)
    const [savedPath, savedStatus] = sessionStatusMocks.saveNovelSessionStatus.mock.calls[0]
    expect(savedPath).toBe("E:/Novel")
    expect(savedStatus.avoid_ai_summary).toMatchObject({
      score: 0.9,
      label: "Suspicious",
      issueTypes: ["repetition"],
      issueCount: 2,
      updatedAt: expect.any(String),
    })
    // Draft-first 不变量：草稿生成期绝不创建新 chase_debt，也绝不对既有未偿债务计息
    expect(savedStatus.chase_debt).toEqual(initialStatus.chase_debt)
    expect(savedStatus.chase_debt?.debts.some((d) => d.source_chapter === 3)).toBe(false)
    expect(savedStatus.chase_debt?.debt_events).toHaveLength(0)
  })

  it("status 存在但锁内更新失败 → onThinking 提示摘要写入跳过，不触发 chase_debt 记账，生成照常返回", async () => {
    sessionStatusMocks.loadNovelSessionStatus.mockResolvedValue(validStatus() as never)
    sessionStatusMocks.saveNovelSessionStatus.mockRejectedValue(new Error("disk boom"))
    const thinking: string[] = []
    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (content) => thinking.push(content) },
      polishDeps("终稿正文。他必须在三天后回来揭开真相。"),
    )
    expect(result.finalContent).toContain("揭开真相")
    expect(sessionStatusMocks.updateNovelSessionStatus).toHaveBeenCalledTimes(1)
    const joined = thinking.join("\n")
    expect(joined).toContain("摘要写入跳过")
    expect(joined).not.toContain("chase_debt 记账跳过")
    expect(joined).not.toContain("追读债务记账")
  })

  it("avoid-ai 分析抛错 → 外层 catch 提示审计跳过，生成照常返回", async () => {
    avoidAiStub.throwOnAnalyze = true
    try {
      const thinking: string[] = []
      const result = await runDeepChapterGeneration(
        { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
        { onThinking: (content) => thinking.push(content) },
        polishDeps("终稿正文。"),
      )
      expect(result.finalContent).toContain("终稿正文")
      expect(thinking.join("\n")).toContain("审计跳过")
    } finally {
      avoidAiStub.throwOnAnalyze = false
    }
  })

  it("章节目录不存在（ENOENT）→ 数值检查静默跳过，生成照常返回", async () => {
    fsListMock.mockImplementation(async (...args: unknown[]) => {
      if (String(args[0]).includes(".novel/chapters")) {
        throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })
      }
      return []
    })
    try {
      const thinking: string[] = []
      const result = await runDeepChapterGeneration(
        { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
        { onThinking: (content) => thinking.push(content) },
        polishDeps("终稿正文。他有三把剑。"),
      )
      expect(result.finalContent).toContain("终稿正文")
      expect(thinking.join("\n")).not.toContain("数值一致性检查")
    } finally {
      fsListMock.mockImplementation(async () => [])
    }
  })
})

describe("覆盖增补：snapshotWriter 注入", () => {
  beforeEach(() => {
    sessionStatusMocks.loadNovelSessionStatus.mockReset()
    sessionStatusMocks.loadNovelSessionStatus.mockResolvedValue(null)
    sessionStatusMocks.saveNovelSessionStatus.mockReset()
    sessionStatusMocks.saveNovelSessionStatus.mockResolvedValue(undefined)
    sessionStatusMocks.updateNovelSessionStatus.mockReset()
    sessionStatusMocks.updateNovelSessionStatus.mockImplementation(sessionStatusMocks.defaultUpdateImpl)
  })

  it("legacy 分支注入 snapshotWriter 但无调度：不落盘，正文行为不变", async () => {
    const snapshotWriter = vi.fn(async (_payload: string) => {})

    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "生成第3章",
        chapterNumber: 3,
        llmConfig,
        novelConfig,
        snapshotWriter,
      },
      {},
      createDeps([[], []]),
    )

    expect(snapshotWriter).not.toHaveBeenCalled()
    expect(result.finalContent).toContain("最终去AI味正文")
  })

  it("人工复核交接 + snapshotWriter：handoff 前的 run-end flush 不阻断交接", async () => {
    const blockingIssue: NovelReviewResult = {
      severity: "error",
      type: "character_consistency",
      message: "主角知道了不该知道的信息。",
      evidence: "主角直接说出了尚未揭晓的真相。",
      relatedMemory: "主角尚未知晓幕后人身份",
      suggestion: "删除越界信息，保留角色当前认知边界。",
    }
    const snapshotWriter = vi.fn(async (_payload: string) => {})

    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "生成第3章",
        chapterNumber: 3,
        llmConfig,
        novelConfig,
        snapshotWriter,
      },
      {},
      createDeps([[blockingIssue], [blockingIssue], [blockingIssue], [blockingIssue]]),
    )

    expect(result.manualReviewRequired).toBe(true)
    expect(result.decisionGates.overall).toBe("manual_review")
    // 无调度 → flush 空转（不写盘），交接结果照常返回
    expect(snapshotWriter).not.toHaveBeenCalled()
  })
})

describe("W1-02 阶段7.6 终稿一致性复核与自动回滚", () => {
  it("1) 阶段7改文且阶段7.6通过完整语义复核：交付改后正文、签发 finalConsistencyReviewed 且账本一致", async () => {
    const draft = chapterText("初稿正文内容", 3000)
    const polished = draft.replace("初稿正文内容", "阶段七去AI味改写后正文")
    const stage76Warning: NovelReviewResult = {
      severity: "warning",
      type: "pacing",
      message: "终稿复核轻微节奏提示",
      evidence: "片段",
      relatedMemory: "",
      suggestion: "可微调",
    }
    const recordedEvents: Array<{ gate: string; status: string; findingsCount: number }> = []
    const reviewChapter = vi.fn(async (_pp, content, _ch, options) => {
      options?.onSemanticReviewCompleted?.()
      return content === polished ? [stage76Warning] : []
    })
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter,
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(polished)
        } else if (prompt.includes("正文")) {
          callbacks.onToken(draft)
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
      gateEvidence: {
        appendEvents: async (_storeDeps, _pp, events) => {
          for (const ev of events) {
            const payload = ev.payload as { gate: string; status: string; findingsCount: number }
            recordedEvents.push({
              gate: payload.gate,
              status: payload.status,
              findingsCount: payload.findingsCount,
            })
          }
          return { schemaVersion: "run-event-ledger/1.0" as const, events: [] }
        },
      },
    }
    const onFinalContent = vi.fn()
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (c) => thinking.push(c), onFinalContent },
      deps,
    )

    expect(reviewChapter).toHaveBeenCalledTimes(2)
    expect(reviewChapter.mock.calls[1][1]).toBe(polished)
    expect(result.finalContent).toBe(polished)
    expect(result.finalConsistencyReviewed).toBe(true)
    expect(result.decisionGates.overall).toBe("warning")
    expect(result.reviewResults).toContainEqual(stage76Warning)
    expect(onFinalContent).toHaveBeenCalledWith(polished)
    expect(thinking.join("\n")).toContain("阶段7.6：终稿一致性复核通过")
    // 证据落账反映阶段7.6更新后的三门结果（quality 门含 1 条 warning）
    expect(recordedEvents).toEqual([
      { gate: "consistency", status: "pass", findingsCount: 0 },
      { gate: "anti_ai", status: "pass", findingsCount: 0 },
      { gate: "quality", status: "pass", findingsCount: 1 },
    ])
  })

  it("2) 阶段7未改动正文：零额外复核调用，仍保持 finalConsistencyReviewed=true", async () => {
    const draft = chapterText("初稿原样保留正文", 3000)
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      options?.onSemanticReviewCompleted?.()
      return []
    })
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter,
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          // 返回与初稿逐字节一致的正文
          callbacks.onToken(draft)
        } else if (prompt.includes("正文")) {
          callbacks.onToken(draft)
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (c) => thinking.push(c) },
      deps,
    )

    expect(reviewChapter).toHaveBeenCalledTimes(1)
    expect(result.finalContent).toBe(draft)
    expect(result.finalConsistencyReviewed).toBe(true)
    expect(thinking.join("\n")).not.toContain("阶段7.6")
  })

  it("3) 阶段7改文引入阻断或阶段7.6抛 ReviewParseError/非取消异常：完整回滚至阶段4-5已审正文；用户取消则上抛", async () => {
    const draft = chapterText("阶段四已审安全正文", 3000)
    const brokenPolish = draft.replace("阶段四已审安全正文", "阶段七引入设定矛盾的正文")
    const blockingErr: NovelReviewResult = {
      severity: "error",
      type: "consistency",
      message: "阶段7润色改坏了核心时间线",
      evidence: "片段",
      relatedMemory: "",
      suggestion: "回退",
    }

    const makeScenarioDeps = (stage76Behavior: "blocking" | "parse_error" | "runtime_error" | "abort") => {
      let calls = 0
      const recordedEvents: Array<{ gate: string; status: string }> = []
      const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
        calls += 1
        if (calls === 1) {
          options?.onSemanticReviewCompleted?.()
          return []
        }
        if (stage76Behavior === "blocking") {
          options?.onSemanticReviewCompleted?.()
          return [blockingErr]
        }
        if (stage76Behavior === "parse_error") {
          throw new ReviewParseError("broken-json", "unexpected token")
        }
        if (stage76Behavior === "abort") {
          throw new Error("已停止生成")
        }
        throw new Error("upstream 503")
      })
      const deps: DeepChapterGenerationDeps = {
        buildContextPack: vi.fn(async () => contextPack),
        contextPackToPrompt: vi.fn(() => "上下文包内容"),
        reviewChapter,
        streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
          const prompt = messagesPromptText(messages)
          if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
            callbacks.onToken(brokenPolish)
          } else if (prompt.includes("正文")) {
            callbacks.onToken(draft)
          } else {
            callbacks.onToken("写作任务书内容")
          }
          callbacks.onDone()
        }),
        gateEvidence: {
          appendEvents: async (_storeDeps, _pp, events) => {
            for (const ev of events) {
              const payload = ev.payload as { gate: string; status: string }
              recordedEvents.push({ gate: payload.gate, status: payload.status })
            }
            return { schemaVersion: "run-event-ledger/1.0" as const, events: [] }
          },
        },
      }
      return { deps, reviewChapter, recordedEvents }
    }

    for (const mode of ["blocking", "parse_error", "runtime_error"] as const) {
      const { deps, reviewChapter, recordedEvents } = makeScenarioDeps(mode)
      const onFinalContent = vi.fn()
      const thinking: string[] = []
      const result = await runDeepChapterGeneration(
        { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
        { onThinking: (c) => thinking.push(c), onFinalContent },
        deps,
      )
      expect(reviewChapter).toHaveBeenCalledTimes(2)
      expect(result.finalContent).toBe(draft)
      expect(onFinalContent).toHaveBeenCalledWith(draft)
      expect(result.decisionGates.overall).toBe("pass")
      expect(result.reviewResults.some((r) => r.severity === "error")).toBe(false)
      expect(result.finalConsistencyReviewed).toBe(true)
      expect(thinking.join("\n")).toContain("阶段7.6：终稿复核回滚")
      expect(recordedEvents).toEqual([
        { gate: "consistency", status: "pass" },
        { gate: "anti_ai", status: "pass" },
        { gate: "quality", status: "pass" },
      ])
    }

    // 用户取消异常必须继续上抛，不可吞掉回滚
    const { deps: abortDeps } = makeScenarioDeps("abort")
    await expect(
      runDeepChapterGeneration(
        { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
        {},
        abortDeps,
      ),
    ).rejects.toThrow("已停止生成")
  })

  it("4) 阶段4已审 + 阶段7.6未完成语义复核回调：防反降级强制回滚保留原已审稿与 pass 门控", async () => {
    const draft = chapterText("初稿已审正文", 3000)
    const polished = chapterText("阶段七改写正文", 3000)
    let calls = 0
    const recordedEvents: Array<{ gate: string; status: string }> = []
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      calls += 1
      if (calls === 1) {
        options?.onSemanticReviewCompleted?.()
      }
      // 第2次（阶段7.6）不触发 onSemanticReviewCompleted（例如截断/未完成全量语义审查）
      return []
    })
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter,
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(polished)
        } else if (prompt.includes("正文")) {
          callbacks.onToken(draft)
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
      gateEvidence: {
        appendEvents: async (_storeDeps, _pp, events) => {
          for (const ev of events) {
            const payload = ev.payload as { gate: string; status: string }
            recordedEvents.push({ gate: payload.gate, status: payload.status })
          }
          return { schemaVersion: "run-event-ledger/1.0" as const, events: [] }
        },
      },
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
    )

    expect(reviewChapter).toHaveBeenCalledTimes(2)
    expect(result.finalContent).toBe(draft)
    expect(result.finalConsistencyReviewed).toBe(true)
    expect(result.decisionGates.overall).toBe("pass")
    expect(recordedEvents).toEqual([
      { gate: "consistency", status: "pass" },
      { gate: "anti_ai", status: "pass" },
      { gate: "quality", status: "pass" },
    ])
  })

  it("4b) 对照：阶段4本身未完成语义复核时，阶段7改写后不触发7.6回滚，按 pending 交付", async () => {
    const draft = chapterText("初稿未审正文", 3000)
    const polished = chapterText("阶段七改写正文", 3000)
    const reviewChapter = vi.fn(async () => [])
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter,
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(polished)
        } else if (prompt.includes("正文")) {
          callbacks.onToken(draft)
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
    )

    expect(reviewChapter).toHaveBeenCalledTimes(1)
    expect(result.finalContent).toBe(polished)
    expect(result.finalConsistencyReviewed).toBeUndefined()
    expect(result.decisionGates.overall).toBe("pending")
  })

  it("5) BLK-01: stage5 reviewParseFailed 落盘门控三门 pending、账本记 skipped 且恢复不可静默放行", async () => {
    const draft = chapterText("初稿正文内容", 3000)
    const revised = chapterText("返修正文内容", 3000)
    const blockingErr: NovelReviewResult = {
      severity: "error",
      type: "consistency",
      message: "角色认知越界",
      evidence: "片段",
      relatedMemory: "",
      suggestion: "删除越界",
    }
    const checkpoints: DeepChapterGenerationResumeCheckpoint[] = []
    const recordedEvents: Array<{ gate: string; status: string }> = []
    let calls = 0
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      calls += 1
      if (calls === 1) {
        options?.onSemanticReviewCompleted?.()
        return [blockingErr]
      }
      throw new ReviewParseError("bad-stage5", "unexpected token")
    })
    const makeDepsWithLedger = (reviewFn: DeepChapterGenerationDeps["reviewChapter"]): DeepChapterGenerationDeps => ({
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: reviewFn,
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("返修")) {
          callbacks.onToken(revised)
        } else if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(chapterText("不该执行到阶段7的正文", 3000))
        } else if (prompt.includes("正文")) {
          callbacks.onToken(draft)
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
      gateEvidence: {
        appendEvents: async (_storeDeps, _pp, events) => {
          for (const ev of events) {
            const payload = ev.payload as { gate: string; status: string }
            recordedEvents.push({ gate: payload.gate, status: payload.status })
          }
          return { schemaVersion: "run-event-ledger/1.0" as const, events: [] }
        },
      },
    })

    const first = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onCheckpoint: async (cp) => { checkpoints.push(cp) } },
      makeDepsWithLedger(reviewChapter),
    )

    expect(first.manualReviewRequired).toBe(true)
    expect(first.decisionGates.consistency.status).toBe("pending")
    expect(first.decisionGates.anti_ai.status).toBe("pending")
    expect(first.decisionGates.quality.status).toBe("pending")
    expect(first.decisionGates.overall).toBe("pending")
    expect(first.finalConsistencyReviewed).toBeUndefined()
    // 证据账本记 skipped，绝不伪落 pass
    expect(recordedEvents).toEqual([
      { gate: "consistency", status: "skipped" },
      { gate: "anti_ai", status: "skipped" },
      { gate: "quality", status: "skipped" },
    ])

    // 从该 checkpoint 恢复且复审仍解析失败 → 不可静默放行，不进入阶段7，账本继续 skipped
    const failedCheckpoint = checkpoints[checkpoints.length - 1]
    expect(failedCheckpoint.revisionReviewPending).toBe(true)
    expect(failedCheckpoint.manualReviewRequired).toBe(true)
    recordedEvents.length = 0
    const resumedReview = vi.fn(async () => {
      throw new ReviewParseError("still-bad", "unexpected token")
    })
    const resumed = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "生成第3章",
        chapterNumber: 3,
        llmConfig,
        novelConfig,
        resumeCheckpoint: failedCheckpoint,
      },
      {},
      makeDepsWithLedger(resumedReview),
    )

    expect(resumedReview).toHaveBeenCalledTimes(1)
    expect(resumed.manualReviewRequired).toBe(true)
    expect(resumed.decisionGates.overall).toBe("pending")
    expect(resumed.finalConsistencyReviewed).toBeUndefined()
    expect(resumed.finalContent).toBe(revised)
    expect(recordedEvents).toEqual([
      { gate: "consistency", status: "skipped" },
      { gate: "anti_ai", status: "skipped" },
      { gate: "quality", status: "skipped" },
    ])
  })

  it("6) BLK-02 & R2-REV-001: 阶段7.6 无 signal 抛中文 AbortError 直接上抛；纯 Quality warning 升级保留去AI味/标题成果，真实 error 严格回滚", async () => {
    const draft = chapterText("阶段四已审安全正文", 3000)
    const polished = chapterText("阶段七润色后正文", 3000)

    // BLK-02：无 signal、中文消息且 name === "AbortError" → 直接上抛，不可吞错回滚
    let abortCalls = 0
    const abortDeps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
        abortCalls += 1
        if (abortCalls === 1) {
          options?.onSemanticReviewCompleted?.()
          return []
        }
        throw new DOMException("已取消", "AbortError")
      }),
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) callbacks.onToken(polished)
        else if (prompt.includes("正文")) callbacks.onToken(draft)
        else callbacks.onToken("写作任务书内容")
        callbacks.onDone()
      }),
    }
    await expect(
      runDeepChapterGeneration(
        { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
        {},
        abortDeps,
      ),
    ).rejects.toMatchObject({ name: "AbortError", message: "已取消" })

    // R2-REV-001：mystery 题材（normalizeAuditGenre→"悬疑"）下 P0/P1 全绿 + 0 条 error + 3 条纯 Quality warning
    // 触发 upgradedToFail（overall="fail"）→ 与 decideDraftAdoptionGate 同源豁免，保留阶段7 去 AI 味与标题成果
    let upgradeCalls = 0
    const qualityWarnings: NovelReviewResult[] = [1, 2, 3].map((idx) => ({
      severity: "warning",
      type: "quality",
      message: `节奏问题-${idx}`,
      evidence: "片段",
      relatedMemory: "",
      suggestion: "调整",
    }))
    titleGeneratorStub.impl = async () => "第三章 雨夜来客"
    try {
      const upgradeDeps: DeepChapterGenerationDeps = {
        buildContextPack: vi.fn(async () => contextPack),
        contextPackToPrompt: vi.fn(() => "上下文包内容"),
        reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
          upgradeCalls += 1
          options?.onSemanticReviewCompleted?.()
          return upgradeCalls === 1 ? [] : qualityWarnings
        }),
        streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
          const prompt = messagesPromptText(messages)
          if (prompt.includes("简单审查") || prompt.includes("去AI味")) callbacks.onToken(polished)
          else if (prompt.includes("正文")) callbacks.onToken(draft)
          else callbacks.onToken("写作任务书内容")
          callbacks.onDone()
        }),
      }
      const thinking: string[] = []
      const preserved = await runDeepChapterGeneration(
        {
          projectPath: "E:/Novel",
          userRequest: "生成第3章",
          chapterNumber: 3,
          genre: "mystery",
          llmConfig,
          novelConfig: { ...novelConfig, autoGenerateChapterTitle: true },
        },
        { onThinking: (c) => thinking.push(c) },
        upgradeDeps,
      )
      expect(preserved.finalContent).toContain("第三章 雨夜来客")
      expect(preserved.finalContent).toContain(polished)
      expect(preserved.decisionGates.consistency.status).toBe("passed")
      expect(preserved.decisionGates.anti_ai.status).toBe("passed")
      expect(preserved.decisionGates.quality.status).toBe("failed")
      expect(preserved.decisionGates.overall).toBe("fail")
      expect(decideDraftAdoptionGate(preserved.decisionGates, { reviewed: true })).toBe("passed")
      expect(preserved.finalConsistencyReviewed).toBe(true)
      expect(thinking.join("\n")).not.toContain("阶段7.6：终稿复核回滚")
      expect(thinking.join("\n")).toContain("阶段7.6：终稿一致性复核通过")
    } finally {
      titleGeneratorStub.impl = undefined
    }

    // R2-REV-001 反例：同题材下 Stage 7.6 引入 P0 consistency / P1 anti_ai / P2 quality error → 严格回滚
    for (const errType of ["consistency", "anti_ai", "quality"] as const) {
      let errCalls = 0
      const errorDeps: DeepChapterGenerationDeps = {
        buildContextPack: vi.fn(async () => contextPack),
        contextPackToPrompt: vi.fn(() => "上下文包内容"),
        reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
          errCalls += 1
          options?.onSemanticReviewCompleted?.()
          if (errCalls === 1) return []
          return [{
            severity: "error" as const,
            type: errType,
            message: `终稿阻断错误-${errType}`,
            evidence: "片段",
            relatedMemory: "",
            suggestion: "回滚修复",
          }]
        }),
        streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
          const prompt = messagesPromptText(messages)
          if (prompt.includes("简单审查") || prompt.includes("去AI味")) callbacks.onToken(polished)
          else if (prompt.includes("正文")) callbacks.onToken(draft)
          else callbacks.onToken("写作任务书内容")
          callbacks.onDone()
        }),
      }
      const rollbackThinking: string[] = []
      const rolled = await runDeepChapterGeneration(
        { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, genre: "mystery", llmConfig, novelConfig },
        { onThinking: (c) => rollbackThinking.push(c) },
        errorDeps,
      )
      expect(rolled.finalContent).toBe(draft)
      expect(rolled.decisionGates.overall).toBe("pass")
      expect(rolled.finalConsistencyReviewed).toBe(true)
      expect(rollbackThinking.join("\n")).toContain("阶段7.6：终稿复核回滚")
    }
  })

  it("7) N-2v2: 阶段7超时返回部分正文（partialState.reason !== null）即使改文也跳过阶段7.6复核", async () => {
    const draft = chapterText("阶段四已审完整正文", 3000)
    const partialPolished = chapterText("阶段七润色一半后超时的部分正文", 1500)
    const inactivityError = new Error(
      "Claude Code CLI produced no additional stream output within 30 seconds.",
    )
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      options?.onSemanticReviewCompleted?.()
      return []
    })
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter,
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(partialPolished)
          callbacks.onError(inactivityError)
          return
        }
        if (prompt.includes("正文")) {
          callbacks.onToken(draft)
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (c) => thinking.push(c) },
      deps,
    )

    expect(result.partial).toBe(true)
    expect(result.partialReason).toContain("produced no additional stream output")
    expect(result.finalContent).toBe(partialPolished)
    expect(result.finalContent).not.toBe(draft)
    expect(reviewChapter).toHaveBeenCalledTimes(1)
    expect(result.finalConsistencyReviewed).toBeUndefined()
    expect(thinking.join("\n")).not.toContain("阶段7.6")
  })

  it("8) N-2v2: 阶段7规范化后交付正文为空（deliveredContent.trim().length === 0）即使改文也跳过阶段7.6复核", async () => {
    const draft = Array.from(
      { length: 120 },
      (_, i) => `雨夜旧屋里的灯影忽明忽暗，主角沿着木梯核对${"甲乙丙丁戊己庚辛壬癸"[i % 10]}${"子丑寅卯辰巳午未申酉戌亥"[i % 12]}处暗记。`,
    ).join("").slice(0, 3000)
    // "值得注意的是" 命中 DELETE_ON_SIGHT：finalPolishChapter 非空透传，经 formatNormalize 删除后交付正文为空串
    const polishOnlyDeleteOnSight = "值得注意的是"
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      options?.onSemanticReviewCompleted?.()
      return []
    })
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter,
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(polishOnlyDeleteOnSight)
        } else if (prompt.includes("正文")) {
          callbacks.onToken(draft)
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (c) => thinking.push(c) },
      deps,
    )

    expect(result.partial).toBe(false)
    expect(result.finalContent.trim()).toBe("")
    expect(reviewChapter).toHaveBeenCalledTimes(1)
    expect(result.finalConsistencyReviewed).toBeUndefined()
    expect(thinking.join("\n")).not.toContain("阶段7.6")
  })
})

describe("R2-W05 & R2-W03：StateDelta 真阻断 / 容错损坏 JSON / Stage 6.6 按章号定位替换 / 阶段7.6 genre 透传", () => {
  it("stateDeltaBlocksTrackA=true 遇已故角色活跃：落 P0 consistency 门真实阻断并触发返修", async () => {
    mockStoreFile("character-states.json", {
      characters: [{
        characterName: "老周",
        isAlive: false,
        deathChapter: 1,
        status: "已故",
        currentLocation: "旧宅",
        equipment: [],
        abilities: [],
        relationships: {},
        lastUpdatedChapter: 1,
        lastUpdatedAt: "2026-01-01T00:00:00.000Z",
      }],
      lastUpdated: "2026-01-01T00:00:00.000Z",
    })
    const draftWithDeadChar = chapterText("老周推开木门走进雨夜里，神色平静。", 2600)
    const repairedDraft = chapterText("沈鸢独自推开木门走进雨夜里，神色平静。", 2600)
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      options?.onSemanticReviewCompleted?.()
      return []
    })
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter,
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(repairedDraft)
        } else if (prompt.includes("[REVISION_STAGE_MARKER]") || prompt.includes("请根据审稿问题返修")) {
          callbacks.onToken(repairedDraft)
        } else if (prompt.includes("正文")) {
          callbacks.onToken(draftWithDeadChar)
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "写第3章",
        chapterNumber: 3,
        genre: "duanpian",
        llmConfig,
        novelConfig: { ...novelConfig, stateDeltaBlocksTrackA: true, stateDeltaLightCheckEnabled: true },
      },
      {},
      deps,
    )

    expect(result.revised).toBe(true)
    expect(result.retryCount).toBe(1)
    expect(result.decisionGates.consistency.status).toBe("passed")
    expect(result.finalContent).not.toContain("老周")
  })

  it("S1-C (WARN-03): tuili 下机械 state_delta_light_check 经单轮 resettle_only 消除且 revised=false 时不回灌过期初稿 stateDelta 错误", async () => {
    let charStateReads = 0
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("character-states.json")) {
        charStateReads += 1
        return JSON.stringify({
          characters: [{
            characterName: "老周",
            isAlive: charStateReads > 1,
            ...(charStateReads === 1 ? { deathChapter: 1, status: "已故" } : { status: "在场" }),
            currentLocation: "旧宅",
            equipment: [],
            abilities: [],
            relationships: {},
            lastUpdatedChapter: 1,
            lastUpdatedAt: "2026-01-01T00:00:00.000Z",
          }],
          lastUpdated: "2026-01-01T00:00:00.000Z",
        })
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
      err.code = "ENOENT"
      throw err
    })
    const draft = chapterText("老周推开木门走进雨夜里，神色平静。", 2600)
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      options?.onSemanticReviewCompleted?.()
      return []
    })
    const revisionPrompts: string[] = []
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter,
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("[REVISION_STAGE_MARKER]") || prompt.includes("请根据审稿问题返修")) {
          revisionPrompts.push(prompt)
          callbacks.onToken(draft)
        } else if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(draft)
        } else if (prompt.includes("正文")) {
          callbacks.onToken(draft)
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "写第3章",
        chapterNumber: 3,
        genre: "tuili",
        llmConfig,
        novelConfig: {
          ...novelConfig,
          autoGenerateChapterTitle: false,
          stateDeltaBlocksTrackA: true,
          stateDeltaLightCheckEnabled: true,
        },
      },
      {},
      deps,
    )

    expect(revisionPrompts).toHaveLength(0)
    expect(result.revised).toBe(false)
    expect(result.retryCount).toBe(0)
    expect(result.manualReviewRequired).toBe(false)
    expect(result.decisionGates.consistency.status).toBe("passed")
    expect(result.reviewResults.some((item) => item.type === "state_delta_light_check")).toBe(false)
  })

  it("损坏的嵌入式 state-delta JSON 块不崩掉轻检，优雅回退 heuristic 并仍产出告警", async () => {
    mockStoreFile("character-states.json", {
      characters: [{
        characterName: "老周",
        isAlive: false,
        deathChapter: 1,
        status: "已故",
        currentLocation: "旧宅",
        equipment: [],
        abilities: [],
        relationships: {},
        lastUpdatedChapter: 1,
        lastUpdatedAt: "2026-01-01T00:00:00.000Z",
      }],
      lastUpdated: "2026-01-01T00:00:00.000Z",
    })
    const draftWithBrokenJson = `${chapterText("老周推开木门走进院子。", 2600)}\n\`\`\`json state-delta\n{ "activeMentions": ["老周", }\n\`\`\`\n`
    const deps = createDeps()
    vi.mocked(deps.streamChat).mockImplementation(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      const prompt = messagesPromptText(messages)
      if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
        callbacks.onToken(chapterText("终稿正文", 2600))
      } else if (prompt.includes("正文")) {
        callbacks.onToken(draftWithBrokenJson)
      } else {
        callbacks.onToken("写作任务书内容")
      }
      callbacks.onDone()
    })
    const thinking: string[] = []
    const result = await runDeepChapterGeneration(
      residualBaseInput({ novelConfig: { ...novelConfig, stateDeltaBlocksTrackA: false, stateDeltaLightCheckEnabled: true } }),
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    expect(thinking.join("\n")).toContain("阶段3.7：StateDelta 轻检")
    expect(thinking.join("\n")).toContain("启发式")
    expect(result.reviewResults.some((r) => r.type === "state_delta_light_check" && r.message.includes("老周"))).toBe(true)
  })

  it("Stage 6.6 重写中间章（第2章）按 chapterNumber 精准替换第2章而不覆写末章（第3章），且阶段7.6 透传 genre", async () => {
    vi.mocked(fsListMock).mockResolvedValue([
      { name: "1", path: "/proj/.novel/chapters/1", is_dir: true, children: [] },
      { name: "2", path: "/proj/.novel/chapters/2", is_dir: true, children: [] },
      { name: "3", path: "/proj/.novel/chapters/3", is_dir: true, children: [] },
    ])
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("/1/draft.md")) return "第1章：他身上有3把剑。"
      if (path.endsWith("/2/draft.md")) return "第2章旧稿：他身上有99把剑。"
      // 第3章与新写第2章数值矛盾（第3章有7把剑 vs 新第2章有3把剑）；若错误覆写第3章则会漏检第3章！
      if (path.endsWith("/3/draft.md")) return "第3章：他身上有7把剑。"
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })
    const draft = chapterText("第2章初稿：他身上有3把剑。", 2600)
    const polished = chapterText("第2章终稿：他身上有3把剑。", 2600)
    const reviewGenres: Array<string | undefined> = []
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      reviewGenres.push(options?.genre)
      options?.onSemanticReviewCompleted?.()
      return []
    })
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter,
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(polished)
        } else if (prompt.includes("正文")) {
          callbacks.onToken(draft)
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []
    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "重写第2章", chapterNumber: 2, genre: "mystery", llmConfig, novelConfig },
      { onThinking: (c) => thinking.push(c) },
      deps,
    )
    // 阶段4 与 阶段7.6 均透传 genre="mystery"
    expect(reviewGenres).toEqual(["mystery", "mystery"])
    // 第3章（7把剑）未被覆写，故与新第2章（3把剑）比对命中数值一致性提示，且不再包含旧第2章的 99
    const numericMsg = thinking.find((t) => t.includes("数值一致性检查")) ?? ""
    expect(numericMsg).toContain("数值一致性检查")
    expect(numericMsg).not.toContain("99")
  })

  it("R2-W09 IC-02: buildContextPack 失败降级空包时强制 manualReviewRequired=true、阻断 consistency/overall 绿灯且不签发 finalConsistencyReviewed", async () => {
    const draft = chapterText("空上下文降级初稿正文内容", 2600)
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      options?.onSemanticReviewCompleted?.()
      return []
    })
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => {
        throw new Error("storage offline")
      }),
      contextPackToPrompt: vi.fn(() => ""),
      reviewChapter,
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(draft)
        } else if (prompt.includes("正文")) {
          callbacks.onToken(draft)
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []
    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onThinking: (c) => thinking.push(c) },
      deps,
    )

    expect(result.manualReviewRequired).toBe(true)
    expect(result.decisionGates.consistency.status).toBe("pending")
    expect(result.decisionGates.consistency.verdict).toBe("pending")
    expect(result.decisionGates.consistency.manual_review_required).toBe(true)
    expect(result.decisionGates.overall).toBe("pending")
    expect(result.finalConsistencyReviewed).toBeUndefined()
    expect(thinking.join("\n")).toContain("上下文包构建失败")
  })

  it("R2: Stage 6.6 优先读取 wiki/chapters/ 正式章（忽略草稿后缀，解析 frontmatter chapter_number）", async () => {
    vi.mocked(fsListMock).mockImplementation(async (dir?: string) => {
      if (String(dir).endsWith("/wiki/chapters")) {
        return [
          { name: "chapter-001.md", path: "E:/Novel/wiki/chapters/chapter-001.md", is_dir: false },
          { name: "chapter-002-去AI味稿.md", path: "E:/Novel/wiki/chapters/chapter-002-去AI味稿.md", is_dir: false },
          { name: "custom-name.md", path: "E:/Novel/wiki/chapters/custom-name.md", is_dir: false },
        ]
      }
      return []
    })
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("chapter-001.md")) return "---\nchapter_number: 1\n---\n第1章：他身上有3把剑。"
      if (path.endsWith("custom-name.md")) return "---\nchapter_number: 3\n---\n第3章：他身上有8把剑。"
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })

    const draft = chapterText("第2章正文：他身上有3把剑。", 2600)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
        opts?.onSemanticReviewCompleted?.()
        return []
      }),
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) callbacks.onToken(draft)
        else if (prompt.includes("正文")) callbacks.onToken(draft)
        else callbacks.onToken("写作任务书内容")
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []
    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "写第2章", chapterNumber: 2, llmConfig, novelConfig },
      { onThinking: (c) => thinking.push(c) },
      deps,
    )

    const numericMsg = thinking.find((t) => t.includes("数值一致性检查")) ?? ""
    expect(numericMsg).toContain("数值一致性检查")
    expect(numericMsg).toContain("8")

    // 异常降级：wiki/chapters 列表抛错且 .novel/chapters 也为空时非致命不阻断，单章读错跳过继续
    vi.mocked(fsListMock).mockImplementationOnce(async () => {
      throw new Error("wiki chapters io down")
    }).mockResolvedValueOnce([])
    const fallbackRes = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "写第2章", chapterNumber: 2, llmConfig, novelConfig },
      {},
      deps,
    )
    expect(fallbackRes.finalContent).toContain("第2章正文")
  })

  it("R2-W06: sceneBreakdownEnabled=true 时阶段1.5场景拆解蓝图注入阶段2任务书与阶段3初稿提示词", async () => {
    const { runSceneBreakdown } = await import("./scene-breakdown")
    vi.mocked(runSceneBreakdown).mockResolvedValueOnce({
      scenes: [
        {
          sceneId: "S1",
          sceneTitle: "祠堂对峙",
          location: "沈家祠堂",
          characters: ["沈鸢", "管事"],
          goal: "逼问旧账本下落",
          tension: "门外雷声大作",
          beat: "中段反转",
        },
      ],
    })
    const draft = chapterText("祠堂对峙正文内容。", 2600)
    const capturedStagePrompts: string[] = []
    let callIdx = 0
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
        opts?.onSemanticReviewCompleted?.()
        return []
      }),
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        capturedStagePrompts.push(prompt)
        callIdx += 1
        if (callIdx === 1) {
          callbacks.onToken("写作任务书内容")
        } else {
          callbacks.onToken(draft)
        }
        callbacks.onDone()
      }),
    }

    await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "生成第3章",
        chapterNumber: 3,
        llmConfig,
        novelConfig: { ...novelConfig, sceneBreakdownEnabled: true },
      },
      {},
      deps,
    )

    // 第 1 次 streamChat 为阶段2任务书，第 2 次为阶段3初稿，第 3 次为阶段6/7终稿润色（#194.8d）：三处均注入场景拆解蓝图
    expect(capturedStagePrompts.length).toBeGreaterThanOrEqual(3)
    expect(capturedStagePrompts[0]).toContain("## 阶段1.5：场景拆解蓝图")
    expect(capturedStagePrompts[0]).toContain("祠堂对峙")
    expect(capturedStagePrompts[1]).toContain("## 阶段1.5：场景拆解蓝图")
    expect(capturedStagePrompts[1]).toContain("逼问旧账本下落")
    expect(capturedStagePrompts[2]).toContain("## 阶段1.5：场景拆解蓝图")
    expect(capturedStagePrompts[2]).toContain("祠堂对峙")
    expect(capturedStagePrompts[2]).toContain("逼问旧账本下落")
  })

  it("P3-B2: 原生管线按角色锁定温度（planner 0.5 / writing 0.8 / polish 0.6）并路由可选 plannerModel / polishModel 槽位", async () => {
    const draft = chapterText("主角在雨夜走进祠堂，发现族谱缺页并听到门外动静。", 2600)
    const calls: Array<{ model: string; temperature?: number }> = []
    let callIdx = 0
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
        opts?.onSemanticReviewCompleted?.()
        return []
      }),
      runSixDimensionReview: vi.fn(async () => ({})),
      streamChat: vi.fn(async (cfg: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks, _signal, overrides) => {
        calls.push({ model: cfg.model, temperature: overrides?.temperature })
        callIdx += 1
        if (callIdx === 1) {
          callbacks.onToken("【写作任务书】\n1. 开场承接门缝冷光\n2. 发现族谱缺页\n3. 留下危险钩子")
        } else {
          callbacks.onToken(draft)
        }
        callbacks.onDone()
      }),
    }

    await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "生成第3章",
        chapterNumber: 3,
        llmConfig: { ...llmConfig, model: "main-writer-model" },
        novelConfig: {
          ...novelConfig,
          deepPreviousChaptersAnalysis: true,
          plannerModel: "planner-slot-model",
          polishModel: "polish-slot-model",
          autoGenerateChapterTitle: false,
        },
      },
      {},
      deps,
    )

    // 阶段0 前情分析使用 plannerModel，且透传本次生成的非空 llmTraceRunId
    expect(vi.mocked(analyzePreviousChapters)).toHaveBeenCalledWith(
      "E:/Novel",
      3,
      expect.objectContaining({ model: "planner-slot-model" }),
      3,
      undefined,
      expect.stringMatching(/^deep-ch3-/),
    )
    // 阶段2 任务书 (planner 0.5) → 阶段3 初稿 (writing 0.8) → 阶段6 润色 (polish 0.6)
    expect(calls.length).toBeGreaterThanOrEqual(3)
    expect(calls[0]).toEqual({ model: "planner-slot-model", temperature: 0.5 })
    expect(calls[1]).toEqual({ model: "main-writer-model", temperature: 0.8 })
    expect(calls[calls.length - 1]).toEqual({ model: "polish-slot-model", temperature: 0.6 })
  })
})

describe("W2-1: Stage 7.6 六维复核保留、回滚与 manualHandoff 契约", () => {
  it("Stage 7.6 终稿复核通过时执行 runSixDimensionReview、更新 dimensionResults 并写入 onCheckpoint", async () => {
    const draft = chapterText("阶段4稳妥初稿")
    const polished = chapterText("阶段7去AI味终稿")
    const stage4Dims: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> = {
      consistency: {
        dimensionKey: "consistency",
        score: 86,
        status: "pass",
        summary: "stage4-dims",
        thinking: "",
        issues: [],
      },
    }
    const stage76Dims: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> = {
      consistency: {
        dimensionKey: "consistency",
        score: 96,
        status: "pass",
        summary: "stage76-dims-updated",
        thinking: "",
        issues: [],
      },
    }

    const reviewChapter = vi.fn(async (
      _projectPath: string,
      _content: string,
      _chapterNumber?: number,
      options?: { onSemanticReviewCompleted?: () => void },
    ) => {
      options?.onSemanticReviewCompleted?.()
      return []
    })
    const runSixDimensionReview = vi.fn(async (_args?: { chapterContent?: string }) =>
      runSixDimensionReview.mock.calls.length === 1 ? stage4Dims : stage76Dims,
    )
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter,
      runSixDimensionReview,
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(polished)
        } else if (prompt.includes("正文")) {
          callbacks.onToken(draft)
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
    }
    const checkpoints: DeepChapterGenerationResumeCheckpoint[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      { onCheckpoint: (cp) => { checkpoints.push(cp) } },
      deps,
    )

    expect(runSixDimensionReview).toHaveBeenCalledTimes(2)
    expect(runSixDimensionReview.mock.calls[1]?.[0]?.chapterContent).toBe(polished)
    expect(result.finalContent).toBe(polished)
    expect(result.dimensionResults).toEqual(stage76Dims)
    const lastCheckpoint = checkpoints[checkpoints.length - 1]
    expect(lastCheckpoint?.semanticallyReviewedContent).toBe(polished)
    expect(lastCheckpoint?.dimensionResults).toEqual(stage76Dims)
  })

  it("Stage 7.6 复核触发 ReviewParseError 时回滚至 stage45.dimensionResults 与 stage45.currentContent", async () => {
    const draft = chapterText("阶段4稳妥初稿")
    const polished = chapterText("阶段7去AI味损坏稿")
    const stage4Dims: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> = {
      consistency: {
        dimensionKey: "consistency",
        score: 91,
        status: "pass",
        summary: "stage4-baseline",
        thinking: "",
        issues: [],
      },
    }
    const staleStage76Dims: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> = {
      pacing: {
        dimensionKey: "pacing",
        score: 25,
        status: "low",
        summary: "corrupted-stage76-dims",
        thinking: "",
        issues: [],
      },
    }

    let reviewCalls = 0
    const reviewChapter = vi.fn(async (
      _projectPath: string,
      _content: string,
      _chapterNumber?: number,
      options?: { onSemanticReviewCompleted?: () => void },
    ) => {
      reviewCalls += 1
      if (reviewCalls === 1) {
        options?.onSemanticReviewCompleted?.()
        return []
      }
      throw new ReviewParseError("broken-json", "unexpected token")
    })
    const runSixDimensionReview = vi.fn(async () =>
      runSixDimensionReview.mock.calls.length === 1 ? stage4Dims : staleStage76Dims,
    )
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter,
      runSixDimensionReview,
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(polished)
        } else if (prompt.includes("正文")) {
          callbacks.onToken(draft)
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
    )

    expect(result.finalContent).toBe(draft)
    expect(result.dimensionResults).toEqual(stage4Dims)
  })

  it("Stage 5 触发 ReviewParseError 进入 manualHandoff 时保留阶段4既有 dimensionResults", async () => {
    const draft = chapterText("阶段4待人工接入初稿")
    const stage4Dims: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> = {
      character: {
        dimensionKey: "character",
        score: 88,
        status: "pass",
        summary: "stage4-dims-before-handoff",
        thinking: "",
        issues: [],
      },
    }
    const blockingIssue: NovelReviewResult = {
      severity: "error",
      type: "plot",
      message: "需要返修的阻塞剧情问题",
      evidence: "阶段4待人工接入初稿",
      relatedMemory: "",
      suggestion: "调整关键冲突",
    }

    let reviewCalls = 0
    const reviewChapter = vi.fn(async (
      _projectPath: string,
      _content: string,
      _chapterNumber?: number,
      options?: { onSemanticReviewCompleted?: () => void },
    ) => {
      reviewCalls += 1
      if (reviewCalls === 1) {
        options?.onSemanticReviewCompleted?.()
        return [blockingIssue]
      }
      throw new ReviewParseError("broken-json", "stage5 parse failure")
    })
    const runSixDimensionReview = vi.fn(async () => stage4Dims)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter,
      runSixDimensionReview,
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        if (prompt.includes("返修")) {
          callbacks.onToken(chapterText("返修正文内容"))
        } else if (prompt.includes("正文")) {
          callbacks.onToken(draft)
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
    )

    expect(result.manualReviewRequired).toBe(true)
    expect(result.dimensionResults).toEqual(stage4Dims)
  })

  it("W2-2: streamChat 上报 onUsage 时按单次运行采集并汇总 llmCacheTelemetry", async () => {
    let callIdx = 0
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        const currentCall = callIdx++
        if (currentCall === 0) {
          callbacks.onToken("写作任务书内容")
          callbacks.onUsage?.({ input: 200, output: 50, cachedInput: 0 })
        } else if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(chapterText("最终去AI味正文"))
          callbacks.onUsage?.({ input: 400, output: 100, cachedInput: 300, cacheWriteInput: 20 })
        } else {
          callbacks.onToken(chapterText("初稿正文内容"))
          callbacks.onUsage?.({ input: 300, output: 80, cachedInput: 200 })
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
    )

    expect(result.llmCacheTelemetry).toMatchObject({
      totalRequests: 3,
      requests: 3,
      hits: 2,
      misses: 1,
      inputTokens: 900,
      outputTokens: 230,
      cachedInputTokens: 500,
      cacheWriteTokens: 20,
      savedTokens: 500,
      totalTokens: 1130,
    })
    expect(result.llmCacheTelemetry?.hitRatePct).toBeCloseTo((2 / 3) * 100, 6)
  })

  it("W2-2: streamChat 未回调 onUsage 但 snapshot 存在匹配 traceRunId 记录时按 run-scoped 精准汇总 llmCacheTelemetry", async () => {
    let observedTraceRunId: string | undefined
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      getLlmRequestTraceSnapshot: vi.fn(() => {
        const requests = [
          buildLlmRequestCacheTrace({
            config: llmConfig,
            traceRunId: "foreign-concurrent-run",
            startedAt: 5,
            finishedAt: 9,
            usage: { inputTokens: 9_999, outputTokens: 999, cachedInputTokens: 0 },
            status: "success",
          }),
        ]
        if (observedTraceRunId) {
          requests.push(
            buildLlmRequestCacheTrace({
              config: llmConfig,
              traceRunId: observedTraceRunId,
              startedAt: 10,
              finishedAt: 20,
              usage: { inputTokens: 150, outputTokens: 40, cachedInputTokens: 100 },
              status: "success",
            }),
          )
        }
        return { requests, omittedRequestCount: 0 }
      }),
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks, _sig?: AbortSignal, overrides?: { traceRunId?: string }) => {
        observedTraceRunId = observedTraceRunId ?? overrides?.traceRunId
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(chapterText("最终去AI味正文"))
        } else if (prompt.includes("正文")) {
          callbacks.onToken(chapterText("初稿正文内容"))
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
    )
    expect(observedTraceRunId).toBeTruthy()
    expect(result.llmCacheTelemetry).toMatchObject({
      totalRequests: 1,
      requests: 1,
      hits: 1,
      inputTokens: 150,
      outputTokens: 40,
      cachedInputTokens: 100,
      savedTokens: 100,
      totalTokens: 190,
    })
  })

  it("W2-2: 零 usage 且无全局新增 trace 时省略 llmCacheTelemetry", async () => {
    const deps = createDeps()
    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
    )
    expect(result.llmCacheTelemetry).toBeUndefined()
  })

  it("W2-2: snapshot 仅按当前 run 的 traceRunId 归因（含 review、隔离并发外来请求、不与本地 wrapper 双倍计数）", async () => {
    const globalTraces: ReturnType<typeof buildLlmRequestCacheTrace>[] = [
      // 无 traceRunId 遗留请求与并发其他章节请求必须被完全隔离
      buildLlmRequestCacheTrace({
        config: llmConfig,
        startedAt: 1,
        finishedAt: 2,
        usage: { inputTokens: 7_777, outputTokens: 700, cachedInputTokens: 0 },
        status: "success",
      }),
      buildLlmRequestCacheTrace({
        config: llmConfig,
        traceRunId: "other-chapter-concurrent-run",
        startedAt: 3,
        finishedAt: 4,
        usage: { inputTokens: 8_888, outputTokens: 800, cachedInputTokens: 0 },
        status: "success",
      }),
    ]
    let reviewTraceRunId: string | undefined
    let callIdx = 0
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
        reviewTraceRunId = options?.traceRunId
        // 模拟 reviewChapter 内部静态调用 streamChat 写入全局 trace collector（绕过 trackedDeps.streamChat）
        globalTraces.push(
          buildLlmRequestCacheTrace({
            config: llmConfig,
            traceRunId: options?.traceRunId,
            startedAt: 20,
            finishedAt: 30,
            prefixFingerprint: "pf-review-1",
            usage: { inputTokens: 500, outputTokens: 120, cachedInputTokens: 400 },
            status: "success",
          }),
        )
        return []
      }),
      getLlmRequestTraceSnapshot: vi.fn(() => ({
        requests: [...globalTraces],
        omittedRequestCount: 0,
      })),
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks, _sig?: AbortSignal, overrides?: { traceRunId?: string }) => {
        const prompt = messagesPromptText(messages)
        const currentCall = callIdx++
        if (currentCall === 0) {
          callbacks.onToken("写作任务书内容")
          callbacks.onUsage?.({ input: 200, output: 50, cachedInput: 0 })
          globalTraces.push(
            buildLlmRequestCacheTrace({
              config: llmConfig,
              traceRunId: overrides?.traceRunId,
              startedAt: 1,
              finishedAt: 10,
              prefixFingerprint: "pf-stage-0",
              usage: { inputTokens: 200, outputTokens: 50, cachedInputTokens: 0 },
              status: "success",
            }),
          )
        } else if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(chapterText("最终去AI味正文"))
        } else {
          callbacks.onToken(chapterText("初稿正文内容"))
          callbacks.onUsage?.({ input: 300, output: 80, cachedInput: 200 })
          globalTraces.push(
            buildLlmRequestCacheTrace({
              config: llmConfig,
              traceRunId: overrides?.traceRunId,
              startedAt: 11,
              finishedAt: 19,
              prefixFingerprint: "pf-stage-1",
              usage: { inputTokens: 300, outputTokens: 80, cachedInputTokens: 200 },
              status: "success",
            }),
          )
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
    )

    expect(reviewTraceRunId).toBeTruthy()
    expect(result.llmCacheTelemetry).toMatchObject({
      totalRequests: 3,
      requests: 3,
      hits: 2,
      misses: 1,
      inputTokens: 1_000,
      outputTokens: 250,
      cachedInputTokens: 600,
      savedTokens: 600,
      totalTokens: 1_250,
    })
    expect(result.llmCacheTelemetry?.byProvider?.[llmConfig.provider]?.requests).toBe(3)
    expect(result.llmCacheTelemetry?.hitRatePct).toBeCloseTo((2 / 3) * 100, 6)
  })

  it("WARN-04: subscribeLlmRequestTrace 优先采集、防止生产双倍计数、隔离并发 traceRunId 且在异常/正常结束必定退订", async () => {
    const listeners = new Set<(trace: ReturnType<typeof buildLlmRequestCacheTrace>) => void>()
    const unsubSpies: Array<ReturnType<typeof vi.fn>> = []
    const subscribeSpy = vi.fn((listener: (trace: ReturnType<typeof buildLlmRequestCacheTrace>) => void) => {
      listeners.add(listener)
      const unsub = vi.fn(() => {
        listeners.delete(listener)
      })
      unsubSpies.push(unsub)
      return unsub
    })
    const emitTrace = (trace: ReturnType<typeof buildLlmRequestCacheTrace>) => {
      for (const l of [...listeners]) l(trace)
    }

    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      subscribeLlmRequestTrace: subscribeSpy,
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks, _sig?: AbortSignal, overrides?: { traceRunId?: string }) => {
        const prompt = messagesPromptText(messages)
        // 同时发送当前 run 与并发外来 run 的订阅事件，并回调 onUsage 填充 localFallbackCollector
        emitTrace(
          buildLlmRequestCacheTrace({
            config: llmConfig,
            traceRunId: overrides?.traceRunId,
            startedAt: 100 + listeners.size,
            finishedAt: 110 + listeners.size,
            usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 50 },
            status: "success",
          }),
        )
        emitTrace(
          buildLlmRequestCacheTrace({
            config: llmConfig,
            traceRunId: "concurrent-foreign-run",
            startedAt: 200,
            finishedAt: 210,
            usage: { inputTokens: 9_000, outputTokens: 900, cachedInputTokens: 0 },
            status: "success",
          }),
        )
        callbacks.onUsage?.({ input: 100, output: 20, cachedInput: 50 })
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(chapterText("最终去AI味正文"))
        } else if (prompt.includes("正文")) {
          callbacks.onToken(chapterText("初稿正文内容"))
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
    )

    expect(subscribeSpy).toHaveBeenCalledTimes(1)
    expect(unsubSpies[0]).toHaveBeenCalledTimes(1)
    expect(listeners.size).toBe(0)
    // 3 次 streamChat（任务书 + 初稿 + 去AI味），必须严格为 3 而非 6（无双倍计数）且不含外来 run
    expect(result.llmCacheTelemetry).toMatchObject({
      totalRequests: 3,
      requests: 3,
      hits: 3,
      inputTokens: 300,
      outputTokens: 60,
      cachedInputTokens: 150,
    })

    // 异常退出路径（reviewChapter 抛错上抛）也必须执行退订
    const failingDeps: DeepChapterGenerationDeps = {
      ...deps,
      reviewChapter: vi.fn(async () => {
        throw new Error("review exploded")
      }),
    }
    await expect(
      runDeepChapterGeneration(
        { projectPath: "E:/Novel", userRequest: "生成第4章", chapterNumber: 4, llmConfig, novelConfig },
        {},
        failingDeps,
      ),
    ).rejects.toThrow("review exploded")
    expect(unsubSpies[1]).toHaveBeenCalledTimes(1)
    expect(listeners.size).toBe(0)
  })

  it("WARN-04: 超过 32 次 LLM 请求无截断采集，且 reviewChapter / runSixDimensionReview / generateChapterTitle / Stage 7.6 共用同一 llmTraceRunId", async () => {
    const listeners = new Set<(trace: ReturnType<typeof buildLlmRequestCacheTrace>) => void>()
    const capturedIds: {
      streamChat: string[]
      reviewChapter: string[]
      sixDim: string[]
      title: string[]
    } = { streamChat: [], reviewChapter: [], sixDim: [], title: [] }
    let emitted = 0

    titleGeneratorStub.impl = async (_content, _ch, _cfg, _signal, traceRunId) => {
      if (traceRunId) capturedIds.title.push(traceRunId)
      return "第3章 风起青萍"
    }

    try {
      const deps: DeepChapterGenerationDeps = {
        buildContextPack: vi.fn(async () => contextPack),
        contextPackToPrompt: vi.fn(() => "上下文包内容"),
        subscribeLlmRequestTrace: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        // 快照刻意只返最后 32 条，验证订阅路径不受 32 条环形缓冲截断影响
        getLlmRequestTraceSnapshot: vi.fn(() => ({
          requests: Array.from({ length: 32 }, (_, idx) =>
            buildLlmRequestCacheTrace({
              config: llmConfig,
              traceRunId: capturedIds.streamChat[0],
              startedAt: idx,
              finishedAt: idx + 1,
              usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
              status: "success",
            }),
          ),
          omittedRequestCount: 6,
        })),
        reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
          if (options?.traceRunId) capturedIds.reviewChapter.push(options.traceRunId)
          options?.onSemanticReviewCompleted?.()
          return []
        }),
        runSixDimensionReview: vi.fn(async (params) => {
          if (params.traceRunId) capturedIds.sixDim.push(params.traceRunId)
          return {}
        }),
        streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks, _sig?: AbortSignal, overrides?: { traceRunId?: string }) => {
          const rid = overrides?.traceRunId
          if (rid) capturedIds.streamChat.push(rid)
          const prompt = messagesPromptText(messages)
          if (emitted === 0 && rid) {
            emitted = 38
            for (let i = 0; i < 38; i++) {
              for (const l of [...listeners]) {
                l(
                  buildLlmRequestCacheTrace({
                    config: llmConfig,
                    traceRunId: rid,
                    startedAt: 1000 + i * 10,
                    finishedAt: 1005 + i * 10,
                    usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 5 },
                    status: "success",
                  }),
                )
              }
            }
          }
          const traceDraft = chapterText("初稿正文内容")
          if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
            callbacks.onToken(traceDraft.replace("初稿正文内容", "最终去AI味正文（已润色改写触发7.6）"))
          } else if (prompt.includes("正文")) {
            callbacks.onToken(traceDraft)
          } else {
            callbacks.onToken("写作任务书内容")
          }
          callbacks.onDone()
        }),
      }

      const result = await runDeepChapterGeneration(
        {
          projectPath: "E:/Novel",
          userRequest: "生成第3章",
          chapterNumber: 3,
          llmConfig,
          novelConfig: { ...novelConfig, autoGenerateChapterTitle: true },
          // 本用例刻意注入 38 条 trace 以验证 >32 环形缓冲不截断，显式抬高预算上限避免自触发默认 28 次熔断
          budgetLimits: { maxLlmCalls: 64, maxTotalTokens: 500_000 },
        },
        {},
        deps,
      )

      const runId = capturedIds.streamChat[0]
      expect(runId).toBeTruthy()
      // Stage 4 + Stage 7.6 两次完整复核、6-dim、标题生成及全部 streamChat 均持同一 llmTraceRunId
      expect(capturedIds.reviewChapter).toEqual([runId, runId])
      expect(capturedIds.sixDim).toEqual([runId, runId])
      expect(capturedIds.title).toEqual([runId])
      expect(capturedIds.streamChat.every((id) => id === runId)).toBe(true)

      // 38 条全部留存，未因全局 32 环截断丢失前 6 条
      expect(result.llmCacheTelemetry).toMatchObject({
        totalRequests: 38,
        requests: 38,
        hits: 38,
        inputTokens: 380,
        outputTokens: 190,
        cachedInputTokens: 190,
      })
    } finally {
      titleGeneratorStub.impl = undefined
      titleGeneratorStub.calls = 0
    }
  })

  it("WARN-05 / SPEC-W25-01: runDeepChapterGeneration 将同一非空 llmTraceRunId 透传给前情分析与场景拆解阶段", async () => {
    vi.mocked(analyzePreviousChapters).mockClear()
    vi.mocked(analyzePreviousChapters).mockResolvedValueOnce("前情分析：主线暗潮涌动。")
    vi.mocked(runSceneBreakdown).mockClear()
    vi.mocked(runSceneBreakdown).mockResolvedValueOnce({
      scenes: [
        {
          sceneId: "S1",
          sceneTitle: "雨夜试探",
          location: "旧宅回廊",
          characters: ["沈鸢", "周砚"],
          goal: "试探线索真伪",
          tension: "门外守卫随时折返",
          beat: "开场交锋",
        },
      ],
    })

    const streamChatRunIds: string[] = []
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
        options?.onSemanticReviewCompleted?.()
        return []
      }),
      runSixDimensionReview: vi.fn(async () => ({})),
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks, _sig?: AbortSignal, overrides?: { traceRunId?: string }) => {
        if (overrides?.traceRunId) streamChatRunIds.push(overrides.traceRunId)
        const prompt = messagesPromptText(messages)
        if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
          callbacks.onToken(chapterText("最终去AI味正文"))
        } else if (prompt.includes("正文")) {
          callbacks.onToken(chapterText("初稿正文内容"))
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
    }

    await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "生成第3章",
        chapterNumber: 3,
        llmConfig,
        novelConfig: {
          ...novelConfig,
          deepPreviousChaptersAnalysis: true,
          sceneBreakdownEnabled: true,
        },
      },
      {},
      deps,
    )

    const runId = streamChatRunIds[0]
    expect(runId).toMatch(/^deep-ch3-/)
    expect(streamChatRunIds.every((id) => id === runId)).toBe(true)
    expect(vi.mocked(analyzePreviousChapters)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(analyzePreviousChapters).mock.calls[0]?.[5]).toBe(runId)
    expect(vi.mocked(runSceneBreakdown)).toHaveBeenCalledTimes(1)
    expect(
      (vi.mocked(runSceneBreakdown).mock.calls[0]?.[3] as { traceRunId?: string } | undefined)?.traceRunId,
    ).toBe(runId)
  })
})

describe("prompt-overrides.json deepChapterFinalPolish 终审去 AI 味覆写消费", () => {
  function runPolishPathCapture() {
    const capturedMessages: ChatMessage[][] = []
    const draftBody = chapterText("初稿正文内容")
    const polishedBody = draftBody.replace("初稿正文内容", "终审去AI味成品")
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        capturedMessages.push(messages)
        const stageIndex = capturedMessages.length
        if (stageIndex === 1) {
          callbacks.onToken("写作任务书内容")
        } else if (stageIndex === 2) {
          callbacks.onToken(draftBody)
        } else {
          callbacks.onToken(polishedBody)
        }
        callbacks.onDone()
      }),
    }
    return { deps, capturedMessages, draftBody, polishedBody }
  }

  it("在阶段 7 终审去 AI 味消费 deepChapterFinalPolish 覆写并保持稳定前缀，无覆写或损坏 JSON 时等价 fail-open", async () => {
    const baseInput: DeepChapterGenerationInput = {
      projectPath: "E:/Novel",
      userRequest: "生成第3章",
      chapterNumber: 3,
      llmConfig,
      novelConfig: { ...novelConfig, deepChapterReview: false },
    }
    const extractFirstPrefixBlock = (msgs: ChatMessage[]): string => {
      const content = msgs[0]?.content
      const firstBlock = Array.isArray(content) ? content[0] : undefined
      return firstBlock?.type === "text" ? firstBlock.text : ""
    }

    // 1) 无覆写基线（默认走 buildDeepChapterFinalPolishPrompt 渲染）
    const baseline = runPolishPathCapture()
    const baselineResult = await runDeepChapterGeneration(baseInput, {}, baseline.deps)
    expect(baselineResult.finalContent).toBe(baseline.polishedBody)
    expect(baseline.capturedMessages).toHaveLength(3)
    const stablePrefix = extractFirstPrefixBlock(baseline.capturedMessages[0] ?? [])
    expect(stablePrefix).toContain(contextPack.outline)
    expect(stablePrefix).toContain("上下文：\n上下文包内容")
    const defaultPolishPrompt = messagesPromptText(baseline.capturedMessages[2] ?? [])
    expect(defaultPolishPrompt.startsWith(stablePrefix)).toBe(true)
    expect(defaultPolishPrompt).toContain("[FINAL_POLISH_STAGE_MARKER]")

    // 2) 有 deepChapterFinalPolish 覆写：消费模板变量、保持稳定前缀且与任务书/初稿阶段前缀逐字节一致
    mockStoreFile("prompt-overrides.json", {
      version: 1,
      updatedAt: "2026-12-01T00:00:00.000Z",
      overrides: {
        deepChapterFinalPolish: {
          template: [
            "【终审去AI味自定义覆写】",
            "{{chapterTargetLine}}",
            "{{chapterTitleLine}}",
            "规则={{deAiRules}}",
            "任务书={{taskBrief}}",
            "正文={{currentContent}}",
          ].join("\n"),
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
      },
    })
    const overridden = runPolishPathCapture()
    const overriddenResult = await runDeepChapterGeneration(baseInput, {}, overridden.deps)
    expect(overriddenResult.finalContent).toBe(overridden.polishedBody)
    expect(overridden.capturedMessages).toHaveLength(3)

    const overridePolishPrompt = messagesPromptText(overridden.capturedMessages[2] ?? [])
    expect(overridePolishPrompt).not.toBe(defaultPolishPrompt)
    expect(overridePolishPrompt.startsWith(stablePrefix)).toBe(true)
    expect(overridePolishPrompt).toContain("【终审去AI味自定义覆写】")
    expect(overridePolishPrompt).toContain("目标章节：第3章")
    expect(overridePolishPrompt).toContain("中文小说去 AI 味补充规则")
    expect(overridePolishPrompt).toContain("任务书=写作任务书内容")
    expect(overridePolishPrompt).toContain(`正文=${overridden.draftBody}`)

    // 显式 cache_control 断点块在任务书 / 初稿 / 终审三阶段完全对齐
    const stagePrefixBlocks = overridden.capturedMessages.map(extractFirstPrefixBlock)
    expect(stagePrefixBlocks).toEqual([stablePrefix, stablePrefix, stablePrefix])

    // 3) 损坏 JSON 时 fail-open 退回默认终审提示词，与基线逐字节等价
    mockStoreFile("prompt-overrides.json", "{corrupt-final-polish-json")
    const degraded = runPolishPathCapture()
    const degradedResult = await runDeepChapterGeneration(baseInput, {}, degraded.deps)
    expect(degradedResult.finalContent).toBe(degraded.polishedBody)
    expect(degraded.capturedMessages).toHaveLength(3)
    expect(messagesPromptText(degraded.capturedMessages[2] ?? [])).toBe(defaultPolishPrompt)
  })
})

describe("DeepChapterGenerationResult stage45 drift telemetry", () => {
  it("Stage 5 返修后将 stage45.fingerprintDriftGate、styleDriftReport 与 properNounInvariance 透传到生成结果", async () => {
    const deps = createDeps([
      {
        severity: "error",
        type: "plot",
        message: "补充门缝声线索承接。",
        evidence: "初稿正文内容",
        relatedMemory: "上一章结尾",
        suggestion: "在第二段补入门缝异响的呼应。",
      },
    ])

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      deps,
    )

    expect(result.revised).toBe(true)
    expect(result.fingerprintDriftGate).toBeDefined()
    expect(typeof result.fingerprintDriftGate?.passed).toBe("boolean")
    expect(typeof result.fingerprintDriftGate?.summary).toBe("string")
    expect(result.styleDriftReport).toBeDefined()
    expect(typeof result.styleDriftReport?.drifted).toBe("boolean")
    expect(typeof result.styleDriftReport?.summary).toBe("string")
    expect(result.properNounInvariance).toBeDefined()
    expect(typeof result.properNounInvariance?.invariant).toBe("boolean")
    expect(Array.isArray(result.properNounInvariance?.preserved)).toBe(true)
    expect(typeof result.properNounInvariance?.summary).toBe("string")
  })
})

describe("P1-2 deep-chapter-generation pipeline guard & opt-in timing wiring", () => {
  it("架构红线：入参含 salvage_failed_gate 时在任何 LLM/上下文调用前即时抛错拦截", async () => {
    const deps = createDeps()
    await expect(
      runDeepChapterGeneration(
        {
          projectPath: "E:/Novel",
          userRequest: "生成第3章",
          chapterNumber: 3,
          llmConfig,
          novelConfig,
          salvage_failed_gate: true,
        } as never,
        {},
        deps,
      ),
    ).rejects.toThrow("salvage_failed_gate")

    expect(deps.buildContextPack).not.toHaveBeenCalled()
    expect(deps.streamChat).not.toHaveBeenCalled()
  })

  it("opt-in 阶段耗时采样：未开启时 pipelineTimings 为 undefined，开启后记录完整阶段耗时", async () => {
    const depsDefault = createDeps()
    const defaultResult = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig, novelConfig },
      {},
      depsDefault,
    )
    expect(defaultResult.pipelineTimings).toBeUndefined()

    const depsTraced = createDeps()
    const tracedResult = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "生成第3章",
        chapterNumber: 3,
        llmConfig,
        novelConfig,
        enableTimingTrace: true,
      },
      {},
      depsTraced,
    )
    expect(tracedResult.pipelineTimings?.enabled).toBe(true)
    expect(Object.keys(tracedResult.pipelineTimings?.byPhase ?? {})).toEqual(
      expect.arrayContaining(["context", "task_brief", "draft", "review_repair", "final_polish"]),
    )
  })

  it("W7-3: runDeepChapterGeneration 在正常结束与 flushMetrics 异常失败路径下均恢复外层 traceId", async () => {
    setMetricsTraceId("outer-m-trace")
    setLogTraceId("outer-l-trace")
    try {
      const depsOk = createDeps()
      await runDeepChapterGeneration(residualBaseInput({ chapterNumber: 5 }), {}, depsOk)
      expect(getMetricsTraceId()).toBe("outer-m-trace")
      expect(getLogTraceId()).toBe("outer-l-trace")

      vi.mocked(flushMetrics).mockRejectedValueOnce(new Error("flush exploded"))
      await expect(
        runDeepChapterGeneration(residualBaseInput({ chapterNumber: 6 }), {}, createDeps()),
      ).rejects.toThrow("flush exploded")
      expect(getMetricsTraceId()).toBe("outer-m-trace")
      expect(getLogTraceId()).toBe("outer-l-trace")
    } finally {
      setMetricsTraceId("")
      setLogTraceId("")
    }
  })

  it("A-15: DEFAULT_DEEP_CHAPTER_DEPS.streamChat 仅在 claudeCliFailoverEnabled=true 时走 streamChatWithFailover", async () => {
    const callbacks: StreamCallbacks = { onToken: vi.fn(), onDone: vi.fn(), onError: vi.fn() }
    const messages: ChatMessage[] = [{ role: "user", content: "hi" }]
    vi.mocked(streamChat).mockResolvedValueOnce(undefined)
    vi.mocked(streamChatWithFailover).mockResolvedValueOnce(undefined)

    await DEFAULT_DEEP_CHAPTER_DEPS.streamChat(llmConfig, messages, callbacks)
    expect(streamChat).toHaveBeenCalledTimes(1)
    expect(streamChatWithFailover).not.toHaveBeenCalled()

    await DEFAULT_DEEP_CHAPTER_DEPS.streamChat(
      { ...llmConfig, claudeCliFailoverEnabled: true },
      messages,
      callbacks,
    )
    expect(streamChatWithFailover).toHaveBeenCalledWith(
      expect.objectContaining({ claudeCliFailoverEnabled: true }),
      messages,
      callbacks,
      undefined,
      undefined,
      { failoverEnabled: true },
    )
  })

  it("W17: DEFAULT_DEEP_CHAPTER_DEPS.getLlmRequestTraceSnapshot 与 subscribeLlmRequestTrace 默认代理正常工作", () => {
    const getSnap = DEFAULT_DEEP_CHAPTER_DEPS.getLlmRequestTraceSnapshot
    const subscribe = DEFAULT_DEEP_CHAPTER_DEPS.subscribeLlmRequestTrace
    expect(typeof getSnap).toBe("function")
    expect(typeof subscribe).toBe("function")
    if (!getSnap || !subscribe) return
    const snap = getSnap()
    expect(snap).toEqual(expect.objectContaining({ requests: expect.any(Array), omittedRequestCount: expect.any(Number) }))
    const unsub = subscribe(() => {})
    expect(typeof unsub).toBe("function")
    unsub()
  })

  it("Wave 6A: budgetLimits 超限时优雅停止 Stage 6 润色，保留已审正文并返回 budgetSummary.tripped=true", async () => {
    const draft = chapterText("预算上限保护已审正文", 3000)
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      options?.onSemanticReviewCompleted?.()
      return []
    })
    const streamChat = vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      const prompt = messagesPromptText(messages)
      if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
        callbacks.onToken(chapterText("不应触发的阶段6润色稿", 3000))
      } else if (prompt.includes("正文")) {
        callbacks.onToken(draft)
      } else {
        callbacks.onToken("写作任务书内容")
      }
      callbacks.onDone()
    })
    const thinking: string[] = []
    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "生成第3章",
        chapterNumber: 3,
        llmConfig,
        novelConfig,
        budgetLimits: { maxLlmCalls: 2 },
      },
      { onThinking: (c) => thinking.push(c) },
      {
        buildContextPack: vi.fn(async () => contextPack),
        contextPackToPrompt: vi.fn(() => "上下文包内容"),
        reviewChapter,
        streamChat,
      },
    )

    // 仅执行任务书 + 初稿 2 次 streamChat，阶段6被硬预算跳过
    expect(streamChat).toHaveBeenCalledTimes(2)
    expect(result.finalContent).toBe(draft)
    expect(result.finalConsistencyReviewed).toBe(true)
    expect(result.budgetSummary).toMatchObject({
      llmCalls: 2,
      limitCalls: 2,
      tripped: true,
    })
    expect(result.budgetSummary?.trippedReason).toContain("2/2")
    expect(thinking.join("\n")).toContain("阶段6：预算上限熔断")
  })

  it("Wave 6A: 阶段7仅补 H1 标题且正文未变时，阶段7.6 走零 LLM 快速通道（reviewChapter 仅调用 1 次）", async () => {
    const multiParaDraft = Array.from({ length: 30 }, (_, idx) =>
      `第${idx + 1}段：雨水沿着青瓦屋檐不断滴落，旧屋里的灯影忽明忽暗，林渊把冰凉的锈钥匙压在掌心，听见墙后传来短促而克制的摩擦声。两人沿着走廊缓缓往里走，地板下传来的空响让他们警觉起来，目光齐齐望向半掩的木门。`,
    ).join("\n\n")
    titleGeneratorStub.impl = async () => "第3章 雨夜旧屋"
    try {
      const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
        options?.onSemanticReviewCompleted?.()
        return []
      })
      const deps: DeepChapterGenerationDeps = {
        buildContextPack: vi.fn(async () => contextPack),
        contextPackToPrompt: vi.fn(() => "上下文包内容"),
        reviewChapter,
        streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
          const prompt = messagesPromptText(messages)
          if (prompt.includes("简单审查") || prompt.includes("去AI味")) {
            callbacks.onToken(multiParaDraft)
          } else if (prompt.includes("正文")) {
            callbacks.onToken(multiParaDraft)
          } else {
            callbacks.onToken("写作任务书内容")
          }
          callbacks.onDone()
        }),
      }
      const thinking: string[] = []
      const result = await runDeepChapterGeneration(
        {
          projectPath: "E:/Novel",
          userRequest: "生成第3章",
          chapterNumber: 3,
          llmConfig,
          novelConfig: { ...novelConfig, autoGenerateChapterTitle: true },
        },
        { onThinking: (c) => thinking.push(c) },
        deps,
      )

      expect(result.finalContent).toBe(`# 第3章 雨夜旧屋\n\n${multiParaDraft}`)
      expect(reviewChapter).toHaveBeenCalledTimes(1)
      expect(result.finalConsistencyReviewed).toBe(true)
      expect(thinking.join("\n")).toContain("仅标题/空白微调，省去重复 6 维 LLM 复审")
      expect(result.budgetSummary?.tripped).toBe(false)
      expect(result.budgetSummary?.llmCalls).toBe(3)
    } finally {
      titleGeneratorStub.impl = undefined
      titleGeneratorStub.calls = 0
    }
  })

  it("#206.7: wires pre_outline_soft_gate, post_draft_light_check, and post_gate_literary_polish with single workflowConfig snapshot", async () => {
    const workflowSnapshot = {
      ...createDefaultWorkflowConfig(),
      workflowModeOverride: "strict" as const,
    }
    const hookMock = vi.mocked(runNovelSkillHooks)
    hookMock.mockClear()
    hookMock.mockImplementation(async (stage, input) => {
      if (stage === "pre_outline_soft_gate") {
        return {
          projectPath: input.projectPath,
          chapterNumber: input.chapterNumber,
          stage,
          bag: { promptFragments: ["凶手就是屋主。"], notes: [] },
        }
      }
      if (stage === "post_draft_light_check") {
        return {
          projectPath: input.projectPath,
          chapterNumber: input.chapterNumber,
          stage,
          bag: { promptFragments: ["初稿轻检软提示：注意句式节奏"], notes: [] },
        }
      }
      if (stage === "post_gate_literary_polish") {
        return {
          projectPath: input.projectPath,
          chapterNumber: input.chapterNumber,
          stage,
          bag: { promptFragments: ["抛光软提示：强化末段余韵"], notes: [] },
        }
      }
      return {
        projectPath: input.projectPath,
        chapterNumber: input.chapterNumber,
        stage,
        bag: { promptFragments: [], notes: [] },
      }
    })

    const capturedPrompts: string[] = []
    const thinking: string[] = []
    const thrillWarning: NovelReviewResult = {
      severity: "warning",
      type: "thrill",
      message: "高潮张力偏缓",
      evidence: "",
      relatedMemory: "",
      suggestion: "拉近冲突",
    }
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
        options?.onSemanticReviewCompleted?.()
        return [thrillWarning]
      }),
      streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messagesPromptText(messages)
        capturedPrompts.push(prompt)
        const content = prompt.includes("简单审查") || prompt.includes("去AI味")
          ? chapterText("最终去AI味正文", 3000)
          : prompt.includes("正文") || prompt.includes("润色") || prompt.includes("修订")
            ? chapterText("初稿正文内容", 3000)
            : "写作任务书内容"
        callbacks.onToken(content)
        callbacks.onDone()
      }),
    }

    try {
      const result = await runDeepChapterGeneration(
        {
          projectPath: "E:/Novel",
          userRequest: "生成第3章",
          chapterNumber: 3,
          llmConfig,
          novelConfig: { ...novelConfig, literaryPolishAfterGate: true },
          workflowConfig: workflowSnapshot,
        },
        { onThinking: (c) => thinking.push(c) },
        deps,
      )

      expect(result.finalContent).toContain("最终去AI味正文")
      expect(hookMock).toHaveBeenCalledWith(
        "pre_write_prompt",
        expect.objectContaining({ projectPath: "E:/Novel", chapterNumber: 3, workflowConfig: workflowSnapshot }),
      )
      expect(hookMock).toHaveBeenCalledWith(
        "pre_outline_soft_gate",
        expect.objectContaining({ projectPath: "E:/Novel", chapterNumber: 3, workflowConfig: workflowSnapshot }),
      )
      expect(hookMock).toHaveBeenCalledWith(
        "post_draft_light_check",
        expect.objectContaining({ projectPath: "E:/Novel", chapterNumber: 3, workflowConfig: workflowSnapshot }),
      )
      expect(hookMock).toHaveBeenCalledWith(
        "post_gate_literary_polish",
        expect.objectContaining({ projectPath: "E:/Novel", chapterNumber: 3, workflowConfig: workflowSnapshot }),
      )
      // pre_outline_soft_gate 注入的片段传入 runOutlineThrillSoftGate 评估
      expect(vi.mocked(runOutlineThrillSoftGate)).toHaveBeenCalledWith(
        expect.stringContaining("凶手就是屋主。"),
        3,
      )
      // post_draft_light_check 片段经 onThinking 播报
      expect(thinking.join("\n")).toContain("初稿轻检软提示：注意句式节奏")
      // post_gate_literary_polish 片段拼入阶段 5.7 抛光提示词
      expect(capturedPrompts.some((p) => p.includes("抛光软提示：强化末段余韵"))).toBe(true)
    } finally {
      hookMock.mockReset()
      hookMock.mockImplementation(async () => ({
        projectPath: "",
        stage: "pre_write_prompt",
        bag: { promptFragments: [], notes: [] },
      }))
    }
  })
})
