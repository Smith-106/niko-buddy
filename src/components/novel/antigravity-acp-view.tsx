// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Interactive Google Antigravity ACP Panel (`agy acp`, protocol v1).
 *
 * Strictly complies with Google Antigravity Terms of Service and ACP docs:
 * - Connects directly to the user's unmodified local `agy acp` binary.
 * - Antigravity manages its own sign-in, session, model/thinking options, and tools.
 * - Every `session/request_permission` prompt requires explicit manual user action.
 * - Quick actions only pre-fill the composer textarea for user review and manual send.
 * - Never invokes `mcp_server_token` or requests `full`/`auto` MCP scopes.
 */


import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { invoke } from "@tauri-apps/api/core"
import { useTranslation } from "react-i18next"
import {
  Bot,
  CheckCircle2,
  ChevronDown,
  FileText,
  Loader2,
  Plug,
  PlugZap,
  RefreshCw,
  Trash2,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { useWikiStore } from "@/stores/wiki-store"
import { ensureAcpEventListener, useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { isTauri } from "@/lib/platform"
import { getFileName } from "@/lib/path-utils"
import { toErrorMessage } from "@/lib/utils"
import { detectAntigravityMemoryMode } from "@/lib/novel"
import { usePendingDraftCount } from "@/components/layout/writing-workspace-widgets"
import {
  getAntigravityAcpStatus,
  getWriterPluginStatus,
  isWriterPluginStatus,
  type McpToolProfile,
  type WriterPluginGlobalResult,
  type WriterPluginStatus,
} from "@/lib/antigravity-acp-client"
import { inferChapterContext } from "./antigravity-acp-quick-actions"
import { AntigravityAcpSlotBar } from "./antigravity-acp-slot-bar"
import { extractSnapshotJsonCandidate, type SnapshotJsonCandidate } from "./antigravity-acp-snapshot-helpers"
import { AntigravitySnapshotIngestDialog } from "./antigravity-snapshot-ingest-dialog"
import { AntigravityAcpOpsPanel } from "./antigravity-acp-ops-strips"
import { AntigravityAcpTranscriptPane } from "./antigravity-acp-transcript-pane"
import {
  ACP_CONTEXT_MAX_CHARS,
  isValidLocalMcpStatus,
  truncateSurrogateSafe,
  type DetectResult,
  type LocalMcpStatus,
} from "./antigravity-acp-view-helpers"
import {
  useAntigravityAcpMessageActions,
  useAntigravityAcpSessionActions,
} from "./use-antigravity-acp-actions"

export { ACP_CONTEXT_MAX_CHARS, truncateSurrogateSafe }

export function AntigravityAcpView() {
  const { t, i18n } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const fileTree = useWikiStore((s) => s.fileTree)
  const selectedFile = useWikiStore((s) => s.selectedFile)
  const fileContent = useWikiStore((s) => s.fileContent)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setFileTree = useWikiStore((s) => s.setFileTree)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setActiveSettingsCategory = useWikiStore((s) => s.setActiveSettingsCategory)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const novelConfig = useWikiStore((s) => s.novelConfig)
  const embeddingConfig = useWikiStore((s) => s.embeddingConfig)
  const providerConfigs = useWikiStore((s) => s.providerConfigs)
  const defaultLlmModel = useWikiStore((s) => s.defaultLlmModel)
  const aiChatModel = useWikiStore((s) => s.aiChatModel)

  const status = useAntigravityAcpStore((s) => s.status)
  const activeSlot = useAntigravityAcpStore((s) => s.activeSlot)
  const slots = useAntigravityAcpStore((s) => s.slots)
  const transcript = useAntigravityAcpStore((s) => s.transcript)
  const composerText = useAntigravityAcpStore((s) => s.composerText)
  const prompting = useAntigravityAcpStore((s) => s.prompting)
  const stderrLogs = useAntigravityAcpStore((s) => s.stderrLogs)
  const pendingPermissions = useAntigravityAcpStore((s) => s.pendingPermissions)
  const configOptions = useAntigravityAcpStore((s) => s.configOptions)
  const lastStopReason = useAntigravityAcpStore((s) => s.lastStopReason)
  const hasRecentDraftWrite = useAntigravityAcpStore((s) => s.hasRecentDraftWrite)
  const recentDraftWriteSummary = useAntigravityAcpStore((s) => s.recentDraftWriteSummary)
  const lastLocalMcpSkipReason = useAntigravityAcpStore((s) => s.lastLocalMcpSkipReason)
  const activeSessionId = useAntigravityAcpStore((s) => s.activeSessionId)
  const activeAssistantId = useAntigravityAcpStore((s) => s.activeAssistantId)
  const authRequired = useAntigravityAcpStore((s) => s.authRequired)
  const error = useAntigravityAcpStore((s) => s.error)
  const mcpProfile = useAntigravityAcpStore((s) => s.mcpProfile)
  const localMcpProfile = useAntigravityAcpStore((s) => s.localMcpProfile)
  const parentCodeRepoWarning = useAntigravityAcpStore((s) => s.parentCodeRepoWarning)
  const resumableSessionId = useAntigravityAcpStore((s) => s.resumableSessionId)
  const resumableCwd = useAntigravityAcpStore((s) => s.resumableCwd)

  const applyStatusSnapshot = useAntigravityAcpStore((s) => s.applyStatusSnapshot)
  const applySessionCreated = useAntigravityAcpStore((s) => s.applySessionCreated)
  const beginPromptTurn = useAntigravityAcpStore((s) => s.beginPromptTurn)
  const finishPromptTurn = useAntigravityAcpStore((s) => s.finishPromptTurn)
  const setActiveSlot = useAntigravityAcpStore((s) => s.setActiveSlot)
  const setSlotComposerText = useAntigravityAcpStore((s) => s.setSlotComposerText)
  const setComposerText = useAntigravityAcpStore((s) => s.setComposerText)
  const setConfigOptions = useAntigravityAcpStore((s) => s.setConfigOptions)
  const setMcpProfile = useAntigravityAcpStore((s) => s.setMcpProfile)
  const setAuthRequired = useAntigravityAcpStore((s) => s.setAuthRequired)
  const setError = useAntigravityAcpStore((s) => s.setError)
  const clearTranscript = useAntigravityAcpStore((s) => s.clearTranscript)
  const clearStderr = useAntigravityAcpStore((s) => s.clearStderr)
  const dismissDraftWriteBanner = useAntigravityAcpStore((s) => s.dismissDraftWriteBanner)
  const markRecentDraftWrite = useAntigravityAcpStore((s) => s.markRecentDraftWrite)
  const appendSystemMessage = useAntigravityAcpStore((s) => s.appendSystemMessage)
  const handleAcpEvent = useAntigravityAcpStore((s) => s.handleAcpEvent)

  const pendingDraftCount = usePendingDraftCount(project?.path ?? "", dataVersion)

  const [detect, setDetect] = useState<DetectResult | null>(null)
  const [detecting, setDetecting] = useState(false)
  const [mcpStatus, setMcpStatus] = useState<LocalMcpStatus | null>(null)
  const [mcpBusy, setMcpBusy] = useState(false)
  const [writerPluginStatus, setWriterPluginStatus] = useState<WriterPluginStatus | null>(null)
  const [includeClaudeMd, setIncludeClaudeMd] = useState(false)
  const [pluginSyncBusy, setPluginSyncBusy] = useState(false)
  const [pluginGlobalBusy, setPluginGlobalBusy] = useState(false)
  const [pluginFeedback, setPluginFeedback] = useState<string | null>(null)
  const [pluginError, setPluginError] = useState<string | null>(null)
  const [globalInstallResult, setGlobalInstallResult] =
    useState<WriterPluginGlobalResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [enableHttpMcp, setEnableHttpMcp] = useState(status?.httpMcpEnabled ?? false)
  const [attachContext, setAttachContext] = useState(false)
  const [workspacePath, setWorkspacePath] = useState(status?.cwd ?? project?.path ?? "")
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null)
  const [savingDraftMsgId, setSavingDraftMsgId] = useState<string | null>(null)
  const [savedDraftMsgMap, setSavedDraftMsgMap] = useState<Record<string, string>>({})
  const [submittingPermIds, setSubmittingPermIds] = useState<Record<string, string>>({})
  const [showJumpToLatest, setShowJumpToLatest] = useState(false)
  const [draftDrawerOpen, setDraftDrawerOpen] = useState(false)
  const [snapshotIngestOpen, setSnapshotIngestOpen] = useState(false)
  const [opsExpanded, setOpsExpanded] = useState(false)
  const [snapshotIngestPreset, setSnapshotIngestPreset] = useState<{
    rawJson: string
    chapterNumber: number | null
    autoPreview: boolean
  } | null>(null)

  const mountedRef = useRef(true)
  const projectPathRef = useRef(project?.path ?? "")
  projectPathRef.current = project?.path ?? ""
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const transcriptRef = useRef<HTMLDivElement | null>(null)
  const isNearBottomRef = useRef(true)
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (project?.path) {
      setWorkspacePath(project.path)
    }
    setSnapshotIngestOpen(false)
    setSnapshotIngestPreset(null)
    setDraftDrawerOpen(false)
  }, [project?.path])

  const fetchMcpStatus = useCallback(async (): Promise<LocalMcpStatus | null> => {
    if (!isTauri()) return null
    try {
      const raw = await invoke<unknown>("mcp_server_status")
      return isValidLocalMcpStatus(raw) ? raw : null
    } catch {
      return null
    }
  }, [])

  const fetchWriterPluginStatus = useCallback(
    async (syncClaudeMdDefault = false) => {
      if (!isTauri()) return
      try {
        const raw = await getWriterPluginStatus(project?.path ?? null)
        if (!mountedRef.current) return
        if (isWriterPluginStatus(raw)) {
          setWriterPluginStatus(raw)
          if (syncClaudeMdDefault) {
            setIncludeClaudeMd(raw.projectHasClaudeMd)
          }
        } else {
          setWriterPluginStatus(null)
        }
      } catch {
        if (mountedRef.current) {
          setWriterPluginStatus(null)
        }
      }
    },
    [project?.path],
  )

  useEffect(() => {
    setPluginFeedback(null)
    setPluginError(null)
    void fetchWriterPluginStatus(true)
  }, [fetchWriterPluginStatus])

  const refreshState = useCallback(async () => {
    if (!isTauri()) return
    setDetecting(true)
    try {
      const [det, st, mcp] = await Promise.all([
        invoke<DetectResult>("antigravity_cli_detect"),
        getAntigravityAcpStatus(),
        fetchMcpStatus(),
      ])
      if (!mountedRef.current) return
      setDetect(det)
      if (st) {
        applyStatusSnapshot(st)
        setEnableHttpMcp(st.httpMcpEnabled)
        if (st.cwd) setWorkspacePath(st.cwd)
      }
      if (mcp) {
        setMcpStatus(mcp)
      }
    } catch (e) {
      if (mountedRef.current) setError(toErrorMessage(e))
    } finally {
      if (mountedRef.current) setDetecting(false)
    }
  }, [applyStatusSnapshot, fetchMcpStatus, setError])

  useEffect(() => {
    void refreshState()

    if (isTauri()) {
      void ensureAcpEventListener().catch((e) => {
        if (mountedRef.current) setError(toErrorMessage(e))
      })
    }

    const handleWindowFocus = () => {
      if (!isTauri()) return
      void Promise.all([
        fetchMcpStatus(),
        getAntigravityAcpStatus().catch(() => null),
      ]).then(([nextMcp, nextStatus]) => {
        if (!mountedRef.current) return
        if (nextMcp) setMcpStatus(nextMcp)
        if (nextStatus) {
          applyStatusSnapshot(nextStatus)
          if (nextStatus.connected) {
            setEnableHttpMcp(nextStatus.httpMcpEnabled)
          }
        }
      })
    }
    window.addEventListener("focus", handleWindowFocus)

    return () => {
      window.removeEventListener("focus", handleWindowFocus)
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = null
      }
    }
  }, [applyStatusSnapshot, fetchMcpStatus, refreshState, setError])

  // Smart auto-scroll: follow new streaming chunks only when user is near the bottom.
  useEffect(() => {
    const el = transcriptRef.current
    if (!el) return
    if (isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [transcript])

  const connected = status?.connected === true
  const inFlight = prompting || status?.inFlightPrompt === true
  const authMethods = useMemo(() => status?.authMethods ?? [], [status?.authMethods])
  const acpUnsupported = detect?.installed === true && detect?.acp_supported === false
  const canConnect =
    !busy && isTauri() && detect?.installed !== false && !acpUnsupported

  const chapterContext = useMemo(
    () => inferChapterContext(fileTree ?? [], selectedFile),
    [fileTree, selectedFile],
  )

  const memoryModeInfo = useMemo(
    () =>
      detectAntigravityMemoryMode(llmConfig, novelConfig, embeddingConfig, {
        providerConfigs: providerConfigs ?? {},
        defaultLlmModel: defaultLlmModel ?? "",
        aiChatModel: aiChatModel ?? "",
      }),
    [aiChatModel, defaultLlmModel, embeddingConfig, llmConfig, novelConfig, providerConfigs],
  )

  const selectedFileDisplayName = useMemo(
    () => (selectedFile ? getFileName(selectedFile) : ""),
    [selectedFile],
  )

  const attachedSnippet = useMemo(() => {
    if (!attachContext || !selectedFile || !fileContent) return null
    return truncateSurrogateSafe(fileContent, ACP_CONTEXT_MAX_CHARS)
  }, [attachContext, fileContent, selectedFile])


  const {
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
  } = useAntigravityAcpSessionActions({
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
  })

  const {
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
  } = useAntigravityAcpMessageActions({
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
  })

  const stopReasonIsHighlighted =
    lastStopReason === "max_tokens" ||
    lastStopReason === "refusal" ||
    lastStopReason === "cancelled"

  const stopReasonLabel = useMemo(() => {
    if (!lastStopReason) return null
    if (
      lastStopReason === "end_turn" ||
      lastStopReason === "max_tokens" ||
      lastStopReason === "refusal" ||
      lastStopReason === "cancelled"
    ) {
      return t(`antigravityAcp.stopReason.${lastStopReason}`)
    }
    return t("antigravityAcp.stopReason.label", { reason: lastStopReason })
  }, [lastStopReason, t])

  const snapshotCandidateByItemId = useMemo(() => {
    const map = new Map<string, SnapshotJsonCandidate>()
    if (!project?.path?.trim()) return map
    for (const item of transcript) {
      const isStreamingMessage = prompting && activeAssistantId === item.id
      if (item.role !== "assistant" || isStreamingMessage || item.text.trim().length === 0) {
        continue
      }
      const candidate = extractSnapshotJsonCandidate(item.text)
      if (candidate) {
        map.set(item.id, candidate)
      }
    }
    return map
  }, [transcript, prompting, activeAssistantId, project?.path])

  const effectiveParentRepoWarning = activeSessionId
    ? parentCodeRepoWarning?.trim() || null
    : parentCodeRepoWarning?.trim() || writerPluginStatus?.parentCodeRepoWarning?.trim() || null

  const isReviewerSlot = activeSlot === "reviewer"
  const isArchitectSlot = activeSlot === "architect"
  const isProfileLockedSlot = isReviewerSlot || isArchitectSlot
  const displayedMcpProfile: McpToolProfile = isReviewerSlot
    ? "reviewer"
    : isArchitectSlot
      ? "architect"
      : mcpProfile
  const handleMcpProfileChange = useCallback(
    (nextProfile: McpToolProfile) => {
      if (isProfileLockedSlot) return
      setMcpProfile(nextProfile)
    },
    [isProfileLockedSlot, setMcpProfile],
  )
  const profileChangePending =
    !isProfileLockedSlot &&
    connected &&
    Boolean(activeSessionId) &&
    Boolean(localMcpProfile) &&
    mcpProfile !== localMcpProfile

  const mcpStale = Boolean(connected && activeSessionId && status?.localMcpStale)
  const opsAttentionCount = [
    mcpStale,
    Boolean(pluginError),
    profileChangePending,
    !mcpStale && Boolean(connected && activeSessionId && mcpStatus && !mcpStatus.running),
    Boolean(detect?.installed === false || acpUnsupported),
  ].filter(Boolean).length

  const capsuleStatusText = connected
    ? opsAttentionCount > 0
      ? t("antigravityAcp.statusCapsule.connectedWithAttention", { count: opsAttentionCount })
      : t("antigravityAcp.statusCapsule.connectedReady")
    : opsAttentionCount > 0
      ? t("antigravityAcp.statusCapsule.attentionRequired", { count: opsAttentionCount })
      : t("antigravityAcp.statusCapsule.disconnected")

  const globalEnableCommand =
    globalInstallResult?.enableCommand || "agy plugin enable niko-buddy-writer"
  const globalDisableCommand =
    globalInstallResult?.disableCommand || "agy plugin disable niko-buddy-writer"

  return (
    <div
      className="flex h-full flex-col gap-3 overflow-hidden p-4"
      data-testid="antigravity-acp-view"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/60 pb-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <Bot className="h-5 w-5 text-primary" aria-hidden="true" />
            <h1 className="text-lg font-semibold">{t("antigravityAcp.title")}</h1>
            {connected && (
              <span
                className="inline-flex items-center gap-1 rounded-full bg-success/15 px-2 py-0.5 text-xs text-success-foreground"
                data-testid="acp-connected-badge"
              >
                <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                {status?.agentName ?? "Antigravity ACP"}
                {status?.agentVersion ? ` v${status.agentVersion}` : ""}
              </span>
            )}
            {stopReasonLabel && (
              <span
                data-testid="acp-stop-reason-badge"
                className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  stopReasonIsHighlighted
                    ? "border border-warning/50 bg-warning/15 text-warning-foreground"
                    : "bg-muted text-muted-foreground"
                }`}
              >
                {stopReasonLabel}
              </span>
            )}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {t("antigravityAcp.subtitle")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {pendingDraftCount !== null && pendingDraftCount > 0 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={openMainControlDrafts}
              data-testid="acp-pending-drafts-badge"
              className="border-warning/50 bg-warning/10 text-warning-foreground hover:bg-warning/20"
            >
              <FileText className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              {t("antigravityAcp.pendingDraftsBadge", { count: pendingDraftCount })}
            </Button>
          )}
          <Button
            type="button"
            variant={draftDrawerOpen ? "secondary" : "outline"}
            size="sm"
            disabled={!project?.path?.trim()}
            aria-pressed={draftDrawerOpen}
            onClick={() => setDraftDrawerOpen((prev) => !prev)}
            data-testid="acp-toggle-draft-drawer-btn"
          >
            <FileText className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {draftDrawerOpen
              ? t("antigravityAcp.draftDrawer.hideBtn")
              : pendingDraftCount !== null && pendingDraftCount > 0
                ? t("antigravityAcp.draftDrawer.showBtnWithCount", { count: pendingDraftCount })
                : t("antigravityAcp.draftDrawer.showBtn")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={openExternalControlSettings}
            data-testid="acp-open-mcp-settings"
          >
            {t("antigravityAcp.openMcpSettings")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              clearSavedDraftsForSlot(transcript)
              clearTranscript(activeSlot)
            }}
            disabled={transcript.length === 0 || prompting}
            data-testid="acp-clear-transcript-btn"
          >
            <Trash2 className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {t("antigravityAcp.clearTranscript")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              void refreshState()
              void fetchWriterPluginStatus(false)
            }}
            disabled={detecting || busy}
            data-testid="acp-refresh-btn"
          >
            <RefreshCw
              className={`mr-1 h-3.5 w-3.5 ${detecting ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            {t("antigravityAcp.recheck")}
          </Button>
          {connected ? (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={() => void handleDisconnect()}
              disabled={busy}
              data-testid="acp-disconnect-btn"
            >
              <Plug className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              {t("antigravityAcp.disconnect")}
            </Button>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void handleConnect()}
                disabled={!canConnect}
                data-testid="acp-connect-btn"
              >
                {busy ? (
                  <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <PlugZap className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                )}
                {t("antigravityAcp.connect")}
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => void handleConnectAndStart()}
                disabled={!canConnect || prompting || !workspacePath.trim()}
                data-testid="acp-connect-and-start-btn"
              >
                {busy ? (
                  <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <PlugZap className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                )}
                {t("antigravityAcp.connectAndStart")}
              </Button>
            </>
          )}
        </div>
      </div>

      {/* Collapsible Connection Status Capsule (hides 6-layer ops strips by default) */}
      <div
        data-testid="acp-status-capsule"
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span
            aria-hidden="true"
            className={`h-2 w-2 rounded-full ${
              opsAttentionCount > 0
                ? "bg-warning"
                : connected
                  ? "bg-success"
                  : "bg-muted-foreground/50"
            }`}
          />
          <span className="font-medium text-foreground">{capsuleStatusText}</span>
          {opsAttentionCount > 0 && (
            <span
              data-testid="acp-ops-attention-badge"
              className="rounded-full bg-warning/20 px-2 py-0.5 text-[10px] font-medium text-warning-foreground"
            >
              {opsAttentionCount}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {mcpStale && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 border-warning/50 px-2 text-[11px] text-warning-foreground"
              disabled={busy || mcpBusy || prompting || !workspacePath.trim()}
              onClick={() => {
                if (status?.localMcpStaleReason === "mcp_server_stopped" || !mcpStatus?.running) {
                  void handleStartMcpAndRebuildSession()
                } else {
                  void handleRebuildSessionWithMcp()
                }
              }}
              data-testid="acp-capsule-quick-fix-btn"
            >
              {status?.localMcpStaleReason === "mcp_server_stopped" || !mcpStatus?.running
                ? t("antigravityAcp.mcpStrip.restartMcpAndRebuild")
                : t("antigravityAcp.mcpStrip.rebuildSession")}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 gap-1 px-2 text-[11px]"
            aria-expanded={opsExpanded}
            aria-controls="acp-ops-panel"
            onClick={() => setOpsExpanded((prev) => !prev)}
            data-testid="acp-ops-details-toggle"
          >
            <span>
              {opsExpanded
                ? t("antigravityAcp.statusCapsule.hideDetails")
                : opsAttentionCount > 0
                  ? t("antigravityAcp.statusCapsule.showDetailsWithCount", {
                      count: opsAttentionCount,
                    })
                  : t("antigravityAcp.statusCapsule.showDetails")}
            </span>
            <ChevronDown
              className={`h-3.5 w-3.5 transition-transform ${opsExpanded ? "rotate-180" : ""}`}
              aria-hidden="true"
            />
          </Button>
        </div>
      </div>

      <AntigravityAcpOpsPanel
        acpUnsupported={acpUnsupported}
        activeSessionId={activeSessionId}
        busy={busy}
        connected={connected}
        detect={detect}
        displayedMcpProfile={displayedMcpProfile}
        effectiveParentRepoWarning={effectiveParentRepoWarning}
        enableHttpMcp={enableHttpMcp}
        globalDisableCommand={globalDisableCommand}
        globalEnableCommand={globalEnableCommand}
        globalInstallResult={globalInstallResult}
        handleInstallGlobalWriterPlugin={handleInstallGlobalWriterPlugin}
        handleMcpProfileChange={handleMcpProfileChange}
        handleNewSession={handleNewSession}
        handlePickWorkspace={handlePickWorkspace}
        handleRebuildSessionWithMcp={handleRebuildSessionWithMcp}
        handleStartLocalMcp={handleStartLocalMcp}
        handleStartMcpAndRebuildSession={handleStartMcpAndRebuildSession}
        handleSyncProjectWriterPlugin={handleSyncProjectWriterPlugin}
        includeClaudeMd={includeClaudeMd}
        isArchitectSlot={isArchitectSlot}
        isProfileLockedSlot={isProfileLockedSlot}
        isReviewerSlot={isReviewerSlot}
        lastLocalMcpSkipReason={lastLocalMcpSkipReason}
        localMcpProfile={localMcpProfile}
        mcpBusy={mcpBusy}
        mcpProfile={mcpProfile}
        mcpStatus={mcpStatus}
        memoryModeInfo={memoryModeInfo}
        openExternalControlSettings={openExternalControlSettings}
        openManualSnapshotIngest={openManualSnapshotIngest}
        openNovelExtractSettings={openNovelExtractSettings}
        opsExpanded={opsExpanded}
        pluginError={pluginError}
        pluginFeedback={pluginFeedback}
        pluginGlobalBusy={pluginGlobalBusy}
        pluginSyncBusy={pluginSyncBusy}
        profileChangePending={profileChangePending}
        project={project}
        prompting={prompting}
        setEnableHttpMcp={setEnableHttpMcp}
        setIncludeClaudeMd={setIncludeClaudeMd}
        setWorkspacePath={setWorkspacePath}
        status={status}
        t={t}
        workspacePath={workspacePath}
        writerPluginStatus={writerPluginStatus}
      />

      <p className="px-1 text-[11px] text-muted-foreground" data-testid="acp-compliance-notice">
        {t("antigravityAcp.complianceNotice")}
      </p>

      {/* Multi-role ACP slot switcher & non-destructive Reviewer [RO] handoff bar */}
      <AntigravityAcpSlotBar
        activeSlot={activeSlot}
        slots={slots}
        connected={connected}
        busy={busy}
        workspaceReady={Boolean(workspacePath.trim())}
        hasRecentDraftWrite={slots.writer.hasRecentDraftWrite}
        onSwitchSlot={(slot) => void handleSwitchSlot(slot)}
        onHandOffToReviewer={() => void handleHandOffToReviewerSlot()}
      />

      <AntigravityAcpTranscriptPane
        activeAssistantId={activeAssistantId}
        activeSessionId={activeSessionId}
        activeSlot={activeSlot}
        attachContext={attachContext}
        attachedSnippet={attachedSnippet}
        authMethods={authMethods}
        authRequired={authRequired}
        busy={busy}
        chapterContext={chapterContext}
        clearStderr={clearStderr}
        composerText={composerText}
        configOptions={configOptions}
        connected={connected}
        copiedMsgId={copiedMsgId}
        dismissDraftWriteBanner={dismissDraftWriteBanner}
        displayedMcpProfile={displayedMcpProfile}
        draftDrawerOpen={draftDrawerOpen}
        error={error}
        fileContent={fileContent}
        handleAuthenticate={handleAuthenticate}
        handleCancel={handleCancel}
        handleConfigChange={handleConfigChange}
        handleCopyMessage={handleCopyMessage}
        handleDraftAdopted={handleDraftAdopted}
        handlePermissionDecision={handlePermissionDecision}
        handleResumeSession={handleResumeSession}
        handleSaveMessageAsDraft={handleSaveMessageAsDraft}
        handleSelectQuickActionPrompt={handleSelectQuickActionPrompt}
        handleSend={handleSend}
        handleTranscriptScroll={handleTranscriptScroll}
        hasRecentDraftWrite={hasRecentDraftWrite}
        inFlight={inFlight}
        isProfileLockedSlot={isProfileLockedSlot}
        jumpToLatest={jumpToLatest}
        localMcpProfile={localMcpProfile}
        openMainControlDrafts={openMainControlDrafts}
        openMainControlGateRerun={openMainControlGateRerun}
        openManualSnapshotIngest={openManualSnapshotIngest}
        openMemoryCenter={openMemoryCenter}
        openMessageSnapshotPreview={openMessageSnapshotPreview}
        openNovelExtractSettings={openNovelExtractSettings}
        openReviewCenter={openReviewCenter}
        pendingDraftCount={pendingDraftCount}
        pendingPermissions={pendingPermissions}
        project={project}
        promptInputRef={promptInputRef}
        prompting={prompting}
        recentDraftWriteSummary={recentDraftWriteSummary}
        resumableCwd={resumableCwd}
        resumableSessionId={resumableSessionId}
        savedDraftMsgMap={savedDraftMsgMap}
        savingDraftMsgId={savingDraftMsgId}
        selectedFile={selectedFile}
        selectedFileDisplayName={selectedFileDisplayName}
        setAttachContext={setAttachContext}
        setComposerText={setComposerText}
        setDraftDrawerOpen={setDraftDrawerOpen}
        showJumpToLatest={showJumpToLatest}
        snapshotCandidateByItemId={snapshotCandidateByItemId}
        status={status}
        stderrLogs={stderrLogs}
        submittingPermIds={submittingPermIds}
        t={t}
        transcript={transcript}
        transcriptRef={transcriptRef}
        workspacePath={workspacePath}
      />

      <AntigravitySnapshotIngestDialog
        key={project?.path ?? ""}
        open={snapshotIngestOpen}
        onOpenChange={handleSnapshotIngestOpenChange}
        projectPath={project?.path ?? ""}
        fileTree={fileTree ?? []}
        defaultChapterPath={selectedFile}
        initialRawJson={snapshotIngestPreset?.rawJson ?? null}
        initialChapterNumber={snapshotIngestPreset?.chapterNumber ?? null}
        autoPreview={Boolean(snapshotIngestPreset?.autoPreview)}
        onPrefillPrompt={handleSelectQuickActionPrompt}
        onCommitted={() => {
          bumpDataVersion()
        }}
      />
    </div>
  )
}
