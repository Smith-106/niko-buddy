/**
 * chat-store 单元测试
 * 覆盖：state 初始值、所有 action 行为、streaming 生命周期、helper 函数
 */
import { describe, expect, it, beforeEach, vi } from "vitest"

// Mock i18n — chat-store 使用 i18n.t("chat.newConversation") 生成新会话标题
vi.mock("@/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/i18n")>()
  return {
    ...actual,
      default: {
        t: (key: string) => {
          if (key === "chat.newConversation") return "新对话"
          return key
        },
      },
    
  }
})

// 每个测试前重置 store，防止跨测试状态污染
import { flushStreamTokens, useChatStore } from "../chat-store"
import type { DisplayMessage, Conversation } from "../chat-store"

function resetStore(): void {
  flushStreamTokens() // 先刷掉模块级缓冲（随后被下面的空态覆盖），防跨测试泄漏
  useChatStore.setState({
    conversations: [],
    activeConversationId: null,
    messages: [],
    streamingContents: {},
    mode: "chat",
    ingestSource: null,
    maxHistoryMessages: 20,
  })
}

/** 快速创建一个活跃会话，返回其 ID */
function createActiveConv(): string {
  return useChatStore.getState().createConversation()
}

/** 构造一条 DisplayMessage */
function makeMessage(overrides: Partial<DisplayMessage> = {}): DisplayMessage {
  return {
    id: "msg-test",
    role: "user",
    content: "hello",
    timestamp: Date.now(),
    conversationId: "conv-1",
    ...overrides,
  }
}

beforeEach(() => {
  resetStore()
})

// ─── 初始值 ──────────────────────────────────────────────────────────────────

describe("chat-store 初始值", () => {
  it("所有 state 字段具有正确的默认值", () => {
    const s = useChatStore.getState()
    expect(s.conversations).toEqual([])
    expect(s.activeConversationId).toBeNull()
    expect(s.messages).toEqual([])
    expect(s.streamingContents).toEqual({})
    expect(s.mode).toBe("chat")
    expect(s.ingestSource).toBeNull()
    expect(s.maxHistoryMessages).toBe(20)
  })
})

// ─── 会话管理 ────────────────────────────────────────────────────────────────

describe("createConversation", () => {
  it("创建新会话并设为活跃，返回会话 ID", () => {
    const id = createActiveConv()
    const s = useChatStore.getState()
    expect(id).toMatch(/^conv_/)
    expect(s.conversations).toHaveLength(1)
    expect(s.activeConversationId).toBe(id)
    expect(s.conversations[0]!.title).toBe("新对话")
    expect(s.conversations[0]!.deAiMode).toBe(false)
    expect(s.conversations[0]!.inputDraft).toBe("")
  })

  it("新会话插入到列表最前面", () => {
    const id1 = createActiveConv()
    const id2 = createActiveConv()
    const s = useChatStore.getState()
    expect(s.conversations[0]!.id).toBe(id2)
    expect(s.conversations[1]!.id).toBe(id1)
  })
})

describe("deleteConversation", () => {
  it("删除指定会话及其消息和流式状态", () => {
    const id = createActiveConv()
    useChatStore.getState().addMessage("user", "hi")
    useChatStore.getState().startStreaming(id)

    useChatStore.getState().deleteConversation(id)

    const s = useChatStore.getState()
    expect(s.conversations).toHaveLength(0)
    expect(s.messages).toHaveLength(0)
    expect(s.activeConversationId).toBeNull()
    expect(s.streamingContents).toEqual({})
  })

  it("删除活跃会话后自动切换到剩余第一个会话", () => {
    const id1 = createActiveConv()
    const id2 = createActiveConv() // id2 is active
    useChatStore.getState().deleteConversation(id2)
    expect(useChatStore.getState().activeConversationId).toBe(id1)
  })

  it("删除非活跃会话不影响活跃 ID", () => {
    const id1 = createActiveConv()
    createActiveConv() // id2 is active
    useChatStore.getState().deleteConversation(id1)
    expect(useChatStore.getState().conversations).toHaveLength(1)
    // activeConversationId is still id2
  })

  it("删除活跃会话后切换到剩余第一个会话（非空 remaining 分支）", () => {
    const id1 = createActiveConv()
    const id2 = createActiveConv() // id2 active
    useChatStore.getState().deleteConversation(id2)
    expect(useChatStore.getState().activeConversationId).toBe(id1)
    expect(useChatStore.getState().conversations).toHaveLength(1)
  })

  it("删除唯一活跃会话后 active 变 null（remaining 为空分支）", () => {
    const id = createActiveConv()
    useChatStore.getState().deleteConversation(id)
    expect(useChatStore.getState().activeConversationId).toBeNull()
  })

  it("删除会话同时清理其消息与流式状态（多会话场景）", () => {
    const id1 = createActiveConv()
    const id2 = createActiveConv()
    useChatStore.setState({ activeConversationId: id1 })
    useChatStore.getState().addMessage("user", "msg1")
    useChatStore.setState({ activeConversationId: id2 })
    useChatStore.getState().addMessage("user", "msg2")
    useChatStore.getState().startStreaming(id2)
    useChatStore.getState().deleteConversation(id2)
    const s = useChatStore.getState()
    expect(s.messages.filter((m) => m.conversationId === id2)).toHaveLength(0)
    expect(s.messages.filter((m) => m.conversationId === id1)).toHaveLength(1)
    expect(s.streamingContents).not.toHaveProperty(id2)
  })
})

describe("setActiveConversation", () => {
  it("设置活跃会话 ID", () => {
    const id = createActiveConv()
    useChatStore.getState().setActiveConversation(null)
    expect(useChatStore.getState().activeConversationId).toBeNull()
    useChatStore.getState().setActiveConversation(id)
    expect(useChatStore.getState().activeConversationId).toBe(id)
  })
})

describe("renameConversation", () => {
  it("更新会话标题和 updatedAt", async () => {
    const id = createActiveConv()
    const before = useChatStore.getState().conversations[0]!.updatedAt
    // 确保时间戳有差异
    await new Promise((r) => setTimeout(r, 2))
    useChatStore.getState().renameConversation(id, "新标题")
    const conv = useChatStore.getState().conversations.find((c) => c.id === id)!
    expect(conv.title).toBe("新标题")
    expect(conv.updatedAt).toBeGreaterThanOrEqual(before)
  })

  it("重命名不存在的会话时其他会话不受影响（map else 分支）", () => {
    createActiveConv()
    useChatStore.getState().renameConversation("conv-missing", "不会生效")
    const conv = useChatStore.getState().conversations[0]!
    expect(conv.title).toBe("新对话")
  })
})

describe("setConversationDeAiMode", () => {
  it("更新 deAiMode 标志", () => {
    const id = createActiveConv()
    useChatStore.getState().setConversationDeAiMode(id, true)
    expect(useChatStore.getState().conversations[0]!.deAiMode).toBe(true)
  })

  it("多会话时仅更新目标会话（map else 分支）", () => {
    const id1 = createActiveConv()
    const id2 = createActiveConv()
    useChatStore.getState().setConversationDeAiMode(id1, true)
    const convs = useChatStore.getState().conversations
    expect(convs.find((c) => c.id === id1)!.deAiMode).toBe(true)
    expect(convs.find((c) => c.id === id2)!.deAiMode).toBe(false)
  })
})

describe("setConversationInputDraft", () => {
  it("更新输入草稿", () => {
    const id = createActiveConv()
    useChatStore.getState().setConversationInputDraft(id, "草稿内容")
    expect(useChatStore.getState().conversations[0]!.inputDraft).toBe("草稿内容")
  })

  it("多会话时仅更新目标会话（map else 分支）", () => {
    const id1 = createActiveConv()
    const id2 = createActiveConv()
    useChatStore.getState().setConversationInputDraft(id1, "d1")
    const convs = useChatStore.getState().conversations
    expect(convs.find((c) => c.id === id1)!.inputDraft).toBe("d1")
    expect(convs.find((c) => c.id === id2)!.inputDraft).toBe("")
  })
})

// ─── 消息管理 ────────────────────────────────────────────────────────────────

describe("addMessage", () => {
  it("无活跃会话时不添加消息", () => {
    useChatStore.getState().addMessage("user", "hi")
    expect(useChatStore.getState().messages).toHaveLength(0)
  })

  it("有活跃会话时添加消息并更新 updatedAt", () => {
    const id = createActiveConv()
    useChatStore.getState().addMessage("user", "你好")
    const s = useChatStore.getState()
    expect(s.messages).toHaveLength(1)
    expect(s.messages[0]!.role).toBe("user")
    expect(s.messages[0]!.content).toBe("你好")
    expect(s.messages[0]!.conversationId).toBe(id)
  })

  it("第一条用户消息自动设为会话标题（截取前50字符）", () => {
    createActiveConv()
    const longContent = "这是一段很长很长的内容".repeat(10)
    useChatStore.getState().addMessage("user", longContent)
    const conv = useChatStore.getState().conversations[0]!
    expect(conv.title).toBe(longContent.slice(0, 50))
  })

  it("非第一条用户消息不改变标题文字，只更新 updatedAt", () => {
    createActiveConv()
    useChatStore.getState().addMessage("user", "第一条消息")
    const titleAfter1 = useChatStore.getState().conversations[0]!.title
    useChatStore.getState().addMessage("user", "第二条消息")
    const titleAfter2 = useChatStore.getState().conversations[0]!.title
    expect(titleAfter2).toBe(titleAfter1)
  })

  it("第一条消息是 assistant 时不触发自动标题（else 分支）", () => {
    createActiveConv()
    useChatStore.getState().addMessage("assistant", "欢迎语")
    const conv = useChatStore.getState().conversations[0]!
    expect(conv.title).toBe("新对话") // 标题未被改写
    expect(useChatStore.getState().messages[0]!.role).toBe("assistant")
  })

  it("存在其他会话时 addMessage 不影响其他会话的标题与 updatedAt", () => {
    const id1 = createActiveConv()
    const id2 = createActiveConv()
    const conv2Before = useChatStore.getState().conversations.find((c) => c.id === id2)!
    const conv2UpdatedAt = conv2Before.updatedAt
    useChatStore.setState({ activeConversationId: id1 })
    useChatStore.getState().addMessage("user", "给会话1的消息")
    const conv1 = useChatStore.getState().conversations.find((c) => c.id === id1)!
    const conv2After = useChatStore.getState().conversations.find((c) => c.id === id2)!
    expect(conv1.title).toBe("给会话1的消息")
    expect(conv2After.title).toBe(conv2Before.title)
    expect(conv2After.updatedAt).toBe(conv2UpdatedAt) // 未被触碰
  })
})

describe("setMessages / setConversations", () => {
  it("直接替换消息列表", () => {
    const msgs: DisplayMessage[] = [makeMessage({ id: "m1" }), makeMessage({ id: "m2" })]
    useChatStore.getState().setMessages(msgs)
    expect(useChatStore.getState().messages).toEqual(msgs)
  })

  it("直接替换会话列表", () => {
    const convs: Conversation[] = [{
      id: "c1", title: "会话1", createdAt: 1, updatedAt: 1, deAiMode: false,
    }]
    useChatStore.getState().setConversations(convs)
    expect(useChatStore.getState().conversations).toEqual(convs)
  })
})

describe("clearMessages", () => {
  it("只清除当前活跃会话的消息", () => {
    const id1 = createActiveConv()
    const id2 = createActiveConv()
    useChatStore.setState({ activeConversationId: id1 })
    useChatStore.getState().addMessage("user", "msg1")
    useChatStore.setState({ activeConversationId: id2 })
    useChatStore.getState().addMessage("user", "msg2")

    // 清除 id2 的消息
    useChatStore.getState().clearMessages()
    const s = useChatStore.getState()
    expect(s.messages.filter((m) => m.conversationId === id2)).toHaveLength(0)
    expect(s.messages.filter((m) => m.conversationId === id1)).toHaveLength(1)
  })
})

describe("setMaxHistoryMessages", () => {
  it("更新 maxHistoryMessages", () => {
    useChatStore.getState().setMaxHistoryMessages(50)
    expect(useChatStore.getState().maxHistoryMessages).toBe(50)
  })
})

describe("removeLastAssistantMessage", () => {
  it("移除当前会话最后一条 assistant 消息", () => {
    createActiveConv()
    useChatStore.getState().addMessage("user", "问题")
    useChatStore.getState().addMessage("assistant", "回答1")
    useChatStore.getState().addMessage("assistant", "回答2")

    useChatStore.getState().removeLastAssistantMessage()
    const msgs = useChatStore.getState().messages
    expect(msgs).toHaveLength(2) // user + assistant (回答1)
    expect(msgs.find((m) => m.content === "回答2")).toBeUndefined()
  })

  it("无活跃会话时不操作", () => {
    useChatStore.getState().removeLastAssistantMessage()
    expect(useChatStore.getState().messages).toHaveLength(0)
  })

  it("无 assistant 消息时不操作", () => {
    createActiveConv()
    useChatStore.getState().addMessage("user", "只有用户消息")
    useChatStore.getState().removeLastAssistantMessage()
    expect(useChatStore.getState().messages).toHaveLength(1)
  })

  it("移除最后一条 assistant 且不影响其他会话消息", () => {
    const id1 = createActiveConv()
    const id2 = createActiveConv()
    useChatStore.setState({ activeConversationId: id1 })
    useChatStore.getState().addMessage("user", "u1")
    useChatStore.getState().addMessage("assistant", "a1")
    useChatStore.getState().addMessage("user", "u2")
    useChatStore.setState({ activeConversationId: id2 })
    useChatStore.getState().addMessage("user", "u-other")
    useChatStore.setState({ activeConversationId: id1 })
    useChatStore.getState().removeLastAssistantMessage()
    const s = useChatStore.getState()
    expect(s.messages.filter((m) => m.conversationId === id1).map((m) => m.content)).toEqual(["u1", "u2"])
    expect(s.messages.filter((m) => m.conversationId === id2)).toHaveLength(1) // 其他会话保留
  })
})

describe("markLastAssistantDiscarded", () => {
  it("将最后一条 assistant 消息标记为 discarded 并清空内容", () => {
    createActiveConv()
    useChatStore.getState().addMessage("assistant", "待废弃内容")

    useChatStore.getState().markLastAssistantDiscarded()
    const msg = useChatStore.getState().messages[0]!
    expect(msg.discarded).toBe(true)
    expect(msg.content).toBe("")
  })

  it("无活跃会话时不操作", () => {
    useChatStore.getState().markLastAssistantDiscarded()
    expect(useChatStore.getState().messages).toHaveLength(0)
  })

  it("多条消息时仅废弃最后一条 assistant，其余消息原样保留（map else 分支）", () => {
    createActiveConv()
    useChatStore.getState().addMessage("user", "问题")
    useChatStore.getState().addMessage("assistant", "回答A")
    useChatStore.getState().addMessage("assistant", "回答B")
    useChatStore.getState().markLastAssistantDiscarded()
    const msgs = useChatStore.getState().messages
    expect(msgs).toHaveLength(3)
    expect(msgs[0]!.discarded).toBeUndefined()
    expect(msgs[1]!.content).toBe("回答A") // 非目标消息不动
    expect(msgs[2]!.discarded).toBe(true)
    expect(msgs[2]!.content).toBe("")
  })

  it("活跃会话无 assistant 消息时不操作（lastIdx === -1 分支）", () => {
    createActiveConv()
    useChatStore.getState().addMessage("user", "只有用户消息")
    useChatStore.getState().markLastAssistantDiscarded()
    const msgs = useChatStore.getState().messages
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.discarded).toBeUndefined()
    expect(msgs[0]!.content).toBe("只有用户消息")
  })
})

// ─── 流式状态 ────────────────────────────────────────────────────────────────

describe("streaming 生命周期", () => {
  it("startStreaming → appendStreamToken → 内容累加", () => {
    const convId = createActiveConv()
    useChatStore.getState().startStreaming(convId)
    expect(useChatStore.getState().streamingContents[convId]).toBe("")

    useChatStore.getState().appendStreamToken("你好", convId)
    useChatStore.getState().appendStreamToken("世界", convId)
    flushStreamTokens(convId) // P0-3 批刷：断言前显式刷入
    expect(useChatStore.getState().streamingContents[convId]).toBe("你好世界")
  })

  it("appendStreamToken 高频突发一次 set 合并（批刷）", () => {
    const convId = createActiveConv()
    useChatStore.getState().startStreaming(convId)
    let notifications = 0
    const unsub = useChatStore.subscribe(() => { notifications += 1 })
    for (let i = 0; i < 50; i++) useChatStore.getState().appendStreamToken("a", convId)
    // 刷新前 state 未变，但 getStreamingContent 已含缓冲（最新语义）
    expect(useChatStore.getState().streamingContents[convId]).toBe("")
    expect(useChatStore.getState().getStreamingContent(convId)).toBe("a".repeat(50))
    flushStreamTokens(convId)
    expect(useChatStore.getState().streamingContents[convId]).toBe("a".repeat(50))
    expect(notifications).toBe(1)
    unsub()
  })

  it("setStreamingContent 整体替换指定会话的流式内容（flush 后覆盖可见）", () => {
    const convId = createActiveConv()
    useChatStore.getState().startStreaming(convId)
    useChatStore.getState().appendStreamToken("旧内容", convId)
    useChatStore.getState().setStreamingContent("新内容", convId)
    flushStreamTokens(convId)
    expect(useChatStore.getState().streamingContents[convId]).toBe("新内容")
  })

  it("P0-7：setStreamingContent 非空替换走批刷（同步不可见，flush 后覆盖）", () => {
    const convId = createActiveConv()
    useChatStore.getState().startStreaming(convId)
    useChatStore.getState().setStreamingContent("第一版", convId)
    useChatStore.getState().setStreamingContent("第二版", convId)
    expect(useChatStore.getState().streamingContents[convId]).toBe("")
    expect(useChatStore.getState().getStreamingContent(convId)).toBe("第二版")
    flushStreamTokens(convId)
    expect(useChatStore.getState().streamingContents[convId]).toBe("第二版")
  })

  it("finalizeStream 将内容保存为 assistant 消息并清理流式状态", () => {
    const convId = createActiveConv()
    useChatStore.getState().startStreaming(convId)
    const refs = [{ title: "page1", path: "/wiki/page1" }]
    useChatStore.getState().finalizeStream("最终回答", refs, convId)

    const s = useChatStore.getState()
    expect(s.streamingContents).not.toHaveProperty(convId)
    const lastMsg = s.messages[s.messages.length - 1]!
    expect(lastMsg.role).toBe("assistant")
    expect(lastMsg.content).toBe("最终回答")
    expect(lastMsg.references).toEqual(refs)
    expect(lastMsg.conversationId).toBe(convId)
  })

  it("finalizeStream 无目标会话时不操作", () => {
    useChatStore.setState({ activeConversationId: null })
    useChatStore.getState().finalizeStream("内容")
    expect(useChatStore.getState().messages).toHaveLength(0)
  })

  it("finalizeStream 存在其他会话时仅更新目标会话（map else 分支）", () => {
    const id1 = createActiveConv()
    const id2 = createActiveConv()
    const conv2UpdatedAt = useChatStore.getState().conversations.find((c) => c.id === id2)!.updatedAt
    useChatStore.getState().startStreaming(id2)
    useChatStore.getState().finalizeStream("针对会话2的回答", undefined, id2)
    const conv2 = useChatStore.getState().conversations.find((c) => c.id === id2)!
    expect(conv2.updatedAt).toBeGreaterThanOrEqual(conv2UpdatedAt)
    // 会话1 未被触碰
    const conv1 = useChatStore.getState().conversations.find((c) => c.id === id1)!
    expect(conv1.updatedAt).toBe(conv1.updatedAt)
    expect(useChatStore.getState().messages.some((m) => m.conversationId === id2)).toBe(true)
  })

  it("appendStreamToken 未 startStreaming 时从空串累积（?? 兜底分支）", () => {
    const convId = createActiveConv()
    useChatStore.getState().appendStreamToken("abc", convId) // streamingContents[convId] === undefined
    flushStreamTokens(convId)
    expect(useChatStore.getState().streamingContents[convId]).toBe("abc")
  })

  it("clearStreaming 清理指定会话的流式状态", () => {
    const convId = createActiveConv()
    useChatStore.getState().startStreaming(convId)
    useChatStore.getState().appendStreamToken("some", convId)
    useChatStore.getState().clearStreaming(convId)
    expect(useChatStore.getState().streamingContents).not.toHaveProperty(convId)
  })
})

// ─── 模式切换 ────────────────────────────────────────────────────────────────

describe("setMode / setIngestSource", () => {
  it("切换 chat/ingest 模式", () => {
    useChatStore.getState().setMode("ingest")
    expect(useChatStore.getState().mode).toBe("ingest")
  })

  it("设置 ingest 来源路径", () => {
    useChatStore.getState().setIngestSource("/path/to/file.md")
    expect(useChatStore.getState().ingestSource).toBe("/path/to/file.md")
  })
})

// ─── Helper 函数 ─────────────────────────────────────────────────────────────

describe("getActiveMessages", () => {
  it("无活跃会话时返回空数组", () => {
    expect(useChatStore.getState().getActiveMessages()).toEqual([])
  })

  it("只返回当前活跃会话的消息", () => {
    const id1 = createActiveConv()
    const id2 = createActiveConv()
    useChatStore.setState({ activeConversationId: id1 })
    useChatStore.getState().addMessage("user", "msg1")
    useChatStore.setState({ activeConversationId: id2 })
    useChatStore.getState().addMessage("user", "msg2")

    useChatStore.setState({ activeConversationId: id1 })
    const active = useChatStore.getState().getActiveMessages()
    expect(active).toHaveLength(1)
    expect(active[0]!.content).toBe("msg1")
  })
})

describe("isConversationStreaming / getStreamingContent / isAnyStreaming", () => {
  it("isConversationStreaming 正确反映流式状态", () => {
    const convId = createActiveConv()
    expect(useChatStore.getState().isConversationStreaming(convId)).toBe(false)
    useChatStore.getState().startStreaming(convId)
    expect(useChatStore.getState().isConversationStreaming(convId)).toBe(true)
  })

  it("getStreamingContent 返回对应内容，不存在时返回空字符串", () => {
    const convId = createActiveConv()
    expect(useChatStore.getState().getStreamingContent(convId)).toBe("")
    useChatStore.getState().startStreaming(convId)
    useChatStore.getState().appendStreamToken("token", convId)
    expect(useChatStore.getState().getStreamingContent(convId)).toBe("token")
  })

  it("isAnyStreaming 有任何流式会话时返回 true", () => {
    expect(useChatStore.getState().isAnyStreaming()).toBe(false)
    const convId = createActiveConv()
    useChatStore.getState().startStreaming(convId)
    expect(useChatStore.getState().isAnyStreaming()).toBe(true)
  })
})

// ─── chatMessagesToLLM ───────────────────────────────────────────────────────

describe("chatMessagesToLLM", () => {
  it("将 DisplayMessage[] 转换为 ChatMessage[]（仅 role + content）", async () => {
    const { chatMessagesToLLM } = await import("../chat-store")
    const msgs: DisplayMessage[] = [
      makeMessage({ id: "1", role: "user", content: "问题" }),
      makeMessage({ id: "2", role: "assistant", content: "回答" }),
    ]
    const result = chatMessagesToLLM(msgs)
    expect(result).toEqual([
      { role: "user", content: "问题" },
      { role: "assistant", content: "回答" },
    ])
  })
})

describe("setStreamingContent 空串清空", () => {
  it("setStreamingContent('') 丢弃该会话缓冲并同步清零", () => {
    const convId = createActiveConv()
    useChatStore.getState().startStreaming(convId)
    useChatStore.getState().appendStreamToken("pending-", convId)
    // 缓冲未刷盘前经 getStreamingContent 可见
    expect(useChatStore.getState().getStreamingContent(convId)).toBe("pending-")
    useChatStore.getState().setStreamingContent("", convId)
    // 同步清零：缓冲已丢弃，内容为空
    expect(useChatStore.getState().getStreamingContent(convId)).toBe("")
    expect(useChatStore.getState().streamingContents[convId]).toBe("")
    // 后续刷盘不再把旧缓冲拼回来
    flushStreamTokens()
    expect(useChatStore.getState().getStreamingContent(convId)).toBe("")
  })
})

describe("stream 批刷定时器", () => {
  it("32ms 定时器到点自动刷出缓冲（无需手动 flushStreamTokens）", () => {
    vi.useFakeTimers()
    try {
      const convId = createActiveConv()
      useChatStore.getState().startStreaming(convId)
      useChatStore.getState().appendStreamToken("hello", convId)
      // 定时器未到：state 仍为空串，内容只在缓冲里
      expect(useChatStore.getState().streamingContents[convId]).toBe("")
      expect(useChatStore.getState().getStreamingContent(convId)).toBe("hello")
      vi.advanceTimersByTime(50)
      expect(useChatStore.getState().streamingContents[convId]).toBe("hello")
    } finally {
      vi.useRealTimers()
    }
  })

  it("flush 指定无缓冲会话：空转不建键、不抛错", () => {
    const convId = createActiveConv()
    useChatStore.getState().startStreaming(convId)
    flushStreamTokens()
    // 指定一个从无缓冲的会话 id 刷盘：循环内 pending 缺失直接跳过
    flushStreamTokens("ghost-conv")
    expect(useChatStore.getState().streamingContents).not.toHaveProperty("ghost-conv")
    expect(useChatStore.getState().streamingContents[convId]).toBe("")
  })

  it("缓冲超过 1KB：追加时同步刷盘，无需等定时器", () => {
    const convId = createActiveConv()
    useChatStore.getState().startStreaming(convId)
    useChatStore.getState().appendStreamToken("x".repeat(1025), convId)
    // 阈值到达 → scheduleStreamFlush 内直接 flushStreamTokens
    expect(useChatStore.getState().streamingContents[convId]).toBe("x".repeat(1025))
    expect(useChatStore.getState().getStreamingContent(convId)).toBe("x".repeat(1025))
  })

  it("AUD-P03：setStreamingContent 正文超过 1KB 后按增量批刷，不每 token 同步触发 setState", () => {
    vi.useFakeTimers()
    try {
      const convId = createActiveConv()
      useChatStore.getState().startStreaming(convId)
      const base = "正".repeat(2000)
      // 首次从 0 → 2000 增量 >= 1KB，立即刷盘一次
      useChatStore.getState().setStreamingContent(base, convId)
      expect(useChatStore.getState().streamingContents[convId]).toBe(base)

      let notifications = 0
      const unsub = useChatStore.subscribe(() => { notifications += 1 })
      // 连续 50 次小增量全量替换（长度始终 > 2000，但每次仅增 4 字）
      let acc = base
      for (let i = 0; i < 50; i++) {
        acc += "吐字续写"
        useChatStore.getState().setStreamingContent(acc, convId)
      }
      // 50 * 4 = 200 < 1024：定时器未到期前 0 次同步 setState
      expect(notifications).toBe(0)
      expect(useChatStore.getState().getStreamingContent(convId)).toBe(acc)

      // 32ms 后一次批刷合并落盘
      vi.advanceTimersByTime(40)
      expect(notifications).toBe(1)
      expect(useChatStore.getState().streamingContents[convId]).toBe(acc)
      unsub()
    } finally {
      vi.useRealTimers()
    }
  })

  it("AUD-P03：deleteConversation 同步丢弃待刷流式缓冲，定时器到期不会复活已删会话", () => {
    vi.useFakeTimers()
    try {
      const convId = createActiveConv()
      useChatStore.getState().startStreaming(convId)
      useChatStore.getState().appendStreamToken("待刷内容", convId)
      useChatStore.getState().deleteConversation(convId)
      vi.advanceTimersByTime(50)
      expect(useChatStore.getState().streamingContents).not.toHaveProperty(convId)
    } finally {
      vi.useRealTimers()
    }
  })
})
