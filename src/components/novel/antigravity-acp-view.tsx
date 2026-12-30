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
 * - Never invokes `mcp_server_token`; `full` scope elevation requires explicit confirmation.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { ensureAcpEventListener, useAntigravityAcpStore, type AcpTranscriptItem, type AntigravityAcpStoreState } from "@/stores/antigravity-acp-store"
import {
  loadPersistedAcpSlotModelPrefs,
  loadPersistedAcpSlotSessions,
  loadPersistedBlindReviewMode,
  loadPersistedExtraMcpNames,
  removePersistedAcpSlotSession,
  savePersistedAcpSlotSession,
  savePersistedBlindReviewMode,
} from "@/stores/antigravity-acp-session-persistence"
import { isTauri } from "@/lib/platform"
import { getFileName } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { DEFAULT_NOVEL_CONFIG, foldLegacyNovelConfigPatch, getNovelTaskModel, resolveNovelTaskModels } from "@/lib/novel-config-defaults"
import { detectAntigravityMemoryMode } from "@/lib/novel/memory"
import { resolveSearchConfig } from "@/lib/web-search"
import { resolveRecommendedHybridModelKey } from "@/components/settings/sections/novel-antigravity-hybrid-card"
import { usePendingDraftCount } from "@/components/layout/writing-workspace-widgets"
import {
  ACP_ROLE_SLOTS,
  getAntigravityAcpStatus,
  getWriterPluginStatus,
  isWriterPluginStatus,
  switchAntigravityAcpSlot,
  type AcpContextAttachMode,
  type AcpExtraMcpServerSpec,
  type AcpRoleSlotId,
  type McpToolProfile,
  type WriterPluginGlobalResult,
  type WriterPluginStatus,
} from "@/lib/antigravity-acp-client"
import {
  buildNativeAgyHandoffBrief,
  deriveExternalMcpCandidates,
} from "./antigravity-acp-ecosystem-helpers"
import {
  buildSessionRecoveryFallbackPrompt,
  buildTranscriptMarkdownExport,
  extractLatestAssistantSummary,
  extractLatestPrepareId,
} from "./antigravity-acp-handoff-helpers"
import { inferChapterContext } from "./antigravity-acp-quick-actions"
import { AntigravityAcpSlotBar } from "./antigravity-acp-slot-bar"
import { AntigravitySnapshotIngestDialog } from "./antigravity-snapshot-ingest-dialog"
import { AntigravityAcpOpsPanel } from "./antigravity-acp-ops-strips"
import { AntigravityAcpTranscriptPane } from "./antigravity-acp-transcript-pane"
import {
  AcpCapabilitiesStrip,
  AntigravityAcpHeader,
  AntigravityAcpStatusCapsule,
  computeAcpOpsStatusMeta,
  resolveStopReasonBadge,
  type AcpOpsProps,
  type AcpTranscriptProps,
} from "./antigravity-acp-view-sections"
import { runSendAcpPromptAction } from "./antigravity-acp-action-helpers"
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
import { useAcpKeyboardShortcuts, useAntigravityAcpAllround } from "./use-antigravity-acp-allround"
import type { AcpPromptAttachmentsPayload } from "./antigravity-acp-composer-palettes"

export { ACP_CONTEXT_MAX_CHARS, truncateSurrogateSafe }

function buildSlotMetaKey(slots: AntigravityAcpStoreState["slots"] | undefined): string {
  if (!slots) return ""
  const keys = ["writer", "reviewer", "architect"] as const
  return keys
    .map((k) => {
      const s = slots[k]
      if (!s) return ""
      return [
        s.sessionId ?? "",
        s.cwd ?? "",
        s.mcpProfile ?? "",
        s.localMcpProfile ?? "",
        s.attachedLocalMcp ? "1" : "0",
        s.prompting ? "1" : "0",
        s.pendingPermissions?.length ?? 0,
        s.hasRecentDraftWrite ? "1" : "0",
        s.resumableSessionId ?? "",
        s.resumableCwd ?? "",
        s.resumableAttachLocalMcp ? "1" : "0",
        s.resumableMcpProfile ?? "",
        s.resumableSource ?? "",
        s.preferredModel ?? "",
        s.preferredEffort ?? "",
      ].join(":")
    })
    .join("|")
}

/** 仅在 slot 低频元数据变化时更新引用，避免输入草稿或流式 token 引起顶层重渲染。 */
function useSlotBarSnapshot() {
  const cacheRef = useRef<{ key: string; slots: AntigravityAcpStoreState["slots"] } | null>(null)
  return useAntigravityAcpStore((s) => {
    const key = buildSlotMetaKey(s.slots)
    if (cacheRef.current && cacheRef.current.key === key) {
      return cacheRef.current.slots
    }
    cacheRef.current = { key, slots: s.slots }
    return s.slots
  })
}

/** 仅在 transcript 消息数量/首尾 id 变化时更新引用，隔离流式 token 追加导致的顶层重渲染。 */
function useTranscriptStructureSnapshot() {
  const cacheRef = useRef<{ key: string; transcript: AcpTranscriptItem[] } | null>(null)
  return useAntigravityAcpStore((s) => {
    const list = s.transcript ?? []
    const lastId = list.length > 0 ? list[list.length - 1]!.id : ""
    const firstId = list.length > 0 ? list[0]!.id : ""
    const key = `${s.activeSlot}:${list.length}:${firstId}:${lastId}`
    if (cacheRef.current && cacheRef.current.key === key) {
      return cacheRef.current.transcript
    }
    cacheRef.current = { key, transcript: list }
    return list
  })
}

function useAcpStoreSubscriptions() {
  const wiki = {
    project: useWikiStore((s) => s.project),
    fileTree: useWikiStore((s) => s.fileTree),
    selectedFile: useWikiStore((s) => s.selectedFile),
    fileContent: useWikiStore((s) => s.fileContent),
    dataVersion: useWikiStore((s) => s.dataVersion),
    bumpDataVersion: useWikiStore((s) => s.bumpDataVersion),
    setSelectedFile: useWikiStore((s) => s.setSelectedFile),
    setFileTree: useWikiStore((s) => s.setFileTree),
    setActiveView: useWikiStore((s) => s.setActiveView),
    setActiveSettingsCategory: useWikiStore((s) => s.setActiveSettingsCategory),
    llmConfig: useWikiStore((s) => s.llmConfig),
    novelConfig: useWikiStore((s) => s.novelConfig),
    setNovelConfig: useWikiStore((s) => s.setNovelConfig),
    embeddingConfig: useWikiStore((s) => s.embeddingConfig),
    providerConfigs: useWikiStore((s) => s.providerConfigs),
    defaultLlmModel: useWikiStore((s) => s.defaultLlmModel),
    aiChatModel: useWikiStore((s) => s.aiChatModel),
    mcpConfig: useWikiStore((s) => s.mcpConfig),
    searchApiConfig: useWikiStore((s) => s.searchApiConfig),
    offlineMode: useWikiStore((s) => s.offlineMode),
  }
  const acp = {
    status: useAntigravityAcpStore((s) => s.status),
    activeSlot: useAntigravityAcpStore((s) => s.activeSlot),
    slots: useSlotBarSnapshot(),
    transcriptStructure: useTranscriptStructureSnapshot(),
    prompting: useAntigravityAcpStore((s) => s.prompting),
    stderrLogs: useAntigravityAcpStore((s) => s.stderrLogs),
    pendingPermissions: useAntigravityAcpStore((s) => s.pendingPermissions),
    configOptions: useAntigravityAcpStore((s) => s.configOptions),
    lastStopReason: useAntigravityAcpStore((s) => s.lastStopReason),
    hasRecentDraftWrite: useAntigravityAcpStore((s) => s.hasRecentDraftWrite),
    recentDraftWriteSummary: useAntigravityAcpStore((s) => s.recentDraftWriteSummary),
    lastLocalMcpSkipReason: useAntigravityAcpStore((s) => s.lastLocalMcpSkipReason),
    activeSessionId: useAntigravityAcpStore((s) => s.activeSessionId),
    activeAssistantId: useAntigravityAcpStore((s) => s.activeAssistantId),
    authRequired: useAntigravityAcpStore((s) => s.authRequired),
    error: useAntigravityAcpStore((s) => s.error),
    mcpProfile: useAntigravityAcpStore((s) => s.mcpProfile),
    localMcpProfile: useAntigravityAcpStore((s) => s.localMcpProfile),
    parentCodeRepoWarning: useAntigravityAcpStore((s) => s.parentCodeRepoWarning),
    resumableSessionId: useAntigravityAcpStore((s) => s.resumableSessionId),
    resumableCwd: useAntigravityAcpStore((s) => s.resumableCwd),
    resumableSource: useAntigravityAcpStore((s) => s.resumableSource),
    planEntries: useAntigravityAcpStore((s) => s.planEntries),
    currentMode: useAntigravityAcpStore((s) => s.currentMode),
    availableCommands: useAntigravityAcpStore((s) => s.availableCommands),
    lastUsage: useAntigravityAcpStore((s) => s.lastUsage),
    cumulativeUsage: useAntigravityAcpStore((s) => s.cumulativeUsage),
    contextWindowUsed: useAntigravityAcpStore((s) => s.contextWindowUsed),
    contextWindowSize: useAntigravityAcpStore((s) => s.contextWindowSize),
    sessionHistory: useAntigravityAcpStore((s) => s.sessionHistory),
    attachContextMode: useAntigravityAcpStore((s) => s.attachContextMode),
    savedDraftMsgMap: useAntigravityAcpStore((s) => s.savedDraftMsgMap),
    allowWriterFullLegacy: useAntigravityAcpStore((s) => s.allowWriterFullLegacy),
    blindReviewHandoffMode: useAntigravityAcpStore((s) => s.blindReviewHandoffMode),
    enabledExtraMcpNames: useAntigravityAcpStore((s) => s.enabledExtraMcpNames),
    draftDrawerOpen: useAntigravityAcpStore((s) => s.draftDrawerOpen),
    contextSidebarOpen: useAntigravityAcpStore((s) => s.contextSidebarOpen),
    applyStatusSnapshot: useAntigravityAcpStore((s) => s.applyStatusSnapshot),
    applySessionCreated: useAntigravityAcpStore((s) => s.applySessionCreated),
    beginPromptTurn: useAntigravityAcpStore((s) => s.beginPromptTurn),
    finishPromptTurn: useAntigravityAcpStore((s) => s.finishPromptTurn),
    setActiveSlot: useAntigravityAcpStore((s) => s.setActiveSlot),
    setSlotComposerText: useAntigravityAcpStore((s) => s.setSlotComposerText),
    setComposerText: useAntigravityAcpStore((s) => s.setComposerText),
    setConfigOptions: useAntigravityAcpStore((s) => s.setConfigOptions),
    setMcpProfile: useAntigravityAcpStore((s) => s.setMcpProfile),
    setAllowWriterFullLegacy: useAntigravityAcpStore((s) => s.setAllowWriterFullLegacy),
    toggleEnabledExtraMcpName: useAntigravityAcpStore((s) => s.toggleEnabledExtraMcpName),
    hydrateEnabledExtraMcpNames: useAntigravityAcpStore((s) => s.hydrateEnabledExtraMcpNames),
    setDraftDrawerOpen: useAntigravityAcpStore((s) => s.setDraftDrawerOpen),
    setContextSidebarOpen: useAntigravityAcpStore((s) => s.setContextSidebarOpen),
    setAttachContextMode: useAntigravityAcpStore((s) => s.setAttachContextMode),
    recordSavedDraftForMessage: useAntigravityAcpStore((s) => s.recordSavedDraftForMessage),
    setAuthRequired: useAntigravityAcpStore((s) => s.setAuthRequired),
    setError: useAntigravityAcpStore((s) => s.setError),
    clearTranscript: useAntigravityAcpStore((s) => s.clearTranscript),
    clearStderr: useAntigravityAcpStore((s) => s.clearStderr),
    dismissDraftWriteBanner: useAntigravityAcpStore((s) => s.dismissDraftWriteBanner),
    dismissAllDraftWriteBanners: useAntigravityAcpStore((s) => s.dismissAllDraftWriteBanners),
    markRecentDraftWrite: useAntigravityAcpStore((s) => s.markRecentDraftWrite),
    appendSystemMessage: useAntigravityAcpStore((s) => s.appendSystemMessage),
    hydratePersistedSlotSessions: useAntigravityAcpStore((s) => s.hydratePersistedSlotSessions),
    clearPersistedSlotResume: useAntigravityAcpStore((s) => s.clearPersistedSlotResume),
    handleAcpEvent: useAntigravityAcpStore((s) => s.handleAcpEvent),
  }
  return { wiki, acp }
}

function useAcpViewLocalState(initialHttpMcp: boolean, initialCwd: string, projectPath: string) {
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
  const [globalInstallResult, setGlobalInstallResult] = useState<WriterPluginGlobalResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [enableHttpMcp, setEnableHttpMcp] = useState(initialHttpMcp)
  const [workspacePath, setWorkspacePath] = useState(initialCwd)
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null)
  const [transcriptExported, setTranscriptExported] = useState(false)
  const [nativeHandoffCopied, setNativeHandoffCopied] = useState(false)
  const [savingDraftMsgId, setSavingDraftMsgId] = useState<string | null>(null)
  const [submittingPermIds, setSubmittingPermIds] = useState<Record<string, string>>({})
  const [showJumpToLatest, setShowJumpToLatest] = useState(false)
  const [snapshotIngestOpen, setSnapshotIngestOpen] = useState(false)
  const [opsExpanded, setOpsExpanded] = useState(false)
  const [snapshotIngestPreset, setSnapshotIngestPreset] = useState<{ rawJson: string; chapterNumber: number | null; autoPreview: boolean } | null>(null)

  const mountedRef = useRef(true)
  const projectPathRef = useRef(projectPath)
  projectPathRef.current = projectPath
  const prevProjectPathRef = useRef(projectPath)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const exportTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const handoffTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const transcriptRef = useRef<HTMLDivElement | null>(null)
  const isNearBottomRef = useRef(true)
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (exportTimerRef.current !== null) {
        clearTimeout(exportTimerRef.current)
        exportTimerRef.current = null
      }
      if (handoffTimerRef.current !== null) {
        clearTimeout(handoffTimerRef.current)
        handoffTimerRef.current = null
      }
    }
  }, [])
  useEffect(() => {
    if (projectPath) setWorkspacePath(projectPath)
    if (prevProjectPathRef.current !== projectPath) {
      prevProjectPathRef.current = projectPath
      setSnapshotIngestOpen(false)
      setSnapshotIngestPreset(null)
      useAntigravityAcpStore.getState().setDraftDrawerOpen(false)
      useAntigravityAcpStore.getState().setContextSidebarOpen(false)
    }
  }, [projectPath])

  return {
    detect, setDetect, detecting, setDetecting, mcpStatus, setMcpStatus, mcpBusy, setMcpBusy,
    writerPluginStatus, setWriterPluginStatus, includeClaudeMd, setIncludeClaudeMd,
    pluginSyncBusy, setPluginSyncBusy, pluginGlobalBusy, setPluginGlobalBusy,
    pluginFeedback, setPluginFeedback, pluginError, setPluginError,
    globalInstallResult, setGlobalInstallResult, busy, setBusy,
    enableHttpMcp, setEnableHttpMcp,
    workspacePath, setWorkspacePath, copiedMsgId, setCopiedMsgId,
    transcriptExported, setTranscriptExported,
    nativeHandoffCopied, setNativeHandoffCopied,
    savingDraftMsgId, setSavingDraftMsgId,
    submittingPermIds, setSubmittingPermIds, showJumpToLatest, setShowJumpToLatest,
    snapshotIngestOpen, setSnapshotIngestOpen,
    opsExpanded, setOpsExpanded, snapshotIngestPreset, setSnapshotIngestPreset,
    mountedRef, projectPathRef, copiedTimerRef, exportTimerRef, handoffTimerRef, transcriptRef, isNearBottomRef, promptInputRef,
  }
}

function syncHttpMcpWhenConnected(status: { connected: boolean; httpMcpEnabled: boolean }, setEnableHttpMcp: (enabled: boolean) => void) {
  if (status.connected) setEnableHttpMcp(status.httpMcpEnabled)
}

function useAcpLifecycleSync(params: {
  projectPath: string | undefined
  state: ReturnType<typeof useAcpViewLocalState>
  applyStatusSnapshot: ReturnType<typeof useAcpStoreSubscriptions>["acp"]["applyStatusSnapshot"]
  setError: ReturnType<typeof useAcpStoreSubscriptions>["acp"]["setError"]
}) {
  const { projectPath, state, applyStatusSnapshot, setError } = params
  const {
    mountedRef, copiedTimerRef, setPluginFeedback, setPluginError,
    setWriterPluginStatus, setIncludeClaudeMd, setDetecting, setDetect, setEnableHttpMcp, setWorkspacePath, setMcpStatus,
  } = state

  const fetchMcpStatus = useCallback(async (): Promise<LocalMcpStatus | null> => {
    if (!isTauri()) return null
    try {
      const raw = await invokeTyped("mcp_server_status")
      return isValidLocalMcpStatus(raw) ? raw : null
    } catch (err) {
      logger.warn("AntigravityAcpView", "fetchMcpStatus failed", { error: toErrorMessage(err) }); return null
    }
  }, [])

  const fetchWriterPluginStatus = useCallback(async (syncClaudeMdDefault = false) => {
    if (!isTauri()) return
    try {
      const raw = await getWriterPluginStatus(projectPath ?? null)
      if (!mountedRef.current) return
      if (isWriterPluginStatus(raw)) {
        setWriterPluginStatus(raw)
        if (syncClaudeMdDefault) setIncludeClaudeMd(raw.projectHasClaudeMd)
      } else {
        setWriterPluginStatus(null)
      }
    } catch (err) {
      logger.warn("AntigravityAcpView", "fetchWriterPluginStatus failed", { error: toErrorMessage(err) }); if (mountedRef.current) setWriterPluginStatus(null)
    }
  }, [mountedRef, projectPath, setIncludeClaudeMd, setWriterPluginStatus])

  useEffect(() => {
    setPluginFeedback(null)
    setPluginError(null)
    void fetchWriterPluginStatus(true)
  }, [fetchWriterPluginStatus, setPluginError, setPluginFeedback])

  const refreshState = useCallback(async () => {
    if (!isTauri()) return
    setDetecting(true)
    try {
      const [det, st, mcp] = await Promise.all([
        invokeTyped("antigravity_cli_detect"),
        getAntigravityAcpStatus(),
        fetchMcpStatus(),
      ])
      if (!mountedRef.current) return
      setDetect(det && typeof det === "object" && typeof det.installed === "boolean" ? det : null)
      if (st) {
        const handoffSlot = useAntigravityAcpStore.getState().consumeSlotHandoff()
        let effectiveStatus = st
        if (handoffSlot && st.connected && st.activeSlot !== handoffSlot) {
          try {
            const switched = await switchAntigravityAcpSlot(handoffSlot)
            if (!mountedRef.current) return
            if (switched) effectiveStatus = switched
          } catch (switchErr) {
            logger.warn("AntigravityAcpView", "handoff switchAntigravityAcpSlot failed", {
              slot: handoffSlot,
              error: toErrorMessage(switchErr),
            })
          }
        }
        applyStatusSnapshot(effectiveStatus)
        if (handoffSlot && effectiveStatus.activeSlot !== handoffSlot) {
          useAntigravityAcpStore.getState().setActiveSlot(handoffSlot)
        }
        syncHttpMcpWhenConnected(effectiveStatus, setEnableHttpMcp)
        if (effectiveStatus.cwd) setWorkspacePath(effectiveStatus.cwd)
      } else {
        const handoffSlot = useAntigravityAcpStore.getState().consumeSlotHandoff()
        if (handoffSlot) useAntigravityAcpStore.getState().setActiveSlot(handoffSlot)
      }
      if (mcp) setMcpStatus(mcp)
    } catch (e) {
      if (mountedRef.current) setError(toErrorMessage(e))
    } finally {
      if (mountedRef.current) setDetecting(false)
    }
  }, [applyStatusSnapshot, fetchMcpStatus, mountedRef, setDetect, setDetecting, setEnableHttpMcp, setError, setMcpStatus, setWorkspacePath])

  useEffect(() => {
    void refreshState()
    if (isTauri()) {
      void ensureAcpEventListener().catch((e) => {
        logger.warn("AntigravityAcpView", "ensureAcpEventListener failed", { error: toErrorMessage(e) }); if (mountedRef.current) setError(toErrorMessage(e))
      })
    }
    const handleWindowFocus = () => {
      if (!isTauri()) return
      void Promise.all([fetchMcpStatus(), getAntigravityAcpStatus().catch((err) => { logger.warn("AntigravityAcpView", "focus getAntigravityAcpStatus failed", { error: toErrorMessage(err) }); return null })]).then(([nextMcp, nextStatus]) => {
        if (!mountedRef.current) return
        if (nextMcp) setMcpStatus(nextMcp)
        if (nextStatus) {
          applyStatusSnapshot(nextStatus)
          syncHttpMcpWhenConnected(nextStatus, setEnableHttpMcp)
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
  }, [applyStatusSnapshot, copiedTimerRef, fetchMcpStatus, mountedRef, refreshState, setEnableHttpMcp, setError, setMcpStatus])

  return { fetchMcpStatus, fetchWriterPluginStatus, refreshState }
}

function useAcpViewActionsFacade(params: {
  wiki: ReturnType<typeof useAcpStoreSubscriptions>["wiki"]
  acp: ReturnType<typeof useAcpStoreSubscriptions>["acp"]
  local: ReturnType<typeof useAcpViewLocalState>
  sync: ReturnType<typeof useAcpLifecycleSync>
  canConnect: boolean
  connected: boolean
  chapterContext: ReturnType<typeof inferChapterContext>
  selectedExtraMcpServers: AcpExtraMcpServerSpec[]
  additionalDirs: string[]
  selectedAgent: string
  sandboxMode: boolean
  t: ReturnType<typeof useTranslation>["t"]
  i18n: ReturnType<typeof useTranslation>["i18n"]
}) {
  const { wiki, acp, local, sync, canConnect, connected, chapterContext, selectedExtraMcpServers, additionalDirs, selectedAgent, sandboxMode, t, i18n } = params
  const sessionActions = useAntigravityAcpSessionActions({
    activeSessionId: acp.activeSessionId, activeSlot: acp.activeSlot, allowWriterFullLegacy: acp.allowWriterFullLegacy, appendSystemMessage: acp.appendSystemMessage,
    additionalDirs, selectedAgent, sandboxMode,
    applySessionCreated: acp.applySessionCreated, applyStatusSnapshot: acp.applyStatusSnapshot,
    busy: local.busy, canConnect, chapterNextChapter: chapterContext?.nextChapter ?? 1, connected, enableHttpMcp: local.enableHttpMcp,
    extraMcpServers: selectedExtraMcpServers,
    fetchMcpStatus: sync.fetchMcpStatus, fetchWriterPluginStatus: sync.fetchWriterPluginStatus,
    handleAcpEvent: acp.handleAcpEvent, i18n, includeClaudeMd: local.includeClaudeMd,
    mcpBusy: local.mcpBusy, mcpProfile: acp.mcpProfile, mcpStatus: local.mcpStatus, mountedRef: local.mountedRef,
    pluginGlobalBusy: local.pluginGlobalBusy, pluginSyncBusy: local.pluginSyncBusy, project: wiki.project,
    promptInputRef: local.promptInputRef, prompting: acp.prompting, setActiveSlot: acp.setActiveSlot,
    setAuthRequired: acp.setAuthRequired, setBusy: local.setBusy, setConfigOptions: acp.setConfigOptions,
    setEnableHttpMcp: local.setEnableHttpMcp, setError: acp.setError,
    setGlobalInstallResult: local.setGlobalInstallResult, setMcpBusy: local.setMcpBusy,
    setMcpStatus: local.setMcpStatus, setPluginError: local.setPluginError,
    setPluginFeedback: local.setPluginFeedback, setPluginGlobalBusy: local.setPluginGlobalBusy,
    setPluginSyncBusy: local.setPluginSyncBusy,
    setSlotComposerText: acp.setSlotComposerText, setWorkspacePath: local.setWorkspacePath,
    setWriterPluginStatus: local.setWriterPluginStatus, slots: acp.slots, status: acp.status,
    t, transcript: acp.transcriptStructure, workspacePath: local.workspacePath,
  })
  const attachContext = acp.attachContextMode === "selected_file"
  const messageActions = useAntigravityAcpMessageActions({
    activeSessionId: acp.activeSessionId, activeSlot: acp.activeSlot, attachContext,
    attachContextMode: acp.attachContextMode,
    beginPromptTurn: acp.beginPromptTurn, bumpDataVersion: wiki.bumpDataVersion, chapterContext,
    composerText: "", copiedTimerRef: local.copiedTimerRef,
    dismissDraftWriteBanner: acp.dismissDraftWriteBanner,
    dismissAllDraftWriteBanners: acp.dismissAllDraftWriteBanners,
    fileContent: wiki.fileContent,
    finishPromptTurn: acp.finishPromptTurn, isNearBottomRef: local.isNearBottomRef,
    markRecentDraftWrite: acp.markRecentDraftWrite, mountedRef: local.mountedRef, project: wiki.project,
    projectPathRef: local.projectPathRef, promptInputRef: local.promptInputRef, prompting: acp.prompting,
    recordSavedDraftForMessage: acp.recordSavedDraftForMessage,
    savingDraftMsgId: local.savingDraftMsgId, selectedFile: wiki.selectedFile,
    setActiveSettingsCategory: wiki.setActiveSettingsCategory, setActiveView: wiki.setActiveView,
    setAuthRequired: acp.setAuthRequired, setComposerText: acp.setComposerText,
    setCopiedMsgId: local.setCopiedMsgId, setError: acp.setError, setFileTree: wiki.setFileTree,
    setSavingDraftMsgId: local.setSavingDraftMsgId,
    setSelectedFile: wiki.setSelectedFile, setShowJumpToLatest: local.setShowJumpToLatest,
    setSlotComposerText: acp.setSlotComposerText, setSnapshotIngestOpen: local.setSnapshotIngestOpen,
    setSnapshotIngestPreset: local.setSnapshotIngestPreset, setSubmittingPermIds: local.setSubmittingPermIds,
    status: acp.status, t, transcript: acp.transcriptStructure, transcriptRef: local.transcriptRef,
  })
  const handleSend = useCallback(
    (textOverride?: string, attachments?: AcpPromptAttachmentsPayload) =>
      runSendAcpPromptAction({
        activeSlot: acp.activeSlot,
        activeSessionId: acp.activeSessionId,
        composerText:
          textOverride ??
          (typeof useAntigravityAcpStore.getState === "function"
            ? useAntigravityAcpStore.getState().composerText
            : ""),
        prompting: acp.prompting,
        statusActiveSlot: acp.status?.activeSlot,
        attachContext: acp.attachContextMode === "selected_file",
        attachContextMode: acp.attachContextMode,
        projectPath: wiki.project?.path,
        selectedFile: wiki.selectedFile,
        fileContent: wiki.fileContent,
        ...(attachments?.images?.length ? { images: attachments.images } : {}),
        ...(attachments?.extraFiles?.length ? { extraFiles: attachments.extraFiles } : {}),
        setSlotComposerText: acp.setSlotComposerText,
        beginPromptTurn: acp.beginPromptTurn,
        finishPromptTurn: acp.finishPromptTurn,
        setAuthRequired: acp.setAuthRequired,
        setError: acp.setError,
      }),
    [
      acp.activeSessionId, acp.activeSlot, acp.attachContextMode, acp.beginPromptTurn, acp.finishPromptTurn,
      acp.prompting, acp.setAuthRequired, acp.setError, acp.setSlotComposerText,
      acp.status?.activeSlot, wiki.fileContent, wiki.project?.path, wiki.selectedFile,
    ],
  )
  const handleOneClickEnableHybrid = useCallback(
    (modelKey: string) => {
      const taskModels = {
        ...wiki.novelConfig?.taskModels,
        ...resolveNovelTaskModels(wiki.novelConfig),
        extract: getNovelTaskModel(wiki.novelConfig, "extract").trim() || modelKey,
        summary: getNovelTaskModel(wiki.novelConfig, "summary").trim() || modelKey,
      }
      const patch = { taskModels, autoIngestOnSave: true }
      wiki.setNovelConfig?.(patch)
      void import("@/lib/project-store")
        .then(({ saveNovelConfig }) =>
          saveNovelConfig(foldLegacyNovelConfigPatch(wiki.novelConfig ?? DEFAULT_NOVEL_CONFIG, patch), wiki.project?.id, wiki.project?.path),
        )
        .catch((err) => logger.warn("AntigravityAcpView", "saveNovelConfig failed", { error: toErrorMessage(err) }))
    },
    [wiki],
  )
  return { sessionActions, messageActions: { ...messageActions, handleSend, handleOneClickEnableHybrid } }
}

function buildAcpViewPanelProps(params: {
  wiki: ReturnType<typeof useAcpStoreSubscriptions>["wiki"]
  acp: ReturnType<typeof useAcpStoreSubscriptions>["acp"]
  local: ReturnType<typeof useAcpViewLocalState>
  sessionActions: ReturnType<typeof useAntigravityAcpSessionActions>
  messageActions: ReturnType<typeof useAcpViewActionsFacade>["messageActions"]
  allround: ReturnType<typeof useAntigravityAcpAllround>
  meta: ReturnType<typeof computeAcpOpsStatusMeta>
  handleMcpProfileChange: (nextProfile: McpToolProfile) => void
  onAllowWriterFullLegacyChange: (allow: boolean) => void
  onConnectAndStart: () => void
  onDismissError: () => void
  onDismissResumableSession: () => void
  onFallbackContinueSession: () => void
  onPrefillFixPrompt: (prompt: string) => void
  onSelectChapterFile: (path: string) => void
  onSetAttachContext: (next: boolean | ((prev: boolean) => boolean)) => void
  onSetAttachContextMode: (mode: AcpContextAttachMode) => void
  onSetDraftDrawerOpen: (next: boolean | ((prev: boolean) => boolean)) => void
  onSwitchSlot: (slot: AcpRoleSlotId) => void
  onToggleExternalMcp: (name: string, enabled: boolean) => void
  onToggleOpsExpanded: () => void
  externalMcpCandidates: AcpExtraMcpServerSpec[]
  selectedExtraMcpCount: number
  projectHasPath: boolean
  webSearchProviderLabel: string | null
  backgroundPermissionSlots: Array<{ slot: AcpRoleSlotId; count: number }>
  canConnect: boolean
  connected: boolean
  inFlight: boolean
  isCalmDisconnected: boolean
  acpUnsupported: boolean
  pendingDraftCount: number | null
  chapterContext: ReturnType<typeof inferChapterContext>
  memoryModeInfo: ReturnType<typeof detectAntigravityMemoryMode>
  recommendedHybridModelKey: string | null
  selectedFileDisplayName: string
  attachedSnippet: { text: string; truncated: boolean } | null
  authMethods: NonNullable<ReturnType<typeof useAcpStoreSubscriptions>["acp"]["status"]>["authMethods"]
  t: ReturnType<typeof useTranslation>["t"]
}) {
  const { wiki, acp, local, sessionActions, messageActions, allround, meta, handleMcpProfileChange, onAllowWriterFullLegacyChange, onConnectAndStart, onDismissError, onDismissResumableSession, onFallbackContinueSession, onPrefillFixPrompt, onSelectChapterFile, onSetAttachContext, onSetAttachContextMode, onSetDraftDrawerOpen, onSwitchSlot, onToggleExternalMcp, onToggleOpsExpanded, externalMcpCandidates, selectedExtraMcpCount, projectHasPath, webSearchProviderLabel, backgroundPermissionSlots, canConnect, connected, inFlight, isCalmDisconnected, acpUnsupported, pendingDraftCount, chapterContext, memoryModeInfo, recommendedHybridModelKey, selectedFileDisplayName, attachedSnippet, authMethods, t } = params
  const opsPanelProps: AcpOpsProps = {
    acpUnsupported, activeSessionId: acp.activeSessionId, additionalDirs: allround.additionalDirs, allowWriterFullLegacy: acp.allowWriterFullLegacy, busy: local.busy, connected, detect: local.detect,
    displayedMcpProfile: meta.displayedMcpProfile, ecosystemInfo: allround.ecosystemInfo, ecosystemLoading: allround.ecosystemLoading, effectiveParentRepoWarning: meta.effectiveParentRepoWarning,
    enableHttpMcp: local.enableHttpMcp,
    enabledExtraMcpNames: acp.enabledExtraMcpNames ?? [],
    externalMcpCandidates,
    globalDisableCommand: local.globalInstallResult?.disableCommand || "agy plugin disable niko-buddy-writer",
    globalEnableCommand: local.globalInstallResult?.enableCommand || "agy plugin enable niko-buddy-writer",
    globalInstallResult: local.globalInstallResult, handleInstallGlobalWriterPlugin: sessionActions.handleInstallGlobalWriterPlugin,
    handleMcpProfileChange, handleNewSession: sessionActions.handleNewSession,
    handlePickWorkspace: sessionActions.handlePickWorkspace, handleRebuildSessionWithMcp: sessionActions.handleRebuildSessionWithMcp,
    handleStartLocalMcp: sessionActions.handleStartLocalMcp, handleToggleMcpSessionFull: sessionActions.handleToggleMcpSessionFull, handleStartMcpAndRebuildSession: sessionActions.handleStartMcpAndRebuildSession,
    handleSyncProjectWriterPlugin: sessionActions.handleSyncProjectWriterPlugin, includeClaudeMd: local.includeClaudeMd,
    isArchitectSlot: meta.isArchitectSlot, isProfileLockedSlot: meta.isProfileLockedSlot, isReviewerSlot: meta.isReviewerSlot,
    lastLocalMcpSkipReason: acp.lastLocalMcpSkipReason, localMcpProfile: acp.localMcpProfile, mcpBusy: local.mcpBusy,
    mcpProfile: acp.mcpProfile, mcpStatus: local.mcpStatus, memoryModeInfo, onAddExtraDir: () => void allround.handleAddExtraDir(), onAllowWriterFullLegacyChange,
    onRefreshEcosystem: () => void allround.refreshEcosystemInfo(), onRemoveExtraDir: allround.handleRemoveExtraDir, onSandboxModeChange: allround.setSandboxMode, onSelectedAgentChange: allround.setSelectedAgent,
    onToggleExternalMcp,
    openExternalControlSettings: messageActions.openExternalControlSettings, openManualSnapshotIngest: messageActions.openManualSnapshotIngest,
    openMcpSettings: messageActions.openMcpSettings,
    openModelRoutes: messageActions.openModelRoutes,
    openNovelExtractSettings: messageActions.openNovelExtractSettings, opsExpanded: local.opsExpanded,
    pluginError: local.pluginError, pluginFeedback: local.pluginFeedback, pluginGlobalBusy: local.pluginGlobalBusy,
    pluginSyncBusy: local.pluginSyncBusy, profileChangePending: meta.profileChangePending, project: wiki.project,
    prompting: acp.prompting, sandboxMode: allround.sandboxMode, selectedAgent: allround.selectedAgent, setEnableHttpMcp: local.setEnableHttpMcp, setIncludeClaudeMd: local.setIncludeClaudeMd,
    setWorkspacePath: local.setWorkspacePath, status: acp.status, t, workspacePath: local.workspacePath,
    writerPluginStatus: local.writerPluginStatus,
  }
  const transcriptPaneProps: AcpTranscriptProps = {
    activeAssistantId: acp.activeAssistantId, activeSessionId: acp.activeSessionId, activeSlot: acp.activeSlot,
    attachContext: acp.attachContextMode === "selected_file", attachContextMode: acp.attachContextMode,
    attachedSnippet, authMethods, authRequired: acp.authRequired, availableCommands: acp.availableCommands, backgroundPermissionSlots, busy: local.busy,
    canConnect, chapterContext, clearStderr: acp.clearStderr, configOptions: acp.configOptions,
    connected, contextSidebarOpen: acp.contextSidebarOpen, contextWindowSize: acp.contextWindowSize, contextWindowUsed: acp.contextWindowUsed, copiedMsgId: local.copiedMsgId,
    cumulativeUsage: acp.cumulativeUsage, lastUsage: acp.lastUsage, currentMode: acp.currentMode,
    dismissDraftWriteBanner: acp.dismissDraftWriteBanner,
    displayedMcpProfile: meta.displayedMcpProfile, draftDrawerOpen: acp.draftDrawerOpen, error: acp.error,
    fileContent: wiki.fileContent, fileTree: wiki.fileTree ?? [],
    handleAuthenticate: sessionActions.handleAuthenticate,
    handleCancel: messageActions.handleCancel, handleConfigChange: sessionActions.handleConfigChange,
    handleCopyMessage: messageActions.handleCopyMessage, handleDraftAdopted: messageActions.handleDraftAdopted,
    handleLoadHistorySession: sessionActions.handleLoadHistorySession,
    handleNewSession: sessionActions.handleNewSession,
    handlePermissionDecision: messageActions.handlePermissionDecision,
    handleRebuildSessionWithMcp: sessionActions.handleRebuildSessionWithMcp,
    handleResumeSession: sessionActions.handleResumeSession,
    handleSaveMessageAsDraft: messageActions.handleSaveMessageAsDraft,
    handleSelectQuickActionPrompt: messageActions.handleSelectQuickActionPrompt, handleSend: messageActions.handleSend,
    handleTranscriptScroll: messageActions.handleTranscriptScroll, hasRecentDraftWrite: acp.hasRecentDraftWrite, inFlight,
    isCalmDisconnected, isNearBottomRef: local.isNearBottomRef, isProfileLockedSlot: meta.isProfileLockedSlot,
    jumpToLatest: messageActions.jumpToLatest, localMcpProfile: acp.localMcpProfile,
    memoryModeInfo,
    onAttachmentError: acp.setError,
    onConnectAndStart,
    onDismissError,
    onDismissResumableSession,
    onFallbackContinueSession,
    onForkSession: () => void allround.handleForkSession(),
    onOneClickEnableHybrid: messageActions.handleOneClickEnableHybrid,
    onPickWorkspace: () => void sessionActions.handlePickWorkspace(),
    onPrefillFixPrompt,
    onRefreshRemoteSessions: () => void allround.refreshRemoteSessions(),
    onSelectChapterFile,
    onSetMode: (modeId: string) => void allround.handleSetMode(modeId),
    onSwitchSlot,
    onToggleOpsExpanded,
    opsExpanded: local.opsExpanded,
    openMainControlDrafts: messageActions.openMainControlDrafts, openMainControlGateRerun: messageActions.openMainControlGateRerun,
    openManualSnapshotIngest: messageActions.openManualSnapshotIngest, openMemoryCenter: messageActions.openMemoryCenter,
    openMessageSnapshotPreview: messageActions.openMessageSnapshotPreview, openModelRoutes: messageActions.openModelRoutes,
    openNovelExtractSettings: messageActions.openNovelExtractSettings,
    openReviewCenter: messageActions.openReviewCenter, pendingDraftCount, pendingPermissions: acp.pendingPermissions,
    planEntries: acp.planEntries,
    project: wiki.project, promptInputRef: local.promptInputRef, prompting: acp.prompting,
    recentDraftWriteSummary: acp.recentDraftWriteSummary, recommendedHybridModelKey, remoteSessions: allround.remoteSessions, remoteSessionsLoading: allround.remoteSessionsLoading, resumableCwd: acp.resumableCwd,
    resumableSessionId: acp.resumableSessionId, resumableSource: acp.resumableSource, savedDraftMsgMap: acp.savedDraftMsgMap,
    savingDraftMsgId: local.savingDraftMsgId, selectedFile: wiki.selectedFile, selectedFileDisplayName,
    sessionHistory: acp.sessionHistory,
    setAttachContext: onSetAttachContext, setAttachContextMode: onSetAttachContextMode, setComposerText: acp.setComposerText,
    setContextSidebarOpen: acp.setContextSidebarOpen,
    setDraftDrawerOpen: onSetDraftDrawerOpen, showJumpToLatest: local.showJumpToLatest,
    status: acp.status, stderrLogs: acp.stderrLogs,
    submittingPermIds: local.submittingPermIds, t,
    transcriptRef: local.transcriptRef, workspacePath: local.workspacePath,
  }
  const capabilitiesStripProps = {
    t,
    projectHasPath,
    enableHttpMcp: local.enableHttpMcp,
    mcpRunning: local.mcpStatus?.running,
    externalSelectedCount: selectedExtraMcpCount,
    externalTotalCount: externalMcpCandidates.length,
    offlineMode: Boolean(wiki.offlineMode),
    webSearchProviderLabel,
    nativeMcpCount: (allround.ecosystemInfo?.mcpServers ?? []).filter((s) => s.enabled).length,
    nativePluginCount: (allround.ecosystemInfo?.plugins ?? []).filter((p) => p.enabled).length,
    availableCommandsCount: acp.availableCommands?.length ?? 0,
    supportsImagePrompt: acp.status?.supportsImagePrompt,
    additionalDirsCount: allround.additionalDirs.length,
    onToggleOpsExpanded,
    onOpenMcpSettings: messageActions.openMcpSettings,
    onOpenWebSearchSettings: messageActions.openWebSearchSettings,
  }
  return { opsPanelProps, transcriptPaneProps, capabilitiesStripProps }
}

function useAcpClipboardAndRecoveryCallbacks(params: {
  wiki: ReturnType<typeof useAcpStoreSubscriptions>["wiki"]
  acp: ReturnType<typeof useAcpStoreSubscriptions>["acp"]
  local: ReturnType<typeof useAcpViewLocalState>
  sessionActions: ReturnType<typeof useAcpViewActionsFacade>["sessionActions"]
  chapterHint?: number | null
  connected: boolean
  language: string
}) {
  const { wiki, acp, local, sessionActions, chapterHint, connected, language } = params
  const { setError } = acp

  const handleExportTranscript = useCallback(() => {
    const state = useAntigravityAcpStore.getState()
    if (!state.transcript.length) return
    const md = buildTranscriptMarkdownExport({
      slot: state.activeSlot,
      sessionId: state.activeSessionId,
      transcript: state.transcript,
      cumulativeUsage: state.cumulativeUsage,
      lang: language || "zh",
    })
    void navigator.clipboard
      .writeText(md)
      .then(() => {
        if (!local.mountedRef.current) return
        local.setTranscriptExported(true)
        if (local.exportTimerRef.current !== null) clearTimeout(local.exportTimerRef.current)
        local.exportTimerRef.current = setTimeout(() => {
          local.exportTimerRef.current = null
          if (local.mountedRef.current) local.setTranscriptExported(false)
        }, 1800)
      })
      .catch((err) => {
        logger.warn("AntigravityAcpView", "exportTranscript clipboard write failed", {
          error: toErrorMessage(err),
        })
        if (local.mountedRef.current) setError(toErrorMessage(err))
      })
  }, [language, local, setError])

  const handleCopyNativeHandoff = useCallback(() => {
    const ws = (wiki.project?.path || local.workspacePath).trim()
    if (!ws) return
    const state = useAntigravityAcpStore.getState()
    const active = state.slots[state.activeSlot]
    const brief = buildNativeAgyHandoffBrief({
      workspacePath: ws,
      activeSlot: state.activeSlot,
      sessionId: state.activeSessionId ?? active?.resumableSessionId ?? null,
      lastPrepareId: extractLatestPrepareId(active?.transcript ?? []),
      chapterHint: chapterHint ?? null,
      lang: language || "zh",
    })
    void navigator.clipboard
      .writeText(brief)
      .then(() => {
        if (!local.mountedRef.current) return
        local.setNativeHandoffCopied(true)
        if (local.handoffTimerRef.current !== null) clearTimeout(local.handoffTimerRef.current)
        local.handoffTimerRef.current = setTimeout(() => {
          local.handoffTimerRef.current = null
          if (local.mountedRef.current) local.setNativeHandoffCopied(false)
        }, 1800)
      })
      .catch((err) => {
        logger.warn("AntigravityAcpView", "copyNativeHandoff clipboard write failed", {
          error: toErrorMessage(err),
        })
        if (local.mountedRef.current) setError(toErrorMessage(err))
      })
  }, [chapterHint, language, local, setError, wiki.project?.path])

  const handleFallbackContinueSession = useCallback(() => {
    const storeState = useAntigravityAcpStore.getState()
    const active = storeState.slots[storeState.activeSlot]
    const wsKey = (wiki.project?.path || local.workspacePath).trim()
    const persisted = wsKey ? loadPersistedAcpSlotSessions(wsKey).slots[storeState.activeSlot] : undefined
    const prompt = buildSessionRecoveryFallbackPrompt({
      slot: storeState.activeSlot,
      previousSessionId: active?.resumableSessionId ?? persisted?.sessionId,
      lastPrepareId: extractLatestPrepareId(active?.transcript ?? []) ?? persisted?.lastPrepareId,
      lastChapterHint: persisted?.lastChapterHint,
      inMemorySummary: extractLatestAssistantSummary(active?.transcript ?? [], 1200),
      lang: language || "zh",
    })
    acp.setSlotComposerText(storeState.activeSlot, prompt)
    if (connected) {
      void sessionActions.handleNewSession()
    } else {
      void sessionActions.handleConnectAndStart()
    }
    local.promptInputRef.current?.focus()
  }, [acp, connected, language, local.promptInputRef, local.workspacePath, sessionActions, wiki.project?.path])

  return { handleExportTranscript, handleCopyNativeHandoff, handleFallbackContinueSession }
}

function useAntigravityAcpViewCallbacks(params: {
  wiki: ReturnType<typeof useAcpStoreSubscriptions>["wiki"]
  acp: ReturnType<typeof useAcpStoreSubscriptions>["acp"]
  local: ReturnType<typeof useAcpViewLocalState>
  sync: ReturnType<typeof useAcpLifecycleSync>
  sessionActions: ReturnType<typeof useAcpViewActionsFacade>["sessionActions"]
  chapterHint?: number | null
  isProfileLockedSlot: boolean
  connected: boolean
  language: string
}) {
  const { wiki, acp, local, sync, sessionActions, chapterHint, isProfileLockedSlot, connected, language } = params
  const {
    setMcpProfile, clearTranscript, activeSlot, setAllowWriterFullLegacy,
    setDraftDrawerOpen, setContextSidebarOpen, setAttachContextMode, setError,
  } = acp
  const { setOpsExpanded } = local
  const prevConnectedRef = useRef(connected)
  useEffect(() => {
    if (prevConnectedRef.current && !connected) {
      setAllowWriterFullLegacy(false)
      setMcpProfile("writer-sub", "writer")
    }
    prevConnectedRef.current = connected
  }, [connected, setAllowWriterFullLegacy, setMcpProfile])

  const handleAllowWriterFullLegacyChange = useCallback((nextAllow: boolean) => {
    setAllowWriterFullLegacy(nextAllow)
    if (!nextAllow) setMcpProfile("writer-sub", "writer")
  }, [setAllowWriterFullLegacy, setMcpProfile])
  const handleMcpProfileChange = useCallback((nextProfile: McpToolProfile) => {
    if (isProfileLockedSlot) return
    if (nextProfile !== "writer-sub" && !(acp.allowWriterFullLegacy && nextProfile === "full-legacy")) return
    setMcpProfile(nextProfile)
  }, [acp.allowWriterFullLegacy, isProfileLockedSlot, setMcpProfile])
  const handleSetDraftDrawerOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const resolved = typeof next === "function" ? next(useAntigravityAcpStore.getState().draftDrawerOpen) : next
      setDraftDrawerOpen(resolved)
    },
    [setDraftDrawerOpen],
  )
  const handleToggleDraftDrawer = useCallback(() => handleSetDraftDrawerOpen((prev) => !prev), [handleSetDraftDrawerOpen])
  const handleToggleContextSidebar = useCallback(
    () => setContextSidebarOpen(!useAntigravityAcpStore.getState().contextSidebarOpen),
    [setContextSidebarOpen],
  )
  const handleSetAttachContext = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const prevChecked = useAntigravityAcpStore.getState().attachContextMode === "selected_file"
      const resolved = typeof next === "function" ? next(prevChecked) : next
      setAttachContextMode(resolved ? "selected_file" : "none", activeSlot)
    },
    [activeSlot, setAttachContextMode],
  )
  const handleSetAttachContextMode = useCallback(
    (mode: AcpContextAttachMode) => setAttachContextMode(mode, activeSlot),
    [activeSlot, setAttachContextMode],
  )
  const handleSelectChapterFile = useCallback(
    (path: string) => {
      wiki.setSelectedFile(path)
      setAttachContextMode("selected_file", activeSlot)
    },
    [activeSlot, setAttachContextMode, wiki],
  )
  const handleDismissError = useCallback(() => setError(null), [setError])
  const handleSwitchSlot = useCallback(
    (slot: AcpRoleSlotId) => void sessionActions.handleSwitchSlot(slot),
    [sessionActions],
  )
  const { handleExportTranscript, handleCopyNativeHandoff, handleFallbackContinueSession } =
    useAcpClipboardAndRecoveryCallbacks({ wiki, acp, local, sessionActions, chapterHint, connected, language })
  const handleToggleExternalMcp = useCallback(
    (name: string, enabled: boolean) => {
      acp.toggleEnabledExtraMcpName(name, enabled)
    },
    [acp],
  )
  const handlePrefillWriterFixPrompt = useCallback(
    (prompt: string) => {
      const currentSlot = useAntigravityAcpStore.getState().activeSlot
      if (currentSlot !== "writer") {
        acp.setSlotComposerText("writer", prompt)
        void sessionActions.handleSwitchSlot("writer")
      } else {
        acp.setComposerText(prompt)
      }
      local.promptInputRef.current?.focus()
    },
    [acp, local.promptInputRef, sessionActions],
  )
  const handleToggleOpsExpanded = useCallback(() => setOpsExpanded((prev) => !prev), [setOpsExpanded])
  const handleClearTranscript = useCallback(() => { clearTranscript(activeSlot) }, [activeSlot, clearTranscript])
  const handleRefresh = useCallback(() => {
    void sync.refreshState()
    void sync.fetchWriterPluginStatus(false)
  }, [sync])
  const handleDisconnect = useCallback(() => {
    setAllowWriterFullLegacy(false)
    setMcpProfile("writer-sub", "writer")
    void sessionActions.handleDisconnect()
  }, [sessionActions, setAllowWriterFullLegacy, setMcpProfile])
  const handleConnect = useCallback(() => void sessionActions.handleConnect(), [sessionActions])
  const handleConnectAndStart = useCallback(() => void sessionActions.handleConnectAndStart(), [sessionActions])
  const handleStartMcpAndRebuild = useCallback(() => void sessionActions.handleStartMcpAndRebuildSession(), [sessionActions])
  const handleRebuildSession = useCallback(() => void sessionActions.handleRebuildSessionWithMcp(), [sessionActions])
  const handleSyncPlugin = useCallback(() => void sessionActions.handleSyncProjectWriterPlugin(), [sessionActions])

  return {
    handleAllowWriterFullLegacyChange, handleMcpProfileChange, handleSetDraftDrawerOpen,
    handleToggleDraftDrawer, handleToggleContextSidebar, handleSetAttachContext,
    handleSetAttachContextMode, handleSelectChapterFile, handleDismissError, handleSwitchSlot,
    handleExportTranscript, handleCopyNativeHandoff, handleToggleExternalMcp, handlePrefillWriterFixPrompt, handleToggleOpsExpanded, handleClearTranscript, handleRefresh,
    handleDisconnect, handleConnect, handleConnectAndStart, handleStartMcpAndRebuild,
    handleRebuildSession, handleSyncPlugin, handleFallbackContinueSession,
  }
}

function usePersistedAcpSlotSync(params: {
  workspacePath: string
  activeSlot: AcpRoleSlotId
  lastChapterHint?: string | null
  slots: ReturnType<typeof useAcpStoreSubscriptions>["acp"]["slots"]
  hydratePersistedSlotSessions: ReturnType<typeof useAcpStoreSubscriptions>["acp"]["hydratePersistedSlotSessions"]
  hydrateEnabledExtraMcpNames?: ReturnType<typeof useAcpStoreSubscriptions>["acp"]["hydrateEnabledExtraMcpNames"]
  clearPersistedSlotResume: ReturnType<typeof useAcpStoreSubscriptions>["acp"]["clearPersistedSlotResume"]
}) {
  const { workspacePath, activeSlot, lastChapterHint, slots, hydratePersistedSlotSessions, hydrateEnabledExtraMcpNames, clearPersistedSlotResume } = params
  useEffect(() => {
    const persistedExtra = loadPersistedExtraMcpNames()
    if (persistedExtra.length > 0) {
      hydrateEnabledExtraMcpNames?.(persistedExtra)
    }
  }, [hydrateEnabledExtraMcpNames])
  useEffect(() => {
    if (!workspacePath) return
    const records = loadPersistedAcpSlotSessions(workspacePath)
    const hasAny =
      ACP_ROLE_SLOTS.some((slot) => Boolean(records.slots[slot]) || records.history[slot].length > 0)
    if (hasAny) {
      hydratePersistedSlotSessions(records)
    }
    const prefs = loadPersistedAcpSlotModelPrefs(workspacePath)
    if (Object.keys(prefs).length > 0) useAntigravityAcpStore.getState().hydratePersistedSlotModelPrefs(prefs)
    useAntigravityAcpStore.getState().setBlindReviewHandoffMode(loadPersistedBlindReviewMode())
  }, [workspacePath, hydratePersistedSlotSessions])
  useEffect(() => {
    for (const slot of ACP_ROLE_SLOTS) {
      const slotState = slots[slot]
      if (!slotState?.sessionId || !slotState.cwd) continue
      const latestPrepareId = extractLatestPrepareId(slotState.transcript)
      const chapterHintForSlot = slot === activeSlot ? lastChapterHint?.trim() || null : null
      savePersistedAcpSlotSession(workspacePath || slotState.cwd, {
        slot,
        sessionId: slotState.sessionId,
        cwd: slotState.cwd,
        attachLocalMcp: slotState.attachedLocalMcp,
        mcpProfile: slotState.localMcpProfile ?? slotState.mcpProfile,
        ...(latestPrepareId ? { lastPrepareId: latestPrepareId } : {}),
        ...(chapterHintForSlot ? { lastChapterHint: chapterHintForSlot } : {}),
      })
    }
  }, [activeSlot, lastChapterHint, slots, workspacePath])
  return useCallback(() => {
    if (workspacePath) {
      removePersistedAcpSlotSession(workspacePath, activeSlot)
    }
    clearPersistedSlotResume(activeSlot)
  }, [activeSlot, clearPersistedSlotResume, workspacePath])
}

/** 从持久化层双向同步槽位会话恢复元数据。 */

function useAcpViewDerivedState(params: {
  wiki: ReturnType<typeof useAcpStoreSubscriptions>["wiki"]
  acp: ReturnType<typeof useAcpStoreSubscriptions>["acp"]
  local: ReturnType<typeof useAcpViewLocalState>
  t: ReturnType<typeof useTranslation>["t"]
}) {
  const { wiki, acp, local, t } = params
  const connected = acp.status?.connected === true
  const inFlight = acp.prompting || acp.status?.inFlightPrompt === true
  const transcriptEmpty = acp.transcriptStructure.length === 0
  const isCalmDisconnected =
    !connected &&
    !acp.activeSessionId &&
    transcriptEmpty &&
    !acp.resumableSessionId &&
    acp.pendingPermissions.length === 0
  const authMethods = useMemo(() => acp.status?.authMethods ?? [], [acp.status?.authMethods])
  const acpUnsupported = local.detect?.installed === true && local.detect?.acp_supported === false
  const canConnect = !local.busy && isTauri() && local.detect?.installed !== false && !acpUnsupported
  const chapterContext = useMemo(() => inferChapterContext(wiki.fileTree ?? [], wiki.selectedFile), [wiki.fileTree, wiki.selectedFile])
  const memoryModeInfo = useMemo(
    () => detectAntigravityMemoryMode(wiki.llmConfig, wiki.novelConfig, wiki.embeddingConfig, {
      providerConfigs: wiki.providerConfigs ?? {}, defaultLlmModel: wiki.defaultLlmModel ?? "", aiChatModel: wiki.aiChatModel ?? "",
    }),
    [wiki.aiChatModel, wiki.defaultLlmModel, wiki.embeddingConfig, wiki.llmConfig, wiki.novelConfig, wiki.providerConfigs],
  )
  const recommendedHybridModelKey = useMemo(() => resolveRecommendedHybridModelKey(wiki.providerConfigs), [wiki.providerConfigs])
  const selectedFileDisplayName = useMemo(() => (wiki.selectedFile ? getFileName(wiki.selectedFile) : ""), [wiki.selectedFile])
  const attachedSnippet = useMemo(
    () =>
      acp.attachContextMode !== "selected_file" || !wiki.selectedFile || !wiki.fileContent
        ? null
        : truncateSurrogateSafe(wiki.fileContent, ACP_CONTEXT_MAX_CHARS),
    [acp.attachContextMode, wiki.fileContent, wiki.selectedFile],
  )
  const backgroundPermissionSlots = useMemo(
    () =>
      ACP_ROLE_SLOTS.filter(
        (slot) => slot !== acp.activeSlot && (acp.slots[slot]?.pendingPermissions?.length ?? 0) > 0,
      ).map((slot) => ({ slot, count: acp.slots[slot]!.pendingPermissions.length })),
    [acp.activeSlot, acp.slots],
  )
  const { label: stopReasonLabel, highlighted: stopReasonIsHighlighted } = useMemo(
    () => resolveStopReasonBadge(acp.lastStopReason, t),
    [acp.lastStopReason, t],
  )
  const externalMcpCandidates = useMemo(
    () => deriveExternalMcpCandidates(wiki.mcpConfig?.servers),
    [wiki.mcpConfig?.servers],
  )
  const selectedExtraMcpServers = useMemo(() => {
    const names = acp.enabledExtraMcpNames ?? []
    if (names.length === 0 || externalMcpCandidates.length === 0) return []
    const enabled = new Set(names)
    return externalMcpCandidates.filter((item) => enabled.has(item.name))
  }, [acp.enabledExtraMcpNames, externalMcpCandidates])
  const webSearchProviderLabel = useMemo(() => {
    if (!wiki.searchApiConfig) return null
    const resolved = resolveSearchConfig(wiki.searchApiConfig)
    if (resolved.provider === "tavily" && resolved.apiKey.trim()) return "Tavily"
    if (resolved.provider === "serpapi" && resolved.apiKey.trim()) return "SerpApi"
    if (resolved.provider === "searxng" && (resolved.searXngUrl ?? "").trim()) return "SearXNG"
    return null
  }, [wiki.searchApiConfig])

  return {
    connected, inFlight, transcriptEmpty, isCalmDisconnected, authMethods, acpUnsupported, canConnect,
    chapterContext, memoryModeInfo, recommendedHybridModelKey, selectedFileDisplayName, attachedSnippet,
    backgroundPermissionSlots, stopReasonLabel, stopReasonIsHighlighted, externalMcpCandidates, selectedExtraMcpServers,
    webSearchProviderLabel,
  }
}

export interface AntigravityAcpViewProps {
  /** 嵌入主控视图内渲染时收紧外边距并与主控页签共享草稿区切换。 */
  embedded?: boolean
  /** 嵌入主控内点击查看草稿时优先切换至主控的「收草稿」页签。 */
  onOpenDraftsTab?: () => void
}

export function AntigravityAcpView({
  embedded = false,
  onOpenDraftsTab,
}: AntigravityAcpViewProps = {}) {
  const { t, i18n } = useTranslation()
  const { wiki, acp } = useAcpStoreSubscriptions()
  const projectPath = wiki.project?.path ?? ""
  const projectHasPath = Boolean(projectPath.trim())
  const pendingDraftCount = usePendingDraftCount(projectPath, wiki.dataVersion)
  const local = useAcpViewLocalState(
    acp.status?.connected ? acp.status.httpMcpEnabled : true,
    acp.status?.cwd ?? projectPath,
    projectPath,
  )
  const sync = useAcpLifecycleSync({
    projectPath: wiki.project?.path, state: local,
    applyStatusSnapshot: acp.applyStatusSnapshot, setError: acp.setError,
  })
  const derived = useAcpViewDerivedState({ wiki, acp, local, t })
  const resolvedChapterHint = derived.chapterContext?.latestChapter ?? derived.chapterContext?.nextChapter ?? null
  const handleDismissResumableSession = usePersistedAcpSlotSync({
    workspacePath: (projectPath || local.workspacePath).trim(),
    activeSlot: acp.activeSlot,
    lastChapterHint: derived.selectedFileDisplayName || (resolvedChapterHint ? `Chapter ${resolvedChapterHint}` : null),
    slots: acp.slots,
    hydratePersistedSlotSessions: acp.hydratePersistedSlotSessions,
    hydrateEnabledExtraMcpNames: acp.hydrateEnabledExtraMcpNames,
    clearPersistedSlotResume: acp.clearPersistedSlotResume,
  })

  const allround = useAntigravityAcpAllround({
    activeSessionId: acp.activeSessionId, activeSlot: acp.activeSlot, allowWriterFullLegacy: acp.allowWriterFullLegacy,
    busy: local.busy, connected: derived.connected, contextSidebarOpen: acp.contextSidebarOpen,
    enableHttpMcp: local.enableHttpMcp, extraMcpServers: derived.selectedExtraMcpServers, mcpProfile: acp.mcpProfile,
    mountedRef: local.mountedRef, opsExpanded: local.opsExpanded, prompting: acp.prompting, status: acp.status,
    workspacePath: local.workspacePath, applySessionCreated: acp.applySessionCreated, handleAcpEvent: acp.handleAcpEvent,
    setAuthRequired: acp.setAuthRequired, setBusy: local.setBusy, setConfigOptions: acp.setConfigOptions, setError: acp.setError, t,
  })
  const { sessionActions, messageActions } = useAcpViewActionsFacade({
    wiki, acp, local, sync, canConnect: derived.canConnect, connected: derived.connected,
    chapterContext: derived.chapterContext, selectedExtraMcpServers: derived.selectedExtraMcpServers,
    additionalDirs: allround.additionalDirs, selectedAgent: allround.selectedAgent, sandboxMode: allround.sandboxMode, t, i18n,
  })
  const meta = computeAcpOpsStatusMeta({
    activeSlot: acp.activeSlot, mcpProfile: acp.mcpProfile, localMcpProfile: acp.localMcpProfile,
    allowWriterFullLegacy: acp.allowWriterFullLegacy, activeSessionId: acp.activeSessionId,
    connected: derived.connected, status: acp.status, detect: local.detect, acpUnsupported: derived.acpUnsupported,
    pluginError: local.pluginError, mcpStatus: local.mcpStatus, parentCodeRepoWarning: acp.parentCodeRepoWarning,
    writerPluginStatus: local.writerPluginStatus, t,
  })
  const cbs = useAntigravityAcpViewCallbacks({
    wiki, acp, local, sync, sessionActions,
    chapterHint: resolvedChapterHint, isProfileLockedSlot: meta.isProfileLockedSlot,
    connected: derived.connected, language: i18n.language || "zh",
  })
  useAcpKeyboardShortcuts({
    busy: local.busy, projectHasPath, canOpenContextSidebar: projectHasPath || Boolean(local.workspacePath.trim()),
    onSwitchSlot: cbs.handleSwitchSlot, onToggleDraftDrawer: cbs.handleToggleDraftDrawer, onToggleContextSidebar: cbs.handleToggleContextSidebar,
  })

  const { opsPanelProps, transcriptPaneProps, capabilitiesStripProps } = buildAcpViewPanelProps({
    wiki, acp, local, sessionActions, messageActions, allround, meta,
    handleMcpProfileChange: cbs.handleMcpProfileChange, onAllowWriterFullLegacyChange: cbs.handleAllowWriterFullLegacyChange,
    onConnectAndStart: cbs.handleConnectAndStart, onDismissError: cbs.handleDismissError,
    onDismissResumableSession: handleDismissResumableSession, onFallbackContinueSession: cbs.handleFallbackContinueSession,
    onPrefillFixPrompt: cbs.handlePrefillWriterFixPrompt, onSelectChapterFile: cbs.handleSelectChapterFile,
    onSetAttachContext: cbs.handleSetAttachContext, onSetAttachContextMode: cbs.handleSetAttachContextMode,
    onSetDraftDrawerOpen: cbs.handleSetDraftDrawerOpen, onSwitchSlot: cbs.handleSwitchSlot,
    onToggleExternalMcp: cbs.handleToggleExternalMcp, onToggleOpsExpanded: cbs.handleToggleOpsExpanded,
    externalMcpCandidates: derived.externalMcpCandidates, selectedExtraMcpCount: derived.selectedExtraMcpServers.length,
    projectHasPath, webSearchProviderLabel: derived.webSearchProviderLabel,
    backgroundPermissionSlots: derived.backgroundPermissionSlots, canConnect: derived.canConnect,
    connected: derived.connected, inFlight: derived.inFlight, isCalmDisconnected: derived.isCalmDisconnected,
    acpUnsupported: derived.acpUnsupported, pendingDraftCount, chapterContext: derived.chapterContext,
    memoryModeInfo: derived.memoryModeInfo, recommendedHybridModelKey: derived.recommendedHybridModelKey,
    selectedFileDisplayName: derived.selectedFileDisplayName, attachedSnippet: derived.attachedSnippet,
    authMethods: derived.authMethods, t,
  })
  const snapshotPreset = local.snapshotIngestPreset

  return (
    <div
      className={
        embedded
          ? "flex min-h-[620px] flex-1 flex-col gap-3 overflow-hidden rounded-lg border border-border bg-card p-3"
          : "flex h-full flex-col gap-3 overflow-hidden p-4"
      }
      data-testid="antigravity-acp-view"
      data-embedded={embedded ? "true" : undefined}
    >
      <AntigravityAcpHeader
        t={t} connected={derived.connected} isCalmDisconnected={derived.isCalmDisconnected} status={acp.status}
        lastStopReason={acp.lastStopReason} stopReasonLabel={derived.stopReasonLabel}
        stopReasonIsHighlighted={derived.stopReasonIsHighlighted} pendingDraftCount={pendingDraftCount}
        draftDrawerOpen={acp.draftDrawerOpen} contextSidebarOpen={acp.contextSidebarOpen}
        transcriptExported={local.transcriptExported} nativeHandoffCopied={local.nativeHandoffCopied}
        projectHasPath={projectHasPath} transcriptEmpty={derived.transcriptEmpty} prompting={acp.prompting}
        detecting={local.detecting} busy={local.busy} canConnect={derived.canConnect} workspacePath={local.workspacePath}
        onOpenMainControlDrafts={onOpenDraftsTab ?? messageActions.openMainControlDrafts}
        onToggleDraftDrawer={cbs.handleToggleDraftDrawer} onToggleContextSidebar={cbs.handleToggleContextSidebar}
        onExportTranscript={cbs.handleExportTranscript} onCopyNativeHandoff={cbs.handleCopyNativeHandoff}
        onOpenExternalSettings={messageActions.openExternalControlSettings} onClearTranscript={cbs.handleClearTranscript}
        onRefresh={cbs.handleRefresh} onDisconnect={cbs.handleDisconnect} onConnect={cbs.handleConnect}
        onConnectAndStart={cbs.handleConnectAndStart}
      />
      <AntigravityAcpStatusCapsule
        t={t} connected={derived.connected} opsAttentionCount={meta.opsAttentionCount} capsuleStatusText={meta.capsuleStatusText}
        mcpStale={meta.mcpStale} busy={local.busy} mcpBusy={local.mcpBusy} pluginSyncBusy={local.pluginSyncBusy}
        projectHasPath={projectHasPath} writerPluginProjectState={local.writerPluginStatus?.projectState}
        prompting={acp.prompting} workspacePath={local.workspacePath} localMcpStaleReason={acp.status?.localMcpStaleReason}
        mcpRunning={local.mcpStatus?.running} opsExpanded={local.opsExpanded}
        onStartMcpAndRebuild={cbs.handleStartMcpAndRebuild} onRebuildSession={cbs.handleRebuildSession}
        onSyncProjectWriterPlugin={cbs.handleSyncPlugin} onToggleOpsExpanded={cbs.handleToggleOpsExpanded}
      />
      <AcpCapabilitiesStrip {...capabilitiesStripProps} />
      <AntigravityAcpOpsPanel {...opsPanelProps} />
      <AntigravityAcpSlotBar
        activeSlot={acp.activeSlot} slots={acp.slots} connected={derived.connected} busy={local.busy}
        workspaceReady={Boolean(local.workspacePath.trim())} hasRecentDraftWrite={acp.slots.writer.hasRecentDraftWrite}
        hidden={derived.isCalmDisconnected} onSwitchSlot={cbs.handleSwitchSlot}
        blindReviewHandoffMode={acp.blindReviewHandoffMode}
        onToggleBlindReviewMode={() => { const next = !acp.blindReviewHandoffMode; useAntigravityAcpStore.getState().setBlindReviewHandoffMode(next); savePersistedBlindReviewMode(next) }}
        onHandOffToReviewer={() => void sessionActions.handleHandOffToReviewerSlot()}
        onHandOffReviewerToWriter={() => void sessionActions.handleHandOffReviewerToWriterSlot()}
        onHandOffArchitectToWriter={() => void sessionActions.handleHandOffArchitectToWriterSlot()}
        onPrepareParallelAudit={() => void sessionActions.handlePrepareParallelAudit()}
      />
      <AntigravityAcpTranscriptPane {...transcriptPaneProps} />
      <p className="px-1 text-[0.6875rem] text-muted-foreground" data-testid="acp-compliance-notice">{t("antigravityAcp.complianceNotice")}</p>
      <AntigravitySnapshotIngestDialog
        key={projectPath} open={local.snapshotIngestOpen} onOpenChange={messageActions.handleSnapshotIngestOpenChange}
        projectPath={projectPath} fileTree={wiki.fileTree ?? []} defaultChapterPath={wiki.selectedFile}
        initialRawJson={snapshotPreset?.rawJson ?? null} initialChapterNumber={snapshotPreset?.chapterNumber ?? null}
        autoPreview={Boolean(snapshotPreset?.autoPreview)} onPrefillPrompt={messageActions.handleSelectQuickActionPrompt}
        onCommitted={wiki.bumpDataVersion}
      />
    </div>
  )
}
