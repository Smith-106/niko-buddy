// SPDX-License-Identifier: GPL-3.0-only
import { buildGoldenThreeChapterDirective, detectGoldenThreeChapterRequest } from "@/lib/novel/canon"
import { blockDeepChapterSession, completeDeepChapterSession, createNovelSessionId, loadNovelSessionStatus, novelSessionStatusPath, pauseDeepChapterSession, persistDeepChapterCheckpoint, startDeepChapterSession } from "@/lib/novel/control-plane"
import { buildQmQuaiSystemPrompt } from "@/lib/novel/de-ai"
import { buildStageJournalRuntime, buildTaskDirective, loadWorkflowConfig, resolveEffectiveWorkflowNovelConfig, routeTask } from "@/lib/novel/pipeline"
import { resolveNovelModel } from "@/lib/novel/tools"
import {
  appendContinueUnfinishedDeepChapterContext,
  buildContinueUnfinishedDeepChapterPrompt,
  buildInterruptedResumeContextPayload,
  extractContinueUnfinishedDeepChapterContext,
  stripContinueUnfinishedDeepChapterContext,
} from "@/lib/chat/resume"
import { createDeepThinkingStreamRenderer } from "@/lib/deep-thinking-stream"
import { streamChat, streamChatWithFailover } from "@/lib/llm-client"
import { buildPromptCacheKey } from "@/lib/prompt-cache-key"
import {
  buildContinueUnfinishedStablePrefix,
  composeStableSystemBlocks,
} from "@/lib/stable-prefix"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import i18n from "@/i18n"
import { resolveUserVisibleReasoning } from "@/lib/user-visible-reasoning"
import { useChatStore, type DisplayMessage, type MessageReference } from "@/stores/chat-store"
import { useWikiStore, type LlmConfig } from "@/stores/wiki-store"
import type { WikiProject } from "@/types/wiki"
import {
  appendContextUsageMarker,
  appendHiddenNovelSessionDebug,
  appendManagedDeepChapterDraftMarker,
} from "./chat-message-markers"
import type { ContextPackReplayPanel } from "@/components/novel/context-pack-replay-panel"
import { findPreviousUserRequest, loadEnabledDismantlingDirective } from "./chat-panel-widgets"
import type { StreamSessionGuard } from "./stream-session"

export interface ChatContinueUnfinishedContext {
  /** 被点击「继续未完成」的助手消息（提供 conversationId 与隐藏恢复上下文）。 */
  assistantMessage: DisplayMessage
  /** 全局流式状态（同 useCallback 依赖数组里的 isStreaming）。 */
  isStreaming: boolean
  /** chat store 动作（逐字沿用原 useCallback 闭包里的引用）。 */
  createConversation: () => string
  addMessage: (role: DisplayMessage["role"], content: string) => void
  startStreaming: (conversationId: string) => void
  setStreamingContent: (content: string, conversationId: string) => void
  finalizeStream: (content: string, references?: MessageReference[] | undefined, targetConvId?: string) => void
  /** 当前项目（无项目时走非项目续写路径）。 */
  project: WikiProject | null
  /** ContextPack 回放面板的写入点（Wave C6）。 */
  setReplayContextPack: (pack: React.ComponentProps<typeof ContextPackReplayPanel>["pack"]) => void
  /** 生效 LLM 配置（已由调用方用 resolveEffectiveChatLlmConfig 解析）。 */
  effectiveChatLlmConfig: LlmConfig
  /** 流运行时 ref（module 级 shared ref 由调用方传入）。 */
  streamSessionGuardRef: { current: StreamSessionGuard }
  activeStreamSessionsRef: { current: Record<string, number> }
  abortControllersRef: { current: Record<string, AbortController> }
  novelManagedStopRef: { current: Record<string, boolean> }
}

/**
 * 「继续未完成」分支（chat-panel 拆分 T7）。
 *
 * 逐字保留自 handleContinueUnfinished 的整个函数体（含 catch / finally）：
 * - accumulated / latestCheckpoint / novelSessionId / continueSessionDebug 等可变局部量
 *   仍留在本函数内 —— 它们被 onThinking / onCheckpoint 等回调闭包改写、又被 catch 读取，
 *   外提会变成逻辑改写。
 * - 动态 import（deep-chapter-generation / consensus-writing / residual-campaign /
 *   context-engine）保持动态（lint boundaries 禁止静态深引用 @/lib/novel/*）。
 * - 所有 store 读（useChatStore.getState / useWikiStore.getState）、错误文案、marker 注入、
 *   ref 清理顺序逐字不变。
 */
async function runContinueUnfinishedStream(opts: {
  writingConfig: LlmConfig
  continuationSystemContent: Parameters<typeof streamChat>[1][number]["content"]
  prompt: string
  convId: string
  sessionId: number
  signal: AbortSignal
  projectId?: string
  projectPath?: string
  deepStream: ReturnType<typeof createDeepThinkingStreamRenderer>
  streamSessionGuardRef: { current: StreamSessionGuard }
  setStreamingContent: (content: string, conversationId: string) => void
  onAccumulated: (content: string) => void
  onStreamedBody: () => void
}): Promise<Error | null> {
  const {
    writingConfig,
    continuationSystemContent,
    prompt,
    convId,
    sessionId,
    signal,
    projectId,
    projectPath,
    deepStream,
    streamSessionGuardRef,
    setStreamingContent,
    onAccumulated,
    onStreamedBody,
  } = opts
  let streamError: Error | null = null
  let resumeThinking = ""
  const invokeContinueStream =
    writingConfig.claudeCliFailoverEnabled === true && typeof streamChatWithFailover === "function"
      ? streamChatWithFailover
      : streamChat
  await invokeContinueStream(
    writingConfig,
    [
      {
        role: "system",
        content: continuationSystemContent,
      },
      { role: "user", content: prompt },
    ],
    {
      onToken: (token) => {
        if (!streamSessionGuardRef.current.isActive(convId, sessionId)) return
        if (token.trim()) onStreamedBody()
        const nextAccumulated = deepStream.appendFinal(token)
        onAccumulated(nextAccumulated)
        setStreamingContent(nextAccumulated, convId)
      },
      onReasoningToken: (token) => {
        if (!streamSessionGuardRef.current.isActive(convId, sessionId)) return
        resumeThinking += token
        const nextAccumulated = deepStream.updateThinking(
          `${i18n.t("components.chat.continueUnfinished.thinkingIntro")}\n\n${resumeThinking}`,
        )
        onAccumulated(nextAccumulated)
        setStreamingContent(nextAccumulated, convId)
      },
      onDone: () => {},
      onError: (err) => {
        streamError = err
      },
      onStatus: (msg) => {
        if (!streamSessionGuardRef.current.isActive(convId, sessionId)) return
        logger.info("ContinueUnfinished", msg)
        const nextAccumulated = deepStream.updateThinking(
          `${i18n.t("components.chat.continueUnfinished.heading")}\n${msg}\n\n${resumeThinking}`,
        )
        onAccumulated(nextAccumulated)
        setStreamingContent(nextAccumulated, convId)
      },
    },
    signal,
    {
      reasoning: resolveUserVisibleReasoning(writingConfig.reasoning),
      promptCacheKey: buildPromptCacheKey({
        projectId,
        projectPath,
        scope: "chat_continue",
        conversationId: convId,
      }),
    },
  )
  return streamError
}

interface ContinueUnfinishedMutableState {
  accumulated: string
  hasStreamedBody: boolean
  latestCheckpoint: ReturnType<typeof extractContinueUnfinishedDeepChapterContext> extends infer R
    ? R extends { checkpoint?: infer C } ? C : undefined
    : undefined
  novelSessionId: string | undefined
  continueSessionDebug: Record<string, unknown> | null
}

async function runCheckpointDeepChapterResume(opts: {
  pp: string
  convId: string
  sessionId: number
  originalRequest: string
  resumeCheckpoint: NonNullable<ContinueUnfinishedMutableState["latestCheckpoint"]>
  novelConfig: ReturnType<typeof useWikiStore.getState>["novelConfig"]
  effectiveChatLlmConfig: LlmConfig
  deepStream: ReturnType<typeof createDeepThinkingStreamRenderer>
  controller: AbortController
  state: ContinueUnfinishedMutableState
  ctx: Pick<
    ChatContinueUnfinishedContext,
    | "setStreamingContent"
    | "finalizeStream"
    | "streamSessionGuardRef"
    | "activeStreamSessionsRef"
    | "abortControllersRef"
    | "novelManagedStopRef"
  >
}): Promise<void> {
  const { pp, convId, sessionId, originalRequest, resumeCheckpoint, novelConfig, effectiveChatLlmConfig, deepStream, controller, state, ctx } = opts
  const sessionDebug: Record<string, unknown> = {
    flow: "continue-unfinished-deep-chapter",
    projectPath: pp,
    statusPath: novelSessionStatusPath(pp),
    conversationId: convId,
    chapterNumber: resumeCheckpoint.chapterNumber ?? null,
    originalRequest,
  }
  state.continueSessionDebug = sessionDebug
  ctx.novelManagedStopRef.current[convId] = true
  const resumeRoute = routeTask(originalRequest)
  const goldenResume = detectGoldenThreeChapterRequest(originalRequest, resumeRoute?.chapterNumber)
  const [dismantlingDirective, workflowConfig] = await Promise.all([
    loadEnabledDismantlingDirective(pp).catch((err) => { logger.warn("ChatPanelContinueUnfinished", "loadEnabledDismantlingDirective failed", { error: toErrorMessage(err) }); return "" }),
    loadWorkflowConfig(pp).catch((err) => { logger.warn("ChatPanelContinueUnfinished", "loadWorkflowConfig failed", { error: toErrorMessage(err) }); return null }),
  ])
  const effectiveNovelConfig = resolveEffectiveWorkflowNovelConfig(novelConfig, workflowConfig)
  const { runDeepChapterGeneration } = await import("@/lib/novel/chapter")
  const consensusActiveResume =
    effectiveNovelConfig.consensusEnabled && effectiveNovelConfig.consensusWritingModels.some((m) => m.trim())
  const runGenerationResume = consensusActiveResume
    ? (await import("@/lib/novel/pipeline")).runDeepChapterGenerationConsensus
    : runDeepChapterGeneration
  const sessionState = await startDeepChapterSession({
    projectPath: pp,
    conversationId: convId,
    userRequest: originalRequest,
    chapterNumber: resumeRoute?.chapterNumber,
    resumeCheckpoint,
  })
  state.novelSessionId = sessionState.session_id
  sessionDebug.start = {
    sessionId: sessionState.session_id,
    status: sessionState.status,
    activeStepIndex: sessionState.active_step_index,
    updatedAt: sessionState.updated_at,
  }

  const { resolveResidualCampaignFields } = await import("@/lib/novel/pipeline")
  const residualCampaignFields = resolveResidualCampaignFields({
    enabled: !!effectiveNovelConfig.residualCampaignEnabled,
    chapterNumber: resumeRoute?.chapterNumber,
    config: effectiveNovelConfig,
  })
  const stageJournalRuntimeResume = buildStageJournalRuntime(pp, effectiveNovelConfig.stageJournalEnabled, effectiveNovelConfig.journalTtlMs)
  const generationResult = await runGenerationResume(
    {
      projectPath: pp,
      userRequest: originalRequest,
      chapterNumber: resumeRoute?.chapterNumber,
      goldenThreeChapter: goldenResume?.enabled ? goldenResume : undefined,
      dismantlingStructureDirective: dismantlingDirective,
      llmConfig: effectiveChatLlmConfig,
      novelConfig: effectiveNovelConfig,
      genre: effectiveNovelConfig.genre,
      resumeCheckpoint,
      ...(stageJournalRuntimeResume ? { stageJournal: stageJournalRuntimeResume } : {}),
      ...(residualCampaignFields
        ? {
            residualOverallMedian: residualCampaignFields.residualOverallMedian,
            residualRewriteMode: residualCampaignFields.residualRewriteMode,
            residualLengthPreserving: residualCampaignFields.residualLengthPreserving,
            chapterStructurePlan: residualCampaignFields.chapterStructurePlan,
          }
        : {}),
    },
    {
      onThinking: (content) => {
        if (!ctx.streamSessionGuardRef.current.isActive(convId, sessionId)) return
        state.accumulated = deepStream.updateThinking(content)
        ctx.setStreamingContent(state.accumulated, convId)
      },
      onFinalContent: (content) => {
        if (!ctx.streamSessionGuardRef.current.isActive(convId, sessionId)) return
        state.hasStreamedBody ||= Boolean(content.trim())
        state.accumulated = deepStream.appendFinal(content)
        ctx.setStreamingContent(state.accumulated, convId)
      },
      onCheckpoint: async (checkpoint) => {
        state.latestCheckpoint = checkpoint
        sessionDebug.lastCheckpointStage = checkpoint.stage
        try {
          const checkpointState = await persistDeepChapterCheckpoint({
            projectPath: pp,
            conversationId: convId,
            userRequest: originalRequest,
            chapterNumber: resumeRoute?.chapterNumber,
            sessionId: state.novelSessionId!,
            checkpoint,
          })
          sessionDebug.checkpointWrite = {
            status: checkpointState.status,
            activeStepIndex: checkpointState.active_step_index,
            draftStatus: checkpointState.draft.draft_status,
            updatedAt: checkpointState.updated_at,
          }
        } catch (error) {
          const checkpointPersistError = toErrorMessage(error)
          sessionDebug.checkpointWrite = { error: checkpointPersistError }
          throw new Error(`CHECKPOINT_PERSIST_FAILED: ${checkpointPersistError}`)
        }
      },
    },
    undefined,
    controller.signal,
  )
  await finalizeCheckpointResumeSession({
    pp, convId, sessionId, originalRequest, chapterNumber: resumeRoute?.chapterNumber,
    generationResult, sessionDebug, deepStream, state, ctx,
  })
}

async function finalizeCheckpointResumeSession(opts: {
  pp: string
  convId: string
  sessionId: number
  originalRequest: string
  chapterNumber: number | undefined
  generationResult: Awaited<ReturnType<(typeof import("@/lib/novel/chapter"))["runDeepChapterGeneration"]>>
  sessionDebug: Record<string, unknown>
  deepStream: ReturnType<typeof createDeepThinkingStreamRenderer>
  state: ContinueUnfinishedMutableState
  ctx: Pick<
    ChatContinueUnfinishedContext,
    "finalizeStream" | "streamSessionGuardRef" | "activeStreamSessionsRef" | "abortControllersRef"
  >
}): Promise<void> {
  const { pp, convId, sessionId, originalRequest, chapterNumber, generationResult, sessionDebug, deepStream, state, ctx } = opts
  const hasFinalContent = Boolean(generationResult.finalContent.trim())
  const baseParams = {
    projectPath: pp,
    conversationId: convId,
    userRequest: originalRequest,
    chapterNumber,
    sessionId: state.novelSessionId!,
    checkpoint: state.latestCheckpoint,
    ...(generationResult.llmCacheTelemetry ? { llmCacheTelemetry: generationResult.llmCacheTelemetry } : {}),
  }
  const finalState = generationResult.manualReviewRequired
    ? await blockDeepChapterSession({ ...baseParams, errorMessage: `MANUAL_REVIEW_REQUIRED: retry_count=${generationResult.retryCount}` })
    : generationResult.partial || !hasFinalContent
      ? await pauseDeepChapterSession({
          ...baseParams,
          errorMessage: hasFinalContent
            ? i18n.t("components.chat.continueUnfinished.partialBodySaved")
            : i18n.t("components.chat.continueUnfinished.noSavableBody"),
        })
      : await completeDeepChapterSession({
          ...baseParams,
          finalContent: generationResult.finalContent,
          reviewResults: generationResult.reviewResults,
          decisionGates: generationResult.decisionGates,
          finalConsistencyReviewed: generationResult.finalConsistencyReviewed,
          ...(generationResult.dimensionResults ? { dimensionResults: generationResult.dimensionResults } : {}),
          ...(generationResult.l9LiftReport ? { l9LiftReport: generationResult.l9LiftReport } : {}),
          contextUsage: generationResult.contextUsage,
        })
  sessionDebug.finalWrite = {
    status: finalState.status,
    activeStepIndex: finalState.active_step_index,
    draftStatus: finalState.draft.draft_status,
    updatedAt: finalState.updated_at,
  }
  if (!ctx.streamSessionGuardRef.current.isActive(convId, sessionId)) return
  ctx.streamSessionGuardRef.current.finish(convId, sessionId, () => {
    const finalizedContent = hasFinalContent
      ? deepStream.replaceFinal(generationResult.finalContent)
      : (state.hasStreamedBody && state.accumulated) || i18n.t("components.chat.continueUnfinished.emptyModelResponse")
    ctx.finalizeStream(
      appendManagedDeepChapterDraftMarker(finalizedContent, {
        conversationId: convId,
        sessionId: state.novelSessionId,
        draftStatus: generationResult.manualReviewRequired || generationResult.partial || !hasFinalContent ? "pending" : "ready",
      }),
      [],
      convId,
    )
    delete ctx.activeStreamSessionsRef.current[convId]
    delete ctx.abortControllersRef.current[convId]
  })
}

async function buildFallbackContinuationPromptBlocks(opts: {
  project: WikiProject | null
  originalRequest: string | undefined
  novelConfig: ReturnType<typeof useWikiStore.getState>["novelConfig"]
  setReplayContextPack: ChatContinueUnfinishedContext["setReplayContextPack"]
}): Promise<{
  continuationSystemContent: Parameters<typeof streamChat>[1][number]["content"]
  continueContextUsage: import("@/lib/context-usage").ContextUsage | undefined
}> {
  let continueStablePrefix = buildContinueUnfinishedStablePrefix({ skillPrompt: "" })
  let continueDynamicParts: string[] = []
  let continueContextUsage: import("@/lib/context-usage").ContextUsage | undefined
  if (opts.project && opts.originalRequest?.trim()) {
    try {
      const pp = normalizePath(opts.project.path)
      const resumeRoute = routeTask(opts.originalRequest)
      const goldenResume = detectGoldenThreeChapterRequest(opts.originalRequest, resumeRoute?.chapterNumber)
      const taskDirective = resumeRoute ? buildTaskDirective(resumeRoute) : ""
      const goldenDirective = buildGoldenThreeChapterDirective(goldenResume)
      const { buildContextPack, contextPackToPrompt } = await import("@/lib/novel/context")
      const contextPack = await buildContextPack(pp, opts.originalRequest, resumeRoute?.chapterNumber).catch((err) => {
        logger.warn("ChatPanelContinueUnfinished", "buildContextPack failed, degrading to empty pack", { error: toErrorMessage(err) })
        return {
          task: opts.originalRequest!,
          chapterGoal: "", outline: "", recentSummaries: [], previousChapterEnding: "",
          characterStates: "", soulDoc: "", characterAuras: "", cognitionStates: "",
          foreshadowingStates: "", timeline: "", relatedSettings: "", canonRules: "",
          writingStyle: "", searchResults: "", graphSearchResults: "", mustDo: "",
          mustAvoid: "", nextChapterAdvice: "", revisionDirectives: "", contextUsage: undefined,
        }
      })
      opts.setReplayContextPack(contextPack)
      const budget = opts.novelConfig.contextTokenBudget > 0 ? opts.novelConfig.contextTokenBudget : undefined
      const dismantlingDirective = await loadEnabledDismantlingDirective(pp).catch((err) => {
        logger.warn("ChatPanelContinueUnfinished", "loadEnabledDismantlingDirective fallback path failed", { error: toErrorMessage(err) })
        return ""
      })
      continueContextUsage = contextPack.contextUsage
      continueDynamicParts = [
        taskDirective,
        goldenDirective,
        "",
        i18n.t("components.chat.continueUnfinished.originalContextPackHeading"),
        contextPackToPrompt(contextPack, budget, {
          layeredRecall: "default",
          sectionCharBudget: 4000,
          hardInjectEnabled: opts.novelConfig.hardInjectEnabled,
          temporalFactsEnabled: opts.novelConfig.temporalFactsEnabled,
        }),
        dismantlingDirective,
      ]
      continueStablePrefix = buildContinueUnfinishedStablePrefix({ skillPrompt: buildQmQuaiSystemPrompt() })
    } catch (err) {
      console.warn(i18n.t("components.chat.continueUnfinished.buildContextPackWarn"), err)
    }
  }
  return {
    continuationSystemContent: composeStableSystemBlocks(continueStablePrefix, continueDynamicParts),
    continueContextUsage,
  }
}

async function handleContinueUnfinishedCatch(opts: {
  err: unknown
  project: WikiProject | null
  convId: string
  sessionId: number
  originalRequest: string | undefined
  rootResumeContext: string
  controller: AbortController
  state: ContinueUnfinishedMutableState
  ctx: Pick<
    ChatContinueUnfinishedContext,
    "finalizeStream" | "streamSessionGuardRef" | "activeStreamSessionsRef" | "abortControllersRef"
  >
}): Promise<void> {
  const { err, project, convId, sessionId, originalRequest, rootResumeContext, controller, state, ctx } = opts
  const message = toErrorMessage(err)
  let pausePersistError: string | null = null
  /* v8 ignore next -- UI orchestration guard: project and request required to persist session */
  if (project && originalRequest?.trim()) {
    if (!state.novelSessionId) {
      state.novelSessionId = createNovelSessionId()
      if (state.continueSessionDebug) {
        state.continueSessionDebug.syntheticSessionId = state.novelSessionId
      }
    }
  }
  /* v8 ignore next -- UI orchestration guard: pause persistence requires active sessionId */
  if (project && originalRequest?.trim() && state.novelSessionId) {
    try {
      const stoppedShort = i18n.t("components.chat.continueUnfinished.stoppedShort")
      const pausedState = await pauseDeepChapterSession({
        projectPath: normalizePath(project.path),
        conversationId: convId,
        userRequest: originalRequest,
        chapterNumber: routeTask(originalRequest)?.chapterNumber,
        sessionId: state.novelSessionId,
        checkpoint: state.latestCheckpoint,
        errorMessage: controller.signal.aborted || /^已停止生成$/.test(message) || message === stoppedShort ? stoppedShort : message,
      })
      if (state.continueSessionDebug) {
        state.continueSessionDebug.pauseWrite = {
          status: pausedState.status,
          activeStepIndex: pausedState.active_step_index,
          draftStatus: pausedState.draft.draft_status,
          updatedAt: pausedState.updated_at,
          lastError: pausedState.current_task.last_error ?? null,
        }
      }
    } catch (persistError) {
      pausePersistError = toErrorMessage(persistError)
      /* v8 ignore next -- debug telemetry attachment when continueSessionDebug hook is active */
      if (state.continueSessionDebug) {
        state.continueSessionDebug.pauseWrite = { error: pausePersistError }
      }
      console.warn(i18n.t("components.chat.continueUnfinished.pausePersistWarn"), persistError)
    }
  }
  ctx.streamSessionGuardRef.current.finish(convId, sessionId, () => {
    const persistenceDetails = pausePersistError
      ? `\n\n${i18n.t("components.chat.continueUnfinished.pausePersistError", { error: pausePersistError })}`
      : ""
    const visibleFailure = `${state.accumulated ? `${state.accumulated}\n\n` : ""}${i18n.t("components.chat.continueUnfinished.failedError", { message })}${persistenceDetails}`
    const inheritedResumeContext = [
      rootResumeContext,
      "",
      i18n.t("components.chat.continueUnfinished.lastFailedOutputHeading"),
      stripContinueUnfinishedDeepChapterContext(visibleFailure),
    ].join("\n")
    const continueFailureContent = appendContinueUnfinishedDeepChapterContext(visibleFailure, {
      originalRequest,
      resumeContext: inheritedResumeContext,
      rootResumeContext,
      checkpoint: state.latestCheckpoint,
    })
    ctx.finalizeStream(
      state.continueSessionDebug
        ? appendHiddenNovelSessionDebug(continueFailureContent, {
            ...state.continueSessionDebug,
            errorMessage: message,
            abortRequested: controller.signal.aborted,
          })
        : continueFailureContent,
      undefined,
      convId,
    )
    delete ctx.activeStreamSessionsRef.current[convId]
    delete ctx.abortControllersRef.current[convId]
  })
}

export async function runContinueUnfinished(ctx: ChatContinueUnfinishedContext): Promise<void> {
  const {
    assistantMessage, isStreaming, createConversation, addMessage, startStreaming,
    setStreamingContent, finalizeStream, project, setReplayContextPack, effectiveChatLlmConfig,
    streamSessionGuardRef, activeStreamSessionsRef, abortControllersRef, novelManagedStopRef,
  } = ctx
  if (isStreaming) return

  const storeState = useChatStore.getState()
  let convId = assistantMessage.conversationId?.trim()
  if (!convId) convId = storeState.activeConversationId ?? createConversation()
  if (storeState.activeConversationId !== convId) storeState.setActiveConversation(convId)

  const active = useChatStore.getState().messages.filter((message) => message.conversationId === convId)
  const persistedResume = extractContinueUnfinishedDeepChapterContext(assistantMessage.content)
  const visibleAssistantContent = stripContinueUnfinishedDeepChapterContext(assistantMessage.content)
  const statusResume = project
    ? await loadNovelSessionStatus(normalizePath(project.path)).catch((err) => { logger.warn("ChatPanelContinueUnfinished", "loadNovelSessionStatus failed", { error: toErrorMessage(err) }); return null })
    : null
  const statusResumePayload = buildInterruptedResumeContextPayload(statusResume, convId)
  const statusResumeCheckpoint = statusResumePayload?.checkpoint
  const resumeCheckpoint = statusResumeCheckpoint ?? persistedResume?.checkpoint
  const originalRequest =
    statusResumePayload?.originalRequest ||
    persistedResume?.originalRequest ||
    (statusResume?.current_task.conversation_id === convId ? statusResume.current_task.user_request : undefined) ||
    findPreviousUserRequest(active, assistantMessage.id)
  const resumeContext = statusResumePayload?.resumeContext || persistedResume?.resumeContext || visibleAssistantContent
  const rootResumeContext = statusResumePayload?.rootResumeContext || persistedResume?.rootResumeContext || resumeContext
  const prompt = buildContinueUnfinishedDeepChapterPrompt({
    originalRequest,
    persistedOriginalRequest: statusResumePayload?.originalRequest ?? persistedResume?.originalRequest,
    failedAssistantContent: visibleAssistantContent,
    resumeContext,
    rootResumeContext,
  })

  addMessage("user", i18n.t("chat.continueUnfinished"))
  startStreaming(convId)

  const sessionId = streamSessionGuardRef.current.start(convId)
  activeStreamSessionsRef.current[convId] = sessionId
  const controller = new AbortController()
  abortControllersRef.current[convId] = controller

  const deepStream = createDeepThinkingStreamRenderer()
  const state: ContinueUnfinishedMutableState = {
    accumulated: deepStream.updateThinking(i18n.t("components.chat.continueUnfinished.thinkingIntro")),
    hasStreamedBody: false,
    latestCheckpoint: resumeCheckpoint,
    novelSessionId: undefined,
    continueSessionDebug: null,
  }
  setStreamingContent(state.accumulated, convId)

  try {
    const novelConfig = useWikiStore.getState().novelConfig
    const writingConfig = resolveNovelModel(effectiveChatLlmConfig, novelConfig, "writing")

    if (project && originalRequest?.trim() && resumeCheckpoint) {
      await runCheckpointDeepChapterResume({
        pp: normalizePath(project.path), convId, sessionId, originalRequest, resumeCheckpoint,
        novelConfig, effectiveChatLlmConfig, deepStream, controller, state, ctx,
      })
      return
    }

    const { continuationSystemContent, continueContextUsage } = await buildFallbackContinuationPromptBlocks({
      project, originalRequest, novelConfig, setReplayContextPack,
    })
    const streamError = await runContinueUnfinishedStream({
      writingConfig, continuationSystemContent, prompt, convId, sessionId,
      signal: controller.signal, projectId: project?.id, projectPath: project?.path,
      deepStream, streamSessionGuardRef, setStreamingContent,
      onAccumulated: (next) => { state.accumulated = next },
      onStreamedBody: () => { state.hasStreamedBody = true },
    })

    if (!streamSessionGuardRef.current.isActive(convId, sessionId)) return
    if (streamError) throw streamError

    streamSessionGuardRef.current.finish(convId, sessionId, () => {
      finalizeStream(
        appendContextUsageMarker(
          appendManagedDeepChapterDraftMarker(
            (state.hasStreamedBody && state.accumulated) || i18n.t("components.chat.continueUnfinished.emptyModelResponse"),
            { conversationId: convId, sessionId: state.novelSessionId, draftStatus: "pending" },
          ),
          continueContextUsage,
        ),
        [],
        convId,
      )
      delete activeStreamSessionsRef.current[convId]
      delete abortControllersRef.current[convId]
    })
  } catch (err) {
    await handleContinueUnfinishedCatch({
      err, project, convId, sessionId, originalRequest, rootResumeContext, controller, state, ctx,
    })
  } finally {
    delete novelManagedStopRef.current[convId]
    if (activeStreamSessionsRef.current[convId] === sessionId) delete activeStreamSessionsRef.current[convId]
    if (abortControllersRef.current[convId] === controller) delete abortControllersRef.current[convId]
  }
}
