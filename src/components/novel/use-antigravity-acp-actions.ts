// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { i18n as I18nInstance, TFunction } from "i18next"
import type { AcpRoleSlotState, AcpTranscriptItem } from "@/stores/antigravity-acp-store"
import type { WikiState } from "@/stores/wiki-store"
import type {
  AcpConfigOption,
  AcpEventPayload,
  AcpRoleSlotId,
  AcpSessionResult,
  AcpStatusSnapshot,
  McpToolProfile,
  WriterPluginGlobalResult,
  WriterPluginStatus,
} from "@/lib/antigravity-acp-client"
import { setMainControlTabHandoff } from "./main-control-handoff"
import type { InferredChapterContext } from "./antigravity-acp-quick-actions"
import { pruneSavedDraftMapForTranscript } from "./antigravity-acp-handoff-helpers"
import { NEAR_BOTTOM_THRESHOLD_PX, type LocalMcpStatus } from "./antigravity-acp-view-helpers"
import {
  runAdoptDraftChapterAction,
  runAuthenticateAcpAction,
  runCancelAcpTurnAction,
  runConfigChangeAction,
  runConnectAcpAction,
  runConnectAndStartAction,
  runCopyMessageAction,
  runDisconnectAcpAction,
  runHandOffToReviewerAction,
  runInstallGlobalWriterPluginAction,
  runNewSessionAction,
  runPermissionDecisionAction,
  runPickWorkspaceAction,
  runRebuildSessionWithMcpAction,
  runResumeSessionAction,
  runSaveMessageAsDraftAction,
  runSendAcpPromptAction,
  runStartLocalMcpAction,
  runSwitchSlotAction,
  runSyncProjectWriterPluginAction,
} from "./antigravity-acp-action-helpers"

export interface UseAntigravityAcpSessionActionsParams {
  activeSessionId: string | null
  activeSlot: AcpRoleSlotId
  allowWriterFullLegacy?: boolean
  appendSystemMessage: (text: string, slot?: AcpRoleSlotId) => void
  applySessionCreated: (
    res: AcpSessionResult,
    systemMessage?: string,
    slot?: AcpRoleSlotId,
    options?: { preserveTranscript?: boolean },
  ) => void
  applyStatusSnapshot: (st: AcpStatusSnapshot) => void
  busy: boolean
  canConnect: boolean
  connected: boolean
  enableHttpMcp: boolean
  fetchMcpStatus: () => Promise<LocalMcpStatus | null>
  fetchWriterPluginStatus: (syncClaudeMdDefault?: boolean) => Promise<void>
  handleAcpEvent: (evt: AcpEventPayload) => void
  i18n: I18nInstance
  includeClaudeMd: boolean
  mcpBusy: boolean
  mcpProfile: McpToolProfile
  mountedRef: RefObject<boolean>
  pluginGlobalBusy: boolean
  pluginSyncBusy: boolean
  project: WikiState["project"]
  promptInputRef: RefObject<HTMLTextAreaElement | null>
  prompting: boolean
  setActiveSlot: (slot: AcpRoleSlotId) => void
  setAuthRequired: (required: boolean) => void
  setBusy: Dispatch<SetStateAction<boolean>>
  setConfigOptions: (
    options: AcpConfigOption[] | ((prev: AcpConfigOption[]) => AcpConfigOption[]),
    slot?: AcpRoleSlotId,
  ) => void
  setEnableHttpMcp: Dispatch<SetStateAction<boolean>>
  setError: (error: string | null) => void
  setGlobalInstallResult: Dispatch<SetStateAction<WriterPluginGlobalResult | null>>
  setMcpBusy: Dispatch<SetStateAction<boolean>>
  setMcpStatus: Dispatch<SetStateAction<LocalMcpStatus | null>>
  setPluginError: Dispatch<SetStateAction<string | null>>
  setPluginFeedback: Dispatch<SetStateAction<string | null>>
  setPluginGlobalBusy: Dispatch<SetStateAction<boolean>>
  setPluginSyncBusy: Dispatch<SetStateAction<boolean>>
  setSavedDraftMsgMap: Dispatch<SetStateAction<Record<string, string>>>
  setSlotComposerText: (slot: AcpRoleSlotId, text: string) => void
  setWorkspacePath: Dispatch<SetStateAction<string>>
  setWriterPluginStatus: Dispatch<SetStateAction<WriterPluginStatus | null>>
  slots: Record<AcpRoleSlotId, AcpRoleSlotState>
  status: AcpStatusSnapshot | null
  t: TFunction
  transcript: AcpTranscriptItem[]
  workspacePath: string
}

function useAntigravityAcpMcpHandlers(params: UseAntigravityAcpSessionActionsParams) {
  const {
    activeSlot, allowWriterFullLegacy, applySessionCreated, applyStatusSnapshot, busy, connected,
    fetchMcpStatus, mcpBusy, mcpProfile, mountedRef, prompting, setAuthRequired,
    setBusy, setEnableHttpMcp, setError, setMcpBusy, setMcpStatus, setSavedDraftMsgMap,
    status, t, transcript, workspacePath,
  } = params

  const handleStartLocalMcp = useCallback(
    (scope: "project" | "read") =>
      runStartLocalMcpAction({
        scope, mcpBusy, connected, mountedRef, fetchMcpStatus,
        applyStatusSnapshot, setMcpBusy, setError, setMcpStatus, setEnableHttpMcp,
      }),
    [applyStatusSnapshot, connected, fetchMcpStatus, mcpBusy, mountedRef, setEnableHttpMcp, setError, setMcpBusy, setMcpStatus],
  )

  const clearSavedDraftsForSlot = useCallback(
    (slotTranscript: readonly { id: string }[]) =>
      setSavedDraftMsgMap((prev) => pruneSavedDraftMapForTranscript(prev, slotTranscript)),
    [setSavedDraftMsgMap],
  )

  const handleRebuildSessionWithMcp = useCallback(
    () =>
      runRebuildSessionWithMcpAction({
        startLocalMcpFirst: false, activeSlot, allowFullLegacy: allowWriterFullLegacy, applySessionCreated, applyStatusSnapshot,
        busy, clearSavedDraftsForSlot, connected, fetchMcpStatus, mcpProfile,
        mountedRef, prompting, setAuthRequired, setBusy, setEnableHttpMcp, setError,
        setMcpStatus, statusActiveSlot: status?.activeSlot,
        statusHttpMcpEnabled: status?.httpMcpEnabled, t, transcript, workspacePath,
      }),
    [
      activeSlot, allowWriterFullLegacy, applySessionCreated, applyStatusSnapshot, busy, clearSavedDraftsForSlot,
      connected, fetchMcpStatus, mcpProfile, mountedRef, prompting, setAuthRequired,
      setBusy, setEnableHttpMcp, setError, setMcpStatus, status?.activeSlot,
      status?.httpMcpEnabled, t, transcript, workspacePath,
    ],
  )

  const handleStartMcpAndRebuildSession = useCallback(
    () =>
      runRebuildSessionWithMcpAction({
        startLocalMcpFirst: true, activeSlot, allowFullLegacy: allowWriterFullLegacy, applySessionCreated, applyStatusSnapshot,
        busy, clearSavedDraftsForSlot, connected, fetchMcpStatus, mcpBusy, mcpProfile,
        mountedRef, prompting, setAuthRequired, setBusy, setEnableHttpMcp, setError,
        setMcpBusy, setMcpStatus, statusActiveSlot: status?.activeSlot,
        statusHttpMcpEnabled: status?.httpMcpEnabled, t, transcript, workspacePath,
      }),
    [
      activeSlot, allowWriterFullLegacy, applySessionCreated, applyStatusSnapshot, busy, clearSavedDraftsForSlot,
      connected, fetchMcpStatus, mcpBusy, mcpProfile, mountedRef, prompting, setAuthRequired,
      setBusy, setEnableHttpMcp, setError, setMcpBusy, setMcpStatus, status?.activeSlot,
      status?.httpMcpEnabled, t, transcript, workspacePath,
    ],
  )

  return {
    handleStartLocalMcp,
    clearSavedDraftsForSlot,
    handleRebuildSessionWithMcp,
    handleStartMcpAndRebuildSession,
  }
}

function useAntigravityAcpConnectionHandlers(
  params: UseAntigravityAcpSessionActionsParams,
  clearSavedDraftsForSlot: (slotTranscript: readonly { id: string }[]) => void,
) {
  const {
    activeSlot, allowWriterFullLegacy, appendSystemMessage, applySessionCreated, applyStatusSnapshot,
    busy, canConnect, enableHttpMcp, fetchMcpStatus, handleAcpEvent,
    mcpProfile, mountedRef, prompting, setAuthRequired, setBusy, setError,
    setMcpStatus, slots, status, t, transcript, workspacePath,
  } = params

  const handleConnect = useCallback(
    () =>
      runConnectAcpAction({
        workspacePath, enableHttpMcp, mountedRef, fetchMcpStatus,
        applyStatusSnapshot, setBusy, setError, setAuthRequired, setMcpStatus,
      }),
    [applyStatusSnapshot, enableHttpMcp, fetchMcpStatus, mountedRef, setAuthRequired, setBusy, setError, setMcpStatus, workspacePath],
  )

  const handleDisconnect = useCallback(
    () => runDisconnectAcpAction({ mountedRef, handleAcpEvent, setBusy, setError }),
    [handleAcpEvent, mountedRef, setBusy, setError],
  )

  const handleAuthenticate = useCallback(
    (methodId: string) =>
      runAuthenticateAcpAction({
        methodId, mountedRef, appendSystemMessage, setAuthRequired, setBusy, setError, t,
      }),
    [appendSystemMessage, mountedRef, setAuthRequired, setBusy, setError, t],
  )

  const handleNewSession = useCallback(
    () =>
      runNewSessionAction({
        prompting, workspacePath, activeSlot, statusActiveSlot: status?.activeSlot,
        enableHttpMcp, mcpProfile, allowFullLegacy: allowWriterFullLegacy, mountedRef, transcript, fetchMcpStatus,
        clearSavedDraftsForSlot, applySessionCreated, setAuthRequired, setBusy,
        setError, setMcpStatus, t,
      }),
    [
      activeSlot, allowWriterFullLegacy, applySessionCreated, clearSavedDraftsForSlot, enableHttpMcp,
      fetchMcpStatus, mcpProfile, mountedRef, prompting, setAuthRequired,
      setBusy, setError, setMcpStatus, status?.activeSlot, t, transcript, workspacePath,
    ],
  )

  const handleResumeSession = useCallback(
    () =>
      runResumeSessionAction({
        prompting, busy, activeSlot, slots, workspacePath,
        statusActiveSlot: status?.activeSlot, enableHttpMcp, mcpProfile, allowFullLegacy: allowWriterFullLegacy, mountedRef,
        fetchMcpStatus, applyStatusSnapshot, applySessionCreated, setAuthRequired,
        setBusy, setError, setMcpStatus, t,
      }),
    [
      activeSlot, allowWriterFullLegacy, applySessionCreated, applyStatusSnapshot, busy, enableHttpMcp,
      fetchMcpStatus, mcpProfile, mountedRef, prompting, setAuthRequired, setBusy,
      setError, setMcpStatus, slots, status?.activeSlot, t, workspacePath,
    ],
  )

  const handleConnectAndStart = useCallback(
    () =>
      runConnectAndStartAction({
        canConnect, prompting, workspacePath, activeSlot, enableHttpMcp, mcpProfile, allowFullLegacy: allowWriterFullLegacy,
        mountedRef, transcript, fetchMcpStatus, clearSavedDraftsForSlot,
        applyStatusSnapshot, applySessionCreated, setBusy, setError, setAuthRequired,
        setMcpStatus, t,
      }),
    [
      activeSlot, allowWriterFullLegacy, applySessionCreated, applyStatusSnapshot, canConnect,
      clearSavedDraftsForSlot, enableHttpMcp, fetchMcpStatus, mcpProfile,
      mountedRef, prompting, setAuthRequired, setBusy, setError, setMcpStatus,
      t, transcript, workspacePath,
    ],
  )

  return {
    handleConnect,
    handleDisconnect,
    handleAuthenticate,
    handleNewSession,
    handleResumeSession,
    handleConnectAndStart,
  }
}

function useAntigravityAcpSlotAndPluginHandlers(
  params: UseAntigravityAcpSessionActionsParams,
  clearSavedDraftsForSlot: (slotTranscript: readonly { id: string }[]) => void,
) {
  const {
    activeSessionId, activeSlot, appendSystemMessage, applySessionCreated,
    applyStatusSnapshot, busy, connected, enableHttpMcp, fetchMcpStatus,
    fetchWriterPluginStatus, i18n, includeClaudeMd, mountedRef, pluginGlobalBusy,
    pluginSyncBusy, project, promptInputRef, setActiveSlot, setAuthRequired,
    setBusy, setConfigOptions, setError, setGlobalInstallResult, setMcpStatus,
    setPluginError, setPluginFeedback, setPluginGlobalBusy, setPluginSyncBusy,
    setSlotComposerText, setWorkspacePath, setWriterPluginStatus, slots,
    status, t, workspacePath,
  } = params

  const handleSwitchSlot = useCallback(
    (targetSlot: AcpRoleSlotId) =>
      runSwitchSlotAction({
        targetSlot, busy, activeSlot, connected, mountedRef,
        applyStatusSnapshot, setActiveSlot, setBusy, setError,
      }),
    [activeSlot, applyStatusSnapshot, busy, connected, mountedRef, setActiveSlot, setBusy, setError],
  )

  const handleHandOffToReviewerSlot = useCallback(
    () =>
      runHandOffToReviewerAction({
        connected, busy, reviewerPrompting: slots.reviewer.prompting, workspacePath,
        projectPath: project?.path, statusHttpMcpEnabled: status?.httpMcpEnabled,
        enableHttpMcp, language: i18n.language, mountedRef, promptInputRef,
        fetchMcpStatus, clearSavedDraftsForSlot, applyStatusSnapshot, applySessionCreated,
        appendSystemMessage, setActiveSlot, setAuthRequired, setBusy, setError,
        setMcpStatus, setSlotComposerText, t,
      }),
    [
      appendSystemMessage, applySessionCreated, applyStatusSnapshot, busy,
      clearSavedDraftsForSlot, connected, enableHttpMcp, fetchMcpStatus,
      i18n.language, mountedRef, project?.path, promptInputRef, setActiveSlot,
      setAuthRequired, setBusy, setError, setMcpStatus, setSlotComposerText,
      slots.reviewer.prompting, status?.httpMcpEnabled, t, workspacePath,
    ],
  )

  const handleSyncProjectWriterPlugin = useCallback(
    () =>
      runSyncProjectWriterPluginAction({
        projectPath: project?.path, pluginSyncBusy, includeClaudeMd, mountedRef,
        fetchWriterPluginStatus, setPluginSyncBusy, setPluginError,
        setPluginFeedback, setWriterPluginStatus, t,
      }),
    [fetchWriterPluginStatus, includeClaudeMd, mountedRef, pluginSyncBusy, project?.path, setPluginError, setPluginFeedback, setPluginSyncBusy, setWriterPluginStatus, t],
  )

  const handleInstallGlobalWriterPlugin = useCallback(
    () =>
      runInstallGlobalWriterPluginAction({
        pluginGlobalBusy, mountedRef, fetchWriterPluginStatus,
        setPluginGlobalBusy, setPluginError, setPluginFeedback, setGlobalInstallResult, t,
      }),
    [fetchWriterPluginStatus, mountedRef, pluginGlobalBusy, setGlobalInstallResult, setPluginError, setPluginFeedback, setPluginGlobalBusy, t],
  )

  const handlePickWorkspace = useCallback(
    () => runPickWorkspaceAction({ mountedRef, setWorkspacePath, setError }),
    [mountedRef, setError, setWorkspacePath],
  )

  const handleConfigChange = useCallback(
    (configId: string, value: string) =>
      runConfigChangeAction({
        configId, value, activeSessionId, activeSlot,
        statusActiveSlot: status?.activeSlot, setConfigOptions, setError,
      }),
    [activeSessionId, activeSlot, setConfigOptions, setError, status?.activeSlot],
  )

  return {
    handleSwitchSlot,
    handleHandOffToReviewerSlot,
    handleSyncProjectWriterPlugin,
    handleInstallGlobalWriterPlugin,
    handlePickWorkspace,
    handleConfigChange,
  }
}

export function useAntigravityAcpSessionActions(params: UseAntigravityAcpSessionActionsParams) {
  const mcpHandlers = useAntigravityAcpMcpHandlers(params)
  const connectionHandlers = useAntigravityAcpConnectionHandlers(params, mcpHandlers.clearSavedDraftsForSlot)
  const slotAndPluginHandlers = useAntigravityAcpSlotAndPluginHandlers(params, mcpHandlers.clearSavedDraftsForSlot)

  return {
    ...mcpHandlers,
    ...connectionHandlers,
    ...slotAndPluginHandlers,
  }
}

export interface UseAntigravityAcpMessageActionsParams {
  activeSessionId: string | null
  activeSlot: AcpRoleSlotId
  attachContext: boolean
  beginPromptTurn: (userText: string, slot?: AcpRoleSlotId) => void
  bumpDataVersion: () => void
  chapterContext: InferredChapterContext
  composerText: string
  copiedTimerRef: RefObject<ReturnType<typeof setTimeout> | null>
  dismissDraftWriteBanner: (slot?: AcpRoleSlotId) => void
  fileContent: string
  finishPromptTurn: (stopReason?: string | null, slot?: AcpRoleSlotId) => void
  isNearBottomRef: RefObject<boolean>
  markRecentDraftWrite: (summary?: string, slot?: AcpRoleSlotId) => void
  mountedRef: RefObject<boolean>
  project: WikiState["project"]
  projectPathRef: RefObject<string>
  promptInputRef: RefObject<HTMLTextAreaElement | null>
  prompting: boolean
  savingDraftMsgId: string | null
  selectedFile: string | null
  setActiveSettingsCategory: WikiState["setActiveSettingsCategory"]
  setActiveView: WikiState["setActiveView"]
  setAuthRequired: (required: boolean) => void
  setComposerText: (text: string) => void
  setCopiedMsgId: Dispatch<SetStateAction<string | null>>
  setError: (error: string | null) => void
  setFileTree: WikiState["setFileTree"]
  setSavedDraftMsgMap: Dispatch<SetStateAction<Record<string, string>>>
  setSavingDraftMsgId: Dispatch<SetStateAction<string | null>>
  setSelectedFile: (path: string | null) => void
  setShowJumpToLatest: Dispatch<SetStateAction<boolean>>
  setSlotComposerText: (slot: AcpRoleSlotId, text: string) => void
  setSnapshotIngestOpen: Dispatch<SetStateAction<boolean>>
  setSnapshotIngestPreset: Dispatch<
    SetStateAction<{ rawJson: string; chapterNumber: number | null; autoPreview: boolean } | null>
  >
  setSubmittingPermIds: Dispatch<SetStateAction<Record<string, string>>>
  status: AcpStatusSnapshot | null
  t: TFunction
  transcript: AcpTranscriptItem[]
  transcriptRef: RefObject<HTMLDivElement | null>
}

function useAntigravityAcpPromptHandlers(params: UseAntigravityAcpMessageActionsParams) {
  const {
    activeSessionId, activeSlot, attachContext, beginPromptTurn, bumpDataVersion,
    chapterContext, composerText, copiedTimerRef, fileContent, finishPromptTurn,
    markRecentDraftWrite, mountedRef, project, promptInputRef, prompting,
    savingDraftMsgId, selectedFile, setAuthRequired, setComposerText, setCopiedMsgId,
    setError, setSavedDraftMsgMap, setSavingDraftMsgId, setSlotComposerText,
    setSubmittingPermIds, status, t,
  } = params

  const handleSend = useCallback(
    () =>
      runSendAcpPromptAction({
        activeSlot, activeSessionId, composerText, prompting,
        statusActiveSlot: status?.activeSlot, attachContext, selectedFile,
        fileContent, setSlotComposerText, beginPromptTurn, finishPromptTurn,
        setAuthRequired, setError,
      }),
    [
      activeSessionId, activeSlot, attachContext, beginPromptTurn, composerText,
      fileContent, finishPromptTurn, prompting, selectedFile, setAuthRequired,
      setError, setSlotComposerText, status?.activeSlot,
    ],
  )

  const handleCancel = useCallback(
    () =>
      runCancelAcpTurnAction({
        activeSessionId, activeSlot, statusActiveSlot: status?.activeSlot, mountedRef, setError,
      }),
    [activeSessionId, activeSlot, mountedRef, setError, status?.activeSlot],
  )

  const handlePermissionDecision = useCallback(
    (requestId: string, optionId: string | null) =>
      runPermissionDecisionAction({ requestId, optionId, mountedRef, setError, setSubmittingPermIds }),
    [mountedRef, setError, setSubmittingPermIds],
  )

  const handleSelectQuickActionPrompt = useCallback(
    (prompt: string) => {
      setComposerText(prompt)
      promptInputRef.current?.focus()
    },
    [promptInputRef, setComposerText],
  )

  const handleSaveMessageAsDraft = useCallback(
    (msgId: string, text: string) =>
      runSaveMessageAsDraftAction({
        msgId, text, projectPath: project?.path, savingDraftMsgId, activeSlot,
        activeSessionId, chapterNextChapter: chapterContext.nextChapter, mountedRef,
        bumpDataVersion, markRecentDraftWrite, setSavingDraftMsgId, setError,
        setSavedDraftMsgMap, t,
      }),
    [
      activeSessionId, activeSlot, bumpDataVersion, chapterContext.nextChapter,
      markRecentDraftWrite, mountedRef, project?.path, savingDraftMsgId,
      setError, setSavedDraftMsgMap, setSavingDraftMsgId, t,
    ],
  )

  const handleCopyMessage = useCallback(
    (msgId: string, text: string) =>
      runCopyMessageAction({ msgId, text, mountedRef, copiedTimerRef, setCopiedMsgId, setError }),
    [copiedTimerRef, mountedRef, setCopiedMsgId, setError],
  )

  return {
    handleSend,
    handleCancel,
    handlePermissionDecision,
    handleSelectQuickActionPrompt,
    handleSaveMessageAsDraft,
    handleCopyMessage,
  }
}

function useAntigravityAcpNavigationHandlers(params: UseAntigravityAcpMessageActionsParams) {
  const {
    activeSlot, bumpDataVersion, dismissDraftWriteBanner, isNearBottomRef,
    mountedRef, projectPathRef, setActiveSettingsCategory, setActiveView,
    setFileTree, setSelectedFile, setShowJumpToLatest, setSnapshotIngestOpen,
    setSnapshotIngestPreset, transcript, transcriptRef,
  } = params
  const transcriptLength = transcript.length

  const handleTranscriptScroll = useCallback(() => {
    const el = transcriptRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distanceFromBottom <= NEAR_BOTTOM_THRESHOLD_PX
    isNearBottomRef.current = nearBottom
    setShowJumpToLatest(!nearBottom && transcriptLength > 0)
  }, [isNearBottomRef, setShowJumpToLatest, transcriptLength, transcriptRef])

  const jumpToLatest = useCallback(() => {
    const el = transcriptRef.current
    if (el) el.scrollTop = el.scrollHeight
    isNearBottomRef.current = true
    setShowJumpToLatest(false)
  }, [isNearBottomRef, setShowJumpToLatest, transcriptRef])

  const openExternalControlSettings = useCallback(() => {
    setActiveSettingsCategory("external-control")
    setActiveView("settings")
  }, [setActiveSettingsCategory, setActiveView])

  const openNovelExtractSettings = useCallback(() => {
    setActiveSettingsCategory("novel")
    setActiveView("settings")
  }, [setActiveSettingsCategory, setActiveView])

  const openModelRoutes = useCallback(() => {
    setActiveView("modelRoutes")
  }, [setActiveView])

  const openMainControlDrafts = useCallback(() => {
    setMainControlTabHandoff("drafts")
    setActiveView("mainControl")
  }, [setActiveView])

  const openMainControlGateRerun = useCallback(() => {
    setMainControlTabHandoff("live")
    setActiveView("mainControl")
  }, [setActiveView])

  const openMemoryCenter = useCallback(() => setActiveView("lint"), [setActiveView])
  const openReviewCenter = useCallback(() => setActiveView("reviewCenter"), [setActiveView])

  const openManualSnapshotIngest = useCallback(() => {
    setSnapshotIngestPreset(null)
    setSnapshotIngestOpen(true)
  }, [setSnapshotIngestOpen, setSnapshotIngestPreset])

  const openMessageSnapshotPreview = useCallback(
    (rawJson: string, chapterNumber: number | null) => {
      setSnapshotIngestPreset({ rawJson, chapterNumber, autoPreview: true })
      setSnapshotIngestOpen(true)
    },
    [setSnapshotIngestOpen, setSnapshotIngestPreset],
  )

  const handleSnapshotIngestOpenChange = useCallback(
    (nextOpen: boolean) => {
      setSnapshotIngestOpen(nextOpen)
      if (!nextOpen) setSnapshotIngestPreset(null)
    },
    [setSnapshotIngestOpen, setSnapshotIngestPreset],
  )

  const handleDraftAdopted = useCallback(
    (formalChapterPath: string) =>
      runAdoptDraftChapterAction({
        formalChapterPath, activeSlot, mountedRef, projectPathRef,
        setSelectedFile, bumpDataVersion, dismissDraftWriteBanner, setFileTree,
      }),
    [activeSlot, bumpDataVersion, dismissDraftWriteBanner, mountedRef, projectPathRef, setFileTree, setSelectedFile],
  )

  return {
    handleTranscriptScroll,
    jumpToLatest,
    openExternalControlSettings,
    openNovelExtractSettings,
    openModelRoutes,
    openMainControlDrafts,
    openMainControlGateRerun,
    openMemoryCenter,
    openReviewCenter,
    openManualSnapshotIngest,
    openMessageSnapshotPreview,
    handleSnapshotIngestOpenChange,
    handleDraftAdopted,
  }
}

export function useAntigravityAcpMessageActions(params: UseAntigravityAcpMessageActionsParams) {
  const promptHandlers = useAntigravityAcpPromptHandlers(params)
  const navHandlers = useAntigravityAcpNavigationHandlers(params)

  return {
    ...promptHandlers,
    ...navHandlers,
  }
}
