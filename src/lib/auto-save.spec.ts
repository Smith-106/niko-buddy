import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { __resetLifecycleFlushesForTest, runLifecycleFlushes } from "./lifecycle-flush"

const mocks = vi.hoisted(() => {
  let reviewListener: ((state: { items: unknown[] }) => void) | null = null
  let chatListener: ((state: {
    streamingContents: Record<string, string>
    conversations: unknown[]
    messages: unknown[]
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

    mocks.reviewListener()?.({ items: [{ id: "1" }] })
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

    mocks.reviewListener()?.({ items: [{ id: "1" }] })
    await vi.advanceTimersByTimeAsync(500)
    mocks.reviewListener()?.({ items: [{ id: "2" }] })
    await vi.advanceTimersByTimeAsync(1_100)

    expect(mocks.saveReviewItems).toHaveBeenCalledTimes(1)
    expect(mocks.saveReviewItems).toHaveBeenCalledWith("E:/Novel", [{ id: "2" }])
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

    mocks.chatListener()?.({
      streamingContents: {},
      conversations: [{ id: "c1" }],
      messages: [{ id: "m1" }],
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
