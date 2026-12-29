// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Wave 2 高覆盖单测：use-prefers-reduced-motion / outline-chat-store / wiki-store

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Mock } from "vitest"
import { act, renderHook } from "@testing-library/react"

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: vi.fn(),
    writeFileAtomic: vi.fn(),
    createDirectory: vi.fn(),
  }
})

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { resetConfirmDialogForTests, setConfirmDialogHandler } from "@/lib/confirm-dialog"
import { runRegisteredProjectResetCallbacks } from "@/lib/project-reset-registry"
import {
  preferredScrollBehavior,
  prefersReducedMotionNow,
  usePrefersReducedMotion,
} from "@/hooks/use-prefers-reduced-motion"
import {
  flushStreamingContent,
  resetOutlineChatStreamBuffers,
  useOutlineChatStore,
} from "./outline-chat-store"
import {
  DEFAULT_NOVEL_CONFIG,
  DEFAULT_RERANK_CONFIG,
  TASK_PROMPT_KEYS,
  useWikiStore,
} from "./wiki-store"
import type { WikiProject } from "@/types/wiki"
import type { TrashItem } from "@/lib/trash"

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeProject(path: string, id = "proj-1", name = "TestBook"): WikiProject {
  return { id, name, path }
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

function resetStores(): void {
  resetOutlineChatStreamBuffers()
  useWikiStore.setState({
    project: null,
    fileTree: [],
    fileTreeProjectPath: null,
    selectedFile: null,
    selectedTrashItem: null,
    fileContent: "",
    pendingEditorHighlight: null,
    pendingScrollImageSrc: null,
    selectedMemoryCenterEntry: null,
    chatExpanded: false,
    chatDockPosition: "bottom",
    searchPanelOpen: false,
    focusMode: false,
    activeView: "wiki",
    activeSettingsCategory: null,
    selectedSoulId: null,
    selectedSoulTab: "project",
    selectedSoulSection: "builtIn",
    returnContext: null,
    worldLibraryTarget: null,
    selectedReviewDimension: null,
    pendingBookOptimizationPreset: null,
    mcpConfig: null,
    selectedReviewFilePath: "",
    thrilSoftGateAcknowledgedByChapter: {},
    selectedDismantlingProjectId: null,
    selectedSkillLibrarySkillId: null,
    skillLibraryDraftDirty: false,
    selectedWritingSkillLibrarySkillId: null,
    writingSkillLibraryDraftDirty: false,
    settingsDraftDirty: false,
    bindingVersion: 0,
    finalChapterSave: null,
    lintRun: null,
    reviewRun: null,
    reviewRunAbortController: null,
    theme: "system",
    uiFontSizeScale: 1,
    offlineMode: false,
    dataVersion: 0,
    chapterCreateNonce: 0,
  })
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
}

const originalMatchMedia = window.matchMedia

beforeEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  localStorage.clear()
  resetConfirmDialogForTests()
  ;(readFile as Mock).mockReset()
  ;(writeFileAtomic as Mock).mockReset()
  ;(createDirectory as Mock).mockReset()
  ;(readFile as Mock).mockResolvedValue('{"conversations":[],"activeConversationId":null}')
  ;(writeFileAtomic as Mock).mockResolvedValue(undefined)
  ;(createDirectory as Mock).mockResolvedValue(undefined)
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  })
  resetStores()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  resetConfirmDialogForTests()
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  })
})

// ── 1. use-prefers-reduced-motion ───────────────────────────────────────────────

describe("use-prefers-reduced-motion", () => {
  it("matchMedia 缺失时安全返回 false 与 smooth，且 Hook 不报错", () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: undefined,
    })

    expect(prefersReducedMotionNow()).toBe(false)
    expect(preferredScrollBehavior()).toBe("smooth")

    const { result, unmount } = renderHook(() => usePrefersReducedMotion())
    expect(result.current).toBe(false)
    unmount()
  })

  it("现代 MediaQueryList 支持 addEventListener/removeEventListener 与状态响应", () => {
    let matches = true
    let listener: (() => void) | null = null
    const addEventListener = vi.fn((_event: string, cb: () => void) => {
      listener = cb
    })
    const removeEventListener = vi.fn()

    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn(() => ({
        get matches() {
          return matches
        },
        media: "(prefers-reduced-motion: reduce)",
        addEventListener,
        removeEventListener,
      })),
    })

    expect(prefersReducedMotionNow()).toBe(true)
    expect(preferredScrollBehavior()).toBe("auto")

    const { result, unmount } = renderHook(() => usePrefersReducedMotion())
    expect(result.current).toBe(true)
    expect(addEventListener).toHaveBeenCalledWith("change", expect.any(Function))

    act(() => {
      matches = false
      listener?.()
    })
    expect(result.current).toBe(false)
    expect(preferredScrollBehavior()).toBe("smooth")

    unmount()
    expect(removeEventListener).toHaveBeenCalledWith("change", expect.any(Function))
  })

  it("旧版 MediaQueryList 回退到 addListener/removeListener", () => {
    let matches = false
    let listener: (() => void) | null = null
    const addListener = vi.fn((cb: () => void) => {
      listener = cb
    })
    const removeListener = vi.fn()

    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn(() => ({
        get matches() {
          return matches
        },
        media: "(prefers-reduced-motion: reduce)",
        addListener,
        removeListener,
      })),
    })

    const { result, unmount } = renderHook(() => usePrefersReducedMotion())
    expect(result.current).toBe(false)
    expect(addListener).toHaveBeenCalledTimes(1)

    act(() => {
      matches = true
      listener?.()
    })
    expect(result.current).toBe(true)

    unmount()
    expect(removeListener).toHaveBeenCalledTimes(1)
  })
})

// ── 2. outline-chat-store ───────────────────────────────────────────────────────

describe("outline-chat-store", () => {
  it("会话增删改查、标题派生与 replaceLastAssistant 全分支", async () => {
    useWikiStore.getState().setProject(makeProject("E:\\Novel\\"))

    const store = useOutlineChatStore.getState()
    const id1 = store.createConversation()
    const id2 = store.createConversation()
    await flushMicrotasks()

    expect(useOutlineChatStore.getState().activeConversationId).toBe(id2)
    store.setActiveConversation(id1)
    expect(useOutlineChatStore.getState().activeConversationId).toBe(id1)

    // 空会话直接 replaceLastAssistant -> push 新 assistant 并保留默认标题
    const initialTitle = useOutlineChatStore.getState().conversations.find((c) => c.id === id1)!.title
    store.replaceLastAssistant(id1, "首条回复", ["doc.md"])
    const convAfterFirst = useOutlineChatStore.getState().conversations.find((c) => c.id === id1)!
    expect(convAfterFirst.messages).toHaveLength(1)
    expect(convAfterFirst.messages[0]!.role).toBe("assistant")
    expect(convAfterFirst.messages[0]!.sources).toEqual(["doc.md"])
    expect(convAfterFirst.title).toBe(initialTitle)

    // 末尾已是 assistant 时原地替换，且不影响其他会话
    store.replaceLastAssistant(id1, "更新后的回复", ["a.md", "b.md"])
    expect(
      useOutlineChatStore.getState().conversations.find((c) => c.id === id1)!.messages[0]!.content,
    ).toBe("更新后的回复")

    // 添加 <=20 字用户消息后 replaceLastAssistant 追加新 assistant 并派生短标题
    store.addMessage(id1, { id: "u1", role: "user", content: "短标题问题" })
    store.replaceLastAssistant(id1, "回答短标题")
    const convShort = useOutlineChatStore.getState().conversations.find((c) => c.id === id1)!
    expect(convShort.title).toBe("短标题问题")
    expect(convShort.messages).toHaveLength(3)

    // 添加 >20 字用户消息触发省略号截断
    store.addMessage(id2, {
      id: "u2",
      role: "user",
      content: "这是一个长度超过二十个字符的大纲规划长标题测试内容",
    })
    store.replaceLastAssistant(id2, "回答长标题")
    const convLong = useOutlineChatStore.getState().conversations.find((c) => c.id === id2)!
    expect(convLong.title).toBe("这是一个长度超过二十个字符的大纲规划长标...")

    // removeLastMessage 仅裁剪目标会话
    store.removeLastMessage(id2)
    expect(useOutlineChatStore.getState().conversations.find((c) => c.id === id2)!.messages).toHaveLength(1)
    expect(useOutlineChatStore.getState().conversations.find((c) => c.id === id1)!.messages).toHaveLength(3)

    // deleteConversation：先删非活跃会话，再删活跃会话
    store.deleteConversation(id2)
    expect(useOutlineChatStore.getState().activeConversationId).toBe(id1)
    store.deleteConversation(id1)
    expect(useOutlineChatStore.getState().activeConversationId).toBeNull()
    expect(useOutlineChatStore.getState().conversations).toEqual([])
  })

  it("流式缓冲节流、flushStreamingContent、空字符串重置与项目重置回调", () => {
    vi.useFakeTimers()

    const store = useOutlineChatStore.getState()
    // 空缓冲下 flush / reset 无副作用
    flushStreamingContent()
    resetOutlineChatStreamBuffers()
    store.setStreamingContent("")
    expect(useOutlineChatStore.getState().streamingContent).toBe("")

    // 首次写入启动 32ms 定时器，连续写入合并 pendingDisplay
    store.setIsStreaming(true)
    store.setStreamingContent("chunk-1")
    store.setStreamingContent("chunk-1+2")
    expect(useOutlineChatStore.getState().streamingContent).toBe("")

    // 定时器到期自动刷出
    vi.advanceTimersByTime(35)
    expect(useOutlineChatStore.getState().streamingContent).toBe("chunk-1+2")

    // 手动 flushStreamingContent 提前刷出并清定时器
    store.setStreamingContent("manual-flush")
    flushStreamingContent()
    expect(useOutlineChatStore.getState().streamingContent).toBe("manual-flush")

    // 空字符串同步清空进行中的定时器
    store.setStreamingContent("pending-clear")
    store.setStreamingContent("")
    expect(useOutlineChatStore.getState().streamingContent).toBe("")
    vi.advanceTimersByTime(50)
    expect(useOutlineChatStore.getState().streamingContent).toBe("")

    // resetOutlineChatStreamBuffers 取消定时器并清 isStreaming
    store.setIsStreaming(true)
    store.setStreamingContent("before-reset")
    runRegisteredProjectResetCallbacks()
    expect(useOutlineChatStore.getState().streamingContent).toBe("")
    expect(useOutlineChatStore.getState().isStreaming).toBe(false)
    vi.advanceTimersByTime(50)
    expect(useOutlineChatStore.getState().streamingContent).toBe("")
  })

  it("useWikiStore 订阅在规范化路径变更时重置，等价尾斜杠不变时不重置", () => {
    useWikiStore.getState().setProject(makeProject("E:\\BookA"))
    const convId = useOutlineChatStore.getState().createConversation()
    useOutlineChatStore.getState().setIsStreaming(true)
    useOutlineChatStore.getState().setStreamingContent("live")

    // 同路径带尾斜杠归一化一致，不应重置
    useWikiStore.getState().setProject(makeProject("E:/BookA///"))
    expect(useOutlineChatStore.getState().conversations).toHaveLength(1)
    expect(useOutlineChatStore.getState().activeConversationId).toBe(convId)

    // 切换不同项目触发订阅重置
    useWikiStore.getState().setProject(makeProject("E:/BookB", "proj-2", "BookB"))
    expect(useOutlineChatStore.getState().conversations).toEqual([])
    expect(useOutlineChatStore.getState().activeConversationId).toBeNull()
    expect(useOutlineChatStore.getState().isStreaming).toBe(false)
    expect(useOutlineChatStore.getState().loaded).toBe(false)

    // 切回 null 也触发重置
    useOutlineChatStore.setState({ loaded: true, loadedProjectPath: "E:/BookB" })
    useWikiStore.getState().setProject(null)
    expect(useOutlineChatStore.getState().loaded).toBe(false)
    expect(useOutlineChatStore.getState().loadedProjectPath).toBeNull()
  })

  it("loadFromDisk 覆盖无项目、项目切换、ENOENT、读取失败、坏 JSON、非对象根、无效数组、成功与竞态取消", async () => {
    // 1) 无项目且 loadedProjectPath === null -> 直接返回
    await useOutlineChatStore.getState().loadFromDisk()
    expect(readFile).not.toHaveBeenCalled()

    // 2) 无项目但 loadedProjectPath !== null -> 重置缓冲与状态
    useOutlineChatStore.setState({
      conversations: [{ id: "old", title: "old", createdAt: 1, messages: [] }],
      activeConversationId: "old",
      loaded: true,
      loadedProjectPath: "E:/Old",
      loadError: "err",
      saveError: "serr",
    })
    await useOutlineChatStore.getState().loadFromDisk()
    expect(useOutlineChatStore.getState().loadedProjectPath).toBeNull()
    expect(useOutlineChatStore.getState().conversations).toEqual([])
    expect(useOutlineChatStore.getState().loadError).toBeNull()

    // 3) 项目路径切换（prevProjectPath !== projectPath）清空旧状态并加载成功
    useWikiStore.getState().setProject(makeProject("E:/BookA"))
    useOutlineChatStore.setState({
      conversations: [{ id: "stale", title: "stale", createdAt: 1, messages: [] }],
      loaded: true,
      loadedProjectPath: "E:/Other",
    })
    ;(readFile as Mock).mockResolvedValueOnce(
      JSON.stringify({
        conversations: [{ id: "c1", title: "T1", createdAt: 10, messages: [] }],
        activeConversationId: "c1",
      }),
    )
    await useOutlineChatStore.getState().loadFromDisk()
    expect(useOutlineChatStore.getState().conversations).toHaveLength(1)
    expect(useOutlineChatStore.getState().activeConversationId).toBe("c1")
    expect(useOutlineChatStore.getState().loadedProjectPath).toBe("E:/BookA")

    // 4) 空对象与非字符串 activeConversationId
    ;(readFile as Mock).mockResolvedValueOnce(JSON.stringify({ activeConversationId: 123 }))
    await useOutlineChatStore.getState().loadFromDisk()
    expect(useOutlineChatStore.getState().conversations).toEqual([])
    expect(useOutlineChatStore.getState().activeConversationId).toBeNull()

    // 5) ENOENT 视为干净空状态
    ;(readFile as Mock).mockRejectedValueOnce(new Error("ENOENT: no such file or directory"))
    await useOutlineChatStore.getState().loadFromDisk()
    expect(useOutlineChatStore.getState().loaded).toBe(true)
    expect(useOutlineChatStore.getState().loadError).toBeNull()

    // 6) 非 ENOENT 读取失败写入 loadError
    ;(readFile as Mock).mockRejectedValueOnce(new Error("EACCES: permission denied"))
    await useOutlineChatStore.getState().loadFromDisk()
    expect(useOutlineChatStore.getState().loadError).toContain("EACCES")

    // 7) 坏 JSON 写入 loadError
    ;(readFile as Mock).mockResolvedValueOnce("{broken json")
    await useOutlineChatStore.getState().loadFromDisk()
    expect(useOutlineChatStore.getState().loadError).toContain("解析失败")

    // 8) 根节点为 null / 数组 / 基础类型
    for (const payload of ["null", "[]", '"hello"']) {
      ;(readFile as Mock).mockResolvedValueOnce(payload)
      await useOutlineChatStore.getState().loadFromDisk()
      expect(useOutlineChatStore.getState().loadError).toContain("根节点不是对象")
    }

    // 9) conversations 字段非法（非数组）
    ;(readFile as Mock).mockResolvedValueOnce(JSON.stringify({ conversations: "invalid" }))
    await useOutlineChatStore.getState().loadFromDisk()
    expect(useOutlineChatStore.getState().loadError).toContain("conversations 字段无效")

    // 10) 竞态保护：readFile 期间切换项目，覆盖 catch / parse error / non-object / invalid array / success 5 条返回分支
    const raceCases: Array<{ type: "reject" | "resolve"; value: unknown }> = [
      { type: "reject", value: new Error("EIO") },
      { type: "resolve", value: "{bad" },
      { type: "resolve", value: "[]" },
      { type: "resolve", value: JSON.stringify({ conversations: 99 }) },
      { type: "resolve", value: JSON.stringify({ conversations: [], activeConversationId: "x" }) },
    ]
    for (let idx = 0; idx < raceCases.length; idx += 1) {
      const pA = makeProject(`E:/RaceA_${idx}`, `pa-${idx}`)
      const pB = makeProject(`E:/RaceB_${idx}`, `pb-${idx}`)
      useWikiStore.getState().setProject(pA)
      const deferred = createDeferred<string>()
      ;(readFile as Mock).mockReturnValueOnce(deferred.promise)
      const loadPromise = useOutlineChatStore.getState().loadFromDisk()
      useWikiStore.getState().setProject(pB)
      const rc = raceCases[idx]!
      if (rc.type === "reject") {
        deferred.reject(rc.value)
      } else {
        deferred.resolve(rc.value as string)
      }
      await loadPromise
      expect(useOutlineChatStore.getState().loaded).toBe(false)
      expect(useOutlineChatStore.getState().loadError).toBeNull()
    }
  })

  it("saveToDisk 覆盖无项目、loadError 拒写、项目不匹配跳过、成功与目录/写入错误", async () => {
    // 无项目跳过
    await useOutlineChatStore.getState().saveToDisk()
    expect(createDirectory).not.toHaveBeenCalled()

    useWikiStore.getState().setProject(makeProject("E:/SaveProj"))

    // loadError 激活时拒绝覆写
    useOutlineChatStore.setState({ loadError: "corrupt" })
    await useOutlineChatStore.getState().saveToDisk()
    expect(writeFileAtomic).not.toHaveBeenCalled()

    // loadedProjectPath 不匹配时跳过
    useOutlineChatStore.setState({ loadError: null, loadedProjectPath: "E:/OtherProj" })
    await useOutlineChatStore.getState().saveToDisk()
    expect(writeFileAtomic).not.toHaveBeenCalled()

    // createDirectory 失败 -> 设置 saveError
    useOutlineChatStore.setState({ loaded: true, loadedProjectPath: "E:/SaveProj" })
    ;(createDirectory as Mock).mockRejectedValueOnce(new Error("mkdir boom"))
    await useOutlineChatStore.getState().saveToDisk()
    expect(useOutlineChatStore.getState().saveError).toContain("mkdir boom")

    // writeFileAtomic 失败 -> 设置 saveError
    ;(writeFileAtomic as Mock).mockRejectedValueOnce(new Error("disk full"))
    await useOutlineChatStore.getState().saveToDisk()
    expect(useOutlineChatStore.getState().saveError).toContain("disk full")

    // 成功写入清除 saveError
    await useOutlineChatStore.getState().saveToDisk()
    expect(useOutlineChatStore.getState().saveError).toBeNull()
    expect(useOutlineChatStore.getState().loadedProjectPath).toBe("E:/SaveProj")
  })
})

// ── 3. wiki-store ───────────────────────────────────────────────────────────────

describe("wiki-store", () => {
  it("re-export 常量完整，且所有基础 setter、图谱/模型/配置 setter 全覆盖", () => {
    expect(DEFAULT_RERANK_CONFIG.enabled).toBeDefined()
    expect(DEFAULT_NOVEL_CONFIG.chapterTargetChars).toBeGreaterThan(0)
    expect(TASK_PROMPT_KEYS.length).toBeGreaterThan(0)

    const s = useWikiStore.getState()

    // setFileTree：无项目时 fileTreeProjectPath 为 null，有项目时为规范化路径
    s.setFileTree([{ name: "ch1.md", path: "E:/Book/ch1.md", is_dir: false }])
    expect(useWikiStore.getState().fileTreeProjectPath).toBeNull()

    // setProject：新路径重置关联态，等价规范化路径保留关联态
    s.setSelectedReviewDimension("consistency")
    s.setProject(makeProject("E:\\Book"))
    expect(useWikiStore.getState().selectedReviewDimension).toBeNull()
    s.setFileTree([{ name: "ch1.md", path: "E:/Book/ch1.md", is_dir: false }])
    expect(useWikiStore.getState().fileTreeProjectPath).toBe("E:/Book")
    s.setSelectedReviewDimension("pacing")
    s.setProject(makeProject("E:/Book"))
    expect(useWikiStore.getState().selectedReviewDimension).toBe("pacing")

    // 文件、回收站、内容、高亮、图片、记忆、聊天、搜索、焦点
    const trashItem: TrashItem = {
      id: "t1",
      name: "old.md",
      originalPath: "E:/Book/old.md",
      trashPath: "E:/Book/.trash/old.md",
      deletedAt: 1,
      expiresAt: 2,
      kind: "chapter",
    }
    s.setSelectedFile("E:/Book/ch1.md")
    expect(useWikiStore.getState().selectedFile).toBe("E:/Book/ch1.md")
    s.setSelectedTrashItem(trashItem)
    expect(useWikiStore.getState().selectedTrashItem).toEqual(trashItem)
    expect(useWikiStore.getState().selectedFile).toBeNull()
    s.setFileContent("# Ch1")
    s.setPendingEditorHighlight({ path: "E:/Book/ch1.md", text: "hello", nonce: 1 })
    s.setPendingScrollImageSrc("img.png")
    s.setSelectedMemoryCenterEntry("mem-1")
    s.setChatExpanded(true)
    s.setChatDockPosition("right")
    s.setSearchPanelOpen(true)
    s.setFocusMode(true)
    s.setFocusMode(false)
    s.setActiveSettingsCategory("llm")
    s.setSelectedSoulId("soul-1")
    s.setSelectedSoulTab("character")
    s.setSelectedSoulSection("custom")
    s.setReturnContext({ view: "wiki", filePath: "E:/Book/ch1.md", label: "back" })
    s.setWorldLibraryTarget({ sectionId: "sec1", layerKey: "l1" })
    s.setSkillLibraryDraftDirty(true)
    s.setWritingSkillLibraryDraftDirty(true)
    s.setSettingsDraftDirty(true)
    s.bumpBindingVersion()
    s.setMcpConfig({ servers: [] })
    s.setSelectedReviewFilePath("E:/Book/ch1.md")
    s.setSelectedDismantlingProjectId("dismantle-1")

    // 图谱相关 12 个 setter
    const refreshFn = vi.fn()
    s.setGraphMode("local")
    s.setGraphDisplayMode("table")
    s.setGraphColorMode("community")
    s.setGraphLabelDisplayMode("focused")
    s.setGraphShowFilters(true)
    s.setGraphShowEdgeControls(true)
    s.setGraphEdgeStyle("arrow")
    s.setGraphEdgeColorHex("#112233")
    s.setGraphEdgeStrengthPercent(150)
    s.setGraphEdgeLabelsAlwaysVisible(true)
    s.setGraphStats({
      nodeCount: 5,
      edgeCount: 4,
      hiddenCount: 1,
      filteredNodeCount: 3,
      filteredEdgeCount: 2,
    })
    s.setRefreshGraph(refreshFn)

    // LLM / 检索 / 多模态 / 代理 / 小说 / 主题 / 字体 / 离线 / 计数器
    s.setLlmConfig({ ...useWikiStore.getState().llmConfig, model: "gpt-5" })
    s.setAiChatModel("openai/gpt-5")
    s.setDefaultLlmModel("openai/gpt-5-mini")
    s.setProviderConfigs({ openai: { apiKey: "k" } })
    s.setActivePresetId("preset-1")
    s.setSearchApiConfig({ ...useWikiStore.getState().searchApiConfig, provider: "tavily" })
    s.setEmbeddingConfig({ enabled: true, endpoint: "http://e", apiKey: "k", model: "m" })
    s.setRerankConfig({ enabled: true })
    s.setMultimodalConfig({ ...useWikiStore.getState().multimodalConfig, enabled: true })
    s.setOutputLanguage("English")
    s.setProxyConfig({ enabled: true, url: "http://127.0.0.1:7890", bypassLocal: true })
    s.setScheduledImportConfig({ enabled: true, path: "E:/in", interval: 30, lastScan: 123 })
    s.setSourceWatchConfig({ ...useWikiStore.getState().sourceWatchConfig, enabled: true })
    s.setNovelMode(false)
    s.setChatEditModeEnabled(true)
    s.setNovelConfig({ chapterTargetChars: 4200 })
    s.setAiWorkflowMode("strict")
    s.setCommunitySummaryError("summary err")
    s.setSearchHistory(["query1"])
    s.setSearchTrigger({ query: "query1", ts: 100 })
    s.setRevisionFeedbackWindowConfig({
      currentChapterIncludeShouldImprove: false,
      previousChapterCarryEnabled: false,
      lookbackChapterCount: 1,
      lookbackIncludeMustFixOnly: false,
    })
    s.setTheme("dark")
    s.setUiFontSizeScale(0.5)
    expect(useWikiStore.getState().uiFontSizeScale).toBe(0.85)
    s.setUiFontSizeScale(2.5)
    expect(useWikiStore.getState().uiFontSizeScale).toBe(1.3)
    s.setUiFontSizeScale(1.126)
    expect(useWikiStore.getState().uiFontSizeScale).toBe(1.13)
    s.setOfflineMode(true)
    s.setOfflineMode(false)
    s.bumpDataVersion()
    s.requestChapterCreate()

    const after = useWikiStore.getState()
    expect(after.bindingVersion).toBe(1)
    expect(after.dataVersion).toBe(1)
    expect(after.chapterCreateNonce).toBe(1)
    expect(after.refreshGraph).toBe(refreshFn)
    expect(after.rerankConfig.enabled).toBe(true)
    expect(after.novelConfig.chapterTargetChars).toBe(4200)
    expect(after.graphStats.nodeCount).toBe(5)
    expect(after.theme).toBe("dark")
    expect(after.communitySummaryError).toBe("summary err")
  })

  it("localStorage 不可用时持久化相关 setter 安全降级", () => {
    vi.stubGlobal("localStorage", undefined)
    const s = useWikiStore.getState()
    s.setChatDockPosition("right")
    s.setFocusMode(true)
    s.setUiFontSizeScale(1.1)
    s.setOfflineMode(true)
    expect(useWikiStore.getState().chatDockPosition).toBe("right")
    expect(useWikiStore.getState().focusMode).toBe(true)
    expect(useWikiStore.getState().uiFontSizeScale).toBe(1.1)
    expect(useWikiStore.getState().offlineMode).toBe(true)
  })

  it("视图切换草稿守卫、序列去重、同视图保护、navigateWithReturn 与 returnToOrigin 全分支", async () => {
    const s = useWikiStore.getState()

    // 同视图保留 dirty 标志
    useWikiStore.setState({ activeView: "settings", skillLibraryTab: "de-ai", skillLibraryDraftDirty: true })
    s.setActiveView("settings")
    expect(useWikiStore.getState().skillLibraryDraftDirty).toBe(true)

    useWikiStore.setState({ activeView: "settings", skillLibraryTab: "writing", writingSkillLibraryDraftDirty: true })
    s.setActiveView("settings")
    expect(useWikiStore.getState().writingSkillLibraryDraftDirty).toBe(true)

    useWikiStore.setState({ activeView: "settings", settingsDraftDirty: true })
    s.setActiveView("settings")
    expect(useWikiStore.getState().settingsDraftDirty).toBe(true)

    // 离开脏 settings：先取消再确认
    setConfirmDialogHandler(() => false)
    s.setActiveView("wiki")
    await flushMicrotasks()
    expect(useWikiStore.getState().activeView).toBe("settings")
    expect(useWikiStore.getState().settingsDraftDirty).toBe(true)

    setConfirmDialogHandler(() => true)
    s.setActiveView("wiki")
    await flushMicrotasks()
    expect(useWikiStore.getState().activeView).toBe("wiki")
    expect(useWikiStore.getState().settingsDraftDirty).toBe(false)

    // 离开脏 settings (skillLibrary)：确认前已被同步切到目标视图 -> !allowSameViewPatch && state.activeView === targetView 分支
    const deferredConfirm = createDeferred<boolean>()
    setConfirmDialogHandler(() => deferredConfirm.promise)
    useWikiStore.setState({ activeView: "settings", skillLibraryDraftDirty: true })
    s.setActiveView("search")
    // 外部直接将 activeView 置为 search 且不递增 seq，验证回调内 return {}
    useWikiStore.setState({ activeView: "search", skillLibraryDraftDirty: true })
    deferredConfirm.resolve(true)
    await flushMicrotasks()
    expect(useWikiStore.getState().skillLibraryDraftDirty).toBe(true)

    // 离开脏 settings (writingSkillLibrary)：过期 seq 被丢弃
    const staleDeferred = createDeferred<boolean>()
    setConfirmDialogHandler(() => staleDeferred.promise)
    useWikiStore.setState({ activeView: "settings", writingSkillLibraryDraftDirty: true })
    s.setActiveView("search")
    // 触发新的同步切回当前视图，递增 activeViewConfirmSeq
    s.setActiveView("settings")
    staleDeferred.resolve(true)
    await flushMicrotasks()
    expect(useWikiStore.getState().activeView).toBe("settings")

    // navigateWithReturn（带选项与不带选项）+ returnToOrigin（无 ctx / 无 filePath / 有 filePath）
    useWikiStore.setState({
      activeView: "wiki",
      selectedFile: "E:/Book/ch2.md",
      returnContext: null,
      skillLibraryDraftDirty: false,
      writingSkillLibraryDraftDirty: false,
      settingsDraftDirty: false,
    })
    s.returnToOrigin() // 无 returnContext 时直接返回
    expect(useWikiStore.getState().activeView).toBe("wiki")

    s.navigateWithReturn("canonEditor", {
      label: "来自第2章",
      worldLibraryTarget: { sectionId: "geo" },
      soulTab: "workstation",
    })
    expect(useWikiStore.getState().activeView).toBe("canonEditor")
    expect(useWikiStore.getState().returnContext).toEqual({
      view: "wiki",
      filePath: "E:/Book/ch2.md",
      label: "来自第2章",
    })
    expect(useWikiStore.getState().worldLibraryTarget).toEqual({ sectionId: "geo" })
    expect(useWikiStore.getState().selectedSoulTab).toBe("workstation")

    s.returnToOrigin()
    expect(useWikiStore.getState().activeView).toBe("wiki")
    expect(useWikiStore.getState().selectedFile).toBe("E:/Book/ch2.md")
    expect(useWikiStore.getState().returnContext).toBeNull()

    // filePath 为 null 时的 navigateWithReturn 与 returnToOrigin
    useWikiStore.setState({ activeView: "search", selectedFile: null })
    s.navigateWithReturn("reviewCenter")
    expect(useWikiStore.getState().activeView).toBe("reviewCenter")
    s.returnToOrigin()
    expect(useWikiStore.getState().activeView).toBe("search")
  })

  it("技能库选中切换草稿守卫、openBookOptimization 与维度预设管理", async () => {
    const s = useWikiStore.getState()

    // skillLibrary：相同 id 早退、干净切换、脏取消、脏确认、脏过期 seq、回调时已相等
    s.setSelectedSkillLibrarySkillId(null) // 同 null 早退
    s.setSelectedSkillLibrarySkillId("sk-1")
    expect(useWikiStore.getState().selectedSkillLibrarySkillId).toBe("sk-1")

    useWikiStore.setState({ skillLibraryDraftDirty: true })
    setConfirmDialogHandler(() => false)
    s.setSelectedSkillLibrarySkillId("sk-2")
    await flushMicrotasks()
    expect(useWikiStore.getState().selectedSkillLibrarySkillId).toBe("sk-1")

    const d1 = createDeferred<boolean>()
    setConfirmDialogHandler(() => d1.promise)
    s.setSelectedSkillLibrarySkillId("sk-2")
    // 竞态：外部直接设为 sk-2
    useWikiStore.setState({ selectedSkillLibrarySkillId: "sk-2" })
    d1.resolve(true)
    await flushMicrotasks()
    expect(useWikiStore.getState().skillLibraryDraftDirty).toBe(true)

    // 正常确认切换
    setConfirmDialogHandler(() => true)
    s.setSelectedSkillLibrarySkillId("sk-3")
    await flushMicrotasks()
    expect(useWikiStore.getState().selectedSkillLibrarySkillId).toBe("sk-3")
    expect(useWikiStore.getState().skillLibraryDraftDirty).toBe(false)

    // writingSkillLibrary 同构全路径
    s.setSelectedWritingSkillLibrarySkillId(null)
    s.setSelectedWritingSkillLibrarySkillId("ws-1")
    expect(useWikiStore.getState().selectedWritingSkillLibrarySkillId).toBe("ws-1")

    useWikiStore.setState({ writingSkillLibraryDraftDirty: true })
    setConfirmDialogHandler(() => false)
    s.setSelectedWritingSkillLibrarySkillId("ws-2")
    await flushMicrotasks()
    expect(useWikiStore.getState().selectedWritingSkillLibrarySkillId).toBe("ws-1")

    const d2 = createDeferred<boolean>()
    setConfirmDialogHandler(() => d2.promise)
    s.setSelectedWritingSkillLibrarySkillId("ws-2")
    useWikiStore.setState({ selectedWritingSkillLibrarySkillId: "ws-2" })
    d2.resolve(true)
    await flushMicrotasks()
    expect(useWikiStore.getState().writingSkillLibraryDraftDirty).toBe(true)

    setConfirmDialogHandler(() => true)
    s.setSelectedWritingSkillLibrarySkillId("ws-3")
    await flushMicrotasks()
    expect(useWikiStore.getState().selectedWritingSkillLibrarySkillId).toBe("ws-3")
    expect(useWikiStore.getState().writingSkillLibraryDraftDirty).toBe(false)

    // openBookOptimization：取消触发 onCancel 清 preset，确认进入 reviewCenter + book-optimization
    useWikiStore.setState({
      activeView: "settings",
      settingsDraftDirty: true,
      pendingBookOptimizationPreset: "legacy_polish",
    })
    setConfirmDialogHandler(() => false)
    s.openBookOptimization("serial_threshold_repair")
    await flushMicrotasks()
    expect(useWikiStore.getState().activeView).toBe("settings")
    expect(useWikiStore.getState().pendingBookOptimizationPreset).toBeNull()

    setConfirmDialogHandler(() => true)
    s.openBookOptimization("serial_threshold_repair")
    await flushMicrotasks()
    expect(useWikiStore.getState().activeView).toBe("reviewCenter")
    expect(useWikiStore.getState().selectedReviewDimension).toBe("book-optimization")
    expect(useWikiStore.getState().pendingBookOptimizationPreset).toBe("serial_threshold_repair")

    // setSelectedReviewDimension 保持或清除 preset
    s.setSelectedReviewDimension("book-optimization")
    expect(useWikiStore.getState().pendingBookOptimizationPreset).toBe("serial_threshold_repair")
    s.setSelectedReviewDimension("consistency")
    expect(useWikiStore.getState().pendingBookOptimizationPreset).toBeNull()

    // 无参数 openBookOptimization + consumePendingBookOptimizationPreset
    s.openBookOptimization()
    expect(useWikiStore.getState().pendingBookOptimizationPreset).toBeNull()
    s.openBookOptimization("legacy_polish")
    expect(useWikiStore.getState().pendingBookOptimizationPreset).toBe("legacy_polish")
    s.consumePendingBookOptimizationPreset()
    expect(useWikiStore.getState().pendingBookOptimizationPreset).toBeNull()
  })

  it("thrilSoftGate、finalChapterSave、lintRun、reviewRun 与瞬态任务清理全分支", () => {
    const s = useWikiStore.getState()

    // setThrillSoftGateAcknowledged & clearThrillSoftGateAcknowledged
    s.setThrillSoftGateAcknowledged(null, true)
    s.setThrillSoftGateAcknowledged(undefined, true)
    s.setThrillSoftGateAcknowledged(Number.NaN, true)
    s.setThrillSoftGateAcknowledged(3.8, true)
    expect(useWikiStore.getState().thrilSoftGateAcknowledgedByChapter).toEqual({ "0": true, "3": true })

    s.setThrillSoftGateAcknowledged(3, false)
    expect(useWikiStore.getState().thrilSoftGateAcknowledgedByChapter).toEqual({ "0": true })

    s.setThrillSoftGateAcknowledged(5, true)
    s.clearThrillSoftGateAcknowledged(null)
    expect(useWikiStore.getState().thrilSoftGateAcknowledgedByChapter).toEqual({ "5": true })
    s.clearThrillSoftGateAcknowledged(Number.NaN)
    s.clearThrillSoftGateAcknowledged(5.9)
    expect(useWikiStore.getState().thrilSoftGateAcknowledgedByChapter).toEqual({})
    s.setThrillSoftGateAcknowledged(2, true)
    s.clearThrillSoftGateAcknowledged()
    expect(useWikiStore.getState().thrilSoftGateAcknowledgedByChapter).toEqual({})

    // clearFinalChapterSaveForPath：空状态 / saving 阶段 / saving=true / 路径不匹配 / 规范化路径匹配
    s.clearFinalChapterSaveForPath("E:/Book/ch1.md")
    s.setFinalChapterSave({
      projectPath: "E:/Book",
      filePath: "E:\\Book\\ch1.md",
      saving: false,
      phase: "saving",
    })
    s.clearFinalChapterSaveForPath("E:/Book/ch1.md")
    expect(useWikiStore.getState().finalChapterSave).not.toBeNull()

    s.setFinalChapterSave({
      projectPath: "E:/Book",
      filePath: "E:\\Book\\ch1.md",
      saving: true,
      phase: "saved",
    })
    s.clearFinalChapterSaveForPath("E:/Book/ch1.md")
    expect(useWikiStore.getState().finalChapterSave).not.toBeNull()

    s.setFinalChapterSave({
      projectPath: "E:/Book",
      filePath: "E:\\Book\\ch1.md",
      saving: false,
      phase: "saved",
    })
    s.clearFinalChapterSaveForPath("E:/Book/other.md")
    expect(useWikiStore.getState().finalChapterSave).not.toBeNull()

    s.clearFinalChapterSaveForPath("E:/Book/ch1.md")
    expect(useWikiStore.getState().finalChapterSave).toBeNull()

    // finishLintRun：runId 不匹配忽略，匹配更新
    s.setLintRun({
      runId: "lint-1",
      projectPath: "E:/Book",
      running: true,
      hasRun: false,
      results: [],
    })
    s.finishLintRun("wrong-id", { running: false, hasRun: true, results: [] })
    expect(useWikiStore.getState().lintRun?.running).toBe(true)
    s.finishLintRun("lint-1", { running: false, hasRun: true, results: [] })
    expect(useWikiStore.getState().lintRun?.running).toBe(false)
    expect(useWikiStore.getState().lintRun?.hasRun).toBe(true)

    // finishReviewRun & cancelReviewRun
    s.cancelReviewRun() // reviewRun 为 null 时无副作用
    s.setReviewRun({
      runId: "rev-1",
      projectPath: "E:/Book",
      running: false,
      results: [],
    })
    s.cancelReviewRun() // running === false 时返回 prev
    expect(useWikiStore.getState().reviewRun?.running).toBe(false)

    const ac = new AbortController()
    useWikiStore.setState({ reviewRunAbortController: ac })
    s.setReviewRun({
      runId: "rev-2",
      projectPath: "E:/Book",
      running: true,
      results: [],
      error: "old",
    })
    s.finishReviewRun("mismatch", { running: false, results: [] })
    expect(useWikiStore.getState().reviewRun?.running).toBe(true)
    s.cancelReviewRun()
    expect(ac.signal.aborted).toBe(true)
    expect(useWikiStore.getState().reviewRun?.running).toBe(false)
    expect(useWikiStore.getState().reviewRun?.error).toBeUndefined()

    // 无 AbortController 时 cancelReviewRun 也能正常停止
    useWikiStore.setState({ reviewRunAbortController: null })
    s.setReviewRun({
      runId: "rev-3",
      projectPath: "E:/Book",
      running: true,
      results: [],
    })
    s.cancelReviewRun()
    expect(useWikiStore.getState().reviewRun?.running).toBe(false)

    s.finishReviewRun("rev-3", { running: false, results: [] })
    expect(useWikiStore.getState().reviewRun?.runId).toBe("rev-3")

    // clearTransientTaskState
    useWikiStore.setState({
      finalChapterSave: {
        projectPath: "E:/Book",
        filePath: "E:/Book/ch1.md",
        saving: false,
        phase: "saved",
      },
      pendingBookOptimizationPreset: "legacy_polish",
      selectedReviewDimension: "consistency",
    })
    s.clearTransientTaskState()
    expect(useWikiStore.getState().finalChapterSave).toBeNull()
    expect(useWikiStore.getState().lintRun).toBeNull()
    expect(useWikiStore.getState().reviewRun).toBeNull()
    expect(useWikiStore.getState().pendingBookOptimizationPreset).toBeNull()
    expect(useWikiStore.getState().selectedReviewDimension).toBeNull()
  })
})
