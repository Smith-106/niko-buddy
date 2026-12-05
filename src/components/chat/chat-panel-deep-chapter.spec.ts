/**
 * runDeepChapterSend — 深度章节生成分支直接契约（chat-panel 拆分 T5）。
 * mock novel 模块与深度流式渲染，覆盖：成功、checkpoint 失败、pause/abort、review-required。
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { DeepChapterGenerationCallbacks } from "@/lib/novel/chapter"
import type { LlmConfig, NovelConfig } from "@/stores/wiki-store"
import { readManagedDeepChapterDraftMessage } from "./chat-message-content"
import { runDeepChapterSend, type ChatDeepChapterContext } from "./chat-panel-deep-chapter"
import { deepGenResult, EMPTY_DECISION_GATES } from "@/test-helpers/chat-panel/chat-panel-test-fixtures"

const mocks = vi.hoisted(() => ({
  loadNovelSessionStatus: vi.fn(),
  resolveInterruptedSessionResumeCheckpoint: vi.fn(),
  startDeepChapterSession: vi.fn(),
  persistDeepChapterCheckpoint: vi.fn(),
  blockDeepChapterSession: vi.fn(),
  pauseDeepChapterSession: vi.fn(),
  completeDeepChapterSession: vi.fn(),
  runDeepChapterGeneration: vi.fn(),
  runDeepChapterGenerationConsensus: vi.fn(),
  buildStageJournalRuntime: vi.fn(),
  novelSessionStatusPath: vi.fn((pp: string) => `${pp}/.novel/status.json`),
  createNovelSessionId: vi.fn(() => "mock-sess-id"),
  loadWorkflowConfig: vi.fn(async () => null),
  resolveEffectiveWorkflowNovelConfig: vi.fn((cfg: NovelConfig) => cfg),
}))

vi.mock("@/lib/novel", () => ({
  loadNovelSessionStatus: mocks.loadNovelSessionStatus,
  resolveInterruptedSessionResumeCheckpoint: mocks.resolveInterruptedSessionResumeCheckpoint,
  startDeepChapterSession: mocks.startDeepChapterSession,
  persistDeepChapterCheckpoint: mocks.persistDeepChapterCheckpoint,
  blockDeepChapterSession: mocks.blockDeepChapterSession,
  pauseDeepChapterSession: mocks.pauseDeepChapterSession,
  completeDeepChapterSession: mocks.completeDeepChapterSession,
  buildStageJournalRuntime: mocks.buildStageJournalRuntime,
  novelSessionStatusPath: mocks.novelSessionStatusPath,
  createNovelSessionId: mocks.createNovelSessionId,
  loadWorkflowConfig: mocks.loadWorkflowConfig,
  resolveEffectiveWorkflowNovelConfig: mocks.resolveEffectiveWorkflowNovelConfig,
}))

vi.mock("@/lib/novel/deep-chapter-generation", () => ({
  runDeepChapterGeneration: mocks.runDeepChapterGeneration,
}))

vi.mock("@/lib/novel/consensus-writing", () => ({
  runDeepChapterGenerationConsensus: mocks.runDeepChapterGenerationConsensus,
}))

vi.mock("@/lib/novel/residual-campaign", () => ({
  resolveResidualCampaignFields: vi.fn(() => null),
}))

const LLM_CONFIG: LlmConfig = {
  provider: "custom",
  model: "deepseek-v3",
  customEndpoint: "https://api.deepseek.com",
  ollamaUrl: "",
  maxContextSize: 120000,
  apiKey: "key",
  apiMode: "chat_completions",
}

const NOVEL_CONFIG = {
  consensusEnabled: false,
  consensusWritingModels: [],
  stageJournalEnabled: false,
  journalTtlMs: 3600_000,
  genre: "都市",
  chapterTargetChars: 3000,
} as unknown as NovelConfig

function makeCtx(overrides: Partial<ChatDeepChapterContext> = {}): {
  ctx: ChatDeepChapterContext
  finalizeStream: ReturnType<typeof vi.fn>
  setStreamingContent: ReturnType<typeof vi.fn>
  setPlanningPlan: ReturnType<typeof vi.fn>
  abortControllersRef: { current: Record<string, AbortController> }
  activeStreamSessionsRef: { current: Record<string, number> }
  novelManagedStopRef: { current: Record<string, boolean> }
} {
  const finalizeStream = vi.fn()
  const setStreamingContent = vi.fn()
  const setPlanningPlan = vi.fn()
  const abortControllersRef = { current: {} as Record<string, AbortController> }
  const activeStreamSessionsRef = { current: { "conv-deep": 9 } as Record<string, number> }
  const novelManagedStopRef = { current: {} as Record<string, boolean> }
  const ctx: ChatDeepChapterContext = {
    text: "写第5章",
    capturedConvId: "conv-deep",
    sessionId: 9,
    pp: "D:/novel",
    effectiveTaskRoute: { chapterNumber: 5, intent: "write_chapter" },
    effectiveChatLlmConfig: LLM_CONFIG,
    goldenThreeChapter: undefined,
    dismantlingDirective: "",
    novelConfig: NOVEL_CONFIG,
    planningPlan: { chapterNumber: 5, scenes: [] } as never,
    setPlanningPlan,
    setStreamingContent,
    finalizeStream,
    abortControllersRef,
    activeStreamSessionsRef,
    streamSessionGuardRef: {
      current: {
        start: vi.fn(),
        isActive: () => true,
        runIfActive: (_c, _s, cb) => cb(),
        finish: (_c, _s, cb) => cb(),
        stop: (_c, _s, cb) => cb(),
      },
    },
    novelManagedStopRef,
    ...overrides,
  }
  return { ctx, finalizeStream, setStreamingContent, setPlanningPlan, abortControllersRef, activeStreamSessionsRef, novelManagedStopRef }
}

describe("runDeepChapterSend", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.loadNovelSessionStatus.mockRejectedValue(new Error("no status"))
    mocks.startDeepChapterSession.mockResolvedValue({
      session_id: "sess-1",
      status: "in_progress",
      active_step_index: 0,
      updated_at: 1000,
    })
    mocks.completeDeepChapterSession.mockResolvedValue({
      status: "completed",
      active_step_index: 3,
      draft: { draft_status: "ready" },
      updated_at: 2000,
    })
    mocks.pauseDeepChapterSession.mockResolvedValue({
      status: "paused",
      active_step_index: 1,
      draft: { draft_status: "pending" },
      updated_at: 1500,
      current_task: {},
    })
    mocks.blockDeepChapterSession.mockResolvedValue({
      status: "blocked",
      active_step_index: 2,
      draft: { draft_status: "pending" },
      updated_at: 1800,
    })
    mocks.buildStageJournalRuntime.mockReturnValue(null)
    mocks.loadWorkflowConfig.mockResolvedValue(null)
    mocks.resolveEffectiveWorkflowNovelConfig.mockImplementation((cfg: NovelConfig) => cfg)
  })

  it("正常完成路径：调用 start → runGeneration → complete，清除 planningPlan 并 finalizeStream", async () => {
    mocks.runDeepChapterGeneration.mockImplementation(async (_params, handlers) => {
      handlers.onFinalContent("第5章完整正文")
      return {
        finalContent: "第5章完整正文",
        reviewResults: [],
        manualReviewRequired: false,
        partial: false,
      }
    })

    const { ctx, finalizeStream, setPlanningPlan, novelManagedStopRef, activeStreamSessionsRef } = makeCtx()
    await runDeepChapterSend(ctx)

    expect(mocks.startDeepChapterSession).toHaveBeenCalledTimes(1)
    expect(mocks.completeDeepChapterSession).toHaveBeenCalledTimes(1)
    expect(setPlanningPlan).toHaveBeenCalledWith(null)
    expect(finalizeStream).toHaveBeenCalledTimes(1)
    const [finalized] = finalizeStream.mock.calls[0]
    expect(finalized).toContain("第5章完整正文")
    expect(novelManagedStopRef.current["conv-deep"]).toBeUndefined()
    expect(activeStreamSessionsRef.current["conv-deep"]).toBeUndefined()
  })

  it("共识候选已流式输出时，ready 消息只保留最终选定的正文与思考块", async () => {
    const finalContent = "# 第5章 最终稿\r\n\r\n选定正文 \r\n"
    mocks.runDeepChapterGenerationConsensus.mockImplementationOnce(async (_input, handlers: DeepChapterGenerationCallbacks) => {
      handlers.onThinking?.("## 共识进度")
      handlers.onFinalContent?.("候选一")
      handlers.onFinalContent?.("候选二")
      return deepGenResult({ finalContent, finalConsistencyReviewed: true })
    })
    const { ctx, finalizeStream } = makeCtx({
      novelConfig: { ...NOVEL_CONFIG, consensusEnabled: true, consensusWritingModels: ["writer-a", "writer-b"] },
    })
    await runDeepChapterSend(ctx)

    expect(mocks.runDeepChapterGeneration).not.toHaveBeenCalled()
    expect(mocks.completeDeepChapterSession).toHaveBeenCalledWith(expect.objectContaining({
      finalContent, decisionGates: EMPTY_DECISION_GATES, finalConsistencyReviewed: true,
    }))
    expect(readManagedDeepChapterDraftMessage(finalizeStream.mock.calls[0][0])).toEqual({
      conversationId: "conv-deep",
      sessionId: "sess-1",
      draftStatus: "ready",
      body: `<think>\n## 共识进度\n</think>\n\n${finalContent}`,
    })
  })

  it("终稿空白时保留已流式输出的正文，不完成为 ready", async () => {
    mocks.runDeepChapterGeneration.mockImplementationOnce(async (_input, handlers: DeepChapterGenerationCallbacks) => {
      handlers.onThinking?.("## 已有进度")
      handlers.onFinalContent?.("已有")
      handlers.onFinalContent?.("正文")
      return deepGenResult({ finalContent: " \r\n\t" })
    })
    const { ctx, finalizeStream } = makeCtx()
    await runDeepChapterSend(ctx)

    expect(mocks.completeDeepChapterSession).not.toHaveBeenCalled()
    expect(mocks.pauseDeepChapterSession).toHaveBeenCalledTimes(1)
    expect(readManagedDeepChapterDraftMessage(finalizeStream.mock.calls[0][0])).toMatchObject({
      draftStatus: "pending",
      body: "<think>\n## 已有进度\n</think>\n\n已有正文",
    })
  })

  it("人工审查分支（manualReviewRequired）：调用 blockDeepChapterSession，draftStatus 为 pending", async () => {
    mocks.runDeepChapterGeneration.mockResolvedValue(deepGenResult({
      manualReviewRequired: true,
      retryCount: 3,
    }))
    const { ctx, finalizeStream } = makeCtx()
    await runDeepChapterSend(ctx)

    expect(mocks.blockDeepChapterSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "sess-1",
        errorMessage: "MANUAL_REVIEW_REQUIRED: retry_count=3",
      }),
    )
    expect(finalizeStream).toHaveBeenCalledTimes(1)
  })

  it("部分内容中断分支（partial）：调用 pauseDeepChapterSession，留存待继续正文", async () => {
    mocks.runDeepChapterGeneration.mockResolvedValue(deepGenResult({
      finalContent: "已有部分正文",
      partial: true,
      manualReviewRequired: false,
    }))
    const { ctx, finalizeStream } = makeCtx()
    await runDeepChapterSend(ctx)

    expect(mocks.pauseDeepChapterSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "sess-1",
        errorMessage: "写到一半的正文已留下，可以用「继续未完成」接着写。",
      }),
    )
    expect(finalizeStream).toHaveBeenCalledTimes(1)
  })

  it("用户中止（已停止生成）：落盘 paused 状态并输出已停止生成", async () => {
    mocks.runDeepChapterGeneration.mockRejectedValue(new Error("已停止生成"))
    const { ctx, finalizeStream, novelManagedStopRef } = makeCtx()
    await runDeepChapterSend(ctx)

    expect(mocks.pauseDeepChapterSession).toHaveBeenCalledTimes(1)
    expect(finalizeStream).toHaveBeenCalledTimes(1)
    const [msg] = finalizeStream.mock.calls[0]
    expect(msg).toContain("已停止生成")
    expect(novelManagedStopRef.current["conv-deep"]).toBeUndefined()
  })

  it("checkpoint 失败：抛出 CHECKPOINT_PERSIST_FAILED 并在 catch 中包含提示", async () => {
    mocks.persistDeepChapterCheckpoint.mockRejectedValue(new Error("disk full"))
    mocks.runDeepChapterGeneration.mockImplementation(async (_params, handlers) => {
      await handlers.onCheckpoint({ stage: "draft", progress: 0.5 })
    })

    const { ctx, finalizeStream } = makeCtx()
    await runDeepChapterSend(ctx)

    expect(finalizeStream).toHaveBeenCalledTimes(1)
    const [msg] = finalizeStream.mock.calls[0]
    expect(msg).toContain("CHECKPOINT_PERSIST_FAILED")
    expect(msg).toContain("进度点没能保存：disk full")
  })

  it("W2-2: manualReviewRequired 与 partial 分支均透传 llmCacheTelemetry", async () => {
    const llmCacheTelemetry = {
      requests: 2,
      hits: 1,
      misses: 1,
      hitRatePct: 50,
      inputTokens: 600,
      cachedInputTokens: 300,
      savedTokens: 300,
      savedInputPct: 50,
      totalRequests: 2,
      outputTokens: 120,
      cacheWriteTokens: 0,
      totalTokens: 720,
      byProvider: {},
      recordedAt: "2026-11-30T00:00:00.000Z",
    }
    mocks.runDeepChapterGeneration.mockResolvedValueOnce(
      deepGenResult({ manualReviewRequired: true, retryCount: 2, llmCacheTelemetry }),
    )
    const first = makeCtx()
    await runDeepChapterSend(first.ctx)
    expect(mocks.blockDeepChapterSession).toHaveBeenCalledWith(
      expect.objectContaining({ llmCacheTelemetry }),
    )

    mocks.runDeepChapterGeneration.mockResolvedValueOnce(
      deepGenResult({ partial: true, manualReviewRequired: false, finalContent: "半章正文", llmCacheTelemetry }),
    )
    const second = makeCtx()
    await runDeepChapterSend(second.ctx)
    expect(mocks.pauseDeepChapterSession).toHaveBeenCalledWith(
      expect.objectContaining({ llmCacheTelemetry }),
    )
  })
})

describe("多模型共识开关（模型组判空）", () => {
  it("consensusEnabled 但模型组全是空白项 → some 判空回落单模型，不加载共识执行器", async () => {
    mocks.runDeepChapterGeneration.mockClear()
    mocks.runDeepChapterGeneration.mockImplementation(async (_params, handlers) => {
      handlers.onFinalContent("第5章正文")
      return {
        finalContent: "第5章正文",
        reviewResults: [],
        manualReviewRequired: false,
        partial: false,
      }
    })
    const { ctx } = makeCtx({
      novelConfig: {
        ...NOVEL_CONFIG,
        consensusEnabled: true,
        consensusWritingModels: ["  ", ""],
      } as unknown as NovelConfig,
    })
    await runDeepChapterSend(ctx)
    expect(mocks.runDeepChapterGeneration).toHaveBeenCalled()
  })

  it("将 dismantlingDirective 经由 dismantlingStructureDirective 透传给深章生成（不占用前情承接槽位）", async () => {
    mocks.runDeepChapterGeneration.mockClear()
    mocks.runDeepChapterGeneration.mockResolvedValueOnce(deepGenResult())
    const { ctx } = makeCtx({ dismantlingDirective: "## 参考拆文结构\n- 结尾留强钩子" })

    await runDeepChapterSend(ctx)

    const calledInput = mocks.runDeepChapterGeneration.mock.calls[0]?.[0] as {
      dismantlingStructureDirective?: string
      dismantlingReferenceDirective?: string
    }
    expect(calledInput).toMatchObject({
      dismantlingStructureDirective: "## 参考拆文结构\n- 结尾留强钩子",
    })
    expect(calledInput.dismantlingReferenceDirective).toBeUndefined()
  })

  it("应用 workflowConfig 覆写到 deep-chapter，并在 loadWorkflowConfig 失败时 fail-open", async () => {
    const overriddenConfig = {
      ...NOVEL_CONFIG,
      literaryPolishAfterGate: true,
    } as unknown as NovelConfig
    mocks.loadWorkflowConfig.mockResolvedValueOnce({ version: 1 } as never)
    mocks.resolveEffectiveWorkflowNovelConfig.mockReturnValueOnce(overriddenConfig)
    mocks.runDeepChapterGeneration.mockClear()
    mocks.runDeepChapterGeneration.mockResolvedValueOnce(deepGenResult())

    const first = makeCtx()
    await runDeepChapterSend(first.ctx)
    expect(mocks.loadWorkflowConfig).toHaveBeenCalledWith("D:/novel")
    expect(mocks.runDeepChapterGeneration.mock.calls[0]?.[0]).toMatchObject({
      novelConfig: overriddenConfig,
    })

    mocks.loadWorkflowConfig.mockRejectedValueOnce(new Error("workflow boom"))
    mocks.resolveEffectiveWorkflowNovelConfig.mockImplementation((cfg: NovelConfig) => cfg)
    mocks.runDeepChapterGeneration.mockClear()
    mocks.runDeepChapterGeneration.mockResolvedValueOnce(deepGenResult())
    const second = makeCtx()
    await runDeepChapterSend(second.ctx)
    expect(mocks.resolveEffectiveWorkflowNovelConfig).toHaveBeenLastCalledWith(NOVEL_CONFIG, null)
    expect(mocks.runDeepChapterGeneration).toHaveBeenCalledTimes(1)
  })
})
