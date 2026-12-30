// SPDX-License-Identifier: GPL-3.0-only
// Outline chat store — persistent conversation state for the outline planning panel.

import { create } from "zustand"
import { readFile, writeFileAtomic, createDirectory } from "@/commands/fs"
import i18n, { getActiveLocale } from "@/i18n"
import { normalizePath } from "@/lib/path-utils"
import { registerProjectResetCallback } from "@/lib/project-reset-registry"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"

/** A single message within an outline conversation. */
export interface OutlineChatMessage {
  id: string
  role: "user" | "assistant"
  content: string
  sources?: string[]
}

/**
 * A self-contained outline conversation, persisted to disk as JSON
 * alongside the active wiki project.
 */
export interface OutlineChatConversation {
  id: string
  title: string
  createdAt: number
  messages: OutlineChatMessage[]
}

/**
 * P0-4：streamingContent 显示批刷。逐 token set 会触发订阅者逐帧重渲染
 * （含 ReactMarkdown 全量解析）；此处 32ms trailing 节流，"" 重置同步
 * 生效。abort/完成路径必须先调 flushStreamingContent() 再读 partial。
 */
const STREAM_DISPLAY_MS = 32
let displayTimer: ReturnType<typeof setTimeout> | null = null
let pendingDisplay: string | null = null
// #135.1: 单飞写盘队列，串行化 saveToDisk 避免并发 writeFileAtomic 乱序覆写
let saveInFlight: Promise<void> | null = null

/** 同步刷出待显示内容（测试与 abort/完成路径显式调用）。 */
export function flushStreamingContent(): void {
  if (displayTimer !== null) {
    clearTimeout(displayTimer)
    displayTimer = null
  }
  if (pendingDisplay !== null) {
    const content = pendingDisplay
    pendingDisplay = null
    useOutlineChatStore.setState({ streamingContent: content })
  }
}

/**
 * 同步取消 32ms 显示批刷定时器、丢弃待显示缓冲并重置流式状态（REV2-024）。
 * 项目切换时由 project-reset-registry 与 wikiStore 订阅触发，防止旧项目输出串流至新项目。
 */
export function resetOutlineChatStreamBuffers(): void {
  if (displayTimer !== null) {
    clearTimeout(displayTimer)
    displayTimer = null
  }
  pendingDisplay = null
  useOutlineChatStore.setState({
    streamingContent: "",
    isStreaming: false,
  })
}

/** Internal state shape for the outline chat store. */
interface OutlineChatState {
  conversations: OutlineChatConversation[]
  activeConversationId: string | null
  streamingContent: string
  isStreaming: boolean
  loaded: boolean
  loadedProjectPath: string | null
  loadError: string | null
  saveError: string | null

  createConversation: () => string
  setActiveConversation: (id: string | null) => void
  addMessage: (convId: string, msg: OutlineChatMessage) => void
  replaceLastAssistant: (convId: string, content: string, sources?: string[]) => void
  removeLastMessage: (convId: string) => void
  deleteConversation: (id: string) => void
  setStreamingContent: (content: string) => void
  setIsStreaming: (value: boolean) => void
  loadFromDisk: () => Promise<void>
  saveToDisk: () => Promise<void>
}

/**
 * Resolves the on-disk storage path for outline chats from the currently
 * loaded wiki project. Returns `null` when no project is open.
 */
function resolveProjectPath(): string | null {
  const project = useWikiStore.getState().project
  if (!project?.path) return null
  return normalizePath(project.path).replace(/\/+$/, "")
}

function resolveStoragePath(): string | null {
  const projectPath = resolveProjectPath()
  if (!projectPath) return null
  return `${projectPath}/.niko-buddy/outline-chats.json`
}

/**
 * Derives a human-readable conversation title from the first user message.
 * Falls back to the current timestamp when no user message is present.
 */
function deriveTitle(messages: OutlineChatMessage[], fallback: string): string {
  const firstUser = messages.find((m) => m.role === "user")
  if (firstUser) {
    const snippet = firstUser.content.slice(0, 20)
    return firstUser.content.length > 20 ? `${snippet}...` : snippet
  }
  return fallback
}

function enqueueOutlineChatDiskSave(
  get: () => OutlineChatState,
  set: (partial: Partial<OutlineChatState>) => void,
): Promise<void> {
  const runQueuedSave = async (): Promise<void> => {
    const projectPath = resolveProjectPath()
    const diskPath = getStoragePath()
    if (!diskPath || !projectPath) return
    const { loaded, loadedProjectPath, loadError } = get()
    if (loadError) {
      logger.warn("outline-chat-store", "refusing to overwrite outline-chats.json while loadError is active", {
        path: diskPath,
        loadError,
      })
      return
    }
    if (!loaded || loadedProjectPath !== projectPath) {
      logger.warn("outline-chat-store", "skipping saveToDisk before initial load completes or after project switch", {
        loaded,
        loadedProjectPath,
        projectPath,
      })
      return
    }
    try {
      const parentDir = diskPath.replace(/[/\\][^/\\]+$/, "")
      await createDirectory(parentDir)
      const latest = get()
      if (resolveProjectPath() !== projectPath || !latest.loaded || latest.loadedProjectPath !== projectPath || latest.loadError) {
        return
      }
      await writeFileAtomic(
        diskPath,
        JSON.stringify({ conversations: latest.conversations, activeConversationId: latest.activeConversationId }, null, 2),
      )
      if (resolveProjectPath() === projectPath) {
        set({ saveError: null, loadedProjectPath: projectPath })
      }
    } catch (err) {
      if (resolveProjectPath() !== projectPath) return
      const errMsg = toErrorMessage(err)
      logger.warn("outline-chat-store", "failed to save outline chats to disk", { path: diskPath, error: errMsg })
      set({ saveError: errMsg })
    }
  }
  const nextTask = saveInFlight ? saveInFlight.then(runQueuedSave, runQueuedSave) : runQueuedSave()
  const tracked = nextTask.finally(() => {
    if (saveInFlight === tracked) saveInFlight = null
  })
  saveInFlight = tracked
  return tracked
}

/**
 * Zustand store for outline-specific conversations. Conversations are
 * persisted to `<project>/.niko-buddy/outline-chats.json` so they survive
 * app restarts. Streaming state is intentionally excluded from disk.
 */
export const useOutlineChatStore = create<OutlineChatState>((set, get) => ({
  conversations: [],
  activeConversationId: null,
  streamingContent: "",
  isStreaming: false,
  loaded: false,
  loadedProjectPath: null,
  loadError: null,
  saveError: null,

  createConversation: () => {
    const id = crypto.randomUUID()
    const timestamp = new Date().toLocaleTimeString(getActiveLocale(), { hour: "2-digit", minute: "2-digit" })
    const conv: OutlineChatConversation = {
      id,
      title: i18n.t("stores.outlineChat.defaultTitle", { time: timestamp }),
      createdAt: Date.now(),
      messages: [],
    }
    set((prev) => ({
      conversations: [conv, ...prev.conversations],
      activeConversationId: id,
    }))
    void get().saveToDisk()
    return id
  },

  setActiveConversation: (convId) => set({ activeConversationId: convId }),

  addMessage: (convId, msg) => {
    set((prev) => ({
      conversations: prev.conversations.map((c) =>
        c.id === convId ? { ...c, messages: [...c.messages, msg] } : c
      ),
    }))
    void get().saveToDisk()
  },

  replaceLastAssistant: (convId, content, sources) => {
    set((prev) => ({
      conversations: prev.conversations.map((c) => {
        if (c.id !== convId) return c
        const msgs = [...c.messages]
        const lastIdx = msgs.length - 1
        if (lastIdx >= 0 && msgs[lastIdx].role === "assistant") {
          msgs[lastIdx] = { ...msgs[lastIdx], content, sources }
        } else {
          msgs.push({ id: crypto.randomUUID(), role: "assistant", content, sources })
        }
        const title = deriveTitle(msgs, c.title)
        return { ...c, messages: msgs, title }
      }),
    }))
    void get().saveToDisk()
  },

  removeLastMessage: (convId) => {
    set((prev) => ({
      conversations: prev.conversations.map((c) =>
        c.id === convId ? { ...c, messages: c.messages.slice(0, -1) } : c
      ),
    }))
    void get().saveToDisk()
  },

  deleteConversation: (convId) => {
    set((prev) => ({
      conversations: prev.conversations.filter((c) => c.id !== convId),
      activeConversationId: prev.activeConversationId === convId ? null : prev.activeConversationId,
    }))
    void get().saveToDisk()
  },

  setStreamingContent: (content) => {
    if (content === "") {
      if (displayTimer !== null) {
        clearTimeout(displayTimer)
        displayTimer = null
      }
      pendingDisplay = null
      set({ streamingContent: "" })
      return
    }
    pendingDisplay = content
    if (displayTimer !== null) return
    displayTimer = setTimeout(() => {
      displayTimer = null
      flushStreamingContent()
    }, STREAM_DISPLAY_MS)
  },
  setIsStreaming: (active) => set({ isStreaming: active }),

  loadFromDisk: async () => {
    const projectPath = resolveProjectPath()
    const diskPath = getStoragePath()
    if (!diskPath || !projectPath) {
      if (get().loadedProjectPath !== null) {
        resetOutlineChatStreamBuffers()
        set({
          conversations: [],
          activeConversationId: null,
          loaded: false,
          loadedProjectPath: null,
          loadError: null,
          saveError: null,
        })
      }
      return
    }
    const prevProjectPath = get().loadedProjectPath
    if (prevProjectPath !== null && prevProjectPath !== projectPath) {
      resetOutlineChatStreamBuffers()
      set({
        conversations: [],
        activeConversationId: null,
        loaded: false,
        loadedProjectPath: null,
        loadError: null,
        saveError: null,
      })
    }
    let raw: string
    try {
      raw = await readFile(diskPath)
    } catch (err) {
      if (resolveProjectPath() !== projectPath) return
      if (isFileNotFoundError(err)) {
        set({
          conversations: [],
          activeConversationId: null,
          loaded: true,
          loadedProjectPath: projectPath,
          loadError: null,
        })
        return
      }
      const errMsg = toErrorMessage(err)
      logger.warn("outline-chat-store", "failed to load outline chats from disk", {
        path: diskPath,
        error: errMsg,
      })
      set({
        conversations: [],
        activeConversationId: null,
        loaded: true,
        loadedProjectPath: projectPath,
        loadError: errMsg,
      })
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      if (resolveProjectPath() !== projectPath) return
      const errMsg = i18n.t("stores.outlineChat.parseFailed", { error: toErrorMessage(err) })
      logger.warn("outline-chat-store", "corrupt outline chats json, blocking overwrite", {
        path: diskPath,
        error: errMsg,
      })
      set({
        conversations: [],
        activeConversationId: null,
        loaded: true,
        loadedProjectPath: projectPath,
        loadError: errMsg,
      })
      return
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      if (resolveProjectPath() !== projectPath) return
      const errMsg = i18n.t("stores.outlineChat.invalidRoot")
      logger.warn("outline-chat-store", errMsg, { path: diskPath })
      set({
        conversations: [],
        activeConversationId: null,
        loaded: true,
        loadedProjectPath: projectPath,
        loadError: errMsg,
      })
      return
    }
    const data = parsed as {
      conversations?: unknown
      activeConversationId?: unknown
    }
    if (data.conversations !== undefined && !Array.isArray(data.conversations)) {
      if (resolveProjectPath() !== projectPath) return
      const errMsg = i18n.t("stores.outlineChat.invalidConversations")
      logger.warn("outline-chat-store", errMsg, { path: diskPath })
      set({
        conversations: [],
        activeConversationId: null,
        loaded: true,
        loadedProjectPath: projectPath,
        loadError: errMsg,
      })
      return
    }
    if (resolveProjectPath() !== projectPath) return
    set({
      conversations: (data.conversations as OutlineChatConversation[] | undefined) ?? [],
      activeConversationId: typeof data.activeConversationId === "string" ? data.activeConversationId : null,
      loaded: true,
      loadedProjectPath: projectPath,
      loadError: null,
    })
  },

  saveToDisk: () => enqueueOutlineChatDiskSave(get, set),
}))

registerProjectResetCallback("stores:outline-chat-stream-buffers", resetOutlineChatStreamBuffers)

if (typeof useWikiStore.subscribe === "function") {
  useWikiStore.subscribe((state, prevState) => {
    const nextPath = state.project?.path ? normalizePath(state.project.path).replace(/\/+$/, "") : null
    const prevPath = prevState.project?.path ? normalizePath(prevState.project.path).replace(/\/+$/, "") : null
    if (nextPath !== prevPath) {
      resetOutlineChatStreamBuffers()
      useOutlineChatStore.setState({
        conversations: [],
        activeConversationId: null,
        loaded: false,
        loadedProjectPath: null,
        loadError: null,
        saveError: null,
      })
    }
  })
}

/** Alias kept for backward-compatibility with the original helper name. */
function getStoragePath(): string | null {
  return resolveStoragePath()
}
