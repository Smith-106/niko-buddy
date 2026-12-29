// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { i18n as I18nInstance, TFunction } from "i18next"
import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import {
  grantMcpSessionFull,
  revokeMcpSessionFull,
  type McpScope,
} from "@/commands/mcp-server"
import { isTauri } from "@/lib/platform"
import { logger, toErrorMessage } from "@/lib/utils"
import { useAntigravityAcpStore, type AcpRoleSlotState, type AcpTranscriptItem } from "@/stores/antigravity-acp-store"
import {
  persistSlotConfigChangePref,
  reapplyPersistedSlotModelPrefs,
} from "./antigravity-acp-slot-pref-helpers"
import type { WikiState } from "@/stores/wiki-store"
import {
  getAntigravityAcpStatus,
  type AcpConfigOption,
  type AcpContextAttachMode,
  type AcpEventPayload,
  type AcpExtraMcpServerSpec,
  type AcpRoleSlotId,
  type AcpSessionResult,
  type AcpStatusSnapshot,
  type AcpUsageStats,
  type McpToolProfile,
  type WriterPluginGlobalResult,
  type WriterPluginStatus,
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
  runHandOffArchitectToWriterAction,
  runHandOffReviewerToWriterAction,
  runHandOffToReviewerAction,
  runPrepareParallelAuditAction,
  runInstallGlobalWriterPluginAction,
  runLoadHistorySessionAction,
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
  chapterNextChapter?: number
  connected: boolean
  enableHttpMcp: boolean
  extraMcpServers?: AcpExtraMcpServerSpec[]
  additionalDirs?: string[]
  selectedAgent?: string
  sandboxMode?: boolean
  fetchMcpStatus: () => Promise<LocalMcpStatus | null>
  fetchWriterPluginStatus: (syncClaudeMdDefault?: boolean) => Promise<void>
  handleAcpEvent: (evt: AcpEventPayload) => void
  i18n: I18nInstance
  includeClaudeMd: boolean
  mcpBusy: boolean
  mcpProfile: McpToolProfile
  mcpStatus?: LocalMcpStatus | null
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
  setSavedDraftMsgMap?: Dispatch<SetStateAction<Record<string, string>>>
  setSlotComposerText: (slot: AcpRoleSlotId, text: string) => void
  setWorkspacePath: Dispatch<SetStateAction<string>>
  setWriterPluginStatus: Dispatch<SetStateAction<WriterPluginStatus | null>>
  slots: Record<AcpRoleSlotId, AcpRoleSlotState>
  status: AcpStatusSnapshot | null
  t: TFunction
  transcript: AcpTranscriptItem[]
  workspacePath: string
}

async function runLocalMcpMutation(params: {
  mutate: () => Promise<unknown>
  mcpBusy: boolean
  connected?: boolean
  mountedRef: RefObject<boolean>
  fetchMcpStatus: () => Promise<LocalMcpStatus | null>
  applyStatusSnapshot: (st: AcpStatusSnapshot) => void
  setMcpBusy: Dispatch<SetStateAction<boolean>>
  setError: (error: string | null) => void
  setMcpStatus: Dispatch<SetStateAction<LocalMcpStatus | null>>
  setEnableHttpMcp?: Dispatch<SetStateAction<boolean>>
}) {
  const {
    mutate, mcpBusy, connected, mountedRef, fetchMcpStatus,
    applyStatusSnapshot, setMcpBusy, setError, setMcpStatus, setEnableHttpMcp,
  } = params
  if (!isTauri() || mcpBusy) return
  setMcpBusy(true)
  setError(null)
  try {
    await mutate()
    const [nextMcp, nextStatus] = await Promise.all([
      fetchMcpStatus(),
      getAntigravityAcpStatus().catch((err: unknown) => {
        logger.warn("antigravity-acp", "getAntigravityAcpStatus failed", {
          error: toErrorMessage(err),
        })
        return null
      }),
    ])
    if (!mountedRef.current) return
    if (nextMcp) setMcpStatus(nextMcp)
    if (nextStatus) applyStatusSnapshot(nextStatus)
    if (setEnableHttpMcp && !connected) setEnableHttpMcp(true)
  } catch (e) {
    if (mountedRef.current) setError(toErrorMessage(e))
  } finally {
    if (mountedRef.current) setMcpBusy(false)
  }
}

function useAntigravityAcpMcpHandlers(params: UseAntigravityAcpSessionActionsParams) {
  const {
    activeSessionId, activeSlot, allowWriterFullLegacy, applySessionCreated, applyStatusSnapshot, busy, connected,
    extraMcpServers, additionalDirs, selectedAgent, sandboxMode, fetchMcpStatus, mcpBusy, mcpProfile, mountedRef, prompting, setAuthRequired,
    setBusy, setEnableHttpMcp, setError, setMcpBusy, setMcpStatus, setSavedDraftMsgMap,
    status, t, transcript, workspacePath,
  } = params

  const handleStartLocalMcp = useCallback(
    async (scope: McpScope) => {
      if (scope === "project" || scope === "read") {
        await runStartLocalMcpAction({
          scope, mcpBusy, connected, mountedRef, fetchMcpStatus,
          applyStatusSnapshot, setMcpBusy, setError, setMcpStatus, setEnableHttpMcp,
        })
        return
      }
      await runLocalMcpMutation({
        mutate: () => invokeTyped("mcp_server_start", { scope }),
        mcpBusy, connected, mountedRef, fetchMcpStatus,
        applyStatusSnapshot, setMcpBusy, setError, setMcpStatus, setEnableHttpMcp,
      })
    },
    [applyStatusSnapshot, connected, fetchMcpStatus, mcpBusy, mountedRef, setEnableHttpMcp, setError, setMcpBusy, setMcpStatus],
  )

  const handleToggleMcpSessionFull = useCallback(
    async (sessionId: string, grant: boolean) => {
      if (!sessionId.trim()) return
      await runLocalMcpMutation({
        mutate: () => (grant ? grantMcpSessionFull(sessionId) : revokeMcpSessionFull(sessionId)),
        mcpBusy, mountedRef, fetchMcpStatus,
        applyStatusSnapshot, setMcpBusy, setError, setMcpStatus,
      })
    },
    [applyStatusSnapshot, fetchMcpStatus, mcpBusy, mountedRef, setError, setMcpBusy, setMcpStatus],
  )

  const clearSavedDraftsForSlot = useCallback(
    (slotTranscript: readonly { id: string }[]) =>
      setSavedDraftMsgMap?.((prev) => pruneSavedDraftMapForTranscript(prev, slotTranscript)),
    [setSavedDraftMsgMap],
  )

  const handleRebuildSessionWithMcp = useCallback(
    () =>
      runRebuildSessionWithMcpAction({
        startLocalMcpFirst: false, activeSlot, activeSessionId,
        supportsLoadSession: status?.supportsLoadSession,
        allowFullLegacy: allowWriterFullLegacy, extraMcpServers, additionalDirs, agent: selectedAgent, sandbox: sandboxMode, applySessionCreated, applyStatusSnapshot,
        busy, clearSavedDraftsForSlot, connected, fetchMcpStatus, mcpProfile,
        mountedRef, prompting, setAuthRequired, setBusy, setEnableHttpMcp, setError,
        setMcpStatus, statusActiveSlot: status?.activeSlot,
        statusHttpMcpEnabled: status?.httpMcpEnabled, t, transcript, workspacePath,
      }),
    [
      activeSessionId, activeSlot, additionalDirs, allowWriterFullLegacy, applySessionCreated, applyStatusSnapshot, busy, clearSavedDraftsForSlot,
      connected, extraMcpServers, fetchMcpStatus, mcpProfile, mountedRef, prompting, sandboxMode, selectedAgent, setAuthRequired,
      setBusy, setEnableHttpMcp, setError, setMcpStatus, status?.activeSlot,
      status?.httpMcpEnabled, status?.supportsLoadSession, t, transcript, workspacePath,
    ],
  )

  const handleStartMcpAndRebuildSession = useCallback(
    () =>
      runRebuildSessionWithMcpAction({
        startLocalMcpFirst: true, activeSlot, activeSessionId,
        supportsLoadSession: status?.supportsLoadSession,
        allowFullLegacy: allowWriterFullLegacy, extraMcpServers, additionalDirs, agent: selectedAgent, sandbox: sandboxMode, applySessionCreated, applyStatusSnapshot,
        busy, clearSavedDraftsForSlot, connected, fetchMcpStatus, mcpBusy, mcpProfile,
        mountedRef, prompting, setAuthRequired, setBusy, setEnableHttpMcp, setError,
        setMcpBusy, setMcpStatus, statusActiveSlot: status?.activeSlot,
        statusHttpMcpEnabled: status?.httpMcpEnabled, t, transcript, workspacePath,
      }),
    [
      activeSessionId, activeSlot, additionalDirs, allowWriterFullLegacy, applySessionCreated, applyStatusSnapshot, busy, clearSavedDraftsForSlot,
      connected, extraMcpServers, fetchMcpStatus, mcpBusy, mcpProfile, mountedRef, prompting, sandboxMode, selectedAgent, setAuthRequired,
      setBusy, setEnableHttpMcp, setError, setMcpBusy, setMcpStatus, status?.activeSlot,
      status?.httpMcpEnabled, status?.supportsLoadSession, t, transcript, workspacePath,
    ],
  )

  return {
    handleStartLocalMcp,
    handleToggleMcpSessionFull,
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
    busy, canConnect, connected, enableHttpMcp, extraMcpServers, additionalDirs, selectedAgent, sandboxMode, fetchMcpStatus, handleAcpEvent,
    mcpProfile, mcpStatus, mountedRef, prompting, setAuthRequired, setBusy, setError,
    setMcpStatus, slots, status, t, transcript, workspacePath,
  } = params

  const handleConnect = useCallback(
    () =>
      runConnectAcpAction({
        workspacePath, enableHttpMcp, additionalDirs, agent: selectedAgent, sandbox: sandboxMode, mountedRef, fetchMcpStatus,
        applyStatusSnapshot, setBusy, setError, setAuthRequired, setMcpStatus,
      }),
    [additionalDirs, applyStatusSnapshot, enableHttpMcp, fetchMcpStatus, mountedRef, sandboxMode, selectedAgent, setAuthRequired, setBusy, setError, setMcpStatus, workspacePath],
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
        enableHttpMcp, mcpProfile, allowFullLegacy: allowWriterFullLegacy, extraMcpServers, additionalDirs, mountedRef, transcript, fetchMcpStatus,
        clearSavedDraftsForSlot, applySessionCreated, setAuthRequired, setBusy,
        setError, setMcpStatus, t,
      }),
    [
      activeSlot, additionalDirs, allowWriterFullLegacy, applySessionCreated, clearSavedDraftsForSlot, enableHttpMcp,
      extraMcpServers, fetchMcpStatus, mcpProfile, mountedRef, prompting, setAuthRequired,
      setBusy, setError, setMcpStatus, status?.activeSlot, t, transcript, workspacePath,
    ],
  )

  const handleResumeSession = useCallback(
    () =>
      runResumeSessionAction({
        prompting, busy, connected, mcpRunning: mcpStatus?.running, activeSlot, slots, workspacePath,
        statusActiveSlot: status?.activeSlot, enableHttpMcp, mcpProfile, allowFullLegacy: allowWriterFullLegacy, extraMcpServers, additionalDirs, agent: selectedAgent, sandbox: sandboxMode, mountedRef,
        fetchMcpStatus, applyStatusSnapshot, applySessionCreated, setAuthRequired,
        setBusy, setError, setMcpStatus, t,
      }),
    [
      activeSlot, additionalDirs, allowWriterFullLegacy, applySessionCreated, applyStatusSnapshot, busy, connected, enableHttpMcp,
      extraMcpServers, fetchMcpStatus, mcpProfile, mcpStatus?.running, mountedRef, prompting, sandboxMode, selectedAgent, setAuthRequired, setBusy,
      setError, setMcpStatus, slots, status?.activeSlot, t, workspacePath,
    ],
  )

  const handleConnectAndStart = useCallback(
    () =>
      runConnectAndStartAction({
        canConnect, prompting, workspacePath, activeSlot, enableHttpMcp, mcpRunning: mcpStatus?.running, mcpProfile, allowFullLegacy: allowWriterFullLegacy,
        extraMcpServers, additionalDirs, agent: selectedAgent, sandbox: sandboxMode, mountedRef, transcript, fetchMcpStatus, clearSavedDraftsForSlot,
        applyStatusSnapshot, applySessionCreated, setBusy, setError, setAuthRequired,
        setMcpStatus, t,
      }),
    [
      activeSlot, additionalDirs, allowWriterFullLegacy, applySessionCreated, applyStatusSnapshot, canConnect,
      clearSavedDraftsForSlot, enableHttpMcp, extraMcpServers, fetchMcpStatus, mcpProfile, mcpStatus?.running,
      mountedRef, prompting, sandboxMode, selectedAgent, setAuthRequired, setBusy, setError, setMcpStatus,
      t, transcript, workspacePath,
    ],
  )

  const handleLoadHistorySession = useCallback(
    (sessionId: string, sessionCwd?: string | null) =>
      runLoadHistorySessionAction({
        sessionId, sessionCwd, prompting, busy, connected, mcpRunning: mcpStatus?.running, activeSlot, workspacePath,
        statusActiveSlot: status?.activeSlot, enableHttpMcp, mcpProfile,
        allowFullLegacy: allowWriterFullLegacy, extraMcpServers, additionalDirs, agent: selectedAgent, sandbox: sandboxMode, mountedRef, fetchMcpStatus,
        applyStatusSnapshot, applySessionCreated, setAuthRequired, setBusy,
        setError, setMcpStatus, t,
      }),
    [
      activeSlot, additionalDirs, allowWriterFullLegacy, applySessionCreated, applyStatusSnapshot, busy, connected, enableHttpMcp,
      extraMcpServers, fetchMcpStatus, mcpProfile, mcpStatus?.running, mountedRef, prompting, sandboxMode, selectedAgent, setAuthRequired, setBusy,
      setError, setMcpStatus, status?.activeSlot, t, workspacePath,
    ],
  )

  return {
    handleConnect,
    handleDisconnect,
    handleAuthenticate,
    handleNewSession,
    handleResumeSession,
    handleLoadHistorySession,
    handleConnectAndStart,
  }
}

function useAntigravityAcpPluginAndConfigHandlers(params: UseAntigravityAcpSessionActionsParams) {
  const {
    activeSessionId, activeSlot, fetchWriterPluginStatus, includeClaudeMd, mountedRef,
    pluginGlobalBusy, pluginSyncBusy, project, setConfigOptions, setError,
    setGlobalInstallResult, setPluginError, setPluginFeedback, setPluginGlobalBusy,
    setPluginSyncBusy, setWorkspacePath, setWriterPluginStatus, status, t, workspacePath,
  } = params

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
    (configId: string, value: string) => {
      persistSlotConfigChangePref({
        workspacePath,
        slot: activeSlot,
        configId,
        value,
        setSlotModelPref: useAntigravityAcpStore.getState().setSlotModelPref,
      })
      return runConfigChangeAction({
        configId, value, activeSessionId, activeSlot,
        statusActiveSlot: status?.activeSlot, setConfigOptions, setError,
      })
    },
    [activeSessionId, activeSlot, setConfigOptions, setError, status?.activeSlot, workspacePath],
  )

  return {
    handleSyncProjectWriterPlugin,
    handleInstallGlobalWriterPlugin,
    handlePickWorkspace,
    handleConfigChange,
  }
}

function useAntigravityAcpSlotAndPluginHandlers(
  params: UseAntigravityAcpSessionActionsParams,
  clearSavedDraftsForSlot: (slotTranscript: readonly { id: string }[]) => void,
) {
  const {
    activeSlot, allowWriterFullLegacy, appendSystemMessage, applySessionCreated,
    applyStatusSnapshot, busy, chapterNextChapter, connected, enableHttpMcp, extraMcpServers, fetchMcpStatus,
    i18n, mountedRef, project, promptInputRef, setActiveSlot, setAuthRequired,
    setBusy, setError, setMcpStatus, setSlotComposerText, slots, status, t, workspacePath,
  } = params
  const pluginAndConfig = useAntigravityAcpPluginAndConfigHandlers(params)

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
        supportsLoadSession: status?.supportsLoadSession,
        enableHttpMcp, extraMcpServers, language: i18n.language, mountedRef, promptInputRef,
        fetchMcpStatus, clearSavedDraftsForSlot, applyStatusSnapshot, applySessionCreated,
        appendSystemMessage, setActiveSlot, setAuthRequired, setBusy, setError,
        setMcpStatus, setSlotComposerText, t,
      }),
    [
      appendSystemMessage, applySessionCreated, applyStatusSnapshot, busy,
      clearSavedDraftsForSlot, connected, enableHttpMcp, extraMcpServers, fetchMcpStatus,
      i18n.language, mountedRef, project?.path, promptInputRef, setActiveSlot,
      setAuthRequired, setBusy, setError, setMcpStatus, setSlotComposerText,
      slots.reviewer.prompting, status?.httpMcpEnabled, status?.supportsLoadSession, t, workspacePath,
    ],
  )

  const handleHandOffReviewerToWriterSlot = useCallback(
    () =>
      runHandOffReviewerToWriterAction({
        connected, busy, writerPrompting: slots.writer.prompting, workspacePath,
        projectPath: project?.path, statusHttpMcpEnabled: status?.httpMcpEnabled,
        supportsLoadSession: status?.supportsLoadSession, enableHttpMcp,
        allowFullLegacy: allowWriterFullLegacy, extraMcpServers, language: i18n.language, mountedRef,
        promptInputRef, fetchMcpStatus, clearSavedDraftsForSlot, applyStatusSnapshot,
        applySessionCreated, appendSystemMessage, setActiveSlot, setAuthRequired,
        setBusy, setError, setMcpStatus, setSlotComposerText, t,
      }),
    [
      allowWriterFullLegacy, appendSystemMessage, applySessionCreated, applyStatusSnapshot, busy,
      clearSavedDraftsForSlot, connected, enableHttpMcp, extraMcpServers, fetchMcpStatus,
      i18n.language, mountedRef, project?.path, promptInputRef, setActiveSlot,
      setAuthRequired, setBusy, setError, setMcpStatus, setSlotComposerText,
      slots.writer.prompting, status?.httpMcpEnabled, status?.supportsLoadSession, t, workspacePath,
    ],
  )

  const handleHandOffArchitectToWriterSlot = useCallback(
    () =>
      runHandOffArchitectToWriterAction({
        connected, busy, writerPrompting: slots.writer.prompting, workspacePath,
        chapterNextChapter: chapterNextChapter ?? 1,
        statusHttpMcpEnabled: status?.httpMcpEnabled,
        supportsLoadSession: status?.supportsLoadSession, enableHttpMcp,
        allowFullLegacy: allowWriterFullLegacy, extraMcpServers, language: i18n.language, mountedRef,
        promptInputRef, fetchMcpStatus, clearSavedDraftsForSlot, applyStatusSnapshot,
        applySessionCreated, appendSystemMessage, setActiveSlot, setAuthRequired,
        setBusy, setError, setMcpStatus, setSlotComposerText, t,
      }),
    [
      allowWriterFullLegacy, appendSystemMessage, applySessionCreated, applyStatusSnapshot, busy,
      chapterNextChapter, clearSavedDraftsForSlot, connected, enableHttpMcp, extraMcpServers, fetchMcpStatus,
      i18n.language, mountedRef, promptInputRef, setActiveSlot,
      setAuthRequired, setBusy, setError, setMcpStatus, setSlotComposerText,
      slots.writer.prompting, status?.httpMcpEnabled, status?.supportsLoadSession, t, workspacePath,
    ],
  )

  const handlePrepareParallelAudit = useCallback(
    () =>
      runPrepareParallelAuditAction({
        connected, busy, reviewerPrompting: slots.reviewer.prompting, workspacePath,
        projectPath: project?.path, chapterNextChapter: chapterNextChapter ?? 1,
        statusHttpMcpEnabled: status?.httpMcpEnabled,
        supportsLoadSession: status?.supportsLoadSession, enableHttpMcp, extraMcpServers,
        language: i18n.language, mountedRef, promptInputRef, fetchMcpStatus,
        clearSavedDraftsForSlot, applyStatusSnapshot, applySessionCreated,
        appendSystemMessage, setActiveSlot, setAuthRequired, setBusy, setError,
        setMcpStatus, setSlotComposerText, t,
      }),
    [
      appendSystemMessage, applySessionCreated, applyStatusSnapshot, busy, chapterNextChapter,
      clearSavedDraftsForSlot, connected, enableHttpMcp, extraMcpServers, fetchMcpStatus, i18n.language, mountedRef,
      project?.path, promptInputRef, setActiveSlot, setAuthRequired, setBusy, setError, setMcpStatus,
      setSlotComposerText, slots.reviewer.prompting, status?.httpMcpEnabled,
      status?.supportsLoadSession, t, workspacePath,
    ],
  )

  return {
    handleSwitchSlot,
    handleHandOffToReviewerSlot,
    handleHandOffReviewerToWriterSlot,
    handleHandOffArchitectToWriterSlot,
    handlePrepareParallelAudit,
    ...pluginAndConfig,
  }
}

export function useAntigravityAcpSessionActions(params: UseAntigravityAcpSessionActionsParams) {
  const { applySessionCreated, activeSlot, setConfigOptions } = params
  const applySessionCreatedWithPrefs = useCallback(
    (
      res: AcpSessionResult,
      systemMessage?: string,
      slot?: AcpRoleSlotId,
      options?: { preserveTranscript?: boolean },
    ) => {
      if (options === undefined) {
        applySessionCreated(res, systemMessage, slot)
      } else {
        applySessionCreated(res, systemMessage, slot, options)
      }
      const targetSlot = slot ?? activeSlot
      const updated = useAntigravityAcpStore.getState().slots[targetSlot]
      if (updated?.sessionId && (updated.preferredModel || updated.preferredEffort)) {
        void reapplyPersistedSlotModelPrefs({
          sessionId: updated.sessionId,
          slot: targetSlot,
          slotArg: targetSlot,
          configOptions: updated.configOptions,
          preferredModel: updated.preferredModel,
          preferredEffort: updated.preferredEffort,
          setConfigOptions,
        })
      }
    },
    [activeSlot, applySessionCreated, setConfigOptions],
  )
  const wrappedParams: UseAntigravityAcpSessionActionsParams = {
    ...params,
    applySessionCreated: applySessionCreatedWithPrefs,
  }
  const mcpHandlers = useAntigravityAcpMcpHandlers(wrappedParams)
  const connectionHandlers = useAntigravityAcpConnectionHandlers(wrappedParams, mcpHandlers.clearSavedDraftsForSlot)
  const slotAndPluginHandlers = useAntigravityAcpSlotAndPluginHandlers(wrappedParams, mcpHandlers.clearSavedDraftsForSlot)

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
  attachContextMode?: AcpContextAttachMode
  beginPromptTurn: (userText: string, slot?: AcpRoleSlotId) => void
  bumpDataVersion: () => void
  chapterContext: InferredChapterContext
  composerText: string
  copiedTimerRef: RefObject<ReturnType<typeof setTimeout> | null>
  dismissDraftWriteBanner: (slot?: AcpRoleSlotId) => void
  dismissAllDraftWriteBanners?: () => void
  fileContent: string
  finishPromptTurn: (
    stopReason?: string | null,
    slot?: AcpRoleSlotId,
    usage?: AcpUsageStats | null,
  ) => void
  isNearBottomRef: RefObject<boolean>
  markRecentDraftWrite: (summary?: string, slot?: AcpRoleSlotId) => void
  mountedRef: RefObject<boolean>
  project: WikiState["project"]
  projectPathRef: RefObject<string>
  promptInputRef: RefObject<HTMLTextAreaElement | null>
  prompting: boolean
  recordSavedDraftForMessage?: (messageId: string, summary: string, slot?: AcpRoleSlotId) => void
  savingDraftMsgId: string | null
  selectedFile: string | null
  setActiveSettingsCategory: WikiState["setActiveSettingsCategory"]
  setActiveView: WikiState["setActiveView"]
  setAuthRequired: (required: boolean) => void
  setComposerText: (text: string) => void
  setCopiedMsgId: Dispatch<SetStateAction<string | null>>
  setError: (error: string | null) => void
  setFileTree: WikiState["setFileTree"]
  setSavedDraftMsgMap?: Dispatch<SetStateAction<Record<string, string>>>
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
    activeSessionId, activeSlot, attachContext, attachContextMode, beginPromptTurn, bumpDataVersion,
    chapterContext, composerText, copiedTimerRef, fileContent, finishPromptTurn,
    markRecentDraftWrite, mountedRef, project, promptInputRef, prompting,
    recordSavedDraftForMessage, savingDraftMsgId, selectedFile, setAuthRequired, setComposerText, setCopiedMsgId,
    setError, setSavedDraftMsgMap, setSavingDraftMsgId, setSlotComposerText,
    setSubmittingPermIds, status, t,
  } = params

  const handleSend = useCallback(
    () =>
      runSendAcpPromptAction({
        activeSlot, activeSessionId, composerText, prompting,
        statusActiveSlot: status?.activeSlot, attachContext, attachContextMode,
        projectPath: project?.path, selectedFile,
        fileContent, setSlotComposerText, beginPromptTurn, finishPromptTurn,
        setAuthRequired, setError,
      }),
    [
      activeSessionId, activeSlot, attachContext, attachContextMode, beginPromptTurn, composerText,
      fileContent, finishPromptTurn, project?.path, prompting, selectedFile, setAuthRequired,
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
    (requestId: string, optionId: string | null, confirmHighRiskOverride?: boolean) =>
      runPermissionDecisionAction({
        requestId,
        optionId,
        confirmHighRiskOverride,
        mountedRef,
        setError,
        setSubmittingPermIds,
      }),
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
    (msgId: string, text: string, customChapterNumber?: number | null) =>
      runSaveMessageAsDraftAction({
        msgId, text, projectPath: project?.path, savingDraftMsgId, activeSlot,
        activeSessionId, chapterNextChapter: chapterContext.nextChapter, customChapterNumber, mountedRef,
        bumpDataVersion, markRecentDraftWrite, setSavingDraftMsgId, setError,
        setSavedDraftMsgMap, recordSavedDraftForMessage, t,
      }),
    [
      activeSessionId, activeSlot, bumpDataVersion, chapterContext.nextChapter,
      markRecentDraftWrite, mountedRef, project?.path, recordSavedDraftForMessage, savingDraftMsgId,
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
    activeSlot, bumpDataVersion, dismissAllDraftWriteBanners, dismissDraftWriteBanner, isNearBottomRef,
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

  const openMcpSettings = useCallback(() => {
    setActiveSettingsCategory("mcp")
    setActiveView("settings")
  }, [setActiveSettingsCategory, setActiveView])

  const openWebSearchSettings = useCallback(() => {
    setActiveSettingsCategory("web-search")
    setActiveView("settings")
  }, [setActiveSettingsCategory, setActiveView])

  const openNovelExtractSettings = useCallback(() => {
    setActiveSettingsCategory("novel")
    setActiveView("settings")
  }, [setActiveSettingsCategory, setActiveView])

  const openModelRoutes = useCallback(() => {
    setActiveSettingsCategory("llm")
    setActiveView("settings")
  }, [setActiveSettingsCategory, setActiveView])

  const openMainControlDrafts = useCallback(() => {
    setMainControlTabHandoff("drafts", projectPathRef.current)
    setActiveView("wiki")
  }, [projectPathRef, setActiveView])

  const openMainControlGateRerun = useCallback(() => {
    setMainControlTabHandoff("live", projectPathRef.current)
    setActiveView("reviewCenter")
  }, [projectPathRef, setActiveView])

  const openMemoryCenter = useCallback(() => setActiveView("canonEditor"), [setActiveView])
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
        setSelectedFile, bumpDataVersion, dismissDraftWriteBanner, dismissAllDraftWriteBanners, setFileTree,
      }),
    [activeSlot, bumpDataVersion, dismissAllDraftWriteBanners, dismissDraftWriteBanner, mountedRef, projectPathRef, setFileTree, setSelectedFile],
  )

  return {
    handleTranscriptScroll,
    jumpToLatest,
    openExternalControlSettings,
    openMcpSettings,
    openWebSearchSettings,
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
