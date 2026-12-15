// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import type { Dispatch, RefObject, SetStateAction } from "react"
import { invoke } from "@tauri-apps/api/core"
import type { TFunction } from "i18next"
import { useAntigravityAcpStore, type AcpRoleSlotState } from "@/stores/antigravity-acp-store"
import type { AcpTranscriptItem } from "@/stores/antigravity-acp-store"
import type { WikiState } from "@/stores/wiki-store"
import { isTauri, pickDirectory } from "@/lib/platform"
import { refreshAdoptedProjectFileTree } from "@/lib/project-activation"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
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
import {
  buildReviewerHandoffContextFromDrafts,
  buildReviewerHandoffPrompt,
  resolveEffectiveSlotProfileArg,
  resolveSessionSlotArg,
} from "./antigravity-acp-handoff-helpers"
import {
  ACP_CONTEXT_MAX_CHARS,
  inferDraftChapterName,
  truncateSurrogateSafe,
  type LocalMcpStatus,
} from "./antigravity-acp-view-helpers"

export async function runStartLocalMcpAction(params: {
  scope: "project" | "read"
  mcpBusy: boolean
  connected: boolean
  mountedRef: RefObject<boolean>
  fetchMcpStatus: () => Promise<LocalMcpStatus | null>
  applyStatusSnapshot: (st: AcpStatusSnapshot) => void
  setMcpBusy: Dispatch<SetStateAction<boolean>>
  setError: (error: string | null) => void
  setMcpStatus: Dispatch<SetStateAction<LocalMcpStatus | null>>
  setEnableHttpMcp: Dispatch<SetStateAction<boolean>>
}) {
  const {
    scope, mcpBusy, connected, mountedRef, fetchMcpStatus,
    applyStatusSnapshot, setMcpBusy, setError, setMcpStatus, setEnableHttpMcp,
  } = params
  if (!isTauri() || mcpBusy) return
  setMcpBusy(true)
  setError(null)
  try {
    await invoke<number>("mcp_server_start", { scope })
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
    if (!connected) setEnableHttpMcp(true)
  } catch (e) {
    if (mountedRef.current) setError(toErrorMessage(e))
  } finally {
    if (mountedRef.current) setMcpBusy(false)
  }
}

export async function runRebuildSessionWithMcpAction(params: {
  startLocalMcpFirst: boolean
  activeSlot: AcpRoleSlotId
  applySessionCreated: (
    res: AcpSessionResult,
    systemMessage?: string,
    slot?: AcpRoleSlotId,
    options?: { preserveTranscript?: boolean },
  ) => void
  applyStatusSnapshot: (st: AcpStatusSnapshot) => void
  busy: boolean
  clearSavedDraftsForSlot: (slotTranscript: readonly { id: string }[]) => void
  connected: boolean
  fetchMcpStatus: () => Promise<LocalMcpStatus | null>
  mcpBusy?: boolean
  mcpProfile: McpToolProfile
  mountedRef: RefObject<boolean>
  prompting: boolean
  setAuthRequired: (required: boolean) => void
  setBusy: Dispatch<SetStateAction<boolean>>
  setEnableHttpMcp: Dispatch<SetStateAction<boolean>>
  setError: (error: string | null) => void
  setMcpBusy?: Dispatch<SetStateAction<boolean>>
  setMcpStatus: Dispatch<SetStateAction<LocalMcpStatus | null>>
  statusActiveSlot: AcpRoleSlotId | undefined
  statusHttpMcpEnabled: boolean | undefined
  allowFullLegacy?: boolean
  t: TFunction
  transcript: AcpTranscriptItem[]
  workspacePath: string
}) {
  const {
    startLocalMcpFirst, activeSlot, allowFullLegacy, applySessionCreated, applyStatusSnapshot,
    busy, clearSavedDraftsForSlot, connected, fetchMcpStatus, mcpBusy, mcpProfile,
    mountedRef, prompting, setAuthRequired, setBusy, setEnableHttpMcp, setError,
    setMcpBusy, setMcpStatus, statusActiveSlot, statusHttpMcpEnabled, t, transcript, workspacePath,
  } = params
  if (startLocalMcpFirst) {
    if (!isTauri() || mcpBusy || busy || prompting) return
  } else if (prompting || busy) {
    return
  }
  const cwd = workspacePath.trim()
  if (!cwd) {
    setError(t("antigravityAcp.workspaceRequired"))
    return
  }
  const targetSlot = activeSlot
  const slotArg = resolveSessionSlotArg(targetSlot, statusActiveSlot)
  if (startLocalMcpFirst) setMcpBusy?.(true)
  setBusy(true)
  setError(null)
  setEnableHttpMcp(true)
  try {
    if (startLocalMcpFirst) {
      await invoke<number>("mcp_server_start", { scope: "project" })
    }
    if (!connected || !statusHttpMcpEnabled) {
      if (connected) await disconnectAntigravityAcp()
      const nextStatus = await connectAntigravityAcp({ cwd, enableHttpMcp: true })
      if (!mountedRef.current) return
      applyStatusSnapshot(nextStatus)
    }
    const effectiveAllowFullLegacy =
      targetSlot === "writer" && Boolean(allowFullLegacy) && mcpProfile === "full-legacy"
    const profileArg = resolveEffectiveSlotProfileArg(targetSlot, mcpProfile, effectiveAllowFullLegacy)
    const res = effectiveAllowFullLegacy
      ? await createAntigravityAcpSession(cwd, true, profileArg, slotArg, true)
      : await createAntigravityAcpSession(cwd, true, profileArg, slotArg)
    const [latestStatus, latestMcp] = await Promise.all([
      getAntigravityAcpStatus().catch((err: unknown) => {
        console.warn("[antigravity-acp] getAntigravityAcpStatus failed:", err)
        return null
      }),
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
    if (isAcpAuthRequiredError(msg)) setAuthRequired(true)
    if (mountedRef.current) setError(msg)
  } finally {
    if (mountedRef.current) {
      if (startLocalMcpFirst) setMcpBusy?.(false)
      setBusy(false)
    }
  }
}

export async function runConnectAcpAction(params: {
  workspacePath: string
  enableHttpMcp: boolean
  mountedRef: RefObject<boolean>
  fetchMcpStatus: () => Promise<LocalMcpStatus | null>
  applyStatusSnapshot: (st: AcpStatusSnapshot) => void
  setBusy: Dispatch<SetStateAction<boolean>>
  setError: (error: string | null) => void
  setAuthRequired: (required: boolean) => void
  setMcpStatus: Dispatch<SetStateAction<LocalMcpStatus | null>>
}) {
  const {
    workspacePath, enableHttpMcp, mountedRef, fetchMcpStatus,
    applyStatusSnapshot, setBusy, setError, setAuthRequired, setMcpStatus,
  } = params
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
}

export async function runDisconnectAcpAction(params: {
  mountedRef: RefObject<boolean>
  handleAcpEvent: (evt: AcpEventPayload) => void
  setBusy: Dispatch<SetStateAction<boolean>>
  setError: (error: string | null) => void
}) {
  const { mountedRef, handleAcpEvent, setBusy, setError } = params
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
}

export async function runAuthenticateAcpAction(params: {
  methodId: string
  mountedRef: RefObject<boolean>
  appendSystemMessage: (text: string, slot?: AcpRoleSlotId) => void
  setAuthRequired: (required: boolean) => void
  setBusy: Dispatch<SetStateAction<boolean>>
  setError: (error: string | null) => void
  t: TFunction
}) {
  const { methodId, mountedRef, appendSystemMessage, setAuthRequired, setBusy, setError, t } = params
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
}

export async function runNewSessionAction(params: {
  prompting: boolean
  workspacePath: string
  activeSlot: AcpRoleSlotId
  statusActiveSlot: AcpRoleSlotId | undefined
  enableHttpMcp: boolean
  mcpProfile: McpToolProfile
  allowFullLegacy?: boolean
  mountedRef: RefObject<boolean>
  transcript: AcpTranscriptItem[]
  fetchMcpStatus: () => Promise<LocalMcpStatus | null>
  clearSavedDraftsForSlot: (slotTranscript: readonly { id: string }[]) => void
  applySessionCreated: (
    res: AcpSessionResult,
    systemMessage?: string,
    slot?: AcpRoleSlotId,
    options?: { preserveTranscript?: boolean },
  ) => void
  setAuthRequired: (required: boolean) => void
  setBusy: Dispatch<SetStateAction<boolean>>
  setError: (error: string | null) => void
  setMcpStatus: Dispatch<SetStateAction<LocalMcpStatus | null>>
  t: TFunction
}) {
  const {
    prompting, workspacePath, activeSlot, statusActiveSlot, enableHttpMcp,
    mcpProfile, allowFullLegacy, mountedRef, transcript, fetchMcpStatus, clearSavedDraftsForSlot,
    applySessionCreated, setAuthRequired, setBusy, setError, setMcpStatus, t,
  } = params
  if (prompting) return
  const cwd = workspacePath.trim()
  if (!cwd) {
    setError(t("antigravityAcp.workspaceRequired"))
    return
  }
  const targetSlot = activeSlot
  const slotArg = resolveSessionSlotArg(targetSlot, statusActiveSlot)
  setBusy(true)
  setError(null)
  try {
    const effectiveAllowFullLegacy =
      targetSlot === "writer" && Boolean(allowFullLegacy) && mcpProfile === "full-legacy"
    const profileArg = resolveEffectiveSlotProfileArg(targetSlot, mcpProfile, effectiveAllowFullLegacy)
    const res = effectiveAllowFullLegacy
      ? await createAntigravityAcpSession(cwd, enableHttpMcp, profileArg, slotArg, true)
      : await createAntigravityAcpSession(cwd, enableHttpMcp, profileArg, slotArg)
    const latestMcp = await fetchMcpStatus()
    if (mountedRef.current) {
      if (latestMcp) setMcpStatus(latestMcp)
      clearSavedDraftsForSlot(transcript)
    }
    const sysMsg = res.attachedLocalMcp
      ? t("antigravityAcp.sessionStartedWithMcp", { sessionId: res.sessionId.slice(0, 8) })
      : t("antigravityAcp.sessionStarted", { sessionId: res.sessionId.slice(0, 8) })
    applySessionCreated(res, sysMsg, targetSlot)
  } catch (e) {
    const msg = toErrorMessage(e)
    if (isAcpAuthRequiredError(msg)) setAuthRequired(true)
    setError(msg)
  } finally {
    if (mountedRef.current) setBusy(false)
  }
}

export async function runResumeSessionAction(params: {
  prompting: boolean
  busy: boolean
  activeSlot: AcpRoleSlotId
  slots: Record<AcpRoleSlotId, AcpRoleSlotState>
  workspacePath: string
  statusActiveSlot: AcpRoleSlotId | undefined
  enableHttpMcp: boolean
  mcpProfile: McpToolProfile
  allowFullLegacy?: boolean
  mountedRef: RefObject<boolean>
  fetchMcpStatus: () => Promise<LocalMcpStatus | null>
  applyStatusSnapshot: (st: AcpStatusSnapshot) => void
  applySessionCreated: (
    res: AcpSessionResult,
    systemMessage?: string,
    slot?: AcpRoleSlotId,
    options?: { preserveTranscript?: boolean },
  ) => void
  setAuthRequired: (required: boolean) => void
  setBusy: Dispatch<SetStateAction<boolean>>
  setError: (error: string | null) => void
  setMcpStatus: Dispatch<SetStateAction<LocalMcpStatus | null>>
  t: TFunction
}) {
  const {
    prompting, busy, activeSlot, slots, workspacePath, statusActiveSlot,
    enableHttpMcp, mcpProfile, allowFullLegacy, mountedRef, fetchMcpStatus, applyStatusSnapshot,
    applySessionCreated, setAuthRequired, setBusy, setError, setMcpStatus, t,
  } = params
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
  const slotArg = resolveSessionSlotArg(targetSlot, statusActiveSlot)
  const attachMcp = slotState.resumableAttachLocalMcp || enableHttpMcp
  const requestedProfile = slotState.resumableMcpProfile ?? mcpProfile
  const effectiveAllowFullLegacy =
    targetSlot === "writer" && Boolean(allowFullLegacy) && requestedProfile === "full-legacy"
  const profileArg = resolveEffectiveSlotProfileArg(
    targetSlot,
    requestedProfile,
    effectiveAllowFullLegacy,
  )
  setBusy(true)
  setError(null)
  try {
    const res = effectiveAllowFullLegacy
      ? await loadAntigravityAcpSession(targetSid, cwd, attachMcp, profileArg, slotArg, true)
      : await loadAntigravityAcpSession(targetSid, cwd, attachMcp, profileArg, slotArg)
    const [latestStatus, latestMcp] = await Promise.all([
      getAntigravityAcpStatus().catch((err: unknown) => {
        console.warn("[antigravity-acp] getAntigravityAcpStatus failed:", err)
        return null
      }),
      fetchMcpStatus(),
    ])
    if (mountedRef.current) {
      if (latestStatus) applyStatusSnapshot(latestStatus)
      if (latestMcp) setMcpStatus(latestMcp)
    }
    const sysMsg = t("antigravityAcp.sessionResumed", {
      sessionId: res.sessionId.slice(0, 8),
    })
    applySessionCreated(res, sysMsg, targetSlot, { preserveTranscript: true })
  } catch (e) {
    const msg = toErrorMessage(e)
    if (isAcpAuthRequiredError(msg)) setAuthRequired(true)
    if (mountedRef.current) setError(msg)
  } finally {
    if (mountedRef.current) setBusy(false)
  }
}

export async function runSwitchSlotAction(params: {
  targetSlot: AcpRoleSlotId
  busy: boolean
  activeSlot: AcpRoleSlotId
  connected: boolean
  mountedRef: RefObject<boolean>
  applyStatusSnapshot: (st: AcpStatusSnapshot) => void
  setActiveSlot: (slot: AcpRoleSlotId) => void
  setBusy: Dispatch<SetStateAction<boolean>>
  setError: (error: string | null) => void
}) {
  const { targetSlot, busy, activeSlot, connected, mountedRef, applyStatusSnapshot, setActiveSlot, setBusy, setError } = params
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
}

export async function runHandOffToReviewerAction(params: {
  connected: boolean
  busy: boolean
  reviewerPrompting: boolean
  workspacePath: string
  projectPath: string | undefined
  statusHttpMcpEnabled: boolean | undefined
  enableHttpMcp: boolean
  language: string
  mountedRef: RefObject<boolean>
  promptInputRef: RefObject<HTMLTextAreaElement | null>
  fetchMcpStatus: () => Promise<LocalMcpStatus | null>
  clearSavedDraftsForSlot: (slotTranscript: readonly { id: string }[]) => void
  applyStatusSnapshot: (st: AcpStatusSnapshot) => void
  applySessionCreated: (
    res: AcpSessionResult,
    systemMessage?: string,
    slot?: AcpRoleSlotId,
    options?: { preserveTranscript?: boolean },
  ) => void
  appendSystemMessage: (text: string, slot?: AcpRoleSlotId) => void
  setActiveSlot: (slot: AcpRoleSlotId) => void
  setAuthRequired: (required: boolean) => void
  setBusy: Dispatch<SetStateAction<boolean>>
  setError: (error: string | null) => void
  setMcpStatus: Dispatch<SetStateAction<LocalMcpStatus | null>>
  setSlotComposerText: (slot: AcpRoleSlotId, text: string) => void
  t: TFunction
}) {
  const {
    connected, busy, reviewerPrompting, workspacePath, projectPath,
    statusHttpMcpEnabled, enableHttpMcp, language, mountedRef, promptInputRef,
    fetchMcpStatus, clearSavedDraftsForSlot, applyStatusSnapshot, applySessionCreated,
    appendSystemMessage, setActiveSlot, setAuthRequired, setBusy, setError,
    setMcpStatus, setSlotComposerText, t,
  } = params
  if (!connected || busy || reviewerPrompting) return
  const cwd = workspacePath.trim()
  if (!cwd) {
    setError(t("antigravityAcp.workspaceRequired"))
    return
  }
  setBusy(true)
  setError(null)
  try {
    const trimmedProjectPath = projectPath?.trim()
    const drafts = trimmedProjectPath
      ? await listChapterDrafts(trimmedProjectPath).catch((err: unknown) => {
          console.warn("[antigravity-acp] listChapterDrafts failed:", err)
          return []
        })
      : []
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
      const attachLocalMcp = statusHttpMcpEnabled ?? enableHttpMcp
      const res = await createAntigravityAcpSession(cwd, attachLocalMcp, "reviewer", "reviewer")
      const latestMcp = await fetchMcpStatus()
      if (mountedRef.current) {
        if (latestMcp) setMcpStatus(latestMcp)
        clearSavedDraftsForSlot(reviewerSlot.transcript)
      }
      const sysMsg = res.attachedLocalMcp
        ? t("antigravityAcp.handoff.reviewerStarted", { sessionId: res.sessionId.slice(0, 8) })
        : t("antigravityAcp.handoff.reviewerStartedNoMcp", { sessionId: res.sessionId.slice(0, 8) })
      applySessionCreated(res, sysMsg, "reviewer")
      attachedLocalMcp = res.attachedLocalMcp
    }

    const handoffCtx = buildReviewerHandoffContextFromDrafts(
      drafts,
      useAntigravityAcpStore.getState().slots.writer.transcript,
      attachedLocalMcp,
      language,
    )
    setSlotComposerText("reviewer", buildReviewerHandoffPrompt(handoffCtx, language))
    if (mountedRef.current) promptInputRef.current?.focus()
  } catch (e) {
    const msg = toErrorMessage(e)
    if (isAcpAuthRequiredError(msg)) setAuthRequired(true)
    if (mountedRef.current) setError(msg)
  } finally {
    if (mountedRef.current) setBusy(false)
  }
}

export async function runSyncProjectWriterPluginAction(params: {
  projectPath: string | undefined
  pluginSyncBusy: boolean
  includeClaudeMd: boolean
  mountedRef: RefObject<boolean>
  fetchWriterPluginStatus: (syncClaudeMdDefault?: boolean) => Promise<void>
  setPluginSyncBusy: Dispatch<SetStateAction<boolean>>
  setPluginError: Dispatch<SetStateAction<string | null>>
  setPluginFeedback: Dispatch<SetStateAction<string | null>>
  setWriterPluginStatus: Dispatch<SetStateAction<WriterPluginStatus | null>>
  t: TFunction
}) {
  const {
    projectPath, pluginSyncBusy, includeClaudeMd, mountedRef, fetchWriterPluginStatus,
    setPluginSyncBusy, setPluginError, setPluginFeedback, setWriterPluginStatus, t,
  } = params
  const trimmed = projectPath?.trim()
  if (!isTauri() || !trimmed || pluginSyncBusy) return
  setPluginSyncBusy(true)
  setPluginError(null)
  setPluginFeedback(null)
  try {
    const res = await syncProjectWriterPlugin(trimmed, includeClaudeMd)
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
    if (mountedRef.current) setPluginError(toErrorMessage(e))
  } finally {
    if (mountedRef.current) setPluginSyncBusy(false)
  }
}

export async function runInstallGlobalWriterPluginAction(params: {
  pluginGlobalBusy: boolean
  mountedRef: RefObject<boolean>
  fetchWriterPluginStatus: (syncClaudeMdDefault?: boolean) => Promise<void>
  setPluginGlobalBusy: Dispatch<SetStateAction<boolean>>
  setPluginError: Dispatch<SetStateAction<string | null>>
  setPluginFeedback: Dispatch<SetStateAction<string | null>>
  setGlobalInstallResult: Dispatch<SetStateAction<WriterPluginGlobalResult | null>>
  t: TFunction
}) {
  const {
    pluginGlobalBusy, mountedRef, fetchWriterPluginStatus,
    setPluginGlobalBusy, setPluginError, setPluginFeedback, setGlobalInstallResult, t,
  } = params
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
    if (mountedRef.current) setPluginError(toErrorMessage(e))
  } finally {
    if (mountedRef.current) setPluginGlobalBusy(false)
  }
}

export async function runConnectAndStartAction(params: {
  canConnect: boolean
  prompting: boolean
  workspacePath: string
  activeSlot: AcpRoleSlotId
  enableHttpMcp: boolean
  mcpProfile: McpToolProfile
  allowFullLegacy?: boolean
  mountedRef: RefObject<boolean>
  transcript: AcpTranscriptItem[]
  fetchMcpStatus: () => Promise<LocalMcpStatus | null>
  clearSavedDraftsForSlot: (slotTranscript: readonly { id: string }[]) => void
  applyStatusSnapshot: (st: AcpStatusSnapshot) => void
  applySessionCreated: (
    res: AcpSessionResult,
    systemMessage?: string,
    slot?: AcpRoleSlotId,
    options?: { preserveTranscript?: boolean },
  ) => void
  setBusy: Dispatch<SetStateAction<boolean>>
  setError: (error: string | null) => void
  setAuthRequired: (required: boolean) => void
  setMcpStatus: Dispatch<SetStateAction<LocalMcpStatus | null>>
  t: TFunction
}) {
  const {
    canConnect, prompting, workspacePath, activeSlot, enableHttpMcp, mcpProfile, allowFullLegacy,
    mountedRef, transcript, fetchMcpStatus, clearSavedDraftsForSlot, applyStatusSnapshot,
    applySessionCreated, setBusy, setError, setAuthRequired, setMcpStatus, t,
  } = params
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
    const next = await connectAntigravityAcp({ cwd, enableHttpMcp })
    applyStatusSnapshot(next)

    const effectiveAllowFullLegacy =
      targetSlot === "writer" && Boolean(allowFullLegacy) && mcpProfile === "full-legacy"
    const profileArg = resolveEffectiveSlotProfileArg(targetSlot, mcpProfile, effectiveAllowFullLegacy)
    const res = effectiveAllowFullLegacy
      ? await createAntigravityAcpSession(cwd, enableHttpMcp, profileArg, slotArg, true)
      : await createAntigravityAcpSession(cwd, enableHttpMcp, profileArg, slotArg)
    const latestMcp = await fetchMcpStatus()
    if (mountedRef.current) {
      if (latestMcp) setMcpStatus(latestMcp)
      clearSavedDraftsForSlot(transcript)
    }
    const sysMsg = res.attachedLocalMcp
      ? t("antigravityAcp.sessionStartedWithMcp", { sessionId: res.sessionId.slice(0, 8) })
      : t("antigravityAcp.sessionStarted", { sessionId: res.sessionId.slice(0, 8) })
    applySessionCreated(res, sysMsg, targetSlot)
  } catch (e) {
    const msg = toErrorMessage(e)
    if (isAcpAuthRequiredError(msg)) setAuthRequired(true)
    setError(msg)
  } finally {
    if (mountedRef.current) setBusy(false)
  }
}

export async function runPickWorkspaceAction(params: {
  mountedRef: RefObject<boolean>
  setWorkspacePath: Dispatch<SetStateAction<string>>
  setError: (error: string | null) => void
}) {
  const { mountedRef, setWorkspacePath, setError } = params
  try {
    const picked = await pickDirectory()
    if (mountedRef.current && picked && picked.trim()) {
      setWorkspacePath(picked.trim())
    }
  } catch (e) {
    if (mountedRef.current) setError(toErrorMessage(e))
  }
}

export async function runConfigChangeAction(params: {
  configId: string
  value: string
  activeSessionId: string | null
  activeSlot: AcpRoleSlotId
  statusActiveSlot: AcpRoleSlotId | undefined
  setConfigOptions: (
    options: AcpConfigOption[] | ((prev: AcpConfigOption[]) => AcpConfigOption[]),
    slot?: AcpRoleSlotId,
  ) => void
  setError: (error: string | null) => void
}) {
  const { configId, value, activeSessionId, activeSlot, statusActiveSlot, setConfigOptions, setError } = params
  if (!activeSessionId) return
  const targetSlot = activeSlot
  const slotArg = resolveSessionSlotArg(targetSlot, statusActiveSlot)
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
        (prev) => prev.map((opt) => (opt.id === configId ? { ...opt, currentValue: value } : opt)),
        targetSlot,
      )
    }
  } catch (e) {
    setError(toErrorMessage(e))
  }
}

export async function runSendAcpPromptAction(params: {
  activeSlot: AcpRoleSlotId
  activeSessionId: string | null
  composerText: string
  prompting: boolean
  statusActiveSlot: AcpRoleSlotId | undefined
  attachContext: boolean
  selectedFile: string | null
  fileContent: string
  setSlotComposerText: (slot: AcpRoleSlotId, text: string) => void
  beginPromptTurn: (userText: string, slot?: AcpRoleSlotId) => void
  finishPromptTurn: (stopReason?: string | null, slot?: AcpRoleSlotId) => void
  setAuthRequired: (required: boolean) => void
  setError: (error: string | null) => void
}) {
  const {
    activeSlot, activeSessionId, composerText, prompting, statusActiveSlot,
    attachContext, selectedFile, fileContent, setSlotComposerText, beginPromptTurn,
    finishPromptTurn, setAuthRequired, setError,
  } = params
  const sendSlot = activeSlot
  const sendSessionId = activeSessionId
  const text = composerText.trim()
  if (!text || !sendSessionId || prompting) return
  const slotArg = resolveSessionSlotArg(sendSlot, statusActiveSlot)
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
    if (isAcpAuthRequiredError(msg)) setAuthRequired(true)
    setError(msg)
  } finally {
    finishPromptTurn(stopReason, sendSlot)
  }
}

export async function runCancelAcpTurnAction(params: {
  activeSessionId: string | null
  activeSlot: AcpRoleSlotId
  statusActiveSlot: AcpRoleSlotId | undefined
  mountedRef: RefObject<boolean>
  setError: (error: string | null) => void
}) {
  const { activeSessionId, activeSlot, statusActiveSlot, mountedRef, setError } = params
  if (!activeSessionId) return
  const slotArg = resolveSessionSlotArg(activeSlot, statusActiveSlot)
  try {
    await cancelAntigravityAcpTurn(activeSessionId, slotArg)
  } catch (e) {
    if (mountedRef.current) setError(toErrorMessage(e))
  }
}

export async function runPermissionDecisionAction(params: {
  requestId: string
  optionId: string | null
  mountedRef: RefObject<boolean>
  setError: (error: string | null) => void
  setSubmittingPermIds: Dispatch<SetStateAction<Record<string, string>>>
}) {
  const { requestId, optionId, mountedRef, setError, setSubmittingPermIds } = params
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
}

export async function runSaveMessageAsDraftAction(params: {
  msgId: string
  text: string
  projectPath: string | undefined
  savingDraftMsgId: string | null
  activeSlot: AcpRoleSlotId
  activeSessionId: string | null
  chapterNextChapter: number
  mountedRef: RefObject<boolean>
  bumpDataVersion: () => void
  markRecentDraftWrite: (summary?: string, slot?: AcpRoleSlotId) => void
  setSavingDraftMsgId: Dispatch<SetStateAction<string | null>>
  setError: (error: string | null) => void
  setSavedDraftMsgMap: Dispatch<SetStateAction<Record<string, string>>>
  t: TFunction
}) {
  const {
    msgId, text, projectPath, savingDraftMsgId, activeSlot, activeSessionId,
    chapterNextChapter, mountedRef, bumpDataVersion, markRecentDraftWrite,
    setSavingDraftMsgId, setError, setSavedDraftMsgMap, t,
  } = params
  const trimmedProject = projectPath?.trim()
  if (!trimmedProject) {
    setError(t("antigravityAcp.saveAsDraftNoProject"))
    return
  }
  const body = text.trim()
  if (!body || savingDraftMsgId === msgId) return
  const saveSlot = activeSlot
  setSavingDraftMsgId(msgId)
  setError(null)
  try {
    let fallbackChapter = chapterNextChapter
    try {
      const existingDrafts = await listChapterDrafts(trimmedProject)
      const maxDraftOrdinal = existingDrafts.reduce((max, draft) => {
        if (draft.status === "saved" || draft.status === "failed") return max
        const ord = readDraftChapterNumber(draft.chapterName) ?? null
        return ord !== null && ord > max ? ord : max
      }, 0)
      if (maxDraftOrdinal >= fallbackChapter) {
        fallbackChapter = maxDraftOrdinal + 1
      }
    } catch (err) {
      // Fall back cleanly to inferred nextChapter when listing fails.
      console.warn("[antigravity-acp] listChapterDrafts failed:", err)
    }
    const chapterName = inferDraftChapterName(body, fallbackChapter, (ch) =>
      t("antigravityAcp.defaultChapterName", { chapter: ch }),
    )
    await writeDraft(trimmedProject, chapterName, body, {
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
}

export async function runCopyMessageAction(params: {
  msgId: string
  text: string
  mountedRef: RefObject<boolean>
  copiedTimerRef: RefObject<ReturnType<typeof setTimeout> | null>
  setCopiedMsgId: Dispatch<SetStateAction<string | null>>
  setError: (error: string | null) => void
}) {
  const { msgId, text, mountedRef, copiedTimerRef, setCopiedMsgId, setError } = params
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
}

export function runAdoptDraftChapterAction(params: {
  formalChapterPath: string
  activeSlot: AcpRoleSlotId
  mountedRef: RefObject<boolean>
  projectPathRef: RefObject<string>
  setSelectedFile: (path: string | null) => void
  bumpDataVersion: () => void
  dismissDraftWriteBanner: (slot?: AcpRoleSlotId) => void
  setFileTree: WikiState["setFileTree"]
}) {
  const {
    formalChapterPath, activeSlot, mountedRef, projectPathRef,
    setSelectedFile, bumpDataVersion, dismissDraftWriteBanner, setFileTree,
  } = params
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
}
