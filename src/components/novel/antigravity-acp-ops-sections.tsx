// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { useEffect, useState, type Dispatch, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import {
  Database,
  Download,
  FolderOpen,
  Loader2,
  RefreshCw,
  SlidersHorizontal,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import type { McpScope, McpSession } from "@/commands/mcp-server"
import { isTauri } from "@/lib/platform"
import {
  MCP_TOOL_PROFILES,
  type AcpExtraMcpServerSpec,
  type AcpStatusSnapshot,
  type McpToolProfile,
  type WriterPluginGlobalResult,
  type WriterPluginStatus,
} from "@/lib/antigravity-acp-client"
import type { AntigravityMemoryModeInfo } from "@/lib/novel/memory"
import { resolveStaleReasonI18nKey, type DetectResult, type LocalMcpStatus } from "./antigravity-acp-view-helpers"

interface AcpCliConnectionCardProps {
  acpUnsupported: boolean
  busy: boolean
  connected: boolean
  detect: DetectResult | null
  enableHttpMcp: boolean
  handleNewSession: () => Promise<void>
  handlePickWorkspace: () => Promise<void>
  prompting: boolean
  setEnableHttpMcp: Dispatch<SetStateAction<boolean>>
  setWorkspacePath: Dispatch<SetStateAction<string>>
  t: TFunction
  workspacePath: string
}

/** 渲染 CLI 检测状态与工作区 / 新建会话控制卡。 */
export function AcpCliConnectionCard({
  acpUnsupported,
  busy,
  connected,
  detect,
  enableHttpMcp,
  handleNewSession,
  handlePickWorkspace,
  prompting,
  setEnableHttpMcp,
  setWorkspacePath,
  t,
  workspacePath,
}: AcpCliConnectionCardProps) {
  return (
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
  )
}

interface AcpMcpStatusBannersProps {
  activeSessionId: string | null
  busy: boolean
  connected: boolean
  handleRebuildSessionWithMcp: () => Promise<void>
  handleStartLocalMcp: (scope: McpScope) => Promise<void>
  handleStartMcpAndRebuildSession: () => Promise<void>
  lastLocalMcpSkipReason: string | null
  mcpBusy: boolean
  mcpStatus: LocalMcpStatus | null
  openExternalControlSettings: () => void
  prompting: boolean
  status: AcpStatusSnapshot | null
  t: TFunction
  workspacePath: string
}

/** 渲染本地 MCP 跳过挂载告警横幅。 */
function AcpMcpSkipWarningBanner({
  busy,
  handleRebuildSessionWithMcp,
  handleStartLocalMcp,
  lastLocalMcpSkipReason,
  mcpBusy,
  prompting,
  t,
  workspacePath,
}: Pick<
  AcpMcpStatusBannersProps,
  | "busy"
  | "handleRebuildSessionWithMcp"
  | "handleStartLocalMcp"
  | "lastLocalMcpSkipReason"
  | "mcpBusy"
  | "prompting"
  | "t"
  | "workspacePath"
>) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="acp-mcp-skip-warning"
      className="flex flex-wrap items-center justify-between gap-2 rounded border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[0.6875rem] text-warning-foreground"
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
          className="h-6 px-2 text-[0.6875rem]"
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
          className="h-6 px-2 text-[0.6875rem]"
          disabled={busy || prompting || !workspacePath.trim()}
          onClick={() => void handleRebuildSessionWithMcp()}
          data-testid="acp-mcp-skip-reconnect-btn"
        >
          {t("antigravityAcp.mcpStrip.reconnectWithMcp")}
        </Button>
      )}
    </div>
  )
}

/** 渲染本地 MCP 过期、不支持、未挂载与跳过挂载告警横幅。 */
function AcpMcpStatusBanners(props: AcpMcpStatusBannersProps) {
  const { busy, connected, lastLocalMcpSkipReason, mcpBusy, mcpStatus, prompting, status, t, workspacePath } = props
  const showUnattached =
    connected &&
    props.activeSessionId &&
    mcpStatus?.running &&
    status?.attachedLocalMcp !== true &&
    !status?.localMcpStale &&
    lastLocalMcpSkipReason !== "agent_unsupported" &&
    status?.supportsHttpMcp !== false
  const showSkipWarning =
    (lastLocalMcpSkipReason === "mcp_server_not_running" && !mcpStatus?.running) ||
    (lastLocalMcpSkipReason === "http_mcp_disabled" && !mcpStatus?.running)

  return (
    <>
      {mcpStatus?.running && mcpStatus.scope !== "project" && (
        <p className="text-[0.6875rem] text-muted-foreground">
          {t("antigravityAcp.mcpStrip.scopeRestartNote")}
        </p>
      )}

      {connected && status?.localMcpStale && (
        <div
          role="status"
          aria-live="polite"
          data-testid="acp-mcp-stale-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded border border-warning/50 bg-warning/15 px-2.5 py-1.5 text-[0.6875rem] text-warning-foreground"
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
            className="h-6 px-2 text-[0.6875rem]"
            disabled={busy || mcpBusy || prompting || !workspacePath.trim()}
            onClick={() => {
              if (status.localMcpStaleReason === "mcp_server_stopped" || !mcpStatus?.running) {
                void props.handleStartMcpAndRebuildSession()
              } else {
                void props.handleRebuildSessionWithMcp()
              }
            }}
            data-testid="acp-mcp-stale-rebuild-btn"
          >
            {busy || mcpBusy ? <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" /> : null}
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
          className="flex flex-wrap items-center justify-between gap-2 rounded border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[0.6875rem] text-warning-foreground"
        >
          <span>{t("antigravityAcp.mcpStrip.skipAgentUnsupported")}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 px-2 text-[0.6875rem]"
            onClick={props.openExternalControlSettings}
            data-testid="acp-mcp-unsupported-settings-btn"
          >
            {t("antigravityAcp.openMcpSettings")}
          </Button>
        </div>
      )}

      {showUnattached && (
        <div
          role="status"
          aria-live="polite"
          data-testid="acp-mcp-unattached-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[0.6875rem] text-warning-foreground"
        >
          <span>{t("antigravityAcp.mcpStrip.unattachedRunning", { scope: mcpStatus.scope })}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 px-2 text-[0.6875rem]"
            disabled={busy || prompting || !workspacePath.trim()}
            onClick={() => void props.handleRebuildSessionWithMcp()}
            data-testid="acp-mcp-unattached-rebuild-btn"
          >
            {busy ? <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" /> : null}
            {status?.httpMcpEnabled
              ? t("antigravityAcp.mcpStrip.rebuildSession")
              : t("antigravityAcp.mcpStrip.reconnectWithMcp")}
          </Button>
        </div>
      )}

      {showSkipWarning && (
        <AcpMcpSkipWarningBanner
          busy={busy}
          handleRebuildSessionWithMcp={props.handleRebuildSessionWithMcp}
          handleStartLocalMcp={props.handleStartLocalMcp}
          lastLocalMcpSkipReason={lastLocalMcpSkipReason}
          mcpBusy={mcpBusy}
          prompting={prompting}
          t={t}
          workspacePath={workspacePath}
        />
      )}
    </>
  )
}

export interface AcpMcpReadinessStripProps extends AcpMcpStatusBannersProps {
  allowWriterFullLegacy: boolean
  displayedMcpProfile: McpToolProfile
  handleMcpProfileChange: (nextProfile: McpToolProfile) => void
  handleToggleMcpSessionFull?: (sessionId: string, grant: boolean) => Promise<void>
  isArchitectSlot: boolean
  isProfileLockedSlot: boolean
  isReviewerSlot: boolean
  localMcpProfile: McpToolProfile | null
  mcpProfile: McpToolProfile
  onAllowWriterFullLegacyChange: (allow: boolean) => void
  profileChangePending: boolean
}

const ACP_MCP_SCOPES: readonly McpScope[] = ["read", "settings", "project", "auto", "full"]

/** 渲染 ACP 内联 MCP 权限范围选择器与 full 显式确认对话条。 */
function AcpMcpScopeSelector({
  currentScope,
  running,
  mcpBusy,
  handleStartLocalMcp,
  t,
}: {
  currentScope: McpScope | null
  running: boolean
  mcpBusy: boolean
  handleStartLocalMcp: (scope: McpScope) => Promise<void>
  t: TFunction
}) {
  const [confirmingFullScope, setConfirmingFullScope] = useState(false)
  useEffect(() => {
    if (running && currentScope === "full") setConfirmingFullScope(false)
  }, [currentScope, running])
  const handleSelectScope = (nextScope: McpScope) => {
    if (nextScope === "full" && !(running && currentScope === "full")) {
      setConfirmingFullScope(true)
      return
    }
    setConfirmingFullScope(false)
    void handleStartLocalMcp(nextScope)
  }
  return (
    <div className="space-y-2 border-t border-border/50 pt-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-medium text-muted-foreground">{t("antigravityAcp.mcpStrip.scopeLabel")}</span>
        <div role="group" aria-label={t("antigravityAcp.mcpStrip.scopeGroupLabel")} className="flex flex-wrap items-center gap-1">
          {ACP_MCP_SCOPES.map((scope) => {
            const active = running && currentScope === scope
            const variant = active ? (scope === "full" ? "destructive" : "secondary") : "outline"
            return (
              <Button
                key={scope} type="button" variant={variant} size="sm" className="h-6 px-2 text-[0.6875rem]"
                disabled={!isTauri() || mcpBusy} aria-pressed={active}
                onClick={() => handleSelectScope(scope)} data-testid={`acp-mcp-scope-${scope}`}
              >
                {t(`antigravityAcp.mcpStrip.scopes.${scope}`)}
              </Button>
            )
          })}
        </div>
      </div>
      {confirmingFullScope && !(running && currentScope === "full") && (
        <div
          role="alertdialog" aria-label={t("antigravityAcp.mcpStrip.fullConfirmTitle")}
          data-testid="acp-mcp-full-confirm"
          className="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-2.5 text-[0.6875rem]"
        >
          <div className="font-medium text-destructive">{t("antigravityAcp.mcpStrip.fullConfirmTitle")}</div>
          <p className="text-muted-foreground">{t("antigravityAcp.mcpStrip.fullConfirmBody")}</p>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button" size="sm" variant="destructive" className="h-6 px-2 text-[0.6875rem]"
              disabled={!isTauri() || mcpBusy} data-testid="acp-mcp-full-confirm-accept"
              onClick={() => { setConfirmingFullScope(false); void handleStartLocalMcp("full") }}
            >
              {t("antigravityAcp.mcpStrip.fullConfirmAccept")}
            </Button>
            <Button
              type="button" size="sm" variant="outline" className="h-6 px-2 text-[0.6875rem]"
              disabled={mcpBusy} data-testid="acp-mcp-full-confirm-cancel"
              onClick={() => setConfirmingFullScope(false)}
            >
              {t("antigravityAcp.mcpStrip.fullConfirmCancel")}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

/** 渲染单会话临时 Full 正式提交授权控制条（与设置页 `mcp_session_grant_full` / `revoke` 对齐）。 */
function AcpMcpSessionFullGrantRow({
  sessions,
  mcpBusy,
  handleToggleMcpSessionFull,
  t,
}: {
  sessions: readonly McpSession[]
  mcpBusy: boolean
  handleToggleMcpSessionFull: (sessionId: string, grant: boolean) => Promise<void>
  t: TFunction
}) {
  const [confirmingSessionId, setConfirmingSessionId] = useState<string | null>(null)
  useEffect(() => {
    if (!confirmingSessionId) return
    const target = sessions.find((s) => s.id === confirmingSessionId)
    if (!target || target.full_granted) setConfirmingSessionId(null)
  }, [confirmingSessionId, sessions])
  const confirmingSession = confirmingSessionId ? sessions.find((s) => s.id === confirmingSessionId) ?? null : null
  return (
    <div data-testid="acp-mcp-session-grants" className="space-y-1.5 border-t border-border/50 pt-1.5 text-[0.6875rem]">
      <div className="font-medium text-muted-foreground">{t("antigravityAcp.mcpStrip.sessionFullTitle")}</div>
      {sessions.length === 0 ? (
        <p data-testid="acp-mcp-session-grants-empty" className="text-muted-foreground">
          {t("antigravityAcp.mcpStrip.sessionFullEmpty")}
        </p>
      ) : (
        <ul className="space-y-1">
          {sessions.map((session) => (
            <li
              key={session.id} data-testid={`acp-mcp-session-row-${session.id}`}
              className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/50 bg-background/60 px-2 py-1"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <code className="font-mono text-[0.6875rem]">{session.id.slice(0, 8)}</code>
                {session.client_name && (
                  <span className="rounded bg-muted px-1 py-0.5 font-mono text-[0.625rem]">{session.client_name}</span>
                )}
                <span className="text-muted-foreground">
                  {session.profile?.trim() || "writer-sub"} · {session.scope}
                </span>
                {session.full_granted && (
                  <span
                    data-testid={`acp-mcp-session-full-badge-${session.id}`}
                    className="rounded bg-warning/15 px-1.5 py-0.5 text-[0.625rem] font-medium text-warning-foreground"
                  >
                    {t("antigravityAcp.mcpStrip.sessionFullGrantedBadge")}
                  </span>
                )}
              </div>
              <Button
                type="button" size="sm" variant={session.full_granted ? "outline" : "secondary"}
                className="h-6 px-2 text-[0.6875rem]" disabled={!isTauri() || mcpBusy} aria-pressed={session.full_granted}
                data-testid={`acp-mcp-session-full-toggle-${session.id}`}
                onClick={() => {
                  if (session.full_granted) {
                    setConfirmingSessionId(null)
                    void handleToggleMcpSessionFull(session.id, false)
                  } else {
                    setConfirmingSessionId(session.id)
                  }
                }}
              >
                {session.full_granted ? t("antigravityAcp.mcpStrip.sessionFullRevoke") : t("antigravityAcp.mcpStrip.sessionFullGrant")}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {confirmingSession && (
        <div
          role="alertdialog"
          aria-label={t("antigravityAcp.mcpStrip.sessionFullConfirmTitle", { sessionId: confirmingSession.id.slice(0, 8) })}
          data-testid="acp-mcp-session-full-confirm"
          className="space-y-1.5 rounded-md border border-destructive/40 bg-destructive/5 p-2"
        >
          <div className="font-medium text-destructive">
            {t("antigravityAcp.mcpStrip.sessionFullConfirmTitle", { sessionId: confirmingSession.id.slice(0, 8) })}
          </div>
          <p className="text-muted-foreground">{t("antigravityAcp.mcpStrip.sessionFullConfirmBody")}</p>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button" size="sm" variant="destructive" className="h-6 px-2 text-[0.6875rem]"
              disabled={!isTauri() || mcpBusy} data-testid="acp-mcp-session-full-confirm-accept"
              onClick={() => { const id = confirmingSession.id; setConfirmingSessionId(null); void handleToggleMcpSessionFull(id, true) }}
            >
              {t("antigravityAcp.mcpStrip.sessionFullConfirmAccept")}
            </Button>
            <Button
              type="button" size="sm" variant="outline" className="h-6 px-2 text-[0.6875rem]"
              disabled={mcpBusy} data-testid="acp-mcp-session-full-confirm-cancel"
              onClick={() => setConfirmingSessionId(null)}
            >
              {t("antigravityAcp.mcpStrip.fullConfirmCancel")}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

/** 渲染角色 MCP 工具配置选择器与锁定提示。 */
function AcpMcpProfileSelector(props: Pick<
  AcpMcpReadinessStripProps,
  | "activeSessionId"
  | "allowWriterFullLegacy"
  | "busy"
  | "connected"
  | "displayedMcpProfile"
  | "handleMcpProfileChange"
  | "isArchitectSlot"
  | "isProfileLockedSlot"
  | "isReviewerSlot"
  | "localMcpProfile"
  | "mcpProfile"
  | "onAllowWriterFullLegacyChange"
  | "profileChangePending"
  | "prompting"
  | "t"
>) {
  const { t } = props
  const isWriterSlot = !props.isReviewerSlot && !props.isArchitectSlot
  const isSelectLocked = props.isProfileLockedSlot || (isWriterSlot && !props.allowWriterFullLegacy)
  const selectableProfiles = MCP_TOOL_PROFILES.filter((profile) => {
    if (props.isReviewerSlot) return profile === "reviewer"
    if (props.isArchitectSlot) return profile === "architect"
    return profile === "writer-sub" || (props.allowWriterFullLegacy && profile === "full-legacy")
  })
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border/50 pt-1.5">
      <label htmlFor="acp-mcp-profile-select" className="font-medium text-muted-foreground">
        {t("antigravityAcp.profiles.label")}
      </label>
      <select
        id="acp-mcp-profile-select"
        value={props.displayedMcpProfile}
        disabled={props.busy || props.prompting || isSelectLocked}
        aria-disabled={isSelectLocked || undefined}
        onChange={(e) => props.handleMcpProfileChange(e.target.value as McpToolProfile)}
        data-testid="acp-mcp-profile-select"
        className="rounded border border-border bg-background px-2 py-0.5 text-xs disabled:opacity-60"
      >
        {selectableProfiles.map((profile) => (
          <option key={profile} value={profile}>
            {t(`antigravityAcp.profiles.${profile}`)}
          </option>
        ))}
      </select>
      {props.isReviewerSlot && (
        <span data-testid="acp-reviewer-profile-locked-hint" className="text-[0.6875rem] font-medium text-warning-foreground">
          {t("antigravityAcp.slots.reviewerLockedHint")}
        </span>
      )}
      {props.isArchitectSlot && (
        <span id="acp-architect-profile-locked-hint" data-testid="acp-architect-profile-locked-hint" className="text-[0.6875rem] font-medium text-warning-foreground">
          {t("antigravityAcp.slots.architectLockedHint")}
        </span>
      )}
      {isWriterSlot && !props.allowWriterFullLegacy && (
        <span data-testid="acp-writer-profile-locked-hint" className="text-[0.6875rem] font-medium text-muted-foreground">
          {t("antigravityAcp.profiles.writerLockedHint")}
        </span>
      )}
      {isWriterSlot && (
        <label
          htmlFor="acp-writer-allow-full-legacy"
          className="inline-flex min-h-6 cursor-pointer items-center gap-1.5 text-[0.6875rem] text-muted-foreground"
        >
          <input
            id="acp-writer-allow-full-legacy"
            type="checkbox"
            checked={props.allowWriterFullLegacy}
            disabled={props.busy || props.prompting}
            onChange={(e) => props.onAllowWriterFullLegacyChange(e.target.checked)}
            data-testid="acp-writer-allow-full-legacy"
            className="h-4 w-4 shrink-0 rounded border border-border accent-primary disabled:opacity-60"
          />
          <span>{t("antigravityAcp.profiles.writerAllowFullLegacyLabel")}</span>
        </label>
      )}
      {isWriterSlot && props.allowWriterFullLegacy && (
        <span role="note" data-testid="acp-writer-full-legacy-warning" className="text-[0.6875rem] font-medium text-warning-foreground">
          {t("antigravityAcp.profiles.writerAllowFullLegacyWarning")}
        </span>
      )}
      {props.connected && props.activeSessionId && props.localMcpProfile && (
        <span data-testid="acp-active-profile-badge" className="inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 text-[0.6875rem] font-medium text-primary">
          {t("antigravityAcp.profiles.activeBadge", {
            profile: t(`antigravityAcp.profiles.short.${props.localMcpProfile}`),
          })}
          <span className="sr-only">{props.localMcpProfile}</span>
        </span>
      )}
      {props.profileChangePending && props.localMcpProfile && (
        <span role="status" aria-live="polite" data-testid="acp-profile-pending-hint" className="text-[0.6875rem] text-warning-foreground">
          {t("antigravityAcp.profiles.pendingHint", {
            selected: t(`antigravityAcp.profiles.short.${props.displayedMcpProfile}`),
            active: t(`antigravityAcp.profiles.short.${props.localMcpProfile}`),
          })}
        </span>
      )}
    </div>
  )
}

/** 渲染内联本地 MCP 就绪状态条与角色工具配置选择器。 */
export function AcpMcpReadinessStrip(props: AcpMcpReadinessStripProps) {
  const { mcpStatus, mcpBusy, t } = props
  return (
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
                <span data-testid="acp-mcp-status-badge" className="inline-flex items-center gap-1 rounded-full bg-success/15 px-2 py-0.5 text-[0.6875rem] text-success-foreground">
                  {t("antigravityAcp.mcpStrip.running", { scope: mcpStatus.scope, count: mcpStatus.tool_count })}
                </span>
              ) : (
                <span data-testid="acp-mcp-status-badge" className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[0.6875rem] text-muted-foreground">
                  {t("antigravityAcp.mcpStrip.stopped")}
                </span>
              )
            ) : (
              <span data-testid="acp-mcp-status-badge" className="text-[0.6875rem] text-muted-foreground">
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
              onClick={() => void props.handleStartLocalMcp("project")}
              data-testid="acp-mcp-start-project-btn"
            >
              {mcpBusy ? <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" /> : null}
              {mcpStatus?.running ? t("antigravityAcp.mcpStrip.switchProject") : t("antigravityAcp.mcpStrip.startProject")}
            </Button>
          )}
          {(!mcpStatus || !mcpStatus.running) && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={!isTauri() || mcpBusy}
              onClick={() => void props.handleStartLocalMcp("read")}
              data-testid="acp-mcp-start-read-btn"
            >
              {t("antigravityAcp.mcpStrip.startRead")}
            </Button>
          )}
        </div>
      </div>

      <AcpMcpScopeSelector
        currentScope={mcpStatus?.scope ?? null}
        running={Boolean(mcpStatus?.running)}
        mcpBusy={mcpBusy}
        handleStartLocalMcp={props.handleStartLocalMcp}
        t={t}
      />

      {mcpStatus?.running && props.handleToggleMcpSessionFull && (
        <AcpMcpSessionFullGrantRow
          sessions={mcpStatus.sessions ?? []}
          mcpBusy={mcpBusy}
          handleToggleMcpSessionFull={props.handleToggleMcpSessionFull}
          t={t}
        />
      )}

      <AcpMcpProfileSelector
        activeSessionId={props.activeSessionId}
        allowWriterFullLegacy={props.allowWriterFullLegacy}
        busy={props.busy}
        connected={props.connected}
        displayedMcpProfile={props.displayedMcpProfile}
        handleMcpProfileChange={props.handleMcpProfileChange}
        isArchitectSlot={props.isArchitectSlot}
        isProfileLockedSlot={props.isProfileLockedSlot}
        isReviewerSlot={props.isReviewerSlot}
        localMcpProfile={props.localMcpProfile}
        mcpProfile={props.mcpProfile}
        onAllowWriterFullLegacyChange={props.onAllowWriterFullLegacyChange}
        profileChangePending={props.profileChangePending}
        prompting={props.prompting}
        t={t}
      />

      <AcpMcpStatusBanners
        activeSessionId={props.activeSessionId}
        busy={props.busy}
        connected={props.connected}
        handleRebuildSessionWithMcp={props.handleRebuildSessionWithMcp}
        handleStartLocalMcp={props.handleStartLocalMcp}
        handleStartMcpAndRebuildSession={props.handleStartMcpAndRebuildSession}
        lastLocalMcpSkipReason={props.lastLocalMcpSkipReason}
        mcpBusy={mcpBusy}
        mcpStatus={mcpStatus}
        openExternalControlSettings={props.openExternalControlSettings}
        prompting={props.prompting}
        status={props.status}
        t={t}
        workspacePath={props.workspacePath}
      />
    </div>
  )
}

interface AcpMemoryModeBannerProps {
  hasProjectPath: boolean
  memoryModeInfo: AntigravityMemoryModeInfo
  openManualSnapshotIngest: () => void
  openModelRoutes: () => void
  openNovelExtractSettings: () => void
  t: TFunction
}

/** 渲染长期记忆入库模式状态条（纯同步 role="status"）。 */
export function AcpMemoryModeBanner({
  hasProjectPath,
  memoryModeInfo,
  openManualSnapshotIngest,
  openModelRoutes,
  openNovelExtractSettings,
  t,
}: AcpMemoryModeBannerProps) {
  const isPureSubscription = memoryModeInfo.mode === "pure_subscription"
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="acp-memory-mode-banner"
      data-memory-mode={memoryModeInfo.mode}
      className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
        isPureSubscription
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
            className={`inline-flex items-center rounded-full px-2 py-0.5 text-[0.6875rem] font-medium ${
              isPureSubscription
                ? "bg-warning/20 text-warning-foreground"
                : "bg-success/20 text-success-foreground"
            }`}
          >
            {t(`antigravityAcp.memoryMode.modes.${memoryModeInfo.mode}`)}
          </span>
          {memoryModeInfo.extractModelLabel && (
            <span
              data-testid="acp-memory-mode-extract-model"
              className="rounded bg-background/70 px-1.5 py-0.5 font-mono text-[0.6875rem] text-foreground"
            >
              {t("antigravityAcp.memoryMode.extractModel", {
                model: memoryModeInfo.extractModelLabel,
              })}
            </span>
          )}
          {memoryModeInfo.embeddingEnabled && (
            <span
              data-testid="acp-memory-mode-embedding-badge"
              className="rounded bg-background/70 px-1.5 py-0.5 text-[0.6875rem] text-success-foreground"
            >
              {t("antigravityAcp.memoryMode.embeddingOn")}
            </span>
          )}
        </div>
        <p className="text-[0.6875rem] text-muted-foreground">
          {isPureSubscription
            ? t("antigravityAcp.memoryMode.pureSubscriptionSummary")
            : t("antigravityAcp.memoryMode.hybridSummary")}
          {!isPureSubscription && !memoryModeInfo.autoIngestOnSave && (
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
        {isPureSubscription && (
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
          variant="outline"
          size="sm"
          className="h-7 px-2 text-xs"
          disabled={!hasProjectPath}
          title={
            !hasProjectPath
              ? t("antigravityAcp.memoryMode.openModelRoutesNoProject", {
                  defaultValue: "Open a novel project first to view or edit model routes.",
                })
              : undefined
          }
          onClick={openModelRoutes}
          data-testid="acp-open-model-routes-btn"
        >
          <SlidersHorizontal className="mr-1 h-3 w-3" aria-hidden="true" />
          {t("antigravityAcp.memoryMode.openModelRoutesBtn", {
            defaultValue: "Model Routes",
          })}
        </Button>
        <Button
          type="button"
          variant={isPureSubscription ? "secondary" : "outline"}
          size="sm"
          className="h-7 px-2 text-xs"
          disabled={!hasProjectPath}
          title={
            !hasProjectPath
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
  )
}

interface AcpWriterPluginCardProps {
  globalDisableCommand: string
  globalEnableCommand: string
  globalInstallResult: WriterPluginGlobalResult | null
  handleInstallGlobalWriterPlugin: () => Promise<void>
  handleSyncProjectWriterPlugin: () => Promise<void>
  hasProjectPath: boolean
  includeClaudeMd: boolean
  pluginError: string | null
  pluginFeedback: string | null
  pluginGlobalBusy: boolean
  pluginSyncBusy: boolean
  setIncludeClaudeMd: Dispatch<SetStateAction<boolean>>
  t: TFunction
  writerPluginStatus: WriterPluginStatus | null
}

/** 渲染声明式 Writer Plugin 同步与全局安装卡片。 */
export function AcpWriterPluginCard(props: AcpWriterPluginCardProps) {
  const { hasProjectPath, pluginGlobalBusy, pluginSyncBusy, t, writerPluginStatus } = props
  return (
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
            className={`inline-flex items-center rounded-full px-2 py-0.5 text-[0.6875rem] ${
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
            <span className="text-[0.6875rem] text-muted-foreground">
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
            disabled={!isTauri() || !hasProjectPath || pluginSyncBusy}
            title={!hasProjectPath ? t("antigravityAcp.writerPlugin.noProjectHint") : undefined}
            onClick={() => void props.handleSyncProjectWriterPlugin()}
            data-testid="acp-writer-plugin-sync-btn"
          >
            {pluginSyncBusy
              ? <><Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />{t("antigravityAcp.writerPlugin.syncing")}</>
              : <><RefreshCw className="mr-1 h-3 w-3" aria-hidden="true" />{t("antigravityAcp.writerPlugin.syncBtn")}</>}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            disabled={!isTauri() || pluginGlobalBusy}
            onClick={() => void props.handleInstallGlobalWriterPlugin()}
            data-testid="acp-writer-plugin-install-global-btn"
          >
            {pluginGlobalBusy
              ? <><Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />{t("antigravityAcp.writerPlugin.installingGlobal")}</>
              : <><Download className="mr-1 h-3 w-3" aria-hidden="true" />{t("antigravityAcp.writerPlugin.installGlobalBtn")}</>}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3 text-[0.6875rem] text-muted-foreground">
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={props.includeClaudeMd}
            disabled={pluginSyncBusy || !hasProjectPath}
            onChange={(e) => props.setIncludeClaudeMd(e.target.checked)}
            data-testid="acp-writer-plugin-include-claude-md"
          />
          <span>{t("antigravityAcp.writerPlugin.includeClaudeMd")}</span>
        </label>
        {!hasProjectPath && (
          <span role="status" data-testid="acp-writer-plugin-no-project-hint">
            {t("antigravityAcp.writerPlugin.noProjectHint")}
          </span>
        )}
      </div>

      {(props.globalInstallResult || writerPluginStatus?.globalInstalled) && (
        <div
          data-testid="acp-writer-plugin-global-guidance"
          className="flex flex-wrap items-center gap-1.5 rounded border border-border/50 bg-background/60 px-2 py-1 text-[0.6875rem] text-muted-foreground"
        >
          <span>{t("antigravityAcp.writerPlugin.globalGuidance")}</span>
          <code className="rounded bg-muted px-1 py-0.5 font-mono text-foreground">{props.globalEnableCommand}</code>
          <code className="rounded bg-muted px-1 py-0.5 font-mono text-foreground">{props.globalDisableCommand}</code>
        </div>
      )}

      {props.pluginFeedback && (
        <div role="status" aria-live="polite" data-testid="acp-writer-plugin-feedback" className="rounded border border-success/40 bg-success/10 px-2 py-1 text-[0.6875rem] text-success-foreground">
          {props.pluginFeedback}
        </div>
      )}

      {props.pluginError && (
        <div role="status" aria-live="polite" data-testid="acp-writer-plugin-error" className="rounded border border-warning/40 bg-warning/10 px-2 py-1 text-[0.6875rem] text-warning-foreground">
          {props.pluginError}
        </div>
      )}
    </div>
  )
}

interface AcpExternalMcpBridgeCardProps {
  busy: boolean
  candidates: AcpExtraMcpServerSpec[]
  enabledNames: readonly string[]
  hasActiveSession?: boolean
  isReviewerSlot: boolean
  onOpenMcpSettings?: () => void
  onRebuildSession?: () => void
  onToggleServer: (name: string, enabled: boolean) => void
  prompting: boolean
  t: TFunction
  workspaceReady?: boolean
}

/** 渲染外部生态 MCP（WeKnora / 知识图谱等）opt-in 透传桥接卡片。 */
export function AcpExternalMcpBridgeCard({
  busy,
  candidates,
  enabledNames,
  hasActiveSession = false,
  isReviewerSlot,
  onOpenMcpSettings,
  onRebuildSession,
  onToggleServer,
  prompting,
  t,
  workspaceReady = true,
}: AcpExternalMcpBridgeCardProps) {
  if (candidates.length === 0) {
    if (!onOpenMcpSettings) return null
    return (
      <div
        data-testid="acp-external-mcp-bridge-card"
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/15 px-3 py-2 text-xs"
      >
        <div className="space-y-0.5">
          <div className="font-medium">{t("antigravityAcp.externalMcp.title")}</div>
          <p className="text-[0.6875rem] text-muted-foreground" data-testid="acp-external-mcp-empty-hint">
            {t("antigravityAcp.externalMcp.emptyHint")}
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 px-2 text-xs"
          onClick={onOpenMcpSettings}
          data-testid="acp-external-mcp-manage-btn"
        >
          {t("antigravityAcp.externalMcp.manageBtn")}
        </Button>
      </div>
    )
  }
  const enabledSet = new Set(enabledNames)
  const eligibleCandidates = isReviewerSlot
    ? candidates.filter((server) => server.readOnly)
    : candidates
  const effectiveEnabledCount = eligibleCandidates.filter((server) =>
    enabledSet.has(server.name),
  ).length

  return (
    <div
      data-testid="acp-external-mcp-bridge-card"
      className="space-y-1.5 rounded-lg border border-border/60 bg-muted/15 px-3 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">{t("antigravityAcp.externalMcp.title")}</span>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[0.6875rem] text-muted-foreground" data-testid="acp-external-mcp-selected-count">
            {t("antigravityAcp.externalMcp.selectedCount", {
              count: effectiveEnabledCount,
              total: eligibleCandidates.length,
            })}
          </span>
          {onOpenMcpSettings && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[0.6875rem]"
              onClick={onOpenMcpSettings}
              data-testid="acp-external-mcp-manage-btn"
            >
              {t("antigravityAcp.externalMcp.manageBtn")}
            </Button>
          )}
        </div>
      </div>
      <p className="text-[0.6875rem] text-muted-foreground">
        {isReviewerSlot
          ? t("antigravityAcp.externalMcp.reviewerHint")
          : t("antigravityAcp.externalMcp.hint")}
      </p>
      {hasActiveSession && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 text-[0.6875rem] text-warning-foreground"
          data-testid="acp-external-mcp-pending-hint"
        >
          <span>{t("antigravityAcp.externalMcp.pendingRebuildHint")}</span>
          {onRebuildSession && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 px-2 text-[0.6875rem]"
              disabled={busy || prompting || !workspaceReady}
              onClick={onRebuildSession}
              data-testid="acp-external-mcp-rebuild-btn"
            >
              {busy ? <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" /> : null}
              {t("antigravityAcp.externalMcp.applyRebuildBtn")}
            </Button>
          )}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {candidates.map((server) => {
          const blockedOnReviewer = isReviewerSlot && !server.readOnly
          const checked = enabledSet.has(server.name) && !blockedOnReviewer
          return (
            <label
              key={server.name}
              className={`inline-flex items-center gap-1.5 rounded border border-border/60 bg-background/80 px-2 py-1 text-[0.6875rem] ${
                blockedOnReviewer ? "opacity-55" : "cursor-pointer"
              }`}
              data-testid={`acp-external-mcp-item-${server.name}`}
            >
              <input
                type="checkbox"
                checked={checked}
                disabled={busy || prompting || blockedOnReviewer}
                onChange={(e) => onToggleServer(server.name, e.target.checked)}
                data-testid={`acp-external-mcp-toggle-${server.name}`}
              />
              <span className="font-mono">{server.name}</span>
              <span className="rounded bg-muted px-1 text-[0.625rem] text-muted-foreground">
                {server.transport}
              </span>
              <span className="rounded bg-primary/10 px-1 text-[0.625rem] text-primary">
                {server.readOnly ? "RO" : "RW"}
              </span>
            </label>
          )
        })}
      </div>
    </div>
  )
}
