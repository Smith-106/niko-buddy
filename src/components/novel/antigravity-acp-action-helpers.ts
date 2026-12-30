// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import type { Dispatch, RefObject, SetStateAction } from "react"
import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import type { TFunction } from "i18next"
import { useAntigravityAcpStore, type AcpRoleSlotState } from "@/stores/antigravity-acp-store"
import type { AcpTranscriptItem } from "@/stores/antigravity-acp-store"
import type { AcpTranscriptAttachments } from "@/stores/antigravity-acp-store-helpers"
import type { WikiState } from "@/stores/wiki-store"
import { isTauri, pickDirectory } from "@/lib/platform"
import { refreshAdoptedProjectFileTree } from "@/lib/project-activation"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { invalidateChapterCache, listChapterDrafts, readDraftChapterNumber, writeDraft } from "@/lib/novel/chapter"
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
  parseAcpUsage,
  respondAntigravityAcpPermission,
  sendAntigravityAcpPrompt,
  setAntigravityAcpConfigOption,
  switchAntigravityAcpSlot,
  syncProjectWriterPlugin,
  type AcpConfigOption,
  type AcpContextAttachMode,
  type AcpEventPayload,
  type AcpExtraMcpServerSpec,
  type AcpPromptImageAttachment,
  type AcpRoleSlotId,
  type AcpSessionResult,
  type AcpStatusSnapshot,
  type AcpUsageStats,
  type McpToolProfile,
  type WriterPluginGlobalResult,
  type WriterPluginStatus,
} from "@/lib/antigravity-acp-client"
import { isReviewerForbiddenMode } from "@/lib/antigravity-acp-allround-client"
import {
  buildPromptUserAttachments,
  readAttachedFilesAsContexts,
  resolvePromptContextSnippet,
} from "./antigravity-acp-allround-actions"
import type { PendingAttachedFile } from "./antigravity-acp-composer-attachments"
import {
  resolveEffectiveSlotProfileArg,
  resolveSessionSlotArg,
} from "./antigravity-acp-handoff-helpers"
export {
  runHandOffArchitectToWriterAction,
  runHandOffReviewerToWriterAction,
  runHandOffToReviewerAction,
  runPrepareParallelAuditAction,
} from "./antigravity-acp-handoff-actions"
import {
  inferDraftChapterName,
  type LocalMcpStatus,
} from "./antigravity-acp-view-helpers"

function invokeCreateAcpSession(
  cwd: string, enableHttpMcp: boolean, profileArg: McpToolProfile | undefined, slotArg: AcpRoleSlotId | undefined,
  allowFullLegacy: boolean, extraMcpServers?: AcpExtraMcpServerSpec[], additionalDirs?: string[],
) {
  const extra = extraMcpServers?.length ? extraMcpServers : undefined
  const dirs = additionalDirs?.length ? additionalDirs : undefined
  if (dirs) return createAntigravityAcpSession(cwd, enableHttpMcp, profileArg, slotArg, allowFullLegacy, extra, dirs)
  if (extra) return createAntigravityAcpSession(cwd, enableHttpMcp, profileArg, slotArg, allowFullLegacy, extra)
  return allowFullLegacy
    ? createAntigravityAcpSession(cwd, enableHttpMcp, profileArg, slotArg, true)
    : createAntigravityAcpSession(cwd, enableHttpMcp, profileArg, slotArg)
}

function invokeLoadAcpSession(
  sessionId: string, cwd: string, enableHttpMcp: boolean, profileArg: McpToolProfile | undefined, slotArg: AcpRoleSlotId | undefined,
  allowFullLegacy: boolean, extraMcpServers?: AcpExtraMcpServerSpec[], additionalDirs?: string[],
) {
  const extra = extraMcpServers?.length ? extraMcpServers : undefined
  const dirs = additionalDirs?.length ? additionalDirs : undefined
  if (dirs) return loadAntigravityAcpSession(sessionId, cwd, enableHttpMcp, profileArg, slotArg, allowFullLegacy, extra, dirs)
  if (extra) return loadAntigravityAcpSession(sessionId, cwd, enableHttpMcp, profileArg, slotArg, allowFullLegacy, extra)
  return allowFullLegacy
    ? loadAntigravityAcpSession(sessionId, cwd, enableHttpMcp, profileArg, slotArg, true)
    : loadAntigravityAcpSession(sessionId, cwd, enableHttpMcp, profileArg, slotArg)
}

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
    await invokeTyped("mcp_server_start", { scope })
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
  activeSessionId?: string | null
  supportsLoadSession?: boolean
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
  extraMcpServers?: AcpExtraMcpServerSpec[]
  additionalDirs?: string[]
  agent?: string | null
  sandbox?: boolean
  t: TFunction
  transcript: AcpTranscriptItem[]
  workspacePath: string
}) {
  const {
    startLocalMcpFirst, activeSlot, activeSessionId, supportsLoadSession, allowFullLegacy, extraMcpServers, additionalDirs, agent, sandbox, applySessionCreated, applyStatusSnapshot,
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
      await invokeTyped("mcp_server_start", { scope: "project" })
    }
    let reconnected = false
    if (!connected || !statusHttpMcpEnabled) {
      if (connected) await disconnectAntigravityAcp()
      const nextStatus = await connectAntigravityAcp({
        cwd,
        enableHttpMcp: true,
        ...(additionalDirs?.length ? { additionalDirs } : {}),
        ...(agent?.trim() ? { agent: agent.trim() } : {}),
        ...(sandbox ? { sandbox: true } : {}),
      })
      if (!mountedRef.current) return
      applyStatusSnapshot(nextStatus)
      reconnected = true
    }
    const effectiveAllowFullLegacy =
      targetSlot === "writer" && Boolean(allowFullLegacy) && mcpProfile === "full-legacy"
    const profileArg = resolveEffectiveSlotProfileArg(targetSlot, mcpProfile, effectiveAllowFullLegacy)

    // 当无需重启子进程且 agy 声明支持 loadSession 时，优先无损 session/load 刷新 MCP（保留对话记录）
    let res: AcpSessionResult | null = null
    let preservedTranscript = false
    const existingSid = activeSessionId?.trim() || null
    if (!reconnected && supportsLoadSession === true && existingSid) {
      try {
        res = await invokeLoadAcpSession(existingSid, cwd, true, profileArg, slotArg, effectiveAllowFullLegacy, extraMcpServers, additionalDirs)
        preservedTranscript = true
      } catch (loadErr) {
        logger.warn("antigravity-acp", "lossless session/load MCP refresh failed; falling back to session/new", {
          slot: targetSlot,
          error: toErrorMessage(loadErr),
        })
      }
    }

    if (!res) {
      res = await invokeCreateAcpSession(cwd, true, profileArg, slotArg, effectiveAllowFullLegacy, extraMcpServers, additionalDirs)
    }
    const [latestStatus, latestMcp] = await Promise.all([
      getAntigravityAcpStatus().catch((err: unknown) => {
        logger.warn("AntigravityAcpActions", "getAntigravityAcpStatus failed", { error: toErrorMessage(err) })
        return null
      }),
      fetchMcpStatus(),
    ])
    if (!mountedRef.current) return
    if (latestStatus) applyStatusSnapshot(latestStatus)
    if (latestMcp) setMcpStatus(latestMcp)
    if (!preservedTranscript) {
      clearSavedDraftsForSlot(transcript)
    }
    const sysMsg = preservedTranscript
      ? t("antigravityAcp.sessionRefreshedLossless", { sessionId: res.sessionId.slice(0, 8) })
      : res.attachedLocalMcp
        ? t("antigravityAcp.sessionStartedWithMcp", { sessionId: res.sessionId.slice(0, 8) })
        : t("antigravityAcp.sessionStarted", { sessionId: res.sessionId.slice(0, 8) })
    if (preservedTranscript) {
      applySessionCreated(res, sysMsg, targetSlot, { preserveTranscript: true })
    } else {
      applySessionCreated(res, sysMsg, targetSlot)
    }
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
  additionalDirs?: string[]
  agent?: string | null
  sandbox?: boolean
  mountedRef: RefObject<boolean>
  fetchMcpStatus: () => Promise<LocalMcpStatus | null>
  applyStatusSnapshot: (st: AcpStatusSnapshot) => void
  setBusy: Dispatch<SetStateAction<boolean>>
  setError: (error: string | null) => void
  setAuthRequired: (required: boolean) => void
  setMcpStatus: Dispatch<SetStateAction<LocalMcpStatus | null>>
}) {
  const {
    workspacePath, enableHttpMcp, additionalDirs, agent, sandbox, mountedRef, fetchMcpStatus,
    applyStatusSnapshot, setBusy, setError, setAuthRequired, setMcpStatus,
  } = params
  setBusy(true)
  setError(null)
  setAuthRequired(false)
  try {
    const next = await connectAntigravityAcp({
      cwd: workspacePath.trim() || null,
      enableHttpMcp,
      ...(additionalDirs?.length ? { additionalDirs } : {}),
      ...(agent?.trim() ? { agent: agent.trim() } : {}),
      ...(sandbox ? { sandbox: true } : {}),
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
  extraMcpServers?: AcpExtraMcpServerSpec[]
  additionalDirs?: string[]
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
    mcpProfile, allowFullLegacy, extraMcpServers, additionalDirs, mountedRef, transcript, fetchMcpStatus, clearSavedDraftsForSlot,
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
    const res = await invokeCreateAcpSession(cwd, enableHttpMcp, profileArg, slotArg, effectiveAllowFullLegacy, extraMcpServers, additionalDirs)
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
  connected?: boolean
  mcpRunning?: boolean
  activeSlot: AcpRoleSlotId
  slots: Record<AcpRoleSlotId, AcpRoleSlotState>
  workspacePath: string
  statusActiveSlot: AcpRoleSlotId | undefined
  enableHttpMcp: boolean
  mcpProfile: McpToolProfile
  allowFullLegacy?: boolean
  extraMcpServers?: AcpExtraMcpServerSpec[]
  additionalDirs?: string[]
  agent?: string | null
  sandbox?: boolean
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
    prompting, busy, connected, mcpRunning, activeSlot, slots, workspacePath, statusActiveSlot,
    enableHttpMcp, mcpProfile, allowFullLegacy, extraMcpServers, additionalDirs, agent, sandbox, mountedRef, fetchMcpStatus, applyStatusSnapshot,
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
    // 冷启动恢复客户端持久化的 sessionId 时，后端尚未建连，先按需建连再执行 session/load。
    if (!connected && slotState.resumableSource === "persisted") {
      if (attachMcp && isTauri() && mcpRunning === false) {
        try {
          await invokeTyped("mcp_server_start", { scope: "project" })
        } catch (mcpErr) {
          logger.warn("AntigravityAcpActions", "auto-start local MCP (project scope) before resume failed", {
            error: toErrorMessage(mcpErr),
          })
        }
      }
      const nextConnected = await connectAntigravityAcp({
        cwd,
        enableHttpMcp: attachMcp,
        ...(additionalDirs?.length ? { additionalDirs } : {}),
        ...(agent?.trim() ? { agent: agent.trim() } : {}),
        ...(sandbox ? { sandbox: true } : {}),
      })
      applyStatusSnapshot(nextConnected)
      if (nextConnected.supportsLoadSession === false) {
        if (mountedRef.current) setError(t("antigravityAcp.resumeUnsupportedHint"))
        return
      }
    }
    const res = await invokeLoadAcpSession(targetSid, cwd, attachMcp, profileArg, slotArg, effectiveAllowFullLegacy, extraMcpServers, additionalDirs)
    const [latestStatus, latestMcp] = await Promise.all([
      getAntigravityAcpStatus().catch((err: unknown) => {
        logger.warn("AntigravityAcpActions", "getAntigravityAcpStatus failed", { error: toErrorMessage(err) })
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

export async function runLoadHistorySessionAction(params: {
  sessionId: string
  sessionCwd?: string | null
  prompting: boolean
  busy: boolean
  connected?: boolean
  mcpRunning?: boolean
  activeSlot: AcpRoleSlotId
  workspacePath: string
  statusActiveSlot: AcpRoleSlotId | undefined
  enableHttpMcp: boolean
  mcpProfile: McpToolProfile
  allowFullLegacy?: boolean
  extraMcpServers?: AcpExtraMcpServerSpec[]
  additionalDirs?: string[]
  agent?: string | null
  sandbox?: boolean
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
    sessionId, sessionCwd, prompting, busy, connected, mcpRunning, activeSlot, workspacePath, statusActiveSlot,
    enableHttpMcp, mcpProfile, allowFullLegacy, extraMcpServers, additionalDirs, agent, sandbox, mountedRef, fetchMcpStatus, applyStatusSnapshot,
    applySessionCreated, setAuthRequired, setBusy, setError, setMcpStatus, t,
  } = params
  const trimmedSid = sessionId.trim()
  if (!trimmedSid || prompting || busy) return
  const cwd = sessionCwd?.trim() || workspacePath.trim()
  if (!cwd) {
    setError(t("antigravityAcp.workspaceRequired"))
    return
  }
  const targetSlot = activeSlot
  const slotArg = resolveSessionSlotArg(targetSlot, statusActiveSlot)
  const effectiveAllowFullLegacy =
    targetSlot === "writer" && Boolean(allowFullLegacy) && mcpProfile === "full-legacy"
  const profileArg = resolveEffectiveSlotProfileArg(targetSlot, mcpProfile, effectiveAllowFullLegacy)
  setBusy(true)
  setError(null)
  try {
    if (connected === false) {
      if (enableHttpMcp && isTauri() && mcpRunning === false) {
        try {
          await invokeTyped("mcp_server_start", { scope: "project" })
        } catch (mcpErr) {
          logger.warn("AntigravityAcpActions", "auto-start local MCP (project scope) before history load failed", {
            error: toErrorMessage(mcpErr),
          })
        }
      }
      const nextConnected = await connectAntigravityAcp({
        cwd,
        enableHttpMcp,
        ...(additionalDirs?.length ? { additionalDirs } : {}),
        ...(agent?.trim() ? { agent: agent.trim() } : {}),
        ...(sandbox ? { sandbox: true } : {}),
      })
      applyStatusSnapshot(nextConnected)
      if (nextConnected.supportsLoadSession === false) {
        if (mountedRef.current) setError(t("antigravityAcp.resumeUnsupportedHint"))
        return
      }
    }
    const res = await invokeLoadAcpSession(trimmedSid, cwd, enableHttpMcp, profileArg, slotArg, effectiveAllowFullLegacy, extraMcpServers, additionalDirs)
    const [latestStatus, latestMcp] = await Promise.all([
      getAntigravityAcpStatus().catch((err: unknown) => {
        logger.warn("AntigravityAcpActions", "getAntigravityAcpStatus failed", { error: toErrorMessage(err) })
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
  /** 若当前本地 MCP 未运行且用户启用了 HTTP MCP，则按需自动以草稿安全 `project` 范围拉起。 */
  mcpRunning?: boolean
  mcpProfile: McpToolProfile
  allowFullLegacy?: boolean
  extraMcpServers?: AcpExtraMcpServerSpec[]
  additionalDirs?: string[]
  agent?: string | null
  sandbox?: boolean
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
    canConnect, prompting, workspacePath, activeSlot, enableHttpMcp, mcpRunning, mcpProfile, allowFullLegacy, extraMcpServers,
    additionalDirs, agent, sandbox,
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
    // 当用户显式开启本地 HTTP MCP 且本机服务尚未运行时，按需以草稿安全 project 范围拉起（永不申请 full/auto）
    if (enableHttpMcp && isTauri() && mcpRunning === false) {
      try {
        await invokeTyped("mcp_server_start", { scope: "project" })
      } catch (mcpErr) {
        logger.warn("AntigravityAcpActions", "auto-start local MCP (project scope) failed", {
          error: toErrorMessage(mcpErr),
        })
      }
    }
    const next = await connectAntigravityAcp({
      cwd,
      enableHttpMcp,
      ...(additionalDirs?.length ? { additionalDirs } : {}),
      ...(agent?.trim() ? { agent: agent.trim() } : {}),
      ...(sandbox ? { sandbox: true } : {}),
    })
    applyStatusSnapshot(next)

    const effectiveAllowFullLegacy =
      targetSlot === "writer" && Boolean(allowFullLegacy) && mcpProfile === "full-legacy"
    const profileArg = resolveEffectiveSlotProfileArg(targetSlot, mcpProfile, effectiveAllowFullLegacy)
    const res = await invokeCreateAcpSession(cwd, enableHttpMcp, profileArg, slotArg, effectiveAllowFullLegacy, extraMcpServers, additionalDirs)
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
  if (configId.trim().toLowerCase() === "mode" && activeSlot === "reviewer" && isReviewerForbiddenMode(value)) {
    setError(`Reviewer slot is read-only and forbids mode '${value}'`)
    return
  }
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

const injectedSkillSessionIds = new Set<string>()
const SLOT_SKILL_MAP: Record<AcpRoleSlotId, readonly ["writing" | "review" | "outline", readonly string[]]> = {
  writer: ["writing", ["drafting", "rewrite", "output"]],
  reviewer: ["review", ["review"]],
  architect: ["outline", ["planning"]],
}

async function resolveFirstTurnAcpSkillContext(slot: AcpRoleSlotId, sessionId: string, projectPath?: string) {
  const trimmed = projectPath?.trim()
  if (!trimmed || injectedSkillSessionIds.has(sessionId)) return null
  if (injectedSkillSessionIds.size >= 200) injectedSkillSessionIds.clear()
  injectedSkillSessionIds.add(sessionId)
  try {
    const [{ loadUserSkillConfig, resolveEnabledWritingSkills }, { resolveRuntimeSkillsForStage }] = await Promise.all([
      import("@/lib/novel/skills/user-skill-store"),
      import("@/lib/novel/skills/runtime-skill-resolver"),
    ])
    const pool = await loadUserSkillConfig(trimmed)
    const [stage, stages] = SLOT_SKILL_MAP[slot]
    const matched = resolveEnabledWritingSkills(pool).filter((s) => s.source !== "built-in" && (!s.stages.length || s.stages.some((st) => stages.includes(st))))
    if (!matched.length) return null
    const resolved = await resolveRuntimeSkillsForStage({ projectPath: trimmed, stage, explicitReferences: matched.map((s) => ({ skillId: s.id })), skillConfigOverride: pool, maxSkillBudgetTokens: 1200 })
    const text = resolved.renderedText.trim()
    return text ? { title: `[Skills] ${stage}`, text } : null
  } catch (err) {
    logger.warn("antigravity-acp", "resolveFirstTurnAcpSkillContext failed", { error: toErrorMessage(err) })
    return null
  }
}

async function resolveAcpPromptPayloadContexts(params: {
  isCompact: boolean
  hasPriorUserTurn: boolean
  slot: AcpRoleSlotId
  sessionId: string
  attachContext: boolean
  attachContextMode?: AcpContextAttachMode
  projectPath?: string
  selectedFile: string | null
  fileContent: string
  extraFiles?: readonly PendingAttachedFile[]
}) {
  const mode: AcpContextAttachMode = params.isCompact ? "none" : (params.attachContextMode ?? (params.attachContext ? "selected_file" : "none"))
  const { contextTitle, contextText } = await resolvePromptContextSnippet({ mode, projectPath: params.projectPath, selectedFile: params.selectedFile, fileContent: params.fileContent })
  const fileContexts = !params.isCompact && params.extraFiles?.length ? await readAttachedFilesAsContexts(params.extraFiles) : []
  const skillContext = !params.isCompact && !params.hasPriorUserTurn ? await resolveFirstTurnAcpSkillContext(params.slot, params.sessionId, params.projectPath) : null
  return { contextTitle, contextText, extraContexts: skillContext ? [skillContext, ...fileContexts] : fileContexts }
}

export async function runSendAcpPromptAction(params: {
  activeSlot: AcpRoleSlotId
  activeSessionId: string | null
  composerText: string
  prompting: boolean
  statusActiveSlot: AcpRoleSlotId | undefined
  attachContext: boolean
  attachContextMode?: AcpContextAttachMode
  projectPath?: string | undefined
  selectedFile: string | null
  fileContent: string
  images?: readonly AcpPromptImageAttachment[]
  extraFiles?: readonly PendingAttachedFile[]
  setSlotComposerText: (slot: AcpRoleSlotId, text: string) => void
  beginPromptTurn: (userText: string, slot?: AcpRoleSlotId, attachments?: AcpTranscriptAttachments) => void
  finishPromptTurn: (stopReason?: string | null, slot?: AcpRoleSlotId, usage?: AcpUsageStats | null) => void
  setAuthRequired: (required: boolean) => void
  setError: (error: string | null) => void
}) {
  const {
    activeSlot, activeSessionId, composerText, prompting, statusActiveSlot,
    attachContext, attachContextMode, projectPath, selectedFile, fileContent,
    images, extraFiles, setSlotComposerText, beginPromptTurn, finishPromptTurn, setAuthRequired, setError,
  } = params
  const text = composerText.trim()
  const hasImages = Boolean(images?.length)
  if ((!text && !hasImages) || !activeSessionId || prompting) return
  const slotArg = resolveSessionSlotArg(activeSlot, statusActiveSlot)
  const isCompact = /^\/compact(?:\s|$)/i.test(text)
  const hasPriorUserTurn = Boolean(useAntigravityAcpStore.getState?.()?.slots?.[activeSlot]?.transcript?.some((m) => m.role === "user"))
  setSlotComposerText(activeSlot, "")
  const userAttachments = buildPromptUserAttachments(images, extraFiles)
  if (userAttachments) beginPromptTurn(text, activeSlot, userAttachments)
  else beginPromptTurn(text, activeSlot)

  let stopReason: string | null = null
  let usage: AcpUsageStats | null = null
  try {
    const { contextTitle, contextText, extraContexts } = await resolveAcpPromptPayloadContexts({
      isCompact, hasPriorUserTurn, slot: activeSlot, sessionId: activeSessionId,
      attachContext, attachContextMode, projectPath, selectedFile, fileContent, extraFiles,
    })
    const result = await sendAntigravityAcpPrompt({
      sessionId: activeSessionId, text, contextTitle, contextText,
      ...(extraContexts.length > 0 ? { extraContexts } : {}),
      ...(hasImages ? { images: [...images!] } : {}),
      ...(slotArg ? { slot: slotArg } : {}),
    })
    stopReason = result?.stopReason ?? null
    usage = parseAcpUsage(result?.usage)
  } catch (e) {
    const msg = toErrorMessage(e)
    if (isAcpAuthRequiredError(msg)) setAuthRequired(true)
    setError(msg)
  } finally {
    if (usage) finishPromptTurn(stopReason, activeSlot, usage)
    else finishPromptTurn(stopReason, activeSlot)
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
  confirmHighRiskOverride?: boolean
  mountedRef: RefObject<boolean>
  setError: (error: string | null) => void
  setSubmittingPermIds: Dispatch<SetStateAction<Record<string, string>>>
}) {
  const {
    requestId,
    optionId,
    confirmHighRiskOverride,
    mountedRef,
    setError,
    setSubmittingPermIds,
  } = params
  setError(null)
  const choiceKey = optionId ?? "__cancel__"
  setSubmittingPermIds((prev) => ({ ...prev, [requestId]: choiceKey }))
  try {
    if (confirmHighRiskOverride) {
      await respondAntigravityAcpPermission(requestId, optionId, true)
    } else {
      await respondAntigravityAcpPermission(requestId, optionId)
    }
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
  customChapterNumber?: number | null
  mountedRef: RefObject<boolean>
  bumpDataVersion: () => void
  markRecentDraftWrite: (summary?: string, slot?: AcpRoleSlotId) => void
  setSavingDraftMsgId: Dispatch<SetStateAction<string | null>>
  setError: (error: string | null) => void
  setSavedDraftMsgMap?: Dispatch<SetStateAction<Record<string, string>>>
  recordSavedDraftForMessage?: (messageId: string, summary: string, slot?: AcpRoleSlotId) => void
  t: TFunction
}) {
  const {
    msgId, text, projectPath, savingDraftMsgId, activeSlot, activeSessionId,
    chapterNextChapter, customChapterNumber, mountedRef, bumpDataVersion, markRecentDraftWrite,
    setSavingDraftMsgId, setError, setSavedDraftMsgMap, recordSavedDraftForMessage, t,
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
    const explicitChapter =
      typeof customChapterNumber === "number" &&
      Number.isFinite(customChapterNumber) &&
      customChapterNumber >= 1
        ? Math.floor(customChapterNumber)
        : null
    let chapterName: string
    if (explicitChapter !== null) {
      chapterName = t("antigravityAcp.defaultChapterName", { chapter: explicitChapter })
    } else {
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
        logger.warn("AntigravityAcpActions", "listChapterDrafts failed", { error: toErrorMessage(err) })
      }
      chapterName = inferDraftChapterName(body, fallbackChapter, (ch) =>
        t("antigravityAcp.defaultChapterName", { chapter: ch }),
      )
    }
    await writeDraft(trimmedProject, chapterName, body, {
      sourceConversationId: activeSessionId ? `acp:${activeSessionId}` : "acp:panel",
      sourceMessageId: msgId,
    })
    if (!mountedRef.current) return
    bumpDataVersion()
    markRecentDraftWrite(t("antigravityAcp.savedAsDraft", { chapter: chapterName }), saveSlot)
    if (recordSavedDraftForMessage) {
      recordSavedDraftForMessage(msgId, chapterName, saveSlot)
    }
    if (setSavedDraftMsgMap) {
      setSavedDraftMsgMap((prev) => ({ ...prev, [msgId]: chapterName }))
    }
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
  dismissAllDraftWriteBanners?: () => void
  setFileTree: WikiState["setFileTree"]
}) {
  const {
    formalChapterPath, activeSlot, mountedRef, projectPathRef,
    setSelectedFile, bumpDataVersion, dismissDraftWriteBanner, dismissAllDraftWriteBanners, setFileTree,
  } = params
  if (!mountedRef.current) return
  setSelectedFile?.(normalizePath(formalChapterPath))
  bumpDataVersion?.()
  if (dismissAllDraftWriteBanners) {
    dismissAllDraftWriteBanners()
  } else {
    dismissDraftWriteBanner(activeSlot)
  }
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
