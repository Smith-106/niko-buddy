/** C4 冒烟覆盖 + REV2-024 流式缓冲跨项目隔离回归：src/stores/chat-store.ts */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { runRegisteredProjectResetCallbacks } from "@/lib/project-reset-registry"
import {
  chatMessagesToLLM,
  flushStreamTokens,
  resetPendingStreamBuffers,
  useChatStore,
} from "./chat-store"

describe("chat-store.ts smoke", () => {
  it("exports useChatStore", () => {
    expect(useChatStore).toBeDefined()
  })
  it("exports chatMessagesToLLM", () => {
    expect(chatMessagesToLLM).toBeDefined()
  })
})

describe("REV2-024: resetPendingStreamBuffers & project-reset-registry integration", () => {
  beforeEach(() => {
    resetPendingStreamBuffers()
    useChatStore.setState({
      conversations: [],
      inputDraftsById: {},
      activeConversationId: null,
      messages: [],
      streamingContents: {},
      mode: "chat",
      ingestSource: null,
      lastContextPack: null,
    })
  })

  afterEach(() => {
    resetPendingStreamBuffers()
    vi.useRealTimers()
  })

  it("synchronously cancels 32ms streamFlushTimer and clears append/replace pending buffers", () => {
    vi.useFakeTimers()
    const store = useChatStore.getState()
    store.startStreaming("conv-proj-a-append")
    store.appendStreamToken("项目 A 机密流式输出", "conv-proj-a-append")
    store.startStreaming("conv-proj-a-replace")
    store.setStreamingContent("项目 A 深度替换内容", "conv-proj-a-replace")

    expect(useChatStore.getState().isConversationStreaming("conv-proj-a-append")).toBe(true)
    expect(useChatStore.getState().isConversationStreaming("conv-proj-a-replace")).toBe(true)

    resetPendingStreamBuffers()
    useChatStore.setState({ streamingContents: {} })

    // 推进远超 32ms 批刷窗口并显式触发 flush，确认旧项目缓冲绝不回流
    vi.advanceTimersByTime(200)
    flushStreamTokens()

    const state = useChatStore.getState()
    expect(state.streamingContents).toEqual({})
    expect(state.isAnyStreaming()).toBe(false)
    expect(state.isConversationStreaming("conv-proj-a-append")).toBe(false)
    expect(state.isConversationStreaming("conv-proj-a-replace")).toBe(false)
    expect(state.getStreamingContent("conv-proj-a-append")).toBe("")
    expect(state.getStreamingContent("conv-proj-a-replace")).toBe("")
  })

  it("clears pending stream buffers automatically via runRegisteredProjectResetCallbacks()", () => {
    vi.useFakeTimers()
    const store = useChatStore.getState()
    store.startStreaming("conv-a")
    store.appendStreamToken("待刷 token", "conv-a")
    store.setStreamingContent("待刷 replace", "conv-b")

    runRegisteredProjectResetCallbacks()
    useChatStore.setState({ streamingContents: {} })

    vi.advanceTimersByTime(100)
    expect(useChatStore.getState().streamingContents).toEqual({})
    expect(useChatStore.getState().isAnyStreaming()).toBe(false)
  })
})
