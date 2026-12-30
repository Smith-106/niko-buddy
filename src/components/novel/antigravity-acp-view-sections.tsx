// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { memo, type ComponentProps } from "react"
import { useTranslation } from "react-i18next"
import {
  BookOpen,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  Download,
  ExternalLink,
  FileText,
  FolderPlus,
  Globe,
  Image,
  Loader2,
  Package,
  Plug,
  PlugZap,
  RefreshCw,
  Sparkles,
  Trash2,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import type { McpToolProfile, WriterPluginProjectState, WriterPluginStatus } from "@/lib/antigravity-acp-client"
import { extractSnapshotJsonCandidate, type SnapshotJsonCandidate } from "./antigravity-acp-snapshot-helpers"
import type { AntigravityAcpOpsPanel } from "./antigravity-acp-ops-strips"
import type { AntigravityAcpTranscriptPane } from "./antigravity-acp-transcript-pane"
import type { DetectResult, LocalMcpStatus } from "./antigravity-acp-view-helpers"

type AcpTranslate = ReturnType<typeof useTranslation>["t"]
type AcpOpsProps = ComponentProps<typeof AntigravityAcpOpsPanel>
type AcpTranscriptProps = ComponentProps<typeof AntigravityAcpTranscriptPane>

const snapshotCandidateCache = new WeakMap<object, SnapshotJsonCandidate | null>()

export function collectSnapshotCandidates(
  projectPath: string | undefined,
  transcript: AcpTranscriptProps["transcript"] | undefined,
  prompting: boolean,
  activeAssistantId: string | null,
): Map<string, SnapshotJsonCandidate> {
  const map = new Map<string, SnapshotJsonCandidate>()
  if (!projectPath?.trim() || !transcript || transcript.length === 0) return map
  for (const item of transcript) {
    const isStreamingMessage = prompting && activeAssistantId === item.id
    if (item.role !== "assistant" || isStreamingMessage || item.text.trim().length === 0) {
      continue
    }
    let candidate = snapshotCandidateCache.get(item)
    if (candidate === undefined) {
      candidate = extractSnapshotJsonCandidate(item.text)
      snapshotCandidateCache.set(item, candidate)
    }
    if (candidate) {
      map.set(item.id, candidate)
    }
  }
  return map
}

export function resolveStopReasonBadge(
  lastStopReason: string | null,
  t: AcpTranslate,
): { label: string | null; highlighted: boolean } {
  const highlighted =
    lastStopReason === "max_tokens" ||
    lastStopReason === "refusal" ||
    lastStopReason === "cancelled"
  if (!lastStopReason) return { label: null, highlighted }
  if (
    lastStopReason === "end_turn" ||
    lastStopReason === "max_tokens" ||
    lastStopReason === "refusal" ||
    lastStopReason === "cancelled"
  ) {
    return { label: t(`antigravityAcp.stopReason.${lastStopReason}`), highlighted }
  }
  return { label: t("antigravityAcp.stopReason.label", { reason: lastStopReason }), highlighted }
}

export function computeAcpOpsStatusMeta(params: {
  activeSlot: AcpTranscriptProps["activeSlot"]
  mcpProfile: McpToolProfile
  localMcpProfile: McpToolProfile | null
  allowWriterFullLegacy?: boolean
  activeSessionId: string | null
  connected: boolean
  status: AcpTranscriptProps["status"]
  detect: DetectResult | null
  acpUnsupported: boolean
  pluginError: string | null
  mcpStatus: LocalMcpStatus | null
  parentCodeRepoWarning: string | null
  writerPluginStatus: WriterPluginStatus | null
  t: AcpTranslate
}) {
  const {
    activeSlot, mcpProfile, localMcpProfile, allowWriterFullLegacy = false, activeSessionId, connected, status,
    detect, acpUnsupported, pluginError, mcpStatus, parentCodeRepoWarning, writerPluginStatus, t,
  } = params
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
      : allowWriterFullLegacy && mcpProfile === "full-legacy"
        ? "full-legacy"
        : "writer-sub"
  const profileChangePending =
    !isProfileLockedSlot && connected && Boolean(activeSessionId) && Boolean(localMcpProfile) && displayedMcpProfile !== localMcpProfile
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

  return {
    effectiveParentRepoWarning,
    isReviewerSlot,
    isArchitectSlot,
    isProfileLockedSlot,
    displayedMcpProfile,
    profileChangePending,
    mcpStale,
    opsAttentionCount,
    capsuleStatusText,
  }
}

function isContextSidebarDisabled(projectHasPath: boolean, workspacePath: string): boolean {
  return !projectHasPath && !workspacePath.trim()
}

export const AntigravityAcpHeader = memo(function AntigravityAcpHeader({
  t,
  connected,
  isCalmDisconnected,
  status,
  lastStopReason,
  stopReasonLabel,
  stopReasonIsHighlighted,
  pendingDraftCount,
  draftDrawerOpen,
  contextSidebarOpen = false,
  transcriptExported = false,
  nativeHandoffCopied = false,
  projectHasPath,
  transcriptEmpty,
  prompting,
  detecting,
  busy,
  canConnect,
  workspacePath,
  onOpenMainControlDrafts,
  onToggleDraftDrawer,
  onToggleContextSidebar,
  onExportTranscript,
  onCopyNativeHandoff,
  onOpenExternalSettings,
  onClearTranscript,
  onRefresh,
  onDisconnect,
  onConnect,
  onConnectAndStart,
}: {
  t: AcpTranslate
  connected: boolean
  isCalmDisconnected: boolean
  status: AcpTranscriptProps["status"]
  lastStopReason: string | null
  stopReasonLabel: string | null
  stopReasonIsHighlighted: boolean
  pendingDraftCount: number | null
  draftDrawerOpen: boolean
  contextSidebarOpen?: boolean
  transcriptExported?: boolean
  nativeHandoffCopied?: boolean
  projectHasPath: boolean
  transcriptEmpty: boolean
  prompting: boolean
  detecting: boolean
  busy: boolean
  canConnect: boolean
  workspacePath: string
  onOpenMainControlDrafts: () => void
  onToggleDraftDrawer: () => void
  onToggleContextSidebar?: () => void
  onExportTranscript?: () => void
  onCopyNativeHandoff?: () => void
  onOpenExternalSettings: () => void
  onClearTranscript: () => void
  onRefresh: () => void
  onDisconnect: () => void
  onConnect: () => void
  onConnectAndStart: () => void
}) {
  const hideDraftDrawerToggle = isCalmDisconnected && !draftDrawerOpen && !(pendingDraftCount && pendingDraftCount > 0)
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/60 pb-3">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <Bot className="h-5 w-5 text-primary" aria-hidden="true" />
          <h1 className="text-lg font-semibold">{t("antigravityAcp.title")}</h1>
          {connected && (
            <span className="inline-flex items-center gap-1 rounded-full bg-success/15 px-2 py-0.5 text-xs text-success-foreground" data-testid="acp-connected-badge">
              <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
              {status?.agentName ?? "Antigravity ACP"}
              {status?.agentVersion ? ` v${status.agentVersion}` : ""}
            </span>
          )}
          {stopReasonLabel && (
            <span
              data-testid="acp-stop-reason-badge"
              className={`inline-flex items-center rounded-full px-2 py-0.5 text-[0.6875rem] font-medium ${stopReasonIsHighlighted ? "border border-warning/50 bg-warning/15 text-warning-foreground" : "bg-muted text-muted-foreground"}`}
            >
              {stopReasonLabel}
              {lastStopReason ? <span className="sr-only">{lastStopReason}</span> : null}
            </span>
          )}
        </div>
        <p className="mt-1 text-xs text-muted-foreground">{t("antigravityAcp.subtitle")}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {pendingDraftCount !== null && pendingDraftCount > 0 && (
          <Button type="button" variant="outline" size="sm" onClick={onOpenMainControlDrafts} data-testid="acp-pending-drafts-badge" className="border-warning/50 bg-warning/10 text-warning-foreground hover:bg-warning/20">
            <FileText className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {t("antigravityAcp.pendingDraftsBadge", { count: pendingDraftCount })}
          </Button>
        )}
        <Button
          type="button"
          variant={draftDrawerOpen ? "secondary" : "outline"}
          size="sm"
          disabled={!projectHasPath}
          aria-pressed={draftDrawerOpen}
          hidden={hideDraftDrawerToggle}
          className={hideDraftDrawerToggle ? "hidden" : undefined}
          onClick={onToggleDraftDrawer}
          data-testid="acp-toggle-draft-drawer-btn"
        >
          <FileText className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          {draftDrawerOpen ? t("antigravityAcp.draftDrawer.hideBtn") : pendingDraftCount !== null && pendingDraftCount > 0 ? t("antigravityAcp.draftDrawer.showBtnWithCount", { count: pendingDraftCount }) : t("antigravityAcp.draftDrawer.showBtn")}
        </Button>
        {onToggleContextSidebar && (
          <Button
            type="button"
            variant={contextSidebarOpen ? "secondary" : "outline"}
            size="sm"
            disabled={isContextSidebarDisabled(projectHasPath, workspacePath)}
            aria-pressed={contextSidebarOpen}
            hidden={isCalmDisconnected && !contextSidebarOpen}
            className={isCalmDisconnected && !contextSidebarOpen ? "hidden" : undefined}
            onClick={onToggleContextSidebar}
            data-testid="acp-toggle-context-sidebar-btn"
          >
            <BookOpen className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {t("antigravityAcp.contextSidebar.toggleBtn")}
          </Button>
        )}
        {onExportTranscript && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            hidden={isCalmDisconnected}
            className={isCalmDisconnected ? "hidden" : undefined}
            disabled={transcriptEmpty}
            onClick={onExportTranscript}
            data-testid="acp-export-transcript-btn"
          >
            {transcriptExported ? (
              <Check className="mr-1 h-3.5 w-3.5 text-success-foreground" aria-hidden="true" />
            ) : (
              <Download className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            )}
            {transcriptExported ? t("antigravityAcp.exportTranscriptCopied") : t("antigravityAcp.exportTranscript")}
          </Button>
        )}
        {onCopyNativeHandoff && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            hidden={isCalmDisconnected}
            className={isCalmDisconnected ? "hidden" : undefined}
            disabled={!workspacePath.trim()}
            onClick={onCopyNativeHandoff}
            data-testid="acp-copy-native-handoff-btn"
          >
            {nativeHandoffCopied ? (
              <Check className="mr-1 h-3.5 w-3.5 text-success-foreground" aria-hidden="true" />
            ) : (
              <ExternalLink className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            )}
            {nativeHandoffCopied ? t("antigravityAcp.nativeHandoffCopied") : t("antigravityAcp.nativeHandoffBtn")}
          </Button>
        )}
        <Button type="button" variant="outline" size="sm" onClick={onOpenExternalSettings} data-testid="acp-open-mcp-settings">
          {t("antigravityAcp.openMcpSettings")}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          hidden={isCalmDisconnected}
          className={isCalmDisconnected ? "hidden" : undefined}
          onClick={onClearTranscript}
          disabled={transcriptEmpty || prompting}
          data-testid="acp-clear-transcript-btn"
        >
          <Trash2 className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          {t("antigravityAcp.clearTranscript")}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={onRefresh} disabled={detecting || busy} data-testid="acp-refresh-btn">
          <RefreshCw className={`mr-1 h-3.5 w-3.5 ${detecting ? "animate-spin" : ""}`} aria-hidden="true" />
          {t("antigravityAcp.recheck")}
        </Button>
        {connected ? (
          <Button type="button" variant="destructive" size="sm" onClick={onDisconnect} disabled={busy} data-testid="acp-disconnect-btn">
            <Plug className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {t("antigravityAcp.disconnect")}
          </Button>
        ) : (
          <>
            <Button type="button" variant="outline" size="sm" onClick={onConnect} disabled={!canConnect} data-testid="acp-connect-btn">
              {busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <PlugZap className="mr-1 h-3.5 w-3.5" aria-hidden="true" />}
              {t("antigravityAcp.connect")}
            </Button>
            <Button type="button" size="sm" onClick={onConnectAndStart} disabled={!canConnect || prompting || !workspacePath.trim()} data-testid="acp-connect-and-start-btn">
              {busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <PlugZap className="mr-1 h-3.5 w-3.5" aria-hidden="true" />}
              {t("antigravityAcp.connectAndStart")}
            </Button>
          </>
        )}
      </div>
    </div>
  )
})

export const AntigravityAcpStatusCapsule = memo(function AntigravityAcpStatusCapsule({
  t,
  connected,
  opsAttentionCount,
  capsuleStatusText,
  mcpStale,
  busy,
  mcpBusy,
  pluginSyncBusy = false,
  projectHasPath = false,
  writerPluginProjectState,
  prompting,
  workspacePath,
  localMcpStaleReason,
  mcpRunning,
  opsExpanded,
  onStartMcpAndRebuild,
  onRebuildSession,
  onSyncProjectWriterPlugin,
  onToggleOpsExpanded,
}: {
  t: AcpTranslate
  connected: boolean
  opsAttentionCount: number
  capsuleStatusText: string
  mcpStale: boolean
  busy: boolean
  mcpBusy: boolean
  pluginSyncBusy?: boolean
  projectHasPath?: boolean
  writerPluginProjectState?: WriterPluginProjectState | null
  prompting: boolean
  workspacePath: string
  localMcpStaleReason?: string | null
  mcpRunning?: boolean
  opsExpanded: boolean
  onStartMcpAndRebuild: () => void
  onRebuildSession: () => void
  onSyncProjectWriterPlugin?: () => void
  onToggleOpsExpanded: () => void
}) {
  const showPluginQuickSync =
    projectHasPath &&
    Boolean(onSyncProjectWriterPlugin) &&
    writerPluginProjectState !== undefined &&
    writerPluginProjectState !== null &&
    writerPluginProjectState !== "synced"
  return (
    <div data-testid="acp-status-capsule" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span aria-hidden="true" className={`h-2 w-2 rounded-full ${opsAttentionCount > 0 ? "bg-warning" : connected ? "bg-success" : "bg-muted-foreground/50"}`} />
        <span className="font-medium text-foreground">{capsuleStatusText}</span>
        {opsAttentionCount > 0 && (
          <span data-testid="acp-ops-attention-badge" className="rounded-full bg-warning/20 px-2 py-0.5 text-[0.625rem] font-medium text-warning-foreground">
            {opsAttentionCount}
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {showPluginQuickSync && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 border-primary/40 px-2 text-[0.6875rem] text-primary"
            disabled={pluginSyncBusy || busy}
            onClick={onSyncProjectWriterPlugin}
            data-testid="acp-capsule-sync-plugin-btn"
          >
            {pluginSyncBusy && <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />}
            {t("antigravityAcp.statusCapsule.syncPluginBtn")}
          </Button>
        )}
        {mcpStale && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 border-warning/50 px-2 text-[0.6875rem] text-warning-foreground"
            disabled={busy || mcpBusy || prompting || !workspacePath.trim()}
            onClick={() => {
              if (localMcpStaleReason === "mcp_server_stopped" || !mcpRunning) onStartMcpAndRebuild()
              else onRebuildSession()
            }}
            data-testid="acp-capsule-quick-fix-btn"
          >
            {localMcpStaleReason === "mcp_server_stopped" || !mcpRunning
              ? t("antigravityAcp.mcpStrip.restartMcpAndRebuild")
              : t("antigravityAcp.mcpStrip.rebuildSession")}
          </Button>
        )}
        <Button type="button" variant="ghost" size="sm" className="h-6 gap-1 px-2 text-[0.6875rem]" aria-expanded={opsExpanded} aria-controls="acp-ops-panel" onClick={onToggleOpsExpanded} data-testid="acp-ops-details-toggle">
          <span>
            {opsExpanded
              ? t("antigravityAcp.statusCapsule.hideDetails")
              : opsAttentionCount > 0
                ? t("antigravityAcp.statusCapsule.showDetailsWithCount", { count: opsAttentionCount })
                : t("antigravityAcp.statusCapsule.showDetails")}
          </span>
          <ChevronDown className={`h-3.5 w-3.5 transition-transform ${opsExpanded ? "rotate-180" : ""}`} aria-hidden="true" />
        </Button>
      </div>
    </div>
  )
})

function AcpAllroundCapabilityPills({
  t,
  nativeMcpCount,
  nativePluginCount,
  availableCommandsCount,
  supportsImagePrompt,
  additionalDirsCount,
  onToggleOpsExpanded,
}: {
  t: AcpTranslate
  nativeMcpCount?: number
  nativePluginCount?: number
  availableCommandsCount?: number
  supportsImagePrompt?: boolean
  additionalDirsCount?: number
  onToggleOpsExpanded: () => void
}) {
  const mcpCount = nativeMcpCount ?? 0
  const pluginCount = nativePluginCount ?? 0
  const cmdCount = availableCommandsCount ?? 0
  const dirCount = additionalDirsCount ?? 0
  return (
    <>
      {(mcpCount > 0 || pluginCount > 0) && (
        <button
          type="button"
          onClick={onToggleOpsExpanded}
          data-testid="acp-cap-native-eco"
          className="inline-flex min-h-6 items-center gap-1 rounded-full border border-border/60 bg-background/70 px-2 py-0.5 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
        >
          <Package className="h-3 w-3 shrink-0 text-primary" aria-hidden="true" />
          <span>
            {t("antigravityAcp.capabilities.nativeEco", {
              mcp: mcpCount,
              plugins: pluginCount,
            })}
          </span>
        </button>
      )}
      {cmdCount > 0 && (
        <span
          data-testid="acp-cap-skills"
          className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-primary"
        >
          <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>
            {t("antigravityAcp.capabilities.skillsCount", { count: cmdCount })}
          </span>
        </span>
      )}
      {supportsImagePrompt === true && (
        <span
          data-testid="acp-cap-vision"
          className="inline-flex items-center gap-1 rounded-full border border-success/40 bg-success/10 px-2 py-0.5 text-success-foreground"
        >
          <Image className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{t("antigravityAcp.capabilities.visionReady")}</span>
        </span>
      )}
      {dirCount > 0 && (
        <button
          type="button"
          onClick={onToggleOpsExpanded}
          data-testid="acp-cap-extra-dirs"
          className="inline-flex min-h-6 items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-primary transition-colors hover:bg-primary/15"
        >
          <FolderPlus className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>
            {t("antigravityAcp.capabilities.extraDirs", { count: dirCount })}
          </span>
        </button>
      )}
    </>
  )
}

export const AcpCapabilitiesStrip = memo(function AcpCapabilitiesStrip({
  t,
  projectHasPath,
  enableHttpMcp,
  mcpRunning,
  externalSelectedCount,
  externalTotalCount,
  offlineMode,
  webSearchProviderLabel,
  nativeMcpCount,
  nativePluginCount,
  availableCommandsCount,
  supportsImagePrompt,
  additionalDirsCount,
  onToggleOpsExpanded,
  onOpenMcpSettings,
  onOpenWebSearchSettings,
}: {
  t: AcpTranslate
  projectHasPath: boolean
  enableHttpMcp: boolean
  mcpRunning?: boolean
  externalSelectedCount: number
  externalTotalCount: number
  offlineMode: boolean
  webSearchProviderLabel: string | null
  nativeMcpCount?: number
  nativePluginCount?: number
  availableCommandsCount?: number
  supportsImagePrompt?: boolean
  additionalDirsCount?: number
  onToggleOpsExpanded: () => void
  onOpenMcpSettings: () => void
  onOpenWebSearchSettings: () => void
}) {
  const kbReady = projectHasPath && enableHttpMcp
  const kbLabel = !projectHasPath
    ? t("antigravityAcp.capabilities.kbNoProject")
    : !enableHttpMcp
      ? t("antigravityAcp.capabilities.kbNeedsMcp")
      : t("antigravityAcp.capabilities.kbReady")

  const mcpLocalStatus = !enableHttpMcp
    ? t("antigravityAcp.capabilities.localMcpOff")
    : mcpRunning
      ? t("antigravityAcp.capabilities.localMcpRunning")
      : t("antigravityAcp.capabilities.localMcpAutoStart")
  const mcpLabel = t("antigravityAcp.capabilities.mcpSummary", {
    local: mcpLocalStatus,
    selected: externalSelectedCount,
    total: externalTotalCount,
  })

  const webReady = !offlineMode && enableHttpMcp && Boolean(webSearchProviderLabel)
  const webLabel = offlineMode
    ? t("antigravityAcp.capabilities.webOffline")
    : !enableHttpMcp
      ? t("antigravityAcp.capabilities.webNeedsMcp")
      : webSearchProviderLabel
        ? t("antigravityAcp.capabilities.webConfigured", { provider: webSearchProviderLabel })
        : t("antigravityAcp.capabilities.webUnconfigured")

  return (
    <div
      data-testid="acp-capabilities-strip"
      className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border/50 bg-muted/10 px-2.5 py-1.5 text-[0.6875rem]"
    >
      <span className="font-medium text-muted-foreground">
        {t("antigravityAcp.capabilities.title")}
      </span>
      <button
        type="button"
        onClick={onToggleOpsExpanded}
        data-testid="acp-cap-knowledge"
        className={`inline-flex min-h-6 items-center gap-1 rounded-full border px-2 py-0.5 transition-colors hover:bg-muted/60 ${
          kbReady
            ? "border-success/40 bg-success/10 text-success-foreground"
            : "border-border/60 bg-background/70 text-muted-foreground"
        }`}
      >
        <BookOpen className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>{kbLabel}</span>
      </button>
      <button
        type="button"
        onClick={onOpenMcpSettings}
        data-testid="acp-cap-mcp"
        className={`inline-flex min-h-6 items-center gap-1 rounded-full border px-2 py-0.5 transition-colors hover:bg-muted/60 ${
          enableHttpMcp
            ? "border-primary/35 bg-primary/10 text-primary"
            : "border-warning/40 bg-warning/10 text-warning-foreground"
        }`}
      >
        <PlugZap className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>{mcpLabel}</span>
      </button>
      <button
        type="button"
        onClick={onOpenWebSearchSettings}
        data-testid="acp-cap-web"
        className={`inline-flex min-h-6 items-center gap-1 rounded-full border px-2 py-0.5 transition-colors hover:bg-muted/60 ${
          webReady
            ? "border-success/40 bg-success/10 text-success-foreground"
            : offlineMode || !enableHttpMcp
              ? "border-warning/40 bg-warning/10 text-warning-foreground"
              : "border-border/60 bg-background/70 text-muted-foreground"
        }`}
      >
        <Globe className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>{webLabel}</span>
      </button>
      <AcpAllroundCapabilityPills
        t={t}
        nativeMcpCount={nativeMcpCount}
        nativePluginCount={nativePluginCount}
        availableCommandsCount={availableCommandsCount}
        supportsImagePrompt={supportsImagePrompt}
        additionalDirsCount={additionalDirsCount}
        onToggleOpsExpanded={onToggleOpsExpanded}
      />
    </div>
  )
})

export type { AcpOpsProps, AcpTranscriptProps }
