import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  chatSetState: vi.fn(),
  reviewSetState: vi.fn(),
  activitySetState: vi.fn(),
  bookAnalysisSetState: vi.fn(),
  bookAnalysisReset: vi.fn(),
  bookAnalysisGetState: vi.fn<
    () => { tasks: Array<{ abortController?: AbortController }>; reset: () => void }
  >(() => ({ tasks: [], reset: () => {} })),
  pauseIngestQueue: vi.fn(),
  dedupPauseQueue: vi.fn(),
  clearGraphCache: vi.fn(),
  stopProjectFileSync: vi.fn(),
  stopScheduledImport: vi.fn(),
  clearTemporalFactsCache: vi.fn(),
  resetPipelineTasks: vi.fn(),
  closeAllPooledMcpConnectors: vi.fn(),
  clearOutlineFrontmatterCache: vi.fn(),
  clearOpenKbLinterCache: vi.fn(),
  flushClosureTelemetry: vi.fn(),
  isTauri: vi.fn(() => false),
  syncSchedulerStopCommand: vi.fn(),
  disconnectAntigravityAcp: vi.fn(),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: mocks.isTauri,
}))

vi.mock("@/stores/chat-store", () => ({
  useChatStore: { setState: mocks.chatSetState },
}))
vi.mock("@/stores/review-store", () => ({
  useReviewStore: { setState: mocks.reviewSetState },
}))
vi.mock("@/stores/activity-store", () => ({
  useActivityStore: { setState: mocks.activitySetState },
}))
vi.mock("@/stores/book-analysis-store", () => ({
  useBookAnalysisStore: {
    getState: mocks.bookAnalysisGetState,
    setState: mocks.bookAnalysisSetState,
    subscribe: vi.fn(() => () => {}),
  },
}))
vi.mock("@/lib/ingest-queue", () => ({
  pauseQueue: mocks.pauseIngestQueue,
}))
// 纯桩（#99b）：被测面只用 clearTemporalFactsCache。曾用 importOriginal 合并真
// 模块，但真 context-engine 是巨型图——resetProjectState 执行时的动态 import
// 在全量并发下冷 transform 可击穿 15s（2026-09-24 实证）。纯桩后执行路径零重型
// 加载；"background modules fail to load" 用例 doMock 的是 dedup-queue 等动态
// 模块，与此桩无关。
vi.mock("@/lib/novel/context", () => ({
  clearTemporalFactsCache: mocks.clearTemporalFactsCache,
}))

const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

const DYNAMIC_MODULES = [
  "@/lib/dedup-queue",
  "@/lib/graph-relevance",
  "@/lib/project-file-sync",
  "@/lib/scheduled-import",
  "@/lib/mcp/pipeline-tasks",
  "@/lib/mcp/real-connector",
  "@/lib/agent/tools/outline-list-helpers",
  "@/lib/novel/review",
  "@/commands/sync",
  "@/lib/antigravity-acp-client",
]

beforeEach(async () => {
  vi.clearAllMocks()
  for (const mod of DYNAMIC_MODULES) {
    vi.doUnmock(mod)
  }
  vi.resetModules()
  mocks.bookAnalysisGetState.mockReturnValue({ tasks: [], reset: mocks.bookAnalysisReset })
  mocks.pauseIngestQueue.mockResolvedValue(undefined)
  mocks.dedupPauseQueue.mockResolvedValue(undefined)
  mocks.stopProjectFileSync.mockResolvedValue(undefined)
  mocks.stopScheduledImport.mockImplementation(() => undefined)
  mocks.clearGraphCache.mockImplementation(() => undefined)
  mocks.clearTemporalFactsCache.mockImplementation(() => undefined)
  mocks.resetPipelineTasks.mockImplementation(() => undefined)
  mocks.closeAllPooledMcpConnectors.mockResolvedValue(undefined)
  mocks.clearOutlineFrontmatterCache.mockImplementation(() => undefined)
  mocks.clearOpenKbLinterCache.mockImplementation(() => undefined)
  mocks.flushClosureTelemetry.mockResolvedValue(undefined)
  mocks.isTauri.mockReturnValue(false)
  mocks.syncSchedulerStopCommand.mockResolvedValue({ running: false, sync_enabled: false })
  mocks.disconnectAntigravityAcp.mockResolvedValue(undefined)
})

afterEach(() => {
  warnSpy.mockClear()
})

function registerWorkingModules() {
  vi.doMock("@/lib/dedup-queue", () => ({ pauseQueue: mocks.dedupPauseQueue }))
  vi.doMock("@/lib/graph-relevance", () => ({ clearGraphCache: mocks.clearGraphCache }))
  vi.doMock("@/lib/project-file-sync", () => ({ stopProjectFileSync: mocks.stopProjectFileSync }))
  vi.doMock("@/lib/scheduled-import", () => ({ stopScheduledImport: mocks.stopScheduledImport }))
  vi.doMock("@/lib/mcp/pipeline-tasks", () => ({ resetPipelineTasks: mocks.resetPipelineTasks }))
  vi.doMock("@/lib/mcp/real-connector", () => ({
    closeAllPooledMcpConnectors: mocks.closeAllPooledMcpConnectors,
  }))
  vi.doMock("@/lib/agent/tools/outline-list-helpers", () => ({
    clearOutlineFrontmatterCache: mocks.clearOutlineFrontmatterCache,
  }))
  vi.doMock("@/lib/novel/review", () => ({
    clearOpenKbLinterCache: mocks.clearOpenKbLinterCache,
    flushClosureTelemetry: mocks.flushClosureTelemetry,
  }))
  vi.doMock("@/commands/sync", () => ({
    syncSchedulerStopCommand: mocks.syncSchedulerStopCommand,
  }))
  vi.doMock("@/lib/antigravity-acp-client", () => ({
    disconnectAntigravityAcp: mocks.disconnectAntigravityAcp,
  }))
}

describe("resetProjectStores", () => {
  it("clears chat, review (including novelReviewEntries), activity and resets book-analysis via host port", async () => {
    registerWorkingModules()
    const abortController = new AbortController()
    mocks.bookAnalysisReset.mockImplementation(() => {
      abortController.abort()
    })
    mocks.bookAnalysisGetState.mockReturnValue({
      tasks: [{ abortController }],
      reset: mocks.bookAnalysisReset,
    })
    const { resetProjectStores } = await import("./reset-project-state")
    resetProjectStores()

    expect(mocks.chatSetState).toHaveBeenCalledWith({
      conversations: [],
      inputDraftsById: {},
      messages: [],
      activeConversationId: null,
      mode: "chat",
      ingestSource: null,
      streamingContents: {},
      lastContextPack: null,
    })
    expect(mocks.reviewSetState).toHaveBeenCalledWith({ items: [], novelReviewEntries: [] })
    expect(mocks.activitySetState).toHaveBeenCalledWith({ items: [] })
    expect(mocks.bookAnalysisReset).toHaveBeenCalledTimes(1)
    expect(mocks.bookAnalysisSetState).not.toHaveBeenCalled()
    expect(abortController.signal.aborted).toBe(true)
  }, 30000) // context-engine import 链长（frontmatter 收敛后加深），默认 15s 不够

  it("REV2-003: real reviewStore and bookAnalysisStore wipe novelReviewEntries and abort tasks on project switch", async () => {
    registerWorkingModules()
    const [{ useReviewStore }, { useBookAnalysisStore }, hostPort, { resetProjectStores }] =
      await Promise.all([
        vi.importActual<typeof import("@/stores/review-store")>("@/stores/review-store"),
        vi.importActual<typeof import("@/stores/book-analysis-store")>("@/stores/book-analysis-store"),
        import("@/lib/novel/host-port"),
        import("./reset-project-state"),
      ])

    const currentPorts = hostPort.getNovelHostPorts()
    hostPort.registerNovelHostPorts({
      ...currentPorts,
      reviewStore: useReviewStore,
      bookAnalysisStore: useBookAnalysisStore,
    })

    // 模拟项目 A 残留审查条目、章节审查证据与活跃拆书任务
    useReviewStore.getState().addItem({
      type: "contradiction",
      title: "项目 A 冲突",
      description: "不应泄漏到项目 B",
      options: [],
    })
    useReviewStore.getState().addNovelReviewEntry({
      id: "rev-proj-a-1",
      chapterNumber: 3,
      results: [],
      createdAt: "2026-12-11T00:00:00.000Z",
      resolved: false,
    })
    const abortController = new AbortController()
    useBookAnalysisStore.getState().startTask(
      "E:/ProjectA",
      { sourceType: "file", sourcePath: "E:/ProjectA/book.txt", selectedChapters: [] },
      abortController,
    )
    useBookAnalysisStore.getState().setSelectedLibraryBookId("book-proj-a")

    expect(useReviewStore.getState().items).toHaveLength(1)
    expect(useReviewStore.getState().novelReviewEntries).toHaveLength(1)
    expect(useBookAnalysisStore.getState().tasks).toHaveLength(1)

    resetProjectStores()

    expect(useReviewStore.getState().items).toEqual([])
    expect(useReviewStore.getState().novelReviewEntries).toEqual([])
    expect(abortController.signal.aborted).toBe(true)
    expect(useBookAnalysisStore.getState().tasks).toEqual([])
    expect(useBookAnalysisStore.getState().selectedLibraryBookId).toBeNull()
  }, 30000)

  it("REV2-024: switching projects cancels chat & outline-chat 32ms stream timers and prevents cross-project leakage", async () => {
    vi.useFakeTimers()
    try {
      registerWorkingModules()
      const [
        chatMod,
        outlineChatMod,
        hostPort,
        { resetProjectStores, resetProjectState },
      ] = await Promise.all([
        vi.importActual<typeof import("@/stores/chat-store")>("@/stores/chat-store"),
        vi.importActual<typeof import("@/stores/outline-chat-store")>("@/stores/outline-chat-store"),
        import("@/lib/novel/host-port"),
        import("./reset-project-state"),
      ])

      const currentPorts = hostPort.getNovelHostPorts()
      hostPort.registerNovelHostPorts({
        ...currentPorts,
        chatStore: chatMod.useChatStore,
        outlineChatStore: outlineChatMod.useOutlineChatStore,
      })

      // 1) 直接调用 resetProjectStores()：项目 A 在途 append + replace + outline-chat 均被同步清空
      chatMod.useChatStore.getState().startStreaming("proj-a-conv-1")
      chatMod.useChatStore.getState().appendStreamToken("项目A机密正文", "proj-a-conv-1")
      chatMod.useChatStore.getState().startStreaming("proj-a-conv-2")
      chatMod.useChatStore.getState().setStreamingContent("项目A深度思考输出", "proj-a-conv-2")
      outlineChatMod.useOutlineChatStore.getState().setIsStreaming(true)
      outlineChatMod.useOutlineChatStore.getState().setStreamingContent("项目A大纲在途流")

      resetProjectStores()
      vi.advanceTimersByTime(200)

      expect(chatMod.useChatStore.getState().streamingContents).toEqual({})
      expect(chatMod.useChatStore.getState().isAnyStreaming()).toBe(false)
      expect(outlineChatMod.useOutlineChatStore.getState().streamingContent).toBe("")
      expect(outlineChatMod.useOutlineChatStore.getState().isStreaming).toBe(false)

      // 2) 完整 resetProjectState() 路径同样零泄漏
      chatMod.useChatStore.getState().startStreaming("proj-a-conv-3")
      chatMod.useChatStore.getState().appendStreamToken("项目A二次流式输出", "proj-a-conv-3")
      outlineChatMod.useOutlineChatStore.getState().setIsStreaming(true)
      outlineChatMod.useOutlineChatStore.getState().setStreamingContent("项目A二次大纲输出")

      await resetProjectState()
      vi.advanceTimersByTime(200)

      expect(chatMod.useChatStore.getState().streamingContents).toEqual({})
      expect(chatMod.useChatStore.getState().isAnyStreaming()).toBe(false)
      expect(outlineChatMod.useOutlineChatStore.getState().streamingContent).toBe("")
      expect(outlineChatMod.useOutlineChatStore.getState().isStreaming).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  }, 30000)
})

describe("resetProjectState", () => {
  it("resets stores and stops every background subsystem on the happy path", async () => {
    registerWorkingModules()
    const { hasActiveProjectSession, markProjectSessionActive } = await import("./project-reset-registry")
    const { resetProjectState } = await import("./reset-project-state")
    markProjectSessionActive()
    await resetProjectState()

    expect(mocks.chatSetState).toHaveBeenCalled()
    expect(mocks.bookAnalysisReset).toHaveBeenCalledTimes(1)
    expect(mocks.stopScheduledImport).toHaveBeenCalledTimes(1)
    expect(mocks.pauseIngestQueue).toHaveBeenCalledTimes(1)
    expect(mocks.dedupPauseQueue).toHaveBeenCalledTimes(1)
    expect(mocks.clearGraphCache).toHaveBeenCalledTimes(1)
    expect(mocks.clearTemporalFactsCache).toHaveBeenCalledTimes(1)
    expect(mocks.stopProjectFileSync).toHaveBeenCalledTimes(1)
    expect(mocks.resetPipelineTasks).toHaveBeenCalledTimes(1)
    expect(mocks.closeAllPooledMcpConnectors).toHaveBeenCalledTimes(1)
    expect(mocks.clearOutlineFrontmatterCache).toHaveBeenCalledTimes(1)
    expect(mocks.clearOpenKbLinterCache).toHaveBeenCalledTimes(1)
    expect(mocks.flushClosureTelemetry).toHaveBeenCalledTimes(1)
    expect(hasActiveProjectSession()).toBe(false)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("warns when a background subsystem function throws and keeps session active for retry", async () => {
    registerWorkingModules()
    mocks.stopScheduledImport.mockImplementation(() => {
      throw new Error("scheduled broke")
    })
    mocks.pauseIngestQueue.mockRejectedValue(new Error("ingest broke"))
    mocks.dedupPauseQueue.mockRejectedValue(new Error("dedup broke"))
    mocks.clearGraphCache.mockImplementation(() => {
      throw new Error("graph broke")
    })
    mocks.clearTemporalFactsCache.mockImplementation(() => {
      throw new Error("facts broke")
    })
    mocks.stopProjectFileSync.mockRejectedValue(new Error("sync broke"))
    mocks.resetPipelineTasks.mockImplementation(() => {
      throw new Error("pipeline broke")
    })
    mocks.closeAllPooledMcpConnectors.mockRejectedValue(new Error("mcp broke"))
    mocks.clearOutlineFrontmatterCache.mockImplementation(() => {
      throw new Error("outline cache broke")
    })
    mocks.clearOpenKbLinterCache.mockImplementation(() => {
      throw new Error("openkb cache broke")
    })
    mocks.flushClosureTelemetry.mockRejectedValue(new Error("telemetry broke"))

    const { hasActiveProjectSession, markProjectSessionActive } = await import("./project-reset-registry")
    const { resetProjectState } = await import("./reset-project-state")
    markProjectSessionActive()
    await resetProjectState()

    expect(hasActiveProjectSession()).toBe(true)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("stopScheduledImport failed:"),
      expect.any(Error),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("pauseQueue failed:"),
      expect.any(Error),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("dedup pauseQueue failed:"),
      expect.any(Error),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("clearGraphCache failed:"),
      expect.any(Error),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("clearTemporalFactsCache failed:"),
      expect.any(Error),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("stopProjectFileSync failed:"),
      expect.any(Error),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("resetPipelineTasks failed:"),
      expect.any(Error),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("closeAllPooledMcpConnectors failed:"),
      expect.any(Error),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("clearOutlineFrontmatterCache failed:"),
      expect.any(Error),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("clearOpenKbLinterCache failed:"),
      expect.any(Error),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("flushClosureTelemetry failed:"),
      expect.any(Error),
    )
  })

  it("warns when background modules fail to load and keeps session active for retry", async () => {
    vi.doMock("@/lib/dedup-queue", () => {
      throw new Error("dedup-queue load failed")
    })
    vi.doMock("@/lib/graph-relevance", () => {
      throw new Error("graph-relevance load failed")
    })
    vi.doMock("@/lib/project-file-sync", () => {
      throw new Error("project-file-sync load failed")
    })
    vi.doMock("@/lib/scheduled-import", () => {
      throw new Error("scheduled-import load failed")
    })
    vi.doMock("@/lib/mcp/pipeline-tasks", () => {
      throw new Error("pipeline-tasks load failed")
    })
    vi.doMock("@/lib/mcp/real-connector", () => {
      throw new Error("real-connector load failed")
    })
    vi.doMock("@/lib/agent/tools/outline-list-helpers", () => {
      throw new Error("outline-list-helpers load failed")
    })
    vi.doMock("@/lib/novel/review", () => {
      throw new Error("novel-review load failed")
    })

    const { hasActiveProjectSession } = await import("./project-reset-registry")
    const { resetProjectState } = await import("./reset-project-state")
    await resetProjectState()

    expect(hasActiveProjectSession()).toBe(true)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to load scheduled-import:"),
      expect.any(Error),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to load dedup-queue:"),
      expect.any(Error),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to load graph-relevance:"),
      expect.any(Error),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to load project-file-sync:"),
      expect.any(Error),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to load pipeline-tasks:"),
      expect.any(Error),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to load real-connector:"),
      expect.any(Error),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to load outline-list-helpers:"),
      expect.any(Error),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to load novel-review:"),
      expect.any(Error),
    )
  })

  it("BUG-06: Tauri 环境下调用真实 Rust 后台清理命令，非 Tauri 环境跳过", async () => {
    registerWorkingModules()
    const { hasActiveProjectSession, markProjectSessionActive } = await import("./project-reset-registry")
    const { resetProjectState } = await import("./reset-project-state")

    // 非 Tauri 环境不触发桌面专属 Rust 清理命令
    mocks.isTauri.mockReturnValue(false)
    markProjectSessionActive()
    await resetProjectState()
    expect(mocks.syncSchedulerStopCommand).not.toHaveBeenCalled()
    expect(mocks.disconnectAntigravityAcp).not.toHaveBeenCalled()
    expect(hasActiveProjectSession()).toBe(false)

    // Tauri 桌面环境并发调用 sync_scheduler_stop 与 antigravity_acp_disconnect
    mocks.isTauri.mockReturnValue(true)
    markProjectSessionActive()
    await resetProjectState()
    expect(mocks.syncSchedulerStopCommand).toHaveBeenCalledTimes(1)
    expect(mocks.disconnectAntigravityAcp).toHaveBeenCalledTimes(1)
    expect(hasActiveProjectSession()).toBe(false)
    expect(warnSpy).not.toHaveBeenCalled()

    // 若 Rust 清理命令失败则记录 warn 并保留活跃态以便后续重试
    mocks.syncSchedulerStopCommand.mockRejectedValueOnce(new Error("sync stop failed"))
    mocks.disconnectAntigravityAcp.mockRejectedValueOnce(new Error("acp disconnect failed"))
    markProjectSessionActive()
    await resetProjectState()
    expect(hasActiveProjectSession()).toBe(true)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("syncSchedulerStopCommand failed:"),
      expect.any(Error),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("disconnectAntigravityAcp failed:"),
      expect.any(Error),
    )
  })
})
