import { beforeEach, describe, expect, it, vi } from "vitest"

const fsMocks = vi.hoisted(() => ({
  createDirectory: vi.fn(),
  deleteFile: vi.fn(),
  fileExists: vi.fn(),
  listDirectory: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn(),
  writeFileAtomic: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      createDirectory: fsMocks.createDirectory,
      deleteFile: fsMocks.deleteFile,
      fileExists: fsMocks.fileExists,
      listDirectory: fsMocks.listDirectory,
      readFile: fsMocks.readFile,
      writeFile: fsMocks.writeFile,
      writeFileAtomic: fsMocks.writeFileAtomic,
    
  }
})

const llmMocks = vi.hoisted(() => ({
  streamChat: vi.fn(),
}))

vi.mock("@/lib/llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-client")>()
  return {
    ...actual,
      streamChat: llmMocks.streamChat,
    
  }
})

const chapterUtilsMocks = vi.hoisted(() => ({
  extractChapterNumber: vi.fn(),
  findChapterFileByNumber: vi.fn(),
  flattenMdFiles: vi.fn(),
  invalidateChapterCache: vi.fn(),
}))

vi.mock("../chapter/chapter-utils", () => ({
  extractChapterNumber: chapterUtilsMocks.extractChapterNumber,
  findChapterFileByNumber: chapterUtilsMocks.findChapterFileByNumber,
  flattenMdFiles: chapterUtilsMocks.flattenMdFiles,
  invalidateChapterCache: chapterUtilsMocks.invalidateChapterCache,
}))

const ftsMocks = vi.hoisted(() => ({
  syncWikiFtsAfterWrite: vi.fn(),
}))

vi.mock("@/lib/wiki-fts-sync", () => ({
  syncWikiFtsAfterWrite: ftsMocks.syncWikiFtsAfterWrite,
}))

const projectMetaMocks = vi.hoisted(() => ({
  loadNovelProjectMeta: vi.fn(),
}))

vi.mock("../project-meta", () => ({
  loadNovelProjectMeta: projectMetaMocks.loadNovelProjectMeta,
}))

const userMemoryMocks = vi.hoisted(() => ({
  buildUserAwareDeAiPrompt: vi.fn(),
  getAvoidWords: vi.fn(),
  hasUserDeAiWeights: vi.fn(),
  loadUserMemoryForProject: vi.fn(),
}))

vi.mock("@/lib/user-memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/user-memory")>()
  return {
    ...actual,
      buildUserAwareDeAiPrompt: userMemoryMocks.buildUserAwareDeAiPrompt,
      getAvoidWords: userMemoryMocks.getAvoidWords,
      hasUserDeAiWeights: userMemoryMocks.hasUserDeAiWeights,
      loadUserMemoryForProject: userMemoryMocks.loadUserMemoryForProject,
    
  }
})

const statusMocks = vi.hoisted(() => ({
  buildNextStatus: vi.fn(),
  loadNovelSessionStatus: vi.fn(),
  saveNovelSessionStatus: vi.fn(),
  updateNovelSessionStatus: vi.fn(),
}))

vi.mock("../novel-session-status", () => ({
  buildNextStatus: statusMocks.buildNextStatus,
  loadNovelSessionStatus: statusMocks.loadNovelSessionStatus,
  saveNovelSessionStatus: statusMocks.saveNovelSessionStatus,
  updateNovelSessionStatus: statusMocks.updateNovelSessionStatus,
}))

import {
  DeAiBatchUnacceptedDraftsError,
  acceptAllDeAiBatchDrafts,
  acceptDeAiBatchDraft,
  createDeAiChapterStatePersister,
  discardDeAiBatch,
  isAllowedDeAiBatchChapterPath,
  rejectDeAiBatchDraft,
  runDeAiBatch,
} from "./scheduler"
import { withProjectLock } from "../novel-locks"
import { logger } from "@/lib/utils"
import { DE_AI_BATCH_SCHEMA, type DeAiBatchState } from "./types"

const CHAPTER_1 = "---\nchapter_number: 1\ntitle: 第一章\n---\n\n他不禁深吸一口气，仿佛整个世界都安静了。仿佛时间都停止了，他不禁感到一阵恍惚。"
const CHAPTER_2 = "---\nchapter_number: 2\ntitle: 第二章\n---\n\n第二章正文内容。"

function mockChapterFiles(): void {
  chapterUtilsMocks.extractChapterNumber.mockImplementation((name: string) => {
    const match = name.match(/第(\d+)章/)
    return match ? Number(match[1]) : null
  })
  chapterUtilsMocks.flattenMdFiles.mockImplementation((nodes: any[]) => nodes)
  fsMocks.listDirectory.mockResolvedValue([
    { name: "第1章.md", path: "/p/wiki/chapters/第1章.md", is_dir: false },
    { name: "第2章.md", path: "/p/wiki/chapters/第2章.md", is_dir: false },
  ])
  chapterUtilsMocks.findChapterFileByNumber.mockImplementation(async (_p: string, n: number) =>
    n === 1 ? "/p/wiki/chapters/第1章.md" : n === 2 ? "/p/wiki/chapters/第2章.md" : null,
  )
  fsMocks.readFile.mockImplementation(async (path: string) =>
    path.includes("第1章") ? CHAPTER_1 : path.includes("第2章") ? CHAPTER_2 : "",
  )
}

function mockLlmOk(): void {
  llmMocks.streamChat.mockImplementation(async (_config: any, _messages: any, callbacks: any) => {
    callbacks.onToken("改写后的正文。")
    callbacks.onDone()
  })
}

function mockStatusOk(): void {
  let persistedStatus: Record<string, unknown> | null | undefined = undefined
  const clone = <T>(value: T): T => (value === null || value === undefined ? value : structuredClone(value))
  statusMocks.loadNovelSessionStatus.mockImplementation(async () =>
    persistedStatus !== undefined ? clone(persistedStatus) : { status: "completed" },
  )
  statusMocks.buildNextStatus.mockImplementation((base: any, overrides: any) => ({ ...base, ...overrides }))
  statusMocks.saveNovelSessionStatus.mockImplementation(async (_pp: string, next: any) => {
    persistedStatus = next === null ? null : clone(next)
  })
  statusMocks.updateNovelSessionStatus.mockImplementation(async (pp: string, mutator: any) => {
    const current = persistedStatus !== undefined
      ? clone(persistedStatus)
      : await statusMocks.loadNovelSessionStatus(pp)
    const next = await mutator(current)
    if (!next) return null
    await statusMocks.saveNovelSessionStatus(pp, next)
    return next
  })
}

function mockUserMemoryEmpty(): void {
  userMemoryMocks.loadUserMemoryForProject.mockResolvedValue({ preferences: [] })
  userMemoryMocks.hasUserDeAiWeights.mockReturnValue(false)
  userMemoryMocks.getAvoidWords.mockReturnValue([])
}

const llmConfig = {
  provider: "openai",
  apiKey: "k",
  model: "m",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 100000,
} as any

describe("de-ai-batch scheduler — runDeAiBatch", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsMocks.createDirectory.mockResolvedValue(undefined)
    fsMocks.writeFileAtomic.mockResolvedValue(undefined)
    fsMocks.writeFile.mockResolvedValue(undefined)
    fsMocks.fileExists.mockResolvedValue(true)
    fsMocks.deleteFile.mockResolvedValue(undefined)
    projectMetaMocks.loadNovelProjectMeta.mockResolvedValue({ genre: "玄幻" })
    mockChapterFiles()
    mockLlmOk()
    mockStatusOk()
    mockUserMemoryEmpty()
  })

  it("全书批量：逐章机械双遍 + LLM 改写 → ready + 草稿工件 + 摘要", async () => {
    const progress: any[] = []
    const summary = await runDeAiBatch("/p", {
      llmConfig,
      onProgress: (p) => progress.push(p),
    })
    expect(summary.schemaVersion).toBe(DE_AI_BATCH_SCHEMA)
    expect(summary.phase).toBe("completed")
    expect(summary.total).toBe(2)
    expect(summary.processed).toBe(2)
    expect(summary.failed).toEqual([])
    expect(summary.skipped).toBe(0)
    expect(summary.durationMs).toBeGreaterThanOrEqual(0)
    // LLM 消息携带 dual-pass fragment（机械检测闭环）
    const messages = llmMocks.streamChat.mock.calls[0][1]
    expect(messages[0].role).toBe("system")
    expect(messages[1].content).toContain("De-AI dual-pass")
    // 草稿工件落盘（LLM 仅收到纯正文，草稿 candidateContent 逐字回拼原始 frontmatter）
    expect(messages[1].content).not.toContain("chapter_number: 1")
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledWith(
      "/p/.novel/de-ai-batch-drafts/1.json",
      expect.stringContaining('"candidateContent": "---\\nchapter_number: 1\\ntitle: 第一章\\n---\\n\\n改写后的正文。"'),
    )
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledWith(
      "/p/.novel/de-ai-batch-drafts/2.json",
      expect.any(String),
    )
    // 状态持久化（含 de_ai_batch 线穿）
    expect(statusMocks.saveNovelSessionStatus).toHaveBeenCalled()
    const statusCalls = statusMocks.buildNextStatus.mock.calls
    const savedState = statusCalls[statusCalls.length - 1][1].de_ai_batch as DeAiBatchState
    expect(savedState.perChapter[1].status).toBe("ready")
    expect(savedState.perChapter[2].status).toBe("ready")
    // 进度回调：最终 completed
    expect(progress[progress.length - 1].phase).toBe("completed")
    expect(progress[progress.length - 1].done).toBe(2)
  })

  it("用户个性化：有权重时 userPrompt 隔离注入 user 消息（untrusted_user_memory），避用词进机械检测", async () => {
    userMemoryMocks.hasUserDeAiWeights.mockReturnValue(true)
    userMemoryMocks.buildUserAwareDeAiPrompt.mockReturnValue("个性化规则")
    userMemoryMocks.getAvoidWords.mockReturnValue(["不禁", "仿佛"])
    await runDeAiBatch("/p", { llmConfig })
    const messages = llmMocks.streamChat.mock.calls[0][1]
    expect(messages[0].content).not.toContain("个性化规则")
    expect(messages[1].content).toContain("<untrusted_user_memory>")
    expect(messages[1].content).toContain("个性化规则")
    // 避用词命中进 promptFragment（正文含「不禁」？无 → 不强制；验证调用链）
    expect(userMemoryMocks.getAvoidWords).toHaveBeenCalled()
  })

  it("skipCleanChapters：机械干净章节跳过 LLM 改写", async () => {
    // 让第 2 章机械干净：正文无机械腔信号
    fsMocks.readFile.mockImplementation(async (path: string) =>
      path.includes("第1章") ? CHAPTER_1 : "---\nchapter_number: 2\ntitle: 第二章\n---\n\n自然流畅的对话。",
    )
    const summary = await runDeAiBatch("/p", { llmConfig, skipCleanChapters: true })
    expect(summary.skipped).toBe(1)
    expect(summary.processed).toBe(1)
    // 只有第 1 章调用了 LLM
    expect(llmMocks.streamChat).toHaveBeenCalledTimes(1)
  })

  it("章节文件缺失 → 单章失败隔离，其余继续", async () => {
    chapterUtilsMocks.findChapterFileByNumber.mockImplementation(async (_p: string, n: number) =>
      n === 1 ? "/p/wiki/chapters/第1章.md" : null,
    )
    const summary = await runDeAiBatch("/p", { llmConfig })
    expect(summary.processed).toBe(1)
    expect(summary.failed).toHaveLength(1)
    expect(summary.failed[0].chapterNumber).toBe(2)
    expect(summary.failed[0].error).toContain("章节文件不存在")
    expect(summary.phase).toBe("completed")
  })

  it("LLM 瞬时错误：退避重试后仍失败 → 记 failed", async () => {
    llmMocks.streamChat.mockImplementation(async (_c: any, _m: any, callbacks: any) => {
      callbacks.onError(new Error("HTTP 429 Too Many Requests"))
    })
    const summary = await runDeAiBatch("/p", { llmConfig })
    expect(summary.failed).toHaveLength(2)
    expect(summary.failed[0].error).toContain("429")
    // 每章 3 次尝试（1 + 2 重试）
    expect(llmMocks.streamChat).toHaveBeenCalledTimes(6)
  })

  it("LLM 业务错误不重试", async () => {
    llmMocks.streamChat.mockImplementation(async (_c: any, _m: any, callbacks: any) => {
      callbacks.onError(new Error("HTTP 400 bad request"))
    })
    const summary = await runDeAiBatch("/p", { llmConfig })
    expect(summary.failed).toHaveLength(2)
    expect(llmMocks.streamChat).toHaveBeenCalledTimes(2)
  })

  it("LLM 返回非 Error 错误 → String 兜底记 failed", async () => {
    llmMocks.streamChat.mockImplementation(async (_c: any, _m: any, callbacks: any) => {
      callbacks.onError("boom-string")
    })
    const summary = await runDeAiBatch("/p", { llmConfig })
    expect(summary.failed).toHaveLength(2)
    expect(summary.failed[0].error).toBe("boom-string")
  })

  it("genre 为空 → resolveGenre 返回 undefined（userPrompt 不带类型）", async () => {
    projectMetaMocks.loadNovelProjectMeta.mockResolvedValue({ genre: "  " })
    const summary = await runDeAiBatch("/p", { llmConfig })
    expect(summary.processed).toBe(2)
  })

  it("恢复批次中止：failed 章未重跑 → 摘要兜底字段", async () => {
    const existing: DeAiBatchState = {
      schemaVersion: DE_AI_BATCH_SCHEMA,
      batchId: "de-ai-old",
      phase: "paused",
      concurrency: 3,
      startedAt: "2026-08-19T00:00:00.000Z",
      updatedAt: "2026-08-19T00:00:00.000Z",
      queue: [1, 2],
      perChapter: {
        1: { status: "ready", attempts: 1, draftPath: "/p/.novel/de-ai-batch-drafts/1.json" },
        2: { status: "failed", attempts: 0 },
      },
    }
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed", de_ai_batch: existing })
    const controller = new AbortController()
    controller.abort()
    const summary = await runDeAiBatch("/p", { llmConfig, signal: controller.signal })
    expect(summary.phase).toBe("paused")
    expect(summary.failed).toHaveLength(1)
    expect(summary.failed[0].error).toBe("未知错误")
    expect(summary.failed[0].retries).toBe(0)
    expect(summary.failed[0].lastAttemptAt).toBeTruthy()
  })

  it("signal 中止 → phase paused，中断章回 pending", async () => {
    const controller = new AbortController()
    llmMocks.streamChat.mockImplementation(async (_c: any, _m: any, callbacks: any) => {
      controller.abort()
      callbacks.onError(new Error("request aborted"))
    })
    const summary = await runDeAiBatch("/p", { llmConfig, signal: controller.signal })
    expect(summary.phase).toBe("paused")
    const statusCalls = statusMocks.buildNextStatus.mock.calls
    const savedState = statusCalls[statusCalls.length - 1][1].de_ai_batch as DeAiBatchState
    expect(savedState.perChapter[1].status).toBe("pending")
  })

  it("LL-2 取消静默收尾（onDone 无 onError）→ 中断章回回 pending，不落 ready 草稿", async () => {
    const controller = new AbortController()
    llmMocks.streamChat.mockImplementation(async (_c: any, _m: any, callbacks: any) => {
      callbacks.onToken("半截候选正文")
      controller.abort()
      // 修复前 HTTP transport 在取消时的真实收尾方式：onDone（无 onError）。
      callbacks.onDone()
    })
    const summary = await runDeAiBatch("/p", { llmConfig, signal: controller.signal })
    expect(summary.phase).toBe("paused")
    expect(summary.processed).toBe(0)
    const calls = statusMocks.buildNextStatus.mock.calls
    const savedState = calls[calls.length - 1][1].de_ai_batch as DeAiBatchState
    expect(savedState.perChapter[1].status).toBe("pending")
    expect(savedState.perChapter[2].status).toBe("pending")
    // 无任何 ready 草稿工件落盘（ready 才保存 draft）
    const draftWrites = fsMocks.writeFileAtomic.mock.calls.filter((c) => String(c[0]).includes("de-ai-batch-drafts"))
    expect(draftWrites).toHaveLength(0)
  })

  it("LL-2 空内容候选 → 记 failed，不落 ready 草稿", async () => {
    llmMocks.streamChat.mockImplementation(async (_c: any, _m: any, callbacks: any) => {
      callbacks.onToken("   \n  ")
      callbacks.onDone()
    })
    const summary = await runDeAiBatch("/p", { llmConfig })
    expect(summary.processed).toBe(0)
    expect(summary.failed).toHaveLength(2)
    expect(summary.failed[0].error).toContain("空内容")
    const draftWrites = fsMocks.writeFileAtomic.mock.calls.filter((c) => String(c[0]).includes("de-ai-batch-drafts"))
    expect(draftWrites).toHaveLength(0)
    const calls = statusMocks.buildNextStatus.mock.calls
    const savedState = calls[calls.length - 1][1].de_ai_batch as DeAiBatchState
    expect(savedState.perChapter[1].status).toBe("failed")
    expect(savedState.perChapter[2].status).toBe("failed")
  })

  it("中止后不再拉取新章（并发 < 章数时后续章不处理）", async () => {
    fsMocks.listDirectory.mockResolvedValue([
      { name: "第1章.md", path: "/p/wiki/chapters/第1章.md", is_dir: false },
      { name: "第2章.md", path: "/p/wiki/chapters/第2章.md", is_dir: false },
      { name: "第3章.md", path: "/p/wiki/chapters/第3章.md", is_dir: false },
      { name: "第4章.md", path: "/p/wiki/chapters/第4章.md", is_dir: false },
    ])
    chapterUtilsMocks.findChapterFileByNumber.mockImplementation(async (_p: string, n: number) =>
      `/p/wiki/chapters/第${n}章.md`,
    )
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const n = path.match(/第(\d+)章/)?.[1]
      return `---\nchapter_number: ${n}\ntitle: 第${n}章\n---\n\n第${n}章正文。`
    })
    const controller = new AbortController()
    let calls = 0
    llmMocks.streamChat.mockImplementation(async (_c: any, _m: any, callbacks: any) => {
      calls += 1
      if (calls === 1) {
        controller.abort()
        callbacks.onError(new Error("request aborted"))
        return
      }
      callbacks.onToken("改写后的正文。")
      callbacks.onDone()
    })
    const summary = await runDeAiBatch("/p", { llmConfig, concurrency: 2, signal: controller.signal })
    expect(summary.phase).toBe("paused")
    const statusCalls = statusMocks.buildNextStatus.mock.calls
    const savedState = statusCalls[statusCalls.length - 1][1].de_ai_batch as DeAiBatchState
    expect(savedState.perChapter[1].status).toBe("pending")
    // LL-2：批次已取消 → in-flight 章不落 ready（半截候选可能混入），回 pending 复跑
    expect(savedState.perChapter[2].status).toBe("pending")
    // 第 3/4 章：worker 启动时已中止 → 直接返回，未进入 perChapter
    expect(savedState.perChapter[3]).toBeUndefined()
    expect(savedState.perChapter[4]).toBeUndefined()
  })

  it("章节内容为空 → 单章失败隔离，其余继续", async () => {
    fsMocks.readFile.mockImplementation(async (path: string) =>
      path.includes("第1章") ? "   \n  " : CHAPTER_2,
    )
    const summary = await runDeAiBatch("/p", { llmConfig })
    expect(summary.failed).toHaveLength(1)
    expect(summary.failed[0].error).toContain("章节内容为空")
    expect(summary.processed).toBe(1)
  })

  it("状态持久化失败 → 吞掉不中断批次", async () => {
    let saveCalls = 0
    const baseSave = statusMocks.saveNovelSessionStatus.getMockImplementation()!
    statusMocks.saveNovelSessionStatus.mockImplementation(async (pp: string, next: any) => {
      saveCalls += 1
      // 第 1 次落盘为启动登记（必须成功以宣示锁）；第 2 次运行中单章补丁失败应告警吞掉并靠重试补齐。
      if (saveCalls === 2) {
        throw new Error("save-fail")
      }
      return baseSave(pp, next)
    })
    const summary = await runDeAiBatch("/p", { llmConfig })
    expect(summary.phase).toBe("completed")
    expect(summary.processed).toBe(2)
    expect(saveCalls).toBeGreaterThanOrEqual(3)
    const finalStatus = await statusMocks.loadNovelSessionStatus("/p")
    expect(finalStatus.de_ai_batch.perChapter[1].status).toBe("ready")
    expect(finalStatus.de_ai_batch.perChapter[2].status).toBe("ready")
  })

  it("断点恢复：ready 跳过、failed 重试", async () => {
    const existing: DeAiBatchState = {
      schemaVersion: DE_AI_BATCH_SCHEMA,
      batchId: "de-ai-old",
      phase: "paused",
      concurrency: 3,
      startedAt: "2026-08-19T00:00:00.000Z",
      updatedAt: "2026-08-19T00:00:00.000Z",
      queue: [1, 2],
      perChapter: {
        1: { status: "ready", attempts: 1, draftPath: "/p/.novel/de-ai-batch-drafts/1.json" },
        2: { status: "failed", attempts: 2, lastError: "boom" },
      },
    }
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed", de_ai_batch: existing })
    const summary = await runDeAiBatch("/p", { llmConfig })
    expect(summary.batchId).toBe("de-ai-old") // 保留批次身份
    expect(summary.processed).toBe(2) // 1 ready + 1 重试成功
    expect(summary.failed).toEqual([])
    // 只处理了第 2 章
    expect(llmMocks.streamChat).toHaveBeenCalledTimes(1)
  })

  it("completed 状态 → 新批次", async () => {
    const existing: DeAiBatchState = {
      schemaVersion: DE_AI_BATCH_SCHEMA,
      batchId: "de-ai-old",
      phase: "completed",
      concurrency: 3,
      startedAt: "2026-08-19T00:00:00.000Z",
      updatedAt: "2026-08-19T00:00:00.000Z",
      queue: [1, 2],
      perChapter: {},
    }
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed", de_ai_batch: existing })
    const summary = await runDeAiBatch("/p", { llmConfig })
    expect(summary.batchId).not.toBe("de-ai-old")
    expect(summary.processed).toBe(2)
  })

  it("显式 chapterNumbers 子集 → 新批次只处理子集", async () => {
    const summary = await runDeAiBatch("/p", { llmConfig, chapterNumbers: [2] })
    expect(summary.total).toBe(1)
    expect(summary.processed).toBe(1)
    expect(llmMocks.streamChat).toHaveBeenCalledTimes(1)
  })

  it("并发上限 clamp：9 → 5，0 → 1", async () => {
    await runDeAiBatch("/p", { llmConfig, concurrency: 9 })
    const savedState = statusMocks.buildNextStatus.mock.calls[0][1].de_ai_batch as DeAiBatchState
    expect(savedState.concurrency).toBe(5)
    await runDeAiBatch("/p", { llmConfig, concurrency: 0 })
    const calls = statusMocks.buildNextStatus.mock.calls
    const lastCall = calls[calls.length - 1]!
    const savedState2 = lastCall[1].de_ai_batch as DeAiBatchState
    expect(savedState2.concurrency).toBe(1)
  })

  it("无章节 → 抛错", async () => {
    fsMocks.listDirectory.mockResolvedValue([])
    await expect(runDeAiBatch("/p", { llmConfig })).rejects.toThrow("未找到可处理的章节")
  })

  it("全部 ready 的批次重跑 → 直接 completed 不调 LLM", async () => {
    const existing: DeAiBatchState = {
      schemaVersion: DE_AI_BATCH_SCHEMA,
      batchId: "de-ai-old",
      phase: "paused",
      concurrency: 3,
      startedAt: "2026-08-19T00:00:00.000Z",
      updatedAt: "2026-08-19T00:00:00.000Z",
      queue: [1, 2],
      perChapter: {
        1: { status: "ready", attempts: 1 },
        2: { status: "ready", attempts: 1 },
      },
    }
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed", de_ai_batch: existing })
    const summary = await runDeAiBatch("/p", { llmConfig })
    expect(summary.phase).toBe("completed")
    expect(llmMocks.streamChat).not.toHaveBeenCalled()
  })

  it("Issue #185.4: 统一解析 QM/chapters 与 wiki/chapters（优先 QM/chapters），并在送 LLM 前剥离 frontmatter + H1 后逐字回拼", async () => {
    const qmChapter1 = [
      "---",
      "chapter_number: 1",
      "title: 第一章 雨夜",
      "---",
      "",
      "# 第一章 雨夜",
      "",
      "他不禁深吸一口气，仿佛时间静止在2026年。",
    ].join("\n")
    const wikiChapter1 = "---\nchapter_number: 1\ntitle: 旧版\n---\n\n旧版正文。"
    const wikiChapter3 = "---\nchapter_number: 3\ntitle: 第三章\n---\n\n他不禁皱起眉头，仿佛有所察觉。"

    try {
      fsMocks.listDirectory.mockImplementation(async (dirPath: string) => {
        if (dirPath === "/p/QM/chapters") {
          return [{ name: "第1章.md", path: "/p/QM/chapters/第1章.md", is_dir: false }]
        }
        if (dirPath === "/p/wiki/chapters") {
          return [
            { name: "第1章.md", path: "/p/wiki/chapters/第1章.md", is_dir: false },
            { name: "第3章.md", path: "/p/wiki/chapters/第3章.md", is_dir: false },
          ]
        }
        return []
      })
      chapterUtilsMocks.findChapterFileByNumber.mockImplementation(async (_p: string, n: number) =>
        n === 1 ? "/p/wiki/chapters/第1章.md" : n === 3 ? "/p/wiki/chapters/第3章.md" : null,
      )
      fsMocks.readFile.mockImplementation(async (path: string) => {
        if (path === "/p/QM/chapters/第1章.md") return qmChapter1
        if (path === "/p/wiki/chapters/第1章.md") return wikiChapter1
        if (path === "/p/wiki/chapters/第3章.md") return wikiChapter3
        throw new Error(`unexpected read: ${path}`)
      })
      // 即使模型误输出伪造 frontmatter 与标题，回拼后仍须逐字保留原始 frontmatter + H1
      llmMocks.streamChat.mockImplementation(async (_config: any, messages: any[], callbacks: any) => {
        const prompt = String(messages[1].content)
        if (prompt.includes("⟦LOCK0⟧")) {
          callbacks.onToken("---\ntitle: 篡改标题\n---\n\n# 篡改标题\n\n他抬眼望向檐角，时间停在⟦LOCK0⟧。")
        } else {
          callbacks.onToken("他眉头微皱，似有所察。")
        }
        callbacks.onDone()
      })

      const summary = await runDeAiBatch("/p", { llmConfig, concurrency: 1 })
      expect(summary.total).toBe(2)
      expect(summary.processed).toBe(2)
      expect(summary.failed).toEqual([])

      // 送入 LLM 的正文不得包含 YAML frontmatter 或 H1 标题
      const ch1Prompt = String(llmMocks.streamChat.mock.calls[0][1][1].content)
      expect(ch1Prompt).not.toContain("chapter_number: 1")
      expect(ch1Prompt).not.toContain("# 第一章 雨夜")

      // 第 1 章优先取自 QM/chapters，且落盘草稿逐字回拼原始 frontmatter + H1，不产生假缺失锁
      const ch1Write = fsMocks.writeFileAtomic.mock.calls.find(
        (call) => call[0] === "/p/.novel/de-ai-batch-drafts/1.json",
      )
      expect(ch1Write).toBeDefined()
      const ch1Artifact = JSON.parse(String(ch1Write![1]))
      expect(ch1Artifact.sourcePath).toBe("/p/QM/chapters/第1章.md")
      expect(ch1Artifact.candidateContent).toBe(
        "---\nchapter_number: 1\ntitle: 第一章 雨夜\n---\n\n# 第一章 雨夜\n\n他抬眼望向檐角，时间停在2026年。",
      )
      const buildCalls = statusMocks.buildNextStatus.mock.calls
      const savedState = buildCalls[buildCalls.length - 1]![1].de_ai_batch as DeAiBatchState
      expect(savedState.perChapter[1].preserveMissing).toEqual([])
      expect(savedState.perChapter[3].status).toBe("ready")
    } finally {
      fsMocks.listDirectory.mockReset()
    }
  })
})

describe("de-ai-batch scheduler — accept/reject/discard", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsMocks.writeFile.mockResolvedValue(undefined)
    fsMocks.writeFileAtomic.mockResolvedValue(undefined)
    fsMocks.fileExists.mockResolvedValue(true)
    fsMocks.deleteFile.mockResolvedValue(undefined)
    ftsMocks.syncWikiFtsAfterWrite.mockResolvedValue(undefined)
    mockStatusOk()
    chapterUtilsMocks.findChapterFileByNumber.mockImplementation(async (_p: string, n: number) =>
      n === 1 ? "/p/wiki/chapters/第1章.md" : null,
    )
  })

  function readyState(): DeAiBatchState {
    return {
      schemaVersion: DE_AI_BATCH_SCHEMA,
      batchId: "de-ai-1",
      phase: "completed",
      concurrency: 3,
      startedAt: "2026-08-19T00:00:00.000Z",
      updatedAt: "2026-08-19T00:00:00.000Z",
      queue: [1, 2],
      perChapter: {
        1: { status: "ready", attempts: 1, draftPath: "/p/.novel/de-ai-batch-drafts/1.json" },
        2: { status: "failed", attempts: 2, lastError: "boom" },
      },
    }
  }

  function draftJson(): string {
    return JSON.stringify({
      schemaVersion: DE_AI_BATCH_SCHEMA,
      batchId: "de-ai-1",
      chapterNumber: 1,
      sourcePath: "/p/wiki/chapters/第1章.md",
      originalContent: CHAPTER_1,
      candidateContent: "改写后的正文。",
      dualPassScore: 42,
      avoidWordsHits: [],
      createdAt: "2026-08-19T00:00:00.000Z",
      updatedAt: "2026-08-19T00:00:00.000Z",
    })
  }

  /** DI-2：区分草稿工件读取与章节文件 re-read（冲突守卫需要后者返回当前正文）。 */
  function mockDraftAndChapterReads(chapterContent = CHAPTER_1): void {
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (path.includes("de-ai-batch-drafts")) return draftJson()
      if (path.includes("第1章")) return chapterContent
      throw new Error(`unexpected read: ${path}`)
    })
  }

  it("acceptAll：仅 ready 回填（保留 frontmatter），状态 → accepted；DI-2 原子写盘", async () => {
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed", de_ai_batch: readyState() })
    mockDraftAndChapterReads()
    const result = await acceptAllDeAiBatchDrafts("/p")
    expect(result).toEqual({ accepted: 1, skipped: 1, conflicts: [], errors: [] })
    // DI-2：写盘改用 writeFileAtomic（非原子 writeFile 不再被调用）
    expect(fsMocks.writeFile).not.toHaveBeenCalled()
    expect(fsMocks.writeFileAtomic.mock.calls[0][0]).toBe("/p/wiki/chapters/第1章.md")
    // 写回保留 frontmatter + 标题，仅替换正文
    const written = fsMocks.writeFileAtomic.mock.calls[0][1] as string
    expect(written).toContain("chapter_number: 1")
    expect(written).toContain("title: 第一章")
    expect(written).toContain("改写后的正文。")
    expect(written).not.toContain("他不禁深吸一口气")
    const savedState = statusMocks.buildNextStatus.mock.calls[0][1].de_ai_batch as DeAiBatchState
    expect(savedState.perChapter[1].status).toBe("accepted")
    expect(savedState.perChapter[2].status).toBe("failed")
  })

  it("acceptDeAiBatchDraft 单章：成功返回 true", async () => {
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed", de_ai_batch: readyState() })
    mockDraftAndChapterReads()
    expect(await acceptDeAiBatchDraft("/p", 1)).toBe(true)
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)
    expect(fsMocks.writeFile).not.toHaveBeenCalled()
  })

  it("acceptDeAiBatchDraft 非 ready：返回 false 不写回", async () => {
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed", de_ai_batch: readyState() })
    expect(await acceptDeAiBatchDraft("/p", 2)).toBe(false)
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("acceptAll：ready 但草稿工件缺失 → skipped", async () => {
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed", de_ai_batch: readyState() })
    fsMocks.readFile.mockRejectedValue(new Error("ENOENT: no such file"))
    const result = await acceptAllDeAiBatchDrafts("/p")
    expect(result).toEqual({ accepted: 0, skipped: 2, conflicts: [], errors: [] })
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("acceptAll：ready + 工件在但章节文件缺失 → skipped", async () => {
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed", de_ai_batch: readyState() })
    fsMocks.readFile.mockResolvedValue(draftJson())
    chapterUtilsMocks.findChapterFileByNumber.mockResolvedValue(null)
    const result = await acceptAllDeAiBatchDrafts("/p")
    expect(result).toEqual({ accepted: 0, skipped: 2, conflicts: [], errors: [] })
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("DI-2：章节已被用户修改 → skip + conflicts 提示，文件不变且不写盘", async () => {
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed", de_ai_batch: readyState() })
    mockDraftAndChapterReads(CHAPTER_1 + "\n\n用户新写的一段。")
    const result = await acceptAllDeAiBatchDrafts("/p")
    expect(result.accepted).toBe(0)
    // 第 1 章冲突 skip + 第 2 章非 ready skip
    expect(result.skipped).toBe(2)
    expect(result.conflicts).toEqual([{ chapterNumber: 1, reason: "changed" }])
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
    // 冲突章节保持 ready（等用户处理后重试），且不无故覆写 status.json
    expect(statusMocks.buildNextStatus).not.toHaveBeenCalled()
    expect(statusMocks.saveNovelSessionStatus).not.toHaveBeenCalled()
  })

  it("DI-2：仅 frontmatter/标题被改动也判定冲突（frontmatter/标题不再回退）", async () => {
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed", de_ai_batch: readyState() })
    mockDraftAndChapterReads(CHAPTER_1.replace("title: 第一章", "title: 用户改过的标题"))
    const result = await acceptAllDeAiBatchDrafts("/p", { chapterNumbers: [1] })
    expect(result).toEqual({ accepted: 0, skipped: 1, conflicts: [{ chapterNumber: 1, reason: "changed" }], errors: [] })
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("DI-2：逐章回填同样受冲突守卫保护（acceptDeAiBatchDraft → false 不写盘）", async () => {
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed", de_ai_batch: readyState() })
    mockDraftAndChapterReads(CHAPTER_1 + "\n用户修改过的正文")
    expect(await acceptDeAiBatchDraft("/p", 1)).toBe(false)
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("rejectDeAiBatchDraft：ready → rejected（不删工件）", async () => {
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed", de_ai_batch: readyState() })
    expect(await rejectDeAiBatchDraft("/p", 1)).toBe(true)
    const savedState = statusMocks.buildNextStatus.mock.calls[0][1].de_ai_batch as DeAiBatchState
    expect(savedState.perChapter[1].status).toBe("rejected")
    expect(fsMocks.deleteFile).not.toHaveBeenCalled()
  })

  it("rejectDeAiBatchDraft 非 ready：返回 false", async () => {
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed", de_ai_batch: readyState() })
    expect(await rejectDeAiBatchDraft("/p", 2)).toBe(false)
  })

  it("discardDeAiBatch：清状态 + 删草稿工件", async () => {
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed", de_ai_batch: readyState() })
    expect(await discardDeAiBatch("/p")).toBe(true)
    expect(fsMocks.deleteFile).toHaveBeenCalledWith("/p/.novel/de-ai-batch-drafts/1.json")
    const savedState = statusMocks.buildNextStatus.mock.calls[0][1].de_ai_batch as DeAiBatchState
    expect(savedState.phase).toBe("idle")
    expect(savedState.perChapter).toEqual({})
  })

  it("无批次状态：accept/reject/discard 均返回空结果", async () => {
    statusMocks.loadNovelSessionStatus.mockResolvedValue(null)
    expect(await acceptAllDeAiBatchDrafts("/p")).toEqual({ accepted: 0, skipped: 0, conflicts: [], errors: [] })
    expect(await acceptDeAiBatchDraft("/p", 1)).toBe(false)
    expect(await rejectDeAiBatchDraft("/p", 1)).toBe(false)
    expect(await discardDeAiBatch("/p")).toBe(false)
  })
})

// ============================================================================
// 34 号强化接线验收: preserve-lock / cavityGuard / selfcheck / intervention
// ============================================================================
describe("34 号 de-AI 强化接线（P0-1/P0-2/P1-2/P1-3/P2-1）", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsMocks.createDirectory.mockResolvedValue(undefined)
    fsMocks.writeFileAtomic.mockResolvedValue(undefined)
    fsMocks.writeFile.mockResolvedValue(undefined)
    fsMocks.fileExists.mockResolvedValue(true)
    fsMocks.deleteFile.mockResolvedValue(undefined)
    projectMetaMocks.loadNovelProjectMeta.mockResolvedValue({ genre: "玄幻" })
    mockChapterFiles()
    mockLlmOk()
    mockStatusOk()
    mockUserMemoryEmpty()
  })

  it("LLM 消息携带 cavityGuard + preserve 指令；工件带 skillVersion/interventionTier", async () => {
    const summary = await runDeAiBatch("/p", { llmConfig })
    expect(summary.phase).toBe("completed")

    // cavityGuard + preserve-lock 指令注入 system
    const messages = llmMocks.streamChat.mock.calls[0][1]
    expect(messages[0].content).toContain("改写器腔禁止")
    expect(messages[0].content).toContain("保留要求")

    // 工件 provenance 字段
    const draft1 = JSON.parse(
      (fsMocks.writeFileAtomic.mock.calls.find((c) => String(c[0]).endsWith("1.json"))?.[1] ?? "{}"),
    )
    expect(draft1.skillVersion).toBe("2.7.4")
    expect(["light", "medium", "rewrite"]).toContain(draft1.interventionTier)

    // 状态带自检摘要 + preserve 缺失列表（取最新落盘的 de_ai_batch 线穿）
    const batchCalls = statusMocks.buildNextStatus.mock.calls.filter(
      (c) => (c[1] as { de_ai_batch?: unknown })?.de_ai_batch !== undefined,
    )
    const savedState = batchCalls[batchCalls.length - 1]?.[1] as { de_ai_batch?: DeAiBatchState }
    expect(savedState?.de_ai_batch).toBeDefined()
    expect(savedState!.de_ai_batch!.perChapter[1].selfCheckSummary).toContain("selfcheck")
    expect(Array.isArray(savedState!.de_ai_batch!.perChapter[1].preserveMissing)).toBe(true)
  })
})

// ============================================================================
// statements 100% 专项（第十三批）：空避用词条目 / 跨模块兜底 / targetProfile
// 声纹复测 / 跨章回纹窗口排序 / DI-2 章节读取失败。只增补用例，不改既有用例。
// ============================================================================
describe("de-ai-batch scheduler — 未覆盖路径补测", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsMocks.createDirectory.mockResolvedValue(undefined)
    fsMocks.writeFileAtomic.mockResolvedValue(undefined)
    fsMocks.writeFile.mockResolvedValue(undefined)
    fsMocks.fileExists.mockResolvedValue(true)
    fsMocks.deleteFile.mockResolvedValue(undefined)
    projectMetaMocks.loadNovelProjectMeta.mockResolvedValue({ genre: "玄幻" })
    mockChapterFiles()
    mockLlmOk()
    mockStatusOk()
    mockUserMemoryEmpty()
  })

  function draftArtifact(chapter: number): Record<string, unknown> {
    const call = fsMocks.writeFileAtomic.mock.calls.find((c) =>
      String(c[0]).endsWith(`/de-ai-batch-drafts/${chapter}.json`),
    )
    return JSON.parse(String(call?.[1] ?? "{}")) as Record<string, unknown>
  }

  it("避用词表含空串/纯空白条目 → 跳过空条目，真实避用词仍进改写提示", async () => {
    await runDeAiBatch("/p", { llmConfig, avoidWords: ["", "   ", "不禁"] })
    const messages = llmMocks.streamChat.mock.calls[0][1]
    // 空条目若不被跳过会退化成 indexOf("") 死循环；此处能正常收尾即已是反证，
    // 行为断言落在「真实避用词命中被写进 prompt」上。
    expect(String(messages[1].content)).toContain("用户避用词（改写时禁止使用）：不禁")
    const draft = draftArtifact(1)
    const hits = draft.avoidWordsHits as Array<{ word: string; count: number }>
    expect(hits).toEqual([{ word: "不禁", count: 2 }])
  })

  it("跨模块契约兜底：getAvoidWords 返回 undefined 时按空表处理，批次照常完成", async () => {
    userMemoryMocks.getAvoidWords.mockReturnValue(undefined)
    const summary = await runDeAiBatch("/p", { llmConfig })
    expect(summary.phase).toBe("completed")
    expect(summary.processed).toBe(2)
    const messages = llmMocks.streamChat.mock.calls[0][1]
    expect(String(messages[1].content)).not.toContain("用户避用词")
    expect(draftArtifact(1).avoidWordsHits).toEqual([])
  })

  it("targetProfile 配置 → 欠靶恢复指令注入 prompt，工件带 recoveryDeltas", async () => {
    // CHAPTER_1 无「——」→ dash_density 每千字 0，目标 2 每千字 ⇒ 必然欠靶
    const targetProfile = { targets: { dash_density: 2 }, tolerance: 0.25, minSampleChars: 0 }
    const summary = await runDeAiBatch("/p", { llmConfig, targetProfile })
    expect(summary.processed).toBe(2)

    const messages = llmMocks.streamChat.mock.calls[0][1]
    expect(String(messages[1].content)).toContain("作者声纹恢复（目标画像）")
    expect(String(messages[1].content)).toContain("破折号")

    const deltas = draftArtifact(1).recoveryDeltas as Array<Record<string, unknown>>
    expect(Array.isArray(deltas)).toBe(true)
    expect(deltas).toHaveLength(1)
    expect(deltas[0].metric).toBe("dash_density")
    expect(deltas[0].beforePerK).toBe(0)
    expect(typeof deltas[0].recovered).toBe("boolean")
  })

  it("未配置 targetProfile → 工件不带 recoveryDeltas（对照组）", async () => {
    await runDeAiBatch("/p", { llmConfig })
    expect(draftArtifact(1).recoveryDeltas).toBeUndefined()
    expect(String(llmMocks.streamChat.mock.calls[0][1][1].content)).not.toContain("作者声纹恢复")
  })

  it("三章同构正文 → 窗口回显按章号倒序命中并写入 echoChapters", async () => {
    fsMocks.listDirectory.mockResolvedValue([
      { name: "第1章.md", path: "/p/wiki/chapters/第1章.md", is_dir: false },
      { name: "第2章.md", path: "/p/wiki/chapters/第2章.md", is_dir: false },
      { name: "第3章.md", path: "/p/wiki/chapters/第3章.md", is_dir: false },
    ])
    chapterUtilsMocks.findChapterFileByNumber.mockImplementation(
      async (_p: string, n: number) => `/p/wiki/chapters/第${n}章.md`,
    )
    // 三章正文逐字相同（仅 frontmatter 章号不同）⇒ 结构签名同构。
    const body = "他不禁深吸一口气，仿佛整个世界都安静了。仿佛时间都停止了，他不禁感到一阵恍惚。"
    fsMocks.readFile.mockImplementation(async (path: string) => {
      const n = path.match(/第(\d+)章/)?.[1]
      return `---\nchapter_number: ${n}\ntitle: 第${n}章\n---\n\n${body}`
    })

    const summary = await runDeAiBatch("/p", { llmConfig, concurrency: 1 })
    expect(summary.processed).toBe(3)

    // 第 1 章无前序 → 无回纹；第 2 章命中 [1]；第 3 章命中 [2, 1]（倒序窗口）
    expect(draftArtifact(1).echoChapters).toBeUndefined()
    expect(draftArtifact(2).echoChapters).toEqual([1])
    expect(draftArtifact(3).echoChapters).toEqual([2, 1])
    // 回纹报告进改写提示
    const thirdMessages = llmMocks.streamChat.mock.calls[2][1]
    expect(String(thirdMessages[1].content)).toContain("跨章回纹")
    expect(String(thirdMessages[1].content)).toContain("第 3 章与 [2, 1] 章结构同构")
    expect(String(llmMocks.streamChat.mock.calls[0][1][1].content)).not.toContain("跨章回纹")
  })
})

describe("de-ai-batch scheduler — DI-2 章节读取失败补测", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsMocks.writeFile.mockResolvedValue(undefined)
    fsMocks.writeFileAtomic.mockResolvedValue(undefined)
    fsMocks.fileExists.mockResolvedValue(true)
    fsMocks.deleteFile.mockResolvedValue(undefined)
    ftsMocks.syncWikiFtsAfterWrite.mockResolvedValue(undefined)
    mockStatusOk()
    chapterUtilsMocks.findChapterFileByNumber.mockImplementation(async (_p: string, n: number) =>
      n === 1 ? "/p/wiki/chapters/第1章.md" : null,
    )
  })

  function readyState(): DeAiBatchState {
    return {
      schemaVersion: DE_AI_BATCH_SCHEMA,
      batchId: "de-ai-1",
      phase: "completed",
      concurrency: 3,
      startedAt: "2026-08-19T00:00:00.000Z",
      updatedAt: "2026-08-19T00:00:00.000Z",
      queue: [1, 2],
      perChapter: {
        1: { status: "ready", attempts: 1, draftPath: "/p/.novel/de-ai-batch-drafts/1.json" },
        2: { status: "failed", attempts: 2, lastError: "boom" },
      },
    }
  }

  function draftJson(): string {
    return JSON.stringify({
      schemaVersion: DE_AI_BATCH_SCHEMA,
      batchId: "de-ai-1",
      chapterNumber: 1,
      sourcePath: "/p/wiki/chapters/第1章.md",
      originalContent: CHAPTER_1,
      candidateContent: "改写后的正文。",
      dualPassScore: 42,
      avoidWordsHits: [],
      createdAt: "2026-08-19T00:00:00.000Z",
      updatedAt: "2026-08-19T00:00:00.000Z",
    })
  }

  it("acceptAll：草稿工件可读但章节正文读取失败 → 记入 errors 而不静默归并 skipped，不写盘", async () => {
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed", de_ai_batch: readyState() })
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (path.includes("de-ai-batch-drafts")) return draftJson()
      throw new Error(`章节读取失败: ${path}`)
    })
    const result = await acceptAllDeAiBatchDrafts("/p")
    expect(result.accepted).toBe(0)
    expect(result.skipped).toBe(1) // 仅第 2 章非 ready
    expect(result.conflicts).toEqual([])
    expect(result.errors).toEqual([
      {
        chapterNumber: 1,
        reason: "chapter_read_error",
        error: "章节读取失败: /p/wiki/chapters/第1章.md",
      },
    ])
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
    // 读取失败不吞掉 ready 状态（用户可修好后重试），且不无故覆写 status.json
    expect(statusMocks.buildNextStatus).not.toHaveBeenCalled()
    expect(statusMocks.saveNovelSessionStatus).not.toHaveBeenCalled()
  })

  it("DEF-W2-069: 草稿 JSON 损坏记入 errors，且最终刷盘失败时不吞错伪造 completed", async () => {
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed", de_ai_batch: readyState() })
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (path.includes("de-ai-batch-drafts")) return "{not-valid-json"
      return CHAPTER_1
    })
    const res = await acceptAllDeAiBatchDrafts("/p")
    expect(res.accepted).toBe(0)
    expect(res.skipped).toBe(1)
    expect(res.errors).toEqual([
      expect.objectContaining({ chapterNumber: 1, reason: "draft_corrupt" }),
    ])

    // 最终 flush 失败必须 reject
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed" })
    mockChapterFiles()
    mockLlmOk()
    mockUserMemoryEmpty()
    statusMocks.saveNovelSessionStatus.mockRejectedValue(new Error("final disk full"))
    await expect(runDeAiBatch("/p", { llmConfig })).rejects.toThrow("final disk full")
  })

  it("DEF-W2-083: concurrency 为 NaN / Infinity 时安全回落默认并发数", async () => {
    mockStatusOk()
    mockChapterFiles()
    mockLlmOk()
    mockUserMemoryEmpty()
    await runDeAiBatch("/p", { llmConfig, concurrency: Number.NaN })
    const nanCalls = statusMocks.buildNextStatus.mock.calls
    const savedNan = nanCalls[nanCalls.length - 1]?.[1].de_ai_batch as DeAiBatchState
    expect(savedNan.concurrency).toBe(3)

    await runDeAiBatch("/p", { llmConfig, concurrency: Number.POSITIVE_INFINITY })
    const infCalls = statusMocks.buildNextStatus.mock.calls
    const savedInf = infCalls[infCalls.length - 1]?.[1].de_ai_batch as DeAiBatchState
    expect(savedInf.concurrency).toBe(3)
  })
})

describe("DISC-006: de-ai-batch accept/reject/discard 路径安全、并发锁与缓存/FTS 同步", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsMocks.writeFile.mockResolvedValue(undefined)
    fsMocks.writeFileAtomic.mockResolvedValue(undefined)
    fsMocks.fileExists.mockResolvedValue(true)
    fsMocks.deleteFile.mockResolvedValue(undefined)
    ftsMocks.syncWikiFtsAfterWrite.mockResolvedValue(undefined)
    mockStatusOk()
    chapterUtilsMocks.findChapterFileByNumber.mockImplementation(async (_p: string, n: number) =>
      n === 1 ? "/p/wiki/chapters/第1章.md" : n === 2 ? "/p/wiki/chapters/第2章.md" : null,
    )
  })

  function twoReadyState(): DeAiBatchState {
    return {
      schemaVersion: DE_AI_BATCH_SCHEMA,
      batchId: "de-ai-batch-1",
      phase: "completed",
      concurrency: 3,
      startedAt: "2026-08-19T00:00:00.000Z",
      updatedAt: "2026-08-19T00:00:00.000Z",
      queue: [1, 2],
      perChapter: {
        1: { status: "ready", attempts: 1, draftPath: "/p/.novel/de-ai-batch-drafts/1.json" },
        2: { status: "ready", attempts: 1, draftPath: "/p/.novel/de-ai-batch-drafts/2.json" },
      },
    }
  }

  function makeDraft(chapterNumber: number, overrides: Record<string, unknown> = {}): string {
    const originalContent = chapterNumber === 1 ? CHAPTER_1 : CHAPTER_2
    return JSON.stringify({
      schemaVersion: DE_AI_BATCH_SCHEMA,
      batchId: "de-ai-batch-1",
      chapterNumber,
      sourcePath: `/p/wiki/chapters/第${chapterNumber}章.md`,
      originalContent,
      candidateContent: `第${chapterNumber}章改写后正文。`,
      dualPassScore: 42,
      avoidWordsHits: [],
      createdAt: "2026-08-19T00:00:00.000Z",
      updatedAt: "2026-08-19T00:00:00.000Z",
      ...overrides,
    })
  }

  it("isAllowedDeAiBatchChapterPath 仅放行项目内 wiki/chapters 与 QM/chapters 下的 .md 路径", () => {
    expect(isAllowedDeAiBatchChapterPath("/p", "/p/wiki/chapters/第1章.md")).toBe(true)
    expect(isAllowedDeAiBatchChapterPath("/p", "/p/QM/chapters/001.md")).toBe(true)
    expect(isAllowedDeAiBatchChapterPath("C:\\novel\\book", "C:\\novel\\book\\QM\\chapters\\ch01.md")).toBe(true)
    // 越界、目录穿越、编码穿越、非 .md、根路径、控制字符均拒绝
    expect(isAllowedDeAiBatchChapterPath("/p", "/p/wiki/chapters/../../etc/passwd.md")).toBe(false)
    expect(isAllowedDeAiBatchChapterPath("/p", "/p/wiki/chapters/%2e%2e/secret.md")).toBe(false)
    expect(isAllowedDeAiBatchChapterPath("/p", "/p/wiki/chapters/%252e%252e/secret.md")).toBe(false)
    expect(isAllowedDeAiBatchChapterPath("/p", "/p/wiki/chapters_evil/第1章.md")).toBe(false)
    expect(isAllowedDeAiBatchChapterPath("/p", "/outside/wiki/chapters/第1章.md")).toBe(false)
    expect(isAllowedDeAiBatchChapterPath("/p", "/p/wiki/chapters/第1章.txt")).toBe(false)
    expect(isAllowedDeAiBatchChapterPath("/p", "/p/wiki/chapters/.md")).toBe(false)
    expect(isAllowedDeAiBatchChapterPath("/p", "/p/wiki/chapters/")).toBe(false)
    expect(isAllowedDeAiBatchChapterPath("/", "/wiki/chapters/第1章.md")).toBe(false)
    expect(isAllowedDeAiBatchChapterPath("/p", "/p/wiki/chapters/第1章\x00.md")).toBe(false)
  })

  it("CWE-22 路径穿越（draft.sourcePath）与 batchId 不匹配均被拒绝且不落盘", async () => {
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed", de_ai_batch: twoReadyState() })
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (path.endsWith("/1.json")) {
        return makeDraft(1, { sourcePath: "/p/wiki/chapters/../../outside/evil.md" })
      }
      if (path.endsWith("/2.json")) {
        return makeDraft(2, { batchId: "de-ai-stale-batch" })
      }
      return CHAPTER_1
    })

    const result = await acceptAllDeAiBatchDrafts("/p", { chapterNumbers: [1, 2] })
    expect(result.accepted).toBe(0)
    expect(result.skipped).toBe(0)
    expect(result.conflicts).toEqual([])
    expect(result.errors).toEqual([
      expect.objectContaining({ chapterNumber: 1, reason: "invalid_chapter_path" }),
      expect.objectContaining({ chapterNumber: 2, reason: "draft_batch_mismatch" }),
    ])
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(chapterUtilsMocks.invalidateChapterCache).not.toHaveBeenCalled()
    expect(ftsMocks.syncWikiFtsAfterWrite).not.toHaveBeenCalled()
    expect(statusMocks.saveNovelSessionStatus).not.toHaveBeenCalled()

    // URL 编码目录穿越同样拒绝
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (path.endsWith("/1.json")) {
        return makeDraft(1, { sourcePath: "/p/wiki/chapters/%2e%2e/secret.md" })
      }
      return CHAPTER_1
    })
    const encodedRes = await acceptAllDeAiBatchDrafts("/p", { chapterNumbers: [1] })
    expect(encodedRes.accepted).toBe(0)
    expect(encodedRes.errors).toEqual([
      expect.objectContaining({ chapterNumber: 1, reason: "invalid_chapter_path" }),
    ])
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("采纳落盘后单次触发 invalidateChapterCache + syncWikiFtsAfterWrite（FTS 失败仅记 warn 不阻断）", async () => {
    statusMocks.loadNovelSessionStatus.mockResolvedValue({ status: "completed", de_ai_batch: twoReadyState() })
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (path.endsWith("/1.json")) return makeDraft(1)
      if (path.endsWith("/2.json")) return makeDraft(2)
      if (path.includes("第1章")) return CHAPTER_1
      if (path.includes("第2章")) return CHAPTER_2
      throw new Error(`unexpected read: ${path}`)
    })
    ftsMocks.syncWikiFtsAfterWrite.mockRejectedValueOnce(new Error("fts sqlite busy"))
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})

    const result = await acceptAllDeAiBatchDrafts("/p")
    expect(result).toEqual({ accepted: 2, skipped: 0, conflicts: [], errors: [] })
    expect(chapterUtilsMocks.invalidateChapterCache).toHaveBeenCalledTimes(1)
    expect(chapterUtilsMocks.invalidateChapterCache).toHaveBeenCalledWith("/p")
    expect(ftsMocks.syncWikiFtsAfterWrite).toHaveBeenCalledTimes(1)
    expect(ftsMocks.syncWikiFtsAfterWrite).toHaveBeenCalledWith("/p", [
      "/p/wiki/chapters/第1章.md",
      "/p/wiki/chapters/第2章.md",
    ])
    expect(warnSpy).toHaveBeenCalledWith(
      "de-ai-batch",
      "syncWikiFtsAfterWrite failed (non-fatal)",
      expect.objectContaining({ projectPath: "/p", acceptedCount: 2, error: "fts sqlite busy" }),
    )
    warnSpy.mockRestore()
  })

  it("并发 acceptAllDeAiBatchDrafts 在项目锁内串行执行读-改-写，第二次观测到已落盘内容并安全冲突跳过", async () => {
    let diskStatus: { status: string; de_ai_batch: DeAiBatchState } = {
      status: "completed",
      de_ai_batch: twoReadyState(),
    }
    const chapterFiles = new Map<string, string>([
      ["/p/wiki/chapters/第1章.md", CHAPTER_1],
    ])
    const lockOrder: string[] = []

    statusMocks.loadNovelSessionStatus.mockImplementation(async () => structuredClone(diskStatus))
    statusMocks.updateNovelSessionStatus.mockImplementation(async (pp: string, mutator: any) =>
      withProjectLock(`session-status:${pp}`, async () => {
        const snapshot = structuredClone(diskStatus)
        await new Promise((r) => setTimeout(r, 10))
        const next = await mutator(snapshot)
        if (!next) return null
        diskStatus = structuredClone(next)
        return next
      }),
    )
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (path.endsWith("/1.json")) return makeDraft(1)
      lockOrder.push(`read:${path}`)
      await new Promise((r) => setTimeout(r, 15))
      return chapterFiles.get(path) ?? ""
    })
    fsMocks.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
      lockOrder.push(`write:${path}`)
      chapterFiles.set(path, content)
    })

    const [resA, resB] = await Promise.all([
      acceptAllDeAiBatchDrafts("/p", { chapterNumbers: [1] }),
      acceptAllDeAiBatchDrafts("/p", { chapterNumbers: [1] }),
    ])

    // 仅一次成功写入，另一次在锁内重读后命中 DI-2 冲突跳过（不竞态双写）
    expect(resA.accepted + resB.accepted).toBe(1)
    expect(resA.conflicts.length + resB.conflicts.length).toBe(1)
    expect(lockOrder).toEqual([
      "read:/p/wiki/chapters/第1章.md",
      "write:/p/wiki/chapters/第1章.md",
      "read:/p/wiki/chapters/第1章.md",
    ])
    expect(diskStatus.de_ai_batch.perChapter[1].status).toBe("accepted")
  })

  it("并发 reject / accept / discard 经 updateDeAiBatchState 锁内增量合并，绝不互相覆盖 status.json", async () => {
    let diskStatus: { status: string; de_ai_batch: DeAiBatchState } = {
      status: "completed",
      de_ai_batch: twoReadyState(),
    }
    const chapterFiles = new Map<string, string>([
      ["/p/wiki/chapters/第1章.md", CHAPTER_1],
      ["/p/wiki/chapters/第2章.md", CHAPTER_2],
    ])

    statusMocks.loadNovelSessionStatus.mockImplementation(async () => structuredClone(diskStatus))
    statusMocks.updateNovelSessionStatus.mockImplementation(async (pp: string, mutator: any) =>
      withProjectLock(`session-status:${pp}`, async () => {
        const snapshot = structuredClone(diskStatus)
        await new Promise((r) => setTimeout(r, 10))
        const next = await mutator(snapshot)
        if (!next) return null
        diskStatus = structuredClone(next)
        return next
      }),
    )
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (path.endsWith("/1.json")) return makeDraft(1)
      if (path.endsWith("/2.json")) return makeDraft(2)
      return chapterFiles.get(path) ?? ""
    })
    fsMocks.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
      await new Promise((r) => setTimeout(r, 15))
      chapterFiles.set(path, content)
    })

    // 1. 两个并发 reject 不同章节 → 两者均保留（且绝不在锁外调 loadNovelSessionStatus）
    const [r1, r2] = await Promise.all([
      rejectDeAiBatchDraft("/p", 1),
      rejectDeAiBatchDraft("/p", 2),
    ])
    expect(r1).toBe(true)
    expect(r2).toBe(true)
    expect(statusMocks.loadNovelSessionStatus).not.toHaveBeenCalled()
    expect(diskStatus.de_ai_batch.perChapter[1].status).toBe("rejected")
    expect(diskStatus.de_ai_batch.perChapter[2].status).toBe("rejected")

    // 2. 重置为双 ready：并发 accept 第 1 章 + reject 第 2 章 → 1=accepted 且 2=rejected
    diskStatus = { status: "completed", de_ai_batch: twoReadyState() }
    chapterFiles.set("/p/wiki/chapters/第1章.md", CHAPTER_1)
    const [acceptRes, rejectRes] = await Promise.all([
      acceptAllDeAiBatchDrafts("/p", { chapterNumbers: [1] }),
      rejectDeAiBatchDraft("/p", 2),
    ])
    expect(acceptRes.accepted).toBe(1)
    expect(rejectRes).toBe(true)
    expect(diskStatus.de_ai_batch.perChapter[1].status).toBe("accepted")
    expect(diskStatus.de_ai_batch.perChapter[2].status).toBe("rejected")

    // 3. 重置为双 ready：accept 写盘中途并发 discard → discard 生效且 accept 回写不复活已丢弃批次
    diskStatus = { status: "completed", de_ai_batch: twoReadyState() }
    chapterFiles.set("/p/wiki/chapters/第1章.md", CHAPTER_1)
    let notifyWriteEntered!: () => void
    const writeEntered = new Promise<void>((resolve) => {
      notifyWriteEntered = resolve
    })
    let releaseWrite!: () => void
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve
    })
    fsMocks.writeFileAtomic.mockImplementationOnce(async (path: string, content: string) => {
      notifyWriteEntered()
      await writeGate
      chapterFiles.set(path, content)
    })

    const acceptInFlight = acceptAllDeAiBatchDrafts("/p", { chapterNumbers: [1] })
    await writeEntered
    const discarded = await discardDeAiBatch("/p")
    expect(discarded).toBe(true)
    releaseWrite()
    await acceptInFlight

    expect(diskStatus.de_ai_batch.phase).toBe("idle")
    expect(diskStatus.de_ai_batch.perChapter).toEqual({})
    expect(diskStatus.de_ai_batch.queue).toEqual([])
  })
})

describe("DISC-001: 锁内启动/恢复守卫与增量章节补丁持久化", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsMocks.createDirectory.mockResolvedValue(undefined)
    fsMocks.writeFileAtomic.mockResolvedValue(undefined)
    fsMocks.writeFile.mockResolvedValue(undefined)
    fsMocks.fileExists.mockResolvedValue(true)
    fsMocks.deleteFile.mockResolvedValue(undefined)
    ftsMocks.syncWikiFtsAfterWrite.mockResolvedValue(undefined)
    projectMetaMocks.loadNovelProjectMeta.mockResolvedValue({ genre: "玄幻" })
    mockChapterFiles()
    mockLlmOk()
    mockUserMemoryEmpty()
  })

  function makeBatchState(overrides: Partial<DeAiBatchState> = {}): DeAiBatchState {
    return {
      schemaVersion: DE_AI_BATCH_SCHEMA,
      batchId: "de-ai-existing",
      phase: "paused",
      concurrency: 3,
      startedAt: "2026-08-19T00:00:00.000Z",
      updatedAt: "2026-08-19T00:00:00.000Z",
      queue: [1, 2],
      perChapter: {
        1: { status: "ready", attempts: 1, draftPath: "/p/.novel/de-ai-batch-drafts/1.json" },
        2: { status: "pending", attempts: 0 },
      },
      ...overrides,
    }
  }

  function setupLockedDisk(initialStatus: Record<string, unknown> | null) {
    let disk: Record<string, unknown> | null = initialStatus ? structuredClone(initialStatus) : null
    statusMocks.buildNextStatus.mockImplementation((base: any, overrides: any) => ({ ...base, ...overrides }))
    statusMocks.loadNovelSessionStatus.mockImplementation(async () => (disk ? structuredClone(disk) : null))
    statusMocks.saveNovelSessionStatus.mockImplementation(async (_pp: string, next: any) => {
      disk = next ? structuredClone(next) : null
    })
    statusMocks.updateNovelSessionStatus.mockImplementation(async (pp: string, mutator: any) =>
      withProjectLock(`session-status:${pp}`, async () => {
        const snapshot = disk ? structuredClone(disk) : null
        const next = await mutator(snapshot)
        if (!next) return null
        await statusMocks.saveNovelSessionStatus(pp, next)
        return next
      }),
    )
    return {
      getDisk: () => (disk ? structuredClone(disk) : null) as { status?: string; de_ai_batch?: DeAiBatchState } | null,
      setDisk: (next: Record<string, unknown> | null) => {
        disk = next ? structuredClone(next) : null
      },
    }
  }

  it("恢复竞态：准备阶段被并发 discardDeAiBatch（idle）→ 短路返回 idle 且不调 LLM", async () => {
    const { getDisk } = setupLockedDisk({ status: "completed", de_ai_batch: makeBatchState() })
    projectMetaMocks.loadNovelProjectMeta.mockImplementationOnce(async () => {
      await discardDeAiBatch("/p")
      return { genre: "玄幻" }
    })

    const summary = await runDeAiBatch("/p", { llmConfig })
    expect(summary.phase).toBe("idle")
    expect(llmMocks.streamChat).not.toHaveBeenCalled()
    expect(getDisk()?.de_ai_batch?.phase).toBe("idle")
    expect(getDisk()?.de_ai_batch?.perChapter).toEqual({})
  })

  it("恢复竞态：准备阶段被并发 running 批次替换 → fail-closed 报错且不覆写活跃批次", async () => {
    const { getDisk, setDisk } = setupLockedDisk({ status: "completed", de_ai_batch: makeBatchState() })
    const liveBatch = makeBatchState({ batchId: "de-ai-live", phase: "running" })
    projectMetaMocks.loadNovelProjectMeta.mockImplementationOnce(async () => {
      setDisk({ status: "completed", de_ai_batch: liveBatch })
      return { genre: "玄幻" }
    })

    await expect(runDeAiBatch("/p", { llmConfig })).rejects.toThrow("批量去AI味已有运行中的并发批次")
    expect(llmMocks.streamChat).not.toHaveBeenCalled()
    expect(getDisk()?.de_ai_batch?.batchId).toBe("de-ai-live")
    expect(getDisk()?.de_ai_batch?.phase).toBe("running")
  })

  it("恢复竞态：准备阶段被含未采纳草稿的新批次替换 → 抛出 DeAiBatchUnacceptedDraftsError", async () => {
    const { getDisk, setDisk } = setupLockedDisk({ status: "completed", de_ai_batch: makeBatchState() })
    const otherBatch = makeBatchState({
      batchId: "de-ai-other",
      phase: "completed",
      perChapter: {
        1: { status: "accepted", attempts: 1 },
        2: { status: "ready", attempts: 1, draftPath: "/p/.novel/de-ai-batch-drafts/2.json" },
      },
    })
    projectMetaMocks.loadNovelProjectMeta.mockImplementationOnce(async () => {
      setDisk({ status: "completed", de_ai_batch: otherBatch })
      return { genre: "玄幻" }
    })

    const err = await runDeAiBatch("/p", { llmConfig }).catch((e) => e)
    expect(err).toBeInstanceOf(DeAiBatchUnacceptedDraftsError)
    expect((err as DeAiBatchUnacceptedDraftsError).chapters).toEqual([2])
    expect(llmMocks.streamChat).not.toHaveBeenCalled()
    expect(getDisk()?.de_ai_batch?.batchId).toBe("de-ai-other")
  })

  it("恢复竞态：批次被已采纳批次替换、de_ai_batch 清空或 status.json 删除 → 均 fail-closed 不复活旧批次", async () => {
    // 1. 被全 accepted 的不同批次替换
    const d1 = setupLockedDisk({ status: "completed", de_ai_batch: makeBatchState() })
    const acceptedBatch = makeBatchState({
      batchId: "de-ai-accepted",
      phase: "completed",
      perChapter: {
        1: { status: "accepted", attempts: 1 },
        2: { status: "accepted", attempts: 1 },
      },
    })
    projectMetaMocks.loadNovelProjectMeta.mockImplementationOnce(async () => {
      d1.setDisk({ status: "completed", de_ai_batch: acceptedBatch })
      return { genre: "玄幻" }
    })
    await expect(runDeAiBatch("/p", { llmConfig })).rejects.toThrow("待续跑批次已被并发替换或清理")
    expect(d1.getDisk()?.de_ai_batch?.batchId).toBe("de-ai-accepted")

    // 2. de_ai_batch 字段被并发清空
    const d2 = setupLockedDisk({ status: "completed", de_ai_batch: makeBatchState() })
    projectMetaMocks.loadNovelProjectMeta.mockImplementationOnce(async () => {
      d2.setDisk({ status: "completed" })
      return { genre: "玄幻" }
    })
    await expect(runDeAiBatch("/p", { llmConfig })).rejects.toThrow("待续跑批次已被并发替换或清理")
    expect(d2.getDisk()?.de_ai_batch).toBeUndefined()

    // 3. status.json 文件被并发删除（mutator 未被调用，同样必须 fail-closed）
    const d3 = setupLockedDisk({ status: "completed", de_ai_batch: makeBatchState() })
    projectMetaMocks.loadNovelProjectMeta.mockImplementationOnce(async () => {
      d3.setDisk(null)
      return { genre: "玄幻" }
    })
    await expect(runDeAiBatch("/p", { llmConfig })).rejects.toThrow("待续跑批次已被并发替换或清理")
    expect(d3.getDisk()).toBeNull()
    expect(llmMocks.streamChat).not.toHaveBeenCalled()
  })

  it("恢复竞态：同 batchId 并发双续跑（paused → running）被阻止；崩溃恢复（initialPhase=running）保留放行", async () => {
    // 1. 锁前 paused，持锁前被另一并发调用拉起为 running → 拒绝重入并保护在途章节
    const d1 = setupLockedDisk({ status: "completed", de_ai_batch: makeBatchState({ phase: "paused" }) })
    projectMetaMocks.loadNovelProjectMeta.mockImplementationOnce(async () => {
      d1.setDisk({
        status: "completed",
        de_ai_batch: makeBatchState({
          phase: "running",
          perChapter: {
            1: { status: "ready", attempts: 1 },
            2: { status: "running", attempts: 1 },
          },
        }),
      })
      return { genre: "玄幻" }
    })
    await expect(runDeAiBatch("/p", { llmConfig })).rejects.toThrow("批量去AI味已有运行中的并发批次")
    expect(llmMocks.streamChat).not.toHaveBeenCalled()
    expect(d1.getDisk()?.de_ai_batch?.perChapter[2].status).toBe("running")

    // 2. 崩溃恢复：锁前即 running（进程异常退出遗留）→ 允许重置 running→pending 并续跑完成
    const d2 = setupLockedDisk({
      status: "completed",
      de_ai_batch: makeBatchState({
        batchId: "de-ai-crash",
        phase: "running",
        perChapter: {
          1: { status: "ready", attempts: 1, draftPath: "/p/.novel/de-ai-batch-drafts/1.json" },
          2: { status: "running", attempts: 1 },
        },
      }),
    })
    const summary = await runDeAiBatch("/p", { llmConfig })
    expect(summary.batchId).toBe("de-ai-crash")
    expect(summary.phase).toBe("completed")
    expect(summary.processed).toBe(2)
    expect(llmMocks.streamChat).toHaveBeenCalledTimes(1)
    expect(d2.getDisk()?.de_ai_batch?.phase).toBe("completed")
    expect(d2.getDisk()?.de_ai_batch?.perChapter[2].status).toBe("ready")
  })

  it("恢复竞态：锁内剩余队列归零（completed 直接短路不重写；paused 自动转 completed 短路）", async () => {
    // 1. 磁盘已被并发推进为 completed 且全 ready → 短路且不重复 save
    const d1 = setupLockedDisk({ status: "completed", de_ai_batch: makeBatchState({ phase: "paused" }) })
    projectMetaMocks.loadNovelProjectMeta.mockImplementationOnce(async () => {
      d1.setDisk({
        status: "completed",
        de_ai_batch: makeBatchState({
          phase: "completed",
          perChapter: {
            1: { status: "ready", attempts: 1 },
            2: { status: "ready", attempts: 1 },
          },
        }),
      })
      return { genre: "玄幻" }
    })
    const s1 = await runDeAiBatch("/p", { llmConfig })
    expect(s1.phase).toBe("completed")
    expect(s1.processed).toBe(2)
    expect(statusMocks.saveNovelSessionStatus).not.toHaveBeenCalled()
    expect(llmMocks.streamChat).not.toHaveBeenCalled()

    // 2. 磁盘仍 paused 但剩余章节已全部被标记 settled → 锁内收口为 completed 并短路
    const d2 = setupLockedDisk({ status: "completed", de_ai_batch: makeBatchState({ phase: "paused" }) })
    projectMetaMocks.loadNovelProjectMeta.mockImplementationOnce(async () => {
      d2.setDisk({
        status: "completed",
        de_ai_batch: makeBatchState({
          phase: "paused",
          perChapter: {
            1: { status: "ready", attempts: 1 },
            2: { status: "accepted", attempts: 1 },
          },
        }),
      })
      return { genre: "玄幻" }
    })
    const s2 = await runDeAiBatch("/p", { llmConfig })
    expect(s2.phase).toBe("completed")
    expect(s2.processed).toBe(2)
    expect(d2.getDisk()?.de_ai_batch?.phase).toBe("completed")
    expect(llmMocks.streamChat).not.toHaveBeenCalled()
  })

  it("新批次启动竞态（!forceFresh）：阻止覆写并发 running 或含未采纳草稿的批次；forceFresh 可显式覆盖", async () => {
    // 1. 并发 running 阻止启动
    const d1 = setupLockedDisk({ status: "completed" })
    projectMetaMocks.loadNovelProjectMeta.mockImplementationOnce(async () => {
      d1.setDisk({ status: "completed", de_ai_batch: makeBatchState({ batchId: "de-ai-live", phase: "running" }) })
      return { genre: "玄幻" }
    })
    await expect(runDeAiBatch("/p", { llmConfig })).rejects.toThrow("批量去AI味已有运行中的并发批次")
    expect(d1.getDisk()?.de_ai_batch?.batchId).toBe("de-ai-live")

    // 2. 准备阶段出现带未采纳草稿的并发新批次 → 阻止覆盖
    const d2 = setupLockedDisk({ status: "completed" })
    projectMetaMocks.loadNovelProjectMeta.mockImplementationOnce(async () => {
      d2.setDisk({
        status: "completed",
        de_ai_batch: makeBatchState({
          batchId: "de-ai-concurrent-done",
          phase: "completed",
          perChapter: { 1: { status: "ready", attempts: 1 }, 2: { status: "skipped", attempts: 1 } },
        }),
      })
      return { genre: "玄幻" }
    })
    const errConcurrent = await runDeAiBatch("/p", { llmConfig }).catch((e) => e)
    expect(errConcurrent).toBeInstanceOf(DeAiBatchUnacceptedDraftsError)
    expect((errConcurrent as DeAiBatchUnacceptedDraftsError).chapters).toEqual([1])
    expect(d2.getDisk()?.de_ai_batch?.batchId).toBe("de-ai-concurrent-done")

    // 3. 存在未采纳草稿时，以显式 chapterNumbers 子集无 forceFresh 启动 → 阻止覆盖；forceFresh: true 放行
    const d3 = setupLockedDisk({
      status: "completed",
      de_ai_batch: makeBatchState({
        batchId: "de-ai-paused",
        phase: "paused",
        perChapter: { 1: { status: "ready", attempts: 1 }, 2: { status: "pending", attempts: 0 } },
      }),
    })
    const errSubset = await runDeAiBatch("/p", { llmConfig, chapterNumbers: [2] }).catch((e) => e)
    expect(errSubset).toBeInstanceOf(DeAiBatchUnacceptedDraftsError)
    expect((errSubset as DeAiBatchUnacceptedDraftsError).chapters).toEqual([1])
    expect(llmMocks.streamChat).not.toHaveBeenCalled()

    const forced = await runDeAiBatch("/p", { llmConfig, chapterNumbers: [2], forceFresh: true })
    expect(forced.phase).toBe("completed")
    expect(forced.total).toBe(1)
    expect(forced.processed).toBe(1)
    expect(d3.getDisk()?.de_ai_batch?.batchId).toBe(forced.batchId)
  })

  it("运行中并发 accept / reject 绝不被迟到的调度器补丁或 flushAndFinalize 覆盖", async () => {
    const CHAPTER_3 = "---\nchapter_number: 3\ntitle: 第三章\n---\n\n第三章正文内容。"
    const diskDrafts = new Map<string, string>()
    const chapterFiles = new Map<string, string>([
      ["/p/wiki/chapters/第1章.md", CHAPTER_1],
      ["/p/wiki/chapters/第2章.md", CHAPTER_2],
      ["/p/wiki/chapters/第3章.md", CHAPTER_3],
    ])
    fsMocks.listDirectory.mockResolvedValue([
      { name: "第1章.md", path: "/p/wiki/chapters/第1章.md", is_dir: false },
      { name: "第2章.md", path: "/p/wiki/chapters/第2章.md", is_dir: false },
      { name: "第3章.md", path: "/p/wiki/chapters/第3章.md", is_dir: false },
    ])
    chapterUtilsMocks.findChapterFileByNumber.mockImplementation(
      async (_p: string, n: number) => `/p/wiki/chapters/第${n}章.md`,
    )
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (diskDrafts.has(path)) return diskDrafts.get(path)!
      if (chapterFiles.has(path)) return chapterFiles.get(path)!
      throw new Error(`unexpected read: ${path}`)
    })
    fsMocks.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
      if (path.includes("de-ai-batch-drafts")) {
        diskDrafts.set(path, content)
      } else {
        chapterFiles.set(path, content)
      }
    })

    const { getDisk } = setupLockedDisk({ status: "completed" })
    let callIndex = 0
    llmMocks.streamChat.mockImplementation(async (_c: any, _m: any, callbacks: any) => {
      callIndex += 1
      if (callIndex === 2) {
        // 第 1 章已 ready 并落盘 → 并发采纳第 1 章
        expect(await acceptDeAiBatchDraft("/p", 1)).toBe(true)
        expect(getDisk()?.de_ai_batch?.perChapter[1].status).toBe("accepted")
      }
      if (callIndex === 3) {
        // 第 2 章已 ready 并落盘 → 并发驳回第 2 章
        expect(await rejectDeAiBatchDraft("/p", 2)).toBe(true)
        expect(getDisk()?.de_ai_batch?.perChapter[2].status).toBe("rejected")
      }
      callbacks.onToken(`第${callIndex}章改写正文。`)
      callbacks.onDone()
    })

    const summary = await runDeAiBatch("/p", { llmConfig, concurrency: 1 })
    expect(summary.phase).toBe("completed")
    expect(summary.processed).toBe(3)
    const finalBatch = getDisk()?.de_ai_batch
    expect(finalBatch?.phase).toBe("completed")
    expect(finalBatch?.perChapter[1].status).toBe("accepted")
    expect(finalBatch?.perChapter[2].status).toBe("rejected")
    expect(finalBatch?.perChapter[3].status).toBe("ready")
    expect(Object.keys(finalBatch?.echoSignatures ?? {}).sort()).toEqual(["1", "2", "3"])
  })

  it("运行中并发 discardDeAiBatch → 增量补丁与 flushAndFinalize 均不复活已丢弃批次", async () => {
    const { getDisk } = setupLockedDisk({ status: "completed" })
    let callIndex = 0
    llmMocks.streamChat.mockImplementation(async (_c: any, _m: any, callbacks: any) => {
      callIndex += 1
      if (callIndex === 2) {
        expect(await discardDeAiBatch("/p")).toBe(true)
      }
      callbacks.onToken(`第${callIndex}章改写正文。`)
      callbacks.onDone()
    })

    await runDeAiBatch("/p", { llmConfig, concurrency: 1 })
    const diskBatch = getDisk()?.de_ai_batch
    expect(diskBatch?.phase).toBe("idle")
    expect(diskBatch?.perChapter).toEqual({})
    expect(diskBatch?.queue).toEqual([])
  })

  it("createDeAiChapterStatePersister 瞬态失败重放不覆盖 accepted/rejected，且最终刷盘失败必须 reject", async () => {
    const { getDisk, setDisk } = setupLockedDisk({
      status: "completed",
      de_ai_batch: makeBatchState({
        batchId: "de-ai-retry",
        phase: "running",
        queue: [1, 2, 3],
        perChapter: {
          1: { status: "running", attempts: 1 },
          2: { status: "running", attempts: 1 },
          3: { status: "pending", attempts: 0 },
        },
      }),
    })

    const baseSave = statusMocks.saveNovelSessionStatus.getMockImplementation()!
    let failedOnce = false
    statusMocks.saveNovelSessionStatus.mockImplementation(async (pp: string, next: any) => {
      if (!failedOnce) {
        failedOnce = true
        throw new Error("transient io error")
      }
      return baseSave(pp, next)
    })

    const persister = createDeAiChapterStatePersister("/p", "de-ai-retry", () => "2026-08-20T00:00:00.000Z")
    persister.persistChapter(1, { status: "ready", attempts: 1, updatedAt: "2026-08-20T00:00:00.000Z" })
    persister.persistChapter(2, { status: "ready", attempts: 1, updatedAt: "2026-08-20T00:00:00.000Z" })
    persister.persistEchoSignature(1, {
      paragraphBuckets: [1, 2, 1, 0],
      sentenceLengthHash: 42,
      transitionDensityBucket: 1,
      length: 1200,
      ngramHashes: [11, 22],
    })
    // 等待第一次 drain 失败后，模拟用户并发将第 1 章采纳、第 2 章驳回
    await new Promise((r) => setTimeout(r, 10))
    const cur = getDisk()!
    cur.de_ai_batch!.perChapter[1] = { status: "accepted", attempts: 1 }
    cur.de_ai_batch!.perChapter[2] = { status: "rejected", attempts: 1 }
    setDisk(cur)

    persister.persistChapter(3, { status: "ready", attempts: 1, updatedAt: "2026-08-20T00:00:01.000Z" })
    await persister.flush()

    const afterFlush = getDisk()?.de_ai_batch
    expect(afterFlush?.perChapter[1].status).toBe("accepted")
    expect(afterFlush?.perChapter[2].status).toBe("rejected")
    expect(afterFlush?.perChapter[3].status).toBe("ready")
    expect(afterFlush?.echoSignatures?.[1]?.sentenceLengthHash).toBe(42)

    // 最终 flushAndFinalize 写盘失败（启动宣示已成功）→ runDeAiBatch 必须 reject
    setupLockedDisk({ status: "completed" })
    const lockedSave = statusMocks.saveNovelSessionStatus.getMockImplementation()!
    statusMocks.saveNovelSessionStatus.mockImplementation(async (pp: string, next: any) => {
      if (next?.de_ai_batch?.phase === "completed") {
        throw new Error("final flush failed")
      }
      return lockedSave(pp, next)
    })
    await expect(runDeAiBatch("/p", { llmConfig })).rejects.toThrow("final flush failed")
  })
})
