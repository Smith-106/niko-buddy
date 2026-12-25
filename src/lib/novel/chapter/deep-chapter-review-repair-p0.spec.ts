/**
 * deep-chapter-review-repair-p0.spec.ts — P0-2a 真实声纹基线接线 & P1 返修裁决退化守卫回归测试。
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_NOVEL_CONFIG } from "@/stores/wiki-store"
import type { LlmConfig } from "@/stores/wiki-store"
import type { ChatMessage, StreamCallbacks } from "@/lib/llm-client"
import type { ContextPack } from "../context/context-engine"
import { DEFAULT_CHAPTER_LENGTH_SPEC } from "./deep-chapter-prompts"
import type {
  DeepChapterGenerationCallbacks,
  DeepChapterGenerationDeps,
  DeepChapterGenerationInput,
  DeepChapterGenerationResumeCheckpoint,
} from "./deep-chapter-generation"
import { runReviewAndRepair } from "./deep-chapter-review-repair"
import type { NovelReviewResult } from "../review/review-adapter"
import { ReviewParseError } from "../review/review-adapter"

const fsReadFileMock = vi.hoisted(() => vi.fn<(path: string) => Promise<string>>(async () => {
  const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
  err.code = "ENOENT"
  throw err
}))
const fsListMock = vi.hoisted(() => vi.fn<(path: string) => Promise<Array<{ name: string; path: string; is_dir: boolean }>>>(async () => []))
vi.mock("@/commands/fs", async () => {
  const actual = await vi.importActual<typeof import("@/commands/fs")>("@/commands/fs")
  return {
    ...actual,
    readFile: fsReadFileMock,
    listDirectory: fsListMock,
  }
})

const guardSpy = vi.hoisted(() => ({
  calls: [] as Array<{ before: unknown; after: unknown; options: unknown }>,
}))
vi.mock("../review/revision-verdict-guard", async () => {
  const actual = await vi.importActual<typeof import("../review/revision-verdict-guard")>("../review/revision-verdict-guard")
  return {
    ...actual,
    evaluateRevisionVerdictGuard: vi.fn((before, after, options) => {
      guardSpy.calls.push({ before, after, options })
      return actual.evaluateRevisionVerdictGuard(before, after, options)
    }),
  }
})

const baselineSpy = vi.hoisted(() => ({
  calls: [] as unknown[],
}))
vi.mock("../character/voiceprint-baseline-resolver", async () => {
  const actual = await vi.importActual<typeof import("../character/voiceprint-baseline-resolver")>("../character/voiceprint-baseline-resolver")
  return {
    ...actual,
    resolveVoiceprintBaseline: vi.fn(async (params) => {
      baselineSpy.calls.push(params)
      return actual.resolveVoiceprintBaseline(params)
    }),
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

const P0_CONSISTENCY_ERR: NovelReviewResult = {
  severity: "error",
  type: "consistency",
  message: "时间线或场景锚点缺失",
  evidence: "正文第1段",
  relatedMemory: "",
  suggestion: "补全过渡描写",
}

const P1_ANTI_AI_ERR: NovelReviewResult = {
  severity: "error",
  type: "anti_ai",
  message: "引入高密度模板腔与机械排比",
  evidence: "正文第2段",
  relatedMemory: "",
  suggestion: "删去解释腔套话",
}

const P2_QUALITY_ERR: NovelReviewResult = {
  severity: "error",
  type: "quality",
  message: "章节结尾彻底断裂",
  evidence: "尾段",
  relatedMemory: "",
  suggestion: "补齐动作落点",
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
  options: { chapterNumber?: number; genre?: string } = {},
): DeepChapterGenerationInput {
  const ch = options.chapterNumber ?? 3
  return {
    projectPath: "/P",
    userRequest: `写第${ch}章：雨夜渡口`,
    chapterNumber: ch,
    ...(options.genre ? { genre: options.genre } : {}),
    llmConfig: LLM,
    novelConfig: novelConfig as DeepChapterGenerationInput["novelConfig"],
  }
}

function makeCallbacks() {
  const thinking: string[] = []
  const checkpoints: DeepChapterGenerationResumeCheckpoint[] = []
  const callbacks: DeepChapterGenerationCallbacks = {
    onThinking: vi.fn((content: string) => { thinking.push(content) }),
    onCheckpoint: vi.fn(async (ck) => { checkpoints.push(ck) }),
  }
  return { callbacks, thinking, checkpoints }
}

function makeStreamChatFromList(outputs: readonly string[]) {
  let idx = 0
  return vi.fn(async (_cfg: LlmConfig, _msgs: ChatMessage[], streamCbs: StreamCallbacks) => {
    const token = outputs[Math.min(idx, outputs.length - 1)] ?? ""
    idx += 1
    streamCbs.onToken(token)
    streamCbs.onDone()
  })
}

async function runCase(params: {
  chapterNumber?: number
  genre?: string
  novelConfig?: ReturnType<typeof makeNovelConfig>
  contextPack?: ContextPack
  draft: string
  reviewChapter: DeepChapterGenerationDeps["reviewChapter"]
  streamOutputs: readonly string[]
}) {
  const novelConfig = params.novelConfig ?? makeNovelConfig()
  const { callbacks, thinking, checkpoints } = makeCallbacks()
  const streamChat = makeStreamChatFromList(params.streamOutputs)
  const deps = {
    buildContextPack: vi.fn(async () => ({})),
    contextPackToPrompt: vi.fn(() => ""),
    reviewChapter: params.reviewChapter,
    streamChat,
  } as unknown as DeepChapterGenerationDeps
  const result = await runReviewAndRepair({
    generation: {
      input: makeInput(novelConfig, { chapterNumber: params.chapterNumber, genre: params.genre }),
      novelConfig: novelConfig as DeepChapterGenerationInput["novelConfig"],
      writingConfig: LLM,
      contextPack: params.contextPack ?? ({ task: "生成章节" } as unknown as ContextPack),
      draftContent: params.draft,
    },
    prompts: {
      outlinePrompt: "大纲提示",
      contextPrompt: "上下文提示",
      taskBrief: "任务书",
      lengthSpec: DEFAULT_CHAPTER_LENGTH_SPEC,
    },
    runtime: {
      deps,
      notePartial: vi.fn(),
    },
    callbacks,
  })
  return { result, thinking, checkpoints, streamChat }
}

beforeEach(() => {
  fsReadFileMock.mockImplementation(async () => {
    const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
    err.code = "ENOENT"
    throw err
  })
  fsListMock.mockResolvedValue([])
  guardSpy.calls = []
  baselineSpy.calls = []
})

describe("P0-2a 真实声纹基线记忆化接入与第1章冷启动", () => {
  const CALM_EXEMPLAR_CONTEXT = {
    task: "生成第3章",
    styleExemplars: [
      {
        exemplarId: "col-1",
        chapterId: "ch01",
        text: "林渊抬眼看了看门栓：“关紧。”",
        markType: "voice" as const,
        beatMode: "colloquialShortBeat" as const,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        exemplarId: "nar-1",
        chapterId: "ch01",
        text: "雨水顺着青瓦缓缓滑落，林渊将油灯挪到桌角，目光停在半页泛黄的账册上。",
        markType: "style" as const,
        beatMode: "narrativeLongSentence" as const,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        exemplarId: "nar-2",
        chapterId: "ch01",
        text: "长街尽头的铜锣声穿过雾气传进院落，老屋木窗在穿堂风里轻轻叩响。",
        markType: "style" as const,
        beatMode: "narrativeLongSentence" as const,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  } as unknown as ContextPack

  it("1a) 使用 styleExemplars 充当声纹基线而非 draftContent 自比：draft 与 rewrite 同腔仍可捕获跨章漂移", async () => {
    // 初稿与返修稿保持同一喧哗口语腔（同章自比无漂移），但相对沉稳叙事 styleExemplars 严重偏离
    const noisyDraft = "“天呐，这咋回事嘛！你说咱俩行不行啊，成不成呀！”阿七喊个不停，“少来这一套了吧，得了吧你呀！”"
    const noisyRewrite = "“天呐，这咋回事嘛！你说咱俩行不行啊，成不成呀！”阿七又喊个不停，“少来这一套了吧，得了吧你呀！”"
    let reviewIdx = 0
    const { result } = await runCase({
      chapterNumber: 3,
      contextPack: CALM_EXEMPLAR_CONTEXT,
      draft: noisyDraft,
      streamOutputs: [noisyRewrite],
      reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
        opts?.onSemanticReviewCompleted?.()
        return reviewIdx++ === 0 ? [P0_CONSISTENCY_ERR] : []
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })

    expect(result.revised).toBe(true)
    expect(result.fingerprintDriftGate).toBeDefined()
    expect(result.fingerprintDriftGate?.passed).toBe(false)
    expect(result.styleDriftReport?.drifted).toBe(false)
  })

  it("1b) 无 styleExemplars 时仅读取 wiki/chapters 已定稿前章（严禁读草稿）并在多轮返修+Track B间记忆化", async () => {
    const ch01Markdown = [
      "---",
      "chapter_number: 1",
      "chapter_status: final",
      "---",
      "",
      "沈青站起身：“走。”",
      "",
      "夜雨沿着石阶流进排水沟，沈青提着旧铁灯穿过安静的南街，远处更楼上的火把在风中慢慢熄灭。",
      "",
      "他推开院门时木栓发出低沉的吱呀声，檐下铁铃微动，整条巷子只剩下细密的雨声。",
    ].join("\n")

    fsListMock.mockImplementation(async (dir: string) => {
      if (dir.endsWith("/wiki/chapters")) {
        return [
          { name: "ch01.md", path: "/P/wiki/chapters/ch01.md", is_dir: false },
          { name: "ch02.draft.md", path: "/P/wiki/chapters/ch02.draft.md", is_dir: false },
        ]
      }
      return []
    })
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path === "/P/wiki/chapters/ch01.md") return ch01Markdown
      if (path.includes(".novel/chapters") || path.includes("draft.md")) {
        throw new Error("Draft-first violation: must not read draft files")
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })

    const noisyDraft = "“天呐，这咋回事嘛！你说咱俩行不行啊，成不成呀！”阿七喊个不停，“少来这一套了吧，得了吧你呀！”"
    const noisyRewrite = "“喂喂喂，啥时候走啊！俺可真是受不了啦，哎呀呀！”阿七又叫了起来，“难道真的没准了嘛，成不成呀！”"
    const noisyPolish = `${noisyRewrite}\n“得了，赶紧走吧！”`
    let reviewIdx = 0
    const { result } = await runCase({
      chapterNumber: 2,
      novelConfig: makeNovelConfig({ literaryPolishAfterGate: true }),
      contextPack: { task: "生成第2章" } as unknown as ContextPack,
      draft: noisyDraft,
      streamOutputs: [noisyRewrite, noisyRewrite, noisyPolish],
      reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
        reviewIdx += 1
        opts?.onSemanticReviewCompleted?.()
        if (reviewIdx <= 2) return [P0_CONSISTENCY_ERR]
        if (reviewIdx === 3) return [{ severity: "warning", type: "thrill", message: "爽点偏弱", evidence: "", relatedMemory: "", suggestion: "加强" }]
        return []
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })

    expect(result.revised).toBe(true)
    expect(result.fingerprintDriftGate?.passed).toBe(false)
    // 多轮 Stage 5 + Stage 5.7 共享单次记忆化 resolveVoiceprintBaseline，且绝不读草稿文件
    expect(baselineSpy.calls).toHaveLength(1)
    expect(fsReadFileMock.mock.calls.some(([p]) => p.includes("draft.md"))).toBe(false)
  })

  it("2) 第1章冷启动无前章/样本时跳过跨章漂移并记录 coldStartGap，同时仍跑同章风格漂移与专名检查", async () => {
    const contextWithEntities = {
      task: "生成第1章",
      activeEntities: [
        { entityId: "c1", name: "林渊", type: "character" },
        { entityId: "l1", name: "黑石镇", type: "location" },
      ],
    } as unknown as ContextPack
    const before = "林渊拎起灯笼走出客栈，黑石镇的夜雨越下越大。巷口灯笼微微摇晃，远处的更鼓刚刚敲过三下。"
    const driftedWithMutatedNoun = "“天呐，这咋回事嘛！你说咱俩行不行啊，成不成呀！”林远喊道，黑石镇的风吹得更紧了，“俺可受不了啦，哎呀呀！”"

    let calls = 0
    const { result, thinking } = await runCase({
      chapterNumber: 1,
      contextPack: contextWithEntities,
      draft: before,
      streamOutputs: [driftedWithMutatedNoun],
      reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
        opts?.onSemanticReviewCompleted?.()
        return calls++ === 0 ? [P0_CONSISTENCY_ERR] : []
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })

    // 因专名被篡改，evaluateRevisionVerdictGuard 会拦截回滚并累计 retryCount 至 3 转人工
    expect(result.manualHandoff).toBe(true)
    expect(result.retryCount).toBe(3)
    expect(result.currentContent).toBe(before)
    // 冷启动跨章门控返回中性通过 + coldStartGap 非阻断提示
    expect(result.fingerprintDriftGate?.passed).toBe(true)
    expect(thinking.join("\n")).toContain("coldStartGap")
    // 同章风格漂移与专名守恒仍正常触发
    expect(result.styleDriftReport?.drifted).toBe(true)
    expect(result.properNounInvariance?.invariant).toBe(false)
    expect(result.properNounInvariance?.dropped).toContain("林渊")
    expect(result.repairScope).toBe("revise")
  })
})

describe("P1 返修裁决退化守卫与全量 manualHandoff 诊断透传", () => {
  it("3a) Stage 5 返修在 P0 未改善下引入 P1 anti_ai 退化 → 回滚修前正文与门控且保留 retryCount 至 MAX_GATE_RETRY", async () => {
    const draft = "林渊推门走入黑石镇的雨夜，手中紧握铁牌。"
    // 保持低机械 slop（不触发 detectRegression），模拟语义审稿判定新引入 P1 anti_ai 错误
    const worseAntiAiDraft = "林渊走入黑石镇的雨夜，巷口灯笼微微摇晃，他握紧手中铁牌。"
    let calls = 0
    const { result, thinking } = await runCase({
      draft,
      streamOutputs: [worseAntiAiDraft],
      reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
        calls += 1
        opts?.onSemanticReviewCompleted?.()
        if (calls === 1) return [P0_CONSISTENCY_ERR]
        return [P0_CONSISTENCY_ERR, P1_ANTI_AI_ERR]
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })

    expect(result.manualHandoff).toBe(true)
    expect(result.retryCount).toBe(3)
    expect(result.currentContent).toBe(draft)
    expect(result.reviewResults).toEqual([P0_CONSISTENCY_ERR])
    expect(result.decisionGates.anti_ai.status).toBe("passed")
    expect(result.decisionGates.overall).toBe("manual_review")
    expect(result.fingerprintDriftGate).toBeDefined()
    expect(result.styleDriftReport).toBeDefined()
    expect(result.properNounInvariance).toBeDefined()
    expect(result.repairScope).toBe("revise")
    expect(thinking.join("\n")).toContain("返修裁决退化回退")
  })

  it("3b) 首轮返修引入元评论泄漏触发 P0 回退并保留 retryCount=1，次轮干净返修正常收敛", async () => {
    const draft = "林渊站在渡口石阶上，注视江面浮起的木箱。"
    const leakedRewrite = "以下为修改说明：\n1. 已补全过渡。\n\n林渊站在渡口石阶上，注视江面浮起的木箱，借火折子看清箱角刻字。"
    const cleanRewrite = "林渊蹲下身，借着防风灯的余光看清了木箱侧面的漆印与断绳。"
    let calls = 0
    const { result, thinking } = await runCase({
      draft,
      streamOutputs: [leakedRewrite, cleanRewrite],
      reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
        calls += 1
        opts?.onSemanticReviewCompleted?.()
        // 即使 LLM 误放行泄漏稿，机械元评论守卫仍强拦截回滚
        return calls === 1 ? [P0_CONSISTENCY_ERR] : []
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })

    expect(result.manualHandoff).toBe(false)
    expect(result.revised).toBe(true)
    expect(result.retryCount).toBe(2)
    expect(result.currentContent).toBe(cleanRewrite)
    expect(result.decisionGates.overall).toBe("pass")
    expect(thinking.join("\n")).toContain("metaLeakDetected")
  })

  it("3c) stage5.reviewParseFailed 早退保留 semanticallyReviewedContent=undefined 并附带 lastRepairScope 与 latestStyleDrift", async () => {
    const draft = "林渊顺着走廊向前走去。"
    const firstRewrite = "林渊压低脚步声，沿走廊壁灯阴影向前摸去。"
    let calls = 0
    const { result } = await runCase({
      draft,
      streamOutputs: [firstRewrite],
      reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
        calls += 1
        if (calls === 1) {
          opts?.onSemanticReviewCompleted?.()
          return [P0_CONSISTENCY_ERR]
        }
        throw new ReviewParseError("bad-stage5-json", "unexpected token")
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })

    expect(result.manualHandoff).toBe(true)
    expect(result.manualReviewRequired).toBe(true)
    expect(result.semanticallyReviewedContent).toBeUndefined()
    expect(result.repairScope).toBe("revise")
    expect(result.fingerprintDriftGate).toBeDefined()
    expect(result.styleDriftReport).toBeDefined()
    expect(result.properNounInvariance).toBeDefined()
  })

  it("3d) 情绪熔断与连续性 critical 熔断早退同样附带 repairScope 与 latestStyleDrift 三字段", async () => {
    const draft = "林渊沿着石梯走进仓库。"
    const firstRewrite = "林渊推开铁门走进仓库，借微弱油灯光亮看清角落木箱。"

    // 情绪熔断早退（第1轮返修后 retryCount=1 进入第2轮触发）
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("emotion-ledger.json")) {
        return JSON.stringify({
          entries: [{ characterName: "林渊", valence: -1, arousal: -1, dominance: -1, netValue: -5, lastUpdatedChapter: 2, history: [] }],
          lastUpdated: "2026-01-01T00:00:00.000Z",
        })
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })
    const emotionRes = await runCase({
      draft,
      streamOutputs: [firstRewrite],
      reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
        opts?.onSemanticReviewCompleted?.()
        return [P0_CONSISTENCY_ERR]
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })
    expect(emotionRes.result.manualHandoff).toBe(true)
    expect(emotionRes.result.repairScope).toBe("revise")
    expect(emotionRes.result.fingerprintDriftGate).toBeDefined()
    expect(emotionRes.result.styleDriftReport).toBeDefined()
    expect(emotionRes.result.properNounInvariance).toBeDefined()

    // 连续性 critical 早退（第1轮返修后 retryCount=1 进入第2轮触发）
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("foreshadowing-tracker.json")) {
        return JSON.stringify({
          items: [{ id: "f1", name: "锈钥匙", description: "旧屋锈钥匙", status: "planted", plantedChapter: 1, advancedChapters: [], relatedCharacters: ["林渊"], relatedEvents: [], notes: "" }],
          lastUpdated: "",
        })
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const continuityRes = await runCase({
        chapterNumber: 8,
        draft,
        streamOutputs: [firstRewrite],
        reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
          opts?.onSemanticReviewCompleted?.()
          return [P0_CONSISTENCY_ERR]
        }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
      })
      expect(continuityRes.result.manualHandoff).toBe(true)
      expect(continuityRes.result.repairScope).toBe("revise")
      expect(continuityRes.result.fingerprintDriftGate).toBeDefined()
      expect(continuityRes.result.styleDriftReport).toBeDefined()
      expect(continuityRes.result.properNounInvariance).toBeDefined()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("4) WARN-03: detectRegression (L776) 已回退弃稿时，严禁对其废弃 revisedContent 调用 evaluateRevisionVerdictGuard", async () => {
    const contextWithEntities = {
      task: "生成第3章",
      activeEntities: [{ entityId: "c1", name: "林渊", type: "character" }],
    } as unknown as ContextPack
    const cleanDraft = "林渊推开木门，走廊尽头的铜灯刚巧熄灭。他收紧衣袖，循着石阶走下地窖。"
    // 堆积高密度 Tier1/Tier3 AI 腔以触发 detectRegression，同时故意包含元评论与删掉专名「林渊」
    const regressedDiscardedDraft = [
      "以下为修改说明：已重写正文。",
      "显而易见，毫无疑问，综上所述，总而言之，毋庸置疑，这让人令人印象深刻且刻骨铭心。",
      "心潮澎湃，思绪万千，久久无法平静，事实上这一切不言而喻，不难发现空气仿佛凝固，嘴角勾起一丝冷笑，深吸一口气后不由自主地迈步。",
    ].join("\n")

    let calls = 0
    const reviewChapterMock = vi.fn(async (_pp, _c, _ch, opts) => {
      calls += 1
      opts?.onSemanticReviewCompleted?.()
      return [P0_CONSISTENCY_ERR]
    })
    const { result, thinking } = await runCase({
      contextPack: contextWithEntities,
      draft: cleanDraft,
      // 连续 3 轮返修均触发退化回退：跳过对未变更 cleanDraft 的无效 5.5 复审，达上限后安全转人工
      streamOutputs: [regressedDiscardedDraft, regressedDiscardedDraft, regressedDiscardedDraft],
      reviewChapter: reviewChapterMock as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })

    expect(result.manualHandoff).toBe(true)
    expect(result.currentContent).toBe(cleanDraft)
    expect(result.decisionGates.overall).toBe("manual_review")
    expect(reviewChapterMock).toHaveBeenCalledTimes(1)
    expect(thinking.join("\n")).toContain("返修退化回退")
    expect(thinking.join("\n")).not.toContain("返修裁决退化回退")
    // 核心守卫：selection.regressed === true 时绝不调用 evaluateRevisionVerdictGuard
    expect(guardSpy.calls).toHaveLength(0)
  })

  it("5) isNonBlockingQualityUpgrade 题材 warning 升级豁免不误回滚；新增 quality error 在 P0/P1 未改善时正常拦截", async () => {
    const draft = "林渊守在暗门后等待信号。"
    const polishedClean = "林渊屏息贴近门缝，等檐角铜铃响过第二声才悄然拉开门栓。"
    const threeQualityWarnings: NovelReviewResult[] = [1, 2, 3].map((i) => ({
      severity: "warning",
      type: "quality",
      message: `质量建议-${i}`,
      evidence: "片段",
      relatedMemory: "",
      suggestion: "调整",
    }))

    let callsA = 0
    const upgraded = await runCase({
      genre: "duanpian",
      draft,
      streamOutputs: [polishedClean],
      reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
        callsA += 1
        opts?.onSemanticReviewCompleted?.()
        return callsA === 1 ? [P0_CONSISTENCY_ERR] : threeQualityWarnings
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })

    expect(upgraded.result.revised).toBe(true)
    expect(upgraded.result.currentContent).toBe(polishedClean)
    expect(upgraded.result.decisionGates.consistency.status).toBe("passed")
    expect(upgraded.result.decisionGates.quality.status).toBe("failed")
    expect(upgraded.thinking.join("\n")).not.toContain("返修裁决退化回退")

    // 对照：P0 未改善且新增 P2 quality error → 触发 P2_quality 回滚
    let callsB = 0
    const blockedByP2Error = await runCase({
      genre: "duanpian",
      draft,
      streamOutputs: [polishedClean],
      reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
        callsB += 1
        opts?.onSemanticReviewCompleted?.()
        return callsB === 1 ? [P0_CONSISTENCY_ERR] : [P0_CONSISTENCY_ERR, P2_QUALITY_ERR]
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })

    expect(blockedByP2Error.result.manualHandoff).toBe(true)
    expect(blockedByP2Error.result.retryCount).toBe(3)
    expect(blockedByP2Error.result.currentContent).toBe(draft)
    expect(blockedByP2Error.thinking.join("\n")).toContain("P2_quality")
  })

  it("6) 已故角色（isAlive=false / deathChapter<chapterNumber）不纳入专名不变性锁定，删除已故角色返修不误回滚", async () => {
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("character-states.json")) {
        return JSON.stringify({
          characters: [
            {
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
            },
            {
              characterName: "林渊",
              isAlive: true,
              status: "在场",
              currentLocation: "旧宅",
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
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })
    const draft = "老周与林渊一同推门走进雨夜旧屋。"
    const fixed = "林渊独自推门走进雨夜旧屋，手电光扫过空荡的门厅。"
    let calls = 0
    const { result } = await runCase({
      chapterNumber: 3,
      draft,
      streamOutputs: [fixed],
      reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
        calls += 1
        opts?.onSemanticReviewCompleted?.()
        return calls === 1 ? [P0_CONSISTENCY_ERR] : []
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })

    expect(result.revised).toBe(true)
    expect(result.manualHandoff).toBe(false)
    expect(result.currentContent).toBe(fixed)
    expect(result.properNounInvariance?.invariant).toBe(true)
    expect(result.properNounInvariance?.preserved).toContain("林渊")
  })

  it("7) emotion-ledger 读取抛非 ENOENT 异常时记录 warn 日志并降级继续返修收口", async () => {
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("emotion-ledger.json")) {
        throw Object.assign(new Error("EIO: disk failure"), { code: "EIO" })
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })
    const draft = "林渊沿着石梯走进仓库。"
    const fixed = "林渊稳步推开铁门走进仓库，手电光扫过空荡的角落。"
    let calls = 0
    const { result } = await runCase({
      chapterNumber: 3,
      draft,
      streamOutputs: [fixed],
      reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
        calls += 1
        opts?.onSemanticReviewCompleted?.()
        return calls === 1 ? [P0_CONSISTENCY_ERR] : []
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })

    expect(result.revised).toBe(true)
    expect(result.manualHandoff).toBe(false)
    expect(result.currentContent).toBe(fixed)
  })

  it("8) BUG-18 回归：Stage 5 返修代词减频（陈屿 3->1）且保留已有同首字词（陈气/周干事）并补入已知地点不误触发 P0 回滚", async () => {
    const contextWithEntities = {
      task: "生成第2章",
      activeEntities: [
        { entityId: "c1", name: "陈屿", type: "character" },
        { entityId: "c2", name: "周衡", type: "character" },
        { entityId: "l1", name: "第七灯塔", type: "location" },
      ],
    } as unknown as ContextPack
    const draft = "陈屿撬开铜筒，一股陈气扑面。陈屿抬头望见周衡，说周干事来得早。陈屿合上日志。"
    const fixed = "陈屿撬开铜筒，一股陈气扑面。他抬头望见周衡，说周干事来得早，并把第七灯塔记录收好。"
    let calls = 0
    const { result } = await runCase({
      chapterNumber: 2,
      contextPack: contextWithEntities,
      draft,
      streamOutputs: [fixed],
      reviewChapter: vi.fn(async (_pp, _c, _ch, opts) => {
        calls += 1
        opts?.onSemanticReviewCompleted?.()
        return calls === 1 ? [P0_CONSISTENCY_ERR] : []
      }) as unknown as DeepChapterGenerationDeps["reviewChapter"],
    })

    expect(result.revised).toBe(true)
    expect(result.manualHandoff).toBe(false)
    expect(result.currentContent).toBe(fixed)
  })
})
