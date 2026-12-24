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

interface CachedItemDigest {
  digest: string
  id: unknown
  content: unknown
  title: unknown
  description: unknown
  status: unknown
  resolved: unknown
  resolvedAction: unknown
  discarded: unknown
  updatedAt: unknown
  timestamp: unknown
  references: unknown
  options: unknown
  affectedPages: unknown
  searchQueries: unknown
}

interface CachedConversationDigest {
  digest: string
  id: unknown
  title: unknown
  createdAt: unknown
  updatedAt: unknown
  deAiMode: unknown
}

const itemDigestCache = new WeakMap<object, CachedItemDigest>()
const conversationDigestCache = new WeakMap<object, CachedConversationDigest>()

function mixHashText(state: { h1: number; h2: number }, input: string): void {
  let h1 = state.h1
  let h2 = state.h2
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= code + ((i & 0xff) << 8)
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  // 域分隔符，避免跨元素拼接产生边界碰撞
  h1 ^= 0x1f
  h1 = Math.imul(h1, 0x01000193)
  h2 ^= 0x1f
  h2 = Math.imul(h2, 0x85ebca6b)
  state.h1 = h1
  state.h2 = h2
}

function hashText(input: string): string {
  const state = { h1: 0x811c9dc5, h2: 0x9e3779b1 }
  mixHashText(state, input)
  return `${input.length}:${(state.h1 >>> 0).toString(36)}:${(state.h2 >>> 0).toString(36)}`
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

function getItemDigest(item: unknown): string {
  if (!item || typeof item !== "object") {
    return hashText(JSON.stringify(item) ?? "undefined")
  }
  const record = item as Record<string, unknown>
  const cached = itemDigestCache.get(record)
  if (
    cached
    && record.id === cached.id
    && record.content === cached.content
    && record.title === cached.title
    && record.description === cached.description
    && record.status === cached.status
    && record.resolved === cached.resolved
    && record.resolvedAction === cached.resolvedAction
    && record.discarded === cached.discarded
    && record.updatedAt === cached.updatedAt
    && record.timestamp === cached.timestamp
    && record.references === cached.references
    && record.options === cached.options
    && record.affectedPages === cached.affectedPages
    && record.searchQueries === cached.searchQueries
  ) {
    return cached.digest
  }
  const digest = hashText(JSON.stringify(record) ?? "undefined")
  itemDigestCache.set(record, {
    digest,
    id: record.id,
    content: record.content,
    title: record.title,
    description: record.description,
    status: record.status,
    resolved: record.resolved,
    resolvedAction: record.resolvedAction,
    discarded: record.discarded,
    updatedAt: record.updatedAt,
    timestamp: record.timestamp,
    references: record.references,
    options: record.options,
    affectedPages: record.affectedPages,
    searchQueries: record.searchQueries,
  })
  return digest
}

function getConversationDigest(item: unknown): string {
  if (!item || typeof item !== "object") {
    return hashText(String(item))
  }
  const record = item as Record<string, unknown>
  const cached = conversationDigestCache.get(record)
  if (
    cached
    && record.id === cached.id
    && record.title === cached.title
    && record.createdAt === cached.createdAt
    && record.updatedAt === cached.updatedAt
    && record.deAiMode === cached.deAiMode
  ) {
    return cached.digest
  }
  const digest = hashText(serializePersistedRecordWithoutDraft(record))
  conversationDigestCache.set(record, {
    digest,
    id: record.id,
    title: record.title,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deAiMode: record.deAiMode,
  })
  return digest
}

function computeCollectionDigest(
  items: readonly unknown[],
  getElementDigest: (item: unknown) => string,
): string {
  if (items.length === 0) return "0:0:0"
  const state = { h1: 0x811c9dc5, h2: 0x9e3779b1 }
  for (let i = 0; i < items.length; i += 1) {
    mixHashText(state, getElementDigest(items[i]))
  }
  return `${items.length}:${(state.h1 >>> 0).toString(36)}:${(state.h2 >>> 0).toString(36)}`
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
    if (getConversationDigest(prev[i]) !== getConversationDigest(next[i])) {
      return false
    }
  }
  return true
}

function computeReviewFingerprint(projectPath: string, items: readonly unknown[]): string {
  return `${projectPath}::${computeCollectionDigest(items, getItemDigest)}`
}

function computeChatFingerprint(
  projectPath: string,
  conversations: readonly unknown[],
  messages: readonly unknown[],
  maxHistoryMessages: number | undefined,
): string {
  const convSig = computeCollectionDigest(conversations, getConversationDigest)
  const msgSig = computeCollectionDigest(messages, getItemDigest)
  return `${projectPath}::${maxHistoryMessages ?? ""}::${convSig}::${msgSig}`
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
