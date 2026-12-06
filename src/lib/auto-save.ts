import { useReviewStore } from "@/stores/review-store"
import { useChatStore } from "@/stores/chat-store"
import { useWikiStore } from "@/stores/wiki-store"
import { saveReviewItems, saveChatHistory } from "./persist"
import { isTauri } from "@/lib/platform"
import { registerLifecycleFlush, runLifecycleFlushes } from "@/lib/lifecycle-flush"

const STREAMING_CHECKPOINT_INTERVAL_MS = 10_000

let reviewTimer: ReturnType<typeof setTimeout> | null = null
let chatTimer: ReturnType<typeof setTimeout> | null = null
let streamingCheckpointTimer: ReturnType<typeof setInterval> | null = null
let pagehideRegistered = false
let reviewUnsub: (() => void) | null = null
let chatUnsub: (() => void) | null = null
let unregisterLifecycleFlush: (() => void) | null = null
let pagehideHandler: (() => void) | null = null
let dirtyWhileStreaming = false

/**
 * ISS-20260709-033: 项目路径解析注入点。默认回退直读 UI store
 * （向后兼容，行为等价）；测试/调用方可注入确定性解析器。
 */
export interface AutoSaveDeps {
  getProjectPath?: () => string | undefined
}

function defaultGetProjectPath(): string | undefined {
  return useWikiStore.getState().project?.path
}

/**
 * R2/R4-A10 崩溃不断稿：关闭/崩溃兜底立即落盘。
 * 读取最新 store 快照（review.items + 已提交 chat 历史），门控与订阅一致：
 * 默认在 streaming 进行中也会落盘已提交消息；仅显式 `skipChatWhileStreaming: true` 时跳过 chat。
 */
export async function flushAutoSave(
  deps?: AutoSaveDeps,
  options?: { skipChatWhileStreaming?: boolean },
): Promise<void> {
  const getProjectPath = deps?.getProjectPath ?? defaultGetProjectPath
  const projectPath = getProjectPath()
  if (!projectPath || !isTauri()) return
  try {
    await saveReviewItems(projectPath, useReviewStore.getState().items)
  } catch (err) {
    console.error("自动保存失败:", err)
  }
  const chatState = useChatStore.getState()
  const isStreaming = Object.keys(chatState.streamingContents).length > 0
  if (isStreaming && options?.skipChatWhileStreaming) return
  try {
    await saveChatHistory(
      projectPath,
      chatState.conversations,
      chatState.messages,
      chatState.maxHistoryMessages,
    )
    if (!isStreaming) {
      dirtyWhileStreaming = false
    }
  } catch (err) {
    console.error("自动保存失败:", err)
  }
}

function clearStreamingCheckpoint(): void {
  if (streamingCheckpointTimer) {
    clearInterval(streamingCheckpointTimer)
    streamingCheckpointTimer = null
  }
}

function clearAutoSaveState(): void {
  if (reviewTimer) {
    clearTimeout(reviewTimer)
    reviewTimer = null
  }
  if (chatTimer) {
    clearTimeout(chatTimer)
    chatTimer = null
  }
  clearStreamingCheckpoint()
  reviewUnsub?.()
  reviewUnsub = null
  chatUnsub?.()
  chatUnsub = null
  unregisterLifecycleFlush?.()
  unregisterLifecycleFlush = null
  dirtyWhileStreaming = false
  if (
    pagehideHandler &&
    typeof window !== "undefined" &&
    typeof window.removeEventListener === "function"
  ) {
    window.removeEventListener("pagehide", pagehideHandler)
  }
  pagehideHandler = null
  pagehideRegistered = false
}

export function setupAutoSave(deps?: AutoSaveDeps): () => void {
  clearAutoSaveState()
  const getProjectPath = deps?.getProjectPath ?? defaultGetProjectPath
  const maybeReviewUnsub = useReviewStore.subscribe((state) => {
    const projectPath = getProjectPath()
    if (reviewTimer) clearTimeout(reviewTimer)
    reviewTimer = setTimeout(() => {
      if (projectPath && isTauri()) {
        saveReviewItems(projectPath, state.items).catch((err) => console.error("自动保存失败:", err))
      }
    }, 1000)
  }) as unknown
  reviewUnsub = typeof maybeReviewUnsub === "function" ? (maybeReviewUnsub as () => void) : null

  const maybeChatUnsub = useChatStore.subscribe((state) => {
    if (Object.keys(state.streamingContents).length > 0) {
      dirtyWhileStreaming = true
      if (chatTimer) {
        clearTimeout(chatTimer)
        chatTimer = null
      }
      if (!streamingCheckpointTimer) {
        streamingCheckpointTimer = setInterval(() => {
          const currentProjectPath = getProjectPath()
          if (!currentProjectPath || !isTauri()) return
          const currentChat = useChatStore.getState()
          if (Object.keys(currentChat.streamingContents).length === 0) {
            clearStreamingCheckpoint()
            return
          }
          saveChatHistory(
            currentProjectPath,
            currentChat.conversations,
            currentChat.messages,
            currentChat.maxHistoryMessages,
          ).catch((err) => console.error("自动保存失败:", err))
        }, STREAMING_CHECKPOINT_INTERVAL_MS)
      }
      return
    }
    clearStreamingCheckpoint()
    const projectPath = getProjectPath()
    if (chatTimer) clearTimeout(chatTimer)
    const debounceMs = dirtyWhileStreaming ? 500 : 2000
    chatTimer = setTimeout(() => {
      dirtyWhileStreaming = false
      if (projectPath && isTauri()) {
        saveChatHistory(projectPath, state.conversations, state.messages, useChatStore.getState().maxHistoryMessages).catch((err) => console.error("自动保存失败:", err))
      }
    }, debounceMs)
  }) as unknown
  chatUnsub = typeof maybeChatUnsub === "function" ? (maybeChatUnsub as () => void) : null

  unregisterLifecycleFlush = registerLifecycleFlush("auto-save", () => flushAutoSave(deps))

  if (
    typeof window !== "undefined" &&
    typeof window.addEventListener === "function" &&
    !pagehideRegistered
  ) {
    pagehideRegistered = true
    pagehideHandler = () => {
      void runLifecycleFlushes()
    }
    window.addEventListener("pagehide", pagehideHandler)
  }

  return clearAutoSaveState
}
