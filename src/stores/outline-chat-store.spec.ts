// SPDX-License-Identifier: MIT
// outline-chat-store 全口径覆盖：会话/消息/流式/磁盘持久化
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Mock } from "vitest"

// 可变的 wiki project 引用（vi.hoisted 允许工厂读取）
const mockWiki = vi.hoisted(() => ({
  project: null as { path: string } | null,
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: {
        getState: () => mockWiki,
      },
    
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: vi.fn(),
      writeFileAtomic: vi.fn(),
      createDirectory: vi.fn(),
    
  }
})

import { runRegisteredProjectResetCallbacks } from "@/lib/project-reset-registry"
import {
  flushStreamingContent,
  resetOutlineChatStreamBuffers,
  useOutlineChatStore,
} from "./outline-chat-store"
import { readFile, writeFileAtomic, createDirectory } from "@/commands/fs"

const DISK_PATH = "E:/Novel/.niko-buddy/outline-chats.json"
const PARENT_DIR = "E:/Novel/.niko-buddy"

/** 等待 fire-and-forget 的 saveToDisk 异步链（createDirectory → writeFileAtomic）完成 */
async function flushAsync(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0))
}

beforeEach(() => {
  flushStreamingContent() // 清模块级待刷定时器，防跨用例泄漏
  mockWiki.project = { path: "E:\\Novel" } // 反斜杠路径 → normalizePath 转正斜杠
  ;(readFile as Mock).mockReset()
  ;(writeFileAtomic as Mock).mockReset()
  ;(createDirectory as Mock).mockReset()
  ;(readFile as Mock).mockResolvedValue('{"conversations":[],"activeConversationId":null}')
  ;(writeFileAtomic as Mock).mockResolvedValue(undefined)
  ;(createDirectory as Mock).mockResolvedValue(undefined)
  useOutlineChatStore.setState({
    conversations: [],
    activeConversationId: null,
    streamingContent: "",
    isStreaming: false,
    loaded: false,
    loadedProjectPath: null,
    loadError: null,
    saveError: null,
  })
})

describe("outline chat store — 初始状态", () => {
  it("默认字段正确", () => {
    const s = useOutlineChatStore.getState()
    expect(s.conversations).toEqual([])
    expect(s.activeConversationId).toBeNull()
    expect(s.streamingContent).toBe("")
    expect(s.isStreaming).toBe(false)
    expect(s.loaded).toBe(false)
  })
})

describe("outline chat store — 会话管理", () => {
  it("createConversation 创建会话、设为活跃、写入磁盘（已加载态）", async () => {
    useOutlineChatStore.setState({ loaded: true, loadedProjectPath: "E:/Novel" })
    const id = useOutlineChatStore.getState().createConversation()
    await flushAsync()
    const s = useOutlineChatStore.getState()
    expect(id).toMatch(/^[0-9a-f-]{36}$/) // uuid
    expect(s.conversations).toHaveLength(1)
    expect(s.conversations[0]!.id).toBe(id)
    expect(s.conversations[0]!.title).toMatch(/^大纲对话 \d{2}:\d{2}$/)
    expect(s.conversations[0]!.createdAt).toBeGreaterThan(0)
    expect(s.conversations[0]!.messages).toEqual([])
    expect(s.activeConversationId).toBe(id)
    // 磁盘持久化
    expect(createDirectory).toHaveBeenCalledWith(PARENT_DIR)
    expect(writeFileAtomic).toHaveBeenCalledTimes(1)
    const [path, content] = (writeFileAtomic as Mock).mock.calls[0]!
    expect(path).toBe(DISK_PATH)
    expect(JSON.parse(content as string).conversations[0].id).toBe(id)
  })

  it("ISSUE-195.5: 首次异步加载完成前 createConversation / saveToDisk 禁止覆写 outline-chats.json", async () => {
    // beforeEach 默认 loaded=false, loadedProjectPath=null
    const id = useOutlineChatStore.getState().createConversation()
    await flushAsync()
    expect(useOutlineChatStore.getState().conversations).toHaveLength(1)
    expect(useOutlineChatStore.getState().activeConversationId).toBe(id)
    expect(createDirectory).not.toHaveBeenCalled()
    expect(writeFileAtomic).not.toHaveBeenCalled()

    await useOutlineChatStore.getState().saveToDisk()
    expect(createDirectory).not.toHaveBeenCalled()
    expect(writeFileAtomic).not.toHaveBeenCalled()
  })

  it("ISSUE-195.5: loadedProjectPath 与当前项目不匹配或在 createDirectory 期间切换项目时禁止写入", async () => {
    useOutlineChatStore.setState({ loaded: true, loadedProjectPath: "E:/OtherNovel" })
    await useOutlineChatStore.getState().saveToDisk()
    expect(createDirectory).not.toHaveBeenCalled()
    expect(writeFileAtomic).not.toHaveBeenCalled()

    // createDirectory 挂起期间切换项目：唤醒后不得写出旧项目内容
    let resolveMkdir!: () => void
    ;(createDirectory as Mock).mockImplementationOnce(
      () =>
        new Promise<void>((res) => {
          resolveMkdir = res
        }),
    )
    useOutlineChatStore.setState({ loaded: true, loadedProjectPath: "E:/Novel" })
    const savePromise = useOutlineChatStore.getState().saveToDisk()
    mockWiki.project = { path: "E:/NovelB" }
    resolveMkdir()
    await savePromise
    expect(writeFileAtomic).not.toHaveBeenCalled()
  })

  it("createConversation 新会话置顶", () => {
    useOutlineChatStore.getState().createConversation()
    useOutlineChatStore.getState().createConversation()
    const convs = useOutlineChatStore.getState().conversations
    expect(convs).toHaveLength(2)
    expect(convs[0]!.createdAt).toBeGreaterThanOrEqual(convs[1]!.createdAt)
  })

  it("setActiveConversation 设置/清空活跃会话", () => {
    const id = useOutlineChatStore.getState().createConversation()
    useOutlineChatStore.getState().setActiveConversation(null)
    expect(useOutlineChatStore.getState().activeConversationId).toBeNull()
    useOutlineChatStore.getState().setActiveConversation(id)
    expect(useOutlineChatStore.getState().activeConversationId).toBe(id)
  })

  it("addMessage 追加到指定会话并持久化，不影响其他会话", async () => {
    useOutlineChatStore.setState({ loaded: true, loadedProjectPath: "E:/Novel" })
    const id1 = useOutlineChatStore.getState().createConversation()
    const id2 = useOutlineChatStore.getState().createConversation()
    useOutlineChatStore.getState().addMessage(id2, { id: "m1", role: "user", content: "你好" })
    await flushAsync()
    const conv2 = useOutlineChatStore.getState().conversations.find((c) => c.id === id2)!
    expect(conv2.messages).toHaveLength(1)
    expect(conv2.messages[0]!.content).toBe("你好")
    const conv1 = useOutlineChatStore.getState().conversations.find((c) => c.id === id1)!
    expect(conv1.messages).toEqual([])
    expect(writeFileAtomic).toHaveBeenCalled()
  })

  it("deleteConversation 删除活跃会话时清空活跃 ID 并持久化", async () => {
    useOutlineChatStore.setState({ loaded: true, loadedProjectPath: "E:/Novel" })
    const id = useOutlineChatStore.getState().createConversation()
    await flushAsync()
    ;(writeFileAtomic as Mock).mockClear()
    useOutlineChatStore.getState().deleteConversation(id)
    await flushAsync()
    const s = useOutlineChatStore.getState()
    expect(s.conversations).toEqual([])
    expect(s.activeConversationId).toBeNull()
    expect(writeFileAtomic).toHaveBeenCalled()
  })

  it("deleteConversation 删除非活跃会话时保留活跃 ID", async () => {
    useOutlineChatStore.setState({ loaded: true, loadedProjectPath: "E:/Novel" })
    const id1 = useOutlineChatStore.getState().createConversation()
    const id2 = useOutlineChatStore.getState().createConversation() // active = id2
    await flushAsync()
    ;(writeFileAtomic as Mock).mockClear()
    useOutlineChatStore.getState().deleteConversation(id1)
    await flushAsync()
    const s = useOutlineChatStore.getState()
    expect(s.conversations).toHaveLength(1)
    expect(s.activeConversationId).toBe(id2)
  })

  it("removeLastMessage 移除会话最后一条消息", () => {
    const id = useOutlineChatStore.getState().createConversation()
    useOutlineChatStore.getState().addMessage(id, { id: "a", role: "user", content: "A" })
    useOutlineChatStore.getState().addMessage(id, { id: "b", role: "assistant", content: "B" })
    useOutlineChatStore.getState().removeLastMessage(id)
    const msgs = useOutlineChatStore.getState().conversations[0]!.messages
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.content).toBe("A")
  })

  it("removeLastMessage 空会话调用 slice(0,-1) 保持为空", () => {
    const id = useOutlineChatStore.getState().createConversation()
    useOutlineChatStore.getState().removeLastMessage(id)
    expect(useOutlineChatStore.getState().conversations[0]!.messages).toEqual([])
  })

  it("removeLastMessage 多会话时仅影响目标会话（map else 分支）", () => {
    const id1 = useOutlineChatStore.getState().createConversation()
    const id2 = useOutlineChatStore.getState().createConversation()
    useOutlineChatStore.getState().addMessage(id2, { id: "m1", role: "user", content: "A" })
    useOutlineChatStore.getState().addMessage(id2, { id: "m2", role: "user", content: "B" })
    useOutlineChatStore.getState().removeLastMessage(id2)
    const conv1 = useOutlineChatStore.getState().conversations.find((c) => c.id === id1)!
    const conv2 = useOutlineChatStore.getState().conversations.find((c) => c.id === id2)!
    expect(conv1.messages).toEqual([])
    expect(conv2.messages).toHaveLength(1)
    expect(conv2.messages[0]!.content).toBe("A")
  })
})

describe("outline chat store — replaceLastAssistant", () => {
  it("最后一条是 assistant 时替换内容与 sources，并按首条用户消息派生标题", () => {
    const id = useOutlineChatStore.getState().createConversation()
    useOutlineChatStore.getState().addMessage(id, { id: "u", role: "user", content: "帮我写大纲" })
    useOutlineChatStore.getState().addMessage(id, { id: "a1", role: "assistant", content: "旧回答" })
    useOutlineChatStore.getState().replaceLastAssistant(id, "新回答", ["src1.md"])
    const conv = useOutlineChatStore.getState().conversations[0]!
    expect(conv.messages).toHaveLength(2)
    const last = conv.messages[1]!
    expect(last.content).toBe("新回答")
    expect(last.sources).toEqual(["src1.md"])
    // 标题 = 首条用户消息前 20 字
    expect(conv.title).toBe("帮我写大纲")
  })

  it("首条用户消息超过 20 字时标题截断加省略号", () => {
    const id = useOutlineChatStore.getState().createConversation()
    const long = "一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十"
    useOutlineChatStore.getState().addMessage(id, { id: "u", role: "user", content: long })
    useOutlineChatStore.getState().replaceLastAssistant(id, "回答")
    const conv = useOutlineChatStore.getState().conversations[0]!
    expect(conv.title).toBe(`${long.slice(0, 20)}...`)
  })

  it("最后一条不是 assistant 时追加新 assistant 消息", () => {
    const id = useOutlineChatStore.getState().createConversation()
    useOutlineChatStore.getState().addMessage(id, { id: "u", role: "user", content: "提问" })
    useOutlineChatStore.getState().replaceLastAssistant(id, "第一次回答")
    const conv = useOutlineChatStore.getState().conversations[0]!
    expect(conv.messages).toHaveLength(2)
    expect(conv.messages[1]!.role).toBe("assistant")
    expect(conv.messages[1]!.content).toBe("第一次回答")
    expect(conv.messages[1]!.id).toMatch(/^[0-9a-f-]{36}$/)
    // 再次调用：最后一条已是 assistant → 替换
    useOutlineChatStore.getState().replaceLastAssistant(id, "第二次回答")
    const conv2 = useOutlineChatStore.getState().conversations[0]!
    expect(conv2.messages).toHaveLength(2)
    expect(conv2.messages[1]!.content).toBe("第二次回答")
  })

  it("空会话直接追加 assistant（lastIdx < 0 分支）", () => {
    const id = useOutlineChatStore.getState().createConversation()
    useOutlineChatStore.getState().replaceLastAssistant(id, "直接回答")
    const conv = useOutlineChatStore.getState().conversations[0]!
    expect(conv.messages).toHaveLength(1)
    expect(conv.messages[0]!.role).toBe("assistant")
    // 无用户消息 → 标题保持原样
    expect(conv.title).toMatch(/^大纲对话 /)
  })

  it("多会话时 replaceLastAssistant 仅影响目标会话（map 提前返回分支）", async () => {
    const id1 = useOutlineChatStore.getState().createConversation()
    const id2 = useOutlineChatStore.getState().createConversation()
    await flushAsync()
    useOutlineChatStore.getState().addMessage(id2, { id: "m1", role: "user", content: "目标会话消息" })
    useOutlineChatStore.getState().replaceLastAssistant(id2, "目标回答")
    await flushAsync()
    const conv1 = useOutlineChatStore.getState().conversations.find((c) => c.id === id1)!
    const conv2 = useOutlineChatStore.getState().conversations.find((c) => c.id === id2)!
    expect(conv1.messages).toEqual([]) // 未命中 → return c
    expect(conv2.messages).toHaveLength(2)
    expect(conv2.messages[1]!.content).toBe("目标回答")
  })
})

describe("outline chat store — 流式状态", () => {
  it("setStreamingContent / setIsStreaming（显式 flush 后可见）", () => {
    useOutlineChatStore.getState().setStreamingContent("正在生成…")
    flushStreamingContent()
    useOutlineChatStore.getState().setIsStreaming(true)
    const s = useOutlineChatStore.getState()
    expect(s.streamingContent).toBe("正在生成…")
    expect(s.isStreaming).toBe(true)
  })

  it("P0-4：高频 set 批刷（同步不可见，flush 后取最新）", () => {
    const { setStreamingContent } = useOutlineChatStore.getState()
    setStreamingContent("a")
    setStreamingContent("ab")
    setStreamingContent("abc")
    expect(useOutlineChatStore.getState().streamingContent).toBe("")
    flushStreamingContent()
    expect(useOutlineChatStore.getState().streamingContent).toBe("abc")
  })

  it("P0-4：\"\" 重置丢弃待刷内容并同步清零", () => {
    const { setStreamingContent } = useOutlineChatStore.getState()
    setStreamingContent("pending")
    setStreamingContent("")
    flushStreamingContent()
    expect(useOutlineChatStore.getState().streamingContent).toBe("")
  })
})

describe("outline chat store — 磁盘加载", () => {
  it("无项目时 loadFromDisk 直接返回，loaded 不变", async () => {
    mockWiki.project = null
    await useOutlineChatStore.getState().loadFromDisk()
    expect(useOutlineChatStore.getState().loaded).toBe(false)
    expect(readFile).not.toHaveBeenCalled()
  })

  it("读取成功时恢复会话与活跃 ID", async () => {
    ;(readFile as Mock).mockResolvedValue(
      JSON.stringify({
        conversations: [{ id: "c1", title: "对话", createdAt: 1, messages: [{ id: "m1", role: "user", content: "hi" }] }],
        activeConversationId: "c1",
      }),
    )
    await useOutlineChatStore.getState().loadFromDisk()
    const s = useOutlineChatStore.getState()
    expect(s.loaded).toBe(true)
    expect(s.conversations).toHaveLength(1)
    expect(s.conversations[0]!.id).toBe("c1")
    expect(s.activeConversationId).toBe("c1")
  })

  it("读取结果缺字段时 ?? 兜底为空数组/null", async () => {
    ;(readFile as Mock).mockResolvedValue(JSON.stringify({}))
    await useOutlineChatStore.getState().loadFromDisk()
    const s = useOutlineChatStore.getState()
    expect(s.loaded).toBe(true)
    expect(s.conversations).toEqual([])
    expect(s.activeConversationId).toBeNull()
  })

  it("JSON 损坏时设置 loadError 并阻止 saveToDisk 覆写磁盘文件 (DEF-W2-045)", async () => {
    ;(readFile as Mock).mockResolvedValue("not json {{{")
    await useOutlineChatStore.getState().loadFromDisk()
    const s = useOutlineChatStore.getState()
    expect(s.loaded).toBe(true)
    expect(s.conversations).toEqual([])
    expect(s.activeConversationId).toBeNull()
    expect(s.loadError).toContain("outline-chats.json 解析失败")
    await useOutlineChatStore.getState().saveToDisk()
    expect(writeFileAtomic).not.toHaveBeenCalled()
  })

  it("readFile 非 ENOENT 拒绝时设置 loadError 并阻止覆写；ENOENT 正常清空 loadError (DEF-W2-045)", async () => {
    ;(readFile as Mock).mockRejectedValueOnce(new Error("EACCES"))
    await useOutlineChatStore.getState().loadFromDisk()
    expect(useOutlineChatStore.getState().loaded).toBe(true)
    expect(useOutlineChatStore.getState().loadError).toBe("EACCES")
    await useOutlineChatStore.getState().saveToDisk()
    expect(writeFileAtomic).not.toHaveBeenCalled()

    ;(readFile as Mock).mockRejectedValueOnce(new Error("ENOENT: no such file"))
    await useOutlineChatStore.getState().loadFromDisk()
    expect(useOutlineChatStore.getState().loadError).toBeNull()
    expect(useOutlineChatStore.getState().conversations).toEqual([])
    await useOutlineChatStore.getState().saveToDisk()
    expect(writeFileAtomic).toHaveBeenCalledTimes(1)
  })

  it("切换项目时重置 conversations 与 activeConversationId，避免跨项目串写 (DEF-W2-045)", async () => {
    ;(readFile as Mock).mockResolvedValueOnce(
      JSON.stringify({
        conversations: [{ id: "c-proj-a", title: "项目A", createdAt: 1, messages: [] }],
        activeConversationId: "c-proj-a",
      }),
    )
    await useOutlineChatStore.getState().loadFromDisk()
    expect(useOutlineChatStore.getState().conversations).toHaveLength(1)
    expect(useOutlineChatStore.getState().loadedProjectPath).toBe("E:/Novel")

    // 切到项目 B 且尚未重新加载前调用 saveToDisk 不得把项目 A 对话写入项目 B
    mockWiki.project = { path: "E:/NovelB" }
    await useOutlineChatStore.getState().saveToDisk()
    expect(writeFileAtomic).not.toHaveBeenCalled()

    // 重新 loadFromDisk：即便项目 B 文件缺失，也会清空项目 A 状态
    ;(readFile as Mock).mockRejectedValueOnce(new Error("ENOENT"))
    await useOutlineChatStore.getState().loadFromDisk()
    const s = useOutlineChatStore.getState()
    expect(s.loadedProjectPath).toBe("E:/NovelB")
    expect(s.conversations).toEqual([])
    expect(s.activeConversationId).toBeNull()
    expect(s.loadError).toBeNull()
  })
})

describe("outline chat store — 磁盘保存", () => {
  it("无项目时 saveToDisk 直接返回", async () => {
    mockWiki.project = null
    await useOutlineChatStore.getState().saveToDisk()
    expect(createDirectory).not.toHaveBeenCalled()
    expect(writeFileAtomic).not.toHaveBeenCalled()
  })

  it("createDirectory 失败时记录并暴露 saveError（内存状态保留）(DEF-W2-045)", async () => {
    useOutlineChatStore.setState({ loaded: true, loadedProjectPath: "E:/Novel" })
    ;(createDirectory as Mock).mockRejectedValue(new Error("EACCES"))
    await expect(useOutlineChatStore.getState().saveToDisk()).resolves.toBeUndefined()
    expect(writeFileAtomic).not.toHaveBeenCalled()
    expect(useOutlineChatStore.getState().saveError).toBe("EACCES")
  })

  it("writeFileAtomic 失败时记录并暴露 saveError (DEF-W2-045)", async () => {
    useOutlineChatStore.setState({ loaded: true, loadedProjectPath: "E:/Novel" })
    ;(writeFileAtomic as Mock).mockRejectedValue(new Error("ENOSPC"))
    await expect(useOutlineChatStore.getState().saveToDisk()).resolves.toBeUndefined()
    expect(useOutlineChatStore.getState().saveError).toBe("ENOSPC")
  })

  it("saveToDisk 写出完整 conversations + activeConversationId", async () => {
    useOutlineChatStore.setState({ loaded: true, loadedProjectPath: "E:/Novel" })
    useOutlineChatStore.getState().createConversation()
    await useOutlineChatStore.getState().saveToDisk()
    const [path, content] = (writeFileAtomic as Mock).mock.calls[0]!
    expect(path).toBe(DISK_PATH)
    const payload = JSON.parse(content as string)
    expect(payload.conversations).toHaveLength(1)
    expect(typeof payload.activeConversationId).toBe("string")
  })
})

describe("outline chat store — 节流定时器自然到期", () => {
  it("32ms 定时器到期后自动落盘到 streamingContent（无需显式 flush）", () => {
    vi.useFakeTimers()
    try {
      useOutlineChatStore.getState().setStreamingContent("节流内容")
      // 定时器未到期前不可见
      expect(useOutlineChatStore.getState().streamingContent).toBe("")
      vi.advanceTimersByTime(32)
      expect(useOutlineChatStore.getState().streamingContent).toBe("节流内容")
    } finally {
      vi.useRealTimers()
    }
  })

  it("REV2-024: resetOutlineChatStreamBuffers 与 project-reset-registry 同步取消 32ms 定时器并清零流式态", () => {
    vi.useFakeTimers()
    try {
      useOutlineChatStore.getState().setIsStreaming(true)
      useOutlineChatStore.getState().setStreamingContent("项目 A 大纲在途流式输出")

      resetOutlineChatStreamBuffers()
      vi.advanceTimersByTime(200)
      flushStreamingContent()

      expect(useOutlineChatStore.getState().streamingContent).toBe("")
      expect(useOutlineChatStore.getState().isStreaming).toBe(false)

      // 通过全局 project-reset-registry 回调同样能同步清理
      useOutlineChatStore.getState().setIsStreaming(true)
      useOutlineChatStore.getState().setStreamingContent("项目 A 第二段流式输出")
      runRegisteredProjectResetCallbacks()
      vi.advanceTimersByTime(200)

      expect(useOutlineChatStore.getState().streamingContent).toBe("")
      expect(useOutlineChatStore.getState().isStreaming).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it("REV2-024: loadFromDisk 切换项目时同步取消旧项目 pendingDisplay 定时器", async () => {
    vi.useFakeTimers()
    try {
      await useOutlineChatStore.getState().loadFromDisk()
      useOutlineChatStore.getState().setIsStreaming(true)
      useOutlineChatStore.getState().setStreamingContent("旧项目大纲流式残留")

      mockWiki.project = { path: "E:/NovelB" }
      ;(readFile as Mock).mockRejectedValueOnce(new Error("ENOENT"))
      await useOutlineChatStore.getState().loadFromDisk()
      vi.advanceTimersByTime(200)

      expect(useOutlineChatStore.getState().loadedProjectPath).toBe("E:/NovelB")
      expect(useOutlineChatStore.getState().streamingContent).toBe("")
      expect(useOutlineChatStore.getState().isStreaming).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})
