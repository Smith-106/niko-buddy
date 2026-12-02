// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import type { Dispatch, RefObject, SetStateAction } from "react"
import type { TFunction } from "i18next"
import {
  AlertTriangle,
  ArrowDown,
  Check,
  Copy,
  Database,
  FilePlus2,
  Loader2,
  RefreshCw,
  Send,
  ShieldCheck,
  Square,
  Terminal,
  Wrench,
  X,
} from "lucide-react"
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
import { AntigravityAcpQuickActions, type InferredChapterContext } from "./antigravity-acp-quick-actions"
import type { SnapshotJsonCandidate } from "./antigravity-acp-snapshot-helpers"
import { SafeMarkdownProse } from "./safe-markdown-prose"
import { ACP_CONTEXT_MAX_CHARS, extractPermissionRawInput } from "./antigravity-acp-view-helpers"

export interface AntigravityAcpTranscriptPaneProps {
  activeAssistantId: string | null
  activeSessionId: string | null
  activeSlot: AcpRoleSlotId
  attachContext: boolean
  attachedSnippet: { text: string; truncated: boolean } | null
  authMethods: AcpAuthMethod[]
  authRequired: boolean
  busy: boolean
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
  isProfileLockedSlot: boolean
  jumpToLatest: () => void
  localMcpProfile: McpToolProfile | null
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

export function AntigravityAcpTranscriptPane(props: AntigravityAcpTranscriptPaneProps) {
  const {
    activeAssistantId,
    activeSessionId,
    activeSlot,
    attachContext,
    attachedSnippet,
    authMethods,
    authRequired,
    busy,
    chapterContext,
    clearStderr,
    composerText,
    configOptions,
    connected,
    copiedMsgId,
    dismissDraftWriteBanner,
    displayedMcpProfile,
    draftDrawerOpen,
    error,
    fileContent,
    handleAuthenticate,
    handleCancel,
    handleConfigChange,
    handleCopyMessage,
    handleDraftAdopted,
    handlePermissionDecision,
    handleResumeSession,
    handleSaveMessageAsDraft,
    handleSelectQuickActionPrompt,
    handleSend,
    handleTranscriptScroll,
    hasRecentDraftWrite,
    inFlight,
    isProfileLockedSlot,
    jumpToLatest,
    localMcpProfile,
    openMainControlDrafts,
    openMainControlGateRerun,
    openManualSnapshotIngest,
    openMemoryCenter,
    openMessageSnapshotPreview,
    openNovelExtractSettings,
    openReviewCenter,
    pendingDraftCount,
    pendingPermissions,
    project,
    promptInputRef,
    prompting,
    recentDraftWriteSummary,
    resumableCwd,
    resumableSessionId,
    savedDraftMsgMap,
    savingDraftMsgId,
    selectedFile,
    selectedFileDisplayName,
    setAttachContext,
    setComposerText,
    setDraftDrawerOpen,
    showJumpToLatest,
    snapshotCandidateByItemId,
    status,
    stderrLogs,
  submittingPermIds,
    t,
    transcript,
    transcriptRef,
    workspacePath,
  } = props

  return (
      <div
        id="acp-slot-tabpanel"
        role="tabpanel"
        aria-labelledby={`acp-slot-tab-${activeSlot}`}
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden"
      >
      {/* Authentication panel when required or available before session */}
      {connected && (authRequired || (!activeSessionId && authMethods.length > 0)) && (
        <div
          className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs"
          data-testid="acp-auth-panel"
        >
          <div className="font-medium">
            {authRequired
              ? t("antigravityAcp.authRequiredTitle")
              : t("antigravityAcp.authOptionalTitle")}
          </div>
          <p className="text-muted-foreground">{t("antigravityAcp.authHint")}</p>
          <div className="flex flex-wrap gap-2">
            {authMethods.map((method) => (
              <Button
                key={method.id}
                type="button"
                variant="outline"
                size="sm"
                disabled={busy || prompting}
                onClick={() => void handleAuthenticate(method.id)}
                data-testid={`acp-auth-${method.id}`}
              >
                {method.name}
              </Button>
            ))}
          </div>
        </div>
      )}

      {/* Official ACP model & thinking-level selectors (only advertised options) */}
      {activeSessionId && configOptions.length > 0 && (
        <div
          className="flex flex-wrap items-center gap-3 rounded-md border border-border/60 px-3 py-2 text-xs"
          data-testid="acp-config-options"
        >
          {configOptions.map((opt) => (
            <label key={opt.id} className="flex items-center gap-2">
              <span className="font-medium text-muted-foreground">{opt.name}</span>
              <select
                value={opt.currentValue}
                onChange={(e) => void handleConfigChange(opt.id, e.target.value)}
                disabled={prompting}
                className="rounded border border-border bg-background px-2 py-1 text-xs"
                data-testid={`acp-config-${opt.id}`}
              >
                {opt.options.map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {choice.name}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </div>
      )}

      {!activeSessionId && resumableSessionId && (
        <div
          role="status"
          aria-live="polite"
          data-testid="acp-resume-session-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs"
        >
          <div className="space-y-0.5">
            <div className="font-medium">
              {t("antigravityAcp.resumeBannerTitle", {
                sessionId: resumableSessionId.slice(0, 8),
              })}
            </div>
            <p className="text-[11px] text-muted-foreground">
              {connected && status?.supportsLoadSession === false
                ? t("antigravityAcp.resumeUnsupportedHint")
                : t("antigravityAcp.resumeBannerHint")}
            </p>
          </div>
          <Button
            id="acp-resume-session-btn"
            data-testid="acp-resume-session-btn"
            type="button"
            variant="secondary"
            size="sm"
            disabled={
              busy ||
              prompting ||
              !(resumableCwd || workspacePath.trim()) ||
              (connected && status?.supportsLoadSession === false)
            }
            onClick={() => void handleResumeSession()}
          >
            {busy ? (
              <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            )}
            {t("antigravityAcp.resumeSession")}
          </Button>
        </div>
      )}

      {error && (
        <div
          role="alert"
          data-testid="acp-error-banner"
          className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="break-words">{error}</span>
        </div>
      )}

      {/* Draft-first handoff strip when `chapter.write` completed */}
      {hasRecentDraftWrite && (
        <div
          role="status"
          data-testid="acp-draft-handoff-strip"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-success/40 bg-success/10 px-3 py-2 text-xs"
        >
          <div className="space-y-0.5">
            <div className="font-medium text-success-foreground">
              {t("antigravityAcp.draftHandoff.title")}
            </div>
            <p className="text-[11px] text-muted-foreground">
              {recentDraftWriteSummary
                ? `${recentDraftWriteSummary} — ${t("antigravityAcp.draftHandoff.description")}`
                : t("antigravityAcp.draftHandoff.description")}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={!project?.path?.trim()}
              onClick={() => setDraftDrawerOpen(true)}
              data-testid="acp-handoff-open-drawer"
            >
              {t("antigravityAcp.draftHandoff.openInlineDrawer")}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={openMainControlDrafts}
              data-testid="acp-handoff-main-control-drafts"
            >
              {t("antigravityAcp.draftHandoff.openMainControlDrafts")}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={openReviewCenter}
              data-testid="acp-handoff-review-center"
            >
              {t("antigravityAcp.draftHandoff.openReviewCenter")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => dismissDraftWriteBanner(activeSlot)}
              data-testid="acp-handoff-dismiss"
              aria-label={t("antigravityAcp.draftHandoff.dismiss")}
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
        </div>
      )}

      {/* Pending informed-consent manual permission approval cards */}
      {pendingPermissions.length > 0 && (
        <div className="space-y-2" data-testid="acp-permission-list">
          {pendingPermissions.map((perm) => {
            const submittingChoice = submittingPermIds[perm.requestId]
            const isSubmitting = submittingChoice !== undefined
            const isCancelSubmitting = submittingChoice === "__cancel__"
            const rawInputPreview = extractPermissionRawInput(perm)
            const hasAllowAlwaysOption = perm.options.some(
              (opt) => opt.kind === "allow_always" || opt.optionId === "allow_always",
            )
            return (
              <div
                key={perm.requestId}
                role="alertdialog"
                aria-label={perm.title}
                data-testid={`acp-permission-${perm.requestId}`}
                className="space-y-2 rounded-lg border border-warning bg-warning/10 p-3 text-xs"
              >
                <div className="flex flex-wrap items-center gap-2 font-semibold">
                  <ShieldCheck className="h-4 w-4 text-warning-foreground" aria-hidden="true" />
                  <span>{t("antigravityAcp.permissionTitle")}</span>
                  {perm.toolKind && (
                    <span
                      data-testid={`acp-perm-kind-${perm.requestId}`}
                      className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-[11px] font-normal text-muted-foreground"
                    >
                      {t("antigravityAcp.permission.toolKind")}: {perm.toolKind}
                    </span>
                  )}
                </div>
                <div className="font-mono">{perm.title}</div>

                {perm.locations && perm.locations.length > 0 && (
                  <div
                    data-testid={`acp-perm-locations-${perm.requestId}`}
                    className="space-y-0.5 rounded border border-border/50 bg-background/60 p-2"
                  >
                    <div className="text-[11px] font-medium text-muted-foreground">
                      {t("antigravityAcp.permission.locations")}
                    </div>
                    <ul className="list-inside list-disc space-y-0.5 font-mono text-[11px]">
                      {perm.locations.map((loc, idx) => (
                        <li key={`${loc}-${idx}`} className="break-all">
                          {loc}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {rawInputPreview && (
                  <details
                    data-testid={`acp-perm-input-${perm.requestId}`}
                    className="rounded border border-border/50 bg-background/60 px-2 py-1"
                  >
                    <summary className="cursor-pointer select-none text-[11px] text-muted-foreground">
                      {t("antigravityAcp.permission.rawInput")}
                    </summary>
                    <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px]">
                      {rawInputPreview}
                    </pre>
                  </details>
                )}

                {hasAllowAlwaysOption && (
                  <p
                    data-testid={`acp-perm-always-warning-${perm.requestId}`}
                    className="text-[11px] text-warning-foreground"
                  >
                    {t("antigravityAcp.permission.allowAlwaysWarning")}
                  </p>
                )}

                <div className="flex flex-wrap gap-2">
                  {perm.options.map((opt) => {
                    const isReject = Boolean(opt.kind?.includes("reject"))
                    const isAllowAlways =
                      opt.kind === "allow_always" || opt.optionId === "allow_always"
                    const isOptionSubmitting = submittingChoice === opt.optionId
                    return (
                      <Button
                        key={opt.optionId}
                        type="button"
                        size="sm"
                        disabled={isSubmitting}
                        aria-busy={isOptionSubmitting}
                        variant={isReject || isAllowAlways ? "outline" : "default"}
                        className={
                          isAllowAlways
                            ? "border-destructive/60 text-destructive hover:bg-destructive/10"
                            : undefined
                        }
                        onClick={() => void handlePermissionDecision(perm.requestId, opt.optionId)}
                        data-testid={`acp-perm-opt-${perm.requestId}-${opt.optionId}`}
                      >
                        {isOptionSubmitting ? (
                          <>
                            <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
                            {t("antigravityAcp.permission.submitting")}
                          </>
                        ) : (
                          opt.name
                        )}
                      </Button>
                    )
                  })}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={isSubmitting}
                    aria-busy={isCancelSubmitting}
                    onClick={() => void handlePermissionDecision(perm.requestId, null)}
                    data-testid={`acp-perm-cancel-${perm.requestId}`}
                  >
                    {isCancelSubmitting ? (
                      <>
                        <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
                        {t("antigravityAcp.permission.submitting")}
                      </>
                    ) : (
                      t("antigravityAcp.permissionCancel")
                    )}
                  </Button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* Conversation transcript + optional inline Draft-first drawer */}
      <div className="flex min-h-0 flex-1 gap-3 overflow-hidden">
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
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
            <div className="flex h-full items-center justify-center text-center text-xs text-muted-foreground">
              {connected
                ? activeSessionId
                  ? t("antigravityAcp.emptyReady")
                  : t("antigravityAcp.emptyCreateSession")
                : t("antigravityAcp.emptyDisconnected")}
            </div>
          ) : (
            transcript.map((item) => {
              const isStreamingMessage = prompting && activeAssistantId === item.id
              const canSaveAsDraft =
                Boolean(project?.path) &&
                item.role === "assistant" &&
                item.text.trim().length > 0 &&
                !isStreamingMessage
              const snapshotCandidate = snapshotCandidateByItemId.get(item.id) ?? null
              const isSavingThisDraft = savingDraftMsgId === item.id
              const savedDraftChapter = savedDraftMsgMap[item.id]

              return (
                <div
                  key={item.id}
                  className={`rounded-md px-3 py-2 text-sm ${
                    item.role === "user"
                      ? "ml-8 bg-primary/10"
                      : item.role === "system"
                        ? "bg-muted/40 text-xs text-muted-foreground"
                        : "mr-8 border border-border/60 bg-card"
                  }`}
                >
                  {item.role === "assistant" && item.text && (
                    <div className="mb-1 flex flex-wrap justify-end gap-1">
                      {snapshotCandidate && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-6 px-2 text-[11px] text-primary"
                          onClick={() =>
                            openMessageSnapshotPreview(
                              snapshotCandidate.rawJson,
                              snapshotCandidate.chapterNumber,
                            )
                          }
                          data-testid={`acp-load-snapshot-msg-${item.id}`}
                        >
                          <Database className="mr-1 h-3 w-3" aria-hidden="true" />
                          {snapshotCandidate.chapterNumber !== null
                            ? t("antigravityAcp.loadSnapshotPreviewWithChapter", {
                                chapter: snapshotCandidate.chapterNumber,
                              })
                            : t("antigravityAcp.loadSnapshotPreview")}
                        </Button>
                      )}
                      {canSaveAsDraft && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={isSavingThisDraft}
                          aria-busy={isSavingThisDraft}
                          className="h-6 px-2 text-[11px] text-muted-foreground"
                          onClick={() => void handleSaveMessageAsDraft(item.id, item.text)}
                          data-testid={`acp-save-draft-msg-${item.id}`}
                        >
                          {isSavingThisDraft ? (
                            <>
                              <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
                              {t("antigravityAcp.savingAsDraft")}
                            </>
                          ) : savedDraftChapter ? (
                            <>
                              <Check className="mr-1 h-3 w-3 text-success-foreground" aria-hidden="true" />
                              {t("antigravityAcp.savedAsDraft", { chapter: savedDraftChapter })}
                            </>
                          ) : (
                            <>
                              <FilePlus2 className="mr-1 h-3 w-3" aria-hidden="true" />
                              {t("antigravityAcp.saveAsDraft")}
                            </>
                          )}
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-[11px] text-muted-foreground"
                        onClick={() => void handleCopyMessage(item.id, item.text)}
                        data-testid={`acp-copy-msg-${item.id}`}
                      >
                        {copiedMsgId === item.id ? (
                          <>
                            <Check className="mr-1 h-3 w-3" aria-hidden="true" />
                            {t("antigravityAcp.copiedMessage")}
                          </>
                        ) : (
                          <>
                            <Copy className="mr-1 h-3 w-3" aria-hidden="true" />
                            {t("antigravityAcp.copyMessage")}
                          </>
                        )}
                      </Button>
                    </div>
                  )}
                  {item.thought && (
                    <details className="mb-2 text-xs text-muted-foreground">
                      <summary className="cursor-pointer select-none">
                        {t("antigravityAcp.thoughtLabel")}
                      </summary>
                      <pre className="mt-1 whitespace-pre-wrap font-sans">{item.thought}</pre>
                    </details>
                  )}
                  {item.tools && item.tools.length > 0 && (
                    <div className="mb-2 flex flex-wrap gap-1.5">
                      {item.tools.map((tool) => (
                        <span
                          key={tool.id}
                          className="inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground"
                        >
                          <Wrench className="h-3 w-3" aria-hidden="true" />
                          {tool.title} · {tool.status}
                        </span>
                      ))}
                    </div>
                  )}
                  {item.role === "assistant" ? (
                    <SafeMarkdownProse content={item.text} />
                  ) : (
                    <div className="whitespace-pre-wrap break-words">{item.text}</div>
                  )}
                </div>
              )
            })
          )}
        </div>

        {showJumpToLatest && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={jumpToLatest}
            data-testid="acp-jump-latest-btn"
            className="absolute right-4 bottom-3 h-7 rounded-full px-2.5 text-xs shadow-sm"
          >
            <ArrowDown className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {t("antigravityAcp.jumpToLatest")}
          </Button>
        )}
        </div>
        <AntigravityAcpDraftDrawer
          open={draftDrawerOpen && Boolean(project?.path?.trim())}
          onClose={() => setDraftDrawerOpen(false)}
          projectPath={project?.path ?? ""}
          selectedFile={selectedFile}
          onOpenMainControlDrafts={openMainControlDrafts}
          onOpenGateRerun={openMainControlGateRerun}
          onOpenMemory={openMemoryCenter}
          onOpenExtractSettings={openNovelExtractSettings}
          onOpenSnapshotIngest={openManualSnapshotIngest}
          onAdopted={handleDraftAdopted}
        />
      </div>

      {/* Collapsible stderr diagnostics drawer */}
      <details
        data-testid="acp-stderr-drawer"
        className="rounded-md border border-border/60 bg-muted/15 px-3 py-1.5 text-xs"
      >
        <summary className="flex cursor-pointer select-none items-center justify-between gap-2 text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
            {t("antigravityAcp.stderr.drawerTitle", { count: stderrLogs.length })}
          </span>
        </summary>
        <div className="mt-2 space-y-1.5">
          <div className="flex justify-end">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[11px]"
              disabled={stderrLogs.length === 0}
              onClick={() => clearStderr()}
              data-testid="acp-stderr-clear-btn"
            >
              {t("antigravityAcp.stderr.clear")}
            </Button>
          </div>
          {stderrLogs.length === 0 ? (
            <p className="text-[11px] text-muted-foreground">{t("antigravityAcp.stderr.empty")}</p>
          ) : (
            <pre
              data-testid="acp-stderr-content"
              className="max-h-36 overflow-auto whitespace-pre-wrap break-all rounded bg-muted/60 p-2 font-mono text-[11px] text-muted-foreground"
            >
              {stderrLogs.join("\n")}
            </pre>
          )}
        </div>
      </details>

      {/* Writer quick actions & prompt composer */}
      <div className="space-y-2 border-t border-border/60 pt-2">
        <AntigravityAcpQuickActions
          chapterContext={chapterContext}
          disabled={!activeSessionId || prompting}
          onSelectPrompt={handleSelectQuickActionPrompt}
          pendingDraftCount={pendingDraftCount}
          activeProfile={
            isProfileLockedSlot ? displayedMcpProfile : (localMcpProfile ?? displayedMcpProfile)
          }
        />

        {selectedFile && fileContent && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={attachContext}
                onChange={(e) => setAttachContext(e.target.checked)}
                data-testid="acp-attach-context"
              />
              <span title={selectedFile}>
                {t("antigravityAcp.attachCurrentDoc", { file: selectedFileDisplayName })}
              </span>
            </label>
            {attachedSnippet?.truncated && (
              <span
                data-testid="acp-context-truncated-badge"
                className="rounded bg-warning/15 px-1.5 py-0.5 text-[11px] text-warning-foreground"
              >
                {t("antigravityAcp.contextTruncated", { limit: ACP_CONTEXT_MAX_CHARS })}
              </span>
            )}
          </div>
        )}

        <div className="flex items-end gap-2">
          <textarea
            ref={promptInputRef}
            value={composerText}
            onChange={(e) => setComposerText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault()
                void handleSend()
              }
            }}
            disabled={!activeSessionId || prompting}
            rows={2}
            placeholder={
              activeSessionId
                ? t("antigravityAcp.inputPlaceholder")
                : t("antigravityAcp.inputDisabledPlaceholder")
            }
            aria-label={t("antigravityAcp.inputLabel")}
            className="min-w-0 flex-1 resize-y rounded-md border border-border bg-background px-3 py-2 text-sm"
            data-testid="acp-prompt-input"
          />
          {prompting ? (
            <Button
              type="button"
              variant="destructive"
              onClick={() => void handleCancel()}
              data-testid="acp-cancel-btn"
            >
              <Square className="mr-1 h-4 w-4" aria-hidden="true" />
              {t("antigravityAcp.cancel")}
            </Button>
          ) : (
            <Button
              type="button"
              onClick={() => void handleSend()}
              disabled={!activeSessionId || !composerText.trim()}
              data-testid="acp-send-btn"
            >
              <Send className="mr-1 h-4 w-4" aria-hidden="true" />
              {t("antigravityAcp.send")}
            </Button>
          )}
        </div>
      </div>
      </div>
  )
}
