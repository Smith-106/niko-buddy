// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { memo, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import {
  AlertTriangle,
  Bot,
  Check,
  Copy,
  CornerDownLeft,
  Database,
  FilePlus2,
  FolderOpen,
  Loader2,
  PlugZap,
  RefreshCw,
  Send,
  SlidersHorizontal,
  Sparkles,
  Square,
  Terminal,
  X,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import type {
  AcpAuthMethod,
  AcpAvailableCommand,
  AcpConfigOption,
  AcpContextAttachMode,
  AcpPlanEntry,
  AcpRoleSlotId,
  AcpStatusSnapshot,
  AcpUsageStats,
  McpToolProfile,
} from "@/lib/antigravity-acp-client"
import type { AntigravityMemoryModeInfo } from "@/lib/novel/memory"
import {
  useAntigravityAcpStore,
  type AcpResumableSource,
  type AcpTranscriptItem,
} from "@/stores/antigravity-acp-store"
import { AntigravityAcpCommandsBar } from "./antigravity-acp-commands-bar"
export { AcpPermissionApprovalList } from "./antigravity-acp-permission-alert"
import { AntigravityAcpQuickActions, type InferredChapterContext } from "./antigravity-acp-quick-actions"
import type { SnapshotJsonCandidate } from "./antigravity-acp-snapshot-helpers"
import { SafeMarkdownProse } from "./safe-markdown-prose"
import { formatUsageSummary, type WorkspaceFileEntry } from "./antigravity-acp-context-helpers"
import { AcpBackgroundPermissionBanner, AcpLivePlanPanel } from "./antigravity-acp-plan-banner"
import {
  AcpSessionConfigBar,
  AcpToolCallChip,
  AcpUserAttachmentPills,
} from "./antigravity-acp-tool-chip"
import { AcpComposerAttachmentsBar } from "./antigravity-acp-composer-attachments"
import {
  AcpFileMentionPalette,
  AcpSlashCommandPalette,
  useAcpComposerAllround,
  type AcpPromptAttachmentsPayload,
} from "./antigravity-acp-composer-palettes"
import { ACP_CONTEXT_MAX_CHARS } from "./antigravity-acp-view-helpers"

interface AcpSessionHeaderBannersProps {
  activeSessionId: string | null
  activeSlot?: AcpRoleSlotId
  authMethods: AcpAuthMethod[]
  authRequired: boolean
  backgroundPermissionSlots?: Array<{ slot: AcpRoleSlotId; count: number }>
  busy: boolean
  configOptions: AcpConfigOption[]
  connected: boolean
  cumulativeUsage?: AcpUsageStats | null
  currentMode?: string | null
  error: string | null
  handleAuthenticate: (methodId: string) => Promise<void>
  handleConfigChange: (configId: string, value: string) => Promise<void>
  handleResumeSession: () => Promise<void>
  onDismissError?: () => void
  onDismissResumableSession?: () => void
  onFallbackContinueSession?: () => void
  onForkSession?: () => void
  onSetMode?: (modeId: string) => void
  onSwitchSlot?: (slot: AcpRoleSlotId) => void
  planEntries?: readonly AcpPlanEntry[]
  prompting: boolean
  resumableCwd: string | null
  resumableSessionId: string | null
  resumableSource?: AcpResumableSource | null
  status: AcpStatusSnapshot | null
  t: TFunction
  workspacePath: string
}

/** 渲染认证提示、模型/思考配置选择器、实时计划面板、后台槽位审批提醒、可恢复会话横幅与可关闭错误横幅。 */
export const AcpSessionHeaderBanners = memo(function AcpSessionHeaderBanners({
  activeSessionId,
  activeSlot,
  authMethods,
  authRequired,
  backgroundPermissionSlots,
  busy,
  configOptions,
  connected,
  cumulativeUsage,
  currentMode,
  error,
  handleAuthenticate,
  handleConfigChange,
  handleResumeSession,
  onDismissError,
  onDismissResumableSession,
  onFallbackContinueSession,
  onForkSession,
  onSetMode,
  onSwitchSlot,
  planEntries,
  prompting,
  resumableCwd,
  resumableSessionId,
  resumableSource,
  status,
  t,
  workspacePath,
}: AcpSessionHeaderBannersProps) {
  const usageLabel = formatUsageSummary(cumulativeUsage)
  return (
    <>
      <AcpBackgroundPermissionBanner
        backgroundPermissionSlots={backgroundPermissionSlots}
        busy={busy}
        onSwitchSlot={onSwitchSlot}
        t={t}
      />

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

      <AcpSessionConfigBar
        activeSessionId={activeSessionId}
        activeSlot={activeSlot}
        busy={busy}
        configOptions={configOptions}
        currentMode={currentMode}
        handleConfigChange={handleConfigChange}
        onForkSession={onForkSession}
        onSetMode={onSetMode}
        prompting={prompting}
        supportsForkSession={status?.supportsForkSession}
        t={t}
        usageLabel={usageLabel}
      />

      <AcpLivePlanPanel planEntries={planEntries} t={t} />

      {!activeSessionId && resumableSessionId && (
        <div
          role="status"
          aria-live="polite"
          data-testid="acp-resume-session-banner"
          data-resumable-source={resumableSource ?? "disconnect"}
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs"
        >
          <div className="space-y-0.5">
            <div className="font-medium">
              {t(
                resumableSource === "persisted"
                  ? "antigravityAcp.resumePersistedBannerTitle"
                  : "antigravityAcp.resumeBannerTitle",
                {
                  sessionId: resumableSessionId.slice(0, 8),
                },
              )}
            </div>
            <p className="text-[0.6875rem] text-muted-foreground">
              {connected && status?.supportsLoadSession === false
                ? t("antigravityAcp.resumeUnsupportedHint")
                : t(
                    resumableSource === "persisted"
                      ? "antigravityAcp.resumePersistedBannerHint"
                      : "antigravityAcp.resumeBannerHint",
                  )}
            </p>
          </div>
          <div className="flex items-center gap-1.5">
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
            {onFallbackContinueSession && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy || prompting || !(resumableCwd || workspacePath.trim())}
                onClick={onFallbackContinueSession}
                data-testid="acp-resume-fallback-btn"
              >
                {t("antigravityAcp.resumeFallbackContinueBtn")}
              </Button>
            )}
            {onDismissResumableSession && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 w-7 p-0 text-muted-foreground"
                disabled={busy || prompting}
                onClick={onDismissResumableSession}
                aria-label={t("antigravityAcp.dismissResumableSession")}
                data-testid="acp-resume-dismiss-btn"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            )}
          </div>
        </div>
      )}

      {error && (
        <div
          role="alert"
          data-testid="acp-error-banner"
          className="flex items-start justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive"
        >
          <div className="flex min-w-0 items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="break-words">{error}</span>
          </div>
          {onDismissError && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-5 w-5 shrink-0 p-0 text-destructive hover:bg-destructive/15"
              onClick={onDismissError}
              aria-label={t("antigravityAcp.dismissError")}
              data-testid="acp-error-dismiss-btn"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          )}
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
        <p className="text-[0.6875rem] text-muted-foreground">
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

interface AcpTranscriptMessageItemProps {
  copiedMsgId?: string | null
  isCopied?: boolean
  chapterOverrideNumber?: number | null
  handleCopyMessage: (msgId: string, text: string) => Promise<void>
  handleSaveMessageAsDraft: (
    msgId: string,
    text: string,
    customChapterNumber?: number | null,
  ) => Promise<void>
  hasProjectPath: boolean
  isStreamingMessage: boolean
  item: AcpTranscriptItem
  onRefillToComposer?: (text: string) => void
  openMessageSnapshotPreview: (rawJson: string, chapterNumber: number | null) => void
  savedDraftChapter: string | undefined
  savingDraftMsgId?: string | null
  isSavingDraft?: boolean
  snapshotCandidate: SnapshotJsonCandidate | null
  t: TFunction
}

/** 渲染单条 ACP 对话记录（含助手操作按钮、可展开工具调用详情、token 用量、思考过程与回填按钮）。 */
export const AcpTranscriptMessageItem = memo(function AcpTranscriptMessageItem({
  copiedMsgId,
  isCopied,
  chapterOverrideNumber = null,
  handleCopyMessage,
  handleSaveMessageAsDraft,
  hasProjectPath,
  isStreamingMessage,
  item,
  onRefillToComposer,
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
  const itemUsageLabel = formatUsageSummary(item.usage)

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
      {item.role === "user" && item.text && onRefillToComposer && (
        <div className="mb-1 flex justify-end">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-5 px-1.5 text-[0.625rem] text-muted-foreground"
            onClick={() => onRefillToComposer(item.text)}
            data-testid={`acp-refill-msg-${item.id}`}
          >
            <CornerDownLeft className="mr-1 h-2.5 w-2.5" aria-hidden="true" />
            {t("antigravityAcp.refillToComposer")}
          </Button>
        </div>
      )}
      {item.role === "assistant" && item.text && (
        <div className="mb-1 flex flex-wrap items-center justify-end gap-1">
          {itemUsageLabel && (
            <span
              data-testid={`acp-msg-usage-${item.id}`}
              className="mr-auto rounded bg-muted px-1.5 py-0.5 font-mono text-[0.625rem] text-muted-foreground"
            >
              {itemUsageLabel}
            </span>
          )}
          {snapshotCandidate && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[0.6875rem] text-primary"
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
              className="h-6 px-2 text-[0.6875rem] text-muted-foreground"
              onClick={() =>
                void (chapterOverrideNumber !== null
                  ? handleSaveMessageAsDraft(item.id, item.text, chapterOverrideNumber)
                  : handleSaveMessageAsDraft(item.id, item.text))
              }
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
                  {chapterOverrideNumber !== null
                    ? t("antigravityAcp.saveAsDraftWithChapter", {
                        chapter: chapterOverrideNumber,
                      })
                    : t("antigravityAcp.saveAsDraft")}
                </>
              )}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-[0.6875rem] text-muted-foreground"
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
      <AcpUserAttachmentPills itemId={item.id} role={item.role} attachments={item.attachments} />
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
            <AcpToolCallChip key={tool.id} tool={tool} t={t} />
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
  memoryModeInfo?: AntigravityMemoryModeInfo
  onConnectAndStart: () => void
  onOneClickEnableHybrid?: (modelKey: string) => void
  onOpenModelRoutes?: () => void
  onPickWorkspace?: () => void
  onResumeSession?: () => void
  onToggleOpsExpanded: () => void
  prompting: boolean
  recommendedHybridModelKey?: string | null
  resumableCwd?: string | null
  resumableSessionId?: string | null
  t: TFunction
  workspacePath: string
}

function AcpOnboardingMemoryStrip({
  memoryModeInfo,
  recommendedHybridModelKey,
  onOneClickEnableHybrid,
  onOpenModelRoutes,
  t,
}: {
  memoryModeInfo: AntigravityMemoryModeInfo
  recommendedHybridModelKey?: string | null
  onOneClickEnableHybrid?: (modelKey: string) => void
  onOpenModelRoutes?: () => void
  t: TFunction
}) {
  const { mode, extractModelLabel, canAutoExtract } = memoryModeInfo
  const isGoldenHybrid = mode === "golden_hybrid"
  const isPureSubscription = mode === "pure_subscription"
  const summaryText = isGoldenHybrid
    ? t("antigravityAcp.onboarding.memoryReadyHybrid", {
        model: extractModelLabel || t("antigravityAcp.memoryMode.modes.golden_hybrid"),
      })
    : mode === "full_api"
      ? t("antigravityAcp.onboarding.memoryReadyFullApi")
      : t("antigravityAcp.onboarding.memoryPureSubscription")

  const canOneClickUpgrade =
    (isPureSubscription || !canAutoExtract) && Boolean(recommendedHybridModelKey) && Boolean(onOneClickEnableHybrid)

  return (
    <div
      data-testid="acp-onboarding-memory-strip"
      data-memory-mode={mode}
      className={`flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-xs ${
        isGoldenHybrid
          ? "border-success/40 bg-success/10"
          : isPureSubscription
            ? "border-warning/40 bg-warning/10"
            : "border-border/70 bg-muted/20"
      }`}
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
          <Database className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span>{t(`antigravityAcp.memoryMode.modes.${mode}`)}</span>
        </div>
        <p className="text-[0.6875rem] leading-4 text-muted-foreground">{summaryText}</p>
      </div>
      {canOneClickUpgrade && recommendedHybridModelKey && onOneClickEnableHybrid ? (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="h-7 shrink-0 px-2.5 text-xs"
          data-testid="acp-onboarding-enable-hybrid-btn"
          onClick={() => onOneClickEnableHybrid(recommendedHybridModelKey)}
        >
          <Sparkles className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          {t("antigravityAcp.onboarding.enableHybridBtn", { model: recommendedHybridModelKey })}
        </Button>
      ) : isPureSubscription && onOpenModelRoutes ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 shrink-0 px-2.5 text-xs"
          data-testid="acp-onboarding-setup-hybrid-btn"
          onClick={onOpenModelRoutes}
        >
          {t("antigravityAcp.onboarding.setupHybridBtn")}
        </Button>
      ) : null}
    </div>
  )
}

/** 渲染未连接状态下的简洁渐进引导卡，聚焦主连接 CTA 与黄金混合零门槛就绪提示。 */
export const AcpDisconnectedOnboardingCard = memo(function AcpDisconnectedOnboardingCard({
  busy,
  canConnect,
  memoryModeInfo,
  onConnectAndStart,
  onOneClickEnableHybrid,
  onOpenModelRoutes,
  onPickWorkspace,
  onResumeSession,
  onToggleOpsExpanded,
  prompting,
  recommendedHybridModelKey,
  resumableCwd,
  resumableSessionId,
  t,
  workspacePath,
}: AcpDisconnectedOnboardingCardProps) {
  const hasWorkspace = Boolean(workspacePath.trim())
  const canResumePersisted = Boolean(resumableSessionId && onResumeSession && (resumableCwd || hasWorkspace))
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
      {memoryModeInfo ? (
        <AcpOnboardingMemoryStrip
          memoryModeInfo={memoryModeInfo}
          recommendedHybridModelKey={recommendedHybridModelKey}
          onOneClickEnableHybrid={onOneClickEnableHybrid}
          onOpenModelRoutes={onOpenModelRoutes}
          t={t}
        />
      ) : null}
      <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
        {canResumePersisted && resumableSessionId && onResumeSession && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={!canConnect || busy || prompting}
            onClick={onResumeSession}
            data-testid="acp-onboarding-resume-btn"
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
        {onPickWorkspace && (
          <Button
            type="button"
            variant={hasWorkspace ? "outline" : "secondary"}
            size="sm"
            disabled={busy || prompting}
            onClick={onPickWorkspace}
            data-testid="acp-onboarding-pick-workspace-btn"
          >
            <FolderOpen className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            {t("antigravityAcp.onboarding.pickWorkspaceBtn")}
          </Button>
        )}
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
            className="h-6 px-2 text-[0.6875rem]"
            disabled={stderrLogs.length === 0}
            onClick={() => clearStderr()}
            data-testid="acp-stderr-clear-btn"
          >
            {t("antigravityAcp.stderr.clear")}
          </Button>
        </div>
        {stderrLogs.length === 0 ? (
          <p className="text-[0.6875rem] text-muted-foreground">{t("antigravityAcp.stderr.empty")}</p>
        ) : (
          <pre
            data-testid="acp-stderr-content"
            className="max-h-36 overflow-auto whitespace-pre-wrap break-all rounded bg-muted/60 p-2 font-mono text-[0.6875rem] text-muted-foreground"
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
  attachContextMode?: AcpContextAttachMode
  attachedSnippet: { text: string; truncated: boolean } | null
  availableCommands?: readonly AcpAvailableCommand[]
  lastUsage?: AcpUsageStats | null
  cumulativeUsage?: AcpUsageStats | null
  contextWindowUsed?: number | null
  contextWindowSize?: number | null
  busy?: boolean
  chapterContext: InferredChapterContext
  chapterOverrideRaw?: string
  onChapterOverrideChange?: (raw: string) => void
  composerText?: string
  fileContent: string
  handleCancel: () => Promise<void>
  handleSelectQuickActionPrompt: (prompt: string) => void
  handleSend: (
    textOverride?: string,
    attachments?: AcpPromptAttachmentsPayload,
  ) => Promise<void>
  hidden?: boolean
  onAttachmentError?: (msg: string) => void
  pendingDraftCount: number | null
  promptInputRef: RefObject<HTMLTextAreaElement | null>
  prompting: boolean
  selectedFile: string | null
  selectedFileDisplayName: string
  setAttachContext: Dispatch<SetStateAction<boolean>>
  setAttachContextMode?: (mode: AcpContextAttachMode) => void
  setComposerText: (text: string) => void
  supportsImagePrompt?: boolean
  t: TFunction
  workspaceFiles?: readonly WorkspaceFileEntry[]
}

const EMPTY_COMMANDS: readonly AcpAvailableCommand[] = []
const EMPTY_WORKSPACE_FILES: readonly WorkspaceFileEntry[] = []

function AcpComposerAttachOptionsRow({
  hasSelectedDoc,
  hasDraftOption,
  resolvedAttachMode,
  selectedFile,
  selectedFileDisplayName,
  attachedSnippet,
  setAttachContext,
  setAttachContextMode,
  t,
}: {
  hasSelectedDoc: boolean
  hasDraftOption: boolean
  resolvedAttachMode: AcpContextAttachMode
  selectedFile: string | null
  selectedFileDisplayName: string
  attachedSnippet: { text: string; truncated: boolean } | null
  setAttachContext: Dispatch<SetStateAction<boolean>>
  setAttachContextMode?: (mode: AcpContextAttachMode) => void
  t: TFunction
}) {
  if (!hasSelectedDoc && !hasDraftOption) return null
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      {hasSelectedDoc && (
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={resolvedAttachMode === "selected_file"}
            onChange={(e) => {
              const checked = e.target.checked
              setAttachContext(checked)
              setAttachContextMode?.(checked ? "selected_file" : "none")
            }}
            data-testid="acp-attach-context"
          />
          <span title={selectedFile ?? undefined}>
            {t("antigravityAcp.attachCurrentDoc", { file: selectedFileDisplayName })}
          </span>
        </label>
      )}
      {hasDraftOption && setAttachContextMode && (
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={resolvedAttachMode === "latest_draft"}
            onChange={(e) => {
              const checked = e.target.checked
              setAttachContext(false)
              setAttachContextMode(checked ? "latest_draft" : "none")
            }}
            data-testid="acp-attach-latest-draft"
          />
          <span>{t("antigravityAcp.attachLatestDraft")}</span>
        </label>
      )}
      {attachedSnippet?.truncated && (
        <span
          data-testid="acp-context-truncated-badge"
          className="rounded bg-warning/15 px-1.5 py-0.5 text-[0.6875rem] text-warning-foreground"
        >
          {t("antigravityAcp.contextTruncated", { limit: ACP_CONTEXT_MAX_CHARS })}
        </span>
      )}
    </div>
  )
}

function AcpComposerOverlays({
  activeSessionId,
  allround,
  hasWorkspaceFiles,
  prompting,
  supportsImagePrompt,
  t,
}: {
  activeSessionId: string | null
  allround: ReturnType<typeof useAcpComposerAllround>
  hasWorkspaceFiles: boolean
  prompting: boolean
  supportsImagePrompt?: boolean
  t: TFunction
}) {
  if (!activeSessionId) return null
  return (
    <>
      <AcpComposerAttachmentsBar
        images={allround.pendingImages}
        files={allround.pendingFiles}
        supportsImagePrompt={supportsImagePrompt}
        hasWorkspaceFiles={hasWorkspaceFiles}
        disabled={prompting}
        onAddImageFiles={(files) => void allround.handleAddImageFiles(files)}
        onRemoveImage={allround.handleRemoveImage}
        onRemoveFile={allround.handleRemoveFile}
        onInsertMentionTrigger={allround.handleInsertMentionTrigger}
        t={t}
      />
      {allround.activeTrigger?.kind === "slash" && allround.matchedCommands.length > 0 && (
        <AcpSlashCommandPalette
          commands={allround.matchedCommands}
          selectedIndex={allround.safePaletteIndex}
          onSelect={allround.handleSelectSlashCommand}
          t={t}
        />
      )}
      {allround.activeTrigger?.kind === "mention" && allround.matchedFiles.length > 0 && (
        <AcpFileMentionPalette
          files={allround.matchedFiles}
          selectedIndex={allround.safePaletteIndex}
          onSelect={allround.handleSelectMentionFile}
          t={t}
        />
      )}
    </>
  )
}

/** 渲染写手快捷指令栏、多源上下文挂载开关（当前文档 / 最新草稿）与提示词输入框（下沉 composerText 订阅，打字零父级重渲染）。 */
export const AcpPromptComposer = memo(function AcpPromptComposer({
  activeProfile,
  activeSessionId,
  attachContext,
  attachContextMode,
  attachedSnippet,
  availableCommands,
  lastUsage,
  cumulativeUsage,
  contextWindowUsed,
  contextWindowSize,
  busy = false,
  chapterContext,
  chapterOverrideRaw,
  onChapterOverrideChange,
  composerText: composerTextProp,
  fileContent,
  handleCancel,
  handleSelectQuickActionPrompt,
  handleSend,
  hidden = false,
  onAttachmentError,
  pendingDraftCount,
  promptInputRef,
  prompting,
  selectedFile,
  selectedFileDisplayName,
  setAttachContext,
  setAttachContextMode,
  setComposerText,
  supportsImagePrompt,
  t,
  workspaceFiles,
}: AcpPromptComposerProps) {
  const subscribedComposerText = useAntigravityAcpStore((s) =>
    composerTextProp !== undefined ? "" : s.composerText,
  )
  const composerText = composerTextProp ?? subscribedComposerText
  const hasSelectedDoc = Boolean(selectedFile && fileContent)
  const hasDraftOption = Boolean(pendingDraftCount && pendingDraftCount > 0)
  const resolvedAttachMode: AcpContextAttachMode =
    attachContextMode ?? (attachContext ? "selected_file" : "none")
  const resolvedCommands = availableCommands ?? EMPTY_COMMANDS
  const resolvedWorkspaceFiles = workspaceFiles ?? EMPTY_WORKSPACE_FILES
  const allround = useAcpComposerAllround({
    activeSessionId,
    availableCommands: resolvedCommands,
    composerText,
    handleSend,
    onAttachmentError,
    promptInputRef,
    prompting,
    setComposerText,
    supportsImagePrompt,
    workspaceFiles: resolvedWorkspaceFiles,
  })
  return (
    <div
      hidden={hidden}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes("Files")) e.preventDefault()
      }}
      onDrop={allround.handleDrop}
      className={hidden ? "hidden" : "space-y-2 border-t border-border/60 pt-2"}
    >
      <AntigravityAcpCommandsBar
        activeSessionId={activeSessionId}
        availableCommands={resolvedCommands}
        lastUsage={lastUsage}
        cumulativeUsage={cumulativeUsage}
        contextWindowUsed={contextWindowUsed}
        contextWindowSize={contextWindowSize}
        disabled={!activeSessionId || prompting || busy}
        onCompact={() => void handleSend("/compact")}
        onSelectCommand={handleSelectQuickActionPrompt}
        t={t}
      />

      <AntigravityAcpQuickActions
        chapterContext={chapterContext}
        disabled={!activeSessionId || prompting}
        onSelectPrompt={handleSelectQuickActionPrompt}
        pendingDraftCount={pendingDraftCount}
        activeProfile={activeProfile}
        chapterOverrideRaw={chapterOverrideRaw}
        onChapterOverrideChange={onChapterOverrideChange}
      />

      <AcpComposerAttachOptionsRow
        hasSelectedDoc={hasSelectedDoc}
        hasDraftOption={hasDraftOption}
        resolvedAttachMode={resolvedAttachMode}
        selectedFile={selectedFile}
        selectedFileDisplayName={selectedFileDisplayName}
        attachedSnippet={attachedSnippet}
        setAttachContext={setAttachContext}
        setAttachContextMode={setAttachContextMode}
        t={t}
      />

      <AcpComposerOverlays
        activeSessionId={activeSessionId}
        allround={allround}
        hasWorkspaceFiles={resolvedWorkspaceFiles.length > 0}
        prompting={prompting}
        supportsImagePrompt={supportsImagePrompt}
        t={t}
      />

      <div className="flex items-end gap-2">
        <textarea
          ref={promptInputRef}
          value={composerText}
          onChange={(e) => {
            setComposerText(e.target.value)
            allround.setCaretPos(e.target.selectionStart ?? e.target.value.length)
          }}
          onClick={(e) => allround.setCaretPos(e.currentTarget.selectionStart ?? composerText.length)}
          onKeyUp={(e) => allround.setCaretPos(e.currentTarget.selectionStart ?? composerText.length)}
          onSelect={(e) => allround.setCaretPos(e.currentTarget.selectionStart ?? composerText.length)}
          onPaste={allround.handlePaste}
          onKeyDown={allround.handleKeyDown}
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
            onClick={allround.submitWithAttachments}
            disabled={!allround.canSend}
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
