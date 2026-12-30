import { beforeEach, describe, expect, it, vi } from "vitest"

const fsReadFileMock = vi.hoisted(() =>
  vi.fn<(path: string) => Promise<string>>(async () => {
    const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
    err.code = "ENOENT"
    throw err
  }),
)

vi.mock("@/commands/fs", async () => {
  const actual = await vi.importActual<typeof import("@/commands/fs")>("@/commands/fs")
  return {
    ...actual,
    readFile: fsReadFileMock,
  }
})

import type { ChatMessage, StreamCallbacks } from "@/lib/llm-client"
import { DEFAULT_NOVEL_CONFIG, type LlmConfig, type NovelConfig } from "@/stores/wiki-store"
import type { ContextPack } from "../context/context-engine"
import { runDeAiDetection } from "../de-ai/de-ai-adapter"
import type { DeepChapterGenerationDeps, DeepChapterGenerationInput } from "./deep-chapter-generation"
import { buildStableContextPrefix, resolveChapterLengthSpec } from "./deep-chapter-prompts"
import {
  collectStage6ProperNouns,
  detectStage6MetaCommentaryLeak,
  executeStage6SpanPolish,
  type Stage6MetaLeakResult,
} from "./deep-chapter-stage6-polish"

const llmConfig: LlmConfig = {
  provider: "custom",
  apiKey: "test-key",
  model: "test-model",
  ollamaUrl: "",
  customEndpoint: "https://example.test/v1",
  maxContextSize: 120000,
  reasoning: { mode: "high" },
}

const novelConfig: NovelConfig = {
  ...DEFAULT_NOVEL_CONFIG,
  autoGenerateChapterTitle: false,
}

const baseContextPack: ContextPack = {
  task: "生成第3章",
  chapterGoal: "主角进入旧屋查验青铜钥匙。",
  outline: "第3章大纲：雨夜旧屋试探。",
  recentSummaries: ["第1章：收到来信。", "第2章：抵达旧屋。"],
  previousChapterEnding: "门缝传来响动。",
  characterStates: "林远谨慎查探。",
  soulDoc: "",
  characterAuras: "",
  cognitionStates: "",
  foreshadowingStates: "",
  timeline: "2026年秋夜",
  relatedSettings: "",
  canonRules: "",
  writingStyle: "冷峻克制",
  searchResults: "",
  graphSearchResults: "",
  mustDo: "",
  mustAvoid: "",
  nextChapterAdvice: "",
  revisionDirectives: "",
  activeEntities: [
    { entityId: "ent-1", name: "林远", type: "character" },
    { entityId: "ent-2", name: "青铜钥匙", type: "item" },
  ],
}

function messagesPromptText(messages: ChatMessage[]): string {
  return messages
    .map((m) =>
      typeof m.content === "string"
        ? m.content
        : m.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
    )
    .join("\n")
}

function makeDeps(responseText: string, capturedMessages?: ChatMessage[][]): DeepChapterGenerationDeps {
  return {
    buildContextPack: vi.fn(async () => baseContextPack),
    contextPackToPrompt: vi.fn(() => "上下文包内容"),
    reviewChapter: vi.fn(async () => []),
    streamChat: vi.fn(async (_c: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      capturedMessages?.push(messages)
      callbacks.onToken(responseText)
      callbacks.onDone()
    }),
  }
}

function makeInput(overrides: Partial<DeepChapterGenerationInput> = {}): DeepChapterGenerationInput {
  return {
    projectPath: "E:/Novel",
    userRequest: "生成第3章",
    chapterNumber: 3,
    llmConfig,
    novelConfig,
    ...overrides,
  }
}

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

beforeEach(() => {
  fsReadFileMock.mockImplementation(async () => {
    const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
    err.code = "ENOENT"
    throw err
  })
})

describe("deep-chapter-stage6-polish", () => {
  it("1) 轨道 A JSON span edits 精确替换并完整保留重复专名、数字与引号", async () => {
    mockStoreFile("character-states.json", {
      characters: [{ characterName: "沈砚", currentLocation: "旧屋", status: "清醒", equipment: [], abilities: [], relationships: {}, lastUpdatedChapter: 2, lastUpdatedAt: "2026-01-01" }],
      lastUpdated: "2026-01-01",
    })
    const currentContent = [
      "2026年秋夜，林远握紧青铜钥匙站在檐下。",
      "林远盯着门缝里的微光，心中涌起一股莫名的不安，值得注意的是，沈砚在2026年说过：“别动。”",
      "林远随后退回廊柱旁，听着屋檐落雨。",
    ].join("\n")

    const captured: ChatMessage[][] = []
    const editResponse = JSON.stringify([
      {
        original_text: "林远盯着门缝里的微光，心中涌起一股莫名的不安，值得注意的是，沈砚在2026年说过：“别动。”",
        replacement_text: "林远盯着门缝里的微光，指节绷紧。沈砚在2026年说过：“别动。”",
        note: "删除总结腔与 AI 套话",
      },
    ])
    const deps = makeDeps(editResponse, captured)

    const result = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps,
      lengthSpec: resolveChapterLengthSpec(),
    })

    const sentPrompt = messagesPromptText(captured[0] ?? [])
    expect(sentPrompt).toContain("[FINAL_POLISH_STAGE_MARKER]")
    expect(sentPrompt).toContain("⟦LOCK0⟧")
    expect(sentPrompt).not.toContain("林远握紧")

    expect(result.mode).toBe("span_edits")
    expect(result.rolledBack).toBe(false)
    expect(result.appliedEditsCount).toBe(1)
    expect(result.properNounCheck.invariant).toBe(true)
    expect(result.metaLeakResult.leaked).toBe(false)
    expect(result.content).toContain("指节绷紧")
    expect(result.content).not.toContain("值得注意的是")
    expect(result.content).toContain("青铜钥匙")
    expect(result.content).toContain("沈砚")
    expect(result.content).toContain("2026年")
    expect(result.content).toContain("“别动。”")
    expect(result.content.match(/林远/g)?.length).toBe(3)

    const leakCheck: Stage6MetaLeakResult = detectStage6MetaCommentaryLeak(result.content)
    expect(leakCheck.leaked).toBe(false)
  })

  it("2) 空编辑 [] 返回 unchanged 零改动", async () => {
    const currentContent = "林远推开木门，青铜钥匙在掌心发凉。"
    const deps = makeDeps("[]")
    const result = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps,
      lengthSpec: resolveChapterLengthSpec(),
    })

    expect(result.mode).toBe("unchanged")
    expect(result.rolledBack).toBe(false)
    expect(result.appliedEditsCount).toBe(0)
    expect(result.content).toBe(currentContent)
  })

  it("3) editRes.ok===false 整批丢弃不半应用", async () => {
    const currentContent = "林远推开木门。屋角积着灰尘。林远把青铜钥匙放在桌上。"
    const badBatch = JSON.stringify([
      {
        original_text: "屋角积着灰尘。",
        replacement_text: "屋角堆着厚灰。",
        note: "第一条可唯一命中",
      },
      {
        original_text: "这段话原文根本不存在于正文中",
        replacement_text: "不会被应用的替换",
        note: "第二条失败应触发整批丢弃",
      },
    ])
    const thinking: string[] = []
    const deps = makeDeps(badBatch)
    const result = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: { onThinking: (m) => thinking.push(m) },
      deps,
      lengthSpec: resolveChapterLengthSpec(),
    })

    expect(result.mode).toBe("rolled_back_p0")
    expect(result.rolledBack).toBe(true)
    expect(result.appliedEditsCount).toBe(0)
    expect(result.rolledBackReason).toContain("span_edit_apply_failed")
    expect(result.content).toBe(currentContent)
    expect(result.content).not.toContain("屋角堆着厚灰")
    expect(thinking.join("\n")).toContain("阶段6：简单审查与去AI味")
  })

  it("4) 轨道 A/B 均拦截 S0002 林远(x3)->林墨(x2)+父亲林远(x1) 局部篡改", async () => {
    const currentContent = "林远推开院门。林远把青铜钥匙递过去。父亲林远只是点了点头。"
    const tamperedContent = "林墨推开院门。林墨把青铜钥匙递过去。父亲林远只是点了点头。"

    const trackAResponse = JSON.stringify([
      {
        original_text: "林远推开院门。林远把青铜钥匙递过去。",
        replacement_text: "林墨推开院门。林墨把青铜钥匙递过去。",
        note: "局部错改主角名",
      },
    ])
    const trackARes = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps: makeDeps(trackAResponse),
      lengthSpec: resolveChapterLengthSpec(),
    })

    expect(trackARes.mode).toBe("rolled_back_p0")
    expect(trackARes.rolledBack).toBe(true)
    expect(trackARes.content).toBe(currentContent)
    expect(trackARes.properNounCheck.invariant).toBe(false)
    expect(trackARes.properNounCheck.dropped).toContain("林远(3->1)")
    expect(trackARes.properNounCheck.altered).toContain("林远")

    const trackBRes = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps: makeDeps(tamperedContent),
      lengthSpec: resolveChapterLengthSpec(),
    })

    expect(trackBRes.mode).toBe("rolled_back_p0")
    expect(trackBRes.rolledBack).toBe(true)
    expect(trackBRes.content).toBe(currentContent)
    expect(trackBRes.properNounCheck.invariant).toBe(false)
    expect(trackBRes.properNounCheck.dropped).toContain("林远(3->1)")
  })

  it("5) 拦截 S0002 两轮 GCR 元评论、S0026 重复一级章头、残余 ⟦LOCK0⟧、水印、隐形旁路符与 S0012 乱码回滚，且不误杀短文本", async () => {
    const currentContent = "# 第一章 雨夜来客\n\n林远攥紧青铜钥匙，听着檐水滴落。"
    const blockedPayloads: Array<{ label: string; raw: string; assert: (r: Awaited<ReturnType<typeof executeStage6SpanPolish>>) => void }> = [
      {
        label: "S0002 GCR 元评论",
        raw: "# 第一章 雨夜来客\n\n林远攥紧青铜钥匙。\n（本段为两轮 GCR 后封顶生成的最终稿正文。）",
        assert: (r) => expect(r.metaLeakResult.leaked).toBe(true),
      },
      {
        label: "S0026 重复一级章头",
        raw: "# 第一章 雨夜来客\n\n林远攥紧青铜钥匙。\n\n# 第一章 雨夜来客\n\n他迈过门槛。",
        assert: (r) => {
          expect(r.metaLeakResult.leaked).toBe(true)
          expect(r.metaLeakResult.matchedPatterns).toContain("duplicate_h1_chapter_heading")
        },
      },
      {
        label: "残余 LOCK 占位符",
        raw: "# 第一章 雨夜来客\n\n林远攥紧青铜钥匙，看到⟦LOCK99⟧仍在。",
        assert: (r) => expect(r.rolledBackReason).toContain("residual_lock_tokens"),
      },
      {
        label: "带 LOCK 占位符但丢锁定片段",
        raw: "# 第一章 雨夜来客\n\n⟦LOCK0⟧攥紧门环，听着檐水滴落。",
        assert: (r) => expect(r.rolledBackReason).toContain("lock_verify_failed"),
      },
      {
        label: "盗版水印",
        raw: "# 第一章 雨夜来客\n\n林远攥紧青铜钥匙。\n笔趣阁 www.biquge.com 最新章节首发",
        assert: (r) => expect(r.qualityGateReport.watermarkRemovedCount).toBeGreaterThan(0),
      },
      {
        label: "隐形旁路符",
        raw: "# 第一章 雨夜来客\n\n林远攥紧青\u200B铜钥匙。",
        assert: (r) => expect(r.qualityGateReport.invisibleCharsStripped).toBeGreaterThan(0),
      },
      {
        label: "S0012 乱码故障",
        raw: "# 第一章 雨夜来客\n\n林远攥紧青铜钥匙，他把.地上的信拾起来。",
        assert: (r) => expect(r.rolledBackReason).toContain("garbled_text_fault"),
      },
    ]

    for (const item of blockedPayloads) {
      const res = await executeStage6SpanPolish({
        writingConfig: llmConfig,
        outlinePrompt: baseContextPack.outline,
        contextPrompt: "上下文包内容",
        taskBrief: "任务书",
        currentContent,
        input: makeInput(),
        contextPack: baseContextPack,
        callbacks: {},
        deps: makeDeps(item.raw),
        lengthSpec: resolveChapterLengthSpec(),
      })
      expect(res.mode, item.label).toBe("rolled_back_p0")
      expect(res.rolledBack, item.label).toBe(true)
      expect(res.content, item.label).toBe(currentContent)
      item.assert(res)
    }

    // Track B plain_text_compat：短文本（无已知专名丢失/水印/乱码）不得因 ocrRecommended 误回滚
    mockStoreFile("character-states.json", "{corrupt-json")
    const shortRes = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent: "旧稿段落内容",
      input: makeInput(),
      contextPack: { ...baseContextPack, activeEntities: [] },
      callbacks: {},
      deps: makeDeps("值得注意的是"),
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(shortRes.mode).toBe("plain_text_compat")
    expect(shortRes.rolledBack).toBe(false)
    expect(shortRes.qualityGateReport.ocrRecommended).toBe(true)
    expect(shortRes.content).toBe("值得注意的是")
  })

  it("6) 不因 slopPenalty=0 短路跳过 streamChat", async () => {
    const cleanContent = "林远推开门，屋里没有点灯，只有冷风吹过木桌上的青铜钥匙。"
    expect(runDeAiDetection(cleanContent).slopPenalty).toBe(0)

    const deps = makeDeps("[]")
    const result = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent: cleanContent,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps,
      lengthSpec: resolveChapterLengthSpec(),
    })

    expect(deps.streamChat).toHaveBeenCalledTimes(1)
    expect(result.mode).toBe("unchanged")
    expect(result.content).toBe(cleanContent)
  })

  it("7) polishTemplateOverride 未加锁与 byte-identical stablePrefix", async () => {
    mockStoreFile("prompt-overrides.json", {
      version: 1,
      updatedAt: "2026-12-01T00:00:00.000Z",
      overrides: {
        deepChapterFinalPolish: {
          template: "【自定义覆写】\n{{chapterTargetLine}}\n正文={{currentContent}}",
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
      },
    })

    const currentContent = "林远在2026年秋夜攥紧青铜钥匙，说道：“别走。”"
    const polishedPlain = "林远在2026年秋夜握住青铜钥匙，低声道：“别走。”"
    const outlinePrompt = baseContextPack.outline
    const contextPrompt = "上下文包内容"
    const stablePrefix = buildStableContextPrefix(outlinePrompt, contextPrompt)
    const captured: ChatMessage[][] = []
    const deps = makeDeps(polishedPlain, captured)

    const result = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt,
      contextPrompt,
      taskBrief: "任务书",
      currentContent,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps,
      lengthSpec: resolveChapterLengthSpec(),
      cachePrefix: stablePrefix,
    })

    const sentMsgs = captured[0] ?? []
    const firstBlock = Array.isArray(sentMsgs[0]?.content) ? sentMsgs[0]?.content[0] : undefined
    expect(firstBlock).toEqual({ type: "text", text: stablePrefix, cacheControl: true })

    const fullPrompt = messagesPromptText(sentMsgs)
    expect(fullPrompt.startsWith(stablePrefix)).toBe(true)
    expect(fullPrompt).toContain(`正文=${currentContent}`)
    expect(fullPrompt).not.toContain("⟦LOCK")
    expect(result.mode).toBe("plain_text_compat")
    expect(result.rolledBack).toBe(false)
    expect(result.content).toBe(polishedPlain)
  })

  it("8) 排除已故角色（isAlive=false / deathChapter<chapterNumber，含 activeEntities 残留），删去已故角色不触发假 proper_noun_violation 回滚", async () => {
    mockStoreFile("character-states.json", {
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
          characterName: "沈清",
          isAlive: true,
          deathChapter: 2,
          status: "已故",
          currentLocation: "渡口",
          equipment: [],
          abilities: [],
          relationships: {},
          lastUpdatedChapter: 2,
          lastUpdatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          characterName: "陈默",
          isAlive: true,
          deathChapter: 5,
          status: "在场",
          currentLocation: "旧屋",
          equipment: [],
          abilities: [],
          relationships: {},
          lastUpdatedChapter: 2,
          lastUpdatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          characterName: "林远",
          isAlive: true,
          status: "在场",
          currentLocation: "旧屋",
          equipment: [],
          abilities: [],
          relationships: {},
          lastUpdatedChapter: 2,
          lastUpdatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      lastUpdated: "2026-01-01T00:00:00.000Z",
    })

    const packWithDeceasedEntity: ContextPack = {
      ...baseContextPack,
      activeEntities: [
        ...baseContextPack.activeEntities!,
        { entityId: "ent-dead", name: "老周", type: "character" },
      ],
    }

    const collected = await collectStage6ProperNouns("E:/Novel", packWithDeceasedEntity, [], 3)
    expect(collected).toContain("林远")
    expect(collected).toContain("青铜钥匙")
    expect(collected).toContain("陈默")
    expect(collected).not.toContain("老周")
    expect(collected).not.toContain("沈清")

    const currentContent = "老周已不在人世，林远与陈默一同握紧青铜钥匙推门。"
    const editResponse = JSON.stringify([
      {
        original_text: "老周已不在人世，林远",
        replacement_text: "林远",
        note: "删除冗赘旧事提及",
      },
    ])
    const result = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: packWithDeceasedEntity.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent,
      input: makeInput({ chapterNumber: 3 }),
      contextPack: packWithDeceasedEntity,
      callbacks: {},
      deps: makeDeps(editResponse),
      lengthSpec: resolveChapterLengthSpec(),
    })

    expect(result.mode).toBe("span_edits")
    expect(result.rolledBack).toBe(false)
    expect(result.properNounCheck.invariant).toBe(true)
    expect(result.content).toBe("林远与陈默一同握紧青铜钥匙推门。")
  })

  it("9) W0-5: Stage 6 语义保真守卫在否定极性翻转或角色施受主客位互换时触发 P0 回滚", async () => {
    const negContent = "林远没有打开青铜钥匙箱。"
    const negEdit = JSON.stringify([
      {
        original_text: "林远没有打开青铜钥匙箱。",
        replacement_text: "林远打开了青铜钥匙箱。",
        note: "误删否定词",
      },
    ])
    const negResult = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent: negContent,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps: makeDeps(negEdit),
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(negResult.mode).toBe("rolled_back_p0")
    expect(negResult.rolledBack).toBe(true)
    expect(negResult.rolledBackReason).toContain("semantic_preservation_violation:negation_flipped")
    expect(negResult.content).toBe(negContent)

    const swapContent = "林远一剑刺中陈默的肩头。"
    const swapEdit = JSON.stringify([
      {
        original_text: "林远一剑刺中陈默的肩头。",
        replacement_text: "陈默一剑刺中林远的肩头。",
        note: "误换主客位",
      },
    ])
    const swapContextPack: ContextPack = {
      ...baseContextPack,
      activeEntities: [
        ...baseContextPack.activeEntities!,
        { entityId: "ent-3", name: "陈默", type: "character" },
      ],
    }
    const swapResult = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: swapContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent: swapContent,
      input: makeInput(),
      contextPack: swapContextPack,
      callbacks: {},
      deps: makeDeps(swapEdit),
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(swapResult.mode).toBe("rolled_back_p0")
    expect(swapResult.rolledBack).toBe(true)
    expect(swapResult.rolledBackReason).toContain("semantic_preservation_violation:actor_role_swapped")
    expect(swapResult.content).toBe(swapContent)
    expect(swapResult.editReceipt?.contentSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(swapResult.editReceipt?.edits[0]?.status).toBe("rejected")
    expect(swapResult.editReceipt?.edits[0]?.reason).toContain("semantic_preservation_violation")
  })

  it("10) W1-4: editReceipt 记录 applied / retained / rejected 逐条回执与 SHA-256", async () => {
    const content = "林远攥紧了手里的青铜钥匙，缓缓推开石门。"
    const plan = JSON.stringify([
      {
        original_text: "攥紧了手里的青铜钥匙",
        replacement_text: "握紧了手中的青铜钥匙",
        note: "去套话微调",
      },
      {
        original_text: "缓缓推开石门",
        replacement_text: "缓缓推开石门",
        note: "保留原句",
      },
    ])
    const res = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent: content,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps: makeDeps(plan),
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(res.mode).toBe("span_edits")
    expect(res.editReceipt?.contentSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(res.editReceipt?.edits).toHaveLength(2)
    expect(res.editReceipt?.edits[0]).toMatchObject({ status: "applied", rule: "去套话微调" })
    expect(res.editReceipt?.edits[1]).toMatchObject({ status: "retained", rule: "保留原句" })

    // 省略 note 回退默认规则名，且纯文本兼容轨无改动记 retained
    const noNotePlan = JSON.stringify([
      {
        original_text: "缓缓推开石门",
        replacement_text: "轻声推开石门",
      },
    ])
    const noNoteRes = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent: content,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps: makeDeps(noNotePlan),
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(noNoteRes.editReceipt?.edits[0]?.rule).toBe("de_ai_span_edit")

    const plainRetainedRes = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent: content,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps: makeDeps(content),
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(plainRetainedRes.mode).toBe("plain_text_compat")
    expect(plainRetainedRes.editReceipt?.edits[0]?.status).toBe("retained")

    // 覆盖 collectStage6ProperNouns 非 ENOENT 读错降级 + P0 门未闭合占位符 / 水印 / 零宽旁路 / 空正文拦截
    fsReadFileMock.mockRejectedValueOnce(new Error("EACCES: permission denied"))
    const nounsOnError = await collectStage6ProperNouns("/tmp/broken", baseContextPack, ["显式专名"])
    expect(nounsOnError).toEqual(["显式专名"])

    const unclosedLockRes = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent: content,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps: makeDeps("林远攥紧了手里的青铜钥匙，⟦LOCK99 缓缓推开石门。"),
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(unclosedLockRes.rolledBack).toBe(true)
    expect(unclosedLockRes.rolledBackReason).toContain("residual_unclosed_lock_token")

    const invisibleRes = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent: content,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps: makeDeps("林远攥紧了手里的青铜钥匙，\u200B缓缓推开石门。"),
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(invisibleRes.rolledBack).toBe(true)
    expect(invisibleRes.rolledBackReason).toContain("invisible_bypass_chars")

    const emptyRes = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent: content,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps: makeDeps("   \n  "),
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(emptyRes.rolledBack).toBe(true)
    expect(emptyRes.rolledBackReason).toContain("empty_cleaned_text")
  })

  it("attaches overcorrectionDelta on healthy polish and auto-rolls back destructive over-smoothing polish", async () => {
    const content =
      "林远攥紧手里的青铜钥匙，沿着湿冷的石阶一步步走近密室铁门，只听见远处风声掠过檐角，带起一阵细微的尘土气息。"

    // 1) 健康去 AI 味局部润色：overcorrectionDelta 挂载且 regressed=false，正常放行
    const healthyPlan = JSON.stringify([
      {
        original_text: "沿着湿冷的石阶一步步走近密室铁门",
        replacement_text: "踩着湿冷石阶稳步逼近密室铁门",
        note: "动词更紧凑",
      },
    ])
    const healthyRes = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent: content,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps: makeDeps(healthyPlan),
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(healthyRes.rolledBack).toBe(false)
    expect(healthyRes.mode).toBe("span_edits")
    expect(healthyRes.overcorrectionDelta).toBeDefined()
    expect(healthyRes.overcorrectionDelta?.regressed).toBe(false)
    expect(healthyRes.overcorrectionDelta?.penaltyDelta).toBe(0)

    // 2) 矫枉过正润色（将长叙事打碎为连续 5 句超短碎句）触发自动回滚与 thinking 提示
    const thinkingNotices: string[] = []
    const fragmentedPlan = JSON.stringify([
      {
        original_text: "沿着湿冷的石阶一步步走近密室铁门，只听见远处风声掠过檐角，带起一阵细微的尘土气息。",
        replacement_text: "他停步。石阶冷。铁门闭。风掠檐角。尘土起。",
        note: "过度拆碎",
      },
    ])
    const fragmentedRes = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent: content,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: { onThinking: (msg) => thinkingNotices.push(msg) },
      deps: makeDeps(fragmentedPlan),
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(fragmentedRes.rolledBack).toBe(true)
    expect(fragmentedRes.mode).toBe("rolled_back_p0")
    expect(fragmentedRes.content).toBe(content)
    expect(fragmentedRes.appliedEditsCount).toBe(0)
    expect(fragmentedRes.rolledBackReason).toContain("overcorrection_degradation:")
    expect(fragmentedRes.overcorrectionDelta?.regressed).toBe(true)
    expect(fragmentedRes.overcorrectionDelta?.penaltyDelta).toBeGreaterThanOrEqual(0.45)
    expect(fragmentedRes.editReceipt?.edits[0]?.status).toBe("rejected")
    expect(thinkingNotices.join("\n")).toContain("反矫枉过正门控触发并自动回滚")

    // 3) 纯文本兼容轨追加说教金句收尾同样触发反矫枉过正回滚
    const moralizingText =
      "林远攥紧手里的青铜钥匙，沿着湿冷的石阶一步步走近密室铁门。这或许就是成长的宿命。"
    const plainNotices: string[] = []
    const moralizingRes = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent: content,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: { onThinking: (msg) => plainNotices.push(msg) },
      deps: makeDeps(moralizingText),
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(moralizingRes.rolledBack).toBe(true)
    expect(moralizingRes.mode).toBe("rolled_back_p0")
    expect(moralizingRes.content).toBe(content)
    expect(moralizingRes.rolledBackReason).toContain("overcorrection_degradation:")
    expect(moralizingRes.overcorrectionDelta?.regressed).toBe(true)
    expect(plainNotices.join("\n")).toContain("反矫枉过正门控触发并自动回滚")
  })

  it("AI-P1-2: warn->high 升级与 3.0 满上限后新增 high 命中触发回滚；既有 high + 微小 warn (<0.45) 不误回滚", async () => {
    // 1) warn -> high 升级（4 碎句升级为 7 碎句）→ addedHighHitsCount=1 触发回滚
    const warnContent =
      "林远停住脚步。风声起。灯影晃。门轴响。随后他沿着潮湿的青石阶梯缓步走入空荡荡的密室大厅。"
    const escalatePlan = JSON.stringify([
      {
        original_text: "门轴响。随后他沿着潮湿的青石阶梯缓步走入空荡荡的密室大厅。",
        replacement_text: "门轴响。夜色沉。寒意生。他站住。随后他缓步走入密室大厅。",
        note: "过度切碎升级为high",
      },
    ])
    const escalateRes = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent: warnContent,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps: makeDeps(escalatePlan),
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(escalateRes.rolledBack).toBe(true)
    expect(escalateRes.content).toBe(warnContent)
    expect(escalateRes.overcorrectionDelta?.addedHighHitsCount).toBe(1)
    expect(escalateRes.rolledBackReason).toContain("addedHigh=1")

    // 2) 满 3.0 惩罚上限（4 个 high = raw 3.20）后新增第 5 个 high (raw 4.00) → penaltyDelta=0 但 rawPenaltyDelta=0.80 触发回滚
    const cappedContent = [
      "林远抬头。风声紧。雨点落。屋檐湿。青石滑。油灯暗。",
      "门闩响。锁芯冷。阴影动。灰尘落。木阶颤。夜风吹。",
      "刀鞘震。手心凉。脚步近。心跳急。呼吸沉。视线定。",
      "茶杯倾。茶水冷。窗纸破。冷雾进。灯芯晃。黑影现。",
      "随后他沿着湿冷的青石阶梯缓步走进长廊深处。",
    ].join("\n")
    const cappedPlan = JSON.stringify([
      {
        original_text: "随后他沿着湿冷的青石阶梯缓步走进长廊深处。",
        replacement_text: "石阶冷。长廊暗。寒风吹。脚步停。黑影动。呼吸沉。随后他缓步走进长廊深处。",
        note: "满上限后新增high",
      },
    ])
    const cappedRes = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent: cappedContent,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps: makeDeps(cappedPlan),
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(cappedRes.rolledBack).toBe(true)
    expect(cappedRes.content).toBe(cappedContent)
    expect(cappedRes.overcorrectionDelta?.penaltyDelta).toBe(0)
    expect(cappedRes.overcorrectionDelta?.rawPenaltyDelta).toBe(0.8)
    expect(cappedRes.overcorrectionDelta?.addedHighHitsCount).toBe(1)

    // 3) 润色前已有 2 high (1.60)，润色后保留 1 high + 降级 1 warn + 轻增 1 warn (1.70, rawPenaltyDelta=0.10 < 0.45, addedHighHitsCount=0) → 不误回滚
    const preHighContent = [
      "林远抬头。风声紧。雨点落。屋檐湿。青石滑。油灯暗。",
      "门闩响。锁芯冷。阴影动。灰尘落。木阶颤。夜风吹。",
      "随后他提着油灯沿着青石长廊缓步走进密室，检查木箱表面留下的细密划痕。",
    ].join("\n")
    const minorEditPlan = JSON.stringify([
      {
        original_text: "木阶颤。夜风吹。",
        replacement_text: "随后木阶在夜风里微微发颤，带来潮湿的铁锈气息。",
        note: "缓和第2段碎句",
      },
      {
        original_text: "随后他提着油灯沿着青石长廊缓步走进密室，检查木箱表面留下的细密划痕。",
        replacement_text: "油灯晃。长廊暗。密室静。木箱旧。随后他俯下身仔细检查木箱表面留下的细密划痕。",
        note: "轻微节奏调整",
      },
    ])
    const minorRes = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent: preHighContent,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps: makeDeps(minorEditPlan),
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(minorRes.rolledBack).toBe(false)
    expect(minorRes.mode).toBe("span_edits")
    expect(minorRes.overcorrectionDelta?.addedHighHitsCount).toBe(0)
    expect(minorRes.overcorrectionDelta?.rawPenaltyDelta).toBe(0.1)
  })

  it("Issue #194.5c: 正常代词去重（专名轻微降频且无篡改）不触发整章回滚，但专名完全消失或篡改仍阻断", async () => {
    mockStoreFile("prompt-overrides.json", {
      version: 1,
      updatedAt: "2026-12-01T00:00:00.000Z",
      overrides: {
        deepChapterFinalPolish: {
          template: "【自定义覆写】\n{{chapterTargetLine}}\n正文={{currentContent}}",
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
      },
    })

    const currentContent = "林远推开院门，林远拾起青铜钥匙，林远转身看向巷口。"
    // 1) 正常代词去重（林远 3->1，其余两处改用“他”，无篡改且仍保留林远与青铜钥匙）→ 不应整章回滚
    const pronounDedup = "林远推开院门，他拾起青铜钥匙，又转身看向巷口。"
    const dedupRes = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps: makeDeps(pronounDedup),
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(dedupRes.rolledBack).toBe(false)
    expect(dedupRes.mode).toBe("plain_text_compat")
    expect(dedupRes.content).toBe(pronounDedup)
    expect(dedupRes.properNounCheck.invariant).toBe(false)
    expect(dedupRes.properNounCheck.altered).toEqual([])

    // 2) 已知专名完全消失（林远 3->0）→ 仍属于严重专名破坏，必须 P0 回滚
    const vanished = "他推开院门，拾起青铜钥匙，转身看向巷口。"
    const vanishedRes = await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps: makeDeps(vanished),
      lengthSpec: resolveChapterLengthSpec(),
    })
    expect(vanishedRes.rolledBack).toBe(true)
    expect(vanishedRes.rolledBackReason).toContain("proper_noun_violation")
    expect(vanishedRes.content).toBe(currentContent)
  })

  it("#171.3a: 将仿写文风保护片段与结构节奏提示透传进入 Stage 6 精修提示词，防止去 AI 味洗白文风", async () => {
    const captured: ChatMessage[][] = []
    const currentContent = "林远收起青铜钥匙，沿着青石台阶走向檐下。"
    const deps = makeDeps("[]", captured)

    await executeStage6SpanPolish({
      writingConfig: llmConfig,
      outlinePrompt: baseContextPack.outline,
      contextPrompt: "上下文包内容",
      taskBrief: "任务书",
      currentContent,
      input: makeInput(),
      contextPack: baseContextPack,
      callbacks: {},
      deps,
      lengthSpec: resolveChapterLengthSpec(),
      writingStyleContext: "冷峻短句、少用感叹号、动作替代心理直白",
      structureProfile: "前抑后扬，章末冷钩子收束",
    })

    const sentPrompt = messagesPromptText(captured[0] ?? [])
    expect(sentPrompt).toContain("目标文风保护（只读·禁止洗白）")
    expect(sentPrompt).toContain("冷峻短句、少用感叹号、动作替代心理直白")
    expect(sentPrompt).toContain("结构节奏保护（只读）")
    expect(sentPrompt).toContain("前抑后扬，章末冷钩子收束")
  })
})
