import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  advanceProjectGeneration,
  armColdStartResetSkip,
  clearProjectSessionActive,
  consumeColdStartResetSkip,
  getProjectGeneration,
  hasActiveProjectSession,
  markProjectSessionActive,
  markProjectSubsystemActive,
  registerProjectResetCallback,
  resetProjectResetRegistryForTest,
  runRegisteredProjectResetCallbacks,
  shouldSkipColdStartReset,
} from "./project-reset-registry"

const mocks = vi.hoisted(() => ({
  chatSetState: vi.fn(),
  reviewSetState: vi.fn(),
  activitySetState: vi.fn(),
  bookAnalysisSetState: vi.fn(),
  pauseIngestQueue: vi.fn(async () => undefined),
  dedupPauseQueue: vi.fn(async () => undefined),
  clearGraphCache: vi.fn(),
  stopProjectFileSync: vi.fn(async () => undefined),
  stopScheduledImport: vi.fn(),
  clearTemporalFactsCache: vi.fn(),
  resetPipelineTasks: vi.fn(),
  closeAllPooledMcpConnectors: vi.fn(async () => undefined),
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
    getState: () => ({ tasks: [] }),
    setState: mocks.bookAnalysisSetState,
    subscribe: vi.fn(() => () => {}),
  },
}))
vi.mock("@/lib/ingest-queue", () => ({ pauseQueue: mocks.pauseIngestQueue }))
vi.mock("@/lib/dedup-queue", () => ({ pauseQueue: mocks.dedupPauseQueue }))
vi.mock("@/lib/graph-relevance", () => ({ clearGraphCache: mocks.clearGraphCache }))
vi.mock("@/lib/project-file-sync", () => ({ stopProjectFileSync: mocks.stopProjectFileSync }))
vi.mock("@/lib/scheduled-import", () => ({ stopScheduledImport: mocks.stopScheduledImport }))
vi.mock("@/lib/novel/context-engine", () => ({
  clearTemporalFactsCache: mocks.clearTemporalFactsCache,
}))
vi.mock("@/lib/mcp/pipeline-tasks", () => ({ resetPipelineTasks: mocks.resetPipelineTasks }))
vi.mock("@/lib/mcp/real-connector", () => ({
  closeAllPooledMcpConnectors: mocks.closeAllPooledMcpConnectors,
}))

import { resetProjectState } from "./reset-project-state"

describe("project-reset-registry (REV-016)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetProjectResetRegistryForTest()
    mocks.pauseIngestQueue.mockResolvedValue(undefined)
    mocks.dedupPauseQueue.mockResolvedValue(undefined)
    mocks.stopProjectFileSync.mockResolvedValue(undefined)
    mocks.stopScheduledImport.mockImplementation(() => undefined)
    mocks.clearGraphCache.mockImplementation(() => undefined)
    mocks.clearTemporalFactsCache.mockImplementation(() => undefined)
    mocks.resetPipelineTasks.mockImplementation(() => undefined)
    mocks.closeAllPooledMcpConnectors.mockResolvedValue(undefined)
  })

  afterEach(() => {
    resetProjectResetRegistryForTest()
    vi.restoreAllMocks()
  })

  it("allows cold-start reset skip at most once and disarms permanently after consumption", () => {
    expect(shouldSkipColdStartReset()).toBe(false)
    expect(consumeColdStartResetSkip()).toBe(false)

    armColdStartResetSkip()
    expect(shouldSkipColdStartReset()).toBe(true)

    expect(consumeColdStartResetSkip()).toBe(true)
    expect(shouldSkipColdStartReset()).toBe(false)
    expect(consumeColdStartResetSkip()).toBe(false)

    // 即使应用层再次尝试启用冷启动跳过，消费后也不得重新生效。
    armColdStartResetSkip()
    expect(shouldSkipColdStartReset()).toBe(false)
    expect(consumeColdStartResetSkip()).toBe(false)
  })

  it("permanently disarms cold-start skip when markProjectSessionActive is called", () => {
    armColdStartResetSkip()
    expect(shouldSkipColdStartReset()).toBe(true)

    markProjectSessionActive()
    expect(hasActiveProjectSession()).toBe(true)
    expect(shouldSkipColdStartReset()).toBe(false)

    clearProjectSessionActive()
    expect(hasActiveProjectSession()).toBe(false)
    expect(shouldSkipColdStartReset()).toBe(false)

    armColdStartResetSkip()
    expect(shouldSkipColdStartReset()).toBe(false)
  })

  it("never skips cleanup on Project A -> Welcome -> Project B transition", async () => {
    // 1. 真正冷启动：首次打开项目 A 跳过重型后台子系统清理。
    armColdStartResetSkip()
    await resetProjectState()
    expect(mocks.stopScheduledImport).not.toHaveBeenCalled()
    expect(mocks.closeAllPooledMcpConnectors).not.toHaveBeenCalled()

    // 项目 A 打开并进入活跃态
    markProjectSessionActive()
    markProjectSubsystemActive("dedup-queue")
    expect(hasActiveProjectSession()).toBe(true)

    // 2. 项目 A -> Welcome：执行完整后台清理并清除活跃态
    await resetProjectState()
    expect(mocks.stopScheduledImport).toHaveBeenCalledTimes(1)
    expect(mocks.dedupPauseQueue).toHaveBeenCalledTimes(1)
    expect(mocks.closeAllPooledMcpConnectors).toHaveBeenCalledTimes(1)
    expect(hasActiveProjectSession()).toBe(false)

    // 3. Welcome -> 项目 B：冷启动跳过已永久解除，不得误跳过清理
    await resetProjectState()
    expect(mocks.stopScheduledImport).toHaveBeenCalledTimes(2)
    expect(mocks.dedupPauseQueue).toHaveBeenCalledTimes(2)
    expect(mocks.closeAllPooledMcpConnectors).toHaveBeenCalledTimes(2)
  })

  it("preserves active session on partial cleanup failure so the next resetProjectState retries", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    markProjectSessionActive()
    mocks.stopProjectFileSync.mockRejectedValueOnce(new Error("watcher busy"))

    await resetProjectState()
    expect(hasActiveProjectSession()).toBe(true)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("stopProjectFileSync failed:"),
      expect.any(Error),
    )

    // 下次 resetProjectState 完整重试；全部成功后才清除活跃态
    await resetProjectState()
    expect(mocks.stopProjectFileSync).toHaveBeenCalledTimes(2)
    expect(hasActiveProjectSession()).toBe(false)
  })

  it("tracks monotonic project generation and isolates failing sync reset callbacks", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    expect(getProjectGeneration()).toBe(0)
    expect(advanceProjectGeneration()).toBe(1)
    expect(getProjectGeneration()).toBe(1)

    const okCb = vi.fn()
    const badCb = vi.fn(() => {
      throw new Error("cb boom")
    })
    const unregisterOk = registerProjectResetCallback("ok", okCb)
    registerProjectResetCallback("bad", badCb)

    runRegisteredProjectResetCallbacks()
    expect(okCb).toHaveBeenCalledTimes(1)
    expect(badCb).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('reset callback "bad" failed:'),
      expect.any(Error),
    )

    unregisterOk()
    runRegisteredProjectResetCallbacks()
    expect(okCb).toHaveBeenCalledTimes(1)
  })
})
