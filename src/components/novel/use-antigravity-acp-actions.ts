// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react"
import { invoke } from "@tauri-apps/api/core"
import type { i18n as I18nInstance, TFunction } from "i18next"
import { useAntigravityAcpStore, type AcpRoleSlotState } from "@/stores/antigravity-acp-store"
import type { AcpTranscriptItem } from "@/stores/antigravity-acp-store"
import type { WikiState } from "@/stores/wiki-store"
import { isTauri, pickDirectory } from "@/lib/platform"
import { refreshAdoptedProjectFileTree } from "@/lib/project-activation"
import { normalizePath } from "@/lib/path-utils"
import { toErrorMessage } from "@/lib/utils"
import {
  invalidateChapterCache,
  listChapterDrafts,
  readDraftChapterNumber,
  writeDraft,
} from "@/lib/novel"
import {
  authenticateAntigravityAcp,
  cancelAntigravityAcpTurn,
  connectAntigravityAcp,
  createAntigravityAcpSession,
  disconnectAntigravityAcp,
  getAntigravityAcpStatus,
  installGlobalWriterPlugin,
  isAcpAuthRequiredError,
  isWriterPluginStatus,
  loadAntigravityAcpSession,
  parseAcpConfigOptions,
  respondAntigravityAcpPermission,
  sendAntigravityAcpPrompt,
  setAntigravityAcpConfigOption,
  switchAntigravityAcpSlot,
  syncProjectWriterPlugin,
  type AcpConfigOption,
  type AcpEventPayload,
  type AcpRoleSlotId,
  type AcpSessionResult,
  type AcpStatusSnapshot,
  type McpToolProfile,
  type WriterPluginGlobalResult,
  type WriterPluginStatus,
} from "@/lib/antigravity-acp-client"
import { setMainControlTabHandoff } from "./main-control-handoff"
import type { InferredChapterContext } from "./antigravity-acp-quick-actions"
import {
  buildReviewerHandoffContextFromDrafts,
  buildReviewerHandoffPrompt,
  pruneSavedDraftMapForTranscript,
  resolveEffectiveSlotProfileArg,
  resolveSessionSlotArg,
} from "./antigravity-acp-handoff-helpers"
import {
  ACP_CONTEXT_MAX_CHARS,
  NEAR_BOTTOM_THRESHOLD_PX,
  inferDraftChapterName,
  truncateSurrogateSafe,
  type LocalMcpStatus,
} from "./antigravity-acp-view-helpers"

export interface UseAntigravityAcpSessionActionsParams {
  activeSessionId: string | null
  activeSlot: AcpRoleSlotId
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

export function useAntigravityAcpSessionActions(params: UseAntigravityAcpSessionActionsParams) {
  const {
    activeSessionId,
    activeSlot,
    appendSystemMessage,
    applySessionCreated,
    applyStatusSnapshot,
    busy,
    canConnect,
    connected,
    enableHttpMcp,
    fetchMcpStatus,
    fetchWriterPluginStatus,
    handleAcpEvent,
    i18n,
    includeClaudeMd,
    mcpBusy,
    mcpProfile,
    mountedRef,
    pluginGlobalBusy,
    pluginSyncBusy,
    project,
    promptInputRef,
    prompting,
    setActiveSlot,
    setAuthRequired,
    setBusy,
    setConfigOptions,
    setEnableHttpMcp,
    setError,
    setGlobalInstallResult,
    setMcpBusy,
    setMcpStatus,
    setPluginError,
    setPluginFeedback,
    setPluginGlobalBusy,
    setPluginSyncBusy,
    setSavedDraftMsgMap,
    setSlotComposerText,
    setWorkspacePath,
    setWriterPluginStatus,
    slots,
    status,
    t,
    transcript,
    workspacePath,
  } = params

  const handleStartLocalMcp = useCallback(
    async (scope: "project" | "read") => {
      if (!isTauri() || mcpBusy) return
      setMcpBusy(true)
      setError(null)
      try {
        await invoke<number>("mcp_server_start", { scope })
        const [nextMcp, nextStatus] = await Promise.all([
          fetchMcpStatus(),
          getAntigravityAcpStatus().catch(() => null),
        ])
        if (!mountedRef.current) return
        if (nextMcp) {
          setMcpStatus(nextMcp)
        }
        if (nextStatus) {
          applyStatusSnapshot(nextStatus)
        }
        if (!connected) {
          setEnableHttpMcp(true)
        }
      } catch (e) {
        if (mountedRef.current) setError(toErrorMessage(e))
      } finally {
        if (mountedRef.current) setMcpBusy(false)
      }
    },
    [applyStatusSnapshot, connected, fetchMcpStatus, mcpBusy, mountedRef, setEnableHttpMcp, setError, setMcpBusy, setMcpStatus],
  )

  const clearSavedDraftsForSlot = useCallback(
    (slotTranscript: readonly { id: string }[]) =>
      setSavedDraftMsgMap((prev) => pruneSavedDraftMapForTranscript(prev, slotTranscript)),
    [setSavedDraftMsgMap],
  )

  const handleRebuildSessionWithMcp = useCallback(async () => {
    if (prompting || busy) return
    const cwd = workspacePath.trim()
    if (!cwd) {
      setError(t("antigravityAcp.workspaceRequired"))
      return
    }
    const targetSlot = activeSlot
    const slotArg = resolveSessionSlotArg(targetSlot, status?.activeSlot)
    setBusy(true)
    setError(null)
    setEnableHttpMcp(true)
    try {
      if (!connected || !status?.httpMcpEnabled) {
        if (connected) {
          await disconnectAntigravityAcp()
        }
        const nextStatus = await connectAntigravityAcp({
          cwd,
          enableHttpMcp: true,
        })
        if (!mountedRef.current) return
        applyStatusSnapshot(nextStatus)
      }
      const res = await createAntigravityAcpSession(
        cwd,
        true,
        resolveEffectiveSlotProfileArg(targetSlot, mcpProfile),
        slotArg,
      )
      const [latestStatus, latestMcp] = await Promise.all([
        getAntigravityAcpStatus().catch(() => null),
        fetchMcpStatus(),
      ])
      if (!mountedRef.current) return
      if (latestStatus) applyStatusSnapshot(latestStatus)
      if (latestMcp) setMcpStatus(latestMcp)
      clearSavedDraftsForSlot(transcript)
      const sysMsg = res.attachedLocalMcp
        ? t("antigravityAcp.sessionStartedWithMcp", { sessionId: res.sessionId.slice(0, 8) })
        : t("antigravityAcp.sessionStarted", { sessionId: res.sessionId.slice(0, 8) })
      applySessionCreated(res, sysMsg, targetSlot)
    } catch (e) {
      const msg = toErrorMessage(e)
      if (isAcpAuthRequiredError(msg)) {
        setAuthRequired(true)
      }
      if (mountedRef.current) setError(msg)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [
    activeSlot,
    applySessionCreated,
    applyStatusSnapshot,
    busy,
    clearSavedDraftsForSlot,
    connected,
    fetchMcpStatus,
    mcpProfile,
    mountedRef,
    prompting,
    setAuthRequired,
    setBusy,
    setEnableHttpMcp,
    setError,
    setMcpStatus,
    status?.activeSlot,
    status?.httpMcpEnabled,
    t,
    transcript,
    workspacePath,
  ])

  const handleStartMcpAndRebuildSession = useCallback(async () => {
    if (!isTauri() || mcpBusy || busy || prompting) return
    const cwd = workspacePath.trim()
    if (!cwd) {
      setError(t("antigravityAcp.workspaceRequired"))
      return
    }
    const targetSlot = activeSlot
    const slotArg = resolveSessionSlotArg(targetSlot, status?.activeSlot)
    setMcpBusy(true)
    setBusy(true)
    setError(null)
    setEnableHttpMcp(true)
    try {
      await invoke<number>("mcp_server_start", { scope: "project" })
      if (!connected || !status?.httpMcpEnabled) {
        if (connected) {
          await disconnectAntigravityAcp()
        }
        const nextStatus = await connectAntigravityAcp({
          cwd,
          enableHttpMcp: true,
        })
        if (!mountedRef.current) return
        applyStatusSnapshot(nextStatus)
      }
      const res = await createAntigravityAcpSession(
        cwd,
        true,
        resolveEffectiveSlotProfileArg(targetSlot, mcpProfile),
        slotArg,
      )
      const [latestStatus, latestMcp] = await Promise.all([
        getAntigravityAcpStatus().catch(() => null),
        fetchMcpStatus(),
      ])
      if (!mountedRef.current) return
      if (latestStatus) applyStatusSnapshot(latestStatus)
      if (latestMcp) setMcpStatus(latestMcp)
      clearSavedDraftsForSlot(transcript)
      const sysMsg = res.attachedLocalMcp
        ? t("antigravityAcp.sessionStartedWithMcp", { sessionId: res.sessionId.slice(0, 8) })
        : t("antigravityAcp.sessionStarted", { sessionId: res.sessionId.slice(0, 8) })
      applySessionCreated(res, sysMsg, targetSlot)
    } catch (e) {
      const msg = toErrorMessage(e)
      if (isAcpAuthRequiredError(msg)) {
        setAuthRequired(true)
      }
      if (mountedRef.current) setError(msg)
    } finally {
      if (mountedRef.current) {
        setMcpBusy(false)
        setBusy(false)
      }
    }
  }, [
    activeSlot,
    applySessionCreated,
    applyStatusSnapshot,
    busy,
    clearSavedDraftsForSlot,
    connected,
    fetchMcpStatus,
    mcpBusy,
    mcpProfile,
    mountedRef,
    prompting,
    setAuthRequired,
    setBusy,
    setEnableHttpMcp,
    setError,
    setMcpBusy,
    setMcpStatus,
    status?.activeSlot,
    status?.httpMcpEnabled,
    t,
    transcript,
    workspacePath,
  ])

  const handleConnect = useCallback(async () => {
    setBusy(true)
    setError(null)
    setAuthRequired(false)
    try {
      const next = await connectAntigravityAcp({
        cwd: workspacePath.trim() || null,
        enableHttpMcp,
      })
      const latestMcp = await fetchMcpStatus()
      if (!mountedRef.current) return
      if (latestMcp) setMcpStatus(latestMcp)
      applyStatusSnapshot(next)
    } catch (e) {
      if (mountedRef.current) setError(toErrorMessage(e))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [applyStatusSnapshot, enableHttpMcp, fetchMcpStatus, mountedRef, setAuthRequired, setBusy, setError, setMcpStatus, workspacePath])

  const handleDisconnect = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      await disconnectAntigravityAcp()
      handleAcpEvent({ kind: "disconnected", reason: "user_disconnect" })
    } catch (e) {
      if (mountedRef.current) setError(toErrorMessage(e))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [handleAcpEvent, mountedRef, setBusy, setError])

  const handleAuthenticate = useCallback(
    async (methodId: string) => {
      setBusy(true)
      setError(null)
      try {
        await authenticateAntigravityAcp(methodId)
        setAuthRequired(false)
        appendSystemMessage(t("antigravityAcp.authCompleted", { method: methodId }))
      } catch (e) {
        if (mountedRef.current) setError(toErrorMessage(e))
      } finally {
        if (mountedRef.current) setBusy(false)
      }
    },
    [appendSystemMessage, mountedRef, setAuthRequired, setBusy, setError, t],
  )

  const handleNewSession = useCallback(async () => {
    if (prompting) return
    const cwd = workspacePath.trim()
    if (!cwd) {
      setError(t("antigravityAcp.workspaceRequired"))
      return
    }
    const targetSlot = activeSlot
    const slotArg = resolveSessionSlotArg(targetSlot, status?.activeSlot)
    setBusy(true)
    setError(null)
    try {
      const res = await createAntigravityAcpSession(
        cwd,
        enableHttpMcp,
        resolveEffectiveSlotProfileArg(targetSlot, mcpProfile),
        slotArg,
      )
      const latestMcp = await fetchMcpStatus()
      if (mountedRef.current) {
        if (latestMcp) {
          setMcpStatus(latestMcp)
        }
        clearSavedDraftsForSlot(transcript)
      }
      const sysMsg = res.attachedLocalMcp
        ? t("antigravityAcp.sessionStartedWithMcp", { sessionId: res.sessionId.slice(0, 8) })
        : t("antigravityAcp.sessionStarted", { sessionId: res.sessionId.slice(0, 8) })
      applySessionCreated(res, sysMsg, targetSlot)
    } catch (e) {
      const msg = toErrorMessage(e)
      if (isAcpAuthRequiredError(msg)) {
        setAuthRequired(true)
      }
      setError(msg)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [
    activeSlot,
    applySessionCreated,
    clearSavedDraftsForSlot,
    enableHttpMcp,
    fetchMcpStatus,
    mcpProfile,
    mountedRef,
    prompting,
    setAuthRequired,
    setBusy,
    setError,
    setMcpStatus,
    status?.activeSlot,
    t,
    transcript,
    workspacePath,
  ])

  const handleResumeSession = useCallback(async () => {
    if (prompting || busy) return
    const targetSlot = activeSlot
    const slotState = slots[targetSlot]
    const targetSid = slotState.resumableSessionId
    if (!targetSid) return
    const cwd = slotState.resumableCwd || workspacePath.trim()
    if (!cwd) {
      setError(t("antigravityAcp.workspaceRequired"))
      return
    }
    const slotArg = resolveSessionSlotArg(targetSlot, status?.activeSlot)
    const attachMcp = slotState.resumableAttachLocalMcp || enableHttpMcp
    const profileArg = resolveEffectiveSlotProfileArg(
      targetSlot,
      slotState.resumableMcpProfile ?? mcpProfile,
    )
    setBusy(true)
    setError(null)
    try {
      const res = await loadAntigravityAcpSession(targetSid, cwd, attachMcp, profileArg, slotArg)
      const [latestStatus, latestMcp] = await Promise.all([
        getAntigravityAcpStatus().catch(() => null),
        fetchMcpStatus(),
      ])
      if (mountedRef.current) {
        if (latestStatus) {
          applyStatusSnapshot(latestStatus)
        }
        if (latestMcp) {
          setMcpStatus(latestMcp)
        }
      }
      const sysMsg = t("antigravityAcp.sessionResumed", {
        sessionId: res.sessionId.slice(0, 8),
      })
      applySessionCreated(res, sysMsg, targetSlot, { preserveTranscript: true })
    } catch (e) {
      const msg = toErrorMessage(e)
      if (isAcpAuthRequiredError(msg)) {
        setAuthRequired(true)
      }
      if (mountedRef.current) setError(msg)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [
    activeSlot,
    applySessionCreated,
    applyStatusSnapshot,
    busy,
    enableHttpMcp,
    fetchMcpStatus,
    mcpProfile,
    mountedRef,
    prompting,
    setAuthRequired,
    setBusy,
    setError,
    setMcpStatus,
    slots,
    status?.activeSlot,
    t,
    workspacePath,
  ])

  const handleSwitchSlot = useCallback(
    async (targetSlot: AcpRoleSlotId) => {
      if (busy || targetSlot === activeSlot) return
      if (!connected) {
        setActiveSlot(targetSlot)
        return
      }
      setBusy(true)
      setError(null)
      try {
        const nextStatus = await switchAntigravityAcpSlot(targetSlot)
        if (!mountedRef.current) return
        if (nextStatus && typeof nextStatus === "object" && "connected" in nextStatus) {
          applyStatusSnapshot(nextStatus)
          if (useAntigravityAcpStore.getState().activeSlot !== targetSlot) {
            setActiveSlot(targetSlot)
          }
        } else {
          setActiveSlot(targetSlot)
        }
      } catch (e) {
        if (mountedRef.current) setError(toErrorMessage(e))
      } finally {
        if (mountedRef.current) setBusy(false)
      }
    },
    [activeSlot, applyStatusSnapshot, busy, connected, mountedRef, setActiveSlot, setBusy, setError],
  )

  const handleHandOffToReviewerSlot = useCallback(async () => {
    if (!connected || busy || slots.reviewer.prompting) return
    const cwd = workspacePath.trim()
    if (!cwd) {
      setError(t("antigravityAcp.workspaceRequired"))
      return
    }
    setBusy(true)
    setError(null)
    try {
      const projectPath = project?.path?.trim()
      const drafts = projectPath ? await listChapterDrafts(projectPath).catch(() => []) : []
      const reviewerSlot = useAntigravityAcpStore.getState().slots.reviewer
      let attachedLocalMcp = reviewerSlot.attachedLocalMcp

      if (reviewerSlot.sessionId && !reviewerSlot.localMcpStale) {
        const switched = await switchAntigravityAcpSlot("reviewer")
        if (!mountedRef.current) return
        if (switched && typeof switched === "object" && "connected" in switched) {
          applyStatusSnapshot(switched)
        }
        if (useAntigravityAcpStore.getState().activeSlot !== "reviewer") {
          setActiveSlot("reviewer")
        }
        attachedLocalMcp = useAntigravityAcpStore.getState().slots.reviewer.attachedLocalMcp
        appendSystemMessage(
          t("antigravityAcp.handoff.reviewerReused", {
            sessionId: reviewerSlot.sessionId.slice(0, 8),
          }),
          "reviewer",
        )
      } else {
        const attachLocalMcp = status?.httpMcpEnabled ?? enableHttpMcp
        const res = await createAntigravityAcpSession(cwd, attachLocalMcp, "reviewer", "reviewer")
        const latestMcp = await fetchMcpStatus()
        if (mountedRef.current) {
          if (latestMcp) setMcpStatus(latestMcp)
          clearSavedDraftsForSlot(reviewerSlot.transcript)
        }
        const sysMsg = res.attachedLocalMcp
          ? t("antigravityAcp.handoff.reviewerStarted", { sessionId: res.sessionId.slice(0, 8) })
          : t("antigravityAcp.handoff.reviewerStartedNoMcp", {
              sessionId: res.sessionId.slice(0, 8),
            })
        applySessionCreated(res, sysMsg, "reviewer")
        attachedLocalMcp = res.attachedLocalMcp
      }

      const handoffCtx = buildReviewerHandoffContextFromDrafts(
        drafts,
        useAntigravityAcpStore.getState().slots.writer.transcript,
        attachedLocalMcp,
        i18n.language,
      )
      setSlotComposerText("reviewer", buildReviewerHandoffPrompt(handoffCtx, i18n.language))
      if (mountedRef.current) promptInputRef.current?.focus()
    } catch (e) {
      const msg = toErrorMessage(e)
      if (isAcpAuthRequiredError(msg)) setAuthRequired(true)
      if (mountedRef.current) setError(msg)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [
    appendSystemMessage,
    applySessionCreated,
    applyStatusSnapshot,
    busy,
    clearSavedDraftsForSlot,
    connected,
    enableHttpMcp,
    fetchMcpStatus,
    i18n.language,
    mountedRef,
    project?.path,
    promptInputRef,
    setActiveSlot,
    setAuthRequired,
    setBusy,
    setError,
    setMcpStatus,
    setSlotComposerText,
    slots.reviewer.prompting,
    status?.httpMcpEnabled,
    t,
    workspacePath,
  ])

  const handleSyncProjectWriterPlugin = useCallback(async () => {
    const projectPath = project?.path?.trim()
    if (!isTauri() || !projectPath || pluginSyncBusy) return
    setPluginSyncBusy(true)
    setPluginError(null)
    setPluginFeedback(null)
    try {
      const res = await syncProjectWriterPlugin(projectPath, includeClaudeMd)
      if (!mountedRef.current) return
      if (isWriterPluginStatus(res?.status)) {
        setWriterPluginStatus(res.status)
      } else {
        await fetchWriterPluginStatus(false)
      }
      setPluginFeedback(
        t("antigravityAcp.writerPlugin.syncSuccess", {
          written: res?.writtenFiles?.length ?? 0,
          unchanged: res?.unchangedFiles?.length ?? 0,
        }),
      )
    } catch (e) {
      if (mountedRef.current) {
        setPluginError(toErrorMessage(e))
      }
    } finally {
      if (mountedRef.current) setPluginSyncBusy(false)
    }
  }, [fetchWriterPluginStatus, includeClaudeMd, mountedRef, pluginSyncBusy, project?.path, setPluginError, setPluginFeedback, setPluginSyncBusy, setWriterPluginStatus, t])

  const handleInstallGlobalWriterPlugin = useCallback(async () => {
    if (!isTauri() || pluginGlobalBusy) return
    setPluginGlobalBusy(true)
    setPluginError(null)
    setPluginFeedback(null)
    try {
      const res = await installGlobalWriterPlugin(false)
      if (!mountedRef.current) return
      setGlobalInstallResult(res)
      await fetchWriterPluginStatus(false)
      if (!mountedRef.current) return
      setPluginFeedback(
        t("antigravityAcp.writerPlugin.globalInstallSuccess", {
          path: res.installPath,
        }),
      )
    } catch (e) {
      if (mountedRef.current) {
        setPluginError(toErrorMessage(e))
      }
    } finally {
      if (mountedRef.current) setPluginGlobalBusy(false)
    }
  }, [fetchWriterPluginStatus, mountedRef, pluginGlobalBusy, setGlobalInstallResult, setPluginError, setPluginFeedback, setPluginGlobalBusy, t])

  const handleConnectAndStart = useCallback(async () => {
    if (!canConnect || prompting) return
    const cwd = workspacePath.trim()
    if (!cwd) {
      setError(t("antigravityAcp.workspaceRequired"))
      return
    }
    const targetSlot = activeSlot
    const slotArg = targetSlot === "writer" ? undefined : targetSlot
    setBusy(true)
    setError(null)
    setAuthRequired(false)
    try {
      const next = await connectAntigravityAcp({
        cwd,
        enableHttpMcp,
      })
      applyStatusSnapshot(next)

      const res = await createAntigravityAcpSession(
        cwd,
        enableHttpMcp,
        resolveEffectiveSlotProfileArg(targetSlot, mcpProfile),
        slotArg,
      )
      const latestMcp = await fetchMcpStatus()
      if (mountedRef.current) {
        if (latestMcp) {
          setMcpStatus(latestMcp)
        }
        clearSavedDraftsForSlot(transcript)
      }
      const sysMsg = res.attachedLocalMcp
        ? t("antigravityAcp.sessionStartedWithMcp", { sessionId: res.sessionId.slice(0, 8) })
        : t("antigravityAcp.sessionStarted", { sessionId: res.sessionId.slice(0, 8) })
      applySessionCreated(res, sysMsg, targetSlot)
    } catch (e) {
      const msg = toErrorMessage(e)
      if (isAcpAuthRequiredError(msg)) {
        setAuthRequired(true)
      }
      setError(msg)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [
    activeSlot,
    applySessionCreated,
    applyStatusSnapshot,
    canConnect,
    clearSavedDraftsForSlot,
    enableHttpMcp,
    fetchMcpStatus,
    mcpProfile,
    mountedRef,
    prompting,
    setAuthRequired,
    setBusy,
    setError,
    setMcpStatus,
    t,
    transcript,
    workspacePath,
  ])

  const handlePickWorkspace = useCallback(async () => {
    try {
      const picked = await pickDirectory()
      if (mountedRef.current && picked && picked.trim()) {
        setWorkspacePath(picked.trim())
      }
    } catch (e) {
      if (mountedRef.current) setError(toErrorMessage(e))
    }
  }, [mountedRef, setError, setWorkspacePath])

  const handleConfigChange = useCallback(
    async (configId: string, value: string) => {
      if (!activeSessionId) return
      const targetSlot = activeSlot
      const slotArg = resolveSessionSlotArg(targetSlot, status?.activeSlot)
      setError(null)
      try {
        const res = await setAntigravityAcpConfigOption(activeSessionId, configId, value, slotArg)
        const maybeUpdated =
          res &&
          typeof res === "object" &&
          Array.isArray((res as { configOptions?: unknown[] }).configOptions)
            ? parseAcpConfigOptions((res as { configOptions: unknown[] }).configOptions)
            : null
        if (maybeUpdated && maybeUpdated.length > 0) {
          setConfigOptions(maybeUpdated, targetSlot)
        } else {
          setConfigOptions(
            (prev) =>
              prev.map((opt) => (opt.id === configId ? { ...opt, currentValue: value } : opt)),
            targetSlot,
          )
        }
      } catch (e) {
        setError(toErrorMessage(e))
      }
    },
    [activeSessionId, activeSlot, setConfigOptions, setError, status?.activeSlot],
  )

  return {
    handleStartLocalMcp,
    clearSavedDraftsForSlot,
    handleRebuildSessionWithMcp,
    handleStartMcpAndRebuildSession,
    handleConnect,
    handleDisconnect,
    handleAuthenticate,
    handleNewSession,
    handleResumeSession,
    handleSwitchSlot,
    handleHandOffToReviewerSlot,
    handleSyncProjectWriterPlugin,
    handleInstallGlobalWriterPlugin,
    handleConnectAndStart,
    handlePickWorkspace,
    handleConfigChange,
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

export function useAntigravityAcpMessageActions(params: UseAntigravityAcpMessageActionsParams) {
  const {
    activeSessionId,
    activeSlot,
    attachContext,
    beginPromptTurn,
    bumpDataVersion,
    chapterContext,
    composerText,
    copiedTimerRef,
    dismissDraftWriteBanner,
    fileContent,
    finishPromptTurn,
    isNearBottomRef,
    markRecentDraftWrite,
    mountedRef,
    project,
    projectPathRef,
    promptInputRef,
    prompting,
    savingDraftMsgId,
    selectedFile,
    setActiveSettingsCategory,
    setActiveView,
    setAuthRequired,
    setComposerText,
    setCopiedMsgId,
    setError,
    setFileTree,
    setSavedDraftMsgMap,
    setSavingDraftMsgId,
    setSelectedFile,
    setShowJumpToLatest,
    setSlotComposerText,
    setSnapshotIngestOpen,
    setSnapshotIngestPreset,
    setSubmittingPermIds,
    status,
    t,
    transcript,
    transcriptRef,
  } = params

  const handleSend = useCallback(async () => {
    const sendSlot = activeSlot
    const sendSessionId = activeSessionId
    const text = composerText.trim()
    if (!text || !sendSessionId || prompting) return
    const slotArg = resolveSessionSlotArg(sendSlot, status?.activeSlot)
    setSlotComposerText(sendSlot, "")
    beginPromptTurn(text, sendSlot)

    let stopReason: string | null = null
    try {
      const snippet =
        attachContext && selectedFile && fileContent
          ? truncateSurrogateSafe(fileContent, ACP_CONTEXT_MAX_CHARS).text
          : null
      const result = await sendAntigravityAcpPrompt({
        sessionId: sendSessionId,
        text,
        contextTitle: snippet ? selectedFile : null,
        contextText: snippet,
        ...(slotArg ? { slot: slotArg } : {}),
      })
      stopReason = result?.stopReason ?? null
    } catch (e) {
      const msg = toErrorMessage(e)
      if (isAcpAuthRequiredError(msg)) {
        setAuthRequired(true)
      }
      setError(msg)
    } finally {
      finishPromptTurn(stopReason, sendSlot)
    }
  }, [
    activeSessionId,
    activeSlot,
    attachContext,
    beginPromptTurn,
    composerText,
    fileContent,
    finishPromptTurn,
    prompting,
    selectedFile,
    setAuthRequired,
    setError,
    setSlotComposerText,
    status?.activeSlot,
  ])

  const handleCancel = useCallback(async () => {
    if (!activeSessionId) return
    const slotArg = resolveSessionSlotArg(activeSlot, status?.activeSlot)
    try {
      await cancelAntigravityAcpTurn(activeSessionId, slotArg)
    } catch (e) {
      if (mountedRef.current) setError(toErrorMessage(e))
    }
  }, [activeSessionId, activeSlot, mountedRef, setError, status?.activeSlot])

  const handlePermissionDecision = useCallback(
    async (requestId: string, optionId: string | null) => {
      setError(null)
      const choiceKey = optionId ?? "__cancel__"
      setSubmittingPermIds((prev) => ({ ...prev, [requestId]: choiceKey }))
      try {
        await respondAntigravityAcpPermission(requestId, optionId)
      } catch (e) {
        if (mountedRef.current) setError(toErrorMessage(e))
      } finally {
        if (mountedRef.current) {
          setSubmittingPermIds((prev) => {
            const copy = { ...prev }
            delete copy[requestId]
            return copy
          })
        }
      }
    },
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
    async (msgId: string, text: string) => {
      const projectPath = project?.path?.trim()
      if (!projectPath) {
        setError(t("antigravityAcp.saveAsDraftNoProject"))
        return
      }
      const body = text.trim()
      if (!body || savingDraftMsgId === msgId) return
      const saveSlot = activeSlot
      setSavingDraftMsgId(msgId)
      setError(null)
      try {
        let fallbackChapter = chapterContext.nextChapter
        try {
          const existingDrafts = await listChapterDrafts(projectPath)
          const maxDraftOrdinal = existingDrafts.reduce((max, draft) => {
            if (draft.status === "saved" || draft.status === "failed") return max
            const ord = readDraftChapterNumber(draft.chapterName) ?? null
            return ord !== null && ord > max ? ord : max
          }, 0)
          if (maxDraftOrdinal >= fallbackChapter) {
            fallbackChapter = maxDraftOrdinal + 1
          }
        } catch {
          // Fall back cleanly to inferred nextChapter when listing fails.
        }
        const chapterName = inferDraftChapterName(body, fallbackChapter, (ch) =>
          t("antigravityAcp.defaultChapterName", { chapter: ch }),
        )
        await writeDraft(projectPath, chapterName, body, {
          sourceConversationId: activeSessionId ? `acp:${activeSessionId}` : "acp:panel",
          sourceMessageId: msgId,
        })
        if (!mountedRef.current) return
        bumpDataVersion()
        markRecentDraftWrite(t("antigravityAcp.savedAsDraft", { chapter: chapterName }), saveSlot)
        setSavedDraftMsgMap((prev) => ({ ...prev, [msgId]: chapterName }))
      } catch (e) {
        if (mountedRef.current) {
          setError(t("antigravityAcp.saveAsDraftFailed", { error: toErrorMessage(e) }))
        }
      } finally {
        if (mountedRef.current) {
          setSavingDraftMsgId((prev) => (prev === msgId ? null : prev))
        }
      }
    },
    [
      activeSessionId,
      activeSlot,
      bumpDataVersion,
      chapterContext.nextChapter,
      markRecentDraftWrite,
      mountedRef,
      project?.path,
      savingDraftMsgId,
      setError,
      setSavedDraftMsgMap,
      setSavingDraftMsgId,
      t,
    ],
  )

  const handleCopyMessage = useCallback(
    async (msgId: string, text: string) => {
      try {
        await navigator.clipboard.writeText(text)
        if (!mountedRef.current) return
        setCopiedMsgId(msgId)
        if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = setTimeout(() => {
          copiedTimerRef.current = null
          if (mountedRef.current) setCopiedMsgId(null)
        }, 1500)
      } catch (e) {
        if (mountedRef.current) setError(toErrorMessage(e))
      }
    },
    [copiedTimerRef, mountedRef, setCopiedMsgId, setError],
  )

  const handleTranscriptScroll = useCallback(() => {
    const el = transcriptRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distanceFromBottom <= NEAR_BOTTOM_THRESHOLD_PX
    isNearBottomRef.current = nearBottom
    setShowJumpToLatest(!nearBottom && transcript.length > 0)
  }, [isNearBottomRef, setShowJumpToLatest, transcript.length, transcriptRef])

  const jumpToLatest = useCallback(() => {
    const el = transcriptRef.current
    if (el) {
      el.scrollTop = el.scrollHeight
    }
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

  const openMainControlDrafts = useCallback(() => {
    setMainControlTabHandoff("drafts")
    setActiveView("mainControl")
  }, [setActiveView])

  const openMainControlGateRerun = useCallback(() => {
    setMainControlTabHandoff("live")
    setActiveView("mainControl")
  }, [setActiveView])

  const openMemoryCenter = useCallback(() => {
    setActiveView("lint")
  }, [setActiveView])

  const openReviewCenter = useCallback(() => {
    setActiveView("reviewCenter")
  }, [setActiveView])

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

  const handleSnapshotIngestOpenChange = useCallback((nextOpen: boolean) => {
    setSnapshotIngestOpen(nextOpen)
    if (!nextOpen) {
      setSnapshotIngestPreset(null)
    }
  }, [setSnapshotIngestOpen, setSnapshotIngestPreset])

  const handleDraftAdopted = useCallback(
    (formalChapterPath: string) => {
      if (!mountedRef.current) return
      setSelectedFile?.(normalizePath(formalChapterPath))
      bumpDataVersion?.()
      dismissDraftWriteBanner(activeSlot)
      const currentRoot = normalizePath(projectPathRef.current).trim()
      if (!currentRoot) return
      invalidateChapterCache(currentRoot)
      void refreshAdoptedProjectFileTree({
        targetRoot: currentRoot,
        getActiveProjectPath: () => projectPathRef.current,
        isMounted: () => mountedRef.current,
        setFileTree,
        isDesktop: isTauri,
      })
    },
    [activeSlot, bumpDataVersion, dismissDraftWriteBanner, mountedRef, projectPathRef, setFileTree, setSelectedFile],
  )

  return {
    handleSend,
    handleCancel,
    handlePermissionDecision,
    handleSelectQuickActionPrompt,
    handleSaveMessageAsDraft,
    handleCopyMessage,
    handleTranscriptScroll,
    jumpToLatest,
    openExternalControlSettings,
    openNovelExtractSettings,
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
