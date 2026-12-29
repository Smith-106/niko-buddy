import { useMemo } from "react"
import { logger, toErrorMessage } from "@/lib/utils"
import i18n from "@/i18n"
import { useChatStore, chatMessagesToLLM, type DisplayMessage } from "@/stores/chat-store"
import { useWikiStore } from "@/stores/wiki-store"
import { detectGoldenThreeChapterRequest } from "@/lib/novel/canon"
import { detectLastGeneratedChapterNumber, resolveTargetChapterNumberForChat } from "@/lib/novel/chapter"
import { isChatEditRequest } from "@/lib/novel/control-plane"
import { buildSessionContextSummary, isSessionSummaryFresh, normalizeSessionContextSummary, selectContextHistoryMessages } from "@/lib/novel/memory"
import { routeTask } from "@/lib/novel/pipeline"
import type { SessionContextSummary } from "@/lib/novel/memory"
import { streamChat, streamChatWithFailover, type ChatMessage as LLMMessage } from "@/lib/llm-client"
import { buildPromptCacheKey } from "@/lib/prompt-cache-key"
import { selectLaggedHistoryWindow } from "@/lib/chat-request-budget"
import { activeRustStreamIds, gracefulAbortStream } from "@/lib/claude-cli-transport"
import { executeIngestWrites } from "@/lib/ingest"
import { normalizePath } from "@/lib/path-utils"
import { refreshProjectState } from "@/lib/project-refresh"
import { resolveUserVisibleReasoning } from "@/lib/user-visible-reasoning"
import { isTauri } from "@/lib/platform"
import type { ContextPackReplayPanel } from "@/components/novel/context-pack-replay-panel"
import type { createStreamSessionGuard } from "./stream-session"
import { resolveEffectiveChatLlmConfig } from "./chat-panel-llm-config"
import { assembleChatContext } from "./chat-panel-context-assembly"
import { loadEnabledDismantlingDirective } from "./chat-panel-widgets"

type WikiState = ReturnType<typeof useWikiStore.getState>
type ChatState = ReturnType<typeof useChatStore.getState>
type ReplayPack = React.ComponentProps<typeof ContextPackReplayPanel>["pack"]

export interface ChatStreamRuntimeRefs {
  abortControllersRef: { current: Record<string, AbortController> }
  streamSessionGuardRef: { current: ReturnType<typeof createStreamSessionGuard> }
  activeStreamSessionsRef: { current: Record<string, number> }
  novelManagedStopRef: { current: Record<string, boolean> }
}

export interface PreparedSendExecution {
  pp: string
  effectiveTaskRoute: ReturnType<typeof routeTask> | null
  effectiveChatLlmConfig: ReturnType<typeof resolveEffectiveChatLlmConfig>
  shouldUseEditMode: boolean
  goldenThreeChapter: ReturnType<typeof detectGoldenThreeChapterRequest> | undefined
  dismantlingDirective: string
}

export interface RunStandardChatStreamParams {
  text: string
  capturedConvId: string
  sessionId: number
  controller: AbortController
  runtimeRefs: ChatStreamRuntimeRefs
  project: WikiState["project"]
  novelMode: boolean
  effectiveTaskRoute: ReturnType<typeof routeTask> | null
  goldenThreeChapter: ReturnType<typeof detectGoldenThreeChapterRequest> | undefined
  dismantlingDirective: string
  llmConfig: WikiState["llmConfig"]
  effectiveChatLlmConfig: ReturnType<typeof resolveEffectiveChatLlmConfig>
  maxHistoryMessages: number
  sessionSummaries: Record<string, SessionContextSummary>
  requestSoulDialog: (summary: string) => Promise<boolean>
  setReplayContextPack: (pack: ReplayPack) => void
  appendStreamToken: ChatState["appendStreamToken"]
  finalizeStream: ChatState["finalizeStream"]
  injectReminders: (params: {
    llmMessages: LLMMessage[]
    historyCount: number
    langReminder: string | undefined
    deAiMode: boolean
  }) => LLMMessage[]
  isStillActive: () => boolean
  cleanupCancelled: () => void
  onStatus?: (status: string) => void
}

const SESSION_SUMMARY_TRIGGER_MESSAGES = 14
const CLAUDE_CLI_STREAM_START_PREFIX = "claude-cli:stream-start:"
const CLAUDE_CLI_STREAM_END_PREFIX = "claude-cli:stream-end:"
// #140.3: 按会话记录关联的 Rust CLI streamId，强停时仅终止当前会话所属进程，避免误杀其他会话流
const conversationRustStreamIds = new Map<string, Set<string>>()

export function registerConversationRustStream(convId: string, streamId: string): void {
  if (!convId || !streamId) return
  let set = conversationRustStreamIds.get(convId)
  if (!set) {
    set = new Set<string>()
    conversationRustStreamIds.set(convId, set)
  }
  set.add(streamId)
}

export function unregisterConversationRustStream(convId: string, streamId?: string): void {
  if (!convId) return
  if (!streamId) {
    conversationRustStreamIds.delete(convId)
    return
  }
  const set = conversationRustStreamIds.get(convId)
  if (!set) return
  set.delete(streamId)
  if (set.size === 0) conversationRustStreamIds.delete(convId)
}

const STREAM_ERROR_SECRET_RE =
  /["']?\bAuthorization["']?\s*[:=]\s*(?:"(?:(?:Bearer|Basic)\s+)?[^"]+"|'(?:(?:Bearer|Basic)\s+)?[^']+'|(?:(?:Bearer|Basic)\s+)?[^\s"',;}{]+)|\bBearer\s+(?:"[^"]+"|'[^']+'|[^\s"',;}{]+)|["']?\b(?:x-(?:goog-)?api-key|api[-_]?key|access[-_]?token|auth[-_]?token|token|secret)["']?\s*[:=]\s*(?:"[^"]+"|'[^']+'|[^\s"',;}{]+)|\bsk-[A-Za-z0-9_-]{10,}|\bAIza[A-Za-z0-9_-]{16,}/gi

/** 脱敏传输层报错中的 URL 与认证凭证，避免误伤普通英文报错文案 */
export function sanitizeStreamErrorMessage(err: unknown): string {
  const raw = toErrorMessage(err)
  return raw
    .replace(/https?:\/\/[^\s"']+/g, "[url]")
    .replace(STREAM_ERROR_SECRET_RE, "[redacted]")
}

/** 清理已终止或已完成的流控制器与会话代次登记（新流已接管 controller 时绝不误删新流登记） */
export function clearStreamRuntimeTrackers(
  runtimeRefs: ChatStreamRuntimeRefs,
  capturedConvId: string,
  sessionId: number,
  controller: AbortController,
): void {
  const currentController = runtimeRefs.abortControllersRef.current[capturedConvId]
  const ownsController = currentController === controller
  if (ownsController) {
    delete runtimeRefs.abortControllersRef.current[capturedConvId]
    unregisterConversationRustStream(capturedConvId)
  }
  if (
    (ownsController || currentController === undefined) &&
    runtimeRefs.activeStreamSessionsRef.current[capturedConvId] === sessionId
  ) {
    delete runtimeRefs.activeStreamSessionsRef.current[capturedConvId]
  }
}

/**
 * 为长对话（可用历史消息超过 14 条）生成或复用增量会话摘要，并合并进唯一的首条
 * `system` 消息动态段中：绝不追加第二个 `system` 消息（兼容 Qwen3 Jinja 模板），
 * 也不修改 `blocks[0]` 的 `cacheControl` 稳定前缀块；返回用于裁剪历史窗口的摘要文本。
 */
export function applyLongSessionSummaryContext(params: {
  conversationId: string
  activeConvMessages: DisplayMessage[]
  systemMessages: LLMMessage[]
  summaryCache: Record<string, SessionContextSummary>
}): string | undefined {
  const { conversationId, activeConvMessages, systemMessages, summaryCache } = params
  if (activeConvMessages.length <= SESSION_SUMMARY_TRIGGER_MESSAGES) {
    return undefined
  }
  const olderMessages = activeConvMessages.slice(0, -2)
  const dependencyFingerprint = olderMessages.map((m) => `${m.id}:${m.content.length}`).join("|")
  const cachedSummary = normalizeSessionContextSummary(summaryCache[conversationId])
  let activeSummary: SessionContextSummary
  if (cachedSummary && isSessionSummaryFresh(cachedSummary, dependencyFingerprint)) {
    activeSummary = cachedSummary
  } else {
    activeSummary = buildSessionContextSummary({
      messages: olderMessages,
      dependencyFingerprint,
    })
    summaryCache[conversationId] = activeSummary
  }
  const summaryText = activeSummary.text.trim()
  if (!summaryText) {
    return undefined
  }
  const summarySection = `${i18n.t("components.chat.streamSend.sessionSummaryHeading")}\n${summaryText}`
  const headSystem = systemMessages[0]
  if (!headSystem) {
    systemMessages.push({ role: "system", content: summarySection })
    return summaryText
  }
  if (typeof headSystem.content === "string") {
    systemMessages[0] = {
      ...headSystem,
      content: `${headSystem.content}\n\n${summarySection}`,
    }
    return summaryText
  }
  systemMessages[0] = {
    ...headSystem,
    content: [...headSystem.content, { type: "text", text: `\n\n${summarySection}` }],
  }
  return summaryText
}

/** 聚合 ChatPanel 的单字段原子 store selector 与派生消息列表 */
export function useChatPanelStoreBindings() {
  const activeConversationId = useChatStore((s) => s.activeConversationId)
  // AUD-P03：仅订阅当前会话是否处于流式状态的布尔值，避免每 token 触发整个 ChatPanel 树重渲染；
  // 流式文本本身由消息列表内的叶组件 ActiveStreamingMessage 独立订阅。
  const isStreaming = useChatStore((s) =>
    s.activeConversationId ? s.isConversationStreaming(s.activeConversationId) : false,
  )
  const mode = useChatStore((s) => s.mode)
  const addMessage = useChatStore((s) => s.addMessage)
  const startStreaming = useChatStore((s) => s.startStreaming)
  const setStreamingContent = useChatStore((s) => s.setStreamingContent)
  const appendStreamToken = useChatStore((s) => s.appendStreamToken)
  const finalizeStream = useChatStore((s) => s.finalizeStream)
  const createConversation = useChatStore((s) => s.createConversation)
  const removeLastAssistantMessage = useChatStore((s) => s.removeLastAssistantMessage)
  const markLastAssistantDiscarded = useChatStore((s) => s.markLastAssistantDiscarded)
  const maxHistoryMessages = useChatStore((s) => s.maxHistoryMessages)
  const allMessages = useChatStore((s) => s.messages)
  const activeMessages = useMemo(
    () => (activeConversationId ? allMessages.filter((m) => m.conversationId === activeConversationId) : []),
    [activeConversationId, allMessages],
  )

  const project = useWikiStore((s) => s.project)
  const novelMode = useWikiStore((s) => s.novelMode)
  const novelConfig = useWikiStore((s) => s.novelConfig)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const providerConfigs = useWikiStore((s) => s.providerConfigs)
  const aiChatModel = useWikiStore((s) => s.aiChatModel)
  const setAiChatModel = useWikiStore((s) => s.setAiChatModel)
  const chatEditModeEnabled = useWikiStore((s) => s.chatEditModeEnabled)
  const setChatEditModeEnabled = useWikiStore((s) => s.setChatEditModeEnabled)
  const selectedFile = useWikiStore((s) => s.selectedFile)

  return {
    activeConversationId, mode, addMessage, startStreaming, setStreamingContent,
    appendStreamToken, finalizeStream, createConversation, removeLastAssistantMessage,
    markLastAssistantDiscarded, maxHistoryMessages, activeMessages, isStreaming,
    project, novelMode, novelConfig, llmConfig, providerConfigs, aiChatModel, setAiChatModel,
    chatEditModeEnabled, setChatEditModeEnabled, selectedFile,
  }
}

export interface PrepareSendExecutionParams {
  text: string
  project: WikiState["project"]
  novelMode: boolean
  selectedFile: string | null
  aiChatModel: string
  llmConfig: WikiState["llmConfig"]
  providerConfigs: WikiState["providerConfigs"]
  chatEditModeEnabled: boolean
  planningChapterRef: { current: number | undefined }
  isStillActive: () => boolean
  cleanupCancelled: () => void
}

function finalizePreparedSendExecution(
  params: PrepareSendExecutionParams,
  pp: string,
  taskRoute: ReturnType<typeof routeTask> | null,
  targetChapterNumber: number | undefined,
  dismantlingDirective: string,
): PreparedSendExecution | null {
  if (!params.isStillActive()) {
    params.cleanupCancelled()
    return null
  }
  const effectiveTaskRoute =
    taskRoute && targetChapterNumber
      ? {
          ...taskRoute,
          chapterNumber: targetChapterNumber,
          extractedParams: {
            ...taskRoute.extractedParams,
            chapterNumber: String(targetChapterNumber),
          },
        }
      : taskRoute
  if (effectiveTaskRoute?.chapterNumber !== undefined) {
    params.planningChapterRef.current = effectiveTaskRoute.chapterNumber
  }
  const effectiveChatLlmConfig = resolveEffectiveChatLlmConfig({
    aiChatModel: params.aiChatModel,
    llmConfig: params.llmConfig,
    providerConfigs: params.providerConfigs,
  })
  const shouldUseEditMode = params.novelMode && params.chatEditModeEnabled && isChatEditRequest(params.text)
  const goldenThreeChapter = params.novelMode
    ? detectGoldenThreeChapterRequest(params.text, effectiveTaskRoute?.chapterNumber)
    : undefined
  return {
    pp,
    effectiveTaskRoute,
    effectiveChatLlmConfig,
    shouldUseEditMode,
    goldenThreeChapter,
    dismantlingDirective,
  }
}

/** 解析发送前的任务路由、目标章号、拆书指令与编辑模式判定（无异步依赖时零微任务延迟） */
export function prepareSendExecution(
  params: PrepareSendExecutionParams,
): PreparedSendExecution | Promise<PreparedSendExecution | null> | null {
  const { text, project, novelMode, selectedFile, isStillActive, cleanupCancelled } = params
  const taskRoute = novelMode ? routeTask(text) : null
  const pp = project ? normalizePath(project.path) : ""
  if (!novelMode || !project) {
    return finalizePreparedSendExecution(params, pp, taskRoute, undefined, "")
  }
  return (async () => {
    const lastGeneratedChapterNumber = detectLastGeneratedChapterNumber(
      useChatStore
        .getState()
        .getActiveMessages()
        .filter((m) => m.role === "assistant" && !m.discarded)
        .map((m) => m.content),
    )
    const targetChapterNumber = taskRoute
      ? await resolveTargetChapterNumberForChat({
          projectPath: pp,
          userRequest: text,
          routeIntent: taskRoute.intent,
          routeChapterNumber: taskRoute.chapterNumber,
          selectedFile,
          lastGeneratedChapterNumber,
        })
      : undefined
    if (!isStillActive()) {
      cleanupCancelled()
      return null
    }
    const effectiveTaskRoute =
      taskRoute && targetChapterNumber
        ? {
            ...taskRoute,
            chapterNumber: targetChapterNumber,
            extractedParams: {
              ...taskRoute.extractedParams,
              chapterNumber: String(targetChapterNumber),
            },
          }
        : taskRoute
    if (effectiveTaskRoute?.chapterNumber !== undefined) {
      params.planningChapterRef.current = effectiveTaskRoute.chapterNumber
    }
    const dismantlingDirective = await loadEnabledDismantlingDirective(pp).catch((err) => {
      logger.warn("ChatPanel", "loadEnabledDismantlingDirective failed, continuing without it", {
        error: toErrorMessage(err),
      })
      return ""
    })
    return finalizePreparedSendExecution(params, pp, taskRoute, targetChapterNumber, dismantlingDirective)
  })()
}

function attachUntrustedRuntimeSkillsToUserMessage(
  llmMessages: LLMMessage[],
  untrustedRuntimeSkills?: string,
): LLMMessage[] {
  const untrusted = untrustedRuntimeSkills?.trim()
  if (!untrusted) return llmMessages
  const lastIdx = llmMessages.length - 1
  const last = llmMessages[lastIdx]
  if (last && last.role === "user") {
    if (typeof last.content === "string") {
      return [
        ...llmMessages.slice(0, lastIdx),
        { ...last, content: `${untrusted}\n\n${last.content}` },
      ]
    }
    if (Array.isArray(last.content)) {
      return [
        ...llmMessages.slice(0, lastIdx),
        { ...last, content: [{ type: "text", text: `${untrusted}\n\n` }, ...last.content] },
      ]
    }
  }
  return [...llmMessages, { role: "user", content: untrusted }]
}

function invokeStandardStreamChat(
  params: RunStandardChatStreamParams,
  systemMessages: LLMMessage[],
  queryRefs: { title: string; path: string }[],
  langReminder: string | undefined,
  untrustedRuntimeSkills?: string,
): Promise<void> {
  const {
    capturedConvId, sessionId, controller, runtimeRefs, project,
    effectiveChatLlmConfig, maxHistoryMessages, sessionSummaries,
    appendStreamToken, finalizeStream, injectReminders, isStillActive, cleanupCancelled,
  } = params
  const isOwnedStream = () =>
    runtimeRefs.activeStreamSessionsRef.current[capturedConvId] === sessionId &&
    runtimeRefs.abortControllersRef.current[capturedConvId] === controller
  // #135.2: 按 capturedConvId 过滤会话消息，防止异步装配上下文期间切换标签后混入其他会话历史
  const chatSnapshot = useChatStore.getState()
  const rawConvMessages = Array.isArray(chatSnapshot.messages)
    ? chatSnapshot.messages.filter((m) => m.conversationId === capturedConvId)
    : chatSnapshot.getActiveMessages()
  const activeConvMessages = selectLaggedHistoryWindow(
    rawConvMessages.filter((m) => m.role === "user" || m.role === "assistant"),
    maxHistoryMessages,
  )
  const sessionSummaryText = applyLongSessionSummaryContext({
    conversationId: capturedConvId, activeConvMessages, systemMessages, summaryCache: sessionSummaries,
  })
  const historyMessages = chatMessagesToLLM(
    selectContextHistoryMessages(activeConvMessages, sessionSummaryText),
  )
  const activeConv = useChatStore.getState().conversations.find((c) => c.id === capturedConvId)
  const remindedMessages = injectReminders({
    llmMessages: [...systemMessages, ...historyMessages],
    historyCount: historyMessages.length,
    langReminder,
    deAiMode: activeConv?.deAiMode ?? false,
  })
  const llmMessages = attachUntrustedRuntimeSkillsToUserMessage(remindedMessages, untrustedRuntimeSkills)
  if (!isStillActive()) {
    cleanupCancelled()
    return Promise.resolve()
  }
  let accumulated = ""
  let thinkingOpen = false
  const appendReasoning = (token: string) => {
    if (!isStillActive() || !token) return
    if (!thinkingOpen) {
      thinkingOpen = true
      accumulated += "<think>"
      appendStreamToken("<think>", capturedConvId)
    }
    accumulated += token
    appendStreamToken(token, capturedConvId)
  }
  const closeReasoning = () => {
    if (!isStillActive() || !thinkingOpen) return
    thinkingOpen = false
    accumulated += "</think>"
    appendStreamToken("</think>", capturedConvId)
  }
  const sendStream: typeof streamChat =
    effectiveChatLlmConfig.claudeCliFailoverEnabled === true
      ? (cfg, msgs, cbs, sig, overrides) =>
          streamChatWithFailover(cfg, msgs, cbs, sig, overrides, { failoverEnabled: true })
      : streamChat
  return sendStream(
    effectiveChatLlmConfig,
    llmMessages,
    {
      onToken: (token) => {
        if (!isStillActive()) return
        closeReasoning()
        accumulated += token
        appendStreamToken(token, capturedConvId)
      },
      onReasoningToken: appendReasoning,
      onDone: () => {
        if (controller.signal.aborted || !isOwnedStream()) {
          clearStreamRuntimeTrackers(runtimeRefs, capturedConvId, sessionId, controller)
          return
        }
        runtimeRefs.streamSessionGuardRef.current.finish(capturedConvId, sessionId, () => {
          closeReasoning()
          finalizeStream(accumulated, queryRefs, capturedConvId)
          clearStreamRuntimeTrackers(runtimeRefs, capturedConvId, sessionId, controller)
        })
      },
      onError: (err) => {
        if (controller.signal.aborted || !isOwnedStream()) {
          clearStreamRuntimeTrackers(runtimeRefs, capturedConvId, sessionId, controller)
          return
        }
        runtimeRefs.streamSessionGuardRef.current.finish(capturedConvId, sessionId, () => {
          console.error("[chat] stream error:", toErrorMessage(err))
          closeReasoning()
          // #140.3: 流中途报错时保留已流式生成的 accumulated 正文，在其后追加错误说明
          const errorLine = i18n.t("components.chat.streamSend.errorPrefix", { message: sanitizeStreamErrorMessage(err) })
          const finalContent = accumulated ? `${accumulated}\n\n${errorLine}` : errorLine
          finalizeStream(finalContent, accumulated && queryRefs.length > 0 ? queryRefs : undefined, capturedConvId)
          clearStreamRuntimeTrackers(runtimeRefs, capturedConvId, sessionId, controller)
        })
      },
      onStatus: (status) => {
        if (status.startsWith(CLAUDE_CLI_STREAM_START_PREFIX)) {
          registerConversationRustStream(capturedConvId, status.slice(CLAUDE_CLI_STREAM_START_PREFIX.length))
        } else if (status.startsWith(CLAUDE_CLI_STREAM_END_PREFIX)) {
          unregisterConversationRustStream(capturedConvId, status.slice(CLAUDE_CLI_STREAM_END_PREFIX.length))
        }
        if (!isStillActive()) return
        logger.info("ChatPanel", status, { conversationId: capturedConvId })
        params.onStatus?.(status)
      },
    },
    controller.signal,
    {
      reasoning: resolveUserVisibleReasoning(effectiveChatLlmConfig.reasoning),
      promptCacheKey: buildPromptCacheKey({
        projectId: project?.id,
        projectPath: project?.path,
        scope: "chat",
        conversationId: capturedConvId,
      }),
    },
  ).then(() => {
    if (!controller.signal.aborted) return
    if (
      isOwnedStream() &&
      runtimeRefs.streamSessionGuardRef.current.isActive(capturedConvId, sessionId)
    ) {
      cleanupCancelled()
    } else {
      clearStreamRuntimeTrackers(runtimeRefs, capturedConvId, sessionId, controller)
    }
  })
}

/** 装配上下文与会话历史后执行标准流式聊天请求（无 project 时零微任务延迟直达 streamChat） */
export function runStandardChatStream(params: RunStandardChatStreamParams): Promise<void> {
  const {
    text, capturedConvId, sessionId, controller, runtimeRefs, project, novelMode,
    effectiveTaskRoute, goldenThreeChapter, dismantlingDirective, llmConfig,
    requestSoulDialog, setReplayContextPack, finalizeStream, isStillActive, cleanupCancelled,
  } = params
  if (!project) {
    return invokeStandardStreamChat(params, [], [], undefined)
  }
  return (async () => {
    const contextResult = await assembleChatContext({
      text, project, novelMode, effectiveTaskRoute, goldenThreeChapter,
      dismantlingDirective, llmConfig, signal: controller.signal,
      requestSoulDialog, setReplayContextPack,
    })
    if (!isStillActive()) {
      cleanupCancelled()
      return
    }
    if (contextResult.cancelled) {
      if (
        runtimeRefs.activeStreamSessionsRef.current[capturedConvId] === sessionId &&
        runtimeRefs.abortControllersRef.current[capturedConvId] === controller
      ) {
        runtimeRefs.streamSessionGuardRef.current.finish(capturedConvId, sessionId, () => {
          finalizeStream(contextResult.message, undefined, capturedConvId)
          if (runtimeRefs.activeStreamSessionsRef.current[capturedConvId] === sessionId) {
            delete runtimeRefs.activeStreamSessionsRef.current[capturedConvId]
          }
        })
      }
      clearStreamRuntimeTrackers(runtimeRefs, capturedConvId, sessionId, controller)
      return
    }
    await invokeStandardStreamChat(
      params,
      [...contextResult.systemMessages],
      contextResult.queryRefs,
      contextResult.langReminder,
      contextResult.untrustedRuntimeSkills,
    )
  })()
}

/** 优雅停止当前活跃会话的流式生成 */
export function stopConversationStream(
  runtimeRefs: ChatStreamRuntimeRefs,
  finalizeStream: ChatState["finalizeStream"],
): void {
  const convId = useChatStore.getState().activeConversationId
  if (!convId) return
  const sessionId = runtimeRefs.activeStreamSessionsRef.current[convId]
  const currentStreamingContent = useChatStore.getState().getStreamingContent(convId)
  runtimeRefs.abortControllersRef.current[convId]?.abort()
  if (runtimeRefs.novelManagedStopRef.current[convId] === true) {
    return
  }
  delete runtimeRefs.abortControllersRef.current[convId]
  if (sessionId !== undefined) {
    runtimeRefs.streamSessionGuardRef.current.stop(convId, sessionId, () => {
      finalizeStream(`${currentStreamingContent ? `${currentStreamingContent}\n\n` : ""}${i18n.t("chat.generationStopped")}`, [], convId)
      delete runtimeRefs.activeStreamSessionsRef.current[convId]
    })
  }
}

/** 强制终止当前会话 fetch 与 Rust CLI 底层进程，并对失败上屏告警 */
export function forceStopConversationStream(
  runtimeRefs: ChatStreamRuntimeRefs,
  finalizeStream: ChatState["finalizeStream"],
): void {
  const convId = useChatStore.getState().activeConversationId
  if (!convId) return
  runtimeRefs.abortControllersRef.current[convId]?.abort()
  let killFailed = 0
  if (isTauri()) {
    const activeIds = activeRustStreamIds()
    const ownTracked = conversationRustStreamIds.get(convId)
    const otherTracked = new Set<string>()
    for (const [cid, ids] of conversationRustStreamIds.entries()) {
      if (cid === convId) continue
      for (const id of ids) otherTracked.add(id)
    }
    const otherActiveConvs = Object.keys(runtimeRefs.abortControllersRef.current).filter((id) => id !== convId)
    let scopedIds: string[]
    if (ownTracked && ownTracked.size > 0) {
      scopedIds = activeIds.filter((id) => ownTracked.has(id))
    } else if (otherTracked.size > 0) {
      scopedIds = activeIds.filter((id) => !otherTracked.has(id))
    } else if (otherActiveConvs.length === 0) {
      scopedIds = activeIds
    } else {
      scopedIds = []
    }
    unregisterConversationRustStream(convId)
    const killPromises = scopedIds.map(async (streamId: string) => {
      try {
        await gracefulAbortStream(streamId, 0)
      } catch (err) {
        killFailed += 1
        console.error("[chat] claude_cli_kill failed for", streamId, err)
      }
    })
    void Promise.all(killPromises).then(() => {
      if (killFailed > 0 && useChatStore.getState().conversations.some((c) => c.id === convId)) {
        finalizeStream(i18n.t("components.chat.streamSend.forceStopPartialFailed", { count: killFailed }), [], convId)
      }
    })
  }
  if (runtimeRefs.novelManagedStopRef.current[convId] === true) {
    return
  }
  delete runtimeRefs.abortControllersRef.current[convId]
  const sessionId = runtimeRefs.activeStreamSessionsRef.current[convId]
  const currentStreamingContent = useChatStore.getState().getStreamingContent(convId)
  if (sessionId !== undefined) {
    runtimeRefs.streamSessionGuardRef.current.stop(convId, sessionId, () => {
      finalizeStream(`${currentStreamingContent ? `${currentStreamingContent}\n\n` : ""}${i18n.t("components.chat.streamSend.forceStopped")}`, [], convId)
      delete runtimeRefs.activeStreamSessionsRef.current[convId]
    })
  }
}

/** 执行 ingest 写入 Wiki 并在项目状态刷新失败时记录警告并降级 */
export async function runWriteIngestToWiki(params: {
  pp: string
  llmConfig: WikiState["llmConfig"]
}): Promise<void> {
  await executeIngestWrites(params.pp, params.llmConfig, undefined, undefined)
  try {
    await refreshProjectState(params.pp)
  } catch (err) {
    logger.warn("ChatPanelStreamSend", "refreshProjectState failed after ingest write", {
      projectPath: params.pp,
      error: toErrorMessage(err),
    })
  }
}
