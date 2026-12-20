/**
 * runContinueUnfinished — 「继续未完成」分支直接契约（chat-panel 拆分 T7）。
 *
 * mock novel 桶 / resume helper / llm-client，聚焦：
 * - 流式进行中早退（不 addMessage、不 streamChat）
 * - 深度续写 manualReviewRequired → blockDeepChapterSession + pending marker
 * - 深度续写 partial → pauseDeepChapterSession（留待继续正文）
 * - 无项目回退路径：addMessage("user", "继续未完成") + streamChat + finalizeStream
 * - catch 路径：finalizeStream 输出「出错：继续未完成失败」并清理 ref
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { readManagedDeepChapterDraftMessage } from "./chat-message-content"
import { createStreamSessionGuard, type StreamSessionGuard } from "./stream-session"
import { runContinueUnfinished, type ChatContinueUnfinishedContext } from "./chat-panel-continue-unfinished"
import { deepGenResult, EMPTY_DECISION_GATES } from "@/test-helpers/chat-panel/chat-panel-test-fixtures"
import type { DeepChapterGenerationCallbacks } from "@/lib/novel/chapter"
import type { DisplayMessage, MessageReference } from "@/stores/chat-store"
import type { LlmConfig, NovelConfig } from "@/stores/wiki-store"
import type { WikiProject } from "@/types/wiki"

const mocks = vi.hoisted(() => ({
  // @/lib/novel 桶
  loadNovelSessionStatus: vi.fn(),
  routeTask: vi.fn(),
  detectGoldenThreeChapterRequest: vi.fn(),
  buildGoldenThreeChapterDirective: vi.fn(),
  buildQmQuaiSystemPrompt: vi.fn(),
  buildTaskDirective: vi.fn(),
  resolveNovelModel: vi.fn(),
  buildStageJournalRuntime: vi.fn(),
  novelSessionStatusPath: vi.fn(),
  startDeepChapterSession: vi.fn(),
  persistDeepChapterCheckpoint: vi.fn(),
  completeDeepChapterSession: vi.fn(),
  blockDeepChapterSession: vi.fn(),
  pauseDeepChapterSession: vi.fn(),
  createNovelSessionId: vi.fn(),
  loadWorkflowConfig: vi.fn(async () => null),
  resolveEffectiveWorkflowNovelConfig: vi.fn((cfg: NovelConfig) => cfg),
  // @/lib/chat/resume
  appendContinueUnfinishedDeepChapterContext: vi.fn(),
  buildInterruptedResumeContextPayload: vi.fn(),
  buildContinueUnfinishedDeepChapterPrompt: vi.fn(),
  extractContinueUnfinishedDeepChapterContext: vi.fn(),
  stripContinueUnfinishedDeepChapterContext: vi.fn(),
  // @/lib/novel/deep-chapter-generation（动态 import）
  runDeepChapterGeneration: vi.fn(),
  // @/lib/novel/residual-campaign（动态 import）
  resolveResidualCampaignFields: vi.fn(),
  // @/lib/llm-client（回退路径）
  streamChat: vi.fn(),
  streamChatWithFailover: vi.fn(),
  // stores
  chatState: {
    activeConversationId: "conv-1",
    messages: [] as DisplayMessage[],
    setActiveConversation: vi.fn(),
  },
  wikiNovelConfig: {
    consensusEnabled: false,
    consensusWritingModels: [],
    stageJournalEnabled: false,
    journalTtlMs: 3600_000,
    genre: "都市",
    contextTokenBudget: 0,
    hardInjectEnabled: false,
    residualCampaignEnabled: false,
  } as unknown as NovelConfig,
}))

const widgetMocks = vi.hoisted(() => ({
  loadEnabledDismantlingDirective: vi.fn(async () => ""),
  findPreviousUserRequest: vi.fn(() => undefined as string | undefined),
}))

vi.mock("./chat-panel-widgets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat-panel-widgets")>()
  return {
    ...actual,
    loadEnabledDismantlingDirective: widgetMocks.loadEnabledDismantlingDirective,
    findPreviousUserRequest: widgetMocks.findPreviousUserRequest,
  }
})

vi.mock("@/lib/novel/control-plane", () => ({
  loadNovelSessionStatus: mocks.loadNovelSessionStatus,
  novelSessionStatusPath: mocks.novelSessionStatusPath,
  startDeepChapterSession: mocks.startDeepChapterSession,
  persistDeepChapterCheckpoint: mocks.persistDeepChapterCheckpoint,
  completeDeepChapterSession: mocks.completeDeepChapterSession,
  blockDeepChapterSession: mocks.blockDeepChapterSession,
  pauseDeepChapterSession: mocks.pauseDeepChapterSession,
  createNovelSessionId: mocks.createNovelSessionId,
}))
vi.mock("@/lib/novel/canon", () => ({
  detectGoldenThreeChapterRequest: mocks.detectGoldenThreeChapterRequest,
  buildGoldenThreeChapterDirective: mocks.buildGoldenThreeChapterDirective,
}))
vi.mock("@/lib/novel/de-ai", () => ({
  buildQmQuaiSystemPrompt: mocks.buildQmQuaiSystemPrompt,
}))
vi.mock("@/lib/novel/tools", () => ({
  resolveNovelModel: mocks.resolveNovelModel,
}))
vi.mock("@/lib/novel/character", () => ({
  DISMANTLING_DIRECTIVE_MAX_CHARS: 2400,
  buildEnabledDismantlingDirective: vi.fn(() => ""),
  loadDismantlingLibrary: vi.fn(async () => ({
    version: 1,
    projects: [],
    selectedProjectId: null,
  })),
}))

vi.mock("@/lib/chat/resume", () => ({
  appendContinueUnfinishedDeepChapterContext: mocks.appendContinueUnfinishedDeepChapterContext,
  buildInterruptedResumeContextPayload: mocks.buildInterruptedResumeContextPayload,
  buildContinueUnfinishedDeepChapterPrompt: mocks.buildContinueUnfinishedDeepChapterPrompt,
  extractContinueUnfinishedDeepChapterContext: mocks.extractContinueUnfinishedDeepChapterContext,
  stripContinueUnfinishedDeepChapterContext: mocks.stripContinueUnfinishedDeepChapterContext,
}))

vi.mock("@/lib/novel/chapter", () => ({
  runDeepChapterGeneration: mocks.runDeepChapterGeneration,
}))

vi.mock("@/lib/novel/pipeline", () => ({
  resolveResidualCampaignFields: mocks.resolveResidualCampaignFields,
  routeTask: mocks.routeTask,
  buildTaskDirective: mocks.buildTaskDirective,
  buildStageJournalRuntime: mocks.buildStageJournalRuntime,
  loadWorkflowConfig: mocks.loadWorkflowConfig,
  resolveEffectiveWorkflowNovelConfig: mocks.resolveEffectiveWorkflowNovelConfig,
}))

vi.mock("@/lib/llm-client", () => ({
  streamChat: mocks.streamChat,
  streamChatWithFailover: mocks.streamChatWithFailover,
}))

vi.mock("@/stores/chat-store", () => ({
  useChatStore: { getState: () => mocks.chatState },
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: { getState: () => ({ novelConfig: mocks.wikiNovelConfig }) },
}))

const PROJECT: WikiProject = { id: "p1", name: "Book", path: "/p" }

const LLM_CONFIG: LlmConfig = {
  provider: "custom",
  model: "deepseek-v3",
  customEndpoint: "https://api.deepseek.com",
  ollamaUrl: "",
  maxContextSize: 120000,
  apiKey: "key",
  apiMode: "chat_completions",
}

const ASSISTANT_MESSAGE: DisplayMessage = {
  id: "a1",
  role: "assistant",
  content: "<!-- 续写占位 -->",
  timestamp: 1,
  conversationId: "conv-1",
}

interface Harness {
  ctx: ChatContinueUnfinishedContext
  addMessage: ReturnType<typeof vi.fn>
  startStreaming: ReturnType<typeof vi.fn>
  setStreamingContent: ReturnType<typeof vi.fn>
  finalizeStream: ReturnType<typeof vi.fn>
  setActiveConversation: ReturnType<typeof vi.fn>
  setReplayContextPack: ReturnType<typeof vi.fn>
  createConversation: ReturnType<typeof vi.fn>
  abortControllersRef: { current: Record<string, AbortController> }
  activeStreamSessionsRef: { current: Record<string, number> }
  novelManagedStopRef: { current: Record<string, boolean> }
  streamSessionGuardRef: { current: StreamSessionGuard }
}

function makeHarness(overrides: Partial<ChatContinueUnfinishedContext> = {}): Harness {
  const addMessage = vi.fn()
  const startStreaming = vi.fn()
  const setStreamingContent = vi.fn()
  const finalizeStream = vi.fn()
  const setReplayContextPack = vi.fn()
  const createConversation = vi.fn(() => "conv-1")
  const abortControllersRef = { current: {} as Record<string, AbortController> }
  const activeStreamSessionsRef = { current: {} as Record<string, number> }
  const novelManagedStopRef = { current: {} as Record<string, boolean> }
  const streamSessionGuardRef = { current: createStreamSessionGuard() }
  const ctx: ChatContinueUnfinishedContext = {
    assistantMessage: ASSISTANT_MESSAGE,
    isStreaming: false,
    createConversation,
    addMessage,
    startStreaming,
    setStreamingContent,
    finalizeStream,
    project: null,
    setReplayContextPack,
    effectiveChatLlmConfig: LLM_CONFIG,
    streamSessionGuardRef,
    activeStreamSessionsRef,
    abortControllersRef,
    novelManagedStopRef,
    ...overrides,
  }
  return {
    ctx,
    addMessage,
    startStreaming,
    setStreamingContent,
    finalizeStream,
    setActiveConversation: mocks.chatState.setActiveConversation,
    setReplayContextPack,
    createConversation,
    abortControllersRef,
    activeStreamSessionsRef,
    novelManagedStopRef,
    streamSessionGuardRef,
  }
}

function mockDeepSessionState(): void {
  mocks.startDeepChapterSession.mockResolvedValue({
    session_id: "sess-1",
    status: "in_progress",
    active_step_index: 0,
    updated_at: 1000,
  })
  mocks.blockDeepChapterSession.mockResolvedValue({
    status: "blocked",
    active_step_index: 2,
    draft: { draft_status: "pending" },
    updated_at: 1800,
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
}

/** 让本次续写进入深度分支：项目 + 原始请求 + 恢复 checkpoint 三者齐备。 */
function enableDeepResume(originalRequest: string): void {
  mocks.loadNovelSessionStatus.mockResolvedValue(null)
  mocks.buildInterruptedResumeContextPayload.mockReturnValue(null)
  mocks.extractContinueUnfinishedDeepChapterContext.mockReturnValue({
    originalRequest,
    checkpoint: { version: 1, originalRequest, chapterNumber: 2, stage: "after_draft" },
    resumeContext: "已有上下文",
    rootResumeContext: "根上下文",
  })
  mocks.buildContinueUnfinishedDeepChapterPrompt.mockReturnValue("RESUME-PROMPT")
  mocks.stripContinueUnfinishedDeepChapterContext.mockImplementation((content: string) => content)
  mocks.routeTask.mockReturnValue({ intent: "write_chapter", confidence: 1, chapterNumber: 3, extractedParams: {} })
  mocks.detectGoldenThreeChapterRequest.mockReturnValue(null)
  mocks.buildGoldenThreeChapterDirective.mockReturnValue("")
  mocks.buildTaskDirective.mockReturnValue("")
  mocks.buildQmQuaiSystemPrompt.mockReturnValue("QM-QUAI")
  mocks.novelSessionStatusPath.mockReturnValue("/p/.novel/status.json")
  mocks.buildStageJournalRuntime.mockReturnValue(null)
  mocks.resolveResidualCampaignFields.mockReturnValue(null)
  mocks.resolveNovelModel.mockReturnValue(LLM_CONFIG)
  mocks.loadWorkflowConfig.mockResolvedValue(null)
  mocks.resolveEffectiveWorkflowNovelConfig.mockImplementation((cfg: NovelConfig) => cfg)
  mockDeepSessionState()
}

describe("runContinueUnfinished", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.chatState.activeConversationId = "conv-1"
    mocks.chatState.messages = [
      { id: "u1", role: "user", content: "原始章节需求", timestamp: 0, conversationId: "conv-1" },
      ASSISTANT_MESSAGE,
    ]
    mocks.chatState.setActiveConversation.mockClear()
    mocks.appendContinueUnfinishedDeepChapterContext.mockImplementation((content: string) => `CTX(${content})`)
  })

  it("流式进行中 → 早退：不 addMessage、不 streamChat、不起会话", async () => {
    const h = makeHarness({ isStreaming: true })

    await runContinueUnfinished(h.ctx)

    expect(h.addMessage).not.toHaveBeenCalled()
    expect(h.startStreaming).not.toHaveBeenCalled()
    expect(mocks.streamChat).not.toHaveBeenCalled()
    expect(mocks.startDeepChapterSession).not.toHaveBeenCalled()
    expect(h.finalizeStream).not.toHaveBeenCalled()
  })

  it("深度续写 manualReviewRequired → blockDeepChapterSession 且落盘 pending marker", async () => {
    enableDeepResume("原始章节需求")
    mocks.runDeepChapterGeneration.mockResolvedValue(deepGenResult({ manualReviewRequired: true, retryCount: 2 }))
    const h = makeHarness({ project: PROJECT })

    await runContinueUnfinished(h.ctx)

    expect(h.addMessage).toHaveBeenCalledWith("user", "继续未完成")
    expect(h.startStreaming).toHaveBeenCalledWith("conv-1")
    expect(mocks.startDeepChapterSession).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: "/p",
        conversationId: "conv-1",
        resumeCheckpoint: expect.objectContaining({ chapterNumber: 2, stage: "after_draft" }),
      }),
    )
    expect(mocks.blockDeepChapterSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "sess-1", errorMessage: "MANUAL_REVIEW_REQUIRED: retry_count=2" }),
    )
    expect(mocks.pauseDeepChapterSession).not.toHaveBeenCalled()
    expect(h.finalizeStream).toHaveBeenCalledTimes(1)
    expect(decodeURIComponent(h.finalizeStream.mock.calls[0]![0] as string)).toContain('"draftStatus":"pending"')
    expect(h.novelManagedStopRef.current["conv-1"]).toBeUndefined()
    expect(h.activeStreamSessionsRef.current["conv-1"]).toBeUndefined()
    expect(h.abortControllersRef.current["conv-1"]).toBeUndefined()
  })

  it("深度续写完成后，存档和消息使用同一终稿，并保留完成门控", async () => {
    enableDeepResume("原始章节需求")
    const finalContent = "# 第2章 最终稿\r\n\r\n正文  \r\n"
    mocks.runDeepChapterGeneration.mockImplementationOnce(async (_input, handlers: DeepChapterGenerationCallbacks) => {
      handlers.onFinalContent?.("先前候选")
      return deepGenResult({ finalContent, finalConsistencyReviewed: true })
    })
    const h = makeHarness({ project: PROJECT })
    await runContinueUnfinished(h.ctx)

    expect(mocks.completeDeepChapterSession).toHaveBeenCalledWith(expect.objectContaining({
      finalContent, decisionGates: EMPTY_DECISION_GATES, finalConsistencyReviewed: true,
    }))
    const renderedDraft = readManagedDeepChapterDraftMessage(h.finalizeStream.mock.calls[0][0])
    expect(renderedDraft).toMatchObject({ sessionId: "sess-1", draftStatus: "ready" })
    expect(renderedDraft?.body).toBe(h.setStreamingContent.mock.lastCall?.[0].replace(/先前候选$/, finalContent))
  })

  it("深度续写返回空白终稿时保留累积流，并且只保留 pending 状态", async () => {
    enableDeepResume("原始章节需求")
    mocks.runDeepChapterGeneration.mockImplementationOnce(async (_input, handlers: DeepChapterGenerationCallbacks) => {
      handlers.onFinalContent?.("保留的")
      handlers.onFinalContent?.("流式正文")
      return deepGenResult({ finalContent: " \r\n\t" })
    })
    const h = makeHarness({ project: PROJECT })
    await runContinueUnfinished(h.ctx)

    expect(mocks.completeDeepChapterSession).not.toHaveBeenCalled()
    expect(mocks.pauseDeepChapterSession).toHaveBeenCalledTimes(1)
    expect(readManagedDeepChapterDraftMessage(h.finalizeStream.mock.calls[0][0])).toMatchObject({
      sessionId: "sess-1",
      draftStatus: "pending",
      body: h.setStreamingContent.mock.lastCall?.[0],
    })
  })

  it("深度续写 partial → pauseDeepChapterSession 留存待继续正文", async () => {
    enableDeepResume("原始章节需求")
    mocks.runDeepChapterGeneration.mockResolvedValue({ partial: true, manualReviewRequired: false, finalContent: "半章正文" })
    const h = makeHarness({ project: PROJECT })

    await runContinueUnfinished(h.ctx)

    expect(mocks.pauseDeepChapterSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "sess-1",
        errorMessage: "写到一半的正文已留下，可以再次用「继续未完成」接着写。",
      }),
    )
    expect(mocks.blockDeepChapterSession).not.toHaveBeenCalled()
    expect(h.finalizeStream).toHaveBeenCalledTimes(1)
    expect(decodeURIComponent(h.finalizeStream.mock.calls[0]![0] as string)).toContain('"draftStatus":"pending"')
  })

  it("W2-2: 深度续写 manualReviewRequired 与 partial 分支均透传 llmCacheTelemetry", async () => {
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
    enableDeepResume("原始章节需求")
    mocks.runDeepChapterGeneration.mockResolvedValueOnce(
      deepGenResult({ manualReviewRequired: true, retryCount: 2, llmCacheTelemetry }),
    )
    const h1 = makeHarness({ project: PROJECT })
    await runContinueUnfinished(h1.ctx)
    expect(mocks.blockDeepChapterSession).toHaveBeenCalledWith(
      expect.objectContaining({ llmCacheTelemetry }),
    )

    enableDeepResume("原始章节需求")
    mocks.runDeepChapterGeneration.mockResolvedValueOnce({
      partial: true,
      manualReviewRequired: false,
      finalContent: "半章正文",
      llmCacheTelemetry,
    })
    const h2 = makeHarness({ project: PROJECT })
    await runContinueUnfinished(h2.ctx)
    expect(mocks.pauseDeepChapterSession).toHaveBeenCalledWith(
      expect.objectContaining({ llmCacheTelemetry }),
    )
  })

  it("无项目回退：addMessage(user, 继续未完成) → streamChat → finalizeStream 收尾", async () => {
    mocks.buildInterruptedResumeContextPayload.mockReturnValue(null)
    mocks.extractContinueUnfinishedDeepChapterContext.mockReturnValue(null)
    mocks.buildContinueUnfinishedDeepChapterPrompt.mockReturnValue("RESUME-PROMPT")
    mocks.stripContinueUnfinishedDeepChapterContext.mockImplementation((content: string) => content)
    mocks.routeTask.mockReturnValue(null)
    mocks.detectGoldenThreeChapterRequest.mockReturnValue(null)
    mocks.resolveNovelModel.mockReturnValue(LLM_CONFIG)
    mocks.streamChat.mockImplementation(async (_config, _messages, callbacks: { onToken?: (t: string) => void; onDone?: () => void }) => {
      callbacks.onToken?.("续写正文")
      callbacks.onDone?.()
    })
    const h = makeHarness({ project: null })

    await runContinueUnfinished(h.ctx)

    expect(h.addMessage).toHaveBeenCalledWith("user", "继续未完成")
    expect(h.startStreaming).toHaveBeenCalledWith("conv-1")
    expect(mocks.streamChat).toHaveBeenCalledTimes(1)
    const [, messages] = mocks.streamChat.mock.calls[0]! as unknown as [unknown, { role: string; content: string }[]]
    expect(messages.map((m) => m.role)).toEqual(["system", "user"])
    expect(messages[1]!.content).toBe("RESUME-PROMPT")
    expect(h.setStreamingContent).toHaveBeenCalled()
    expect(h.finalizeStream).toHaveBeenCalledTimes(1)
    const finalized = readManagedDeepChapterDraftMessage(h.finalizeStream.mock.calls[0]![0] as string)
    expect(finalized).toMatchObject({ body: expect.stringContaining("续写正文"), draftStatus: "pending" })
    expect(h.abortControllersRef.current["conv-1"]).toBeUndefined()
  })

  it("catch 路径：流式失败 → finalizeStream 输出「出错：继续未完成失败」并附上一步输出", async () => {
    mocks.buildInterruptedResumeContextPayload.mockReturnValue(null)
    mocks.extractContinueUnfinishedDeepChapterContext.mockReturnValue(null)
    mocks.buildContinueUnfinishedDeepChapterPrompt.mockReturnValue("RESUME-PROMPT")
    mocks.stripContinueUnfinishedDeepChapterContext.mockImplementation((content: string) => content)
    mocks.routeTask.mockReturnValue(null)
    mocks.detectGoldenThreeChapterRequest.mockReturnValue(null)
    mocks.resolveNovelModel.mockReturnValue(LLM_CONFIG)
    mocks.streamChat.mockImplementation(async (_config, _messages, callbacks: { onToken?: (t: string) => void; onError?: (e: Error) => void }) => {
      callbacks.onToken?.("已生成的正文")
      callbacks.onError?.(new Error("模型挂了"))
    })
    const h = makeHarness({ project: null })

    await runContinueUnfinished(h.ctx)

    expect(mocks.streamChat).toHaveBeenCalledTimes(1)
    expect(h.finalizeStream).toHaveBeenCalledTimes(1)
    const [content, references] = h.finalizeStream.mock.calls[0]! as unknown as [string, MessageReference[] | undefined]
    expect(content).toContain("已生成的正文")
    expect(content).toContain("出错：继续未完成失败：模型挂了")
    expect(references).toBeUndefined()
    expect(mocks.appendContinueUnfinishedDeepChapterContext).toHaveBeenCalledTimes(1)
    expect(h.abortControllersRef.current["conv-1"]).toBeUndefined()
  })

  it("catch 路径（深度分支，已停止生成）：pauseDeepChapterSession 记录已停止生成", async () => {
    enableDeepResume("原始章节需求")
    mocks.runDeepChapterGeneration.mockRejectedValue(new Error("已停止生成"))
    const h = makeHarness({ project: PROJECT })

    await runContinueUnfinished(h.ctx)

    expect(mocks.pauseDeepChapterSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "sess-1", errorMessage: "已停止生成" }),
    )
    expect(h.finalizeStream).toHaveBeenCalledTimes(1)
    expect(h.finalizeStream.mock.calls[0]![0] as string).toContain("出错：继续未完成失败：已停止生成")
  })

  it("claudeCliFailoverEnabled=true 走 streamChatWithFailover 并处理活跃 onReasoningToken 与 onStatus", async () => {
    mocks.buildInterruptedResumeContextPayload.mockReturnValue(null)
    mocks.extractContinueUnfinishedDeepChapterContext.mockReturnValue(null)
    mocks.buildContinueUnfinishedDeepChapterPrompt.mockReturnValue("RESUME-PROMPT")
    mocks.stripContinueUnfinishedDeepChapterContext.mockImplementation((content: string) => content)
    mocks.routeTask.mockReturnValue(null)
    mocks.detectGoldenThreeChapterRequest.mockReturnValue(null)
    mocks.resolveNovelModel.mockReturnValue({ ...LLM_CONFIG, claudeCliFailoverEnabled: true })
    mocks.streamChatWithFailover.mockImplementation(
      async (
        _config,
        _messages,
        callbacks: {
          onStatus?: (msg: string) => void
          onReasoningToken?: (t: string) => void
          onToken?: (t: string) => void
          onDone?: () => void
        },
      ) => {
        callbacks.onReasoningToken?.("先梳理解题")
        callbacks.onStatus?.("主线路降级重试")
        callbacks.onToken?.("续写补全正文")
        callbacks.onDone?.()
      },
    )
    const h = makeHarness({ project: null })

    await runContinueUnfinished(h.ctx)

    expect(mocks.streamChatWithFailover).toHaveBeenCalledTimes(1)
    expect(mocks.streamChat).not.toHaveBeenCalled()
    expect(h.setStreamingContent).toHaveBeenCalledWith(expect.stringContaining("主线路降级重试"), "conv-1")
    const finalized = readManagedDeepChapterDraftMessage(h.finalizeStream.mock.calls[0]![0] as string)
    expect(finalized).toMatchObject({ body: expect.stringContaining("续写补全正文"), draftStatus: "pending" })
  })

  it("非活跃会话在回调中静默跳过 onToken / onReasoningToken / onStatus", async () => {
    mocks.buildInterruptedResumeContextPayload.mockReturnValue(null)
    mocks.extractContinueUnfinishedDeepChapterContext.mockReturnValue(null)
    mocks.buildContinueUnfinishedDeepChapterPrompt.mockReturnValue("RESUME-PROMPT")
    mocks.stripContinueUnfinishedDeepChapterContext.mockImplementation((content: string) => content)
    mocks.routeTask.mockReturnValue(null)
    mocks.detectGoldenThreeChapterRequest.mockReturnValue(null)
    mocks.resolveNovelModel.mockReturnValue({ ...LLM_CONFIG, claudeCliFailoverEnabled: true })
    const h = makeHarness({ project: null })
    mocks.streamChatWithFailover.mockImplementation(
      async (
        _config,
        _messages,
        callbacks: {
          onStatus?: (msg: string) => void
          onReasoningToken?: (t: string) => void
          onToken?: (t: string) => void
          onDone?: () => void
        },
      ) => {
        h.streamSessionGuardRef.current.start("conv-1")
        callbacks.onReasoningToken?.("迟到推理")
        callbacks.onStatus?.("迟到状态")
        callbacks.onToken?.("迟到正文")
        callbacks.onDone?.()
      },
    )

    await runContinueUnfinished(h.ctx)

    expect(h.setStreamingContent).toHaveBeenCalledTimes(1)
    expect(h.setStreamingContent).not.toHaveBeenCalledWith(expect.stringContaining("迟到"), "conv-1")
    expect(h.finalizeStream).not.toHaveBeenCalled()
  })
})

describe("续写：旁路依赖降级", () => {
  it("共识模型组全空白 → some 判空回落单模型（不启用共识执行器）", async () => {
    enableDeepResume("原始章节需求")
    mocks.wikiNovelConfig.consensusEnabled = true
    mocks.wikiNovelConfig.consensusWritingModels = ["  ", ""]
    mocks.runDeepChapterGeneration.mockResolvedValue(deepGenResult())
    const h = makeHarness({ project: PROJECT })
    await runContinueUnfinished(h.ctx)
    expect(mocks.runDeepChapterGeneration).toHaveBeenCalled()
    mocks.wikiNovelConfig.consensusEnabled = false
    mocks.wikiNovelConfig.consensusWritingModels = []
  })

  it("拆解指令加载失败 → .catch(() => \"\") 兜底，续写照常进行", async () => {
    widgetMocks.loadEnabledDismantlingDirective.mockRejectedValueOnce(new Error("config boom"))
    enableDeepResume("原始章节需求")
    mocks.runDeepChapterGeneration.mockResolvedValue(deepGenResult())
    const h = makeHarness({ project: PROJECT })
    await runContinueUnfinished(h.ctx)
    expect(h.startStreaming).toHaveBeenCalledWith("conv-1")
    const calls = mocks.runDeepChapterGeneration.mock.calls
    const calledInput = calls[calls.length - 1]?.[0] as {
      dismantlingStructureDirective?: string
      dismantlingReferenceDirective?: string
    }
    expect(calledInput).toMatchObject({ dismantlingStructureDirective: "" })
    expect(calledInput.dismantlingReferenceDirective).toBeUndefined()
  })
})

describe("续写：ContextPack 装配路径的拆解指令降级", () => {
  it("有项目 + 无断点 → 装配 ContextPack 路径走到拆解指令加载（失败降级为空）", async () => {
    widgetMocks.findPreviousUserRequest.mockReturnValueOnce("原始章节需求")
    widgetMocks.loadEnabledDismantlingDirective.mockRejectedValueOnce(new Error("config boom"))
    mocks.buildInterruptedResumeContextPayload.mockReturnValue(null)
    mocks.extractContinueUnfinishedDeepChapterContext.mockReturnValue(null)
    mocks.buildContinueUnfinishedDeepChapterPrompt.mockReturnValue("RESUME-PROMPT")
    mocks.stripContinueUnfinishedDeepChapterContext.mockImplementation((content: string) => content)
    mocks.routeTask.mockReturnValue(null)
    mocks.detectGoldenThreeChapterRequest.mockReturnValue(null)
    mocks.resolveNovelModel.mockReturnValue(LLM_CONFIG)
    mocks.streamChat.mockImplementation(async (_config, _messages, callbacks: { onToken?: (t: string) => void; onDone?: () => void }) => {
      callbacks.onToken?.("续写正文")
      callbacks.onDone?.()
    })
    const h = makeHarness({ project: PROJECT })

    await runContinueUnfinished(h.ctx)

    expect(mocks.streamChat).toHaveBeenCalledTimes(1)
    expect(h.setReplayContextPack).toHaveBeenCalled()
    expect(widgetMocks.loadEnabledDismantlingDirective).toHaveBeenCalled()
    expect(h.finalizeStream).toHaveBeenCalledTimes(1)
  })

  it("hardInject 开启 + 拆解指令加载失败 → .catch(() => \"\") 兜底", async () => {
    widgetMocks.loadEnabledDismantlingDirective.mockRejectedValue(new Error("config boom"))
    mocks.wikiNovelConfig.hardInjectEnabled = true
    enableDeepResume("原始章节需求")
    mocks.runDeepChapterGeneration.mockResolvedValue(deepGenResult())
    const h = makeHarness({ project: PROJECT })
    await runContinueUnfinished(h.ctx)
    expect(h.startStreaming).toHaveBeenCalledWith("conv-1")
    mocks.wikiNovelConfig.hardInjectEnabled = false
    widgetMocks.loadEnabledDismantlingDirective.mockImplementation(async () => "")
  })

  it("深度续写消费 workflowConfig 覆写并在读盘失败时 fail-open 退回原配置", async () => {
    enableDeepResume("原始章节需求")
    const overridden = {
      ...mocks.wikiNovelConfig,
      literaryPolishAfterGate: true,
    } as unknown as NovelConfig
    mocks.loadWorkflowConfig.mockResolvedValueOnce({ version: 1 } as never)
    mocks.resolveEffectiveWorkflowNovelConfig.mockReturnValueOnce(overridden)
    mocks.runDeepChapterGeneration.mockResolvedValue(deepGenResult())
    const h1 = makeHarness({ project: PROJECT })
    await runContinueUnfinished(h1.ctx)
    const calls = mocks.runDeepChapterGeneration.mock.calls
    expect(calls[calls.length - 1]?.[0]).toMatchObject({ novelConfig: overridden })

    mocks.loadWorkflowConfig.mockRejectedValueOnce(new Error("cfg boom"))
    const h2 = makeHarness({ project: PROJECT })
    await runContinueUnfinished(h2.ctx)
    expect(mocks.resolveEffectiveWorkflowNovelConfig).toHaveBeenLastCalledWith(mocks.wikiNovelConfig, null)
    expect(h2.finalizeStream).toHaveBeenCalledTimes(1)
  })
})
