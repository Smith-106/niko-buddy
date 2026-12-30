// SPDX-License-Identifier: GPL-3.0-only
import { useEffect, useCallback, useMemo, useRef, useState } from "react"
import type { TFunction } from "i18next"
import { useTranslation } from "react-i18next"
import i18n from "@/i18n"
import { formatOperationError } from "@/lib/format-operation-error"
import { toast } from "@/lib/toast"
import { logger, toErrorMessage } from "@/lib/utils"
import { safeUnlisten } from "@/lib/safe-unlisten"
import { Bookmark, Brain, FileEdit, ClipboardList } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { ChatMessage } from "./chat-message"
import { ChatDockControls } from "./chat-dock-controls"
import { useSourceFiles } from "./chat-shared"
import { ChatInput } from "./chat-input"
import { PlanningPanel } from "./planning-panel"
import { ChatModelSelector } from "./chat-model-selector"
import { useChatStore, type DisplayMessage } from "@/stores/chat-store"
import { useWikiStore } from "@/stores/wiki-store"
import { resolveChapterLengthSpec } from "@/lib/novel/chapter"
import { loadNovelSessionStatus, resolveInterruptedSessionResumeCheckpoint, subscribeStatusJson } from "@/lib/novel/control-plane"
import { injectDeAiDirective } from "@/lib/novel/de-ai"
import type { SessionContextSummary } from "@/lib/novel/memory"
import type { ChatMessage as LLMMessage } from "@/lib/llm-client"
import { normalizePath } from "@/lib/path-utils"
import { refreshProjectState } from "@/lib/project-refresh"
import { registerProjectResetCallback } from "@/lib/project-reset-registry"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { saveAiChatModel } from "@/lib/project-store"
import { createStreamSessionGuard } from "./stream-session"
import { useChatAutoScroll } from "./use-chat-scroll"
import { resolveEffectiveChatLlmConfig } from "./chat-panel-llm-config"
import { useChatPlanning } from "./use-chat-planning"
import { useChatConfirmDialogs } from "./use-chat-confirm-dialogs"
import { runChatEditMode } from "./chat-panel-edit-mode"
import { runDeepChapterSend } from "./chat-panel-deep-chapter"
import { runContinueUnfinished } from "./chat-panel-continue-unfinished"
import { ContextPackReplayPanel } from "@/components/novel/context-pack-replay-panel"
import { ConversationTabs, findPreviousUserRequest } from "./chat-panel-widgets"
import { useExemplarState } from "./use-exemplar-state"
import { ExemplarMarkDialog } from "./chat-exemplar-dialog"
import {
  executeDiscardDraftCore,
  executeSaveDraftAsChapterCore,
  type ChapterSaveState,
  type SaveDraftAsChapterResult,
} from "./chat-panel-draft-actions"
import {
  clearStreamRuntimeTrackers,
  forceStopConversationStream,
  prepareSendExecution,
  runStandardChatStream,
  runWriteIngestToWiki,
  sanitizeStreamErrorMessage,
  stopConversationStream,
  useChatPanelStoreBindings,
  type ChatStreamRuntimeRefs,
} from "./chat-panel-stream-send"
import { ChatPanelMessageList } from "./chat-panel-message-list"

export function getDeepChapterToggleButtonClass(enabled: boolean): string {
  return enabled
    ? "border-primary bg-primary text-primary-foreground elevation-1 hover:bg-primary/90 hover:text-primary-foreground"
    : "text-muted-foreground hover:text-foreground"
}

export {
  appendContextUsageMarker,
  appendHiddenNovelSessionDebug,
  appendManagedDeepChapterDraftMarker,
  replaceManagedDeepChapterDraftMarker,
  type DeepChapterDraftMarker,
} from "./chat-message-markers"

// ChatPanel can be mounted from multiple layout entry points. Share stream runtime
// state across instances so stop/finalize always targets the active generation session.
const sharedAbortControllersRef: { current: Record<string, AbortController> } = { current: {} }
const sharedStreamSessionGuardRef = { current: createStreamSessionGuard() }
const sharedActiveStreamSessionsRef = { current: {} as Record<string, number> }
const sharedNovelManagedStopRef = { current: {} as Record<string, boolean> }
const sharedDeepChapterEnabledRef = { current: false }
const sharedRuntimeRefs: ChatStreamRuntimeRefs = {
  abortControllersRef: sharedAbortControllersRef,
  streamSessionGuardRef: sharedStreamSessionGuardRef,
  activeStreamSessionsRef: sharedActiveStreamSessionsRef,
  novelManagedStopRef: sharedNovelManagedStopRef,
}

/**
 * 项目切换或关闭时同步失效全部流式会话守卫并中止在途请求，
 * 防止旧项目流句柄在切换后继续写入或落入“已停止生成。”（DISC-003）。
 * 保留同一单调递增守卫实例而不重置计数器，避免 A→B→A 切回同 convId 复用旧 sessionId（DISC-003-N1）。
 */
export function resetChatPanelStreams(): void {
  const activeSessions = Object.entries(sharedActiveStreamSessionsRef.current)
  const activeControllers = Object.values(sharedAbortControllersRef.current)
  for (const [convId, sessionId] of activeSessions) {
    sharedStreamSessionGuardRef.current.stop(convId, sessionId, () => {})
  }
  sharedActiveStreamSessionsRef.current = {}
  sharedNovelManagedStopRef.current = {}
  sharedAbortControllersRef.current = {}
  for (const controller of activeControllers) {
    controller.abort()
  }
}

registerProjectResetCallback("chat-panel:streams", resetChatPanelStreams)

type WikiState = ReturnType<typeof useWikiStore.getState>
type ChatState = ReturnType<typeof useChatStore.getState>
type ReplayPack = React.ComponentProps<typeof ContextPackReplayPanel>["pack"]

function useDeepChapterToggleState() {
  const [deepChapterEnabled, setDeepChapterEnabledState] = useState(sharedDeepChapterEnabledRef.current)
  const setDeepChapterEnabled = useCallback((resolvedValue: boolean) => {
    sharedDeepChapterEnabledRef.current = resolvedValue
    setDeepChapterEnabledState(resolvedValue)
  }, [])
  return { deepChapterEnabled, setDeepChapterEnabled }
}

function useChatReplayContextPack(projectPath: string | undefined) {
  const [fallbackReplayPack, setFallbackReplayPack] = useState<ReplayPack>(null)
  const storeReplayPack = useChatStore((s) => s?.lastContextPack)
  const storeSetLastContextPack = useChatStore((s) => s?.setLastContextPack)
  const replayContextPack = typeof storeSetLastContextPack === "function" ? (storeReplayPack ?? null) : fallbackReplayPack
  const setReplayContextPack = useCallback(
    (pack: ReplayPack) => {
      if (typeof storeSetLastContextPack === "function") {
        storeSetLastContextPack(pack)
      } else {
        setFallbackReplayPack(pack)
      }
    },
    [storeSetLastContextPack],
  )
  const prevProjectPathRef = useRef(projectPath)
  useEffect(() => {
    if (prevProjectPathRef.current !== projectPath) {
      prevProjectPathRef.current = projectPath
      setReplayContextPack(null)
    }
  }, [projectPath, setReplayContextPack])
  return { replayContextPack, setReplayContextPack }
}

// 架构-1（30 号审计）：status.json 真源跨进程监听（novel-status-changed）。
// 打开项目后注册；事件触发时重读 status.json 并增量刷新项目状态，保证
// 「继续未完成」恢复上下文与真源一致（外部/跨进程写入无需重开项目）。
function useNovelStatusSync(projectPath: string | undefined) {
  useEffect(() => {
    const pp = projectPath ? normalizePath(projectPath) : null
    if (!pp) return
    let disposed = false
    let unlisten: (() => void) | undefined
    void subscribeStatusJson(pp, async () => {
      if (disposed) return
      await refreshProjectState(pp)
    }).then((un) => {
      if (disposed) safeUnlisten(un)
      else unlisten = un
    }).catch((err) => {
      logger.warn("ChatPanel", "subscribeStatusJson failed", { error: toErrorMessage(err) })
    })
    return () => {
      disposed = true
      safeUnlisten(unlisten)
    }
  }, [projectPath])
}

function injectLangAndDeAiReminders(params: {
  llmMessages: LLMMessage[]
  historyCount: number
  langReminder: string | undefined
  deAiMode: boolean
}): LLMMessage[] {
  const { llmMessages, historyCount, langReminder, deAiMode } = params
  const lastIdx = llmMessages.length - 1
  const last = llmMessages[lastIdx]
  /* v8 ignore next -- defensive guard: last message is always a string user message here */
  if (!last || last.role !== "user" || typeof last.content !== "string") return llmMessages
  let content = last.content
  if (langReminder && historyCount > 0) {
    content = `[${langReminder}]\n\n${content}`
  }
  if (deAiMode) {
    content = injectDeAiDirective(content, deAiMode)
  }
  return content === last.content ? llmMessages : [...llmMessages.slice(0, lastIdx), { role: "user", content }]
}

function useChatDraftHandlers(params: {
  activeConversationId: string | null
  activeMessages: DisplayMessage[]
  project: WikiState["project"]
  novelConfig: WikiState["novelConfig"]
  llmConfig: WikiState["llmConfig"]
  markLastAssistantDiscarded: () => void
  requestChapterOverwriteConfirm: (chapterNumber: number) => Promise<boolean>
  t: TFunction
}) {
  const {
    activeConversationId,
    activeMessages,
    project,
    novelConfig,
    llmConfig,
    markLastAssistantDiscarded,
    requestChapterOverwriteConfirm,
    t,
  } = params
  const [chapterSaveState, setChapterSaveState] = useState<ChapterSaveState | null>(null)
  const chapterSaveInFlight = useRef(false)

  const getLatestAssistantDraftContext = useCallback(() => {
    const assistantMessage = [...activeMessages].reverse().find(
      (message) => message.role === "assistant" && !message.discarded,
    )
    if (!assistantMessage) return null
    return {
      assistantMessage,
      conversationId: activeConversationId!,
      userRequest: findPreviousUserRequest(activeMessages, assistantMessage.id)?.trim() || "",
    }
  }, [activeConversationId, activeMessages])

  const executeSaveDraftAsChapter = useCallback(
    async (content: string, reviewOnly = false): Promise<SaveDraftAsChapterResult | null> => {
      if (!project || chapterSaveInFlight.current) return null
      const latestDraftContext = getLatestAssistantDraftContext()
      if (!latestDraftContext || latestDraftContext.assistantMessage.content !== content) return null
      return executeSaveDraftAsChapterCore({
        content, reviewOnly, project, novelConfig, llmConfig, latestDraftContext, t,
        chapterSaveInFlight, setChapterSaveState, requestChapterOverwriteConfirm,
      })
    },
    [getLatestAssistantDraftContext, llmConfig, novelConfig, project, requestChapterOverwriteConfirm, t],
  )

  const handleSaveAsChapter = useCallback(async (content: string) => {
    await executeSaveDraftAsChapter(content)
  }, [executeSaveDraftAsChapter])

  const handleReviewDraft = useCallback(async (content: string) => {
    await executeSaveDraftAsChapter(content, true)
  }, [executeSaveDraftAsChapter])

  const handleDiscardDraft = useCallback(async () => {
    if (!project || chapterSaveInFlight.current) return
    const latestDraftContext = getLatestAssistantDraftContext()
    if (!latestDraftContext) return
    const pp = normalizePath(project.path)
    chapterSaveInFlight.current = true
    setChapterSaveState({
      conversationId: latestDraftContext.conversationId,
      messageId: latestDraftContext.assistantMessage.id,
      status: "",
      pendingAction: "discard",
    })
    try {
      await executeDiscardDraftCore({
        pp, latestDraftContext, markLastAssistantDiscarded, t, setChapterSaveState,
      })
    } finally {
      chapterSaveInFlight.current = false
    }
  }, [getLatestAssistantDraftContext, markLastAssistantDiscarded, project, t])

  return {
    chapterSaveState, executeSaveDraftAsChapter, handleSaveAsChapter, handleReviewDraft, handleDiscardDraft,
  }
}

interface ExecuteChatSendFlowParams {
  text: string
  rethrowOnError: boolean
  project: WikiState["project"]
  novelMode: boolean
  novelConfig: WikiState["novelConfig"]
  llmConfig: WikiState["llmConfig"]
  providerConfigs: WikiState["providerConfigs"]
  aiChatModel: string
  chatEditModeEnabled: boolean
  selectedFile: string | null
  maxHistoryMessages: number
  planningChapterRef: { current: number | undefined }
  planningPlan: ReturnType<typeof useChatPlanning>["planningPlan"]
  setPlanningPlan: ReturnType<typeof useChatPlanning>["setPlanningPlan"]
  sessionSummaries: Record<string, SessionContextSummary>
  addMessage: ChatState["addMessage"]
  createConversation: ChatState["createConversation"]
  startStreaming: ChatState["startStreaming"]
  setStreamingContent: ChatState["setStreamingContent"]
  appendStreamToken: ChatState["appendStreamToken"]
  finalizeStream: ChatState["finalizeStream"]
  requestSoulDialog: (summary: string) => Promise<boolean>
  setReplayContextPack: (pack: ReplayPack) => void
}

function resolveChatLlmConfigOrReportError(params: {
  aiChatModel: string
  llmConfig: WikiState["llmConfig"]
  providerConfigs: WikiState["providerConfigs"]
  scene: "send" | "continueUnfinished"
  userText?: string
  rethrowOnError?: boolean
  createConversation: ChatState["createConversation"]
  addMessage: ChatState["addMessage"]
}): WikiState["llmConfig"] | null {
  const {
    aiChatModel, llmConfig, providerConfigs, scene, userText,
    rethrowOnError = false, createConversation, addMessage,
  } = params
  try {
    return resolveEffectiveChatLlmConfig({ aiChatModel, llmConfig, providerConfigs })
  } catch (err) {
    const errorMessage = sanitizeStreamErrorMessage(err)
    logger.warn("ChatPanel", `failed to resolve chat LLM config before ${scene}`, {
      aiChatModel,
      error: errorMessage,
    })
    const formatted = i18n.t("components.chat.chatPanel.errorPrefix", { message: errorMessage })
    toast.error(formatted)
    if (!useChatStore.getState().activeConversationId) {
      createConversation()
    }
    if (!rethrowOnError && userText !== undefined) {
      addMessage("user", userText)
    }
    addMessage("assistant", formatted)
    if (rethrowOnError) throw err
    return null
  }
}

async function runChatSendFlow(params: ExecuteChatSendFlowParams): Promise<void> {
  const {
    text, rethrowOnError, project, novelMode, novelConfig, llmConfig, providerConfigs,
    aiChatModel, chatEditModeEnabled, selectedFile, maxHistoryMessages,
    planningChapterRef, planningPlan, setPlanningPlan, sessionSummaries,
    addMessage, createConversation, startStreaming, setStreamingContent,
    appendStreamToken, finalizeStream, requestSoulDialog, setReplayContextPack,
  } = params
  const effectiveInitialLlm = resolveChatLlmConfigOrReportError({
    aiChatModel,
    llmConfig,
    providerConfigs,
    scene: "send",
    userText: text,
    rethrowOnError,
    createConversation,
    addMessage,
  })
  if (!effectiveInitialLlm) return
  if (novelMode && !hasUsableLlm(effectiveInitialLlm)) {
    addMessage("user", text)
    addMessage(
      "assistant",
      i18n.t("components.chat.chatPanel.noUsableLlm"),
    )
    return
  }
  const convId = useChatStore.getState().activeConversationId || createConversation()
  const capturedConvId = convId
  addMessage("user", text)
  startStreaming(capturedConvId)
  const sessionId = sharedStreamSessionGuardRef.current.start(capturedConvId)
  sharedActiveStreamSessionsRef.current[capturedConvId] = sessionId
  const controller = new AbortController()
  sharedAbortControllersRef.current[capturedConvId] = controller
  const isStillActive = () =>
    !controller.signal.aborted &&
    sharedAbortControllersRef.current[capturedConvId] === controller &&
    sharedActiveStreamSessionsRef.current[capturedConvId] === sessionId &&
    sharedStreamSessionGuardRef.current.isActive(capturedConvId, sessionId)
  const cleanupCancelled = () => {
    if (
      sharedAbortControllersRef.current[capturedConvId] === controller &&
      sharedActiveStreamSessionsRef.current[capturedConvId] === sessionId
    ) {
      sharedStreamSessionGuardRef.current.finish(capturedConvId, sessionId, () => {
        finalizeStream(i18n.t("chat.generationStopped"), [], capturedConvId)
        if (sharedActiveStreamSessionsRef.current[capturedConvId] === sessionId) {
          delete sharedActiveStreamSessionsRef.current[capturedConvId]
        }
      })
    }
    clearStreamRuntimeTrackers(sharedRuntimeRefs, capturedConvId, sessionId, controller)
  }

  try {
    const maybePrep = prepareSendExecution({
      text, project, novelMode, selectedFile, aiChatModel, llmConfig, providerConfigs,
      chatEditModeEnabled, planningChapterRef, isStillActive, cleanupCancelled,
    })
    const prep = maybePrep instanceof Promise ? await maybePrep : maybePrep
    if (!prep) return
    const { pp, effectiveTaskRoute, effectiveChatLlmConfig, shouldUseEditMode, goldenThreeChapter, dismantlingDirective } = prep
    if (shouldUseEditMode) {
      await runChatEditMode({
        text, capturedConvId, sessionId, pp, selectedFile, effectiveChatLlmConfig, controller,
        finalizeStream, appendStreamToken,
        abortControllersRef: sharedAbortControllersRef,
        activeStreamSessionsRef: sharedActiveStreamSessionsRef,
        streamSessionGuardRef: sharedStreamSessionGuardRef,
      })
      return
    }
    const deepChapterEnabledNow = sharedDeepChapterEnabledRef.current
    if (novelMode && project && deepChapterEnabledNow) {
      const interruptedResumeCheckpoint = await loadNovelSessionStatus(pp)
        .then((status) => resolveInterruptedSessionResumeCheckpoint(status, {
          conversationId: capturedConvId,
          userRequest: text,
        }))
        .catch((err) => {
          logger.warn("ChatPanel", "loadNovelSessionStatus failed before deep chapter send", {
            error: toErrorMessage(err),
          })
          return undefined
        })
      if (!isStillActive()) {
        cleanupCancelled()
        return
      }
      await runDeepChapterSend({
        text, capturedConvId, sessionId, pp, effectiveTaskRoute, effectiveChatLlmConfig,
        goldenThreeChapter, dismantlingDirective, novelConfig, planningPlan, setPlanningPlan,
        setStreamingContent, finalizeStream,
        abortControllersRef: sharedAbortControllersRef,
        activeStreamSessionsRef: sharedActiveStreamSessionsRef,
        streamSessionGuardRef: sharedStreamSessionGuardRef,
        novelManagedStopRef: sharedNovelManagedStopRef,
        interruptedResumeCheckpoint,
        autoResumedFromStatus: Boolean(interruptedResumeCheckpoint),
        resumeCheckpoint: interruptedResumeCheckpoint,
      })
      return
    }
    await runStandardChatStream({
      text, capturedConvId, sessionId, controller, runtimeRefs: sharedRuntimeRefs,
      project, novelMode, effectiveTaskRoute, goldenThreeChapter, dismantlingDirective,
      llmConfig, effectiveChatLlmConfig, maxHistoryMessages, sessionSummaries,
      requestSoulDialog, setReplayContextPack, appendStreamToken, finalizeStream,
      injectReminders: injectLangAndDeAiReminders, isStillActive, cleanupCancelled,
    })
  } catch (err) {
    console.error("[chat] send failed:", toErrorMessage(err))
    if (
      !controller.signal.aborted &&
      sharedAbortControllersRef.current[capturedConvId] === controller &&
      sharedActiveStreamSessionsRef.current[capturedConvId] === sessionId
    ) {
      sharedStreamSessionGuardRef.current.finish(capturedConvId, sessionId, () => {
        finalizeStream(i18n.t("components.chat.chatPanel.errorPrefix", { message: sanitizeStreamErrorMessage(err) }), undefined, capturedConvId)
        if (sharedActiveStreamSessionsRef.current[capturedConvId] === sessionId) {
          delete sharedActiveStreamSessionsRef.current[capturedConvId]
        }
      })
    }
    clearStreamRuntimeTrackers(sharedRuntimeRefs, capturedConvId, sessionId, controller)
    if (rethrowOnError) throw err
  }
}

async function runChatContinueUnfinishedFlow(params: {
  assistantMessage: DisplayMessage
  isStreaming: boolean
  aiChatModel: string
  llmConfig: WikiState["llmConfig"]
  providerConfigs: WikiState["providerConfigs"]
  project: WikiState["project"]
  createConversation: ChatState["createConversation"]
  addMessage: ChatState["addMessage"]
  startStreaming: ChatState["startStreaming"]
  setStreamingContent: ChatState["setStreamingContent"]
  finalizeStream: ChatState["finalizeStream"]
  setReplayContextPack: (pack: ReplayPack) => void
}): Promise<void> {
  const {
    assistantMessage, isStreaming, aiChatModel, llmConfig, providerConfigs, project,
    createConversation, addMessage, startStreaming, setStreamingContent, finalizeStream, setReplayContextPack,
  } = params
  const effectiveChatLlmConfig = resolveChatLlmConfigOrReportError({
    aiChatModel, llmConfig, providerConfigs, scene: "continueUnfinished", createConversation, addMessage,
  })
  if (!effectiveChatLlmConfig) return
  await runContinueUnfinished({
    assistantMessage, isStreaming, createConversation, addMessage, startStreaming,
    setStreamingContent, finalizeStream, project, setReplayContextPack, effectiveChatLlmConfig,
    streamSessionGuardRef: sharedStreamSessionGuardRef,
    activeStreamSessionsRef: sharedActiveStreamSessionsRef,
    abortControllersRef: sharedAbortControllersRef,
    novelManagedStopRef: sharedNovelManagedStopRef,
  })
}

async function runRegenerateLastTurn(
  removeLastAssistantMessage: () => void,
  executeSend: (text: string, rethrowOnError?: boolean) => Promise<void>,
): Promise<void> {
  const storeState = useChatStore.getState()
  if (storeState.streamingContents[storeState.activeConversationId ?? ""] !== undefined) return
  const lastUserMsg = [...storeState.getActiveMessages()].reverse().find((m) => m.role === "user")
  if (!lastUserMsg) return
  removeLastAssistantMessage()
  useChatStore.setState((s) => ({
    messages: s.messages.filter((m) => m.id !== lastUserMsg.id),
  }))
  try {
    await executeSend(lastUserMsg.content, true)
  } catch (err) {
    useChatStore.setState((s) =>
      s.messages.some((m) => m.id === lastUserMsg.id) ? {} : { messages: [...s.messages, lastUserMsg] },
    )
    logger.warn("ChatPanel", "regenerate failed; restored the removed user message", {
      error: toErrorMessage(err),
    })
  }
}

function useWriteToWikiAction(params: {
  project: WikiState["project"]
  llmConfig: WikiState["llmConfig"]
  t: TFunction
}) {
  const { project, llmConfig, t } = params
  const [writeWikiError, setWriteWikiError] = useState<string | null>(null)
  const [writeWikiOk, setWriteWikiOk] = useState(false)
  const handleWriteToWiki = useCallback(async () => {
    if (!project) return
    const pp = normalizePath(project.path)
    setWriteWikiError(null)
    setWriteWikiOk(false)
    try {
      await runWriteIngestToWiki({ pp, llmConfig })
      setWriteWikiOk(true)
    } catch (err) {
      setWriteWikiError(formatOperationError(t, err))
    }
  }, [project, llmConfig, t])
  return { writeWikiError, writeWikiOk, handleWriteToWiki }
}

interface ChatPanelFooterControlsProps {
  novelMode: boolean
  exemplarCount: number
  deepChapterEnabled: boolean
  planningOpen: boolean
  chatEditModeEnabled: boolean
  aiChatModel: string
  t: TFunction
  onOpenExemplarDialog: () => void
  onToggleDeepChapter: () => void
  onTogglePlanning: () => void
  onToggleChatEditMode: () => void
  onSelectModel: (model: string) => void
}

function ChatPanelFooterControls(props: ChatPanelFooterControlsProps) {
  const {
    novelMode, exemplarCount, deepChapterEnabled, planningOpen, chatEditModeEnabled,
    aiChatModel, t, onOpenExemplarDialog, onToggleDeepChapter, onTogglePlanning,
    onToggleChatEditMode, onSelectModel,
  } = props
  return (
    <TooltipProvider delay={200}>
      <div className="flex items-center justify-between gap-2 flex-nowrap overflow-x-auto">
        <div className="flex items-center gap-2 flex-nowrap">
          <ChatDockControls />
          {novelMode ? (
            <>
              <Tooltip>
                <TooltipTrigger
                  render={(
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="relative"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={onOpenExemplarDialog}
                      title={t("chat.markExemplar")}
                      aria-label={t("chat.markExemplar")}
                    />
                  )}
                >
                  <Bookmark className="h-4 w-4 shrink-0" aria-hidden="true" />
                  {exemplarCount > 0 ? (
                    <span className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-1 text-xs font-bold leading-none text-primary-foreground" aria-label={t("components.chat.chatPanel.markedExemplarsAria", { count: exemplarCount })}>{exemplarCount}</span>
                  ) : null}
                </TooltipTrigger>
                <TooltipContent side="top">{t("chat.markExemplarUserAnchor")}</TooltipContent>
              </Tooltip>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-pressed={deepChapterEnabled}
                className={getDeepChapterToggleButtonClass(deepChapterEnabled)}
                onClick={onToggleDeepChapter}
                title={
                  deepChapterEnabled
                    ? t("components.chat.chatPanel.deepChapterActiveTitle")
                    : t("components.chat.chatPanel.deepChapterInactiveTitle")
                }
                aria-label={deepChapterEnabled ? t("components.chat.chatPanel.disableDeepMode") : t("components.chat.chatPanel.enableDeepMode")}
              >
                <Brain className="h-4 w-4 shrink-0" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-pressed={planningOpen}
                className={getDeepChapterToggleButtonClass(planningOpen)}
                onClick={onTogglePlanning}
                title={planningOpen ? t("components.chat.chatPanel.closePlanningPanel") : t("components.chat.chatPanel.openPlanningPanel")}
                aria-label={planningOpen ? t("components.chat.chatPanel.closePlanningPanel") : t("components.chat.chatPanel.openPlanningPanel")}
              >
                <ClipboardList className="h-4 w-4 shrink-0" />
              </Button>
              <Tooltip>
                <TooltipTrigger
                  render={(
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-pressed={chatEditModeEnabled}
                      className={getDeepChapterToggleButtonClass(chatEditModeEnabled)}
                      onClick={onToggleChatEditMode}
                      title={t("chat.editChapter")}
                      aria-label={t("chat.editChapter")}
                    />
                  )}
                >
                  <FileEdit className="h-4 w-4 shrink-0" />
                </TooltipTrigger>
                <TooltipContent side="top" className="max-w-xs leading-5">
                  {t("chat.editChapterTooltip")}
                </TooltipContent>
              </Tooltip>
            </>
          ) : null}
        </div>
        <div className="flex items-center gap-2 flex-nowrap">
          <ChatModelSelector value={aiChatModel} onChange={onSelectModel} />
        </div>
      </div>
    </TooltipProvider>
  )
}

interface ChatPanelConfirmDialogsProps {
  pendingSoulDialog: { open: boolean; summary: string }
  closeSoulDialog: (accepted: boolean) => void
  pendingChapterOverwrite: { open: boolean; chapterNumber: number }
  closeChapterOverwriteDialog: (accepted: boolean) => void
  t: TFunction
}

function dismissDialogOnClose(close: (accepted: boolean) => void) {
  /* v8 ignore next -- Radix Dialog onOpenChange(false) dismiss callback */
  return (open: boolean) => { if (!open) close(false) }
}

function ChatPanelConfirmDialogs(props: ChatPanelConfirmDialogsProps) {
  const { pendingSoulDialog, closeSoulDialog, pendingChapterOverwrite, closeChapterOverwriteDialog, t } = props
  return (
    <>
      <Dialog open={pendingSoulDialog.open} onOpenChange={dismissDialogOnClose(closeSoulDialog)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("chat.soulInjectTitle")}</DialogTitle>
            <DialogDescription>
              {t("components.chat.chatPanel.soulInjectDescription")}
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-72 overflow-y-auto rounded-md border bg-muted/20 p-3 text-xs leading-6 text-muted-foreground whitespace-pre-wrap">
            {pendingSoulDialog.summary}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => closeSoulDialog(false)}>{t("chat.cancelThisGeneration")}</Button>
            <Button onClick={() => closeSoulDialog(true)}>{t("chat.continueGeneration")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={pendingChapterOverwrite.open} onOpenChange={dismissDialogOnClose(closeChapterOverwriteDialog)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("chat.overwriteConfirmTitle")}</DialogTitle>
            <DialogDescription>
              {t("chat.overwriteConfirmBody", { chapter: pendingChapterOverwrite.chapterNumber })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" data-testid="chapter-overwrite-cancel" onClick={() => closeChapterOverwriteDialog(false)}>
              {t("common.cancel")}
            </Button>
            <Button variant="destructive" data-testid="chapter-overwrite-accept" onClick={() => closeChapterOverwriteDialog(true)}>
              {t("chat.overwriteConfirmAction")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

type PlanningHookState = ReturnType<typeof useChatPlanning>
type ExemplarHookState = ReturnType<typeof useExemplarState>

interface ChatPanelInputAndDialogsProps {
  mode: ChatState["mode"]
  novelMode: boolean
  isStreaming: boolean
  deepChapterEnabled: boolean
  onToggleDeepChapter: () => void
  chatEditModeEnabled: boolean
  onToggleChatEditMode: () => void
  aiChatModel: string
  onSelectModel: (model: string) => void
  planning: PlanningHookState
  exemplar: ExemplarHookState
  onSend: (text: string) => Promise<void>
  onStop: () => void
  onForceStop: () => void
  pendingSoulDialog: ChatPanelConfirmDialogsProps["pendingSoulDialog"]
  closeSoulDialog: ChatPanelConfirmDialogsProps["closeSoulDialog"]
  pendingChapterOverwrite: ChatPanelConfirmDialogsProps["pendingChapterOverwrite"]
  closeChapterOverwriteDialog: ChatPanelConfirmDialogsProps["closeChapterOverwriteDialog"]
  t: TFunction
}

function ChatPanelInputAndDialogs(props: ChatPanelInputAndDialogsProps) {
  const {
    mode, novelMode, isStreaming, deepChapterEnabled, onToggleDeepChapter,
    chatEditModeEnabled, onToggleChatEditMode, aiChatModel, onSelectModel,
    planning, exemplar, onSend, onStop, onForceStop,
    pendingSoulDialog, closeSoulDialog, pendingChapterOverwrite, closeChapterOverwriteDialog, t,
  } = props
  const { planningOpen, setPlanningOpen, planningPlan, planningLoading, planningError, planningChapterRef, loadPlanning, openPlanning } = planning
  return (
    <>
      <div className="shrink-0 border-t bg-background">
        {planningOpen && (
          <div className="px-3 pt-2">
            <PlanningPanel
              plan={planningPlan} loading={planningLoading} error={planningError}
              onRefresh={() => void loadPlanning(planningChapterRef.current)}
              onStartWriting={() => setPlanningOpen(false)} onClose={() => setPlanningOpen(false)}
            />
          </div>
        )}
        {!exemplar.exemplarDialog.open && exemplar.exemplarFeedback ? (
          <div role="status" data-testid="exemplar-inline-feedback" className="px-3 pt-1.5 text-xs text-muted-foreground">
            {exemplar.exemplarFeedback}
          </div>
        ) : null}
        <ChatInput
          onSend={onSend} onStop={onStop} onForceStop={onForceStop}
          isStreaming={isStreaming} mentionEnabled={novelMode}
          footerControls={
            <ChatPanelFooterControls
              novelMode={novelMode} exemplarCount={exemplar.exemplarCount}
              deepChapterEnabled={deepChapterEnabled} planningOpen={planningOpen}
              chatEditModeEnabled={chatEditModeEnabled} aiChatModel={aiChatModel} t={t}
              onOpenExemplarDialog={exemplar.openExemplarDialogFromSelection}
              onToggleDeepChapter={onToggleDeepChapter}
              onTogglePlanning={() => (planningOpen ? setPlanningOpen(false) : openPlanning())}
              onToggleChatEditMode={onToggleChatEditMode}
              onSelectModel={onSelectModel}
            />
          }
          placeholder={
            mode === "ingest"
              ? t(novelMode ? "novel.chat.ingestPlaceholder" : "chat.ingestPlaceholder")
              : novelMode && deepChapterEnabled
                ? t("components.chat.chatPanel.deepChapterPlaceholder")
                : t(novelMode ? "novel.chat.typeAMessage" : "chat.typeAMessage")
          }
        />
      </div>
      <ChatPanelConfirmDialogs
        pendingSoulDialog={pendingSoulDialog} closeSoulDialog={closeSoulDialog}
        pendingChapterOverwrite={pendingChapterOverwrite} closeChapterOverwriteDialog={closeChapterOverwriteDialog} t={t}
      />
      <ExemplarMarkDialog
        dialog={exemplar.exemplarDialog} markType={exemplar.exemplarMarkType} note={exemplar.exemplarNote}
        count={exemplar.exemplarCount} feedback={exemplar.exemplarFeedback} list={exemplar.exemplarList}
        deleteConfirmId={exemplar.exemplarDeleteConfirmId} t={t}
        onClose={() => exemplar.setExemplarDialog({ open: false, text: "", chapterId: "" })}
        onMarkTypeChange={exemplar.setExemplarMarkType} onNoteChange={exemplar.setExemplarNote}
        onDeleteRequest={exemplar.setExemplarDeleteConfirmId} onDeleteCancel={() => exemplar.setExemplarDeleteConfirmId(null)}
        onDeleteConfirm={(id) => void exemplar.deleteExemplar(id)} onABScore={(s, v) => void exemplar.submitExemplarABScore(s, v)}
        onSubmit={() => void exemplar.submitExemplarMark()}
      />
    </>
  )
}

function useChatMessageRenderer(params: {
  activeMessages: DisplayMessage[]
  isStreaming: boolean
  novelMode: boolean
  projectPath: string | null
  handleRegenerate: () => void | Promise<void>
  handleSaveAsChapter: (content: string) => void | Promise<void>
  handleReviewDraft: (content: string) => void | Promise<void>
  handleAcceptAndContinueNextChapter: (content: string) => Promise<void>
  handleDiscardDraft: () => void | Promise<void>
  handleContinueNextChapter: () => void | Promise<void>
  handleContinueUnfinished: (assistantMessage: DisplayMessage) => Promise<void>
}) {
  const {
    activeMessages, isStreaming, novelMode, projectPath, handleRegenerate,
    handleSaveAsChapter, handleReviewDraft, handleAcceptAndContinueNextChapter,
    handleDiscardDraft, handleContinueNextChapter, handleContinueUnfinished,
  } = params
  const lastAssistantMessage = useMemo(() => {
    for (let i = activeMessages.length - 1; i >= 0; i -= 1) {
      if (activeMessages[i]?.role === "assistant") return activeMessages[i]!
    }
    return null
  }, [activeMessages])
  const lastAssistantMessageRef = useRef<DisplayMessage | null>(null)
  lastAssistantMessageRef.current = lastAssistantMessage

  const handleContinueLastUnfinished = useCallback(() => {
    const target = lastAssistantMessageRef.current
    if (target) void handleContinueUnfinished(target)
  }, [handleContinueUnfinished])

  return useCallback(
    (msg: DisplayMessage, isLastAssistant: boolean, messageSaveState: ChapterSaveState | null) => (
      <ChatMessage
        message={msg} isLastAssistant={isLastAssistant && !isStreaming}
        onRegenerate={isLastAssistant ? handleRegenerate : undefined}
        novelMode={novelMode} projectPath={projectPath}
        onSaveAsChapter={handleSaveAsChapter}
        onReviewDraft={isLastAssistant ? handleReviewDraft : undefined}
        onAcceptAndContinueNext={isLastAssistant ? handleAcceptAndContinueNextChapter : undefined}
        onDiscardDraft={isLastAssistant ? handleDiscardDraft : undefined}
        onContinueNextChapter={isLastAssistant ? handleContinueNextChapter : undefined}
        onContinueUnfinished={isLastAssistant ? handleContinueLastUnfinished : undefined}
        saveStatus={messageSaveState?.status} isSaving={messageSaveState?.pendingAction === "save"}
        isReviewing={messageSaveState?.pendingAction === "review"} isDiscarding={messageSaveState?.pendingAction === "discard"}
      />
    ),
    [
      isStreaming, handleRegenerate, novelMode, projectPath, handleSaveAsChapter,
      handleReviewDraft, handleAcceptAndContinueNextChapter, handleDiscardDraft,
      handleContinueNextChapter, handleContinueLastUnfinished,
    ],
  )
}

export function ChatPanel() {
  const { t } = useTranslation()
  useSourceFiles()
  const store = useChatPanelStoreBindings()
  const {
    activeConversationId, mode, addMessage, startStreaming, setStreamingContent,
    appendStreamToken, finalizeStream, createConversation, removeLastAssistantMessage,
    markLastAssistantDiscarded, maxHistoryMessages, activeMessages, isStreaming,
    project, novelMode, novelConfig, llmConfig, providerConfigs, aiChatModel, setAiChatModel,
    chatEditModeEnabled, setChatEditModeEnabled, selectedFile,
  } = store

  const { scrollContainerRef, bottomRef, showScrollToBottom, scrollToBottom, scrollIfPinned } = useChatAutoScroll({
    activeMessages, isStreaming, activeConversationId,
  })
  const sessionSummariesRef = useRef<Record<string, SessionContextSummary>>({})
  const {
    pendingSoulDialog, closeSoulDialog, requestSoulDialog,
    pendingChapterOverwrite, closeChapterOverwriteDialog, requestChapterOverwriteConfirm,
  } = useChatConfirmDialogs()
  const exemplar = useExemplarState({ project, selectedFile, formatError: (err) => formatOperationError(t, err) })
  const { deepChapterEnabled, setDeepChapterEnabled } = useDeepChapterToggleState()
  const { replayContextPack, setReplayContextPack } = useChatReplayContextPack(project?.path)
  const planning = useChatPlanning({ project })
  const { planningPlan, setPlanningPlan, planningChapterRef } = planning
  useNovelStatusSync(project?.path)

  const { chapterSaveState, executeSaveDraftAsChapter, handleSaveAsChapter, handleReviewDraft, handleDiscardDraft } = useChatDraftHandlers({
    activeConversationId, activeMessages, project, novelConfig, llmConfig,
    markLastAssistantDiscarded, requestChapterOverwriteConfirm, t,
  })
  const { writeWikiError, writeWikiOk, handleWriteToWiki } = useWriteToWikiAction({ project, llmConfig, t })

  const executeSend = useCallback(
    (text: string, rethrowOnError = false) => runChatSendFlow({
      text, rethrowOnError, project, novelMode, novelConfig, llmConfig, providerConfigs,
      aiChatModel, chatEditModeEnabled, selectedFile, maxHistoryMessages,
      planningChapterRef, planningPlan, setPlanningPlan, sessionSummaries: sessionSummariesRef.current,
      addMessage, createConversation, startStreaming, setStreamingContent,
      appendStreamToken, finalizeStream, requestSoulDialog, setReplayContextPack,
    }),
    [aiChatModel, llmConfig, providerConfigs, chatEditModeEnabled, addMessage, startStreaming, setStreamingContent, appendStreamToken, finalizeStream, createConversation, maxHistoryMessages, requestSoulDialog, setReplayContextPack, project, novelMode, novelConfig, selectedFile, planningChapterRef, planningPlan, setPlanningPlan],
  )
  const handleSend = useCallback(async (text: string) => { await executeSend(text, false) }, [executeSend])
  const handleStop = useCallback(() => stopConversationStream(sharedRuntimeRefs, finalizeStream), [finalizeStream])
  const handleForceStop = useCallback(() => forceStopConversationStream(sharedRuntimeRefs, finalizeStream), [finalizeStream])
  const handleRegenerate = useCallback(() => runRegenerateLastTurn(removeLastAssistantMessage, executeSend), [removeLastAssistantMessage, executeSend])

  const handleContinueNextChapter = useCallback(() => {
    if (isStreaming) return
    const target = resolveChapterLengthSpec(useWikiStore.getState().novelConfig?.chapterTargetChars).targetChars
    createConversation()
    void handleSend(t("components.chat.chatPanel.continueNextChapterPrompt", {
      target,
      minSuggested: target - 200,
      maxSuggested: target + 300,
      minComplete: target - 400,
    }))
  }, [createConversation, handleSend, isStreaming, t])

  const handleContinueUnfinished = useCallback(async (assistantMessage: DisplayMessage) => {
    await runChatContinueUnfinishedFlow({
      assistantMessage, isStreaming, aiChatModel, llmConfig, providerConfigs, project,
      createConversation, addMessage, startStreaming, setStreamingContent, finalizeStream, setReplayContextPack,
    })
  }, [isStreaming, createConversation, addMessage, startStreaming, setStreamingContent, llmConfig, aiChatModel, providerConfigs, finalizeStream, project, setReplayContextPack])

  const handleAcceptAndContinueNextChapter = useCallback(async (content: string) => {
    const res = await executeSaveDraftAsChapter(content)
    if (!res || !res.success) return
    const target = resolveChapterLengthSpec(useWikiStore.getState().novelConfig?.chapterTargetChars).targetChars
    createConversation()
    void handleSend(t("components.chat.chatPanel.acceptAndContinuePrompt", {
      chapter: res.chapterNumber + 1,
      target,
    }))
  }, [createConversation, executeSaveDraftAsChapter, handleSend, t])

  const renderMessageItem = useChatMessageRenderer({
    activeMessages, isStreaming, novelMode, projectPath: project?.path ?? null,
    handleRegenerate, handleSaveAsChapter, handleReviewDraft, handleAcceptAndContinueNextChapter,
    handleDiscardDraft, handleContinueNextChapter, handleContinueUnfinished,
  })
  const handleToggleDeepChapter = useCallback(() => setDeepChapterEnabled(!deepChapterEnabled), [deepChapterEnabled, setDeepChapterEnabled])
  const handleToggleChatEditMode = useCallback(() => setChatEditModeEnabled(!chatEditModeEnabled), [chatEditModeEnabled, setChatEditModeEnabled])
  const handleSelectModel = useCallback((model: string) => { setAiChatModel(model); void saveAiChatModel(model) }, [setAiChatModel])

  const showWriteButton = mode === "ingest" && !isStreaming && activeMessages.some((m) => m.role === "assistant")
  const abortConversationStream = useCallback((convId: string) => {
    const activeSessionId = sharedActiveStreamSessionsRef.current[convId]
    if (activeSessionId !== undefined) {
      sharedStreamSessionGuardRef.current.stop(convId, activeSessionId, () => {})
      delete sharedActiveStreamSessionsRef.current[convId]
    }
    delete sharedNovelManagedStopRef.current[convId]
    const controller = sharedAbortControllersRef.current[convId]
    delete sharedAbortControllersRef.current[convId]
    delete sessionSummariesRef.current[convId]
    controller?.abort()
  }, [])

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background">
      <ConversationTabs onAbortStream={abortConversationStream} />
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <ChatPanelMessageList
          activeConversationId={activeConversationId} activeMessages={activeMessages}
          isStreaming={isStreaming} onStreamingContentUpdate={scrollIfPinned} novelMode={novelMode}
          chapterSaveState={chapterSaveState} scrollContainerRef={scrollContainerRef} bottomRef={bottomRef}
          showScrollToBottom={showScrollToBottom} showWriteButton={showWriteButton}
          writeWikiError={writeWikiError} writeWikiOk={writeWikiOk} t={t}
          onSuggest={handleSend} onScrollToBottom={scrollToBottom} onWriteToWiki={handleWriteToWiki}
          replaySlot={novelMode && replayContextPack && (
            <details className="mx-3 mb-2 shrink-0 overflow-hidden rounded-lg border bg-background text-sm" data-testid="context-pack-replay-collapsible">
              <summary className="cursor-pointer select-none list-none px-3 py-2 text-xs font-medium text-muted-foreground hover:bg-muted/40">
                <span className="flex items-center gap-2">
                  {t("components.chat.chatPanel.contextPackReplaySummary")}
                  <span className="shrink-0 rounded bg-muted/60 px-1.5 py-0.5">{t("chat.expandHint")}</span>
                </span>
              </summary>
              <div className="px-3 pb-3"><ContextPackReplayPanel pack={replayContextPack} /></div>
            </details>
          )}
          renderMessageItem={renderMessageItem}
        />
        <ChatPanelInputAndDialogs
          mode={mode} novelMode={novelMode} isStreaming={isStreaming}
          deepChapterEnabled={deepChapterEnabled} onToggleDeepChapter={handleToggleDeepChapter}
          chatEditModeEnabled={chatEditModeEnabled} onToggleChatEditMode={handleToggleChatEditMode}
          aiChatModel={aiChatModel} onSelectModel={handleSelectModel}
          planning={planning} exemplar={exemplar}
          onSend={handleSend} onStop={handleStop} onForceStop={handleForceStop}
          pendingSoulDialog={pendingSoulDialog} closeSoulDialog={closeSoulDialog}
          pendingChapterOverwrite={pendingChapterOverwrite} closeChapterOverwriteDialog={closeChapterOverwriteDialog} t={t}
        />
      </div>
    </div>
  )
}
