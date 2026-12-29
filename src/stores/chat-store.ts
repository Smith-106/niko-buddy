// SPDX-License-Identifier: GPL-3.0-only
// Chat store — conversation management, streaming state and message history.

import { create } from "zustand"
import type { ChatMessage } from "@/lib/llm-client"
import type { ContextPack } from "@/lib/novel/context"
import { registerProjectResetCallback } from "@/lib/project-reset-registry"
import i18n from "@/i18n"

/** A persisted conversation record with metadata and UI state. */
export interface Conversation {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  deAiMode: boolean
  inputDraft?: string
}

/** Source page cited by an assistant response (snapshot at creation time). */
export interface MessageReference {
  title: string
  path: string
}

/** A displayable message bound to a specific conversation. */
export interface DisplayMessage {
  id: string
  role: "user" | "assistant" | "system"
  content: string
  timestamp: number
  conversationId: string
  references?: MessageReference[]  // pages cited in this response, saved at creation time
  discarded?: boolean
}

/** Internal state shape for the chat store. */
interface ChatState {
  conversations: Conversation[]
  /** Sidecar O(1) draft map keyed by conversation ID (synced with conversations[i].inputDraft). */
  inputDraftsById: Record<string, string>
  activeConversationId: string | null
  messages: DisplayMessage[]
  /** Per-conversation streaming content buffer, keyed by conversation ID. */
  streamingContents: Record<string, string>
  mode: "chat" | "ingest"
  ingestSource: string | null
  maxHistoryMessages: number
  lastContextPack: ContextPack | null

  // Conversation management
  createConversation: () => string
  deleteConversation: (id: string) => void
  setActiveConversation: (id: string | null) => void
  renameConversation: (id: string, title: string) => void
  setConversationDeAiMode: (id: string, deAiMode: boolean) => void
  setConversationInputDraft: (id: string, draft: string) => void

  // Message management
  addMessage: (role: DisplayMessage["role"], content: string) => void
  setMessages: (messages: DisplayMessage[]) => void
  setConversations: (conversations: Conversation[]) => void
  /** Begin streaming generation for the given conversation. */
  startStreaming: (conversationId: string) => void
  /** Append an incremental token (32ms/1KB batched; use flushStreamTokens in tests). */
  appendStreamToken: (token: string, conversationId: string) => void
  /** Replace the entire streaming buffer (used by deep mode batch updates). */
  setStreamingContent: (content: string, conversationId: string) => void
  /** Finalise streaming: persist content as an assistant message. */
  finalizeStream: (content: string, references?: MessageReference[] | undefined, targetConvId?: string) => void
  /** Discard streaming state without persisting (stop button). */
  clearStreaming: (conversationId: string) => void
  setMode: (mode: ChatState["mode"]) => void
  setIngestSource: (path: string | null) => void
  setLastContextPack: (pack: ContextPack | null) => void
  clearMessages: () => void
  setMaxHistoryMessages: (n: number) => void
  removeLastAssistantMessage: () => void  // for regenerate: remove last assistant reply
  markLastAssistantDiscarded: () => void   // for novel draft discard

  // Helpers
  getActiveMessages: () => DisplayMessage[]
  isConversationStreaming: (conversationId: string) => boolean
  getStreamingContent: (conversationId: string) => string
  /** Whether any conversation is currently streaming. */
  isAnyStreaming: () => boolean
}

/** Monotonic counter for generating unique message identifiers. */
let msgSeq = 0

/** Mints the next unique message ID. */
function nextMsgId(): string {
  msgSeq += 1
  return String(msgSeq)
}

/** Generates a collision-resistant conversation identifier. */
function makeConversationId(): string {
  return `conv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Removes a key from a `Record<string, V>` immutably, returning the
 * remaining entries. Used to clean up streaming state per conversation.
 */
function withoutKey<V>(record: Record<string, V>, key: string): Record<string, V> {
  const { [key]: _removed, ...rest } = record
  return rest
}

// P0-3：流式 token 批刷。每 token 一次 set 会触发全量对象扩散 + O(n²)
// 拼接；此处先缓冲，32ms 或 1KB 阈值到达后一次 set 合并。startStreaming
// 仍同步建键（handleRegenerate / auto-save 的守卫依赖同步可见性）。
const STREAM_FLUSH_MS = 32
const STREAM_FLUSH_CHARS = 1024
const pendingStreamTokens: Record<string, string> = {}
// P0-7：整体替换缓冲（deep-thinking 每 token 全量替换显示，与 append 共用批刷）。
const pendingStreamReplaces: Record<string, string> = {}
// AUD-P03：整体替换仅按相对已提交长度的增量计入 1KB 阈值，避免正文 >1KB 后每 token 同步刷盘。
const pendingStreamReplaceDeltas: Record<string, number> = {}
let streamFlushTimer: ReturnType<typeof setTimeout> | null = null

function hasPendingStreamData(): boolean {
  return Object.keys(pendingStreamTokens).length > 0 || Object.keys(pendingStreamReplaces).length > 0
}

function getPendingBatchChars(): number {
  let total = 0
  for (const id in pendingStreamTokens) {
    total += pendingStreamTokens[id]!.length
  }
  for (const id in pendingStreamReplaceDeltas) {
    total += pendingStreamReplaceDeltas[id]!
  }
  return total
}

function dropPendingStreamTokens(conversationId: string): void {
  if (pendingStreamTokens[conversationId] !== undefined) {
    delete pendingStreamTokens[conversationId]
  }
  if (pendingStreamReplaces[conversationId] !== undefined) {
    delete pendingStreamReplaces[conversationId]
  }
  if (pendingStreamReplaceDeltas[conversationId] !== undefined) {
    delete pendingStreamReplaceDeltas[conversationId]
  }
  if (!hasPendingStreamData() && streamFlushTimer !== null) {
    clearTimeout(streamFlushTimer)
    streamFlushTimer = null
  }
}

function canAcceptStreamUpdate(
  state: Pick<ChatState, "conversations" | "streamingContents">,
  conversationId: string,
): boolean {
  return (
    state.conversations.some((c) => c.id === conversationId) ||
    conversationId in state.streamingContents
  )
}

/** Flush buffered stream tokens into state (single set). Tests call this explicitly. */
export function flushStreamTokens(conversationId?: string): void {
  const ids = conversationId !== undefined
    ? [conversationId]
    : [...new Set([...Object.keys(pendingStreamTokens), ...Object.keys(pendingStreamReplaces)])]
  if (ids.length === 0) return
  useChatStore.setState((prev) => {
    let next: Record<string, string> | null = null
    for (const id of ids) {
      const replace = pendingStreamReplaces[id]
      if (replace !== undefined) {
        delete pendingStreamReplaces[id]
        delete pendingStreamReplaceDeltas[id]
        if (!canAcceptStreamUpdate(prev, id)) continue
        if (next === null) next = { ...prev.streamingContents }
        next[id] = replace
        continue
      }
      const pending = pendingStreamTokens[id]
      if (pending === undefined) continue
      delete pendingStreamTokens[id]
      if (!canAcceptStreamUpdate(prev, id)) continue
      if (next === null) next = { ...prev.streamingContents }
      next[id] = (next[id] ?? "") + pending
    }
    return next === null ? prev : { streamingContents: next }
  })
  if (!hasPendingStreamData() && streamFlushTimer !== null) {
    clearTimeout(streamFlushTimer)
    streamFlushTimer = null
  }
}

function scheduleStreamFlush(): void {
  const pendingChars = getPendingBatchChars()
  if (pendingChars >= STREAM_FLUSH_CHARS) {
    flushStreamTokens()
    return
  }
  if (streamFlushTimer !== null) {
    return
  }
  streamFlushTimer = setTimeout(() => {
    streamFlushTimer = null
    flushStreamTokens()
  }, STREAM_FLUSH_MS)
}

/**
 * 同步取消 32ms 流式批刷定时器并清空全部模块级待刷缓冲。
 * 项目切换时经 project-reset-registry 触发，防止旧项目在途 LLM 输出延迟刷入新项目（REV2-024）。
 */
export function resetPendingStreamBuffers(): void {
  if (streamFlushTimer !== null) {
    clearTimeout(streamFlushTimer)
    streamFlushTimer = null
  }
  for (const id of Object.keys(pendingStreamTokens)) {
    delete pendingStreamTokens[id]
  }
  for (const id of Object.keys(pendingStreamReplaces)) {
    delete pendingStreamReplaces[id]
  }
  for (const id of Object.keys(pendingStreamReplaceDeltas)) {
    delete pendingStreamReplaceDeltas[id]
  }
}

registerProjectResetCallback("stores:chat-stream-buffers", resetPendingStreamBuffers)

function buildConversationSetPatch(
  prev: Pick<ChatState, "activeConversationId" | "lastContextPack">,
  conversations: Conversation[],
): Pick<ChatState, "conversations" | "inputDraftsById" | "lastContextPack"> {
  const nextDrafts: Record<string, string> = {}
  for (const conv of conversations) {
    nextDrafts[conv.id] = conv.inputDraft ?? ""
  }
  const activeRemains = Boolean(
    prev.activeConversationId && conversations.some((c) => c.id === prev.activeConversationId),
  )
  return {
    conversations,
    inputDraftsById: nextDrafts,
    lastContextPack: activeRemains ? prev.lastContextPack : null,
  }
}

/**
 * Core chat Zustand store. Manages multi-conversation state,
 * streaming generation buffers, and message history. Supports
 * concurrent streaming across conversations via per-ID buffers.
 */
export const useChatStore = create<ChatState>((set, get) => ({
  conversations: [],
  inputDraftsById: {},
  activeConversationId: null,
  messages: [],
  streamingContents: {},
  mode: "chat",
  ingestSource: null,
  maxHistoryMessages: 20,
  lastContextPack: null,

  createConversation: () => {
    const convId = makeConversationId()
    const now = Date.now()
    const newConv: Conversation = {
      id: convId,
      title: i18n.t("chat.newConversation"),
      createdAt: now,
      updatedAt: now,
      deAiMode: false,
      inputDraft: "",
    }
    set((prev) => ({
      conversations: [newConv, ...prev.conversations],
      inputDraftsById: { ...prev.inputDraftsById, [convId]: "" },
      activeConversationId: convId,
    }))
    return convId
  },

  deleteConversation: (convId) => {
    dropPendingStreamTokens(convId)
    set((prev) => {
      const remaining = prev.conversations.filter((c) => c.id !== convId)
      const newActiveId =
        prev.activeConversationId === convId
          ? (remaining[0]?.id ?? null)
          : prev.activeConversationId
      return {
        conversations: remaining,
        inputDraftsById: withoutKey(prev.inputDraftsById, convId),
        messages: prev.messages.filter((m) => m.conversationId !== convId),
        activeConversationId: newActiveId,
        streamingContents: withoutKey(prev.streamingContents, convId),
      }
    })
  },

  setActiveConversation: (convId) => set({ activeConversationId: convId }),

  renameConversation: (convId, title) =>
    set((prev) => ({
      conversations: prev.conversations.map((c) =>
        c.id === convId ? { ...c, title, updatedAt: Date.now() } : c
      ),
    })),

  setConversationDeAiMode: (convId, deAiMode) =>
    set((prev) => ({
      conversations: prev.conversations.map((c) =>
        c.id === convId ? { ...c, deAiMode, updatedAt: Date.now() } : c
      ),
    })),

  setConversationInputDraft: (convId, draft) =>
    set((prev) => {
      const idx = prev.conversations.findIndex((c) => c.id === convId)
      if (idx === -1) return prev
      const target = prev.conversations[idx]!
      const prevDraft = target.inputDraft ?? ""
      if (prevDraft === draft && prev.inputDraftsById[convId] === draft) {
        return prev
      }
      const nextConversations = prev.conversations.slice()
      nextConversations[idx] = { ...target, inputDraft: draft }
      return {
        conversations: nextConversations,
        inputDraftsById: prev.inputDraftsById[convId] === draft
          ? prev.inputDraftsById
          : { ...prev.inputDraftsById, [convId]: draft },
      }
    }),

  addMessage: (role, content) =>
    set((prev) => {
      const { activeConversationId, conversations } = prev
      if (!activeConversationId) return prev

      const msg: DisplayMessage = {
        id: nextMsgId(),
        role,
        content,
        timestamp: Date.now(),
        conversationId: activeConversationId,
      }

      // Auto-title from the first user message (first 50 chars).
      const existingUserMsgs = prev.messages.filter(
        (m) => m.conversationId === activeConversationId && m.role === "user"
      )
      const updatedConvs =
        role === "user" && existingUserMsgs.length === 0
          ? conversations.map((c) =>
              c.id === activeConversationId
                ? { ...c, title: content.slice(0, 50), updatedAt: Date.now() }
                : c
            )
          : conversations.map((c) =>
              c.id === activeConversationId
                ? { ...c, updatedAt: Date.now() }
                : c
            )

      return {
        messages: [...prev.messages, msg],
        conversations: updatedConvs,
      }
    }),

  setMessages: (messages) => set({ messages }),
  setConversations: (conversations) => set((prev) => buildConversationSetPatch(prev, conversations)),

  startStreaming: (conversationId) => {
    dropPendingStreamTokens(conversationId)
    set((prev) => ({
      streamingContents: { ...prev.streamingContents, [conversationId]: "" },
    }))
  },

  appendStreamToken: (token, conversationId) => {
    if (!canAcceptStreamUpdate(get(), conversationId)) {
      dropPendingStreamTokens(conversationId)
      return
    }
    pendingStreamTokens[conversationId] = (pendingStreamTokens[conversationId] ?? "") + token
    scheduleStreamFlush()
  },

  setStreamingContent: (content, conversationId) => {
    const state = get()
    if (!canAcceptStreamUpdate(state, conversationId)) {
      dropPendingStreamTokens(conversationId)
      return
    }
    if (content === "") {
      // 显式清空优先：丢弃该会话缓冲（与旧语义一致），同步清零。
      dropPendingStreamTokens(conversationId)
      set((prev) => {
        if (!canAcceptStreamUpdate(prev, conversationId)) return prev
        return {
          streamingContents: { ...prev.streamingContents, [conversationId]: "" },
        }
      })
      return
    }
    // P0-7 + AUD-P03：非空整体替换走批刷，但仅按相对已提交长度的增量计入 1KB 阈值；
    // 否则正文超过 1024 字符后每次替换都会触发同步刷盘，批刷彻底失效。
    const committedLen = state.streamingContents[conversationId]?.length ?? 0
    const deltaChars = Math.abs(content.length - committedLen)
    dropPendingStreamTokens(conversationId)
    pendingStreamReplaces[conversationId] = content
    pendingStreamReplaceDeltas[conversationId] = deltaChars
    scheduleStreamFlush()
  },

  finalizeStream: (content, references, targetConvId) => {
    const st = get()
    const resolvedConvId = targetConvId ?? st.activeConversationId
    if (!resolvedConvId) return
    dropPendingStreamTokens(resolvedConvId)
    set((prev) => {
      const convId = targetConvId ?? prev.activeConversationId
      if (!convId) return prev
      if (!prev.conversations.some((c) => c.id === convId)) {
        if (!(convId in prev.streamingContents)) return prev
        return {
          streamingContents: withoutKey(prev.streamingContents, convId),
        }
      }

      const assistantMsg: DisplayMessage = {
        id: nextMsgId(),
        role: "assistant" as const,
        content,
        timestamp: Date.now(),
        conversationId: convId,
        references,
      }

      return {
        streamingContents: withoutKey(prev.streamingContents, convId),
        messages: [...prev.messages, assistantMsg],
        conversations: prev.conversations.map((c) =>
          c.id === convId ? { ...c, updatedAt: Date.now() } : c
        ),
      }
    })
  },

  clearStreaming: (conversationId) => {
    dropPendingStreamTokens(conversationId)
    set((prev) => ({
      streamingContents: withoutKey(prev.streamingContents, conversationId),
    }))
  },

  setMode: (mode) => set({ mode }),
  setIngestSource: (source) => set({ ingestSource: source }),
  setLastContextPack: (pack) => set({ lastContextPack: pack }),

  clearMessages: () =>
    set((prev) => ({
      messages: prev.messages.filter(
        (m) => m.conversationId !== prev.activeConversationId
      ),
      lastContextPack: null,
    })),

  setMaxHistoryMessages: (limit) => set({ maxHistoryMessages: limit }),

  removeLastAssistantMessage: () =>
    set((prev) => {
      const activeId = prev.activeConversationId
      if (!activeId) return prev
      const convMsgs = prev.messages.filter((m) => m.conversationId === activeId)
      const lastIdx = [...convMsgs].reverse().findIndex((m) => m.role === "assistant")
      if (lastIdx === -1) return prev
      const target = convMsgs[convMsgs.length - 1 - lastIdx]
      return { messages: prev.messages.filter((m) => m.id !== target.id) }
    }),

  markLastAssistantDiscarded: () =>
    set((prev) => {
      const activeId = prev.activeConversationId
      if (!activeId) return prev
      const convMsgs = prev.messages.filter((m) => m.conversationId === activeId)
      const lastIdx = [...convMsgs].reverse().findIndex((m) => m.role === "assistant")
      if (lastIdx === -1) return prev
      const target = convMsgs[convMsgs.length - 1 - lastIdx]
      return {
        messages: prev.messages.map((m) =>
          m.id === target.id ? { ...m, discarded: true, content: "" } : m
        ),
      }
    }),

  getActiveMessages: () => {
    const { messages, activeConversationId } = get()
    return activeConversationId
      ? messages.filter((m) => m.conversationId === activeConversationId)
      : []
  },

  isConversationStreaming: (conversationId) =>
    conversationId in get().streamingContents ||
    conversationId in pendingStreamTokens ||
    conversationId in pendingStreamReplaces,

  getStreamingContent: (conversationId) =>
    pendingStreamReplaces[conversationId] ??
    ((get().streamingContents[conversationId] ?? "") + (pendingStreamTokens[conversationId] ?? "")),

  isAnyStreaming: () =>
    Object.keys(get().streamingContents).length > 0 ||
    Object.keys(pendingStreamTokens).length > 0 ||
    Object.keys(pendingStreamReplaces).length > 0,
}))

/** Converts display messages to the LLM wire format for API submission. */
export function chatMessagesToLLM(messages: DisplayMessage[]): ChatMessage[] {
  return messages.map((m) => ({
    role: m.role,
    content: m.content,
  }))
}
