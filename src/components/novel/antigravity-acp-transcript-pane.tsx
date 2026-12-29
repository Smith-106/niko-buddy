// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { memo, useCallback, useEffect, useMemo, useState, type Dispatch, type RefObject, type SetStateAction } from "react"
import { useVirtualizer } from "@tanstack/react-virtual"
import type { TFunction } from "i18next"
import { ArrowDown, Loader2, PlugZap, Plus, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import type {
  AcpAuthMethod,
  AcpAvailableCommand,
  AcpConfigOption,
  AcpContextAttachMode,
  AcpPendingPermission,
  AcpPlanEntry,
  AcpRemoteSessionSummary,
  AcpRoleSlotId,
  AcpStatusSnapshot,
  AcpUsageStats,
  McpToolProfile,
} from "@/lib/antigravity-acp-client"
import type { AntigravityMemoryModeInfo } from "@/lib/novel/memory"
import {
  useAntigravityAcpStore,
  type AcpResumableSource,
  type AcpSessionHistoryEntry,
  type AcpTranscriptItem,
} from "@/stores/antigravity-acp-store"
import type { WikiState } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import { AntigravityAcpContextSidebar } from "./antigravity-acp-context-sidebar"
import { extractAllWorkspaceFilesFromTree } from "./antigravity-acp-context-helpers"
import type { AcpPromptAttachmentsPayload } from "./antigravity-acp-composer-palettes"
import { AntigravityAcpDraftDrawer } from "./antigravity-acp-draft-drawer"
import { AcpStewardReceiptStrip } from "./antigravity-acp-steward-strip"
import type { InferredChapterContext } from "./antigravity-acp-quick-actions"
import type { SnapshotJsonCandidate } from "./antigravity-acp-snapshot-helpers"
import { collectSnapshotCandidates } from "./antigravity-acp-view-sections"
import {
  AcpDisconnectedOnboardingCard,
  AcpDraftHandoffStrip,
  AcpPermissionApprovalList,
  AcpPromptComposer,
  AcpSessionHeaderBanners,
  AcpStderrDiagnosticsDrawer,
  AcpTranscriptMessageItem,
} from "./antigravity-acp-transcript-sections"

export interface AntigravityAcpTranscriptPaneProps {
  activeAssistantId: string | null
  activeSessionId: string | null
  activeSlot: AcpRoleSlotId
  attachContext: boolean
  attachContextMode?: AcpContextAttachMode
  attachedSnippet: { text: string; truncated: boolean } | null
  authMethods: AcpAuthMethod[]
  authRequired: boolean
  availableCommands?: readonly AcpAvailableCommand[]
  backgroundPermissionSlots?: Array<{ slot: AcpRoleSlotId; count: number }>
  busy: boolean
  canConnect: boolean
  chapterContext: InferredChapterContext
  clearStderr: () => void
  composerText?: string
  configOptions: AcpConfigOption[]
  connected: boolean
  contextSidebarOpen?: boolean
  copiedMsgId: string | null
  cumulativeUsage?: AcpUsageStats | null
  lastUsage?: AcpUsageStats | null
  contextWindowUsed?: number | null
  contextWindowSize?: number | null
  currentMode?: string | null
  dismissDraftWriteBanner: (slot?: AcpRoleSlotId) => void
  displayedMcpProfile: McpToolProfile
  draftDrawerOpen: boolean
  error: string | null
  fileContent: string
  fileTree?: readonly FileNode[]
  handleAuthenticate: (methodId: string) => Promise<void>
  handleCancel: () => Promise<void>
  handleConfigChange: (configId: string, value: string) => Promise<void>
  handleCopyMessage: (msgId: string, text: string) => Promise<void>
  handleDraftAdopted: (formalChapterPath: string) => void
  handleLoadHistorySession?: (sessionId: string, cwd?: string | null) => Promise<void>
  handleNewSession?: () => Promise<void>
  handlePermissionDecision: (
    requestId: string,
    optionId: string | null,
    confirmHighRiskOverride?: boolean,
  ) => Promise<void>
  handleRebuildSessionWithMcp?: () => Promise<void>
  handleResumeSession: () => Promise<void>
  handleSaveMessageAsDraft: (
    msgId: string,
    text: string,
    customChapterNumber?: number | null,
  ) => Promise<void>
  handleSelectQuickActionPrompt: (prompt: string) => void
  handleSend: (
    textOverride?: string,
    attachments?: AcpPromptAttachmentsPayload,
  ) => Promise<void>
  handleTranscriptScroll: () => void
  hasRecentDraftWrite: boolean
  inFlight: boolean
  isCalmDisconnected: boolean
  isNearBottomRef: RefObject<boolean>
  isProfileLockedSlot: boolean
  jumpToLatest: () => void
  localMcpProfile: McpToolProfile | null
  memoryModeInfo?: AntigravityMemoryModeInfo
  onAttachmentError?: (msg: string) => void
  onConnectAndStart: () => void
  onDismissError?: () => void
  onDismissResumableSession?: () => void
  onFallbackContinueSession?: () => void
  onForkSession?: () => void
  onOneClickEnableHybrid?: (modelKey: string) => void
  onPickWorkspace?: () => void
  onPrefillFixPrompt?: (prompt: string) => void
  onRefreshRemoteSessions?: () => void
  onSelectChapterFile?: (path: string) => void
  onSetMode?: (modeId: string) => void
  onSwitchSlot?: (slot: AcpRoleSlotId) => void
  onToggleOpsExpanded: () => void
  opsExpanded: boolean
  openMainControlDrafts: () => void
  openMainControlGateRerun: () => void
  openManualSnapshotIngest: () => void
  openMemoryCenter: () => void
  openMessageSnapshotPreview: (rawJson: string, chapterNumber: number | null) => void
  openModelRoutes?: () => void
  openNovelExtractSettings: () => void
  openReviewCenter: () => void
  pendingDraftCount: number | null
  pendingPermissions: AcpPendingPermission[]
  planEntries?: readonly AcpPlanEntry[]
  project: WikiState["project"]
  promptInputRef: RefObject<HTMLTextAreaElement | null>
  prompting: boolean
  recentDraftWriteSummary: string | null
  recommendedHybridModelKey?: string | null
  remoteSessions?: readonly AcpRemoteSessionSummary[]
  remoteSessionsLoading?: boolean
  resumableCwd: string | null
  resumableSessionId: string | null
  resumableSource?: AcpResumableSource | null
  savedDraftMsgMap: Record<string, string>
  savingDraftMsgId: string | null
  selectedFile: string | null
  selectedFileDisplayName: string
  sessionHistory?: readonly AcpSessionHistoryEntry[]
  setAttachContext: Dispatch<SetStateAction<boolean>>
  setAttachContextMode?: (mode: AcpContextAttachMode) => void
  setComposerText: (text: string) => void
  setContextSidebarOpen?: (open: boolean) => void
  setDraftDrawerOpen: Dispatch<SetStateAction<boolean>>
  showJumpToLatest: boolean
  snapshotCandidateByItemId?: Map<string, SnapshotJsonCandidate>
  status: AcpStatusSnapshot | null
  stderrLogs: string[]
  submittingPermIds: Record<string, string>
  t: TFunction
  transcript?: AcpTranscriptItem[]
  transcriptRef: RefObject<HTMLDivElement | null>
  workspacePath: string
}

const EMPTY_TRANSCRIPT: AcpTranscriptItem[] = []
const ACP_TRANSCRIPT_VIRTUALIZE_THRESHOLD = 30
const ACP_TRANSCRIPT_ESTIMATED_ITEM_PX = 140

function AcpVirtualizedTranscriptItems({
  transcript,
  transcriptRef,
  copiedMsgId,
  chapterOverrideNumber,
  hasProjectPath,
  prompting,
  activeAssistantId,
  computedSnapshotCandidates,
  savingDraftMsgId,
  savedDraftMsgMap,
  onRefillToComposer,
  openMessageSnapshotPreview,
  handleSaveMessageAsDraft,
  handleCopyMessage,
  t,
}: {
  transcript: AcpTranscriptItem[]
  transcriptRef: RefObject<HTMLDivElement | null>
  copiedMsgId: string | null
  chapterOverrideNumber: number | null
  hasProjectPath: boolean
  prompting: boolean
  activeAssistantId: string | null
  computedSnapshotCandidates: Map<string, SnapshotJsonCandidate>
  savingDraftMsgId: string | null
  savedDraftMsgMap: Record<string, string>
  onRefillToComposer?: (text: string) => void
  openMessageSnapshotPreview: (rawJson: string, chapterNumber: number | null) => void
  handleSaveMessageAsDraft: (
    msgId: string,
    text: string,
    customChapterNumber?: number | null,
  ) => Promise<void>
  handleCopyMessage: (msgId: string, text: string) => Promise<void>
  t: TFunction
}) {
  const shouldVirtualize = transcript.length >= ACP_TRANSCRIPT_VIRTUALIZE_THRESHOLD
  const virtualizer = useVirtualizer({
    count: shouldVirtualize ? transcript.length : 0,
    getScrollElement: () => transcriptRef.current,
    estimateSize: () => ACP_TRANSCRIPT_ESTIMATED_ITEM_PX,
    overscan: 6,
    initialRect: { width: 640, height: 600 },
    getItemKey: (index) => transcript[index]?.id ?? `acp-${index}`,
  })
  const virtualItems = shouldVirtualize ? virtualizer.getVirtualItems() : []

  const renderItem = (item: AcpTranscriptItem) => (
    <AcpTranscriptMessageItem
      key={item.id}
      item={item}
      isCopied={copiedMsgId === item.id}
      chapterOverrideNumber={chapterOverrideNumber}
      hasProjectPath={hasProjectPath}
      isStreamingMessage={prompting && activeAssistantId === item.id}
      snapshotCandidate={computedSnapshotCandidates.get(item.id) ?? null}
      isSavingDraft={savingDraftMsgId === item.id}
      savedDraftChapter={savedDraftMsgMap[item.id]}
      onRefillToComposer={onRefillToComposer}
      openMessageSnapshotPreview={openMessageSnapshotPreview}
      handleSaveMessageAsDraft={handleSaveMessageAsDraft}
      handleCopyMessage={handleCopyMessage}
      t={t}
    />
  )

  if (shouldVirtualize && virtualItems.length > 0) {
    return (
      <div style={{ height: `${virtualizer.getTotalSize()}px`, position: "relative", width: "100%" }}>
        {virtualItems.map((vItem) => {
          const item = transcript[vItem.index]
          if (!item) return null
          return (
            <div
              key={item.id}
              data-index={vItem.index}
              ref={virtualizer.measureElement}
              className="pb-3"
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                transform: `translateY(${vItem.start}px)`,
              }}
            >
              {renderItem(item)}
            </div>
          )
        })}
      </div>
    )
  }

  return <>{transcript.map(renderItem)}</>
}

function resolveLiveTranscriptState(
  transcriptProp: AcpTranscriptItem[] | undefined,
  activeAssistantIdProp: string | null,
  promptingProp: boolean,
  subscribedTranscript: AcpTranscriptItem[] | undefined,
  subscribedActiveAssistantId: string | null | undefined,
  subscribedPrompting: boolean | undefined,
) {
  const useProp = transcriptProp !== undefined
  return {
    transcript: transcriptProp ?? subscribedTranscript ?? EMPTY_TRANSCRIPT,
    activeAssistantId: useProp ? activeAssistantIdProp : (subscribedActiveAssistantId ?? activeAssistantIdProp),
    prompting: useProp ? promptingProp : (subscribedPrompting ?? promptingProp),
  }
}

/** 独立订阅 transcript 的流式对话列表，隔离流式 token 对顶层视图与输入区的重渲染。 */
const AcpTranscriptList = memo(function AcpTranscriptList({
  activeAssistantId: activeAssistantIdProp,
  activeSessionId,
  activeSlot,
  busy,
  canConnect,
  chapterOverrideNumber,
  connected,
  copiedMsgId,
  handleCopyMessage,
  handleNewSession,
  handleRebuildSessionWithMcp,
  handleResumeSession,
  handleSaveMessageAsDraft,
  handleTranscriptScroll,
  inFlight,
  isNearBottomRef,
  memoryModeInfo,
  onConnectAndStart,
  onOneClickEnableHybrid,
  onOpenModelRoutes,
  onPickWorkspace,
  onRefillToComposer,
  onToggleOpsExpanded,
  openMessageSnapshotPreview,
  projectPath,
  prompting: promptingProp,
  recommendedHybridModelKey,
  resumableCwd,
  resumableSessionId,
  savedDraftMsgMap,
  savingDraftMsgId,
  snapshotCandidateByItemId: snapshotCandidatesProp,
  t,
  transcript: transcriptProp,
  transcriptRef,
  workspacePath,
}: {
  activeAssistantId: string | null
  activeSessionId: string | null
  activeSlot: AcpRoleSlotId
  busy: boolean
  canConnect: boolean
  chapterOverrideNumber?: number | null
  connected: boolean
  copiedMsgId: string | null
  handleCopyMessage: (msgId: string, text: string) => Promise<void>
  handleNewSession?: () => Promise<void>
  handleRebuildSessionWithMcp?: () => Promise<void>
  handleResumeSession?: () => Promise<void>
  handleSaveMessageAsDraft: (
    msgId: string,
    text: string,
    customChapterNumber?: number | null,
  ) => Promise<void>
  handleTranscriptScroll: () => void
  inFlight: boolean
  isNearBottomRef: RefObject<boolean>
  memoryModeInfo?: AntigravityMemoryModeInfo
  onConnectAndStart: () => void
  onOneClickEnableHybrid?: (modelKey: string) => void
  onOpenModelRoutes?: () => void
  onPickWorkspace?: () => void
  onRefillToComposer?: (text: string) => void
  onToggleOpsExpanded: () => void
  openMessageSnapshotPreview: (rawJson: string, chapterNumber: number | null) => void
  projectPath: string | undefined
  prompting: boolean
  recommendedHybridModelKey?: string | null
  resumableCwd?: string | null
  resumableSessionId?: string | null
  savedDraftMsgMap: Record<string, string>
  savingDraftMsgId: string | null
  snapshotCandidateByItemId?: Map<string, SnapshotJsonCandidate>
  t: TFunction
  transcript?: AcpTranscriptItem[]
  transcriptRef: RefObject<HTMLDivElement | null>
  workspacePath: string
}) {
  const subscribedTranscript = useAntigravityAcpStore((s) =>
    transcriptProp !== undefined ? undefined : s.transcript,
  )
  const subscribedActiveAssistantId = useAntigravityAcpStore((s) =>
    transcriptProp !== undefined ? undefined : s.activeAssistantId,
  )
  const subscribedPrompting = useAntigravityAcpStore((s) =>
    transcriptProp !== undefined ? undefined : s.prompting,
  )
  const { transcript, activeAssistantId, prompting } = resolveLiveTranscriptState(
    transcriptProp, activeAssistantIdProp, promptingProp,
    subscribedTranscript, subscribedActiveAssistantId, subscribedPrompting,
  )

  const computedSnapshotCandidates = useMemo(
    () =>
      snapshotCandidatesProp
        ? snapshotCandidatesProp
        : collectSnapshotCandidates(projectPath, transcript, prompting, activeAssistantId),
    [activeAssistantId, projectPath, prompting, snapshotCandidatesProp, transcript],
  )

  useEffect(() => {
    const el = transcriptRef.current
    if (el && isNearBottomRef.current) el.scrollTop = el.scrollHeight
  }, [isNearBottomRef, transcript, transcriptRef])

  return (
    <div
      ref={transcriptRef}
      role="log"
      aria-live="polite"
      aria-busy={inFlight}
      onScroll={handleTranscriptScroll}
      className="flex-1 space-y-3 overflow-y-auto rounded-lg border border-border/60 bg-background/60 p-3"
      data-testid="acp-transcript"
    >
      {transcript.length === 0 ? (
        connected ? (
          activeSessionId ? (
            <div className="flex h-full items-center justify-center text-center text-xs text-muted-foreground">
              {t("antigravityAcp.emptyReady")}
            </div>
          ) : (
            <div
              data-testid="acp-empty-create-session-card"
              className="flex h-full flex-col items-center justify-center gap-3 p-4 text-center text-xs text-muted-foreground"
            >
              <p className="max-w-md text-foreground">{t("antigravityAcp.emptyCreateSession")}</p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {resumableSessionId && handleResumeSession && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={busy || prompting || !(resumableCwd || workspacePath.trim())}
                    onClick={() => void handleResumeSession()}
                    data-testid="acp-empty-resume-session-btn"
                  >
                    {busy ? (
                      <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    {t("antigravityAcp.onboarding.resumeLastSessionBtn", {
                      sessionId: resumableSessionId.slice(0, 8),
                    })}
                  </Button>
                )}
                {handleNewSession && (
                  <Button
                    type="button"
                    size="sm"
                    disabled={busy || prompting || !workspacePath.trim()}
                    onClick={() => void handleNewSession()}
                    data-testid="acp-empty-create-session-btn"
                  >
                    {busy ? (
                      <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Plus className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    {t("antigravityAcp.createSlotSessionBtn", {
                      slot: t(`antigravityAcp.slots.${activeSlot}`),
                    })}
                  </Button>
                )}
                {handleRebuildSessionWithMcp && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy || prompting || !workspacePath.trim()}
                    onClick={() => void handleRebuildSessionWithMcp()}
                    data-testid="acp-empty-create-session-mcp-btn"
                  >
                    <PlugZap className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                    {t("antigravityAcp.createSlotSessionWithMcpBtn")}
                  </Button>
                )}
              </div>
            </div>
          )
        ) : (
          <div className="flex h-full items-center justify-center p-2">
            <AcpDisconnectedOnboardingCard
              busy={busy} canConnect={canConnect} memoryModeInfo={memoryModeInfo} prompting={prompting}
              recommendedHybridModelKey={recommendedHybridModelKey}
              resumableCwd={resumableCwd}
              resumableSessionId={resumableSessionId}
              workspacePath={workspacePath} onConnectAndStart={onConnectAndStart}
              onOneClickEnableHybrid={onOneClickEnableHybrid} onOpenModelRoutes={onOpenModelRoutes}
              onPickWorkspace={onPickWorkspace}
              onResumeSession={handleResumeSession ? () => void handleResumeSession() : undefined}
              onToggleOpsExpanded={onToggleOpsExpanded} t={t}
            />
          </div>
        )
      ) : (
        <AcpVirtualizedTranscriptItems
          transcript={transcript}
          transcriptRef={transcriptRef}
          copiedMsgId={copiedMsgId}
          chapterOverrideNumber={chapterOverrideNumber ?? null}
          hasProjectPath={Boolean(projectPath)}
          prompting={prompting}
          activeAssistantId={activeAssistantId}
          computedSnapshotCandidates={computedSnapshotCandidates}
          savingDraftMsgId={savingDraftMsgId}
          savedDraftMsgMap={savedDraftMsgMap}
          onRefillToComposer={onRefillToComposer}
          openMessageSnapshotPreview={openMessageSnapshotPreview}
          handleSaveMessageAsDraft={handleSaveMessageAsDraft}
          handleCopyMessage={handleCopyMessage}
          t={t}
        />
      )}
    </div>
  )
})

/** ACP 会话槽位主面板：组合状态横幅、审批卡、对话流、草稿抽屉、stderr 诊断与输入区。 */
export const AntigravityAcpTranscriptPane = memo(function AntigravityAcpTranscriptPane(props: AntigravityAcpTranscriptPaneProps) {
  const { t, setDraftDrawerOpen, setContextSidebarOpen } = props
  const [chapterOverrideRaw, setChapterOverrideRaw] = useState("")
  useEffect(() => {
    setChapterOverrideRaw("")
  }, [props.project?.path])
  const parsedChapterOverride = Number.parseInt(chapterOverrideRaw.trim(), 10)
  const chapterOverrideNumber =
    Number.isSafeInteger(parsedChapterOverride) && parsedChapterOverride >= 1
      ? parsedChapterOverride
      : null
  const hasProjectPath = Boolean(props.project?.path?.trim())
  const hasAnyWorkspace = hasProjectPath || Boolean(props.workspacePath.trim())
  const workspaceFiles = useMemo(
    () => extractAllWorkspaceFilesFromTree(props.fileTree ?? []),
    [props.fileTree],
  )
  const activeProfile = props.isProfileLockedSlot ? props.displayedMcpProfile : (props.localMcpProfile ?? props.displayedMcpProfile)
  const hideStderrDrawer = props.stderrLogs.length === 0 && !props.opsExpanded
  const handleCloseDraftDrawer = useCallback(() => setDraftDrawerOpen(false), [setDraftDrawerOpen])
  const handleCloseContextSidebar = useCallback(() => setContextSidebarOpen?.(false), [setContextSidebarOpen])
  const handleOpenDraftDrawerFromSidebar = useCallback(() => setDraftDrawerOpen(true), [setDraftDrawerOpen])
  return (
    <div id="acp-slot-tabpanel" role="tabpanel" aria-labelledby={`acp-slot-tab-${props.activeSlot}`} className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
      <AcpSessionHeaderBanners
        activeSessionId={props.activeSessionId}
        activeSlot={props.activeSlot}
        authMethods={props.authMethods}
        authRequired={props.authRequired}
        backgroundPermissionSlots={props.backgroundPermissionSlots}
        busy={props.busy}
        configOptions={props.configOptions}
        connected={props.connected}
        cumulativeUsage={props.cumulativeUsage}
        currentMode={props.currentMode}
        error={props.error}
        handleAuthenticate={props.handleAuthenticate}
        handleConfigChange={props.handleConfigChange}
        handleResumeSession={props.handleResumeSession}
        onDismissError={props.onDismissError}
        onDismissResumableSession={props.onDismissResumableSession}
        onFallbackContinueSession={props.onFallbackContinueSession}
        onForkSession={props.onForkSession}
        onSetMode={props.onSetMode}
        onSwitchSlot={props.onSwitchSlot}
        planEntries={props.planEntries}
        prompting={props.prompting}
        resumableCwd={props.resumableCwd}
        resumableSessionId={props.resumableSessionId}
        resumableSource={props.resumableSource}
        status={props.status}
        t={t}
        workspacePath={props.workspacePath}
      />

      {props.hasRecentDraftWrite && (
        <AcpDraftHandoffStrip
          activeSlot={props.activeSlot}
          dismissDraftWriteBanner={props.dismissDraftWriteBanner}
          hasProjectPath={hasProjectPath}
          openMainControlDrafts={props.openMainControlDrafts}
          openReviewCenter={props.openReviewCenter}
          recentDraftWriteSummary={props.recentDraftWriteSummary}
          setDraftDrawerOpen={props.setDraftDrawerOpen}
          t={t}
        />
      )}

      <AcpStewardReceiptStrip activeSlot={props.activeSlot} t={t} />

      {props.pendingPermissions.length > 0 && (
        <AcpPermissionApprovalList
          pendingPermissions={props.pendingPermissions}
          submittingPermIds={props.submittingPermIds}
          handlePermissionDecision={props.handlePermissionDecision}
          t={t}
        />
      )}

      <div className="flex min-h-0 flex-1 gap-3 overflow-hidden">
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <AcpTranscriptList
            activeAssistantId={props.activeAssistantId}
            activeSessionId={props.activeSessionId}
            activeSlot={props.activeSlot}
            busy={props.busy}
            canConnect={props.canConnect}
            chapterOverrideNumber={chapterOverrideNumber}
            connected={props.connected}
            copiedMsgId={props.copiedMsgId}
            handleCopyMessage={props.handleCopyMessage}
            handleNewSession={props.handleNewSession}
            handleRebuildSessionWithMcp={props.handleRebuildSessionWithMcp}
            handleResumeSession={props.handleResumeSession}
            handleSaveMessageAsDraft={props.handleSaveMessageAsDraft}
            handleTranscriptScroll={props.handleTranscriptScroll}
            inFlight={props.inFlight}
            isNearBottomRef={props.isNearBottomRef}
            memoryModeInfo={props.memoryModeInfo}
            onConnectAndStart={props.onConnectAndStart}
            onOneClickEnableHybrid={props.onOneClickEnableHybrid}
            onOpenModelRoutes={props.openModelRoutes}
            onPickWorkspace={props.onPickWorkspace}
            onRefillToComposer={props.handleSelectQuickActionPrompt}
            onToggleOpsExpanded={props.onToggleOpsExpanded}
            openMessageSnapshotPreview={props.openMessageSnapshotPreview}
            projectPath={props.project?.path}
            prompting={props.prompting}
            recommendedHybridModelKey={props.recommendedHybridModelKey}
            resumableCwd={props.resumableCwd}
            resumableSessionId={props.resumableSessionId}
            savedDraftMsgMap={props.savedDraftMsgMap}
            savingDraftMsgId={props.savingDraftMsgId}
            snapshotCandidateByItemId={props.snapshotCandidateByItemId}
            t={t}
            transcript={props.transcript}
            transcriptRef={props.transcriptRef}
            workspacePath={props.workspacePath}
          />

          {props.showJumpToLatest && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={props.jumpToLatest}
              data-testid="acp-jump-latest-btn"
              className="absolute right-4 bottom-3 h-7 rounded-full px-2.5 text-xs elevation-1"
            >
              <ArrowDown className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              {t("antigravityAcp.jumpToLatest")}
            </Button>
          )}
        </div>
        <AntigravityAcpDraftDrawer
          open={props.draftDrawerOpen && hasProjectPath}
          onClose={handleCloseDraftDrawer}
          projectPath={props.project?.path ?? ""}
          selectedFile={props.selectedFile}
          onOpenMainControlDrafts={props.openMainControlDrafts}
          onOpenGateRerun={props.openMainControlGateRerun}
          onOpenMemory={props.openMemoryCenter}
          onOpenExtractSettings={props.openNovelExtractSettings}
          onOpenSnapshotIngest={props.openManualSnapshotIngest}
          onPreviewStagedSnapshot={props.openMessageSnapshotPreview}
          onPrefillFixPrompt={props.onPrefillFixPrompt ?? props.handleSelectQuickActionPrompt}
          onAdopted={props.handleDraftAdopted}
        />
        <AntigravityAcpContextSidebar
          open={Boolean(props.contextSidebarOpen) && hasAnyWorkspace}
          onClose={handleCloseContextSidebar}
          projectPath={props.project?.path ?? ""}
          workspacePath={props.workspacePath}
          fileTree={props.fileTree ?? []}
          selectedFile={props.selectedFile}
          fileContentLength={props.fileContent.length}
          nextChapterNumber={props.chapterContext.nextChapter}
          activeSlot={props.activeSlot}
          activeSessionId={props.activeSessionId}
          sessionHistory={props.sessionHistory ?? []}
          connected={props.connected}
          supportsLoadSession={props.status?.supportsLoadSession}
          supportsListSessions={props.status?.supportsListSessions}
          remoteSessions={props.remoteSessions}
          remoteSessionsLoading={props.remoteSessionsLoading}
          onRefreshRemoteSessions={props.onRefreshRemoteSessions}
          busy={props.busy}
          prompting={props.prompting}
          onSelectChapterFile={(path) => props.onSelectChapterFile?.(path)}
          onOpenDraftDrawer={handleOpenDraftDrawerFromSidebar}
          onPrefillPrompt={props.handleSelectQuickActionPrompt}
          onLoadHistorySession={
            props.handleLoadHistorySession
              ? (sid, cwd) => void props.handleLoadHistorySession?.(sid, cwd)
              : undefined
          }
        />
      </div>

      <AcpStderrDiagnosticsDrawer clearStderr={props.clearStderr} hidden={hideStderrDrawer} stderrLogs={props.stderrLogs} t={t} />
      <AcpPromptComposer
        activeProfile={activeProfile} activeSessionId={props.activeSessionId} attachContext={props.attachContext}
        attachContextMode={props.attachContextMode}
        attachedSnippet={props.attachedSnippet} availableCommands={props.availableCommands}
        lastUsage={props.lastUsage} cumulativeUsage={props.cumulativeUsage}
        contextWindowUsed={props.contextWindowUsed} contextWindowSize={props.contextWindowSize}
        busy={props.busy}
        chapterContext={props.chapterContext} chapterOverrideRaw={chapterOverrideRaw}
        onChapterOverrideChange={setChapterOverrideRaw} composerText={props.composerText}
        fileContent={props.fileContent} handleCancel={props.handleCancel} handleSelectQuickActionPrompt={props.handleSelectQuickActionPrompt}
        handleSend={props.handleSend} hidden={props.isCalmDisconnected}
        onAttachmentError={props.onAttachmentError}
        pendingDraftCount={props.pendingDraftCount}
        promptInputRef={props.promptInputRef} prompting={props.prompting} selectedFile={props.selectedFile}
        selectedFileDisplayName={props.selectedFileDisplayName} setAttachContext={props.setAttachContext}
        setAttachContextMode={props.setAttachContextMode}
        setComposerText={props.setComposerText}
        supportsImagePrompt={props.status?.supportsImagePrompt}
        workspaceFiles={workspaceFiles} t={t}
      />
    </div>
  )
})
