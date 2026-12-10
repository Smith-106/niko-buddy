import { getChatStorePort, getOptionalWikiState, getReviewStorePort } from "@/lib/novel/host-port"
import { saveReviewItems, saveChatHistory, clearPersistCaches } from "./persist"
import { isTauri } from "@/lib/platform"
import { registerLifecycleFlush, runLifecycleFlushes } from "@/lib/lifecycle-flush"
import { toast } from "@/lib/toast"
import { toErrorMessage } from "@/lib/utils"
import i18n from "@/i18n"

const STREAMING_CHECKPOINT_INTERVAL_MS = 10_000
const AUTO_SAVE_TOAST_COOLDOWN_MS = 10_000
let lastAutoSaveErrorToastAt = 0

function reportError(err: unknown): void {
  console.error("自动保存失败:", err)
  const now = Date.now()
  if (now - lastAutoSaveErrorToastAt < AUTO_SAVE_TOAST_COOLDOWN_MS) return
  lastAutoSaveErrorToastAt = now
  toast.error(i18n.t("activity.autoSaveFailed", { error: toErrorMessage(err) }))
}

let reviewTimer: ReturnType<typeof setTimeout> | null = null
let chatTimer: ReturnType<typeof setTimeout> | null = null
let streamingCheckpointTimer: ReturnType<typeof setInterval> | null = null
let pagehideRegistered = false
let reviewUnsub: (() => void) | null = null
let chatUnsub: (() => void) | null = null
let unregisterLifecycleFlush: (() => void) | null = null
let pagehideHandler: (() => void) | null = null
let dirtyWhileStreaming = false
let autoSaveSuspendedDepth = 0
let lastObservedReviewItems: readonly unknown[] | null = null
let lastSavedReviewFingerprint: string | null = null
let lastSavedChatFingerprint: string | null = null
let pendingChatFingerprint: string | null = null
let autoSaveEpoch = 0

function hashText(input: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `${input.length}:${(h >>> 0).toString(36)}`
}

function serializePersistedRecordWithoutDraft(item: unknown): string {
  if (!item || typeof item !== "object") return String(item)
  const record = item as Record<string, unknown>
  const keys = Object.keys(record).filter((key) => key !== "inputDraft").sort()
  const normalized: Record<string, unknown> = {}
  for (const key of keys) {
    normalized[key] = record[key]
  }
  return JSON.stringify(normalized)
}

function arePersistedConversationsEqual(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[],
): boolean {
  if (!prev) return false
  if (prev === next) return true
  if (prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i] === next[i]) continue
    if (serializePersistedRecordWithoutDraft(prev[i]) !== serializePersistedRecordWithoutDraft(next[i])) {
      return false
    }
  }
  return true
}

function computeReviewFingerprint(projectPath: string, items: readonly unknown[]): string {
  return `${projectPath}::${hashText(JSON.stringify(items))}`
}

function computeChatFingerprint(
  projectPath: string,
  conversations: readonly unknown[],
  messages: readonly unknown[],
  maxHistoryMessages: number | undefined,
): string {
  const convSig = conversations.map(serializePersistedRecordWithoutDraft).join("\u001f")
  const msgSig = JSON.stringify(messages)
  return `${projectPath}::${maxHistoryMessages ?? ""}::${hashText(convSig)}::${hashText(msgSig)}`
}

function resetAutoSaveFingerprints(): void {
  autoSaveEpoch += 1
  lastObservedReviewItems = null
  lastSavedReviewFingerprint = null
  lastSavedChatFingerprint = null
  pendingChatFingerprint = null
}

function runStreamingCheckpoint(getProjectPath: () => string | undefined): void {
  if (autoSaveSuspendedDepth > 0) return
  const currentProjectPath = getProjectPath()
  if (!currentProjectPath || !isTauri()) return
  const currentChat = getChatStorePort().getState()
  if (Object.keys(currentChat.streamingContents).length === 0) {
    clearStreamingCheckpoint()
    return
  }
  const checkpointFingerprint = computeChatFingerprint(
    currentProjectPath,
    currentChat.conversations,
    currentChat.messages,
    currentChat.maxHistoryMessages,
  )
  // 流式文本尚未提交到 messages 时跳过无效落盘，避免每 10s 重复重写磁盘。
  if (checkpointFingerprint === lastSavedChatFingerprint) return
  const saveEpoch = autoSaveEpoch
  saveChatHistory(
    currentProjectPath,
    currentChat.conversations,
    currentChat.messages,
    currentChat.maxHistoryMessages,
  )
    .then(() => {
      if (saveEpoch === autoSaveEpoch) {
        lastSavedChatFingerprint = checkpointFingerprint
      }
    })
    .catch((err) => {
      if (saveEpoch === autoSaveEpoch) {
        lastSavedChatFingerprint = null
      }
      reportError(err)
    })
}

/**
 * ISS-20260709-033: 项目路径解析注入点。默认回退直读 UI store
 * （向后兼容，行为等价）；测试/调用方可注入确定性解析器。
 */
export interface AutoSaveDeps {
  getProjectPath?: () => string | undefined
}

function defaultGetProjectPath(): string | undefined {
  return getOptionalWikiState()?.project?.path
}

/**
 * R2/R4-A10 崩溃不断稿：关闭/崩溃兜底立即落盘。
 * 读取最新 store 快照（review.items + 已提交 chat 历史），门控与订阅一致：
 * 默认在 streaming 进行中也会落盘已提交消息；仅显式 `skipChatWhileStreaming: true` 时跳过 chat。
 */
export async function flushAutoSave(
  deps?: AutoSaveDeps,
  options?: { skipChatWhileStreaming?: boolean; throwOnError?: boolean },
): Promise<void> {
  const getProjectPath = deps?.getProjectPath ?? defaultGetProjectPath
  const projectPath = getProjectPath()
  if (!projectPath || !isTauri()) return
  const saveEpoch = autoSaveEpoch
  let firstErr: unknown = null
  try {
    const items = getReviewStorePort().getState().items
    await saveReviewItems(projectPath, items)
    if (saveEpoch === autoSaveEpoch) {
      lastSavedReviewFingerprint = computeReviewFingerprint(projectPath, items)
    }
  } catch (err) {
    if (saveEpoch === autoSaveEpoch) {
      lastSavedReviewFingerprint = null
    }
    reportError(err)
    firstErr ??= err
  }
  if (saveEpoch !== autoSaveEpoch) {
    if (options?.throwOnError && firstErr !== null) throw firstErr
    return
  }
  const chatState = getChatStorePort().getState()
  const isStreaming = Object.keys(chatState.streamingContents).length > 0
  if (isStreaming && options?.skipChatWhileStreaming) {
    if (options?.throwOnError && firstErr !== null) throw firstErr
    return
  }
  try {
    await saveChatHistory(
      projectPath,
      chatState.conversations,
      chatState.messages,
      chatState.maxHistoryMessages,
    )
    if (saveEpoch === autoSaveEpoch) {
      lastSavedChatFingerprint = computeChatFingerprint(
        projectPath,
        chatState.conversations,
        chatState.messages,
        chatState.maxHistoryMessages,
      )
      if (!isStreaming) {
        dirtyWhileStreaming = false
      }
    }
  } catch (err) {
    if (saveEpoch === autoSaveEpoch) {
      lastSavedChatFingerprint = null
    }
    reportError(err)
    firstErr ??= err
  }
  if (options?.throwOnError && firstErr !== null) {
    throw firstErr
  }
}

function clearStreamingCheckpoint(): void {
  if (streamingCheckpointTimer) {
    clearInterval(streamingCheckpointTimer)
    streamingCheckpointTimer = null
  }
}

function cancelPendingAutoSaveTimers(): void {
  if (reviewTimer) {
    clearTimeout(reviewTimer)
    reviewTimer = null
  }
  if (chatTimer) {
    clearTimeout(chatTimer)
    chatTimer = null
  }
  clearStreamingCheckpoint()
  dirtyWhileStreaming = false
  pendingChatFingerprint = null
}

/**
 * 在项目切换/状态重置期间暂停自动保存并取消待执行的旧防抖定时器，
 * 防止清空 chatStore / reviewStore 时将空状态回写到旧项目磁盘。
 */
export function runWithAutoSaveSuspended<T>(fn: () => T): T {
  autoSaveSuspendedDepth += 1
  cancelPendingAutoSaveTimers()
  resetAutoSaveFingerprints()
  clearPersistCaches()
  try {
    return fn()
  } finally {
    autoSaveSuspendedDepth = Math.max(0, autoSaveSuspendedDepth - 1)
  }
}

function clearAutoSaveState(): void {
  cancelPendingAutoSaveTimers()
  resetAutoSaveFingerprints()
  autoSaveSuspendedDepth = 0
  reviewUnsub?.()
  reviewUnsub = null
  chatUnsub?.()
  chatUnsub = null
  unregisterLifecycleFlush?.()
  unregisterLifecycleFlush = null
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
  const maybeReviewUnsub = getReviewStorePort().subscribe((state, prevState) => {
    if (autoSaveSuspendedDepth > 0) return
    if (prevState && state.items === prevState.items) return
    if (lastObservedReviewItems !== null && state.items === lastObservedReviewItems) return
    const projectPath = getProjectPath()
    const nextFingerprint = projectPath ? computeReviewFingerprint(projectPath, state.items) : null
    if (nextFingerprint !== null && nextFingerprint === lastSavedReviewFingerprint) {
      lastObservedReviewItems = state.items
      return
    }
    lastObservedReviewItems = state.items
    if (reviewTimer) clearTimeout(reviewTimer)
    reviewTimer = setTimeout(() => {
      reviewTimer = null
      if (autoSaveSuspendedDepth > 0) return
      if (projectPath && getProjectPath() === projectPath && isTauri()) {
        const liveItems = getReviewStorePort().getState().items
        const itemsToSave = liveItems.length > 0 || state.items.length === 0 ? liveItems : state.items
        const savedFingerprint = computeReviewFingerprint(projectPath, itemsToSave)
        if (savedFingerprint === lastSavedReviewFingerprint) return
        const saveEpoch = autoSaveEpoch
        saveReviewItems(projectPath, itemsToSave)
          .then(() => {
            if (saveEpoch !== autoSaveEpoch) return
            lastSavedReviewFingerprint = savedFingerprint
          })
          .catch((err) => {
            if (saveEpoch === autoSaveEpoch) {
              lastSavedReviewFingerprint = null
            }
            reportError(err)
          })
      }
    }, 1000)
  }) as unknown
  reviewUnsub = typeof maybeReviewUnsub === "function" ? (maybeReviewUnsub as () => void) : null

  const maybeChatUnsub = getChatStorePort().subscribe((state, prevState) => {
    if (autoSaveSuspendedDepth > 0) return
    if (Object.keys(state.streamingContents).length > 0) {
      dirtyWhileStreaming = true
      pendingChatFingerprint = null
      if (chatTimer) {
        clearTimeout(chatTimer)
        chatTimer = null
      }
      if (!streamingCheckpointTimer) {
        streamingCheckpointTimer = setInterval(() => {
          runStreamingCheckpoint(getProjectPath)
        }, STREAMING_CHECKPOINT_INTERVAL_MS)
      }
      return
    }
    clearStreamingCheckpoint()
    const projectPath = getProjectPath()
    if (!dirtyWhileStreaming) {
      if (
        prevState
        && state.messages === prevState.messages
        && state.maxHistoryMessages === prevState.maxHistoryMessages
        && arePersistedConversationsEqual(prevState.conversations, state.conversations)
      ) {
        return
      }
      if (projectPath) {
        const currentFingerprint = computeChatFingerprint(
          projectPath,
          state.conversations,
          state.messages,
          state.maxHistoryMessages,
        )
        if (currentFingerprint === lastSavedChatFingerprint) return
        if (chatTimer && currentFingerprint === pendingChatFingerprint) return
        pendingChatFingerprint = currentFingerprint
      }
    }
    if (chatTimer) clearTimeout(chatTimer)
    const debounceMs = dirtyWhileStreaming ? 500 : 2000
    chatTimer = setTimeout(() => {
      chatTimer = null
      pendingChatFingerprint = null
      if (autoSaveSuspendedDepth > 0) return
      if (projectPath && getProjectPath() === projectPath && isTauri()) {
        const latestChat = getChatStorePort().getState()
        const conversations = latestChat.conversations.length > 0 || state.conversations.length === 0
          ? latestChat.conversations
          : state.conversations
        const messages = latestChat.messages.length > 0 || state.messages.length === 0
          ? latestChat.messages
          : state.messages
        const savedFingerprint = computeChatFingerprint(
          projectPath,
          conversations,
          messages,
          latestChat.maxHistoryMessages,
        )
        if (!dirtyWhileStreaming && savedFingerprint === lastSavedChatFingerprint) return
        const saveEpoch = autoSaveEpoch
        saveChatHistory(
          projectPath,
          conversations,
          messages,
          latestChat.maxHistoryMessages,
        )
          .then(() => {
            if (saveEpoch !== autoSaveEpoch) return
            lastSavedChatFingerprint = savedFingerprint
            dirtyWhileStreaming = false
          })
          .catch((err) => {
            if (saveEpoch === autoSaveEpoch) {
              lastSavedChatFingerprint = null
              dirtyWhileStreaming = true
            }
            reportError(err)
          })
      }
    }, debounceMs)
  }) as unknown
  chatUnsub = typeof maybeChatUnsub === "function" ? (maybeChatUnsub as () => void) : null

  unregisterLifecycleFlush = registerLifecycleFlush("auto-save", () =>
    flushAutoSave(deps, { throwOnError: true }),
  )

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
