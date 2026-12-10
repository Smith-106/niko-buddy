// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { memo, useCallback, useEffect, useMemo, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import { ArrowDown } from "lucide-react"
import { Button } from "@/components/ui/button"
import type {
  AcpAuthMethod,
  AcpConfigOption,
  AcpPendingPermission,
  AcpRoleSlotId,
  AcpStatusSnapshot,
  McpToolProfile,
} from "@/lib/antigravity-acp-client"
import { useAntigravityAcpStore, type AcpTranscriptItem } from "@/stores/antigravity-acp-store"
import type { WikiState } from "@/stores/wiki-store"
import { AntigravityAcpDraftDrawer } from "./antigravity-acp-draft-drawer"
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
  attachedSnippet: { text: string; truncated: boolean } | null
  authMethods: AcpAuthMethod[]
  authRequired: boolean
  busy: boolean
  canConnect: boolean
  chapterContext: InferredChapterContext
  clearStderr: () => void
  composerText?: string
  configOptions: AcpConfigOption[]
  connected: boolean
  copiedMsgId: string | null
  dismissDraftWriteBanner: (slot?: AcpRoleSlotId) => void
  displayedMcpProfile: McpToolProfile
  draftDrawerOpen: boolean
  error: string | null
  fileContent: string
  handleAuthenticate: (methodId: string) => Promise<void>
  handleCancel: () => Promise<void>
  handleConfigChange: (configId: string, value: string) => Promise<void>
  handleCopyMessage: (msgId: string, text: string) => Promise<void>
  handleDraftAdopted: (formalChapterPath: string) => void
  handlePermissionDecision: (requestId: string, optionId: string | null) => Promise<void>
  handleResumeSession: () => Promise<void>
  handleSaveMessageAsDraft: (msgId: string, text: string) => Promise<void>
  handleSelectQuickActionPrompt: (prompt: string) => void
  handleSend: (textOverride?: string) => Promise<void>
  handleTranscriptScroll: () => void
  hasRecentDraftWrite: boolean
  inFlight: boolean
  isCalmDisconnected: boolean
  isNearBottomRef: RefObject<boolean>
  isProfileLockedSlot: boolean
  jumpToLatest: () => void
  localMcpProfile: McpToolProfile | null
  onConnectAndStart: () => void
  onToggleOpsExpanded: () => void
  opsExpanded: boolean
  openMainControlDrafts: () => void
  openMainControlGateRerun: () => void
  openManualSnapshotIngest: () => void
  openMemoryCenter: () => void
  openMessageSnapshotPreview: (rawJson: string, chapterNumber: number | null) => void
  openNovelExtractSettings: () => void
  openReviewCenter: () => void
  pendingDraftCount: number | null
  pendingPermissions: AcpPendingPermission[]
  project: WikiState["project"]
  promptInputRef: RefObject<HTMLTextAreaElement | null>
  prompting: boolean
  recentDraftWriteSummary: string | null
  resumableCwd: string | null
  resumableSessionId: string | null
  savedDraftMsgMap: Record<string, string>
  savingDraftMsgId: string | null
  selectedFile: string | null
  selectedFileDisplayName: string
  setAttachContext: Dispatch<SetStateAction<boolean>>
  setComposerText: (text: string) => void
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

/** 独立订阅 transcript 的流式对话列表，隔离流式 token 对顶层视图与输入区的重渲染。 */
const AcpTranscriptList = memo(function AcpTranscriptList({
  activeAssistantId: activeAssistantIdProp,
  activeSessionId,
  busy,
  canConnect,
  connected,
  copiedMsgId,
  handleCopyMessage,
  handleSaveMessageAsDraft,
  handleTranscriptScroll,
  inFlight,
  isNearBottomRef,
  onConnectAndStart,
  onToggleOpsExpanded,
  openMessageSnapshotPreview,
  projectPath,
  prompting: promptingProp,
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
  busy: boolean
  canConnect: boolean
  connected: boolean
  copiedMsgId: string | null
  handleCopyMessage: (msgId: string, text: string) => Promise<void>
  handleSaveMessageAsDraft: (msgId: string, text: string) => Promise<void>
  handleTranscriptScroll: () => void
  inFlight: boolean
  isNearBottomRef: RefObject<boolean>
  onConnectAndStart: () => void
  onToggleOpsExpanded: () => void
  openMessageSnapshotPreview: (rawJson: string, chapterNumber: number | null) => void
  projectPath: string | undefined
  prompting: boolean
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
  const transcript = transcriptProp ?? subscribedTranscript ?? EMPTY_TRANSCRIPT
  const activeAssistantId =
    transcriptProp !== undefined ? activeAssistantIdProp : (subscribedActiveAssistantId ?? activeAssistantIdProp)
  const prompting =
    transcriptProp !== undefined ? promptingProp : (subscribedPrompting ?? promptingProp)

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
          <div className="flex h-full items-center justify-center text-center text-xs text-muted-foreground">
            {activeSessionId ? t("antigravityAcp.emptyReady") : t("antigravityAcp.emptyCreateSession")}
          </div>
        ) : (
          <div className="flex h-full items-center justify-center p-2">
            <AcpDisconnectedOnboardingCard
              busy={busy} canConnect={canConnect} prompting={prompting}
              workspacePath={workspacePath} onConnectAndStart={onConnectAndStart}
              onToggleOpsExpanded={onToggleOpsExpanded} t={t}
            />
          </div>
        )
      ) : (
        transcript.map((item) => (
          <AcpTranscriptMessageItem
            key={item.id}
            item={item}
            isCopied={copiedMsgId === item.id}
            hasProjectPath={Boolean(projectPath)}
            isStreamingMessage={prompting && activeAssistantId === item.id}
            snapshotCandidate={computedSnapshotCandidates.get(item.id) ?? null}
            isSavingDraft={savingDraftMsgId === item.id}
            savedDraftChapter={savedDraftMsgMap[item.id]}
            openMessageSnapshotPreview={openMessageSnapshotPreview}
            handleSaveMessageAsDraft={handleSaveMessageAsDraft}
            handleCopyMessage={handleCopyMessage}
            t={t}
          />
        ))
      )}
    </div>
  )
})

/** ACP 会话槽位主面板：组合状态横幅、审批卡、对话流、草稿抽屉、stderr 诊断与输入区。 */
export const AntigravityAcpTranscriptPane = memo(function AntigravityAcpTranscriptPane(props: AntigravityAcpTranscriptPaneProps) {
  const { t, setDraftDrawerOpen } = props
  const hasProjectPath = Boolean(props.project?.path?.trim())
  const activeProfile = props.isProfileLockedSlot ? props.displayedMcpProfile : (props.localMcpProfile ?? props.displayedMcpProfile)
  const hideStderrDrawer = props.stderrLogs.length === 0 && !props.opsExpanded
  const handleCloseDraftDrawer = useCallback(() => setDraftDrawerOpen(false), [setDraftDrawerOpen])
  return (
    <div id="acp-slot-tabpanel" role="tabpanel" aria-labelledby={`acp-slot-tab-${props.activeSlot}`} className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
      <AcpSessionHeaderBanners
        activeSessionId={props.activeSessionId}
        authMethods={props.authMethods}
        authRequired={props.authRequired}
        busy={props.busy}
        configOptions={props.configOptions}
        connected={props.connected}
        error={props.error}
        handleAuthenticate={props.handleAuthenticate}
        handleConfigChange={props.handleConfigChange}
        handleResumeSession={props.handleResumeSession}
        prompting={props.prompting}
        resumableCwd={props.resumableCwd}
        resumableSessionId={props.resumableSessionId}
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
            busy={props.busy}
            canConnect={props.canConnect}
            connected={props.connected}
            copiedMsgId={props.copiedMsgId}
            handleCopyMessage={props.handleCopyMessage}
            handleSaveMessageAsDraft={props.handleSaveMessageAsDraft}
            handleTranscriptScroll={props.handleTranscriptScroll}
            inFlight={props.inFlight}
            isNearBottomRef={props.isNearBottomRef}
            onConnectAndStart={props.onConnectAndStart}
            onToggleOpsExpanded={props.onToggleOpsExpanded}
            openMessageSnapshotPreview={props.openMessageSnapshotPreview}
            projectPath={props.project?.path}
            prompting={props.prompting}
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
          onAdopted={props.handleDraftAdopted}
        />
      </div>

      <AcpStderrDiagnosticsDrawer clearStderr={props.clearStderr} hidden={hideStderrDrawer} stderrLogs={props.stderrLogs} t={t} />
      <AcpPromptComposer
        activeProfile={activeProfile} activeSessionId={props.activeSessionId} attachContext={props.attachContext}
        attachedSnippet={props.attachedSnippet} chapterContext={props.chapterContext} composerText={props.composerText}
        fileContent={props.fileContent} handleCancel={props.handleCancel} handleSelectQuickActionPrompt={props.handleSelectQuickActionPrompt}
        handleSend={props.handleSend} hidden={props.isCalmDisconnected} pendingDraftCount={props.pendingDraftCount}
        promptInputRef={props.promptInputRef} prompting={props.prompting} selectedFile={props.selectedFile}
        selectedFileDisplayName={props.selectedFileDisplayName} setAttachContext={props.setAttachContext}
        setComposerText={props.setComposerText} t={t}
      />
    </div>
  )
})
