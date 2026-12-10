import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Conversation, DisplayMessage } from "@/stores/chat-store"
import type { ReviewItem } from "@/stores/review-store"
import { __resetProjectLocksForTesting } from "@/lib/project-mutex"

const fsState = vi.hoisted(() => {
  const fileMap = new Map<string, string>()
  const createdDirs = new Set<string>()
  return {
    fileMap,
    createdDirs,
    createDirectory: vi.fn(async (path: string) => {
      createdDirs.add(path)
    }),
    readFile: vi.fn(async (path: string) => {
      const content = fileMap.get(path)
      if (content === undefined) {
        throw new Error(`ENOENT: ${path}`)
      }
      return content
    }),
    writeFileAtomic: vi.fn(async (path: string, content: string) => {
      fileMap.set(path, content)
    }),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      createDirectory: fsState.createDirectory,
      readFile: fsState.readFile,
      writeFileAtomic: fsState.writeFileAtomic,
    
  }
})

import {
  __resetPersistCachesForTest,
  clearPersistCaches,
  loadChatHistory,
  saveChatHistory,
  loadReviewItems,
  saveReviewItems,
} from "./persist"

const projectPath = "E:\\Novel"
const normalizedProjectPath = "E:/Novel"
const conversationsPath = `${normalizedProjectPath}/.niko-buddy/conversations.json`
const conversationFilePath = `${normalizedProjectPath}/.niko-buddy/chats/conv-1.json`

const baseConversation: Conversation = {
  id: "conv-1",
  title: "Conversation 1",
  createdAt: 1,
  updatedAt: 2,
  deAiMode: false,
}

const baseMessages: DisplayMessage[] = [
  {
    id: "msg-1",
    role: "user",
    content: "继续未完成",
    timestamp: 10,
    conversationId: "conv-1",
  },
  {
    id: "msg-2",
    role: "assistant",
    content: "已暂停，准备恢复。",
    timestamp: 11,
    conversationId: "conv-1",
  },
]

describe("persist chat history", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsState.fileMap.clear()
    fsState.createdDirs.clear()
    __resetProjectLocksForTesting()
    __resetPersistCachesForTest()
    fsState.readFile.mockImplementation(async (path: string) => {
      const content = fsState.fileMap.get(path)
      if (content === undefined) {
        throw new Error(`ENOENT: ${path}`)
      }
      return content
    })
    fsState.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
      fsState.fileMap.set(path, content)
    })
  })

  it("writes conversation snapshots atomically and can load them back", async () => {
    await saveChatHistory(projectPath, [baseConversation], baseMessages, 20)

    expect(fsState.createdDirs).toEqual(new Set([
      `${normalizedProjectPath}/.niko-buddy`,
      `${normalizedProjectPath}/.niko-buddy/chats`,
    ]))
    expect(JSON.parse(fsState.fileMap.get(conversationsPath) ?? "null")).toEqual([baseConversation])
    expect(JSON.parse(fsState.fileMap.get(conversationFilePath) ?? "null")).toEqual(baseMessages)

    const loaded = await loadChatHistory(projectPath)
    expect(loaded.conversations).toEqual([baseConversation])
    expect(loaded.messages).toEqual(baseMessages)
  })

  it("inputDraft随会话快照往返", async () => {
    const convWithDraft = { ...baseConversation, inputDraft: "未发送草稿" }
    await saveChatHistory(projectPath, [convWithDraft], baseMessages, 20)

    const loaded = await loadChatHistory(projectPath)
    expect(loaded.conversations[0]?.inputDraft).toBe("未发送草稿")
  })

  it("serializes overlapping saves so the newer snapshot wins", async () => {
    let releaseFirstWrite!: () => void
    const firstWriteBlocked = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve
    })
    let firstWriteStarted!: () => void
    const firstWriteStartedPromise = new Promise<void>((resolve) => {
      firstWriteStarted = resolve
    })
    let writeCount = 0

    fsState.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
      writeCount += 1
      if (writeCount === 1) {
        firstWriteStarted()
        await firstWriteBlocked
      }
      fsState.fileMap.set(path, content)
    })

    const olderMessages = [baseMessages[0]]
    const newerMessages = [...baseMessages]

    const firstSave = saveChatHistory(projectPath, [baseConversation], olderMessages, 20)
    await firstWriteStartedPromise

    const secondSave = saveChatHistory(projectPath, [baseConversation], newerMessages, 20)
    await Promise.resolve()
    await Promise.resolve()

    expect(fsState.writeFileAtomic).toHaveBeenCalledTimes(1)

    releaseFirstWrite()
    await Promise.all([firstSave, secondSave])

    const loaded = await loadChatHistory(projectPath)
    expect(loaded.messages).toEqual(newerMessages)
  })
})

describe("persist — full-coverage extensions", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsState.fileMap.clear()
    fsState.createdDirs.clear()
    __resetProjectLocksForTesting()
    __resetPersistCachesForTest()
    fsState.readFile.mockImplementation(async (path: string) => {
      const content = fsState.fileMap.get(path)
      if (content === undefined) {
        throw new Error(`ENOENT: ${path}`)
      }
      return content
    })
    fsState.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
      fsState.fileMap.set(path, content)
    })
  })

  const reviewPath = `${normalizedProjectPath}/.niko-buddy/review.json`

  it("saves review items and creates storage directories", async () => {
    const item = { id: "r1", title: "Review", description: "d", options: [], resolved: false, createdAt: 1, type: "suggestion" } as ReviewItem

    await saveReviewItems(projectPath, [item])

    expect(fsState.createdDirs).toEqual(new Set([
      `${normalizedProjectPath}/.niko-buddy`,
      `${normalizedProjectPath}/.niko-buddy/chats`,
    ]))
    expect(JSON.parse(fsState.fileMap.get(reviewPath) ?? "null")).toEqual([item])
  })

  it("loads review items from disk", async () => {
    const item = { id: "r1", title: "Review", description: "d", options: [], resolved: false, createdAt: 1, type: "suggestion" } as ReviewItem
    fsState.fileMap.set(reviewPath, JSON.stringify([item]))

    expect(await loadReviewItems(projectPath)).toEqual([item])
  })

  it("returns [] when the review file is missing", async () => {
    expect(await loadReviewItems(projectPath)).toEqual([])
  })

  it("warns and returns [] when the review JSON is not an array", async () => {
    fsState.fileMap.set(reviewPath, JSON.stringify({ nope: 1 }))
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

    expect(await loadReviewItems(projectPath)).toEqual([])
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("不是数组"))
    warnSpy.mockRestore()
  })

  it("logs and returns [] when the review JSON is invalid", async () => {
    fsState.fileMap.set(reviewPath, "{not json")
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    expect(await loadReviewItems(projectPath)).toEqual([])
    expect(errorSpy).toHaveBeenCalled()
    errorSpy.mockRestore()
  })

  it("throws when the write-then-read verification cannot read back", async () => {
    fsState.readFile.mockImplementationOnce(async () => {
      throw new Error("disk error")
    })

    await expect(saveChatHistory(projectPath, [baseConversation], baseMessages, 20))
      .rejects.toThrow("聊天会话索引 写入后回读失败")
  })

  it("renders non-Error read-back failures with String()", async () => {
    fsState.readFile.mockImplementationOnce(async () => {
      throw "raw disk failure"
    })

    await expect(saveChatHistory(projectPath, [baseConversation], baseMessages, 20))
      .rejects.toThrow("聊天会话索引 写入后回读失败（E:/Novel/.niko-buddy/conversations.json）：raw disk failure")
  })

  it("swallows directory creation failures", async () => {
    fsState.createDirectory
      .mockRejectedValueOnce(new Error("denied"))
      .mockRejectedValueOnce(new Error("denied"))

    await saveReviewItems(projectPath, [{
      id: "r1", title: "Review", description: "d", options: [], resolved: false, createdAt: 1, type: "suggestion",
    } as ReviewItem])

    expect(fsState.writeFileAtomic).toHaveBeenCalled()
  })

  it("throws when the write-then-read verification returns invalid JSON", async () => {
    fsState.readFile.mockImplementationOnce(async () => "{not json")

    await expect(saveChatHistory(projectPath, [baseConversation], baseMessages, 20))
      .rejects.toThrow("聊天会话索引 写入后不是有效 JSON")
  })

  it("throws when the write-then-read verification fails validation", async () => {
    fsState.readFile.mockImplementationOnce(async () => JSON.stringify([{ id: "tampered", title: 123 }]))

    await expect(saveChatHistory(projectPath, [baseConversation], baseMessages, 20))
      .rejects.toThrow("聊天会话索引 写入后校验失败")
  })

  it("defaults to 100 messages when maxMessages is not provided", async () => {
    const many: DisplayMessage[] = Array.from({ length: 150 }, (_, i) => ({
      id: `m${i}`,
      role: "user",
      content: `c${i}`,
      timestamp: i,
      conversationId: "conv-1",
    }))

    await saveChatHistory(projectPath, [baseConversation], many)

    const written = JSON.parse(fsState.fileMap.get(conversationFilePath) ?? "null") as DisplayMessage[]
    expect(written).toHaveLength(100)
    expect(written[0]?.id).toBe("m50")
  })

  it("loads legacy flat-array chat history into the default conversation", async () => {
    fsState.fileMap.set(
      `${normalizedProjectPath}/.niko-buddy/chat-history.json`,
      JSON.stringify(baseMessages),
    )

    const loaded = await loadChatHistory(projectPath)

    expect(loaded.conversations).toEqual([{
      id: "default",
      title: "Previous Conversations",
      createdAt: 10,
      updatedAt: 11,
      deAiMode: false,
    }])
    expect(loaded.messages).toEqual(baseMessages.map((m) => ({ ...m, conversationId: "default" })))
  })

  it("uses Date.now() for missing timestamps in legacy chat history", async () => {
    fsState.fileMap.set(
      `${normalizedProjectPath}/.niko-buddy/chat-history.json`,
      JSON.stringify([{ id: "a", role: "user", content: "x", conversationId: "ignored" }]),
    )

    const loaded = await loadChatHistory(projectPath)

    expect(loaded.conversations[0]?.createdAt).toBeGreaterThan(0)
    expect(loaded.conversations[0]?.updatedAt).toBeGreaterThan(0)
    expect(loaded.messages[0]?.conversationId).toBe("default")
  })

  it("returns legacy object-format chat history as-is", async () => {
    const data = { conversations: [baseConversation], messages: baseMessages }
    fsState.fileMap.set(`${normalizedProjectPath}/.niko-buddy/chat-history.json`, JSON.stringify(data))

    const loaded = await loadChatHistory(projectPath)

    expect(loaded).toEqual(data)
  })

  it("warns and returns empty when the legacy chat history payload is invalid", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

    fsState.fileMap.set(`${normalizedProjectPath}/.niko-buddy/chat-history.json`, "null")
    expect(await loadChatHistory(projectPath)).toEqual({ conversations: [], messages: [] })

    fsState.fileMap.set(`${normalizedProjectPath}/.niko-buddy/chat-history.json`, "42")
    expect(await loadChatHistory(projectPath)).toEqual({ conversations: [], messages: [] })

    expect(warnSpy).toHaveBeenCalledTimes(2)
    warnSpy.mockRestore()
  })

  it("returns empty when no chat history exists at all", async () => {
    expect(await loadChatHistory(projectPath)).toEqual({ conversations: [], messages: [] })
  })

  it("某个会话的 chats 文件缺失 → 该会话被跳过，其余会话照常载入", async () => {
    // 索引里声明了两个会话，但只有 conv-1 的 chats 文件在盘上：
    // conv-2 的 readFile 会 reject，必须被 Promise.all 的 onRejected 于为 {ok:false}
    // （否则一个丢失的文件会让整个历史读取失败），循环里再跳过它。
    const second: Conversation = { ...baseConversation, id: "conv-2", title: "Conversation 2" }
    fsState.fileMap.set(conversationsPath, JSON.stringify([baseConversation, second]))
    fsState.fileMap.set(conversationFilePath, JSON.stringify(baseMessages))
    // 故意不写 conv-2 的文件（模拟磁盘上被删除 / 从未落盘）。

    const loaded = await loadChatHistory(projectPath)

    // 两个会话元数据都保留（索引是真源），但只有能读到的那份消息进入结果。
    expect(loaded.conversations.map((c) => c.id)).toEqual(["conv-1", "conv-2"])
    expect(loaded.messages).toEqual(baseMessages)
  })

  it("TC-004：缓存 ensureStorageDirs 且跳过未变更的索引与会话文件重写，写入错误后自动失效目录缓存", async () => {
    const conv2: Conversation = { ...baseConversation, id: "conv-2", title: "Conversation 2" }
    const msg2: DisplayMessage = {
      id: "msg-c2-1",
      role: "user",
      content: "第二会话",
      timestamp: 20,
      conversationId: "conv-2",
    }

    await saveChatHistory(projectPath, [baseConversation, conv2], [...baseMessages, msg2], 20)
    expect(fsState.createDirectory).toHaveBeenCalledTimes(2)
    expect(fsState.writeFileAtomic).toHaveBeenCalledTimes(3)

    // 内容完全相同再次保存 → 0 次建目录、0 次写盘、0 次回读
    fsState.createDirectory.mockClear()
    fsState.writeFileAtomic.mockClear()
    fsState.readFile.mockClear()
    await saveChatHistory(projectPath, [baseConversation, conv2], [...baseMessages, msg2], 20)
    expect(fsState.createDirectory).not.toHaveBeenCalled()
    expect(fsState.writeFileAtomic).not.toHaveBeenCalled()
    expect(fsState.readFile).not.toHaveBeenCalled()

    // 仅 conv-2 新增消息 → 只重写 conv-2（索引与 conv-1 均跳过）
    const msg2b: DisplayMessage = { ...msg2, id: "msg-c2-2", content: "新增" }
    await saveChatHistory(projectPath, [baseConversation, conv2], [...baseMessages, msg2, msg2b], 20)
    expect(fsState.createDirectory).not.toHaveBeenCalled()
    expect(fsState.writeFileAtomic).toHaveBeenCalledTimes(1)
    expect(fsState.writeFileAtomic).toHaveBeenCalledWith(
      `${normalizedProjectPath}/.niko-buddy/chats/conv-2.json`,
      expect.any(String),
    )

    // 写入失败后失效目录缓存，下次保存重新调用 createDirectory
    fsState.writeFileAtomic.mockRejectedValueOnce(new Error("ENOSPC"))
    await expect(
      saveChatHistory(projectPath, [baseConversation, conv2], [...baseMessages, msg2, msg2b, { ...msg2, id: "msg-c2-3" }], 20),
    ).rejects.toThrow("ENOSPC")

    await saveChatHistory(projectPath, [baseConversation, conv2], [...baseMessages, msg2, msg2b, { ...msg2, id: "msg-c2-3" }], 20)
    expect(fsState.createDirectory).toHaveBeenCalledTimes(2)
  })

  it("TC-004：大量脏会话按有界并发（<=6）写入并全部完成回读校验", async () => {
    const convs: Conversation[] = Array.from({ length: 12 }, (_, i) => ({
      ...baseConversation,
      id: `conv-${i}`,
      title: `Conv ${i}`,
    }))
    const msgs: DisplayMessage[] = convs.map((c, i) => ({
      id: `m-${i}`,
      role: "user",
      content: `content-${i}`,
      timestamp: i + 1,
      conversationId: c.id,
    }))

    let inFlight = 0
    let maxInFlight = 0
    fsState.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      fsState.fileMap.set(path, content)
      inFlight -= 1
    })

    await saveChatHistory(projectPath, convs, msgs, 20)
    expect(maxInFlight).toBeGreaterThanOrEqual(2)
    expect(maxInFlight).toBeLessThanOrEqual(6)
    expect(fsState.writeFileAtomic).toHaveBeenCalledTimes(13)
    const loaded = await loadChatHistory(projectPath)
    expect(loaded.messages).toHaveLength(12)
  })

  it("REV-030: clearPersistCaches 支持按项目或全量清理目录与聊天指纹缓存", async () => {
    const projectB = "E:\\NovelB"
    await saveChatHistory(projectPath, [baseConversation], baseMessages, 20)
    await saveChatHistory(projectB, [baseConversation], baseMessages, 20)
    fsState.createDirectory.mockClear()
    fsState.writeFileAtomic.mockClear()

    // 仅清理 projectPath：projectB 保持命中缓存跳过写入，projectPath 重新建目录并落盘
    clearPersistCaches(projectPath)
    await saveChatHistory(projectB, [baseConversation], baseMessages, 20)
    expect(fsState.createDirectory).not.toHaveBeenCalled()
    expect(fsState.writeFileAtomic).not.toHaveBeenCalled()

    await saveChatHistory(projectPath, [baseConversation], baseMessages, 20)
    expect(fsState.createDirectory).toHaveBeenCalledTimes(2)
    expect(fsState.writeFileAtomic).toHaveBeenCalledTimes(2)

    // 不传参清空全部项目缓存
    fsState.createDirectory.mockClear()
    fsState.writeFileAtomic.mockClear()
    clearPersistCaches()
    await saveChatHistory(projectB, [baseConversation], baseMessages, 20)
    expect(fsState.createDirectory).toHaveBeenCalledTimes(2)
    expect(fsState.writeFileAtomic).toHaveBeenCalledTimes(2)
  })

  it("REV-030: loadChatHistory 成功从磁盘加载后清理该项目指纹缓存，外部编辑后下次保存不被跳过", async () => {
    await saveChatHistory(projectPath, [baseConversation], baseMessages, 20)
    fsState.writeFileAtomic.mockClear()

    // 模拟外部恢复/修改磁盘文件后重新加载
    await loadChatHistory(projectPath)

    // 下次保存即使内容与加载前缓存一致，也必须重新落盘
    await saveChatHistory(projectPath, [baseConversation], baseMessages, 20)
    expect(fsState.writeFileAtomic).toHaveBeenCalledTimes(2)
  })
})
