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
    store.startStreaming("conv-b")
    store.setStreamingContent("待刷 replace", "conv-b")

    runRegisteredProjectResetCallbacks()
    useChatStore.setState({ streamingContents: {} })

    vi.advanceTimersByTime(100)
    expect(useChatStore.getState().streamingContents).toEqual({})
    expect(useChatStore.getState().isAnyStreaming()).toBe(false)
  })
})

describe("DISC-003: guard stream mutations & finalizeStream for deleted or switched conversations", () => {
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

  it("drops late tokens and ignores finalizeStream after deleteConversation", () => {
    vi.useFakeTimers()
    const store = useChatStore.getState()
    const convA = store.createConversation()
    const convB = store.createConversation()

    store.startStreaming(convA)
    store.appendStreamToken("局部输出", convA)
    store.deleteConversation(convA)

    // 删除标签后到达的迟到 token、replace 与 finalize 均不得写入当前状态
    store.appendStreamToken("迟到 token", convA)
    store.setStreamingContent("迟到 replace", convA)
    vi.advanceTimersByTime(100)
    flushStreamTokens()
    store.finalizeStream("已停止生成。", undefined, convA)

    const state = useChatStore.getState()
    expect(state.conversations.map((c) => c.id)).toEqual([convB])
    expect(state.messages).toHaveLength(0)
    expect(state.streamingContents).toEqual({})
    expect(state.isConversationStreaming(convA)).toBe(false)
  })

  it("drops late tokens and ignores finalizeStream after switching to another project", () => {
    vi.useFakeTimers()
    const store = useChatStore.getState()
    const oldConv = store.createConversation()
    store.startStreaming(oldConv)
    store.appendStreamToken("旧项目片段", oldConv)

    // 模拟切换项目：触发 project-reset-registry 并重建新项目会话
    runRegisteredProjectResetCallbacks()
    useChatStore.setState({
      conversations: [],
      activeConversationId: null,
      messages: [],
      streamingContents: {},
    })
    const newConv = useChatStore.getState().createConversation()

    // 旧项目流迟到回调不得污染新项目
    useChatStore.getState().appendStreamToken("旧项目泄漏", oldConv)
    useChatStore.getState().setStreamingContent("旧项目泄漏2", oldConv)
    vi.advanceTimersByTime(100)
    flushStreamTokens()
    useChatStore.getState().finalizeStream("旧项目已停止生成。", undefined, oldConv)

    const state = useChatStore.getState()
    expect(state.conversations.map((c) => c.id)).toEqual([newConv])
    expect(state.messages).toHaveLength(0)
    expect(state.streamingContents).toEqual({})
  })

  it("still finalizes normally for an existing conversation", () => {
    const store = useChatStore.getState()
    const convId = store.createConversation()
    store.startStreaming(convId)
    store.appendStreamToken("正文内容", convId)
    store.finalizeStream("完整正文内容", undefined, convId)

    const state = useChatStore.getState()
    expect(state.streamingContents).toEqual({})
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].conversationId).toBe(convId)
    expect(state.messages[0].content).toBe("完整正文内容")
  })

  it("#140.7d: setConversations 仅在 activeConversationId 仍存在于新列表时保留 lastContextPack", () => {
    const store = useChatStore.getState()
    const convA = store.createConversation()
    const fakePack = { task: "pack-a" } as never
    store.setLastContextPack(fakePack)

    // activeConversationId 仍在列表内 → 保留 lastContextPack
    useChatStore.getState().setConversations([
      { id: convA, title: "A", createdAt: 1, updatedAt: 1, deAiMode: false },
    ])
    expect(useChatStore.getState().lastContextPack).toBe(fakePack)

    // 新列表不含 activeConversationId（如切书加载新列表）→ 清空陈旧 lastContextPack
    useChatStore.getState().setConversations([
      { id: "conv-other-book", title: "B", createdAt: 2, updatedAt: 2, deAiMode: false },
    ])
    expect(useChatStore.getState().lastContextPack).toBeNull()
  })
})
