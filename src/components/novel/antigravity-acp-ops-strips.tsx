// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import type { Dispatch, SetStateAction } from "react"
import type { TFunction } from "i18next"
import {
  AlertTriangle,
  Database,
  Download,
  FolderOpen,
  Loader2,
  RefreshCw,
  SlidersHorizontal,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { isTauri } from "@/lib/platform"
import { MCP_TOOL_PROFILES, type AcpStatusSnapshot, type McpToolProfile, type WriterPluginGlobalResult, type WriterPluginStatus } from "@/lib/antigravity-acp-client"
import type { AntigravityMemoryModeInfo } from "@/lib/novel/memory"
import type { WikiState } from "@/stores/wiki-store"
import { resolveStaleReasonI18nKey, type DetectResult, type LocalMcpStatus } from "./antigravity-acp-view-helpers"

export interface AntigravityAcpOpsPanelProps {
  acpUnsupported: boolean
  busy: boolean
  connected: boolean
  detect: DetectResult | null
  displayedMcpProfile: McpToolProfile
  effectiveParentRepoWarning: string | null
  enableHttpMcp: boolean
  globalDisableCommand: string
  globalEnableCommand: string
  globalInstallResult: WriterPluginGlobalResult | null
  handleInstallGlobalWriterPlugin: () => Promise<void>
  handleMcpProfileChange: (nextProfile: McpToolProfile) => void
  handleNewSession: () => Promise<void>
  handlePickWorkspace: () => Promise<void>
  handleRebuildSessionWithMcp: () => Promise<void>
  handleStartLocalMcp: (scope: "project" | "read") => Promise<void>
  handleStartMcpAndRebuildSession: () => Promise<void>
  handleSyncProjectWriterPlugin: () => Promise<void>
  includeClaudeMd: boolean
  isArchitectSlot: boolean
  isProfileLockedSlot: boolean
  isReviewerSlot: boolean
  lastLocalMcpSkipReason: string | null
  localMcpProfile: McpToolProfile | null
  mcpBusy: boolean
  mcpProfile: McpToolProfile
  mcpStatus: LocalMcpStatus | null
  memoryModeInfo: AntigravityMemoryModeInfo
  openExternalControlSettings: () => void
  openManualSnapshotIngest: () => void
  openNovelExtractSettings: () => void
  opsExpanded: boolean
  pluginError: string | null
  pluginFeedback: string | null
  pluginGlobalBusy: boolean
  pluginSyncBusy: boolean
  profileChangePending: boolean
  project: WikiState["project"]
  prompting: boolean
  activeSessionId: string | null
  setEnableHttpMcp: Dispatch<SetStateAction<boolean>>
  setIncludeClaudeMd: Dispatch<SetStateAction<boolean>>
  setWorkspacePath: Dispatch<SetStateAction<string>>
  status: AcpStatusSnapshot | null
  t: TFunction
  workspacePath: string
  writerPluginStatus: WriterPluginStatus | null
}

export function AntigravityAcpOpsPanel(props: AntigravityAcpOpsPanelProps) {
  const {
    acpUnsupported,
    activeSessionId,
    busy,
    connected,
    detect,
    displayedMcpProfile,
    effectiveParentRepoWarning,
    enableHttpMcp,
    globalDisableCommand,
    globalEnableCommand,
    globalInstallResult,
    handleInstallGlobalWriterPlugin,
    handleMcpProfileChange,
    handleNewSession,
    handlePickWorkspace,
    handleRebuildSessionWithMcp,
    handleStartLocalMcp,
    handleStartMcpAndRebuildSession,
    handleSyncProjectWriterPlugin,
    includeClaudeMd,
    isArchitectSlot,
    isProfileLockedSlot,
    isReviewerSlot,
    lastLocalMcpSkipReason,
    localMcpProfile,
    mcpBusy,
    mcpProfile,
    mcpStatus,
    memoryModeInfo,
    openExternalControlSettings,
    openManualSnapshotIngest,
    openNovelExtractSettings,
    opsExpanded,
    pluginError,
    pluginFeedback,
    pluginGlobalBusy,
    pluginSyncBusy,
    profileChangePending,
    project,
    prompting,
    setEnableHttpMcp,
    setIncludeClaudeMd,
    setWorkspacePath,
    status,
    t,
    workspacePath,
    writerPluginStatus,
  } = props

  return (
      <div id="acp-ops-panel" role="region" aria-label={t("antigravityAcp.statusCapsule.showDetails")} data-testid="acp-ops-panel" hidden={!opsExpanded} className="space-y-3">
        {/* CLI detection & connection controls */}
        <div className="grid gap-3 rounded-lg border border-border/60 bg-muted/20 p-3 text-xs md:grid-cols-2">
        <div className="space-y-1">
          <div className="font-medium">{t("antigravityAcp.cliStatusLabel")}</div>
          {!isTauri() ? (
            <div className="text-muted-foreground">
              {t("settings.sections.llm.cliStatus.desktopOnly")}
            </div>
          ) : acpUnsupported ? (
            <div className="space-y-0.5">
              <div className="text-warning-foreground" data-testid="acp-cli-unsupported">
                {t("antigravityAcp.cliUnsupported", { version: detect?.version ?? "agy" })}
              </div>
              {detect?.path && (
                <div className="truncate font-mono text-muted-foreground">{detect.path}</div>
              )}
            </div>
          ) : detect?.installed ? (
            <div className="space-y-0.5">
              <div className="text-success-foreground" data-testid="acp-cli-ready">
                {t("antigravityAcp.cliInstalled", { version: detect.version ?? "agy" })}
              </div>
              {detect.path && (
                <div className="truncate font-mono text-muted-foreground">{detect.path}</div>
              )}
            </div>
          ) : (
            <div className="text-destructive" data-testid="acp-cli-missing">
              {detect?.error ?? t("antigravityAcp.cliMissing")}
            </div>
          )}
        </div>

        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="acp-workspace-input" className="font-medium">
              {t("antigravityAcp.workspaceLabel")}
            </label>
            <input
              id="acp-workspace-input"
              type="text"
              value={workspacePath}
              onChange={(e) => setWorkspacePath(e.target.value)}
              placeholder={t("antigravityAcp.workspacePlaceholder")}
              className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1 font-mono text-xs"
              data-testid="acp-workspace-input"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || prompting}
              onClick={() => void handlePickWorkspace()}
              data-testid="acp-workspace-pick-btn"
              title={t("antigravityAcp.browseWorkspace")}
            >
              <FolderOpen className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              {t("antigravityAcp.browseWorkspace")}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={!connected || busy || prompting || !workspacePath.trim()}
              onClick={() => void handleNewSession()}
              data-testid="acp-new-session-btn"
            >
              {t("antigravityAcp.newSession")}
            </Button>
          </div>
          <label className="flex items-center gap-2 text-muted-foreground">
            <input
              type="checkbox"
              checked={enableHttpMcp}
              disabled={connected}
              onChange={(e) => setEnableHttpMcp(e.target.checked)}
              data-testid="acp-enable-http-mcp"
            />
            <span>{t("antigravityAcp.attachMcpOption")}</span>
          </label>
        </div>
      </div>

      {/* Inline Local MCP Readiness Strip (never calls mcp_server_token, never requests full/auto) */}
      <div
        data-testid="acp-mcp-readiness-strip"
        className="space-y-2 rounded-lg border border-border/60 bg-muted/15 px-3 py-2 text-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{t("antigravityAcp.mcpStrip.title")}</span>
            <span role="status" aria-live="polite">
              {mcpStatus ? (
                mcpStatus.running ? (
                  <span
                    data-testid="acp-mcp-status-badge"
                    className="inline-flex items-center gap-1 rounded-full bg-success/15 px-2 py-0.5 text-[11px] text-success-foreground"
                  >
                    {t("antigravityAcp.mcpStrip.running", {
                      scope: mcpStatus.scope,
                      count: mcpStatus.tool_count,
                    })}
                  </span>
                ) : (
                  <span
                    data-testid="acp-mcp-status-badge"
                    className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"
                  >
                    {t("antigravityAcp.mcpStrip.stopped")}
                  </span>
                )
              ) : (
                <span
                  data-testid="acp-mcp-status-badge"
                  className="text-[11px] text-muted-foreground"
                >
                  {t("antigravityAcp.mcpStrip.unknown")}
                </span>
              )}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {(!mcpStatus || !mcpStatus.running || mcpStatus.scope !== "project") && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                disabled={!isTauri() || mcpBusy}
                onClick={() => void handleStartLocalMcp("project")}
                data-testid="acp-mcp-start-project-btn"
              >
                {mcpBusy ? (
                  <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
                ) : null}
                {mcpStatus?.running
                  ? t("antigravityAcp.mcpStrip.switchProject")
                  : t("antigravityAcp.mcpStrip.startProject")}
              </Button>
            )}
            {(!mcpStatus || !mcpStatus.running) && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                disabled={!isTauri() || mcpBusy}
                onClick={() => void handleStartLocalMcp("read")}
                data-testid="acp-mcp-start-read-btn"
              >
                {t("antigravityAcp.mcpStrip.startRead")}
              </Button>
            )}
          </div>
        </div>

        {/* Role / MCP tool profile selector */}
        <div className="flex flex-wrap items-center gap-2 border-t border-border/50 pt-1.5">
          <label htmlFor="acp-mcp-profile-select" className="font-medium text-muted-foreground">
            {t("antigravityAcp.profiles.label")}
          </label>
          <select
            id="acp-mcp-profile-select"
            value={displayedMcpProfile}
            disabled={busy || prompting || isProfileLockedSlot}
            aria-disabled={isProfileLockedSlot || undefined}
            onChange={(e) => handleMcpProfileChange(e.target.value as McpToolProfile)}
            data-testid="acp-mcp-profile-select"
            className="rounded border border-border bg-background px-2 py-0.5 text-xs disabled:opacity-60"
          >
            {MCP_TOOL_PROFILES.map((profile) => (
              <option key={profile} value={profile}>
                {t(`antigravityAcp.profiles.${profile}`)}
              </option>
            ))}
          </select>
          {isReviewerSlot && (
            <span
              data-testid="acp-reviewer-profile-locked-hint"
              className="text-[11px] font-medium text-warning-foreground"
            >
              {t("antigravityAcp.slots.reviewerLockedHint")}
            </span>
          )}
          {isArchitectSlot && (
            <span
              id="acp-architect-profile-locked-hint"
              data-testid="acp-architect-profile-locked-hint"
              className="text-[11px] font-medium text-warning-foreground"
            >
              {t("antigravityAcp.slots.architectLockedHint")}
            </span>
          )}
          {connected && activeSessionId && localMcpProfile && (
            <span
              data-testid="acp-active-profile-badge"
              className="inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary"
            >
              {t("antigravityAcp.profiles.activeBadge", { profile: localMcpProfile })}
            </span>
          )}
          {profileChangePending && localMcpProfile && (
            <span
              role="status"
              aria-live="polite"
              data-testid="acp-profile-pending-hint"
              className="text-[11px] text-warning-foreground"
            >
              {t("antigravityAcp.profiles.pendingHint", {
                selected: mcpProfile,
                active: localMcpProfile,
              })}
            </span>
          )}
        </div>

        {mcpStatus?.running && mcpStatus.scope !== "project" && (
          <p className="text-[11px] text-muted-foreground">
            {t("antigravityAcp.mcpStrip.scopeRestartNote")}
          </p>
        )}

        {connected && status?.localMcpStale && (
          <div
            role="status"
            aria-live="polite"
            data-testid="acp-mcp-stale-banner"
            className="flex flex-wrap items-center justify-between gap-2 rounded border border-warning/50 bg-warning/15 px-2.5 py-1.5 text-[11px] text-warning-foreground"
          >
            <div className="space-y-0.5">
              <div className="font-medium">{t("antigravityAcp.mcpStrip.staleTitle")}</div>
              <div data-testid="acp-mcp-stale-reason">
                {t(resolveStaleReasonI18nKey(status.localMcpStaleReason))}
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 px-2 text-[11px]"
              disabled={busy || mcpBusy || prompting || !workspacePath.trim()}
              onClick={() => {
                if (status.localMcpStaleReason === "mcp_server_stopped" || !mcpStatus?.running) {
                  void handleStartMcpAndRebuildSession()
                } else {
                  void handleRebuildSessionWithMcp()
                }
              }}
              data-testid="acp-mcp-stale-rebuild-btn"
            >
              {busy || mcpBusy ? (
                <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
              ) : null}
              {status.localMcpStaleReason === "mcp_server_stopped" || !mcpStatus?.running
                ? t("antigravityAcp.mcpStrip.restartMcpAndRebuild")
                : t("antigravityAcp.mcpStrip.rebuildSession")}
            </Button>
          </div>
        )}

        {(lastLocalMcpSkipReason === "agent_unsupported" ||
          (connected && status?.supportsHttpMcp === false)) && (
          <div
            role="status"
            aria-live="polite"
            data-testid="acp-mcp-agent-unsupported-banner"
            className="flex flex-wrap items-center justify-between gap-2 rounded border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[11px] text-warning-foreground"
          >
            <span>{t("antigravityAcp.mcpStrip.skipAgentUnsupported")}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={openExternalControlSettings}
              data-testid="acp-mcp-unsupported-settings-btn"
            >
              {t("antigravityAcp.openMcpSettings")}
            </Button>
          </div>
        )}

        {connected &&
          activeSessionId &&
          mcpStatus?.running &&
          status?.attachedLocalMcp !== true &&
          !status?.localMcpStale &&
          lastLocalMcpSkipReason !== "agent_unsupported" &&
          status?.supportsHttpMcp !== false && (
            <div
              role="status"
              aria-live="polite"
              data-testid="acp-mcp-unattached-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[11px] text-warning-foreground"
            >
              <span>
                {t("antigravityAcp.mcpStrip.unattachedRunning", { scope: mcpStatus.scope })}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 px-2 text-[11px]"
                disabled={busy || prompting || !workspacePath.trim()}
                onClick={() => void handleRebuildSessionWithMcp()}
                data-testid="acp-mcp-unattached-rebuild-btn"
              >
                {busy ? (
                  <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
                ) : null}
                {status?.httpMcpEnabled
                  ? t("antigravityAcp.mcpStrip.rebuildSession")
                  : t("antigravityAcp.mcpStrip.reconnectWithMcp")}
              </Button>
            </div>
          )}

        {((lastLocalMcpSkipReason === "mcp_server_not_running" && !mcpStatus?.running) ||
          (lastLocalMcpSkipReason === "http_mcp_disabled" && !mcpStatus?.running)) && (
          <div
            role="status"
            aria-live="polite"
            data-testid="acp-mcp-skip-warning"
            className="flex flex-wrap items-center justify-between gap-2 rounded border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[11px] text-warning-foreground"
          >
            <span>
              {lastLocalMcpSkipReason === "mcp_server_not_running"
                ? t("antigravityAcp.mcpStrip.skipNotRunning")
                : t("antigravityAcp.mcpStrip.skipHttpDisabled")}
            </span>
            {lastLocalMcpSkipReason === "mcp_server_not_running" ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 px-2 text-[11px]"
                disabled={!isTauri() || mcpBusy}
                onClick={() => void handleStartLocalMcp("project")}
                data-testid="acp-mcp-skip-start-btn"
              >
                {t("antigravityAcp.mcpStrip.startProject")}
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 px-2 text-[11px]"
                disabled={busy || prompting || !workspacePath.trim()}
                onClick={() => void handleRebuildSessionWithMcp()}
                data-testid="acp-mcp-skip-reconnect-btn"
              >
                {t("antigravityAcp.mcpStrip.reconnectWithMcp")}
              </Button>
            )}
          </div>
        )}
      </div>

      {/* Long-term memory ingest mode banner (pure synchronous, strictly role="status") */}
      <div
        role="status"
        aria-live="polite"
        data-testid="acp-memory-mode-banner"
        data-memory-mode={memoryModeInfo.mode}
        className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
          memoryModeInfo.mode === "pure_subscription"
            ? "border-warning/50 bg-warning/10"
            : "border-success/40 bg-success/10"
        }`}
      >
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="font-medium">{t("antigravityAcp.memoryMode.title")}</span>
            <span
              data-testid="acp-memory-mode-badge"
              className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${
                memoryModeInfo.mode === "pure_subscription"
                  ? "bg-warning/20 text-warning-foreground"
                  : "bg-success/20 text-success-foreground"
              }`}
            >
              {t(`antigravityAcp.memoryMode.modes.${memoryModeInfo.mode}`)}
            </span>
            {memoryModeInfo.extractModelLabel && (
              <span
                data-testid="acp-memory-mode-extract-model"
                className="rounded bg-background/70 px-1.5 py-0.5 font-mono text-[11px] text-foreground"
              >
                {t("antigravityAcp.memoryMode.extractModel", {
                  model: memoryModeInfo.extractModelLabel,
                })}
              </span>
            )}
            {memoryModeInfo.embeddingEnabled && (
              <span
                data-testid="acp-memory-mode-embedding-badge"
                className="rounded bg-background/70 px-1.5 py-0.5 text-[11px] text-success-foreground"
              >
                {t("antigravityAcp.memoryMode.embeddingOn")}
              </span>
            )}
          </div>
          <p className="text-[11px] text-muted-foreground">
            {memoryModeInfo.mode === "pure_subscription"
              ? t("antigravityAcp.memoryMode.pureSubscriptionSummary")
              : t("antigravityAcp.memoryMode.hybridSummary")}
            {memoryModeInfo.mode !== "pure_subscription" && !memoryModeInfo.autoIngestOnSave && (
              <span
                data-testid="acp-memory-mode-auto-ingest-off-note"
                className="ml-1 text-warning-foreground"
              >
                {t("antigravityAcp.memoryMode.autoIngestOffNote")}
              </span>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {memoryModeInfo.mode === "pure_subscription" && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={openNovelExtractSettings}
              data-testid="acp-configure-extract-model-btn"
            >
              <SlidersHorizontal className="mr-1 h-3 w-3" aria-hidden="true" />
              {t("antigravityAcp.memoryMode.configureExtractModelBtn")}
            </Button>
          )}
          <Button
            type="button"
            variant={memoryModeInfo.mode === "pure_subscription" ? "secondary" : "outline"}
            size="sm"
            className="h-7 px-2 text-xs"
            disabled={!project?.path?.trim()}
            title={
              !project?.path?.trim()
                ? t("antigravityAcp.memoryMode.openSnapshotIngestNoProject")
                : undefined
            }
            onClick={openManualSnapshotIngest}
            data-testid="acp-open-snapshot-ingest-btn"
          >
            <Database className="mr-1 h-3 w-3" aria-hidden="true" />
            {t("antigravityAcp.memoryMode.openSnapshotIngestBtn")}
          </Button>
        </div>
      </div>

      {/* Parent code repository warning banner (strictly role="status") */}
      {effectiveParentRepoWarning && (
        <div
          role="status"
          aria-live="polite"
          data-testid="acp-parent-repo-warning-banner"
          className="flex items-start gap-2 rounded-md border border-warning/50 bg-warning/15 px-3 py-2 text-xs text-warning-foreground"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div className="space-y-0.5">
            <div className="font-medium">{t("antigravityAcp.parentRepoWarning.title")}</div>
            <p className="break-words text-[11px]">{effectiveParentRepoWarning}</p>
          </div>
        </div>
      )}

      {/* Declarative Writer Plugin sync & disabled-by-default global install card */}
      <div
        data-testid="acp-writer-plugin-card"
        className="space-y-2 rounded-lg border border-border/60 bg-muted/15 px-3 py-2 text-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{t("antigravityAcp.writerPlugin.title")}</span>
            <span
              role="status"
              aria-live="polite"
              data-testid="acp-writer-plugin-state-badge"
              className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] ${
                writerPluginStatus?.projectState === "synced"
                  ? "bg-success/15 text-success-foreground"
                  : writerPluginStatus?.projectState === "needs_update"
                    ? "border border-warning/50 bg-warning/15 text-warning-foreground"
                    : "bg-muted text-muted-foreground"
              }`}
            >
              {writerPluginStatus
                ? t(`antigravityAcp.writerPlugin.state.${writerPluginStatus.projectState}`)
                : t("antigravityAcp.writerPlugin.state.unknown")}
            </span>
            {writerPluginStatus && (
              <span className="text-[11px] text-muted-foreground">
                {t("antigravityAcp.writerPlugin.meta", {
                  version: writerPluginStatus.pluginVersion,
                  skills: writerPluginStatus.skillCount,
                  agents: writerPluginStatus.agentCount,
                })}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={!isTauri() || !project?.path?.trim() || pluginSyncBusy}
              title={
                !project?.path?.trim()
                  ? t("antigravityAcp.writerPlugin.noProjectHint")
                  : undefined
              }
              onClick={() => void handleSyncProjectWriterPlugin()}
              data-testid="acp-writer-plugin-sync-btn"
            >
              {pluginSyncBusy ? (
                <>
                  <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
                  {t("antigravityAcp.writerPlugin.syncing")}
                </>
              ) : (
                <>
                  <RefreshCw className="mr-1 h-3 w-3" aria-hidden="true" />
                  {t("antigravityAcp.writerPlugin.syncBtn")}
                </>
              )}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={!isTauri() || pluginGlobalBusy}
              onClick={() => void handleInstallGlobalWriterPlugin()}
              data-testid="acp-writer-plugin-install-global-btn"
            >
              {pluginGlobalBusy ? (
                <>
                  <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
                  {t("antigravityAcp.writerPlugin.installingGlobal")}
                </>
              ) : (
                <>
                  <Download className="mr-1 h-3 w-3" aria-hidden="true" />
                  {t("antigravityAcp.writerPlugin.installGlobalBtn")}
                </>
              )}
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
          <label className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={includeClaudeMd}
              disabled={pluginSyncBusy || !project?.path?.trim()}
              onChange={(e) => setIncludeClaudeMd(e.target.checked)}
              data-testid="acp-writer-plugin-include-claude-md"
            />
            <span>{t("antigravityAcp.writerPlugin.includeClaudeMd")}</span>
          </label>
          {!project?.path?.trim() && (
            <span role="status" data-testid="acp-writer-plugin-no-project-hint">
              {t("antigravityAcp.writerPlugin.noProjectHint")}
            </span>
          )}
        </div>

        {(globalInstallResult || writerPluginStatus?.globalInstalled) && (
          <div
            data-testid="acp-writer-plugin-global-guidance"
            className="flex flex-wrap items-center gap-1.5 rounded border border-border/50 bg-background/60 px-2 py-1 text-[11px] text-muted-foreground"
          >
            <span>{t("antigravityAcp.writerPlugin.globalGuidance")}</span>
            <code className="rounded bg-muted px-1 py-0.5 font-mono text-foreground">
              {globalEnableCommand}
            </code>
            <code className="rounded bg-muted px-1 py-0.5 font-mono text-foreground">
              {globalDisableCommand}
            </code>
          </div>
        )}

        {pluginFeedback && (
          <div
            role="status"
            aria-live="polite"
            data-testid="acp-writer-plugin-feedback"
            className="rounded border border-success/40 bg-success/10 px-2 py-1 text-[11px] text-success-foreground"
          >
            {pluginFeedback}
          </div>
        )}

        {pluginError && (
          <div
            role="status"
            aria-live="polite"
            data-testid="acp-writer-plugin-error"
            className="rounded border border-warning/40 bg-warning/10 px-2 py-1 text-[11px] text-warning-foreground"
          >
            {pluginError}
          </div>
        )}
      </div>

      </div>
  )
}
