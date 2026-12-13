// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { memo, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import {
  AlertTriangle,
  Bot,
  Check,
  Copy,
  Database,
  FilePlus2,
  Loader2,
  PlugZap,
  RefreshCw,
  Send,
  ShieldCheck,
  SlidersHorizontal,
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
import { useAntigravityAcpStore, type AcpTranscriptItem } from "@/stores/antigravity-acp-store"
import { AntigravityAcpQuickActions, type InferredChapterContext } from "./antigravity-acp-quick-actions"
import type { SnapshotJsonCandidate } from "./antigravity-acp-snapshot-helpers"
import { SafeMarkdownProse } from "./safe-markdown-prose"
import { ACP_CONTEXT_MAX_CHARS, extractPermissionRawInput } from "./antigravity-acp-view-helpers"

interface AcpSessionHeaderBannersProps {
  activeSessionId: string | null
  authMethods: AcpAuthMethod[]
  authRequired: boolean
  busy: boolean
  configOptions: AcpConfigOption[]
  connected: boolean
  error: string | null
  handleAuthenticate: (methodId: string) => Promise<void>
  handleConfigChange: (configId: string, value: string) => Promise<void>
  handleResumeSession: () => Promise<void>
  prompting: boolean
  resumableCwd: string | null
  resumableSessionId: string | null
  status: AcpStatusSnapshot | null
  t: TFunction
  workspacePath: string
}

/** 渲染认证提示、模型/思考配置选择器、可恢复会话横幅与错误横幅。 */
export const AcpSessionHeaderBanners = memo(function AcpSessionHeaderBanners({
  activeSessionId,
  authMethods,
  authRequired,
  busy,
  configOptions,
  connected,
  error,
  handleAuthenticate,
  handleConfigChange,
  handleResumeSession,
  prompting,
  resumableCwd,
  resumableSessionId,
  status,
  t,
  workspacePath,
}: AcpSessionHeaderBannersProps) {
  return (
    <>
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
    </>
  )
})

interface AcpDraftHandoffStripProps {
  activeSlot: AcpRoleSlotId
  dismissDraftWriteBanner: (slot?: AcpRoleSlotId) => void
  hasProjectPath: boolean
  openMainControlDrafts: () => void
  openReviewCenter: () => void
  recentDraftWriteSummary: string | null
  setDraftDrawerOpen: Dispatch<SetStateAction<boolean>>
  t: TFunction
}

/** 渲染 `chapter.write` 完成后的草稿交接条。 */
export const AcpDraftHandoffStrip = memo(function AcpDraftHandoffStrip({
  activeSlot,
  dismissDraftWriteBanner,
  hasProjectPath,
  openMainControlDrafts,
  openReviewCenter,
  recentDraftWriteSummary,
  setDraftDrawerOpen,
  t,
}: AcpDraftHandoffStripProps) {
  return (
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
          disabled={!hasProjectPath}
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
  )
})

interface AcpPermissionCardProps {
  handlePermissionDecision: (requestId: string, optionId: string | null) => Promise<void>
  perm: AcpPendingPermission
  submittingChoice: string | undefined
  t: TFunction
}

/** 渲染单条待人工知情确认的权限审批卡片。 */
const AcpPermissionCard = memo(function AcpPermissionCard({
  handlePermissionDecision,
  perm,
  submittingChoice,
  t,
}: AcpPermissionCardProps) {
  const isSubmitting = submittingChoice !== undefined
  const isCancelSubmitting = submittingChoice === "__cancel__"
  const rawInputPreview = extractPermissionRawInput(perm)
  const hasAllowAlwaysOption = perm.options.some(
    (opt) => opt.kind === "allow_always" || opt.optionId === "allow_always",
  )

  return (
    <div
      role="alertdialog"
      data-inline-alert="true"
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
          const isAllowAlways = opt.kind === "allow_always" || opt.optionId === "allow_always"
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
})

interface AcpPermissionApprovalListProps {
  handlePermissionDecision: (requestId: string, optionId: string | null) => Promise<void>
  pendingPermissions: AcpPendingPermission[]
  submittingPermIds: Record<string, string>
  t: TFunction
}

/** 渲染待审批权限卡片列表。 */
export const AcpPermissionApprovalList = memo(function AcpPermissionApprovalList({
  handlePermissionDecision,
  pendingPermissions,
  submittingPermIds,
  t,
}: AcpPermissionApprovalListProps) {
  return (
    <div className="space-y-2" data-testid="acp-permission-list">
      {pendingPermissions.map((perm) => (
        <AcpPermissionCard
          key={perm.requestId}
          perm={perm}
          submittingChoice={submittingPermIds[perm.requestId]}
          handlePermissionDecision={handlePermissionDecision}
          t={t}
        />
      ))}
    </div>
  )
})

interface AcpTranscriptMessageItemProps {
  copiedMsgId?: string | null
  isCopied?: boolean
  handleCopyMessage: (msgId: string, text: string) => Promise<void>
  handleSaveMessageAsDraft: (msgId: string, text: string) => Promise<void>
  hasProjectPath: boolean
  isStreamingMessage: boolean
  item: AcpTranscriptItem
  openMessageSnapshotPreview: (rawJson: string, chapterNumber: number | null) => void
  savedDraftChapter: string | undefined
  savingDraftMsgId?: string | null
  isSavingDraft?: boolean
  snapshotCandidate: SnapshotJsonCandidate | null
  t: TFunction
}

/** 渲染单条 ACP 对话记录（含助手操作按钮、思考过程与工具调用状态）。 */
export const AcpTranscriptMessageItem = memo(function AcpTranscriptMessageItem({
  copiedMsgId,
  isCopied,
  handleCopyMessage,
  handleSaveMessageAsDraft,
  hasProjectPath,
  isStreamingMessage,
  item,
  openMessageSnapshotPreview,
  savedDraftChapter,
  savingDraftMsgId,
  isSavingDraft,
  snapshotCandidate,
  t,
}: AcpTranscriptMessageItemProps) {
  const canSaveAsDraft =
    hasProjectPath &&
    item.role === "assistant" &&
    item.text.trim().length > 0 &&
    !isStreamingMessage
  const isSavingThisDraft = isSavingDraft ?? savingDraftMsgId === item.id
  const isCopiedThisMessage = isCopied ?? copiedMsgId === item.id

  return (
    <div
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
            {isCopiedThisMessage ? (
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

interface AcpDisconnectedOnboardingCardProps {
  busy: boolean
  canConnect: boolean
  onConnectAndStart: () => void
  onToggleOpsExpanded: () => void
  prompting: boolean
  t: TFunction
  workspacePath: string
}

/** 渲染未连接状态下的简洁渐进引导卡，聚焦主连接 CTA。 */
export const AcpDisconnectedOnboardingCard = memo(function AcpDisconnectedOnboardingCard({
  busy,
  canConnect,
  onConnectAndStart,
  onToggleOpsExpanded,
  prompting,
  t,
  workspacePath,
}: AcpDisconnectedOnboardingCardProps) {
  const hasWorkspace = Boolean(workspacePath.trim())
  return (
    <div
      data-testid="acp-onboarding-card"
      className="editorial-paper-sheet mx-auto my-auto flex w-full max-w-2xl flex-col items-center gap-5 p-6 text-center sm:p-8"
    >
      <div className="flex h-11 w-11 items-center justify-center rounded-full bg-secondary/85 text-primary">
        <Bot className="h-5 w-5" aria-hidden="true" />
      </div>
      <div className="space-y-1.5">
        <h2 className="text-base font-semibold tracking-tight text-foreground">{t("antigravityAcp.onboarding.title")}</h2>
        <p className="max-w-lg text-sm leading-relaxed text-muted-foreground">{t("antigravityAcp.onboarding.desc")}</p>
      </div>
      <div className="flex flex-wrap justify-center gap-2 text-xs text-muted-foreground">
        <span className="rounded-full bg-secondary/75 px-3 py-1">{t("antigravityAcp.onboarding.step1")}</span>
        <span className="rounded-full bg-secondary/75 px-3 py-1">{t("antigravityAcp.onboarding.step2")}</span>
        <span className="rounded-full bg-secondary/75 px-3 py-1">{t("antigravityAcp.onboarding.step3")}</span>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
        <Button
          type="button"
          size="sm"
          disabled={!canConnect || prompting || !hasWorkspace}
          onClick={onConnectAndStart}
          data-testid="acp-onboarding-connect-btn"
        >
          {busy ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <PlugZap className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />}
          {t("antigravityAcp.connectAndStart")}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onToggleOpsExpanded}>
          <SlidersHorizontal className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
          {t("antigravityAcp.statusCapsule.showDetails")}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        {hasWorkspace ? t("antigravityAcp.emptyDisconnected") : t("antigravityAcp.onboarding.workspaceHint")}
      </p>
    </div>
  )
})

interface AcpStderrDiagnosticsDrawerProps {
  clearStderr: () => void
  hidden?: boolean
  stderrLogs: string[]
  t: TFunction
}

/** 渲染可折叠的 stderr 诊断日志抽屉。 */
export const AcpStderrDiagnosticsDrawer = memo(function AcpStderrDiagnosticsDrawer({
  clearStderr,
  hidden = false,
  stderrLogs,
  t,
}: AcpStderrDiagnosticsDrawerProps) {
  return (
    <details
      data-testid="acp-stderr-drawer"
      hidden={hidden}
      className={hidden ? "hidden" : "rounded-md border border-border/60 bg-muted/15 px-3 py-1.5 text-xs"}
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
  )
})

interface AcpPromptComposerProps {
  activeProfile: McpToolProfile
  activeSessionId: string | null
  attachContext: boolean
  attachedSnippet: { text: string; truncated: boolean } | null
  chapterContext: InferredChapterContext
  composerText?: string
  fileContent: string
  handleCancel: () => Promise<void>
  handleSelectQuickActionPrompt: (prompt: string) => void
  handleSend: (textOverride?: string) => Promise<void>
  hidden?: boolean
  pendingDraftCount: number | null
  promptInputRef: RefObject<HTMLTextAreaElement | null>
  prompting: boolean
  selectedFile: string | null
  selectedFileDisplayName: string
  setAttachContext: Dispatch<SetStateAction<boolean>>
  setComposerText: (text: string) => void
  t: TFunction
}

/** 渲染写手快捷指令栏、当前文档挂载开关与提示词输入框（下沉 composerText 订阅，打字零父级重渲染）。 */
export const AcpPromptComposer = memo(function AcpPromptComposer({
  activeProfile,
  activeSessionId,
  attachContext,
  attachedSnippet,
  chapterContext,
  composerText: composerTextProp,
  fileContent,
  handleCancel,
  handleSelectQuickActionPrompt,
  handleSend,
  hidden = false,
  pendingDraftCount,
  promptInputRef,
  prompting,
  selectedFile,
  selectedFileDisplayName,
  setAttachContext,
  setComposerText,
  t,
}: AcpPromptComposerProps) {
  const subscribedComposerText = useAntigravityAcpStore((s) =>
    composerTextProp !== undefined ? "" : s.composerText,
  )
  const composerText = composerTextProp ?? subscribedComposerText
  return (
    <div hidden={hidden} className={hidden ? "hidden" : "space-y-2 border-t border-border/60 pt-2"}>
      <AntigravityAcpQuickActions
        chapterContext={chapterContext}
        disabled={!activeSessionId || prompting}
        onSelectPrompt={handleSelectQuickActionPrompt}
        pendingDraftCount={pendingDraftCount}
        activeProfile={activeProfile}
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
              void handleSend(composerText)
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
            onClick={() => void handleSend(composerText)}
            disabled={!activeSessionId || !composerText.trim()}
            data-testid="acp-send-btn"
          >
            <Send className="mr-1 h-4 w-4" aria-hidden="true" />
            {t("antigravityAcp.send")}
          </Button>
        )}
      </div>
    </div>
  )
})
