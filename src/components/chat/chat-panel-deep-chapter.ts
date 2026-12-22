// SPDX-License-Identifier: GPL-3.0-only
import { blockDeepChapterSession, completeDeepChapterSession, createNovelSessionId, novelSessionStatusPath, pauseDeepChapterSession, persistDeepChapterCheckpoint, startDeepChapterSession } from "@/lib/novel/control-plane"
import { buildStageJournalRuntime, loadWorkflowConfig, resolveEffectiveWorkflowNovelConfig } from "@/lib/novel/pipeline"
import type { GoldenThreeChapterRequest } from "@/lib/novel/canon"
import {
  appendContinueUnfinishedDeepChapterContext,
} from "@/lib/chat/resume"
import { createDeepThinkingStreamRenderer } from "@/lib/deep-thinking-stream"
import { toErrorMessage } from "@/lib/utils"
import i18n from "@/i18n"
import type { LlmConfig, NovelConfig } from "@/stores/wiki-store"
import type { MessageReference } from "@/stores/chat-store"
import {
  appendContextUsageMarker,
  appendHiddenNovelSessionDebug,
  appendManagedDeepChapterDraftMarker,
} from "./chat-message-markers"
import type { StreamSessionGuard } from "./stream-session"

export interface ChatDeepChapterContext {
  text: string
  capturedConvId: string
  sessionId: number
  pp: string
  effectiveTaskRoute: { chapterNumber?: number; intent?: string; extractedParams?: Record<string, string> } | null
  effectiveChatLlmConfig: LlmConfig
  goldenThreeChapter: GoldenThreeChapterRequest | undefined
  dismantlingDirective: string
  novelConfig: NovelConfig
  planningPlan: import("@/lib/novel/planning").ChapterPlanView | null
  setPlanningPlan: React.Dispatch<React.SetStateAction<import("@/lib/novel/planning").ChapterPlanView | null>>
  setStreamingContent: (content: string, conversationId: string) => void
  finalizeStream: (content: string, references?: MessageReference[] | undefined, targetConvId?: string) => void
  abortControllersRef: { current: Record<string, AbortController> }
  activeStreamSessionsRef: { current: Record<string, number> }
  streamSessionGuardRef: { current: StreamSessionGuard }
  novelManagedStopRef: { current: Record<string, boolean> }
  interruptedResumeCheckpoint?: import("@/lib/novel/chapter").DeepChapterGenerationResumeCheckpoint
  autoResumedFromStatus?: boolean
  resumeCheckpoint?: import("@/lib/novel/chapter").DeepChapterGenerationResumeCheckpoint
}

async function persistDeepChapterFinalOutcome(params: {
  pp: string
  capturedConvId: string
  text: string
  chapterNumber?: number
  novelSessionId: string
  latestCheckpoint?: import("@/lib/novel/chapter").DeepChapterGenerationResumeCheckpoint
  generationResult: Awaited<ReturnType<typeof import("@/lib/novel/chapter").runDeepChapterGeneration>>
  hasFinalContent: boolean
  sessionDebug: Record<string, unknown>
}): Promise<void> {
  const { pp, capturedConvId, text, chapterNumber, novelSessionId, latestCheckpoint, generationResult, hasFinalContent, sessionDebug } = params
  if (generationResult.manualReviewRequired) {
    const blockedState = await blockDeepChapterSession({
      projectPath: pp, conversationId: capturedConvId, userRequest: text, chapterNumber,
      sessionId: novelSessionId, checkpoint: latestCheckpoint,
      errorMessage: `MANUAL_REVIEW_REQUIRED: retry_count=${generationResult.retryCount}`,
      ...(generationResult.llmCacheTelemetry ? { llmCacheTelemetry: generationResult.llmCacheTelemetry } : {}),
    })
    sessionDebug.finalWrite = {
      status: blockedState.status, activeStepIndex: blockedState.active_step_index,
      draftStatus: blockedState.draft.draft_status, updatedAt: blockedState.updated_at,
    }
    return
  }
  if (generationResult.partial || !hasFinalContent) {
    const pausedState = await pauseDeepChapterSession({
      projectPath: pp, conversationId: capturedConvId, userRequest: text, chapterNumber,
      sessionId: novelSessionId, checkpoint: latestCheckpoint,
      errorMessage: hasFinalContent
        ? i18n.t("components.chat.deepChapter.partialBodySaved")
        : i18n.t("components.chat.deepChapter.noSavableBody"),
      ...(generationResult.llmCacheTelemetry ? { llmCacheTelemetry: generationResult.llmCacheTelemetry } : {}),
    })
    sessionDebug.finalWrite = {
      status: pausedState.status, activeStepIndex: pausedState.active_step_index,
      draftStatus: pausedState.draft.draft_status, updatedAt: pausedState.updated_at,
    }
    return
  }
  const completedState = await completeDeepChapterSession({
    projectPath: pp, conversationId: capturedConvId, userRequest: text, chapterNumber,
    sessionId: novelSessionId, checkpoint: latestCheckpoint,
    finalContent: generationResult.finalContent, reviewResults: generationResult.reviewResults,
    decisionGates: generationResult.decisionGates, finalConsistencyReviewed: generationResult.finalConsistencyReviewed,
    ...(generationResult.dimensionResults ? { dimensionResults: generationResult.dimensionResults } : {}),
    ...(generationResult.llmCacheTelemetry ? { llmCacheTelemetry: generationResult.llmCacheTelemetry } : {}),
    ...(generationResult.l9LiftReport ? { l9LiftReport: generationResult.l9LiftReport } : {}),
    contextUsage: generationResult.contextUsage,
  })
  sessionDebug.finalWrite = {
    status: completedState.status, activeStepIndex: completedState.active_step_index,
    draftStatus: completedState.draft.draft_status, updatedAt: completedState.updated_at,
  }
}

async function handleDeepChapterSendError(params: {
  err: unknown
  ctx: ChatDeepChapterContext
  controller: AbortController
  existing: string
  novelSessionId: string | undefined
  latestCheckpoint: import("@/lib/novel/chapter").DeepChapterGenerationResumeCheckpoint | undefined
  checkpointPersistError: string | null
  sessionDebug: Record<string, unknown>
}): Promise<void> {
  const { err, ctx, controller, existing, latestCheckpoint, checkpointPersistError, sessionDebug } = params
  const { pp, capturedConvId, sessionId, text, effectiveTaskRoute, streamSessionGuardRef, finalizeStream, activeStreamSessionsRef } = ctx
  const message = toErrorMessage(err)
  sessionDebug.errorMessage = message
  sessionDebug.abortRequested = controller.signal.aborted
  let pausePersistError: string | null = null
  let novelSessionId = params.novelSessionId
  if (!novelSessionId) {
    novelSessionId = createNovelSessionId()
    sessionDebug.syntheticSessionId = novelSessionId
  }
  const stoppedShort = i18n.t("components.chat.deepChapter.stoppedShort")
  const isStopped = controller.signal.aborted || /^已停止生成$/.test(message) || message === stoppedShort
  /* v8 ignore next -- UI orchestration guard: only mark session failed when sessionId exists */
  if (novelSessionId) {
    try {
      const pausedState = await pauseDeepChapterSession({
        projectPath: pp, conversationId: capturedConvId, userRequest: text,
        chapterNumber: effectiveTaskRoute?.chapterNumber, sessionId: novelSessionId,
        checkpoint: latestCheckpoint,
        errorMessage: isStopped ? stoppedShort : message,
      })
      sessionDebug.pauseWrite = {
        status: pausedState.status, activeStepIndex: pausedState.active_step_index,
        draftStatus: pausedState.draft.draft_status, updatedAt: pausedState.updated_at,
        lastError: pausedState.current_task.last_error ?? null,
      }
    } catch (persistError) {
      pausePersistError = toErrorMessage(persistError)
      sessionDebug.pauseWrite = { error: pausePersistError }
      console.warn(i18n.t("components.chat.deepChapter.pausePersistWarn"), persistError)
    }
  }
  if (isStopped) {
    const stoppedMsg = i18n.t("chat.generationStopped")
    streamSessionGuardRef.current.finish(capturedConvId, sessionId, () => {
      finalizeStream(
        appendHiddenNovelSessionDebug(
          appendContinueUnfinishedDeepChapterContext(`${existing ? `${existing}\n\n` : ""}${stoppedMsg}`, {
            originalRequest: text, resumeContext: existing || stoppedMsg,
            rootResumeContext: existing || stoppedMsg, checkpoint: latestCheckpoint,
          }),
          sessionDebug,
        ),
        [], capturedConvId,
      )
      delete activeStreamSessionsRef.current[capturedConvId]
    })
    return
  }
  streamSessionGuardRef.current.finish(capturedConvId, sessionId, () => {
    const persistenceDetails = [
      checkpointPersistError ? i18n.t("components.chat.deepChapter.checkpointPersistFailed", { error: checkpointPersistError }) : "",
      pausePersistError ? i18n.t("components.chat.deepChapter.pausePersistFailed", { error: pausePersistError }) : "",
    ].filter(Boolean).join(i18n.t("components.chat.deepChapter.listSeparator"))
    const visibleFailure = `${existing ? `${existing}\n\n` : ""}${i18n.t("components.chat.deepChapter.failedError", { message })}${persistenceDetails ? `\n\n${i18n.t("components.chat.deepChapter.statePersistAnomaly", { details: persistenceDetails })}` : ""}`
    finalizeStream(
      appendHiddenNovelSessionDebug(
        appendContinueUnfinishedDeepChapterContext(visibleFailure, {
          originalRequest: text, resumeContext: visibleFailure,
          rootResumeContext: visibleFailure, checkpoint: latestCheckpoint,
        }),
        sessionDebug,
      ),
      undefined, capturedConvId,
    )
    delete activeStreamSessionsRef.current[capturedConvId]
  })
}

/**
 * 深度章节生成分支（chat-panel 拆分 T5）。
 */
export async function runDeepChapterSend(ctx: ChatDeepChapterContext): Promise<void> {
  const {
    text, capturedConvId, sessionId, pp, effectiveTaskRoute, effectiveChatLlmConfig,
    goldenThreeChapter, dismantlingDirective, novelConfig, planningPlan, setPlanningPlan,
    setStreamingContent, finalizeStream, abortControllersRef, activeStreamSessionsRef,
    streamSessionGuardRef, novelManagedStopRef,
  } = ctx

  const { runDeepChapterGeneration } = await import("@/lib/novel/chapter")
  const workflowConfig = await loadWorkflowConfig(pp).catch(() => null)
  const effectiveNovelConfig = resolveEffectiveWorkflowNovelConfig(novelConfig, workflowConfig)
  const consensusActive =
    effectiveNovelConfig.consensusEnabled && effectiveNovelConfig.consensusWritingModels.some((m) => m.trim())
  const runGenerationFirst = consensusActive
    ? (await import("@/lib/novel/pipeline")).runDeepChapterGenerationConsensus
    : runDeepChapterGeneration
  const controller = new AbortController()
  const interruptedResumeCheckpoint = ctx.interruptedResumeCheckpoint
  const sessionDebug: Record<string, unknown> = {
    flow: "deep-chapter", projectPath: pp, statusPath: novelSessionStatusPath(pp),
    conversationId: capturedConvId, chapterNumber: effectiveTaskRoute?.chapterNumber ?? null,
    userRequest: text, autoResumedFromStatus: Boolean(interruptedResumeCheckpoint),
  }
  novelManagedStopRef.current[capturedConvId] = true
  abortControllersRef.current[capturedConvId] = controller
  const deepStream = createDeepThinkingStreamRenderer()
  let accumulated = ""
  let hasStreamedBody = false
  let latestCheckpoint: import("@/lib/novel/chapter").DeepChapterGenerationResumeCheckpoint | undefined
  let novelSessionId: string | undefined
  let checkpointPersistError: string | null = null

  try {
    const sessionState = await startDeepChapterSession({
      projectPath: pp, conversationId: capturedConvId, userRequest: text,
      chapterNumber: effectiveTaskRoute?.chapterNumber, resumeCheckpoint: interruptedResumeCheckpoint,
    })
    novelSessionId = sessionState.session_id
    sessionDebug.start = {
      sessionId: sessionState.session_id, status: sessionState.status,
      activeStepIndex: sessionState.active_step_index, updatedAt: sessionState.updated_at,
    }
    const { resolveResidualCampaignFields } = await import("@/lib/novel/pipeline")
    const residualCampaignFields = resolveResidualCampaignFields({
      enabled: !!effectiveNovelConfig.residualCampaignEnabled,
      chapterNumber: effectiveTaskRoute?.chapterNumber, config: effectiveNovelConfig,
    })
    const stageJournalRuntime = buildStageJournalRuntime(pp, effectiveNovelConfig.stageJournalEnabled, effectiveNovelConfig.journalTtlMs)
    const generationResult = await runGenerationFirst(
      {
        projectPath: pp, userRequest: text, chapterNumber: effectiveTaskRoute?.chapterNumber,
        goldenThreeChapter: goldenThreeChapter?.enabled ? goldenThreeChapter : undefined,
        dismantlingStructureDirective: dismantlingDirective, llmConfig: effectiveChatLlmConfig,
        novelConfig: effectiveNovelConfig, genre: effectiveNovelConfig.genre,
        resumeCheckpoint: interruptedResumeCheckpoint,
        ...(stageJournalRuntime ? { stageJournal: stageJournalRuntime } : {}),
        ...(planningPlan ? { planningPlan } : {}),
        ...(residualCampaignFields ? {
          residualOverallMedian: residualCampaignFields.residualOverallMedian,
          residualRewriteMode: residualCampaignFields.residualRewriteMode,
          residualLengthPreserving: residualCampaignFields.residualLengthPreserving,
          chapterStructurePlan: residualCampaignFields.chapterStructurePlan,
        } : {}),
      },
      {
        onThinking: (content) => {
          if (!streamSessionGuardRef.current.isActive(capturedConvId, sessionId)) return
          accumulated = deepStream.updateThinking(content)
          setStreamingContent(accumulated, capturedConvId)
        },
        onFinalContent: (content) => {
          if (!streamSessionGuardRef.current.isActive(capturedConvId, sessionId)) return
          hasStreamedBody ||= Boolean(content.trim())
          accumulated = deepStream.appendFinal(content)
          setStreamingContent(accumulated, capturedConvId)
        },
        onCheckpoint: async (checkpoint) => {
          latestCheckpoint = checkpoint
          sessionDebug.lastCheckpointStage = checkpoint.stage
          try {
            const checkpointState = await persistDeepChapterCheckpoint({
              projectPath: pp, conversationId: capturedConvId, userRequest: text,
              chapterNumber: effectiveTaskRoute?.chapterNumber, sessionId: novelSessionId!, checkpoint,
            })
            sessionDebug.checkpointWrite = {
              status: checkpointState.status, activeStepIndex: checkpointState.active_step_index,
              draftStatus: checkpointState.draft.draft_status, updatedAt: checkpointState.updated_at,
            }
            checkpointPersistError = null
          } catch (error) {
            checkpointPersistError = toErrorMessage(error)
            sessionDebug.checkpointWrite = { error: checkpointPersistError }
            throw new Error(`CHECKPOINT_PERSIST_FAILED: ${checkpointPersistError}`)
          }
        },
      },
      undefined, controller.signal,
    )
    setPlanningPlan(null)
    const hasFinalContent = Boolean(generationResult.finalContent.trim())
    await persistDeepChapterFinalOutcome({
      pp, capturedConvId, text, chapterNumber: effectiveTaskRoute?.chapterNumber,
      novelSessionId, latestCheckpoint, generationResult, hasFinalContent, sessionDebug,
    })
    streamSessionGuardRef.current.finish(capturedConvId, sessionId, () => {
      const finalizedContent = hasFinalContent
        ? deepStream.replaceFinal(generationResult.finalContent)
        : (hasStreamedBody && accumulated) || i18n.t("components.chat.deepChapter.emptyModelResponse")
      finalizeStream(
        appendContextUsageMarker(
          appendManagedDeepChapterDraftMarker(finalizedContent, {
            conversationId: capturedConvId, sessionId: novelSessionId,
            draftStatus: generationResult.manualReviewRequired || generationResult.partial || !hasFinalContent ? "pending" : "ready",
          }),
          generationResult.contextUsage,
        ),
        [], capturedConvId,
      )
      delete activeStreamSessionsRef.current[capturedConvId]
    })
  } catch (err) {
    await handleDeepChapterSendError({
      err, ctx, controller, existing: deepStream.getContent(),
      novelSessionId, latestCheckpoint, checkpointPersistError, sessionDebug,
    })
  } finally {
    delete novelManagedStopRef.current[capturedConvId]
    if (activeStreamSessionsRef.current[capturedConvId] === sessionId) {
      delete activeStreamSessionsRef.current[capturedConvId]
    }
    /* v8 ignore next -- race guard: only clear ref if this controller is still active */
    if (abortControllersRef.current[capturedConvId] === controller) {
      delete abortControllersRef.current[capturedConvId]
    }
  }
}
