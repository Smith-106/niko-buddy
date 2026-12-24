/**
 * deep-chapter-review-repair 行为 spec（新建：此前无专属 spec）。
 *
 * 覆盖目标（2026-11-05 基线：其它 spec 合跑后仍有 32 行未覆盖）：
 *  - 阶段 5.5 resume 复审分支（hasCheckpointRevision + pending 门控）
 *  - collectPlateauStructuralFlags 全分支（含 detectors 抛错 catch）
 *  - 平台期早退两种出路（diagnose-structure / keep-current）
 *  - 角色名预加载成功路径（character-states 非空）
 *
 * 全部 LLM（reviewChapter / streamChat 经 deps 注入）与文件 IO
 *（@/commands/fs 统一 ENOENT，单测按需覆写）均 mock；其它纯函数走真实实现。
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_NOVEL_CONFIG } from "@/stores/wiki-store"
import type { LlmConfig } from "@/stores/wiki-store"
import type { ContextPack } from "../context/context-engine"
import type { ChatMessage, StreamCallbacks } from "@/lib/llm-client"
import type { NovelReviewResult } from "../review/review-adapter"
import { ReviewParseError } from "../review/review-adapter"
import type {
  DeepChapterGenerationCallbacks,
  DeepChapterGenerationDeps,
  DeepChapterGenerationInput,
  DeepChapterGenerationResumeCheckpoint,
} from "./deep-chapter-generation"
import {
  buildDecisionGates,
  collectResettleIssues,
  emptyDecisionGates,
  partitionBlockingIssuesByScope,
} from "./deep-chapter-decision-gates"
import {
  buildDeepChapterRevisionPrompt,
  buildStableContextPrefix,
  DEFAULT_CHAPTER_LENGTH_SPEC,
} from "./deep-chapter-prompts"
import type { DimensionReviewResult, SixReviewDimensionKey } from "../review/dimension-review-adapter"
import { buildLiteraryContractPromptBlock } from "../de-ai/literary-contract"
import { logger } from "@/lib/utils"
import { runFullReviewWithSixDim } from "./deep-chapter-review"
import { runReviewAndRepair } from "./deep-chapter-review-repair"
import { ChapterBudgetTracker } from "./chapter-budget-guard"
import { HOT_FIX_PATCH_PROTOCOL_DIRECTIVE } from "./hot-fix-paragraph-patch"
import { loadCharacterProperNounContext } from "./deep-chapter-review-repair-helpers"
import { THRILL_PACING_DIRECTIVE_HEADER } from "../planning/thrill-pacing-repair"

// ---- 文件 IO 统一 mock：缺省 ENOENT 空项目（与 deep-chapter-generation.spec 同口径） ----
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

// ---- 机械层三件套可控桩：覆盖 collectPlateauStructuralFlags 全分支（含抛错 catch） ----
const slopStub = vi.hoisted(() => ({
  chorus: [] as Array<{ para: number, shouts: number }>,
  echo: [] as Array<{ family: string, count: number }>,
  silent: [] as Array<{ fromPara: number, toPara: number }>,
  throwOnChorus: false,
}))
vi.mock("../de-ai/mechanical-slop-detector", async () => {
  const actual = await vi.importActual<typeof import("../de-ai/mechanical-slop-detector")>("../de-ai/mechanical-slop-detector")
  return {
    ...actual,
    detectChorusSing: vi.fn(() => {
      if (slopStub.throwOnChorus) throw new Error("detector boom")
      return slopStub.chorus
    }),
    countEchoFamily: vi.fn(() => slopStub.echo),
    detectSilentStretch: vi.fn(() => slopStub.silent),
  }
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

const ERR_FINDING: NovelReviewResult = {
  severity: "error",
  type: "consistency",
  message: "阻断：主角凭空知道密道位置",
  evidence: "正文第3段",
  relatedMemory: "",
  suggestion: "补充信息来源",
}

function makeNovelConfig(overrides: Record<string, unknown> = {}) {
  return {
    ...DEFAULT_NOVEL_CONFIG,
    autoGenerateChapterTitle: false,
    sceneBreakdownEnabled: false,
    literaryPolishAfterGate: false,
    deepChapterReview: true,
    ...overrides,
  }
}

function makeInput(
  novelConfig: ReturnType<typeof makeNovelConfig>,
  genre?: string,
  chapterNumber = 3,
): DeepChapterGenerationInput {
  return {
    projectPath: "/P",
    userRequest: `写第${chapterNumber}章：雨夜旧屋`,
    chapterNumber,
    ...(genre ? { genre } : {}),
    llmConfig: LLM,
    novelConfig: novelConfig as DeepChapterGenerationInput["novelConfig"],
  }
}

/** 约 1200 字中文正文：各轮复用同一修订稿，保证 slop 推送值恒定触发平台期。 */
function chapterText(seed: string, paragraphs = 12): string {
  const block = `${seed}雨水沿着瓦檐落下，旧屋里的灯影忽明忽暗，主角先确认门缝后的动静。他没有急着开口，而是把锈钥匙压在掌心，听见墙后传来短促的摩擦声。两人沿着走廊往里走，地板下的空响让他们意识到这间屋子被人提前动过手脚。`
  return Array.from({ length: paragraphs }, (_, i) => `第${i + 1}段${block}`).join("\n")
}

/** 前 errCalls 次返回阻断 finding，之后返回干净结果。 */
function makeReviewChapter(errCalls: number) {
  let calls = 0
  return vi.fn(async () => (calls++ < errCalls ? [ERR_FINDING] : []))
}

function makeStreamChat(revised: string) {
  return vi.fn(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
    callbacks.onToken(revised)
    callbacks.onDone()
  })
}

function makeDeps(
  reviewChapter: ReturnType<typeof makeReviewChapter>,
  streamChat: ReturnType<typeof makeStreamChat>,
): DeepChapterGenerationDeps {
  return {
    buildContextPack: vi.fn(async () => ({})),
    contextPackToPrompt: vi.fn(() => ""),
    reviewChapter,
    streamChat,
  } as unknown as DeepChapterGenerationDeps
}

function makeCallbacks() {
  const thinking: string[] = []
  const checkpoints: DeepChapterGenerationResumeCheckpoint[] = []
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

const CONTEXT_PACK = { task: "生成第3章" } as unknown as ContextPack

async function runRepair(options: {
  novelConfig?: ReturnType<typeof makeNovelConfig>
  errCalls?: number
  draft?: string
  reviseExtra?: string
  resumeCheckpoint?: DeepChapterGenerationResumeCheckpoint
  reviewChapter?: DeepChapterGenerationDeps["reviewChapter"]
  streamChat?: DeepChapterGenerationDeps["streamChat"]
  signal?: AbortSignal
  genre?: string
  chapterNumber?: number
}) {
  const novelConfig = options.novelConfig ?? makeNovelConfig()
  const draft = options.draft ?? chapterText("初稿雨夜旧屋，")
  const revised = draft + "返修补了一句收束过渡，把上一段的悬念往前推了一步。" + (options.reviseExtra ?? "")
  const reviewChapter = options.reviewChapter ?? makeReviewChapter(options.errCalls ?? 0)
  const streamChat = options.streamChat ?? makeStreamChat(revised)
  const deps = makeDeps(reviewChapter as ReturnType<typeof makeReviewChapter>, streamChat as ReturnType<typeof makeStreamChat>)
  const { callbacks, thinking, checkpoints } = makeCallbacks()
  const result = await runReviewAndRepair({
    generation: {
      input: makeInput(novelConfig, options.genre, options.chapterNumber),
      novelConfig: novelConfig as DeepChapterGenerationInput["novelConfig"],
      writingConfig: LLM,
      contextPack: CONTEXT_PACK,
      draftContent: draft,
      resumeCheckpoint: options.resumeCheckpoint,
    },
    prompts: {
      outlinePrompt: "大纲提示",
      contextPrompt: "上下文提示",
      taskBrief: "任务书正文（无契约段）",
      lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
    },
    runtime: {
      deps,
      signal: options.signal,
      notePartial: vi.fn(),
    },
    callbacks,
  })
  return { result, reviewChapter, streamChat, thinking, checkpoints, revised }
}

beforeEach(() => {
  fsReadFileMock.mockImplementation(async () => {
    const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
    err.code = "ENOENT"
    throw err
  })
  fsListMock.mockResolvedValue([])
  slopStub.chorus = []
  slopStub.echo = []
  slopStub.silent = []
  slopStub.throwOnChorus = false
})

describe("runReviewAndRepair 跳过路径", () => {
  it("关闭审稿开关时直接返回初稿，不调用任何 LLM 审查", async () => {
    const { result, reviewChapter, streamChat } = await runRepair({
      novelConfig: makeNovelConfig({ deepChapterReview: false }),
    })
    expect(result.manualHandoff).toBe(false)
    expect(result.revised).toBe(false)
    expect(result.retryCount).toBe(0)
    expect(result.reviewResults).toEqual([])
    expect(reviewChapter).not.toHaveBeenCalled()
    expect(streamChat).not.toHaveBeenCalled()
  })
})

describe("runReviewAndRepair revision resume 恢复", () => {
  it("after_revision 已复审检查点（revisionReviewPending=false）恢复修订稿：门控按 findings 重建后进一次返修即收敛", async () => {
    const draft = chapterText("初稿雨夜旧屋，")
    const currentContent = `${chapterText("修订稿雨夜旧屋，", 6)}   `
    const resumeCheckpoint = {
      version: 1,
      originalRequest: "写第3章：雨夜旧屋",
      chapterNumber: 3,
      stage: "after_revision",
      taskBrief: "任务书正文（无契约段）",
      draftContent: draft,
      reviewResults: [ERR_FINDING],
      currentContent,
      revisionReviewPending: false,
      decisionGates: emptyDecisionGates(),
      retryCount: 0,
    } as unknown as DeepChapterGenerationResumeCheckpoint
    // errCalls=0：跳过 stage4 与 stage5.5（已复审），按 findings 重建门控后进循环返修并一轮收敛
    const { result, reviewChapter, streamChat } = await runRepair({ resumeCheckpoint })
    expect(result.revised).toBe(true)
    expect(result.retryCount).toBe(1)
    expect(result.manualHandoff).toBe(false)
    // 仅循环内一次复审 + 一次返修 LLM 调用（无 stage4、无 stage5.5、无 Track B）
    expect(reviewChapter).toHaveBeenCalledTimes(1)
    expect(streamChat).toHaveBeenCalledTimes(1)
  })

  it("W1-01: after_revision 且 revisionReviewPending=true 检查点不重跑阶段4，必须触发阶段5.5 返修后复审", async () => {
    const draft = chapterText("初稿雨夜旧屋，")
    const currentContent = chapterText("修订稿雨夜旧屋，", 6)
    const resumeCheckpoint = {
      version: 1,
      originalRequest: "写第3章：雨夜旧屋",
      chapterNumber: 3,
      stage: "after_revision",
      taskBrief: "任务书正文（无契约段）",
      draftContent: draft,
      reviewResults: [],
      currentContent,
      revisionReviewPending: true,
      decisionGates: emptyDecisionGates(),
      retryCount: 1,
    } as unknown as DeepChapterGenerationResumeCheckpoint

    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      options?.onSemanticReviewCompleted?.()
      return []
    })
    const { result, streamChat, thinking, checkpoints } = await runRepair({
      resumeCheckpoint,
      reviewChapter: reviewChapter as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })

    expect(result.revised).toBe(true)
    expect(result.retryCount).toBe(1)
    expect(result.manualHandoff).toBe(false)
    expect(result.currentContent).toBe(currentContent)
    expect(result.semanticallyReviewedContent).toBe(currentContent)
    // 绝不重跑 stage4（送审的是 currentContent 而非 draft）且必须触发阶段5.5 复审
    expect(reviewChapter).toHaveBeenCalledTimes(1)
    expect(reviewChapter.mock.calls[0][1]).toBe(currentContent)
    expect(streamChat).not.toHaveBeenCalled()
    expect(thinking.join("\n")).toContain("阶段5.5：返修后复审")
    expect(checkpoints).toHaveLength(1)
    expect(checkpoints[0]).toMatchObject({
      stage: "after_revision",
      revisionReviewPending: false,
      semanticallyReviewedContent: currentContent,
    })
  })

  it("W1-01: 已审检查点持久化并恢复透传 semanticallyReviewedContent；revisionReviewPending=true 检查点严禁落该字段", async () => {
    // 1) 运行阶段4（阻断）→ 返修（pending checkpoint）→ 阶段5复审（通过）
    let calls = 0
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      calls += 1
      options?.onSemanticReviewCompleted?.()
      return calls === 1 ? [ERR_FINDING] : []
    })
    const { result, checkpoints, revised } = await runRepair({
      reviewChapter: reviewChapter as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    expect(result.semanticallyReviewedContent).toBe(revised)
    // checkpoints: [0]=after_review, [1]=after_revision(pending:true), [2]=after_revision(pending:false)
    expect(checkpoints).toHaveLength(3)
    expect(checkpoints[0].stage).toBe("after_review")
    expect(checkpoints[0].semanticallyReviewedContent).toBeTruthy()
    expect(checkpoints[1].stage).toBe("after_revision")
    expect(checkpoints[1].revisionReviewPending).toBe(true)
    expect(checkpoints[1].semanticallyReviewedContent).toBeUndefined()
    expect(checkpoints[2].stage).toBe("after_revision")
    expect(checkpoints[2].revisionReviewPending).toBe(false)
    expect(checkpoints[2].semanticallyReviewedContent).toBe(revised)

    // 2) 从已审检查点恢复：semanticallyReviewedContent === currentContent 时透传
    const draft = chapterText("初稿雨夜旧屋，")
    const current = chapterText("已审定修订稿，", 6)
    const restored = await runRepair({
      draft,
      resumeCheckpoint: {
        version: 1,
        originalRequest: "写第3章：雨夜旧屋",
        chapterNumber: 3,
        stage: "after_revision",
        taskBrief: "任务书正文（无契约段）",
        draftContent: draft,
        reviewResults: [],
        currentContent: current,
        revisionReviewPending: false,
        decisionGates: emptyDecisionGates(),
        retryCount: 1,
        semanticallyReviewedContent: current,
      },
    })
    expect(restored.reviewChapter).not.toHaveBeenCalled()
    expect(restored.result.semanticallyReviewedContent).toBe(current)

    // 3) 若检查点内 semanticallyReviewedContent 与 currentContent 不一致 → 拒绝透传（fail-closed）
    const mismatched = await runRepair({
      draft,
      resumeCheckpoint: {
        version: 1,
        originalRequest: "写第3章：雨夜旧屋",
        chapterNumber: 3,
        stage: "after_revision",
        taskBrief: "任务书正文（无契约段）",
        draftContent: draft,
        reviewResults: [],
        currentContent: current,
        revisionReviewPending: false,
        decisionGates: emptyDecisionGates(),
        retryCount: 1,
        semanticallyReviewedContent: "旧版本正文",
      },
    })
    expect(mismatched.result.semanticallyReviewedContent).toBeUndefined()
  })
})

describe("runReviewAndRepair 平台期早退", () => {
  function mockCharacterStates() {
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("character-states.json")) {
        return JSON.stringify({
          characters: [
            {
              characterName: "主角",
              currentLocation: "旧屋",
              status: "在场",
              equipment: [],
              abilities: [],
              relationships: {},
              lastUpdatedChapter: 3,
              lastUpdatedAt: "2026-01-01T00:00:00.000Z",
            },
            {
              characterName: "",
              currentLocation: "别处",
              status: "离场",
              equipment: [],
              abilities: [],
              relationships: {},
              lastUpdatedChapter: 2,
              lastUpdatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
          lastUpdated: "2026-01-01T00:00:00.000Z",
        })
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
      err.code = "ENOENT"
      throw err
    })
  }

  it("连续三轮 slop 无变化 + 有结构信号 → diagnose-structure 建议后接受当前稿", async () => {
    mockCharacterStates()
    slopStub.chorus = [{ para: 2, shouts: 3 }]
    slopStub.echo = [{ family: "“锈钥匙”", count: 4 }]
    slopStub.silent = [{ fromPara: 4, toPara: 7 }]
    // stage4 + 前两轮复审阻断，第三轮复审干净 → 平台期判定（3 次 push 恒定）后早退
    // 修订稿含 3 次「"锈钥匙"」引文复读 → 引文频次循环与 echoFams 映射全执行
    const { result, thinking } = await runRepair({
      errCalls: 3,
      reviseExtra: "他握紧“锈钥匙”，把“锈钥匙”藏进袖口，绝不能弄丢“锈钥匙”。",
    })
    expect(result.retryCount).toBe(3)
    expect(result.manualHandoff).toBe(false)
    expect(result.revised).toBe(true)
    const joined = thinking.join("\n")
    expect(joined).toContain("转诊断驱动的结构手术")
    expect(joined).toContain("轮唱×1")
    expect(joined).toContain("复读家族×1")
    expect(joined).toContain("静默段×1")
  })

  it("连续三轮 slop 无变化 + 无结构信号 → keep-current 接受当前稿", async () => {
    const { result, thinking } = await runRepair({ errCalls: 3 })
    expect(result.retryCount).toBe(3)
    expect(result.manualHandoff).toBe(false)
    expect(result.revised).toBe(true)
    expect(thinking.join("\n")).toContain("平台期提前停止")
  })

  it("结构探测器抛错时记录 logger.warn 并降级为空信号，不中断返修早退", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    slopStub.throwOnChorus = true
    const { result, thinking } = await runRepair({ errCalls: 3 })
    expect(result.retryCount).toBe(3)
    expect(result.manualHandoff).toBe(false)
    expect(thinking.join("\n")).toContain("平台期提前停止")
    expect(warnSpy).toHaveBeenCalledWith(
      "DeepChapterReviewRepair",
      "collectPlateauStructuralFlags failed; degrading to empty flags",
      expect.objectContaining({ error: expect.stringContaining("detector boom") }),
    )
    warnSpy.mockRestore()
  })

  it("loadCharacterProperNounContext 读取角色状态遇非 ENOENT 错误时 fail-closed 不放行未核验 activeEntities，ENOENT 时兼容降级 (DEF-036)", async () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {})
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    fsReadFileMock.mockRejectedValueOnce(new Error("EACCES: character-states locked"))
    const res = await loadCharacterProperNounContext("/P", 3, {
      ...CONTEXT_PACK,
      activeEntities: [{ entityId: "e1", name: "沈照", type: "character" }],
    } as ContextPack)
    expect(res).toEqual({
      plateauCharacterNames: [],
      knownProperNouns: [],
    })
    expect(errorSpy).toHaveBeenCalledWith(
      "DeepChapterReviewRepair",
      "loadCharacterProperNounContext failed (non-ENOENT); withholding unverified activeEntities from proper-noun lock",
      expect.objectContaining({
        projectPath: "/P",
        chapterNumber: 3,
        error: expect.stringContaining("EACCES"),
      }),
    )

    // 文件缺失（新项目 ENOENT）仍兼容使用 activeEntities
    const enoentRes = await loadCharacterProperNounContext("/P", 3, {
      ...CONTEXT_PACK,
      activeEntities: [{ entityId: "e1", name: "沈照", type: "character" }],
    } as ContextPack)
    expect(enoentRes).toEqual({
      plateauCharacterNames: [],
      knownProperNouns: ["沈照"],
    })
    errorSpy.mockRestore()
    warnSpy.mockRestore()
  })
})

describe("W1-05 stage5 reviewParseFailed 补检与阶段5.7 护栏/回滚", () => {
  const THRILL_WARNING: NovelReviewResult = {
    severity: "warning",
    type: "thrill",
    message: "爽点密度偏弱",
    evidence: "片段",
    relatedMemory: "",
    suggestion: "增强章末钩",
  }

  it("1) stage5 返修后复审触发 ReviewParseError → manualHandoff=true、落盘 checkpoint 且 semanticallyReviewedContent=undefined", async () => {
    let calls = 0
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      calls += 1
      if (calls === 1) {
        options?.onSemanticReviewCompleted?.()
        return [ERR_FINDING]
      }
      throw new ReviewParseError("broken-stage5-json", "unexpected token")
    })

    const { result, checkpoints, thinking } = await runRepair({
      reviewChapter: reviewChapter as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })

    expect(result.manualReviewRequired).toBe(true)
    expect(result.manualHandoff).toBe(true)
    expect(result.semanticallyReviewedContent).toBeUndefined()
    expect(result.reviewResults.some((r) => r.type === "review_parse_failed")).toBe(true)
    // BLK-01: 解析失败时三门必须落 pending（不伪通过）
    expect(result.decisionGates.consistency.status).toBe("pending")
    expect(result.decisionGates.anti_ai.status).toBe("pending")
    expect(result.decisionGates.quality.status).toBe("pending")
    expect(result.decisionGates.overall).toBe("pending")
    expect(thinking.join("\n")).toContain("返修复审解析失败转人工")
    const lastCheckpoint = checkpoints[checkpoints.length - 1]
    expect(lastCheckpoint).toMatchObject({
      stage: "after_revision",
      revisionReviewPending: true,
      manualReviewRequired: true,
    })
    expect(lastCheckpoint.decisionGates?.overall).toBe("pending")
    expect(lastCheckpoint.semanticallyReviewedContent).toBeUndefined()
  })

  it("2) 阶段5.7 护栏拒绝（guard.accept=false）→ 跳过复审零额外 reviewChapter 调用并完整保留绿稿状态", async () => {
    const draft = chapterText("门控绿稿正文，")
    const fix1ViolatingPolish = `${draft}\n最终存活者是屋主。`
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      options?.onSemanticReviewCompleted?.()
      return [THRILL_WARNING]
    })

    const { result, thinking, checkpoints } = await runRepair({
      novelConfig: makeNovelConfig({ literaryPolishAfterGate: true }),
      draft,
      reviewChapter: reviewChapter as unknown as DeepChapterGenerationDeps["reviewChapter"],
      streamChat: makeStreamChat(fix1ViolatingPolish) as unknown as DeepChapterGenerationDeps["streamChat"],
    })

    // 仅阶段4跑过 1 次审稿，阶段5.7 护栏拒绝后不再多跑 runFullReviewWithSixDim
    expect(reviewChapter).toHaveBeenCalledTimes(1)
    expect(result.currentContent).toBe(draft)
    expect(result.revised).toBe(false)
    expect(result.semanticallyReviewedContent).toBe(draft)
    expect(result.decisionGates.overall).toBe("warning")
    expect(thinking.join("\n")).toContain("阶段5.7：文学抛光回退")
    // 只有阶段4 的 after_review checkpoint，不落伪造的 after_revision checkpoint
    expect(checkpoints).toHaveLength(1)
    expect(checkpoints[0].stage).toBe("after_review")
  })

  it("3) 阶段5.7 护栏放行但复审引入阻断错误或 reviewParseFailed → 完整回滚至抛光前快照", async () => {
    const draft = chapterText("门控绿稿正文，")
    const polished = chapterText("抛光改写正文，")

    for (const mode of ["blocking", "parse_failed"] as const) {
      let calls = 0
      const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
        calls += 1
        if (calls === 1) {
          options?.onSemanticReviewCompleted?.()
          return [THRILL_WARNING]
        }
        if (mode === "blocking") {
          options?.onSemanticReviewCompleted?.()
          return [ERR_FINDING]
        }
        throw new ReviewParseError("bad-stage57-json", "unexpected token")
      })

      const { result, checkpoints, thinking } = await runRepair({
        novelConfig: makeNovelConfig({ literaryPolishAfterGate: true }),
        draft,
        reviewChapter: reviewChapter as unknown as DeepChapterGenerationDeps["reviewChapter"],
        streamChat: makeStreamChat(polished) as unknown as DeepChapterGenerationDeps["streamChat"],
      })

      expect(reviewChapter).toHaveBeenCalledTimes(2)
      expect(result.currentContent).toBe(draft)
      expect(result.revised).toBe(false)
      expect(result.decisionGates.overall).toBe("warning")
      expect(result.reviewResults).toEqual([THRILL_WARNING])
      expect(result.semanticallyReviewedContent).toBe(draft)
      expect(thinking.join("\n")).toContain("阶段5.7：文学抛光回退")
      expect(checkpoints).toHaveLength(1)
      expect(checkpoints[0].stage).toBe("after_review")
    }
  })

  it("4) 阶段5.7 复审抛非取消异常时完整回滚至快照；用户取消异常则继续上抛", async () => {
    const draft = chapterText("门控绿稿正文，")
    const polished = chapterText("抛光改写正文，")

    // 非取消异常 → 完整回滚
    let calls = 0
    const failingReview = vi.fn(async (_pp, _content, _ch, options) => {
      calls += 1
      if (calls === 1) {
        options?.onSemanticReviewCompleted?.()
        return [THRILL_WARNING]
      }
      throw new Error("review transport 502")
    })
    const rolled = await runRepair({
      novelConfig: makeNovelConfig({ literaryPolishAfterGate: true }),
      draft,
      reviewChapter: failingReview as unknown as DeepChapterGenerationDeps["reviewChapter"],
      streamChat: makeStreamChat(polished) as unknown as DeepChapterGenerationDeps["streamChat"],
    })
    expect(rolled.result.currentContent).toBe(draft)
    expect(rolled.result.revised).toBe(false)
    expect(rolled.result.semanticallyReviewedContent).toBe(draft)
    expect(rolled.thinking.join("\n")).toContain("阶段5.7：文学抛光回退")

    // 用户取消 → 上抛不吞
    const controller = new AbortController()
    let cancelCalls = 0
    const cancellingReview = vi.fn(async (_pp, _content, _ch, options) => {
      cancelCalls += 1
      if (cancelCalls === 1) {
        options?.onSemanticReviewCompleted?.()
        return [THRILL_WARNING]
      }
      controller.abort()
      throw new Error("已停止生成")
    })
    await expect(
      runRepair({
        novelConfig: makeNovelConfig({ literaryPolishAfterGate: true }),
        draft,
        signal: controller.signal,
        reviewChapter: cancellingReview as unknown as DeepChapterGenerationDeps["reviewChapter"],
        streamChat: makeStreamChat(polished) as unknown as DeepChapterGenerationDeps["streamChat"],
      }),
    ).rejects.toThrow("已停止生成")
  })

  it("5) BLK-01: 从 stage5 reviewParseFailed 检查点恢复——仍失败保 pending+manualHandoff，成功则重置，关闭审稿不可静默放行", async () => {
    const draft = chapterText("初稿正文，")
    const current = chapterText("待复审修订稿，", 6)
    const parseFailedCheckpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "写第3章：雨夜旧屋",
      chapterNumber: 3,
      stage: "after_revision",
      taskBrief: "任务书正文（无契约段）",
      draftContent: draft,
      reviewResults: [{
        severity: "warning",
        type: "review_parse_failed",
        message: "审查输出解析失败",
        evidence: "bad",
        relatedMemory: "review-adapter",
        suggestion: "重试",
      }],
      currentContent: current,
      revisionReviewPending: true,
      decisionGates: emptyDecisionGates(),
      retryCount: 1,
      manualReviewRequired: true,
    }

    // (a) 恢复后阶段5.5 再次解析失败 → 保持 revisionReviewPending=true、manualReviewRequired=true、三门 pending、manualHandoff=true
    const stillFailingReview = vi.fn(async () => {
      throw new ReviewParseError("still-broken", "unexpected token")
    })
    const stillFailed = await runRepair({
      draft,
      resumeCheckpoint: parseFailedCheckpoint,
      reviewChapter: stillFailingReview as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    expect(stillFailingReview).toHaveBeenCalledTimes(1)
    expect(stillFailed.result.manualHandoff).toBe(true)
    expect(stillFailed.result.manualReviewRequired).toBe(true)
    expect(stillFailed.result.semanticallyReviewedContent).toBeUndefined()
    expect(stillFailed.result.decisionGates.consistency.status).toBe("pending")
    expect(stillFailed.result.decisionGates.overall).toBe("pending")
    expect(stillFailed.checkpoints[0]).toMatchObject({
      stage: "after_revision",
      revisionReviewPending: true,
      manualReviewRequired: true,
    })
    expect(stillFailed.checkpoints[0].semanticallyReviewedContent).toBeUndefined()

    // (b) 恢复后阶段5.5 审稿成功 → 重置 manualReviewRequired=false 并签发 semanticallyReviewedContent
    const cleanReview = vi.fn(async (_pp, _content, _ch, options) => {
      options?.onSemanticReviewCompleted?.()
      return []
    })
    const recovered = await runRepair({
      draft,
      resumeCheckpoint: parseFailedCheckpoint,
      reviewChapter: cleanReview as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    expect(cleanReview).toHaveBeenCalledTimes(1)
    expect(recovered.result.manualHandoff).toBe(false)
    expect(recovered.result.manualReviewRequired).toBe(false)
    expect(recovered.result.semanticallyReviewedContent).toBe(current)
    expect(recovered.checkpoints[0]).toMatchObject({
      stage: "after_revision",
      revisionReviewPending: false,
      semanticallyReviewedContent: current,
    })

    // (c) 关闭审稿开关恢复 manualReviewRequired=true 检查点 → 绝不以 manualHandoff=false 落出到阶段7
    const disabledReview = await runRepair({
      novelConfig: makeNovelConfig({ deepChapterReview: false }),
      draft,
      resumeCheckpoint: parseFailedCheckpoint,
    })
    expect(disabledReview.result.manualHandoff).toBe(true)
    expect(disabledReview.result.manualReviewRequired).toBe(true)
    expect(disabledReview.result.semanticallyReviewedContent).toBeUndefined()
  })

  it("6) BLK-02 & R2-REV-001: 阶段5.7 无 signal 抛中文 AbortError 直接上抛；纯 Quality warning 升级豁免回滚，真实 error 严格回滚", async () => {
    const draft = chapterText("门控绿稿正文，")
    const polished = chapterText("抛光改写正文，")

    // BLK-02: 无 signal、中文消息但 name === "AbortError" → 直接上抛
    let abortCalls = 0
    const abortReview = vi.fn(async (_pp, _content, _ch, options) => {
      abortCalls += 1
      if (abortCalls === 1) {
        options?.onSemanticReviewCompleted?.()
        return [THRILL_WARNING]
      }
      throw new DOMException("已取消", "AbortError")
    })
    await expect(
      runRepair({
        novelConfig: makeNovelConfig({ literaryPolishAfterGate: true }),
        draft,
        reviewChapter: abortReview as unknown as DeepChapterGenerationDeps["reviewChapter"],
        streamChat: makeStreamChat(polished) as unknown as DeepChapterGenerationDeps["streamChat"],
      }),
    ).rejects.toMatchObject({ name: "AbortError", message: "已取消" })

    // R2-REV-001: mystery 题材（normalizeAuditGenre→"悬疑"）下 P0/P1 全绿 + 0 error + 3 条纯 Quality warning
    // 触发 upgradedToFail（overall="fail"）→ 与 decideDraftAdoptionGate 同源豁免，保留阶段5.7 抛光成果
    let upgradeCalls = 0
    const threeQualityWarnings: NovelReviewResult[] = [1, 2, 3].map((idx) => ({
      severity: "warning",
      type: "quality",
      message: `质量告警-${idx}`,
      evidence: "片段",
      relatedMemory: "",
      suggestion: "调整",
    }))
    const upgradeReview = vi.fn(async (_pp, _content, _ch, options) => {
      upgradeCalls += 1
      options?.onSemanticReviewCompleted?.()
      return upgradeCalls === 1 ? [THRILL_WARNING] : threeQualityWarnings
    })
    const preserved = await runRepair({
      novelConfig: makeNovelConfig({ literaryPolishAfterGate: true }),
      draft,
      genre: "mystery",
      reviewChapter: upgradeReview as unknown as DeepChapterGenerationDeps["reviewChapter"],
      streamChat: makeStreamChat(polished) as unknown as DeepChapterGenerationDeps["streamChat"],
    })
    expect(preserved.result.currentContent).toBe(polished)
    expect(preserved.result.revised).toBe(true)
    expect(preserved.result.semanticallyReviewedContent).toBe(polished)
    expect(preserved.result.decisionGates.consistency.status).toBe("passed")
    expect(preserved.result.decisionGates.anti_ai.status).toBe("passed")
    expect(preserved.result.decisionGates.quality.status).toBe("failed")
    expect(preserved.result.decisionGates.overall).toBe("fail")
    expect(preserved.thinking.join("\n")).not.toContain("阶段5.7：文学抛光回退")

    // R2-REV-001 反例：同题材下引入 P0 consistency / P1 anti_ai / P2 quality error → 严格回滚
    for (const errType of ["consistency", "anti_ai", "quality"] as const) {
      let errCalls = 0
      const errorReview = vi.fn(async (_pp, _content, _ch, options) => {
        errCalls += 1
        options?.onSemanticReviewCompleted?.()
        if (errCalls === 1) return [THRILL_WARNING]
        return [{
          severity: "error" as const,
          type: errType,
          message: `阻断错误-${errType}`,
          evidence: "片段",
          relatedMemory: "",
          suggestion: "修复",
        }]
      })
      const rolled = await runRepair({
        novelConfig: makeNovelConfig({ literaryPolishAfterGate: true }),
        draft,
        genre: "mystery",
        reviewChapter: errorReview as unknown as DeepChapterGenerationDeps["reviewChapter"],
        streamChat: makeStreamChat(polished) as unknown as DeepChapterGenerationDeps["streamChat"],
      })
      expect(rolled.result.currentContent).toBe(draft)
      expect(rolled.result.revised).toBe(false)
      expect(rolled.result.semanticallyReviewedContent).toBe(draft)
      expect(rolled.thinking.join("\n")).toContain("阶段5.7：文学抛光回退")
    }
  })
})

describe("N-1/3v2 semanticReviewCompleted 透传与 ReviewParseError / 熔断对齐", () => {
  const THREE_QUALITY_WARNINGS: NovelReviewResult[] = [1, 2, 3].map((idx) => ({
    severity: "warning",
    type: "quality",
    message: `质量告警-${idx}`,
    evidence: "片段",
    relatedMemory: "",
    suggestion: "调整",
  }))

  const THRILL_WARNING: NovelReviewResult = {
    severity: "warning",
    type: "thrill",
    message: "爽点密度偏弱",
    evidence: "片段",
    relatedMemory: "",
    suggestion: "增强章末钩",
  }

  it("runFullReviewWithSixDim 捕获 ReviewParseError 时显式返回 semanticReviewCompleted=false", async () => {
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      // 即使错误抛出前被异常触发过回调，ReviewParseError 仍须 fail-closed 返回 false
      options?.onSemanticReviewCompleted?.()
      throw new ReviewParseError("broken-json", "unexpected token")
    })
    const deps = makeDeps(
      reviewChapter as unknown as ReturnType<typeof makeReviewChapter>,
      makeStreamChat(""),
    )
    const out = await runFullReviewWithSixDim(
      chapterText("正文"),
      3,
      "/P",
      deps,
      undefined,
      CONTEXT_PACK,
      {},
    )
    expect(out.reviewParseFailed).toBe(true)
    expect(out.semanticReviewCompleted).toBe(false)
    expect(out.reviewResults[0]?.type).toBe("review_parse_failed")
  })

  it("stage4 实跑审查点：未调 onSemanticReviewCompleted → 三门 pending；调回调 → 三门 passed", async () => {
    const draft = chapterText("阶段4初稿正文，")

    // 未调回调（fail-closed）
    const unreviewed = await runRepair({
      draft,
      reviewChapter: vi.fn(async () => []) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    expect(unreviewed.result.semanticallyReviewedContent).toBeUndefined()
    expect(unreviewed.result.decisionGates.consistency.status).toBe("pending")
    expect(unreviewed.result.decisionGates.anti_ai.status).toBe("pending")
    expect(unreviewed.result.decisionGates.quality.status).toBe("pending")
    expect(unreviewed.result.decisionGates.overall).toBe("pending")
    expect(unreviewed.checkpoints[0]?.decisionGates?.overall).toBe("pending")
    expect(unreviewed.checkpoints[0]?.semanticallyReviewedContent).toBeUndefined()

    // 调回调 → passed
    const reviewed = await runRepair({
      draft,
      reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
        options?.onSemanticReviewCompleted?.()
        return []
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    expect(reviewed.result.semanticallyReviewedContent).toBe(draft)
    expect(reviewed.result.decisionGates.consistency.status).toBe("passed")
    expect(reviewed.result.decisionGates.anti_ai.status).toBe("passed")
    expect(reviewed.result.decisionGates.quality.status).toBe("passed")
    expect(reviewed.result.decisionGates.overall).toBe("pass")
    expect(reviewed.checkpoints[0]?.decisionGates?.overall).toBe("pass")
    expect(reviewed.checkpoints[0]?.semanticallyReviewedContent).toBe(draft)
  })

  it("stage5.5 恢复复审点（revisionReviewPending=true + emptyDecisionGates）：未调回调 → pending；调回调 → passed", async () => {
    const draft = chapterText("初稿正文，")
    const current = chapterText("待复审修订稿，", 6)
    const pendingCheckpoint = {
      version: 1,
      originalRequest: "写第3章：雨夜旧屋",
      chapterNumber: 3,
      stage: "after_revision",
      taskBrief: "任务书正文（无契约段）",
      draftContent: draft,
      reviewResults: [],
      currentContent: current,
      revisionReviewPending: true,
      decisionGates: emptyDecisionGates(),
      retryCount: 1,
    } as unknown as DeepChapterGenerationResumeCheckpoint

    // 未调回调 → 必进阶段 5.5，但三门保持 pending，不签发 semanticallyReviewedContent
    const unreviewedReview = vi.fn<DeepChapterGenerationDeps["reviewChapter"]>(async () => [])
    const unreviewed = await runRepair({
      draft,
      resumeCheckpoint: pendingCheckpoint,
      reviewChapter: unreviewedReview as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    expect(unreviewedReview).toHaveBeenCalledTimes(1)
    expect(unreviewedReview.mock.calls[0][1]).toBe(current)
    expect(unreviewed.result.semanticallyReviewedContent).toBeUndefined()
    expect(unreviewed.result.decisionGates.consistency.status).toBe("pending")
    expect(unreviewed.result.decisionGates.anti_ai.status).toBe("pending")
    expect(unreviewed.result.decisionGates.quality.status).toBe("pending")
    expect(unreviewed.result.decisionGates.overall).toBe("pending")
    expect(unreviewed.checkpoints[0]).toMatchObject({
      stage: "after_revision",
      revisionReviewPending: false,
    })
    expect(unreviewed.checkpoints[0]?.decisionGates?.overall).toBe("pending")
    expect(unreviewed.checkpoints[0]?.semanticallyReviewedContent).toBeUndefined()

    // 调回调 → 三门 passed，overall=pass
    const reviewed = await runRepair({
      draft,
      resumeCheckpoint: pendingCheckpoint,
      reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
        options?.onSemanticReviewCompleted?.()
        return []
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    expect(reviewed.result.semanticallyReviewedContent).toBe(current)
    expect(reviewed.result.decisionGates.consistency.status).toBe("passed")
    expect(reviewed.result.decisionGates.anti_ai.status).toBe("passed")
    expect(reviewed.result.decisionGates.quality.status).toBe("passed")
    expect(reviewed.result.decisionGates.overall).toBe("pass")
  })

  it("stage5 正常复审分支：未调回调 → pending；调回调 → passed", async () => {
    // 1) stage4 阻断触发返修，stage5 返回 [] 但未调回调 → 三门 pending
    let unreviewedCalls = 0
    const unreviewedStage5 = await runRepair({
      reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
        unreviewedCalls += 1
        if (unreviewedCalls === 1) {
          options?.onSemanticReviewCompleted?.()
          return [ERR_FINDING]
        }
        return []
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    expect(unreviewedStage5.result.revised).toBe(true)
    expect(unreviewedStage5.result.semanticallyReviewedContent).toBeUndefined()
    expect(unreviewedStage5.result.decisionGates.consistency.status).toBe("pending")
    expect(unreviewedStage5.result.decisionGates.anti_ai.status).toBe("pending")
    expect(unreviewedStage5.result.decisionGates.quality.status).toBe("pending")
    expect(unreviewedStage5.result.decisionGates.overall).toBe("pending")

    // 2) stage5 调用回调并返回 [] → 三门 passed
    let reviewedCalls = 0
    const reviewedStage5 = await runRepair({
      reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
        reviewedCalls += 1
        options?.onSemanticReviewCompleted?.()
        return reviewedCalls === 1 ? [ERR_FINDING] : []
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    expect(reviewedStage5.result.revised).toBe(true)
    expect(reviewedStage5.result.semanticallyReviewedContent).toBe(reviewedStage5.revised)
    expect(reviewedStage5.result.decisionGates.consistency.status).toBe("passed")
    expect(reviewedStage5.result.decisionGates.anti_ai.status).toBe("passed")
    expect(reviewedStage5.result.decisionGates.quality.status).toBe("passed")
    expect(reviewedStage5.result.decisionGates.overall).toBe("pass")
  })

  it("stage5.7 Track B 抛光：进入前已审且抛光后未完成语义复核 → 强制回滚原已审稿；进入前未审 → 保留 pending；完成复核 → passed", async () => {
    const draft = chapterText("门控绿稿正文，")
    const polished = chapterText("抛光通过正文，")

    // 1) 进入 5.7 前原稿已完成语义复核，stage5.7 复审未调回调 → 禁止反降级覆盖，回滚保留原已审稿与原门控
    let unreviewedCalls = 0
    const unreviewedStage57 = await runRepair({
      novelConfig: makeNovelConfig({ literaryPolishAfterGate: true }),
      draft,
      reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
        unreviewedCalls += 1
        if (unreviewedCalls === 1) {
          options?.onSemanticReviewCompleted?.()
          return [THRILL_WARNING]
        }
        return []
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
      streamChat: makeStreamChat(polished) as unknown as DeepChapterGenerationDeps["streamChat"],
    })
    expect(unreviewedStage57.result.currentContent).toBe(draft)
    expect(unreviewedStage57.result.revised).toBe(false)
    expect(unreviewedStage57.result.semanticallyReviewedContent).toBe(draft)
    expect(unreviewedStage57.result.decisionGates.consistency.status).toBe("passed")
    expect(unreviewedStage57.result.decisionGates.anti_ai.status).toBe("passed")
    expect(unreviewedStage57.result.decisionGates.quality.status).toBe("passed")
    expect(unreviewedStage57.result.decisionGates.overall).toBe("warning")

    // 1b) 对照：进入 5.7 前原稿本身未完成语义复核，stage5.7 亦未调回调 → 保留抛光稿并标 pending
    const bothUnreviewed = await runRepair({
      novelConfig: makeNovelConfig({ literaryPolishAfterGate: true }),
      draft,
      reviewChapter: vi.fn(async () => [THRILL_WARNING]) as unknown as DeepChapterGenerationDeps["reviewChapter"],
      streamChat: makeStreamChat(polished) as unknown as DeepChapterGenerationDeps["streamChat"],
    })
    expect(bothUnreviewed.result.currentContent).toBe(polished)
    expect(bothUnreviewed.result.revised).toBe(true)
    expect(bothUnreviewed.result.semanticallyReviewedContent).toBeUndefined()
    expect(bothUnreviewed.result.decisionGates.overall).toBe("pending")

    // 2) stage5.7 复审调用回调 → 三门 passed、签发 semanticallyReviewedContent
    let reviewedCalls = 0
    const reviewedStage57 = await runRepair({
      novelConfig: makeNovelConfig({ literaryPolishAfterGate: true }),
      draft,
      reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
        reviewedCalls += 1
        options?.onSemanticReviewCompleted?.()
        return reviewedCalls === 1 ? [THRILL_WARNING] : []
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
      streamChat: makeStreamChat(polished) as unknown as DeepChapterGenerationDeps["streamChat"],
    })
    expect(reviewedStage57.result.currentContent).toBe(polished)
    expect(reviewedStage57.result.revised).toBe(true)
    expect(reviewedStage57.result.semanticallyReviewedContent).toBe(polished)
    expect(reviewedStage57.result.decisionGates.consistency.status).toBe("passed")
    expect(reviewedStage57.result.decisionGates.anti_ai.status).toBe("passed")
    expect(reviewedStage57.result.decisionGates.quality.status).toBe("passed")
    expect(reviewedStage57.result.decisionGates.overall).toBe("pass")
  })

  it("3 处熔断转人工点（emotion CB / continuity critical / MAX_GATE_RETRY）对齐透传 genre 与 semanticReviewCompleted", async () => {
    const findingsWithUpgrade: NovelReviewResult[] = [ERR_FINDING, ...THREE_QUALITY_WARNINGS]

    // (a) MAX_GATE_RETRY 熔断（L494）：调回调 + genre=duanpian（rewrite_body + P2 阈值 3）→ anti_ai=passed, quality=failed(upgradedToFail)
    const retryReviewed = await runRepair({
      genre: "duanpian",
      reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
        options?.onSemanticReviewCompleted?.()
        return findingsWithUpgrade
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    expect(retryReviewed.result.manualHandoff).toBe(true)
    expect(retryReviewed.result.decisionGates.overall).toBe("manual_review")
    expect(retryReviewed.result.decisionGates.consistency.status).toBe("failed")
    expect(retryReviewed.result.decisionGates.anti_ai.status).toBe("passed")
    expect(retryReviewed.result.decisionGates.quality.status).toBe("failed")
    expect(retryReviewed.result.decisionGates.quality.verdict).toBe("manual_review")

    // (a2) MAX_GATE_RETRY 熔断：未调回调 → 非 error 门保持 pending（不伪通）
    const retryUnreviewed = await runRepair({
      genre: "duanpian",
      reviewChapter: vi.fn(async () => findingsWithUpgrade) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    expect(retryUnreviewed.result.manualHandoff).toBe(true)
    expect(retryUnreviewed.result.decisionGates.overall).toBe("manual_review")
    expect(retryUnreviewed.result.decisionGates.consistency.status).toBe("failed")
    expect(retryUnreviewed.result.decisionGates.anti_ai.status).toBe("pending")
    expect(retryUnreviewed.result.decisionGates.quality.status).toBe("pending")

    // (b) 情绪债务熔断（L409）
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("emotion-ledger.json")) {
        return JSON.stringify({
          entries: [{
            characterName: "主角",
            valence: -1,
            arousal: -1,
            dominance: -1,
            netValue: -5,
            lastUpdatedChapter: 2,
            history: [],
          }],
          lastUpdated: "2026-01-01T00:00:00.000Z",
        })
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
      err.code = "ENOENT"
      throw err
    })
    const emotionReviewed = await runRepair({
      genre: "duanpian",
      reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
        options?.onSemanticReviewCompleted?.()
        return findingsWithUpgrade
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    expect(emotionReviewed.result.manualHandoff).toBe(true)
    expect(emotionReviewed.thinking.join("\n")).toContain("情绪债务熔断转人工")
    expect(emotionReviewed.result.decisionGates.overall).toBe("manual_review")
    expect(emotionReviewed.result.decisionGates.anti_ai.status).toBe("passed")
    expect(emotionReviewed.result.decisionGates.quality.status).toBe("failed")

    const emotionUnreviewed = await runRepair({
      genre: "duanpian",
      reviewChapter: vi.fn(async () => findingsWithUpgrade) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    expect(emotionUnreviewed.result.manualHandoff).toBe(true)
    expect(emotionUnreviewed.result.decisionGates.anti_ai.status).toBe("pending")
    expect(emotionUnreviewed.result.decisionGates.quality.status).toBe("pending")

    // (c) 连续性机械 critical 熔断（L457）
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("foreshadowing-tracker.json")) {
        return JSON.stringify({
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
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
      err.code = "ENOENT"
      throw err
    })
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const continuityReviewed = await runRepair({
        genre: "duanpian",
        chapterNumber: 8,
        reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
          options?.onSemanticReviewCompleted?.()
          return findingsWithUpgrade
        }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
      })
      expect(continuityReviewed.result.manualHandoff).toBe(true)
      expect(continuityReviewed.thinking.join("\n")).toContain("连续性机械 critical 转人工")
      expect(continuityReviewed.result.decisionGates.overall).toBe("manual_review")
      expect(continuityReviewed.result.decisionGates.anti_ai.status).toBe("passed")
      expect(continuityReviewed.result.decisionGates.quality.status).toBe("failed")

      const continuityUnreviewed = await runRepair({
        genre: "duanpian",
        chapterNumber: 8,
        reviewChapter: vi.fn(async () => findingsWithUpgrade) as unknown as DeepChapterGenerationDeps["reviewChapter"],
      })
      expect(continuityUnreviewed.result.manualHandoff).toBe(true)
      expect(continuityUnreviewed.result.decisionGates.anti_ai.status).toBe("pending")
      expect(continuityUnreviewed.result.decisionGates.quality.status).toBe("pending")
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("R2-W03 & R2-W05：透传 genre 到 reviewChapter、checkpoint 重建严守 semanticReviewCompleted、initialStateDeltaResults 接入 P0 门与重检", async () => {
    const draft = chapterText("初稿正文，")
    const receivedGenres: Array<string | undefined> = []
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      receivedGenres.push(options?.genre)
      options?.onSemanticReviewCompleted?.()
      return []
    })

    // 1) genre 透传至 runFullReviewWithSixDim → reviewChapter
    await runRepair({
      draft,
      genre: "mystery",
      reviewChapter: reviewChapter as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    expect(receivedGenres).toEqual(["mystery"])

    // 2) after_review 检查点 overall=pending 且缺 semanticallyReviewedContent → 重建仍保持 pending（不伪通过）
    const pendingRestored = await runRepair({
      draft,
      genre: "mystery",
      resumeCheckpoint: {
        version: 1,
        originalRequest: "写第3章",
        chapterNumber: 3,
        stage: "after_review",
        taskBrief: "任务书",
        draftContent: draft,
        reviewResults: [],
        decisionGates: emptyDecisionGates(),
        retryCount: 0,
      },
    })
    expect(pendingRestored.result.decisionGates.overall).toBe("pending")
    expect(pendingRestored.result.decisionGates.consistency.status).toBe("pending")

    // 3) initialStateDeltaResults 含 P0 error 时阻断并触发阶段5返修，recheckStateDelta 消除后收敛
    const stateDeltaError: NovelReviewResult = {
      severity: "error",
      type: "state_delta_light_check",
      message: "已故角色「老周」在本章正文中仍呈活跃描写",
      evidence: "dead_character_active",
      relatedMemory: "character:老周",
      suggestion: "删除已故角色活跃出场",
    }
    const revisedText = chapterText("已清除已故角色的返修正文，")
    const recheckStateDelta = vi.fn(async () => [])
    const reviewForDelta = vi.fn(async (_pp, _content, _ch, options) => {
      options?.onSemanticReviewCompleted?.()
      return []
    })
    const { callbacks } = makeCallbacks()
    const novelConfig = makeNovelConfig()
    const deps = makeDeps(
      reviewForDelta as unknown as ReturnType<typeof makeReviewChapter>,
      makeStreamChat(revisedText),
    )
    const out = await runReviewAndRepair({
      generation: {
        input: makeInput(novelConfig, "duanpian", 3),
        novelConfig: novelConfig as DeepChapterGenerationInput["novelConfig"],
        writingConfig: LLM,
        contextPack: CONTEXT_PACK,
        draftContent: draft,
      },
      prompts: {
        outlinePrompt: "大纲",
        contextPrompt: "上下文",
        taskBrief: "任务书",
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
      },
      runtime: {
        deps,
        notePartial: vi.fn(),
      },
      callbacks,
      stateDelta: {
        initialResults: [stateDeltaError],
        recheck: recheckStateDelta,
      },
    })
    expect(out.revised).toBe(true)
    expect(out.retryCount).toBe(1)
    expect(recheckStateDelta).toHaveBeenCalledWith(revisedText)
    expect(out.decisionGates.consistency.status).toBe("passed")
    expect(out.decisionGates.overall).toBe("pass")
  })

  it("P1-1 (BLK-01 恢复防绕过): 3 处熔断在 revised=true 时落盘 revisionReviewPending=false，且恢复新/旧熔断检查点均不重跑阶段5.5并保持 manualReviewRequired=true", async () => {
    // (a1) retryCountCircuitBreaker（revised=true）→ 末检查点 stage=after_revision, manualReviewRequired=true, revisionReviewPending=false
    const retryTripped = await runRepair({
      reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
        options?.onSemanticReviewCompleted?.()
        return [ERR_FINDING]
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    const retryFinalCkpt = retryTripped.checkpoints[retryTripped.checkpoints.length - 1]
    expect(retryTripped.result.revised).toBe(true)
    expect(retryFinalCkpt).toMatchObject({
      stage: "after_revision",
      manualReviewRequired: true,
      revisionReviewPending: false,
    })
    expect(retryFinalCkpt.decisionGates?.overall).toBe("manual_review")

    // (a2) emotion-ledger Circuit Breaker（revised=true）→ 末检查点同样落 revisionReviewPending=false
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("emotion-ledger.json")) {
        return JSON.stringify({
          entries: [{
            characterName: "主角",
            valence: -1,
            arousal: -1,
            dominance: -1,
            netValue: -5,
            lastUpdatedChapter: 2,
            history: [],
          }],
          lastUpdated: "2026-01-01T00:00:00.000Z",
        })
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
      err.code = "ENOENT"
      throw err
    })
    const emotionTripped = await runRepair({
      reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
        options?.onSemanticReviewCompleted?.()
        return [ERR_FINDING]
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    const emotionFinalCkpt = emotionTripped.checkpoints[emotionTripped.checkpoints.length - 1]
    expect(emotionTripped.result.revised).toBe(true)
    expect(emotionFinalCkpt).toMatchObject({
      stage: "after_revision",
      manualReviewRequired: true,
      revisionReviewPending: false,
    })

    // (a3) continuity critical Circuit Breaker（revised=true）→ 末检查点同样落 revisionReviewPending=false
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("foreshadowing-tracker.json")) {
        return JSON.stringify({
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
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
      err.code = "ENOENT"
      throw err
    })
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    let continuityFinalCkpt: DeepChapterGenerationResumeCheckpoint
    try {
      const continuityTripped = await runRepair({
        chapterNumber: 8,
        reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
          options?.onSemanticReviewCompleted?.()
          return [ERR_FINDING]
        }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
      })
      continuityFinalCkpt = continuityTripped.checkpoints[continuityTripped.checkpoints.length - 1]
      expect(continuityTripped.result.revised).toBe(true)
      expect(continuityFinalCkpt).toMatchObject({
        stage: "after_revision",
        manualReviewRequired: true,
        revisionReviewPending: false,
      })
    } finally {
      warnSpy.mockRestore()
    }

    // (a4) after_review（revised=false）直接触发 retryCountCircuitBreaker → stage=after_review 且不伪造 revisionReviewPending
    const unrevisedDraft = chapterText("未返修初稿，")
    const unrevisedTripped = await runRepair({
      draft: unrevisedDraft,
      resumeCheckpoint: {
        version: 1,
        originalRequest: "写第3章：雨夜旧屋",
        chapterNumber: 3,
        stage: "after_review",
        taskBrief: "任务书正文（无契约段）",
        draftContent: unrevisedDraft,
        reviewResults: [ERR_FINDING],
        decisionGates: retryFinalCkpt.decisionGates && {
          ...retryFinalCkpt.decisionGates,
          overall: "fail",
        },
        retryCount: 3,
      },
    })
    const unrevisedCkpt = unrevisedTripped.checkpoints[unrevisedTripped.checkpoints.length - 1]
    expect(unrevisedTripped.result.revised).toBe(false)
    expect(unrevisedTripped.result.manualHandoff).toBe(true)
    expect(unrevisedCkpt.stage).toBe("after_review")
    expect(unrevisedCkpt.manualReviewRequired).toBe(true)
    expect(unrevisedCkpt.revisionReviewPending).toBeUndefined()

    // (b1) 从新熔断检查点恢复（after_revision + manualReviewRequired=true + revisionReviewPending=false）
    // → 不得重跑阶段 5.5，直接保持 manualReviewRequired=true / manualHandoff=true
    const cleanReview = vi.fn(async (_pp, _content, _ch, options) => {
      options?.onSemanticReviewCompleted?.()
      return []
    })
    const resumedNew = await runRepair({
      draft: retryFinalCkpt.draftContent,
      resumeCheckpoint: retryFinalCkpt,
      reviewChapter: cleanReview as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    expect(cleanReview).not.toHaveBeenCalled()
    expect(resumedNew.result.manualReviewRequired).toBe(true)
    expect(resumedNew.result.manualHandoff).toBe(true)
    expect(resumedNew.result.semanticallyReviewedContent).toBeUndefined()
    expect(resumedNew.thinking.join("\n")).not.toContain("阶段5.5：返修后复审")

    // (b2) 从旧版熔断检查点恢复（缺 revisionReviewPending 字段，但 manualReviewRequired=true 且 overall="manual_review"）
    // → 向后兼容防绕过：同样不重跑阶段 5.5，保持 manualReviewRequired=true / manualHandoff=true
    const legacyCircuitBreakerCkpt: DeepChapterGenerationResumeCheckpoint = {
      ...retryFinalCkpt,
    }
    delete legacyCircuitBreakerCkpt.revisionReviewPending
    const resumedLegacy = await runRepair({
      draft: legacyCircuitBreakerCkpt.draftContent,
      resumeCheckpoint: legacyCircuitBreakerCkpt,
      reviewChapter: cleanReview as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    expect(cleanReview).not.toHaveBeenCalled()
    expect(resumedLegacy.result.manualReviewRequired).toBe(true)
    expect(resumedLegacy.result.manualHandoff).toBe(true)
    expect(resumedLegacy.result.semanticallyReviewedContent).toBeUndefined()
    expect(resumedLegacy.thinking.join("\n")).not.toContain("阶段5.5：返修后复审")

    // (b3) 旧版熔断检查点同时缺 revisionReviewPending 与 decisionGates → fail-closed 不重跑阶段 5.5
    const legacyWithoutGates: DeepChapterGenerationResumeCheckpoint = {
      ...legacyCircuitBreakerCkpt,
    }
    delete legacyWithoutGates.decisionGates
    const resumedWithoutGates = await runRepair({
      draft: legacyWithoutGates.draftContent,
      resumeCheckpoint: legacyWithoutGates,
      reviewChapter: cleanReview as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    expect(cleanReview).not.toHaveBeenCalled()
    expect(resumedWithoutGates.result.manualReviewRequired).toBe(true)
    expect(resumedWithoutGates.result.manualHandoff).toBe(true)
    expect(resumedWithoutGates.result.semanticallyReviewedContent).toBeUndefined()
  })
})

describe("prompt-overrides.json deepChapterRevision 覆写消费与懒加载", () => {
  const THRILL_WARNING: NovelReviewResult = {
    severity: "warning",
    type: "thrill",
    message: "爽点密度偏弱",
    evidence: "片段",
    relatedMemory: "",
    suggestion: "增强章末钩",
  }

  function extractPromptText(messages: ChatMessage[]): string {
    return messages
      .map((m) =>
        typeof m.content === "string"
          ? m.content
          : m.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
      )
      .join("\n")
  }

  function countPromptOverridesReads(): number {
    return fsReadFileMock.mock.calls.filter(([filePath]) =>
      String(filePath).endsWith("prompt-overrides.json"),
    ).length
  }

  it("0 次返修且未启用 Track B 时零额外读取 .novel/prompt-overrides.json", async () => {
    fsReadFileMock.mockClear()
    const { result, streamChat } = await runRepair({
      errCalls: 0,
      novelConfig: makeNovelConfig({ literaryPolishAfterGate: false }),
    })

    expect(result.revised).toBe(false)
    expect(result.retryCount).toBe(0)
    expect(streamChat).not.toHaveBeenCalled()
    expect(countPromptOverridesReads()).toBe(0)
  })

  it("阶段 5 自动返修与阶段 5.7 Track B 均消费 deepChapterRevision 覆写、保持稳定前缀且仅单次记忆化读盘", async () => {
    const draft = chapterText("门控初稿正文，")
    const stage5Revised = `${draft}\n第一轮返修补充信息来源。`
    const trackBPolished = `${stage5Revised}\n第二轮抛光抬升悬念尾钩。`
    const overrideTemplate = [
      "【返修自定义覆写】",
      "{{chapterTargetLine}}",
      "用户请求={{userRequest}}",
      "问题列表={{reviewIssues}}",
      "任务书={{taskBrief}}",
      "待修正文={{draftContent}}",
    ].join("\n")

    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("prompt-overrides.json")) {
        return JSON.stringify({
          version: 1,
          updatedAt: "2026-12-01T00:00:00.000Z",
          overrides: {
            deepChapterRevision: {
              template: overrideTemplate,
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
          },
        })
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
      err.code = "ENOENT"
      throw err
    })
    fsReadFileMock.mockClear()

    // 1) 阶段 4 返回阻断 + warning → 阶段 5 返修后复审解除阻断并保留 warning → 进入阶段 5.7 Track B
    let reviewCall = 0
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      reviewCall += 1
      options?.onSemanticReviewCompleted?.()
      if (reviewCall === 1) return [ERR_FINDING, THRILL_WARNING]
      if (reviewCall === 2) return [THRILL_WARNING]
      return []
    })

    const capturedPrompts: string[] = []
    let llmCall = 0
    const streamChat = vi.fn(async (_cfg: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      capturedPrompts.push(extractPromptText(messages))
      llmCall += 1
      callbacks.onToken(llmCall === 1 ? stage5Revised : trackBPolished)
      callbacks.onDone()
    })

    const { result } = await runRepair({
      draft,
      novelConfig: makeNovelConfig({ literaryPolishAfterGate: true }),
      reviewChapter: reviewChapter as unknown as DeepChapterGenerationDeps["reviewChapter"],
      streamChat: streamChat as unknown as DeepChapterGenerationDeps["streamChat"],
    })

    const expectedPrefix = buildStableContextPrefix("大纲提示", "上下文提示")
    expect(result.revised).toBe(true)
    expect(result.currentContent).toBe(trackBPolished)
    expect(capturedPrompts).toHaveLength(2)

    // 阶段 5 返修：以稳定前缀开头 + 消费自定义覆写 + 渲染问题与正文
    expect(capturedPrompts[0]?.startsWith(expectedPrefix)).toBe(true)
    expect(capturedPrompts[0]).toContain("【返修自定义覆写】")
    expect(capturedPrompts[0]).toContain(ERR_FINDING.message)
    expect(capturedPrompts[0]).toContain(draft)

    // 阶段 5.7 Track B：以稳定前缀开头 + 消费同一自定义覆写 + 保留 Track B 护栏约束
    expect(capturedPrompts[1]?.startsWith(expectedPrefix)).toBe(true)
    expect(capturedPrompts[1]).toContain("【返修自定义覆写】")
    expect(capturedPrompts[1]).toContain(THRILL_WARNING.message)
    expect(capturedPrompts[1]).toContain("【Track B 多目标护栏】")

    // 跨阶段 5 + 阶段 5.7 共享单次记忆化读取，绝不重复读盘
    expect(countPromptOverridesReads()).toBe(1)

    // 2) 零次阶段 5 返修、直接进入阶段 5.7 Track B 时，同样按需读取 1 次并消费覆写
    fsReadFileMock.mockClear()
    const directTrackBPrompts: string[] = []
    let directReviewCall = 0
    const directResult = await runRepair({
      draft,
      novelConfig: makeNovelConfig({ literaryPolishAfterGate: true }),
      reviewChapter: vi.fn(async (_pp, _content, _ch, options) => {
        directReviewCall += 1
        options?.onSemanticReviewCompleted?.()
        return directReviewCall === 1 ? [THRILL_WARNING] : []
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
      streamChat: vi.fn(async (_cfg: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        directTrackBPrompts.push(extractPromptText(messages))
        callbacks.onToken(trackBPolished)
        callbacks.onDone()
      }) as unknown as DeepChapterGenerationDeps["streamChat"],
    })

    expect(directResult.result.currentContent).toBe(trackBPolished)
    expect(directTrackBPrompts).toHaveLength(1)
    expect(directTrackBPrompts[0]?.startsWith(expectedPrefix)).toBe(true)
    expect(directTrackBPrompts[0]).toContain("【返修自定义覆写】")
    expect(directTrackBPrompts[0]).toContain("【Track B 多目标护栏】")
    expect(countPromptOverridesReads()).toBe(1)
  })

  it("无覆写或 prompt-overrides.json 损坏时 fail-open 退回默认 buildDeepChapterRevisionPrompt", async () => {
    const draft = chapterText("退化对照正文，")
    const revised = `${draft}\n返修补足完成。`
    const expectedDefaultPrompt = buildDeepChapterRevisionPrompt(
      "大纲提示",
      "上下文提示",
      "任务书正文（无契约段）",
      draft,
      [ERR_FINDING],
      "写第3章：雨夜旧屋",
      3,
      undefined,
      "",
      false,
    )

    // 1) 无覆写（ENOENT）
    const noOverridePrompts: string[] = []
    await runRepair({
      draft,
      errCalls: 1,
      streamChat: vi.fn(async (_cfg: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        noOverridePrompts.push(extractPromptText(messages))
        callbacks.onToken(revised)
        callbacks.onDone()
      }) as unknown as DeepChapterGenerationDeps["streamChat"],
    })
    expect(noOverridePrompts).toEqual([expectedDefaultPrompt])

    // 2) 损坏 JSON（fail-open 不抛错且与无覆写逐字节一致）
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("prompt-overrides.json")) {
        return "{corrupt-revision-overrides"
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
      err.code = "ENOENT"
      throw err
    })
    const corruptPrompts: string[] = []
    const corruptRun = await runRepair({
      draft,
      errCalls: 1,
      streamChat: vi.fn(async (_cfg: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        corruptPrompts.push(extractPromptText(messages))
        callbacks.onToken(revised)
        callbacks.onDone()
      }) as unknown as DeepChapterGenerationDeps["streamChat"],
    })
    expect(corruptRun.result.revised).toBe(true)
    expect(corruptPrompts).toEqual([expectedDefaultPrompt])
  })
})

describe("G4 Stage 5 & Stage 5.7 爽感节奏专项提分指令集成", () => {
  function makeSixDimResult(thrillScore: number, pacingScore: number): Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> {
    const build = (dimensionKey: SixReviewDimensionKey, score: number, message?: string): DimensionReviewResult => ({
      dimensionKey,
      score,
      status: score >= 8.5 ? "pass" : "medium",
      summary: `${dimensionKey}=${score}`,
      thinking: "",
      issues: message
        ? [{
            dimensionKey,
            severity: "warning",
            type: dimensionKey,
            message,
            evidence: "正文片段",
            relatedMemory: "",
            suggestion: "补充具体动作链",
          }]
        : [],
    })
    return {
      thrill: build("thrill", thrillScore, thrillScore < 8.5 ? "反制缺乏具体代价与收益" : undefined),
      pacing: build("pacing", pacingScore, pacingScore < 8.5 ? "中段连续铺垫无动作推进" : undefined),
      character: build("character", 9.0),
      consistency: build("consistency", 9.1),
      continuity: build("continuity", 9.0),
      pull: build("pull", 8.9),
    }
  }

  function flattenMessages(messages: ChatMessage[]): string {
    return messages
      .map((m) =>
        typeof m.content === "string"
          ? m.content
          : m.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
      )
      .join("\n")
  }

  it("低 thrill/pacing 时在 Stage 5（带 P0 优先）与 Stage 5.7（带契约回声）写入专项提分指令；达标时零漂移", async () => {
    const draft = chapterText("专项提分初稿，")
    const stage5Revised = `${draft}\n第一轮返修已补足信息来源与反制链条。`
    const trackBPolished = `${stage5Revised}\n第二轮抛光强化断拍与尾钩。`
    const taskBriefWithContract = `基础任务书\n\n${buildLiteraryContractPromptBlock({
      conflict: "黑衣执事封锁渡口索要密令，主角被迫押上家族信物",
      hook: "木箱暗格里滑出一张署着主角旧名的通缉令",
      thrillBeat: "主角当众反扣对方密令腰牌震慑守卫",
      payoff: "渡口暗桩首次站队倒戈",
    })}`
    const THRILL_WARN: NovelReviewResult = {
      severity: "warning",
      type: "thrill",
      message: "章末爽点拉升不足",
      evidence: "尾段",
      relatedMemory: "",
      suggestion: "补强反制收益",
    }

    let reviewCalls = 0
    const reviewChapter = vi.fn(async (_pp: string, _content: string, _ch: number | undefined, opts?: { onSemanticReviewCompleted?: () => void }) => {
      reviewCalls += 1
      opts?.onSemanticReviewCompleted?.()
      if (reviewCalls === 1) return [ERR_FINDING, THRILL_WARN]
      if (reviewCalls === 2) return [THRILL_WARN]
      return []
    })
    const runSixDimensionReview = vi.fn(async () => makeSixDimResult(7.4, 7.6))
    const lowPrompts: string[] = []
    let llmCalls = 0
    const streamChat = vi.fn(async (_cfg: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      lowPrompts.push(flattenMessages(messages))
      llmCalls += 1
      callbacks.onToken(llmCalls === 1 ? stage5Revised : trackBPolished)
      callbacks.onDone()
    })

    const novelConfig = makeNovelConfig({ literaryPolishAfterGate: true })
    const { callbacks } = makeCallbacks()
    const deps = {
      buildContextPack: vi.fn(async () => ({})),
      contextPackToPrompt: vi.fn(() => ""),
      reviewChapter,
      runSixDimensionReview,
      streamChat,
    } as unknown as DeepChapterGenerationDeps

    const lowResult = await runReviewAndRepair({
      generation: {
        input: makeInput(novelConfig),
        novelConfig: novelConfig as DeepChapterGenerationInput["novelConfig"],
        writingConfig: LLM,
        contextPack: CONTEXT_PACK,
        draftContent: draft,
      },
      prompts: {
        outlinePrompt: "大纲提示",
        contextPrompt: "上下文提示",
        taskBrief: taskBriefWithContract,
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
      },
      runtime: {
        deps,
        notePartial: vi.fn(),
      },
      callbacks,
    })

    expect(lowResult.revised).toBe(true)
    expect(lowPrompts).toHaveLength(2)
    // Stage 5: P0 blocking active -> 含 P0 优先 + 爽感/节奏专项 + 扣分点 + 契约摘要
    expect(lowPrompts[0]).toContain(THRILL_PACING_DIRECTIVE_HEADER)
    expect(lowPrompts[0]).toContain("P0 优先：必须先彻底修复全部一致性/事实矛盾")
    expect(lowPrompts[0]).toContain("反制缺乏具体代价与收益")
    expect(lowPrompts[0]).toContain("黑衣执事封锁渡口索要密令")
    // Stage 5.7 Track B: P0 blocking cleared -> 不再重复 P0 优先，保留专项提分与红线守恒
    expect(lowPrompts[1]).toContain(THRILL_PACING_DIRECTIVE_HEADER)
    expect(lowPrompts[1]).not.toContain("P0 优先")
    expect(lowPrompts[1]).toContain("productHardGate=false")

    // 对照组：当 thrill / pacing 双达标（>=8.5）时，Stage 5 提示词绝不注入专项提分块
    const highPrompts: string[] = []
    const highResult = await runReviewAndRepair({
      generation: {
        input: makeInput(makeNovelConfig({ literaryPolishAfterGate: false })),
        novelConfig: makeNovelConfig({ literaryPolishAfterGate: false }) as DeepChapterGenerationInput["novelConfig"],
        writingConfig: LLM,
        contextPack: CONTEXT_PACK,
        draftContent: draft,
      },
      prompts: {
        outlinePrompt: "大纲提示",
        contextPrompt: "上下文提示",
        taskBrief: taskBriefWithContract,
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
      },
      runtime: {
        deps: {
          buildContextPack: vi.fn(async () => ({})),
          contextPackToPrompt: vi.fn(() => ""),
          reviewChapter: makeReviewChapter(1),
          runSixDimensionReview: vi.fn(async () => makeSixDimResult(8.9, 8.8)),
          streamChat: vi.fn(async (_cfg: LlmConfig, messages: ChatMessage[], cbs: StreamCallbacks) => {
            highPrompts.push(flattenMessages(messages))
            cbs.onToken(`${draft}\n高分段仅修复 P0。`)
            cbs.onDone()
          }),
        } as unknown as DeepChapterGenerationDeps,
        notePartial: vi.fn(),
      },
      callbacks: makeCallbacks().callbacks,
    })
    expect(highResult.revised).toBe(true)
    expect(highPrompts).toHaveLength(1)
    expect(highPrompts[0]).not.toContain(THRILL_PACING_DIRECTIVE_HEADER)
  })
})

describe("MOD-09 Stage 5 Arbiter hot_fix vs revise 分诊路由", () => {
  it("局部 anti_ai 错误走 hot_fix 局部热修指令且 repairScope=hot_fix；P0 consistency 走 revise", async () => {
    const draft = chapterText("热修路由正文，")
    const antiAiError: NovelReviewResult = {
      severity: "error",
      type: "anti_ai",
      message: "第2段出现机械重复表达",
      evidence: "第2段",
      relatedMemory: "",
      suggestion: "仅微调第2段句式",
    }
    let stage4Calls = 0
    const hotPrompts: string[] = []
    const hotCallbacks = makeCallbacks()
    const hotRes = await runReviewAndRepair({
      generation: {
        input: makeInput(makeNovelConfig({ literaryPolishAfterGate: false })),
        novelConfig: makeNovelConfig({ literaryPolishAfterGate: false }) as DeepChapterGenerationInput["novelConfig"],
        writingConfig: LLM,
        contextPack: CONTEXT_PACK,
        draftContent: draft,
      },
      prompts: {
        outlinePrompt: "大纲提示",
        contextPrompt: "上下文提示",
        taskBrief: "任务书",
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
      },
      runtime: {
        deps: {
          buildContextPack: vi.fn(async () => ({})),
          contextPackToPrompt: vi.fn(() => ""),
          reviewChapter: vi.fn(async () => (stage4Calls++ === 0 ? [antiAiError] : [])),
          streamChat: vi.fn(async (_cfg: LlmConfig, messages: ChatMessage[], cbs: StreamCallbacks) => {
            hotPrompts.push(messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n"))
            cbs.onToken(`${draft}\n第2段微调完成。`)
            cbs.onDone()
          }),
        } as unknown as DeepChapterGenerationDeps,
        notePartial: vi.fn(),
      },
      callbacks: hotCallbacks.callbacks,
    })

    expect(hotRes.repairScope).toBe("hot_fix")
    expect(hotPrompts[0]).toContain("【Arbiter 局部热修指令 (hot_fix)】")
    expect(hotCallbacks.thinking.some((t) => t.includes("局部热修 (hot_fix)"))).toBe(true)

    const revRes = await runRepair({ draft, errCalls: 1 })
    expect(revRes.result.repairScope).toBe("revise")
  })
})

describe("SPEC-4(a): MOD-03 阶段5声纹漂移门控与章节文风漂移检测接线", () => {
  it("返修后触发 evaluateFingerprintDriftGate 与 checkChapterStyleDrift，大幅文风漂移时回传诊断并记录 onThinking", async () => {
    const baselineDraft = [
      "林渊推门走了出去。夜风吹过院墙，槐树叶落了一地。",
      "他摸了摸腰间铁牌，转身走向长街。",
      "巷口灯笼微微摇晃，远处的更鼓刚刚敲过三下。",
    ].join("\n")
    const driftedRewrite = [
      "“天呐，这咋回事嘛！你说咱俩行不行啊，成不成呀！”阿七大声嚷嚷着问个不停，“难道真的没准了嘛，少来这一套了吧，得了吧你呀！”",
      "“喂喂喂，啥时候能走啊，俺可真是受不了啦，哎呀呀，别这么磨磨蹭蹭的成不成呀！”",
    ].join("\n")

    const blockingError: NovelReviewResult = {
      severity: "error",
      type: "consistency",
      message: "时间线锚点缺失",
      evidence: "第1段",
      relatedMemory: "",
      suggestion: "补齐夜风与更鼓时间提示",
    }
    let reviewCount = 0
    const cb = makeCallbacks()
    const contextWithBaseline = {
      ...CONTEXT_PACK,
      styleExemplars: [
        {
          exemplarId: "spec4a-col",
          chapterId: "ch01",
          text: "林渊点点头：“先走。”",
          markType: "voice" as const,
          beatMode: "colloquialShortBeat" as const,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        {
          exemplarId: "spec4a-nar-1",
          chapterId: "ch01",
          text: "林渊推门走了出去，夜风吹过院墙，槐树叶落了一地，他摸了摸腰间铁牌转身走向长街。",
          markType: "style" as const,
          beatMode: "narrativeLongSentence" as const,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        {
          exemplarId: "spec4a-nar-2",
          chapterId: "ch01",
          text: "巷口灯笼微微摇晃，远处的更鼓刚刚敲过三下，青石板路在雨后泛着微凉的光。",
          markType: "style" as const,
          beatMode: "narrativeLongSentence" as const,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    } as unknown as ContextPack
    const res = await runReviewAndRepair({
      generation: {
        input: makeInput(makeNovelConfig({ literaryPolishAfterGate: false })),
        novelConfig: makeNovelConfig({ literaryPolishAfterGate: false }) as DeepChapterGenerationInput["novelConfig"],
        writingConfig: LLM,
        contextPack: contextWithBaseline,
        draftContent: baselineDraft,
      },
      prompts: {
        outlinePrompt: "大纲提示",
        contextPrompt: "上下文提示",
        taskBrief: "任务书",
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
      },
      runtime: {
        deps: {
          buildContextPack: vi.fn(async () => ({})),
          contextPackToPrompt: vi.fn(() => ""),
          reviewChapter: vi.fn(async () => (reviewCount++ === 0 ? [blockingError] : [])),
          streamChat: vi.fn(async (_cfg: LlmConfig, _msgs: ChatMessage[], streamCbs: StreamCallbacks) => {
            streamCbs.onToken(driftedRewrite)
            streamCbs.onDone()
          }),
        } as unknown as DeepChapterGenerationDeps,
        notePartial: vi.fn(),
      },
      callbacks: cb.callbacks,
    })

    expect(res.revised).toBe(true)
    expect(res.fingerprintDriftGate).toBeDefined()
    expect(res.fingerprintDriftGate?.passed).toBe(false)
    expect(res.styleDriftReport).toBeDefined()
    expect(res.styleDriftReport?.drifted).toBe(true)
    expect(cb.thinking.some((t) => t.includes("声纹与文风漂移检查"))).toBe(true)
  })

  it("MOD-16：返修后触发 verifyProperNounInvariance，专名丢失/篡改时记录 onThinking 并回传诊断，保留时通过", async () => {
    const contextWithEntities = {
      task: "生成第3章",
      activeEntities: [
        { entityId: "c1", name: "林渊", type: "character" },
        { entityId: "l1", name: "黑石镇", type: "location" },
      ],
    } as unknown as ContextPack
    const before = "林渊拎起灯笼走出客栈，黑石镇的夜雨越下越大。"
    const mutatedAfter = "林远拎起灯笼走出客栈，黑石镇的夜雨越下越大。"
    const blockingError: NovelReviewResult = {
      severity: "error",
      type: "consistency",
      message: "细节衔接缺失",
      evidence: "第1段",
      relatedMemory: "",
      suggestion: "补齐动作过渡",
    }

    let callsA = 0
    const cbA = makeCallbacks()
    const driftedRes = await runReviewAndRepair({
      generation: {
        input: makeInput(makeNovelConfig({ literaryPolishAfterGate: false })),
        novelConfig: makeNovelConfig({ literaryPolishAfterGate: false }) as DeepChapterGenerationInput["novelConfig"],
        writingConfig: LLM,
        contextPack: contextWithEntities,
        draftContent: before,
      },
      prompts: {
        outlinePrompt: "大纲提示",
        contextPrompt: "上下文提示",
        taskBrief: "任务书",
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
      },
      runtime: {
        deps: {
          buildContextPack: vi.fn(async () => ({})),
          contextPackToPrompt: vi.fn(() => ""),
          reviewChapter: vi.fn(async () => (callsA++ === 0 ? [blockingError] : [])),
          streamChat: vi.fn(async (_cfg: LlmConfig, _msgs: ChatMessage[], streamCbs: StreamCallbacks) => {
            streamCbs.onToken(mutatedAfter)
            streamCbs.onDone()
          }),
        } as unknown as DeepChapterGenerationDeps,
        notePartial: vi.fn(),
      },
      callbacks: cbA.callbacks,
    })

    expect(driftedRes.properNounInvariance).toBeDefined()
    expect(driftedRes.properNounInvariance?.invariant).toBe(false)
    expect(driftedRes.properNounInvariance?.dropped).toContain("林渊")
    expect(driftedRes.properNounInvariance?.altered).toContain("林渊")
    expect(driftedRes.properNounInvariance?.preserved).toContain("黑石镇")
    expect(cbA.thinking.some((t) => t.includes("专名不变性违背"))).toBe(true)

    let callsB = 0
    const cbB = makeCallbacks()
    const preservedAfter = "林渊撑起油纸伞，踩过黑石镇湿滑的青石路。"
    const preservedRes = await runReviewAndRepair({
      generation: {
        input: makeInput(makeNovelConfig({ literaryPolishAfterGate: false })),
        novelConfig: makeNovelConfig({ literaryPolishAfterGate: false }) as DeepChapterGenerationInput["novelConfig"],
        writingConfig: LLM,
        contextPack: contextWithEntities,
        draftContent: before,
      },
      prompts: {
        outlinePrompt: "大纲提示",
        contextPrompt: "上下文提示",
        taskBrief: "任务书",
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
      },
      runtime: {
        deps: {
          buildContextPack: vi.fn(async () => ({})),
          contextPackToPrompt: vi.fn(() => ""),
          reviewChapter: vi.fn(async () => (callsB++ === 0 ? [blockingError] : [])),
          streamChat: vi.fn(async (_cfg: LlmConfig, _msgs: ChatMessage[], streamCbs: StreamCallbacks) => {
            streamCbs.onToken(preservedAfter)
            streamCbs.onDone()
          }),
        } as unknown as DeepChapterGenerationDeps,
        notePartial: vi.fn(),
      },
      callbacks: cbB.callbacks,
    })

    expect(preservedRes.properNounInvariance?.invariant).toBe(true)
    expect(preservedRes.properNounInvariance?.preserved).toEqual(expect.arrayContaining(["林渊", "黑石镇"]))
    expect(cbB.thinking.some((t) => t.includes("专名不变性违背"))).toBe(false)
  })

  it("W17: deepChapterReview=false 合并 stateDelta.initialResults；Track B 无文学提示早退与 residual opt-in 空白早退", async () => {
    const cfgOff = makeNovelConfig({ deepChapterReview: false })
    const cbOff = makeCallbacks()
    const offRes = await runReviewAndRepair({
      generation: {
        input: makeInput(cfgOff),
        novelConfig: cfgOff as DeepChapterGenerationInput["novelConfig"],
        writingConfig: LLM,
        contextPack: CONTEXT_PACK,
        draftContent: chapterText("初稿"),
      },
      prompts: {
        outlinePrompt: "大纲提示",
        contextPrompt: "上下文提示",
        taskBrief: "任务书正文",
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
      },
      runtime: {
        deps: makeDeps(makeReviewChapter(0), makeStreamChat("")),
        notePartial: vi.fn(),
      },
      callbacks: cbOff.callbacks,
      stateDelta: { initialResults: [ERR_FINDING] },
    })
    expect(offRes.reviewResults).toHaveLength(1)
    expect(offRes.decisionGates.consistency.status).toBe("failed")
    expect(offRes.decisionGates.overall).toBe("fail")

    // Track B: literaryPolishAfterGate=true 且无任何 thril/pacing 问题、无 residual opt-in → 跳过抛光调用
    const cfgPolishClean = makeNovelConfig({ literaryPolishAfterGate: true, deepChapterReview: true })
    const cleanRes = await runRepair({
      novelConfig: cfgPolishClean,
      errCalls: 0,
    })
    expect(cleanRes.streamChat).not.toHaveBeenCalled()

    // residual opt-in 开启但无 literaryIssues，模型返回空白 → 早退保持原稿且触发 residual thinking
    const cbResidual = makeCallbacks()
    const emptyPolishStream = makeStreamChat("   \n  ")
    const residualInput: DeepChapterGenerationInput = {
      ...makeInput(cfgPolishClean),
      residualRewriteMode: "structure_thril_pacing",
      residualOverallMedian: 8.6,
    }
    const residualRes = await runReviewAndRepair({
      generation: {
        input: residualInput,
        novelConfig: cfgPolishClean as DeepChapterGenerationInput["novelConfig"],
        writingConfig: LLM,
        contextPack: CONTEXT_PACK,
        draftContent: chapterText("残差抛光原稿"),
      },
      prompts: {
        outlinePrompt: "大纲提示",
        contextPrompt: "上下文提示",
        taskBrief: "任务书正文",
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
      },
      runtime: {
        deps: makeDeps(makeReviewChapter(0), emptyPolishStream),
        notePartial: vi.fn(),
      },
      callbacks: cbResidual.callbacks,
    })
    expect(emptyPolishStream).toHaveBeenCalledTimes(1)
    expect(cbResidual.thinking.some((t) => t.includes("Residual structure 抛光"))).toBe(true)
    expect(residualRes.currentContent).toContain("残差抛光原稿")
  })
})

describe("S1-C resettle_only 单轮机械重结算与 P0 > P1 零重写守卫", () => {
  const makeStateDeltaErr = (): NovelReviewResult => ({
    severity: "error",
    type: "state_delta_light_check",
    message: "已故角色「老周」在本章正文中仍呈活跃描写",
    evidence: "dead_character_active",
    relatedMemory: "character:老周",
    suggestion: "核对角色状态表或正文",
  })

  const makeTimelineWarn = (): NovelReviewResult => ({
    severity: "warning",
    type: "timeline_consistency",
    message: "案发时间线比前章提前两小时",
    evidence: "第2段",
    relatedMemory: "",
    suggestion: "核对案发时间锚点",
  })

  const makeAntiAiErr = (): NovelReviewResult => ({
    severity: "error",
    type: "anti_ai",
    message: "高密度 AI 总结腔",
    evidence: "第4段",
    relatedMemory: "",
    suggestion: "替换为具体感官动作",
  })

  it("partitionBlockingIssuesByScope / collectResettleIssues 按 audit-taxonomy RepairScope 精准分流", () => {
    const timelineWarn = makeTimelineWarn()
    const antiAiErr = makeAntiAiErr()
    const semanticP0Err: NovelReviewResult = {
      severity: "error",
      type: "consistency",
      message: "凶器位置前后矛盾",
      evidence: "第3段",
      relatedMemory: "",
      suggestion: "核对线索链",
    }
    const gates = buildDecisionGates([semanticP0Err, timelineWarn, antiAiErr], 0, false, "tuili", true)

    for (const genre of ["tuili", "mystery", "悬疑", "lingyi"] as const) {
      const part = partitionBlockingIssuesByScope(gates, genre)
      expect(part.resettle, genre).toEqual([semanticP0Err, timelineWarn])
      expect(part.rewrite, genre).toEqual([antiAiErr])
      expect(collectResettleIssues(gates, genre), genre).toEqual([semanticP0Err, timelineWarn])
    }

    for (const genre of ["duanpian", "xuanhuan", undefined, "   "] as const) {
      const part = partitionBlockingIssuesByScope(gates, genre)
      expect(part.resettle).toEqual([])
      expect(part.rewrite).toEqual([semanticP0Err, timelineWarn, antiAiErr])
    }
  })

  it("tuili/mystery 下 P0 timeline_consistency warning + P1 anti_ai error：零 LLM 重写且立即 manualHandoff，保留 six_dim 元数据", async () => {
    const draft = chapterText("推理雨夜现场，")
    const timelineWarn = makeTimelineWarn()
    const antiAiErr = makeAntiAiErr()
    const coreDimFailedWarn: NovelReviewResult = {
      severity: "warning",
      type: "continuity",
      message: "[6-dim 执行失败·非阻断] 连续性维度超时",
      evidence: "",
      relatedMemory: "dimension-execution-failed",
      suggestion: "",
    }

    for (const genre of ["tuili", "mystery"] as const) {
      const streamChat = makeStreamChat(chapterText("绝不应被调用的改写稿，"))
      const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
        options?.onSemanticReviewCompleted?.()
        return [timelineWarn, antiAiErr, coreDimFailedWarn]
      })
      const { result, thinking } = await runRepair({
        draft,
        genre,
        reviewChapter: reviewChapter as unknown as DeepChapterGenerationDeps["reviewChapter"],
        streamChat: streamChat as unknown as DeepChapterGenerationDeps["streamChat"],
      })

      expect(streamChat, genre).not.toHaveBeenCalled()
      expect(result.currentContent, genre).toBe(draft)
      expect(result.revised, genre).toBe(false)
      expect(result.resettled, genre).toBe(true)
      expect(result.retryCount, genre).toBe(0)
      expect(result.manualHandoff, genre).toBe(true)
      expect(result.manualReviewRequired, genre).toBe(true)
      expect(result.decisionGates.overall, genre).toBe("manual_review")
      expect(result.decisionGates.consistency.status, genre).toBe("failed")
      expect(result.decisionGates.anti_ai.status, genre).toBe("failed")
      // WARN-04: tripCircuitBreaker 必须透传 stage4 原始 six_dim_status（本例无 6-dim 桩故为 "skipped"，不会被丢弃回退）与 core_failed
      expect(result.decisionGates.six_dim_status, genre).toBe("skipped")
      expect(result.decisionGates.six_dim_core_failed, genre).toBe(true)
      expect(thinking.join("\n"), genre).toContain("resettle_only")
    }
  })

  it("tuili 下纯机械 state_delta_light_check 经单轮 recheck(draft) 消除：0 次 LLM 重写、revised=false、consistency passed", async () => {
    const draft = chapterText("推理纯机械重结算初稿，")
    const recheck = vi.fn(async () => [])
    const streamChat = makeStreamChat(chapterText("不应触发重写，"))
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      options?.onSemanticReviewCompleted?.()
      return []
    })
    const novelConfig = makeNovelConfig()
    const { callbacks, thinking } = makeCallbacks()

    const out = await runReviewAndRepair({
      generation: {
        input: makeInput(novelConfig, "tuili", 3),
        novelConfig: novelConfig as DeepChapterGenerationInput["novelConfig"],
        writingConfig: LLM,
        contextPack: CONTEXT_PACK,
        draftContent: draft,
      },
      prompts: {
        outlinePrompt: "大纲",
        contextPrompt: "上下文",
        taskBrief: "任务书",
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
      },
      runtime: {
        deps: makeDeps(reviewChapter as unknown as ReturnType<typeof makeReviewChapter>, streamChat),
        notePartial: vi.fn(),
      },
      callbacks,
      stateDelta: {
        initialResults: [makeStateDeltaErr()],
        recheck,
      },
    })

    expect(recheck).toHaveBeenCalledTimes(1)
    expect(recheck).toHaveBeenCalledWith(draft)
    expect(streamChat).not.toHaveBeenCalled()
    expect(out.currentContent).toBe(draft)
    expect(out.revised).toBe(false)
    expect(out.resettled).toBe(true)
    expect(out.retryCount).toBe(0)
    expect(out.manualHandoff).toBe(false)
    expect(out.manualReviewRequired).toBe(false)
    expect(out.decisionGates.consistency.status).toBe("passed")
    expect(out.decisionGates.overall).toBe("pass")
    expect(out.reviewResults.some((item) => item.type === "state_delta_light_check")).toBe(false)
    expect(thinking.join("\n")).toContain("阶段5：机械重结算通过")
  })

  it("tuili 下 stateDelta 重结算消除但语义 P0 仍在：绝不抹除 LLM 语义 P0，零重写转人工", async () => {
    const draft = chapterText("语义与机械并存初稿，")
    const semanticP0: NovelReviewResult = {
      severity: "error",
      type: "character_consistency",
      message: "侦探尚未拿到尸检报告却已知道死因",
      evidence: "第5段",
      relatedMemory: "",
      suggestion: "调整线索揭示顺序",
    }
    const recheck = vi.fn(async () => [])
    const streamChat = makeStreamChat(chapterText("不应触发重写，"))
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      options?.onSemanticReviewCompleted?.()
      return [semanticP0]
    })
    const novelConfig = makeNovelConfig()
    const { callbacks } = makeCallbacks()

    const out = await runReviewAndRepair({
      generation: {
        input: makeInput(novelConfig, "tuili", 3),
        novelConfig: novelConfig as DeepChapterGenerationInput["novelConfig"],
        writingConfig: LLM,
        contextPack: CONTEXT_PACK,
        draftContent: draft,
      },
      prompts: {
        outlinePrompt: "大纲",
        contextPrompt: "上下文",
        taskBrief: "任务书",
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
      },
      runtime: {
        deps: makeDeps(reviewChapter as unknown as ReturnType<typeof makeReviewChapter>, streamChat),
        notePartial: vi.fn(),
      },
      callbacks,
      stateDelta: {
        initialResults: [makeStateDeltaErr()],
        recheck,
      },
    })

    expect(recheck).toHaveBeenCalledTimes(1)
    expect(streamChat).not.toHaveBeenCalled()
    expect(out.currentContent).toBe(draft)
    expect(out.revised).toBe(false)
    expect(out.resettled).toBe(true)
    expect(out.manualHandoff).toBe(true)
    expect(out.manualReviewRequired).toBe(true)
    expect(out.reviewResults.some((item) => item.type === "state_delta_light_check")).toBe(false)
    expect(out.reviewResults.some((item) => item.message === semanticP0.message)).toBe(true)
  })

  it("tuili 下纯机械 P0 重结算消除且共存 P1 anti_ai error：仅让剩余 P1 进入常规返修循环收敛", async () => {
    const draft = chapterText("含机械P0与P1初稿，")
    const rewritten = chapterText("已去AI味且保持人设一致的返修稿，")
    const recheck = vi.fn(async () => [])
    const streamChat = makeStreamChat(rewritten)
    let reviewCalls = 0
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      reviewCalls += 1
      options?.onSemanticReviewCompleted?.()
      return reviewCalls === 1 ? [makeAntiAiErr()] : []
    })
    const novelConfig = makeNovelConfig()
    const { callbacks } = makeCallbacks()

    const out = await runReviewAndRepair({
      generation: {
        input: makeInput(novelConfig, "tuili", 3),
        novelConfig: novelConfig as DeepChapterGenerationInput["novelConfig"],
        writingConfig: LLM,
        contextPack: CONTEXT_PACK,
        draftContent: draft,
      },
      prompts: {
        outlinePrompt: "大纲",
        contextPrompt: "上下文",
        taskBrief: "任务书",
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
      },
      runtime: {
        deps: makeDeps(reviewChapter as unknown as ReturnType<typeof makeReviewChapter>, streamChat),
        notePartial: vi.fn(),
      },
      callbacks,
      stateDelta: {
        initialResults: [makeStateDeltaErr()],
        recheck,
      },
    })

    expect(recheck).toHaveBeenCalledWith(draft)
    expect(streamChat).toHaveBeenCalledTimes(1)
    expect(out.revised).toBe(true)
    expect(out.resettled).toBe(true)
    expect(out.retryCount).toBe(1)
    expect(out.manualHandoff).toBe(false)
    expect(out.decisionGates.consistency.status).toBe("passed")
    expect(out.decisionGates.anti_ai.status).toBe("passed")
  })

  it("tuili 下 stateDelta 重结算消除但 checkContinuityCritical 触发：补充 consistency_mechanical error 并零重写转人工，且保留非推导态 six_dim 元数据（WARN-04）", async () => {
    const draft = chapterText("伏笔逾期连续性阻断初稿，")
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("foreshadowing-tracker.json")) {
        return JSON.stringify({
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
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
      err.code = "ENOENT"
      throw err
    })
    const recheck = vi.fn(async () => [])
    const streamChat = makeStreamChat(chapterText("不应触发重写，"))
    const reviewChapter = vi.fn(async (_pp, _content, _ch, options) => {
      options?.onSemanticReviewCompleted?.()
      return []
    })
    const novelConfig = makeNovelConfig()
    const { callbacks } = makeCallbacks()
    // 通过 after_review checkpoint 注入无法从 findings 推导的 six_dim_status="complete" + six_dim_core_failed=true，验证 WARN-04 透传
    const presetGates = buildDecisionGates([makeStateDeltaErr()], 0, false, "tuili", true, {
      status: "complete",
      coreFailed: true,
    })
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const out = await runReviewAndRepair({
        generation: {
          input: makeInput(novelConfig, "tuili", 8),
          novelConfig: novelConfig as DeepChapterGenerationInput["novelConfig"],
          writingConfig: LLM,
          contextPack: CONTEXT_PACK,
          draftContent: draft,
          resumeCheckpoint: {
            version: 1,
            originalRequest: "写第8章",
            chapterNumber: 8,
            stage: "after_review",
            taskBrief: "任务书",
            draftContent: draft,
            reviewResults: [makeStateDeltaErr()],
            decisionGates: presetGates,
            retryCount: 0,
            semanticallyReviewedContent: draft,
          },
        },
        prompts: {
          outlinePrompt: "大纲",
          contextPrompt: "上下文",
          taskBrief: "任务书",
          lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
        },
        runtime: {
          deps: makeDeps(reviewChapter as unknown as ReturnType<typeof makeReviewChapter>, streamChat),
          notePartial: vi.fn(),
        },
        callbacks,
        stateDelta: {
          initialResults: [makeStateDeltaErr()],
          recheck,
        },
      })

      expect(recheck).toHaveBeenCalledTimes(1)
      expect(streamChat).not.toHaveBeenCalled()
      expect(out.currentContent).toBe(draft)
      expect(out.revised).toBe(false)
      expect(out.resettled).toBe(true)
      expect(out.manualHandoff).toBe(true)
      expect(out.manualReviewRequired).toBe(true)
      expect(out.reviewResults.some((item) => item.type === "consistency_mechanical" && item.severity === "error")).toBe(true)
      expect(out.decisionGates.six_dim_status).toBe("complete")
      expect(out.decisionGates.six_dim_core_failed).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe("Wave 6A: Stage 5 hot_fix 段落级结构化补丁与预算硬熔断", () => {
  it("hot_fix 模式注入补丁协议，模型返回 JSON 补丁时仅修改目标段落且未涉事段落逐字节不变", async () => {
    const p1 = "第一段：雨水沿着青瓦屋檐滴落，林渊站在回廊外停了半步。"
    const p2 = "第二段：总而言之，这一切令人印象深刻，他不由自主地推开了门。"
    const p3 = "第三段：油灯火苗晃动了一下，桌角的铜钥匙泛着冷光。"
    const draft = [p1, p2, p3].join("\n\n")
    const antiAiError: NovelReviewResult = {
      severity: "error",
      type: "anti_ai",
      message: "第2段出现模板套话",
      evidence: "第2段",
      relatedMemory: "",
      suggestion: "删除套话",
    }
    const prompts: string[] = []
    let reviewCalls = 0
    const { callbacks, thinking } = makeCallbacks()
    const patchJson = JSON.stringify([
      {
        paragraph_index: 2,
        original_excerpt: "总而言之，这一切令人印象深刻，他不由自主地推开了门。",
        replacement: "他收紧衣袖，抬手推开了虚掩的木门。",
        reason: "清除模板腔",
      },
    ])

    const res = await runReviewAndRepair({
      generation: {
        input: makeInput(makeNovelConfig({ literaryPolishAfterGate: false })),
        novelConfig: makeNovelConfig({ literaryPolishAfterGate: false }) as DeepChapterGenerationInput["novelConfig"],
        writingConfig: LLM,
        contextPack: CONTEXT_PACK,
        draftContent: draft,
      },
      prompts: {
        outlinePrompt: "大纲提示",
        contextPrompt: "上下文提示",
        taskBrief: "任务书",
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
      },
      runtime: {
        deps: {
          buildContextPack: vi.fn(async () => ({})),
          contextPackToPrompt: vi.fn(() => ""),
          reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
            opts?.onSemanticReviewCompleted?.()
            return reviewCalls++ === 0 ? [antiAiError] : []
          }),
          streamChat: vi.fn(async (_cfg: LlmConfig, msgs: ChatMessage[], cbs: StreamCallbacks) => {
            prompts.push(msgs.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n"))
            cbs.onToken("```json\n" + patchJson + "\n```")
            cbs.onDone()
          }),
        } as unknown as DeepChapterGenerationDeps,
        notePartial: vi.fn(),
      },
      callbacks,
    })

    expect(res.repairScope).toBe("hot_fix")
    expect(prompts[0]).toContain(HOT_FIX_PATCH_PROTOCOL_DIRECTIVE)
    const finalParas = res.currentContent.split("\n\n")
    expect(finalParas[0]).toBe(p1)
    expect(finalParas[1]).toBe("第二段：他收紧衣袖，抬手推开了虚掩的木门。")
    expect(finalParas[2]).toBe(p3)
    expect(thinking.join("\n")).toContain("已应用 1 处段落级结构化补丁")
  })

  it("budgetTracker 已超限时熔断 Stage 5 自动返修循环并跳过 Stage 5.7 可选抛光", async () => {
    const draft = chapterText("预算熔断测试正文，")
    const budgetTracker = new ChapterBudgetTracker({ maxLlmCalls: 1 })
    budgetTracker.recordCall({ inputTokens: 100, outputTokens: 100 })
    const streamChat = vi.fn(async () => undefined)
    const reviewChapter = vi.fn(async (_pp, _c, _ch, opts) => {
      opts?.onSemanticReviewCompleted?.()
      return [ERR_FINDING]
    })
    const { callbacks, thinking } = makeCallbacks()

    const blockedRes = await runReviewAndRepair({
      generation: {
        input: makeInput(makeNovelConfig({ literaryPolishAfterGate: true })),
        novelConfig: makeNovelConfig({ literaryPolishAfterGate: true }) as DeepChapterGenerationInput["novelConfig"],
        writingConfig: LLM,
        contextPack: CONTEXT_PACK,
        draftContent: draft,
      },
      prompts: {
        outlinePrompt: "大纲提示",
        contextPrompt: "上下文提示",
        taskBrief: "任务书",
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
      },
      runtime: {
        deps: makeDeps(reviewChapter as unknown as ReturnType<typeof makeReviewChapter>, streamChat as unknown as ReturnType<typeof makeStreamChat>),
        notePartial: vi.fn(),
        budgetTracker,
      },
      callbacks,
    })

    expect(streamChat).not.toHaveBeenCalled()
    expect(blockedRes.manualHandoff).toBe(true)
    expect(blockedRes.currentContent).toBe(draft)
    expect(thinking.join("\n")).toContain("阶段5：预算上限熔断")

    // 无阻断但已超预算时跳过 Stage 5.7 文学抛光
    const thinking2: string[] = []
    const cleanReview = vi.fn(async (_pp, _c, _ch, opts) => {
      opts?.onSemanticReviewCompleted?.()
      return [{ severity: "warning", type: "thrill", message: "可加强钩子", evidence: "", relatedMemory: "", suggestion: "" }]
    })
    const polishSkipRes = await runReviewAndRepair({
      generation: {
        input: makeInput(makeNovelConfig({ literaryPolishAfterGate: true })),
        novelConfig: makeNovelConfig({ literaryPolishAfterGate: true }) as DeepChapterGenerationInput["novelConfig"],
        writingConfig: LLM,
        contextPack: CONTEXT_PACK,
        draftContent: draft,
      },
      prompts: {
        outlinePrompt: "大纲提示",
        contextPrompt: "上下文提示",
        taskBrief: "任务书",
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
      },
      runtime: {
        deps: makeDeps(cleanReview as unknown as ReturnType<typeof makeReviewChapter>, streamChat as unknown as ReturnType<typeof makeStreamChat>),
        notePartial: vi.fn(),
        budgetTracker,
      },
      callbacks: { onThinking: (t) => thinking2.push(t) },
    })

    expect(streamChat).not.toHaveBeenCalled()
    expect(polishSkipRes.manualHandoff).toBe(false)
    expect(polishSkipRes.currentContent).toBe(draft)
    expect(thinking2.join("\n")).toContain("阶段5.7：预算上限熔断")
  })

  it("AI-P0-2: hot_fix 返回截断/畸形 JSON 补丁时绝不覆盖正文，跳过无效 Stage 5.5 并在下一轮升级 revise", async () => {
    const p1 = "第一段：雨水沿着青瓦屋檐滴落，林渊站在回廊外停了半步。"
    const p2 = "第二段：总而言之，这一切令人印象深刻，他不由自主地推开了门。"
    const p3 = "第三段：油灯火苗晃动了一下，桌角的铜钥匙泛着冷光。"
    const draft = [p1, p2, p3].join("\n\n")
    const fullReviseDraft = [
      p1,
      "第二段：他收紧衣袖，抬手推开了虚掩的木门。",
      p3,
    ].join("\n\n")
    const antiAiError: NovelReviewResult = {
      severity: "error",
      type: "anti_ai",
      message: "第2段出现模板套话",
      evidence: "第2段",
      relatedMemory: "",
      suggestion: "删除套话",
    }
    const prompts: string[] = []
    let streamCalls = 0
    let reviewCalls = 0
    const { callbacks, thinking } = makeCallbacks()

    const res = await runReviewAndRepair({
      generation: {
        input: makeInput(makeNovelConfig({ literaryPolishAfterGate: false })),
        novelConfig: makeNovelConfig({ literaryPolishAfterGate: false }) as DeepChapterGenerationInput["novelConfig"],
        writingConfig: LLM,
        contextPack: CONTEXT_PACK,
        draftContent: draft,
      },
      prompts: {
        outlinePrompt: "大纲提示",
        contextPrompt: "上下文提示",
        taskBrief: "任务书",
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
      },
      runtime: {
        deps: {
          buildContextPack: vi.fn(async () => ({})),
          contextPackToPrompt: vi.fn(() => ""),
          reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
            opts?.onSemanticReviewCompleted?.()
            reviewCalls += 1
            return reviewCalls === 1 ? [antiAiError] : []
          }),
          streamChat: vi.fn(async (_cfg: LlmConfig, msgs: ChatMessage[], cbs: StreamCallbacks) => {
            prompts.push(msgs.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n"))
            streamCalls += 1
            if (streamCalls === 1) {
              // 截断的半截 JSON 补丁，绝不能覆盖整章正文
              cbs.onToken('```json\n[{"paragraph_index": 2, "original_excerpt": "总而言之')
            } else {
              cbs.onToken(fullReviseDraft)
            }
            cbs.onDone()
          }),
        } as unknown as DeepChapterGenerationDeps,
        notePartial: vi.fn(),
      },
      callbacks,
    })

    expect(streamCalls).toBe(2)
    // 跳过第 1 轮无效 Stage 5.5：仅 Stage 4 + 第 2 轮 Stage 5.5 共 2 次审稿
    expect(reviewCalls).toBe(2)
    expect(prompts[0]).toContain(HOT_FIX_PATCH_PROTOCOL_DIRECTIVE)
    expect(prompts[1]).not.toContain(HOT_FIX_PATCH_PROTOCOL_DIRECTIVE)
    expect(res.currentContent).toBe(fullReviseDraft)
    expect(res.currentContent).not.toContain("paragraph_index")
    expect(res.repairScope).toBe("revise")
    expect(thinking.join("\n")).toContain("已拒绝覆盖并保留修前正文")
  })

  it("AI-P0-2: hot_fix 补丁原子拒绝（片段不匹配）时不置 revised=true，跳过无效 Stage 5.5 并升级 revise", async () => {
    const draft = [
      "第一段：雨夜静谧，林渊站在青石巷口。",
      "第二段：屋里油灯摇晃，墙角木箱紧锁。",
      "第三段：他转身看向长廊尽头的暗影。",
    ].join("\n\n")
    const antiAiError: NovelReviewResult = {
      severity: "error",
      type: "anti_ai",
      message: "局部措辞重复",
      evidence: "第2段",
      relatedMemory: "",
      suggestion: "微调措辞",
    }
    const prompts: string[] = []
    let streamCalls = 0
    let reviewCalls = 0
    const { callbacks } = makeCallbacks()

    const res = await runReviewAndRepair({
      generation: {
        input: makeInput(makeNovelConfig({ literaryPolishAfterGate: false })),
        novelConfig: makeNovelConfig({ literaryPolishAfterGate: false }) as DeepChapterGenerationInput["novelConfig"],
        writingConfig: LLM,
        contextPack: CONTEXT_PACK,
        draftContent: draft,
      },
      prompts: {
        outlinePrompt: "大纲提示",
        contextPrompt: "上下文提示",
        taskBrief: "任务书",
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
      },
      runtime: {
        deps: {
          buildContextPack: vi.fn(async () => ({})),
          contextPackToPrompt: vi.fn(() => ""),
          reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
            opts?.onSemanticReviewCompleted?.()
            reviewCalls += 1
            return [antiAiError]
          }),
          streamChat: vi.fn(async (_cfg: LlmConfig, msgs: ChatMessage[], cbs: StreamCallbacks) => {
            prompts.push(msgs.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n"))
            streamCalls += 1
            if (streamCalls === 1) {
              // 合法 JSON 补丁但 excerpt 不存在 → patchOutcome.applied === false
              cbs.onToken(JSON.stringify([{ paragraph_index: 2, original_excerpt: "根本不存在的句子", replacement: "替换句" }]))
            } else {
              // 第 2 轮升级 revise 但预算耗尽前测试：直接返回截断触发继续或用 budget 停在 1 轮检查
              cbs.onToken(draft)
            }
            cbs.onDone()
          }),
        } as unknown as DeepChapterGenerationDeps,
        notePartial: vi.fn(),
        budgetTracker: new ChapterBudgetTracker({ maxLlmCalls: 1 }),
      },
      callbacks,
    })

    // 注意：仅 1 次预算会在首轮进入前触发熔断，因此再单独验证无预算限制下的 1 轮拒绝 + 升级 revise
    expect(res.manualHandoff).toBe(true)
    expect(res.decisionGates.overall).toBe("manual_review")
    expect(res.decisionGates.anti_ai.manual_review_required).toBe(true)

    // 完整验证原子拒绝路径：第 1 轮 patch 拒绝不触发 reviewChapter，第 2 轮升级 revise
    prompts.length = 0
    streamCalls = 0
    reviewCalls = 0
    const checkpoints: unknown[] = []
    const rejectedRes = await runReviewAndRepair({
      generation: {
        input: makeInput(makeNovelConfig({ literaryPolishAfterGate: false })),
        novelConfig: makeNovelConfig({ literaryPolishAfterGate: false }) as DeepChapterGenerationInput["novelConfig"],
        writingConfig: LLM,
        contextPack: CONTEXT_PACK,
        draftContent: draft,
      },
      prompts: {
        outlinePrompt: "大纲提示",
        contextPrompt: "上下文提示",
        taskBrief: "任务书",
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
      },
      runtime: {
        deps: {
          buildContextPack: vi.fn(async () => ({})),
          contextPackToPrompt: vi.fn(() => ""),
          reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
            opts?.onSemanticReviewCompleted?.()
            reviewCalls += 1
            return reviewCalls === 1 ? [antiAiError] : []
          }),
          streamChat: vi.fn(async (_cfg: LlmConfig, msgs: ChatMessage[], cbs: StreamCallbacks) => {
            prompts.push(msgs.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n"))
            streamCalls += 1
            if (streamCalls === 1) {
              cbs.onToken(JSON.stringify([{ paragraph_index: 2, original_excerpt: "不存在片段", replacement: "替换" }]))
            } else {
              cbs.onToken(draft.replace("油灯摇晃", "油灯微颤"))
            }
            cbs.onDone()
          }),
        } as unknown as DeepChapterGenerationDeps,
        notePartial: vi.fn(),
      },
      callbacks: {
        onCheckpoint: (cp) => { checkpoints.push(cp) },
      },
    })

    expect(streamCalls).toBe(2)
    expect(reviewCalls).toBe(2)
    expect(prompts[0]).toContain(HOT_FIX_PATCH_PROTOCOL_DIRECTIVE)
    expect(prompts[1]).not.toContain(HOT_FIX_PATCH_PROTOCOL_DIRECTIVE)
    expect(rejectedRes.currentContent).toContain("油灯微颤")
  })

  it("AI-P0-3: Stage 5 预算熔断调用 tripCircuitBreaker，原子重建 decisionGates.manual_review_required 并写检查点", async () => {
    const draft = chapterText("预算熔断检查点验证正文，")
    const budgetTracker = new ChapterBudgetTracker({ maxLlmCalls: 1 })
    budgetTracker.recordCall({ inputTokens: 100, outputTokens: 100 })
    const checkpoints: Array<Record<string, unknown>> = []
    const reviewChapter = vi.fn(async (_pp, _c, _ch, opts) => {
      opts?.onSemanticReviewCompleted?.()
      return [ERR_FINDING]
    })

    const res = await runReviewAndRepair({
      generation: {
        input: makeInput(makeNovelConfig({ literaryPolishAfterGate: false })),
        novelConfig: makeNovelConfig({ literaryPolishAfterGate: false }) as DeepChapterGenerationInput["novelConfig"],
        writingConfig: LLM,
        contextPack: CONTEXT_PACK,
        draftContent: draft,
      },
      prompts: {
        outlinePrompt: "大纲提示",
        contextPrompt: "上下文提示",
        taskBrief: "任务书",
        lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
      },
      runtime: {
        deps: makeDeps(reviewChapter as unknown as ReturnType<typeof makeReviewChapter>, vi.fn(async () => undefined) as unknown as ReturnType<typeof makeStreamChat>),
        notePartial: vi.fn(),
        budgetTracker,
      },
      callbacks: {
        onCheckpoint: (cp) => { checkpoints.push(cp as unknown as Record<string, unknown>) },
      },
    })

    expect(res.manualHandoff).toBe(true)
    expect(res.manualReviewRequired).toBe(true)
    expect(res.decisionGates.overall).toBe("manual_review")
    expect(res.decisionGates.consistency.manual_review_required).toBe(true)
    expect(checkpoints.length).toBeGreaterThanOrEqual(2)
    const lastCheckpoint = checkpoints[checkpoints.length - 1]!
    expect(lastCheckpoint.manualReviewRequired).toBe(true)
    expect((lastCheckpoint.decisionGates as { overall?: string })?.overall).toBe("manual_review")
  })
})
