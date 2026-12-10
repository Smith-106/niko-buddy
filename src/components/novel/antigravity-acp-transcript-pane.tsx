// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import type { Dispatch, RefObject, SetStateAction } from "react"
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
import type { AcpTranscriptItem } from "@/stores/antigravity-acp-store"
import type { WikiState } from "@/stores/wiki-store"
import { AntigravityAcpDraftDrawer } from "./antigravity-acp-draft-drawer"
import type { InferredChapterContext } from "./antigravity-acp-quick-actions"
import type { SnapshotJsonCandidate } from "./antigravity-acp-snapshot-helpers"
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
  composerText: string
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
  handleSend: () => Promise<void>
  handleTranscriptScroll: () => void
  hasRecentDraftWrite: boolean
  inFlight: boolean
  isCalmDisconnected: boolean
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
  snapshotCandidateByItemId: Map<string, SnapshotJsonCandidate>
  status: AcpStatusSnapshot | null
  stderrLogs: string[]
  submittingPermIds: Record<string, string>
  t: TFunction
  transcript: AcpTranscriptItem[]
  transcriptRef: RefObject<HTMLDivElement | null>
  workspacePath: string
}

/** ACP 会话槽位主面板：组合状态横幅、审批卡、对话流、草稿抽屉、stderr 诊断与输入区。 */
export function AntigravityAcpTranscriptPane(props: AntigravityAcpTranscriptPaneProps) {
  const { t } = props
  const hasProjectPath = Boolean(props.project?.path?.trim())
  const activeProfile = props.isProfileLockedSlot ? props.displayedMcpProfile : (props.localMcpProfile ?? props.displayedMcpProfile)
  const hideStderrDrawer = props.stderrLogs.length === 0 && !props.opsExpanded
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
          <div
            ref={props.transcriptRef}
            role="log"
            aria-live="polite"
            aria-busy={props.inFlight}
            onScroll={props.handleTranscriptScroll}
            className="flex-1 space-y-3 overflow-y-auto rounded-lg border border-border/60 bg-background/60 p-3"
            data-testid="acp-transcript"
          >
            {props.transcript.length === 0 ? (
              props.connected ? (
                <div className="flex h-full items-center justify-center text-center text-xs text-muted-foreground">
                  {props.activeSessionId ? t("antigravityAcp.emptyReady") : t("antigravityAcp.emptyCreateSession")}
                </div>
              ) : (
                <div className="flex h-full items-center justify-center p-2">
                  <AcpDisconnectedOnboardingCard
                    busy={props.busy} canConnect={props.canConnect} prompting={props.prompting}
                    workspacePath={props.workspacePath} onConnectAndStart={props.onConnectAndStart}
                    onToggleOpsExpanded={props.onToggleOpsExpanded} t={t}
                  />
                </div>
              )
            ) : (
              props.transcript.map((item) => (
                <AcpTranscriptMessageItem
                  key={item.id}
                  item={item}
                  copiedMsgId={props.copiedMsgId}
                  hasProjectPath={Boolean(props.project?.path)}
                  isStreamingMessage={props.prompting && props.activeAssistantId === item.id}
                  snapshotCandidate={props.snapshotCandidateByItemId.get(item.id) ?? null}
                  savingDraftMsgId={props.savingDraftMsgId}
                  savedDraftChapter={props.savedDraftMsgMap[item.id]}
                  openMessageSnapshotPreview={props.openMessageSnapshotPreview}
                  handleSaveMessageAsDraft={props.handleSaveMessageAsDraft}
                  handleCopyMessage={props.handleCopyMessage}
                  t={t}
                />
              ))
            )}
          </div>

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
          onClose={() => props.setDraftDrawerOpen(false)}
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
}
