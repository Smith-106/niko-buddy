import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { __resetLifecycleFlushesForTest, runLifecycleFlushes } from "./lifecycle-flush"

const mocks = vi.hoisted(() => {
  let reviewListener: ((state: { items: unknown[] }, prevState?: { items: unknown[] }) => void) | null = null
  let chatListener: ((state: {
    streamingContents: Record<string, string>
    conversations: unknown[]
    messages: unknown[]
    maxHistoryMessages?: number
  }, prevState?: {
    streamingContents: Record<string, string>
    conversations: unknown[]
    messages: unknown[]
    maxHistoryMessages?: number
  }) => void) | null = null
  return {
    reviewListener: () => reviewListener,
    chatListener: () => chatListener,
    setReviewListener: (fn: typeof reviewListener) => {
      reviewListener = fn
    },
    setChatListener: (fn: typeof chatListener) => {
      chatListener = fn
    },
    subscribeReview: vi.fn(),
    subscribeChat: vi.fn(),
    getProject: vi.fn(),
    isTauri: vi.fn(),
    saveReviewItems: vi.fn(),
    saveChatHistory: vi.fn(),
    clearPersistCaches: vi.fn(),
    reviewItems: [] as unknown[],
    chatConvs: [] as unknown[],
    chatMsgs: [] as unknown[],
    chatStreaming: {} as Record<string, string>,
  }
})

vi.mock("@/stores/review-store", () => ({
  useReviewStore: {
    subscribe: mocks.subscribeReview,
    getState: () => ({ items: mocks.reviewItems }),
  },
}))
vi.mock("@/stores/chat-store", () => ({
  useChatStore: {
    subscribe: mocks.subscribeChat,
    getState: () => ({
      maxHistoryMessages: 50,
      conversations: mocks.chatConvs,
      messages: mocks.chatMsgs,
      streamingContents: mocks.chatStreaming,
    }),
  },
}))
vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: { getState: () => ({ project: mocks.getProject() }) },

  }
})
vi.mock("./persist", () => ({
  saveReviewItems: mocks.saveReviewItems,
  saveChatHistory: mocks.saveChatHistory,
  clearPersistCaches: mocks.clearPersistCaches,
}))
vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual, isTauri: () => mocks.isTauri()
  }
})

import { flushAutoSave, runWithAutoSaveSuspended, setupAutoSave } from "./auto-save"

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  mocks.setReviewListener(null)
  mocks.setChatListener(null)
  mocks.reviewItems = []
  mocks.chatConvs = []
  mocks.chatMsgs = []
  mocks.chatStreaming = {}
  mocks.subscribeReview.mockImplementation((fn: (state: { items: unknown[] }) => void) => {
    mocks.setReviewListener(fn)
  })
  mocks.subscribeChat.mockImplementation(
    (fn: (state: {
      streamingContents: Record<string, string>
      conversations: unknown[]
      messages: unknown[]
    }) => void) => {
      mocks.setChatListener(fn)
    },
  )
  mocks.getProject.mockReturnValue(null)
  mocks.isTauri.mockReturnValue(true)
  mocks.saveReviewItems.mockResolvedValue(undefined)
  mocks.saveChatHistory.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
})

describe("setupAutoSave", () => {
  it("subscribes to both review and chat stores", () => {
    setupAutoSave()
    expect(mocks.subscribeReview).toHaveBeenCalledTimes(1)
    expect(mocks.subscribeChat).toHaveBeenCalledTimes(1)
  })

  it("saves review items after the debounce when a project exists in Tauri", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    setupAutoSave()

    mocks.reviewItems = [{ id: "1" }]
    mocks.reviewListener()?.({ items: mocks.reviewItems })
    await vi.advanceTimersByTimeAsync(999)
    expect(mocks.saveReviewItems).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2)
    expect(mocks.saveReviewItems).toHaveBeenCalledWith("E:/Novel", [{ id: "1" }])
  })

  it("skips saving review items without a project", async () => {
    setupAutoSave()
    mocks.reviewListener()?.({ items: [{ id: "1" }] })
    await vi.advanceTimersByTimeAsync(1_500)
    expect(mocks.saveReviewItems).not.toHaveBeenCalled()
  })

  it("skips saving review items outside Tauri", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    mocks.isTauri.mockReturnValue(false)
    setupAutoSave()

    mocks.reviewListener()?.({ items: [{ id: "1" }] })
    await vi.advanceTimersByTimeAsync(1_500)
    expect(mocks.saveReviewItems).not.toHaveBeenCalled()
  })

  it("logs save failures for review items", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    mocks.saveReviewItems.mockRejectedValue(new Error("disk full"))
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    setupAutoSave()

    mocks.reviewListener()?.({ items: [] })
    await vi.advanceTimersByTimeAsync(1_100)
    await Promise.resolve()
    expect(errorSpy).toHaveBeenCalledWith("自动保存失败:", expect.any(Error))
    errorSpy.mockRestore()
  })

  it("debounces repeated review updates into one save", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    setupAutoSave()

    mocks.reviewItems = [{ id: "1" }]
    mocks.reviewListener()?.({ items: mocks.reviewItems })
    await vi.advanceTimersByTimeAsync(500)
    mocks.reviewItems = [{ id: "2" }]
    mocks.reviewListener()?.({ items: mocks.reviewItems })
    await vi.advanceTimersByTimeAsync(1_100)

    expect(mocks.saveReviewItems).toHaveBeenCalledTimes(1)
    expect(mocks.saveReviewItems).toHaveBeenCalledWith("E:/Novel", [{ id: "2" }])
  })

  it("#126.1: persists cleared empty review items and chat history instead of resurrecting stale snapshots", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    setupAutoSave()

    mocks.reviewItems = [{ id: "old-item" }]
    mocks.reviewListener()?.({ items: mocks.reviewItems })
    mocks.reviewItems = []
    await vi.advanceTimersByTimeAsync(1_100)
    expect(mocks.saveReviewItems).toHaveBeenCalledWith("E:/Novel", [])

    mocks.chatConvs = [{ id: "old-c1" }]
    mocks.chatMsgs = [{ id: "old-m1" }]
    mocks.chatListener()?.({
      streamingContents: {},
      conversations: mocks.chatConvs,
      messages: mocks.chatMsgs,
    })
    mocks.chatConvs = []
    mocks.chatMsgs = []
    await vi.advanceTimersByTimeAsync(2_100)
    expect(mocks.saveChatHistory).toHaveBeenCalledWith("E:/Novel", [], [], 50)
  })

  it("skips chat saves while streaming is active", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    setupAutoSave()

    mocks.chatListener()?.({ streamingContents: { c1: "partial" }, conversations: [], messages: [] })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(mocks.saveChatHistory).not.toHaveBeenCalled()
  })

  it("saves chat history after the debounce with the max-messages setting", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    setupAutoSave()

    mocks.chatConvs = [{ id: "c1" }]
    mocks.chatMsgs = [{ id: "m1" }]
    mocks.chatListener()?.({
      streamingContents: {},
      conversations: mocks.chatConvs,
      messages: mocks.chatMsgs,
    })
    await vi.advanceTimersByTimeAsync(2_001)
    expect(mocks.saveChatHistory).toHaveBeenCalledWith(
      "E:/Novel",
      [{ id: "c1" }],
      [{ id: "m1" }],
      50,
    )
  })

  it("skips chat saves without a project", async () => {
    setupAutoSave()
    mocks.chatListener()?.({ streamingContents: {}, conversations: [], messages: [] })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(mocks.saveChatHistory).not.toHaveBeenCalled()
  })

  it("skips chat saves outside Tauri", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    mocks.isTauri.mockReturnValue(false)
    setupAutoSave()

    mocks.chatListener()?.({ streamingContents: {}, conversations: [], messages: [] })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(mocks.saveChatHistory).not.toHaveBeenCalled()
  })

  it("logs chat save failures", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    mocks.saveChatHistory.mockRejectedValue(new Error("write failed"))
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    setupAutoSave()

    mocks.chatListener()?.({ streamingContents: {}, conversations: [], messages: [] })
    await vi.advanceTimersByTimeAsync(2_100)
    await Promise.resolve()
    expect(errorSpy).toHaveBeenCalledWith("自动保存失败:", expect.any(Error))
    errorSpy.mockRestore()
  })

  it("debounces repeated chat updates into one save", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    setupAutoSave()

    mocks.chatListener()?.({ streamingContents: {}, conversations: [], messages: [] })
    await vi.advanceTimersByTimeAsync(1_000)
    mocks.chatListener()?.({ streamingContents: {}, conversations: [], messages: [] })
    await vi.advanceTimersByTimeAsync(2_100)

    expect(mocks.saveChatHistory).toHaveBeenCalledTimes(1)
  })
})

describe("flushAutoSave / pagehide 兜底", () => {
  function ensureWindowStub(): void {
    const g = globalThis as unknown as {
      window?: {
        addEventListener: typeof EventTarget.prototype.addEventListener
        removeEventListener: typeof EventTarget.prototype.removeEventListener
        dispatchEvent: typeof EventTarget.prototype.dispatchEvent
      }
    }
    if (
      !g.window ||
      typeof g.window.addEventListener !== "function" ||
      typeof g.window.dispatchEvent !== "function"
    ) {
      const target = new EventTarget()
      g.window = {
        addEventListener: target.addEventListener.bind(target),
        removeEventListener: target.removeEventListener.bind(target),
        dispatchEvent: target.dispatchEvent.bind(target),
      }
    }
  }

  it("flush立即落盘无需推进定时器", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    mocks.reviewItems = [{ id: "r-flush" }]
    mocks.chatConvs = [{ id: "c1" }]
    mocks.chatMsgs = [{ id: "m1" }]
    mocks.chatStreaming = {}
    setupAutoSave()

    await flushAutoSave()

    expect(mocks.saveReviewItems).toHaveBeenCalledWith("E:/Novel", [{ id: "r-flush" }])
    expect(mocks.saveChatHistory).toHaveBeenCalledWith("E:/Novel", [{ id: "c1" }], [{ id: "m1" }], 50)
  })

  it("pagehide触发flush保存", async () => {
    ensureWindowStub()
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    mocks.reviewItems = [{ id: "r-pagehide" }]
    mocks.chatConvs = [{ id: "c1" }]
    mocks.chatMsgs = [{ id: "m1" }]
    mocks.chatStreaming = {}
    setupAutoSave()

    window.dispatchEvent(new Event("pagehide"))
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(mocks.saveReviewItems).toHaveBeenCalledWith("E:/Novel", [{ id: "r-pagehide" }])
    expect(mocks.saveChatHistory).toHaveBeenCalledWith("E:/Novel", [{ id: "c1" }], [{ id: "m1" }], 50)
  })

  it("streaming非空时flush默认保存已提交chat历史，显式skipChatWhileStreaming才跳过", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    mocks.reviewItems = [{ id: "r1" }]
    mocks.chatConvs = [{ id: "c1" }]
    mocks.chatMsgs = [{ id: "m1" }]
    mocks.chatStreaming = { c1: "partial" }

    await flushAutoSave(undefined, { skipChatWhileStreaming: true })
    expect(mocks.saveReviewItems).toHaveBeenCalledTimes(1)
    expect(mocks.saveChatHistory).not.toHaveBeenCalled()

    await flushAutoSave()
    expect(mocks.saveReviewItems).toHaveBeenCalledTimes(2)
    expect(mocks.saveChatHistory).toHaveBeenCalledWith("E:/Novel", [{ id: "c1" }], [{ id: "m1" }], 50)
  })

  it("无项目路径时flush无保存", async () => {
    mocks.reviewItems = [{ id: "r1" }]
    mocks.chatConvs = [{ id: "c1" }]
    mocks.chatMsgs = [{ id: "m1" }]
    mocks.chatStreaming = {}

    await flushAutoSave()

    expect(mocks.saveReviewItems).not.toHaveBeenCalled()
    expect(mocks.saveChatHistory).not.toHaveBeenCalled()
  })

  it("kill窗口语义：防抖未满即丢、flush兜底可救", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    mocks.chatConvs = [{ id: "c1" }]
    mocks.chatMsgs = [{ id: "m1" }]
    mocks.chatStreaming = {}
    mocks.reviewItems = [{ id: "r1" }]
    setupAutoSave()

    mocks.chatListener()?.({ streamingContents: {}, conversations: [{ id: "c1" }], messages: [{ id: "m1" }] })
    await vi.advanceTimersByTimeAsync(1_500)
    expect(mocks.saveChatHistory).not.toHaveBeenCalled()

    await flushAutoSave()
    expect(mocks.saveChatHistory).toHaveBeenCalledWith("E:/Novel", [{ id: "c1" }], [{ id: "m1" }], 50)
  })
})

describe("flushAutoSave 崩溃兜底", () => {
  it("review 与 chat 两处保存都失败 → 各自记录且不抛出", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    mocks.saveReviewItems.mockRejectedValue(new Error("review boom"))
    mocks.saveChatHistory.mockRejectedValue(new Error("chat boom"))
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    await expect(flushAutoSave()).resolves.toBeUndefined()
    expect(errorSpy).toHaveBeenCalledTimes(2)
    errorSpy.mockRestore()
  })
})

describe("W7-1 setupAutoSave 幂等清理与流式 dirty guard", () => {
  it("重复调用 setupAutoSave 会先退订旧监听器且返回 cleanup 释放定时器与 pagehide", async () => {
    const unsubReview = vi.fn()
    const unsubChat = vi.fn()
    mocks.subscribeReview.mockImplementation((fn: (state: { items: unknown[] }) => void) => {
      mocks.setReviewListener(fn)
      return unsubReview
    })
    mocks.subscribeChat.mockImplementation(
      (fn: (state: {
        streamingContents: Record<string, string>
        conversations: unknown[]
        messages: unknown[]
      }) => void) => {
        mocks.setChatListener(fn)
        return unsubChat
      },
    )
    const target = new EventTarget()
    const removeSpy = vi.spyOn(target, "removeEventListener")
    vi.stubGlobal("window", {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
    })

    const cleanup1 = setupAutoSave()
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    mocks.reviewListener()?.({ items: [{ id: "pending" }] })

    const cleanup2 = setupAutoSave()
    expect(unsubReview).toHaveBeenCalledTimes(1)
    expect(unsubChat).toHaveBeenCalledTimes(1)
    expect(removeSpy).toHaveBeenCalledWith("pagehide", expect.any(Function))

    await vi.advanceTimersByTimeAsync(1_500)
    expect(mocks.saveReviewItems).not.toHaveBeenCalled()

    cleanup2()
    cleanup1()
    expect(unsubReview).toHaveBeenCalledTimes(2)
    expect(unsubChat).toHaveBeenCalledTimes(2)
    vi.unstubAllGlobals()
  })

  it("普通改动后进入 streamingContents 非空时取消旧防抖，流结束后恢复落盘", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    const cleanup = setupAutoSave()

    mocks.chatListener()?.({
      streamingContents: {},
      conversations: [{ id: "c1" }],
      messages: [{ id: "m0" }],
    })
    await vi.advanceTimersByTimeAsync(1_000)

    mocks.chatListener()?.({
      streamingContents: { c1: "streaming..." },
      conversations: [{ id: "c1" }],
      messages: [{ id: "m1" }],
    })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(mocks.saveChatHistory).not.toHaveBeenCalled()

    mocks.chatListener()?.({
      streamingContents: {},
      conversations: [{ id: "c1" }],
      messages: [{ id: "m1" }],
    })
    await vi.advanceTimersByTimeAsync(2_050)
    expect(mocks.saveChatHistory).toHaveBeenCalledTimes(1)
    cleanup()
  })
})

describe("R4-A10 streaming 10s checkpoint 与 lifecycle-flush 集成", () => {
  afterEach(() => {
    __resetLifecycleFlushesForTest()
  })

  it("streaming 持续超过 10s 时周期性保存已提交 chat 历史，结束后清除间隔定时器", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    const cleanup = setupAutoSave()

    const streamState = {
      streamingContents: { c1: "chunk-1" },
      conversations: [{ id: "c1" }],
      messages: [{ id: "m1" }],
    }
    mocks.chatStreaming = streamState.streamingContents
    mocks.chatConvs = streamState.conversations
    mocks.chatMsgs = streamState.messages
    mocks.chatListener()?.(streamState)

    await vi.advanceTimersByTimeAsync(9_900)
    expect(mocks.saveChatHistory).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(200)
    expect(mocks.saveChatHistory).toHaveBeenCalledTimes(1)

    // TC-004：流式期间已提交 messages 未变化，下一个 10s checkpoint 跳过无效重写
    await vi.advanceTimersByTimeAsync(10_000)
    expect(mocks.saveChatHistory).toHaveBeenCalledTimes(1)

    // 流式期间新增已提交消息后，下一个 10s checkpoint 正常落盘
    mocks.chatMsgs = [{ id: "m1" }, { id: "m2" }]
    await vi.advanceTimersByTimeAsync(10_000)
    expect(mocks.saveChatHistory).toHaveBeenCalledTimes(2)

    mocks.chatStreaming = {}
    mocks.chatListener()?.({
      streamingContents: {},
      conversations: [{ id: "c1" }],
      messages: [{ id: "m1" }, { id: "m2" }],
    })
    await vi.advanceTimersByTimeAsync(10_000)
    // 流结束 500ms 防抖保存 1 次，之后不再有 10s interval 触发
    expect(mocks.saveChatHistory).toHaveBeenCalledTimes(3)

    await vi.advanceTimersByTimeAsync(20_000)
    expect(mocks.saveChatHistory).toHaveBeenCalledTimes(3)
    cleanup()
  })

  it("setupAutoSave 向统一生命周期协调器注册并在 cleanup 时注销", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    mocks.reviewItems = [{ id: "r-lc" }]
    mocks.chatConvs = [{ id: "c1" }]
    mocks.chatMsgs = [{ id: "m1" }]
    mocks.chatStreaming = { c1: "in-flight" }

    const cleanup = setupAutoSave()
    const res1 = await runLifecycleFlushes()
    expect(res1.total).toBe(1)
    expect(res1.failed).toBe(0)
    expect(mocks.saveReviewItems).toHaveBeenCalledWith("E:/Novel", [{ id: "r-lc" }])
    expect(mocks.saveChatHistory).toHaveBeenCalledWith("E:/Novel", [{ id: "c1" }], [{ id: "m1" }], 50)

    cleanup()
    const res2 = await runLifecycleFlushes()
    expect(res2.total).toBe(0)
  })

  it("AUD-R01: 切换项目后旧防抖定时器不再将陈旧或空状态写回旧项目", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/ProjectA" })
    const cleanup = setupAutoSave()

    // 项目 A 触发变更并排期防抖
    mocks.reviewListener()?.({ items: [] })
    mocks.chatListener()?.({ streamingContents: {}, conversations: [], messages: [] })

    // 在防抖到期前切换到空项目 B
    mocks.getProject.mockReturnValue({ path: "E:/ProjectB" })
    await vi.advanceTimersByTimeAsync(5_000)

    expect(mocks.saveReviewItems).not.toHaveBeenCalled()
    expect(mocks.saveChatHistory).not.toHaveBeenCalled()
    cleanup()
  })

  it("AUD-R01: runWithAutoSaveSuspended 取消挂起定时器且重置期间不排期空写盘", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/ProjectA" })
    const cleanup = setupAutoSave()

    // 旧项目已有挂起的防抖保存
    mocks.reviewListener()?.({ items: [{ id: "r1" }] })
    mocks.chatListener()?.({ streamingContents: {}, conversations: [{ id: "c1" }], messages: [{ id: "m1" }] })

    // 模拟 resetProjectStores：在 project 仍指向 A 时清空 store
    runWithAutoSaveSuspended(() => {
      mocks.reviewListener()?.({ items: [] })
      mocks.chatListener()?.({ streamingContents: {}, conversations: [], messages: [] })
    })

    await vi.advanceTimersByTimeAsync(5_000)
    expect(mocks.saveReviewItems).not.toHaveBeenCalled()
    expect(mocks.saveChatHistory).not.toHaveBeenCalled()
    expect(mocks.clearPersistCaches).toHaveBeenCalledTimes(1)
    cleanup()
  })

  it("REV-030: reviewTimer / chatTimer 在途保存跨越 runWithAutoSaveSuspended 后不污染新 epoch 指纹与 dirty 标记", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/ProjectA" })
    let resolveReview!: () => void
    let resolveChat!: () => void
    mocks.saveReviewItems.mockImplementationOnce(
      () => new Promise<void>((r) => { resolveReview = r }),
    )
    mocks.saveChatHistory.mockImplementationOnce(
      () => new Promise<void>((r) => { resolveChat = r }),
    )
    const cleanup = setupAutoSave()

    const items = [{ id: "r1" }]
    const convs = [{ id: "c1" }]
    const msgs = [{ id: "m1" }]
    mocks.reviewItems = items
    mocks.chatConvs = convs
    mocks.chatMsgs = msgs
    mocks.reviewListener()?.({ items })
    mocks.chatListener()?.({ streamingContents: {}, conversations: convs, messages: msgs })

    await vi.advanceTimersByTimeAsync(2_000)
    expect(mocks.saveReviewItems).toHaveBeenCalledTimes(1)
    expect(mocks.saveChatHistory).toHaveBeenCalledTimes(1)

    // 在途保存尚未完成时发生项目重置（递增 autoSaveEpoch）
    runWithAutoSaveSuspended(() => {})
    resolveReview()
    resolveChat()
    await Promise.resolve()
    await Promise.resolve()

    // 若旧回调错误写入了 lastSaved*Fingerprint，下面同内容再次保存会被误跳过；
    // 正确 epoch 守卫下必须重新执行保存。
    mocks.saveReviewItems.mockResolvedValueOnce(undefined)
    mocks.saveChatHistory.mockResolvedValueOnce(undefined)
    mocks.reviewListener()?.({ items })
    mocks.chatListener()?.({ streamingContents: {}, conversations: convs, messages: msgs })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(mocks.saveReviewItems).toHaveBeenCalledTimes(2)
    expect(mocks.saveChatHistory).toHaveBeenCalledTimes(2)
    cleanup()
  })

  it("REV-030: flushAutoSave 跨越 epoch 重置后不写入过期指纹也不继续向旧项目写 chat", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/ProjectA" })
    mocks.reviewItems = [{ id: "r1" }]
    mocks.chatConvs = [{ id: "c1" }]
    mocks.chatMsgs = [{ id: "m1" }]
    let resolveReview!: () => void
    mocks.saveReviewItems.mockImplementationOnce(
      () => new Promise<void>((r) => { resolveReview = r }),
    )

    const cleanup = setupAutoSave()
    const flushing = flushAutoSave()
    runWithAutoSaveSuspended(() => {})
    resolveReview()
    await flushing

    // review 保存期间已发生重置，不应再把重置后的 chatStore 写向旧项目
    expect(mocks.saveChatHistory).not.toHaveBeenCalled()

    // 旧 review 指纹也未被写入：再次变更同内容仍应触发保存
    mocks.saveReviewItems.mockResolvedValueOnce(undefined)
    mocks.reviewListener()?.({ items: [{ id: "r1" }] })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mocks.saveReviewItems).toHaveBeenCalledTimes(2)
    cleanup()
  })
})

describe("W5A 增量指纹缓存与主线程性能", () => {
  it("2000 条未变消息在 10s checkpoint 与追加单条消息时复用 WeakMap 缓存，不做全量 JSON.stringify", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    const cleanup = setupAutoSave()

    const conv = {
      id: "c1",
      title: "长篇主线",
      createdAt: 1,
      updatedAt: 1,
      deAiMode: false,
      inputDraft: "",
    }
    const messages = Array.from({ length: 2000 }, (_, i) => ({
      id: `m-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: `第 ${i} 段正文内容`.repeat(20),
      timestamp: 1000 + i,
      conversationId: "c1",
    }))
    mocks.chatConvs = [conv]
    mocks.chatMsgs = messages
    mocks.chatStreaming = { c1: "streaming-token" }

    const stringifySpy = vi.spyOn(JSON, "stringify")
    try {
      // 1) 首次 10s checkpoint：计算 2000 条消息 + 1 个会话的摘要并落盘
      mocks.chatListener()?.({
        streamingContents: mocks.chatStreaming,
        conversations: mocks.chatConvs,
        messages: mocks.chatMsgs,
      })
      await vi.advanceTimersByTimeAsync(10_100)
      expect(mocks.saveChatHistory).toHaveBeenCalledTimes(1)

      // 2) 下一次 10s checkpoint（消息与会话均未变）：命中 WeakMap 缓存，零次 JSON.stringify 且跳过写盘
      stringifySpy.mockClear()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(stringifySpy).toHaveBeenCalledTimes(0)
      expect(mocks.saveChatHistory).toHaveBeenCalledTimes(1)

      // 3) 仅追加 1 条新消息（其余 2000 条保持引用不变）：仅对新增的 1 条消息调用 JSON.stringify，并触发落盘
      const appendedMsg = {
        id: "m-2000",
        role: "assistant",
        content: "新提交的章节段落",
        timestamp: 3000,
        conversationId: "c1",
      }
      mocks.chatMsgs = [...messages, appendedMsg]
      stringifySpy.mockClear()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(stringifySpy).toHaveBeenCalledTimes(1)
      expect(mocks.saveChatHistory).toHaveBeenCalledTimes(2)
    } finally {
      stringifySpy.mockRestore()
      cleanup()
    }
  })

  it("仅修改 conversation.inputDraft 时仍跳过写盘且不重复序列化海量消息", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    const cleanup = setupAutoSave()

    const conv1 = {
      id: "c1",
      title: "会话1",
      createdAt: 1,
      updatedAt: 1,
      deAiMode: false,
      inputDraft: "",
    }
    const messages = Array.from({ length: 500 }, (_, i) => ({
      id: `m-${i}`,
      role: "assistant",
      content: `历史消息 ${i}`,
      timestamp: i,
      conversationId: "c1",
    }))
    mocks.chatConvs = [conv1]
    mocks.chatMsgs = messages
    mocks.chatStreaming = {}

    const prevState = {
      streamingContents: {},
      conversations: [conv1],
      messages,
      maxHistoryMessages: 50,
    }
    mocks.chatListener()?.(prevState)
    await vi.advanceTimersByTimeAsync(2_100)
    expect(mocks.saveChatHistory).toHaveBeenCalledTimes(1)

    const stringifySpy = vi.spyOn(JSON, "stringify")
    try {
      // (a) 带 prevState：arePersistedConversationsEqual 识别仅 inputDraft 变更，直接早退
      const convDraftA = { ...conv1, inputDraft: "正在输入的草稿 A" }
      mocks.chatConvs = [convDraftA]
      mocks.chatListener()?.(
        {
          streamingContents: {},
          conversations: [convDraftA],
          messages,
          maxHistoryMessages: 50,
        },
        prevState,
      )
      await vi.advanceTimersByTimeAsync(2_500)
      expect(mocks.saveChatHistory).toHaveBeenCalledTimes(1)
      expect(stringifySpy.mock.calls.length).toBeLessThanOrEqual(2)

      // (b) 不带 prevState：computeChatFingerprint 仍排除 inputDraft 且消息全命中缓存
      stringifySpy.mockClear()
      const convDraftB = { ...conv1, inputDraft: "正在输入的草稿 B" }
      mocks.chatConvs = [convDraftB]
      mocks.chatListener()?.({
        streamingContents: {},
        conversations: [convDraftB],
        messages,
        maxHistoryMessages: 50,
      })
      await vi.advanceTimersByTimeAsync(2_500)
      expect(mocks.saveChatHistory).toHaveBeenCalledTimes(1)
      expect(stringifySpy).toHaveBeenCalledTimes(1)
    } finally {
      stringifySpy.mockRestore()
      cleanup()
    }
  })

  it("新增、不可变替换或原地修改 review item / message 均可靠改变指纹并触发保存", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    const cleanup = setupAutoSave()

    const r1 = { id: "r1", title: "冲突1", resolved: false, status: "open" }
    const r2 = { id: "r2", title: "冲突2", resolved: false, status: "open" }
    mocks.reviewItems = [r1, r2]
    mocks.reviewListener()?.({ items: mocks.reviewItems })
    await vi.advanceTimersByTimeAsync(1_100)
    expect(mocks.saveReviewItems).toHaveBeenCalledTimes(1)

    // 1) 不可变替换单条 item（仅重新序列化被替换的 1 条）
    const stringifySpy = vi.spyOn(JSON, "stringify")
    try {
      const r2Resolved = { ...r2, resolved: true, resolvedAction: "accept" }
      mocks.reviewItems = [r1, r2Resolved]
      mocks.reviewListener()?.({ items: mocks.reviewItems })
      await vi.advanceTimersByTimeAsync(1_100)
      expect(mocks.saveReviewItems).toHaveBeenCalledTimes(2)
      expect(stringifySpy).toHaveBeenCalledTimes(1)

      // 2) 原地修改标量字段 + 新数组引用：标量守卫检测到变化并重新触发保存
      stringifySpy.mockClear()
      r1.status = "dismissed"
      mocks.reviewItems = [r1, r2Resolved]
      mocks.reviewListener()?.({ items: mocks.reviewItems })
      await vi.advanceTimersByTimeAsync(1_100)
      expect(mocks.saveReviewItems).toHaveBeenCalledTimes(3)
      expect(stringifySpy).toHaveBeenCalledTimes(1)

      // 3) 原地修改消息 content 也能被检测并触发聊天保存
      const msg = { id: "m1", content: "初稿", timestamp: 1 }
      mocks.chatConvs = [{ id: "c1", title: "主线" }]
      mocks.chatMsgs = [msg]
      mocks.chatListener()?.({
        streamingContents: {},
        conversations: mocks.chatConvs,
        messages: mocks.chatMsgs,
      })
      await vi.advanceTimersByTimeAsync(2_100)
      expect(mocks.saveChatHistory).toHaveBeenCalledTimes(1)

      msg.content = "修订稿"
      mocks.chatMsgs = [msg]
      mocks.chatListener()?.({
        streamingContents: {},
        conversations: mocks.chatConvs,
        messages: mocks.chatMsgs,
      })
      await vi.advanceTimersByTimeAsync(2_100)
      expect(mocks.saveChatHistory).toHaveBeenCalledTimes(2)
    } finally {
      stringifySpy.mockRestore()
      cleanup()
    }
  })

  it("SEC-P1-2: 原地修改嵌套数组/对象（references/affectedPages/options）及 type/sourcePath/role/conversationId/createdAt 均可靠触发保存", async () => {
    mocks.getProject.mockReturnValue({ path: "E:/Novel" })
    const cleanup = setupAutoSave()
    try {
      // 1) Review item 原地修改 affectedPages、options 与 type/sourcePath/createdAt
      const reviewItem = {
        id: "r-sec",
        type: "consistency",
        sourcePath: "wiki/chapters/ch1.md",
        createdAt: 100,
        title: "设定冲突",
        affectedPages: ["wiki/characters/hero.md"],
        options: [{ id: "opt-1", label: "保留旧版" }],
      }
      mocks.reviewItems = [reviewItem]
      mocks.reviewListener()?.({ items: [reviewItem] })
      await vi.advanceTimersByTimeAsync(1_100)
      expect(mocks.saveReviewItems).toHaveBeenCalledTimes(1)

      // 嵌套数组原地 push
      reviewItem.affectedPages.push("wiki/chapters/ch2.md")
      mocks.reviewListener()?.({ items: [reviewItem] })
      await vi.advanceTimersByTimeAsync(1_100)
      expect(mocks.saveReviewItems).toHaveBeenCalledTimes(2)

      // 嵌套数组内对象属性原地修改
      reviewItem.options[0]!.label = "采用新版"
      mocks.reviewListener()?.({ items: [reviewItem] })
      await vi.advanceTimersByTimeAsync(1_100)
      expect(mocks.saveReviewItems).toHaveBeenCalledTimes(3)

      // sourcePath / type / createdAt 原地变更
      reviewItem.sourcePath = "wiki/chapters/ch2.md"
      mocks.reviewListener()?.({ items: [reviewItem] })
      await vi.advanceTimersByTimeAsync(1_100)
      expect(mocks.saveReviewItems).toHaveBeenCalledTimes(4)

      reviewItem.type = "style"
      mocks.reviewListener()?.({ items: [reviewItem] })
      await vi.advanceTimersByTimeAsync(1_100)
      expect(mocks.saveReviewItems).toHaveBeenCalledTimes(5)

      reviewItem.createdAt = 200
      mocks.reviewListener()?.({ items: [reviewItem] })
      await vi.advanceTimersByTimeAsync(1_100)
      expect(mocks.saveReviewItems).toHaveBeenCalledTimes(6)

      // 2) Chat message 原地修改 references、searchQueries、role 与 conversationId
      const chatMsg = {
        id: "m-sec",
        role: "assistant",
        conversationId: "c1",
        content: "回答正文",
        timestamp: 10,
        references: [{ path: "wiki/a.md", title: "A" }],
        searchQueries: ["灵剑"],
      }
      mocks.chatConvs = [{ id: "c1", title: "对话" }]
      mocks.chatMsgs = [chatMsg]
      mocks.chatListener()?.({
        streamingContents: {},
        conversations: mocks.chatConvs,
        messages: [chatMsg],
      })
      await vi.advanceTimersByTimeAsync(2_100)
      expect(mocks.saveChatHistory).toHaveBeenCalledTimes(1)

      chatMsg.references.push({ path: "wiki/b.md", title: "B" })
      mocks.chatListener()?.({
        streamingContents: {},
        conversations: mocks.chatConvs,
        messages: [chatMsg],
      })
      await vi.advanceTimersByTimeAsync(2_100)
      expect(mocks.saveChatHistory).toHaveBeenCalledTimes(2)

      chatMsg.searchQueries.push("宗门")
      mocks.chatListener()?.({
        streamingContents: {},
        conversations: mocks.chatConvs,
        messages: [chatMsg],
      })
      await vi.advanceTimersByTimeAsync(2_100)
      expect(mocks.saveChatHistory).toHaveBeenCalledTimes(3)

      chatMsg.role = "user"
      mocks.chatListener()?.({
        streamingContents: {},
        conversations: mocks.chatConvs,
        messages: [chatMsg],
      })
      await vi.advanceTimersByTimeAsync(2_100)
      expect(mocks.saveChatHistory).toHaveBeenCalledTimes(4)

      chatMsg.conversationId = "c2"
      mocks.chatListener()?.({
        streamingContents: {},
        conversations: mocks.chatConvs,
        messages: [chatMsg],
      })
      await vi.advanceTimersByTimeAsync(2_100)
      expect(mocks.saveChatHistory).toHaveBeenCalledTimes(5)
    } finally {
      cleanup()
    }
  })
})
