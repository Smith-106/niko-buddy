// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * React hook bundling all-round ACP capabilities (native ecosystem inspection,
 * remote session browsing, multi-directory launch config, custom `--agent` &
 * `--sandbox` state, session forking, and mode switching) so `AntigravityAcpView`
 * stays concise and modular.
 */

import { useCallback, useEffect, useState, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import { isTauri, pickDirectory } from "@/lib/platform"
import { logger, toErrorMessage } from "@/lib/utils"
import type {
  AcpConfigOption,
  AcpEventPayload,
  AcpExtraMcpServerSpec,
  AcpRoleSlotId,
  AcpSessionResult,
  AcpStatusSnapshot,
  McpToolProfile,
} from "@/lib/antigravity-acp-client"
import {
  getAntigravityAcpEcosystemInfo,
  type AcpNativeEcosystemInfo,
  type AcpRemoteSessionSummary,
} from "@/lib/antigravity-acp-allround-client"
import {
  runForkSessionAction,
  runListRemoteSessionsAction,
  runSetModeAction,
} from "./antigravity-acp-allround-actions"
import { resolveSessionSlotArg } from "./antigravity-acp-handoff-helpers"

const MAX_ADDITIONAL_DIRS = 8

export interface UseAntigravityAcpAllroundParams {
  activeSessionId: string | null
  activeSlot: AcpRoleSlotId
  allowWriterFullLegacy: boolean
  busy: boolean
  connected: boolean
  contextSidebarOpen: boolean
  enableHttpMcp: boolean
  extraMcpServers: AcpExtraMcpServerSpec[]
  mcpProfile: McpToolProfile
  mountedRef: RefObject<boolean>
  opsExpanded: boolean
  prompting: boolean
  status: AcpStatusSnapshot | null
  workspacePath: string
  applySessionCreated: (
    res: AcpSessionResult,
    systemMessage?: string,
    slot?: AcpRoleSlotId,
    options?: { preserveTranscript?: boolean },
  ) => void
  handleAcpEvent: (evt: AcpEventPayload) => void
  setAuthRequired: (required: boolean) => void
  setBusy: Dispatch<SetStateAction<boolean>>
  setConfigOptions: (
    options: AcpConfigOption[] | ((prev: AcpConfigOption[]) => AcpConfigOption[]),
    slot?: AcpRoleSlotId,
  ) => void
  setError: (error: string | null) => void
  t: TFunction
}

function useAcpEcosystemAndRemoteSessions(params: {
  activeSlot: AcpRoleSlotId
  connected: boolean
  contextSidebarOpen: boolean
  mountedRef: RefObject<boolean>
  opsExpanded: boolean
  status: AcpStatusSnapshot | null
  workspacePath: string
}) {
  const { activeSlot, connected, contextSidebarOpen, mountedRef, opsExpanded, status, workspacePath } = params
  const [ecosystemInfo, setEcosystemInfo] = useState<AcpNativeEcosystemInfo | null>(null)
  const [ecosystemLoading, setEcosystemLoading] = useState(false)
  const [remoteSessions, setRemoteSessions] = useState<AcpRemoteSessionSummary[]>([])
  const [remoteSessionsLoading, setRemoteSessionsLoading] = useState(false)

  const refreshEcosystemInfo = useCallback(async () => {
    if (!isTauri()) return
    setEcosystemLoading(true)
    try {
      const info = await getAntigravityAcpEcosystemInfo()
      if (mountedRef.current && info && typeof info === "object") {
        setEcosystemInfo(info)
      }
    } catch (err) {
      logger.warn("AntigravityAcpAllround", "getAntigravityAcpEcosystemInfo failed", {
        error: toErrorMessage(err),
      })
    } finally {
      if (mountedRef.current) setEcosystemLoading(false)
    }
  }, [mountedRef])

  useEffect(() => {
    if (!isTauri() || ecosystemInfo !== null) return
    if (opsExpanded) {
      void refreshEcosystemInfo()
    }
  }, [ecosystemInfo, opsExpanded, refreshEcosystemInfo])

  const refreshRemoteSessions = useCallback(async () => {
    const cwd = workspacePath.trim()
    if (!isTauri() || !connected || !cwd || status?.supportsListSessions === false) {
      setRemoteSessions([])
      return
    }
    setRemoteSessionsLoading(true)
    try {
      const slotArg = resolveSessionSlotArg(activeSlot, status?.activeSlot)
      const list = await runListRemoteSessionsAction(cwd, slotArg)
      if (mountedRef.current) {
        setRemoteSessions(Array.isArray(list) ? list : [])
      }
    } catch (err) {
      logger.warn("AntigravityAcpAllround", "listAntigravityAcpSessions failed", {
        error: toErrorMessage(err),
      })
    } finally {
      if (mountedRef.current) setRemoteSessionsLoading(false)
    }
  }, [activeSlot, connected, mountedRef, status?.activeSlot, status?.supportsListSessions, workspacePath])

  useEffect(() => {
    if (!contextSidebarOpen) return
    void refreshRemoteSessions()
  }, [contextSidebarOpen, refreshRemoteSessions])

  return {
    ecosystemInfo,
    ecosystemLoading,
    refreshEcosystemInfo,
    remoteSessions,
    remoteSessionsLoading,
    refreshRemoteSessions,
  }
}

export function useAntigravityAcpAllround(params: UseAntigravityAcpAllroundParams) {
  const {
    activeSessionId,
    activeSlot,
    allowWriterFullLegacy,
    busy,
    connected,
    contextSidebarOpen,
    enableHttpMcp,
    extraMcpServers,
    mcpProfile,
    mountedRef,
    opsExpanded,
    prompting,
    status,
    workspacePath,
    applySessionCreated,
    handleAcpEvent,
    setAuthRequired,
    setBusy,
    setConfigOptions,
    setError,
    t,
  } = params

  const eco = useAcpEcosystemAndRemoteSessions({
    activeSlot,
    connected,
    contextSidebarOpen,
    mountedRef,
    opsExpanded,
    status,
    workspacePath,
  })
  const [additionalDirs, setAdditionalDirs] = useState<string[]>([])
  const [selectedAgent, setSelectedAgent] = useState("")
  const [sandboxMode, setSandboxMode] = useState(false)

  // Re-hydrate launch options from live server snapshot when connected
  useEffect(() => {
    if (!status?.connected) return
    if (Array.isArray(status.additionalDirs) && status.additionalDirs.length > 0) {
      setAdditionalDirs((prev) => (prev.length === 0 ? status.additionalDirs! : prev))
    }
    if (status.selectedAgent) {
      setSelectedAgent((prev) => (prev ? prev : status.selectedAgent ?? ""))
    }
    if (status.sandbox) {
      setSandboxMode(true)
    }
  }, [status?.additionalDirs, status?.connected, status?.sandbox, status?.selectedAgent])

  const handleAddExtraDir = useCallback(async () => {
    if (additionalDirs.length >= MAX_ADDITIONAL_DIRS) return
    try {
      const picked = await pickDirectory()
      const trimmed = picked?.trim()
      if (!mountedRef.current || !trimmed) return
      setAdditionalDirs((prev) =>
        prev.includes(trimmed) || prev.length >= MAX_ADDITIONAL_DIRS ? prev : [...prev, trimmed],
      )
    } catch (e) {
      if (mountedRef.current) setError(toErrorMessage(e))
    }
  }, [additionalDirs.length, mountedRef, setError])

  const handleRemoveExtraDir = useCallback((dir: string) => {
    setAdditionalDirs((prev) => prev.filter((item) => item !== dir))
  }, [])

  const handleForkSession = useCallback(
    () =>
      runForkSessionAction({
        activeSessionId,
        activeSlot,
        statusActiveSlot: status?.activeSlot,
        workspacePath,
        enableHttpMcp,
        mcpProfile,
        allowFullLegacy: allowWriterFullLegacy,
        extraMcpServers,
        additionalDirs,
        busy,
        prompting,
        mountedRef,
        applySessionCreated,
        setAuthRequired,
        setBusy,
        setError,
        t,
      }),
    [
      activeSessionId,
      activeSlot,
      additionalDirs,
      allowWriterFullLegacy,
      applySessionCreated,
      busy,
      enableHttpMcp,
      extraMcpServers,
      mcpProfile,
      mountedRef,
      prompting,
      setAuthRequired,
      setBusy,
      setError,
      status?.activeSlot,
      t,
      workspacePath,
    ],
  )

  const handleSetMode = useCallback(
    (modeId: string) =>
      runSetModeAction({
        activeSessionId,
        activeSlot,
        statusActiveSlot: status?.activeSlot,
        modeId,
        prompting,
        handleAcpEvent,
        setConfigOptions,
        setError,
        t,
      }),
    [
      activeSessionId,
      activeSlot,
      handleAcpEvent,
      prompting,
      setConfigOptions,
      setError,
      status?.activeSlot,
      t,
    ],
  )

  return {
    ...eco,
    additionalDirs,
    selectedAgent,
    setSelectedAgent,
    sandboxMode,
    setSandboxMode,
    handleAddExtraDir,
    handleRemoveExtraDir,
    handleForkSession,
    handleSetMode,
  }
}

/** 键盘快捷键（Alt+1/2/3 切换角色槽位，Ctrl+Shift+D 开关草稿抽屉，Ctrl+Shift+B 开关上下文侧栏）。 */
export function useAcpKeyboardShortcuts(params: {
  busy: boolean
  projectHasPath: boolean
  canOpenContextSidebar: boolean
  onSwitchSlot: (slot: AcpRoleSlotId) => void
  onToggleDraftDrawer: () => void
  onToggleContextSidebar: () => void
}) {
  const { busy, projectHasPath, canOpenContextSidebar, onSwitchSlot, onToggleDraftDrawer, onToggleContextSidebar } = params
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        if (busy) return
        if (event.key === "1") {
          event.preventDefault()
          onSwitchSlot("writer")
        } else if (event.key === "2") {
          event.preventDefault()
          onSwitchSlot("reviewer")
        } else if (event.key === "3") {
          event.preventDefault()
          onSwitchSlot("architect")
        }
        return
      }
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey) {
        const lower = event.key.toLowerCase()
        if (lower === "d" && projectHasPath) {
          event.preventDefault()
          onToggleDraftDrawer()
        } else if (lower === "b" && canOpenContextSidebar) {
          event.preventDefault()
          onToggleContextSidebar()
        }
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [busy, canOpenContextSidebar, onSwitchSlot, onToggleContextSidebar, onToggleDraftDrawer, projectHasPath])
}
