// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Check, Copy, Loader2, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { SettingsSwitch } from "../settings-widgets"
import type { McpToolProfile } from "@/lib/antigravity-acp-client"
import type { McpScope, McpServerStatus, McpSession, McpTokenStatus } from "@/commands/mcp-server"
import { SCOPES } from "./use-external-control"

export interface ExternalControlAccessCardProps {
  running: boolean
  currentScope: McpScope
  busy: boolean
  onToggle: (next: boolean) => void
  onChangeScope: (next: McpScope) => void
}

function ExternalControlFullScopeConfirmBanner({
  busy,
  onAccept,
  onCancel,
}: {
  busy: boolean
  onAccept: () => void
  onCancel: () => void
}) {
  const { t } = useTranslation()

  return (
    <div
      role="alertdialog"
      aria-label={t("settings.sections.externalControl.scopeFullConfirmTitle", {
        defaultValue: "Confirm server-wide Full Write permission",
      })}
      data-testid="external-control-full-confirm"
      className="mt-3 space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs"
    >
      <div className="font-medium text-destructive">
        {t("settings.sections.externalControl.scopeFullConfirmTitle", {
          defaultValue: "Confirm enabling Full Write at server level?",
        })}
      </div>
      <p className="text-muted-foreground">
        {t("settings.sections.externalControl.scopeFullConfirmBody", {
          defaultValue:
            "All authenticated local clients connecting with the full-legacy profile will immediately receive direct formal-chapter and memory write access (chapter.write_direct, memory.write, undo_last). Automatic snapshots and immutable audit logs remain enforced, and reviewer/writer-sub profiles stay isolated.",
        })}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="destructive"
          disabled={busy}
          data-testid="external-control-full-confirm-accept"
          onClick={onAccept}
        >
          {t("settings.sections.externalControl.scopeFullConfirmAccept", {
            defaultValue: "Enable Full Write",
          })}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          data-testid="external-control-full-confirm-cancel"
          onClick={onCancel}
        >
          {t("settings.sections.externalControl.scopeFullConfirmCancel", {
            defaultValue: "Cancel",
          })}
        </Button>
      </div>
    </div>
  )
}

export function ExternalControlAccessCard({
  running,
  currentScope,
  busy,
  onToggle,
  onChangeScope,
}: ExternalControlAccessCardProps) {
  const { t } = useTranslation()
  const [confirmingFullScope, setConfirmingFullScope] = useState(false)

  useEffect(() => {
    if (currentScope === "full") {
      setConfirmingFullScope(false)
    }
  }, [currentScope])

  const handleSelectScope = (next: McpScope) => {
    if (next === "full" && currentScope !== "full") {
      setConfirmingFullScope(true)
      return
    }
    setConfirmingFullScope(false)
    onChangeScope(next)
  }

  return (
    <>
      <div className="flex items-start justify-between gap-4 rounded-lg border border-border/60 p-4">
        <div>
          <div className="text-sm font-medium">
            {t("settings.sections.externalControl.enable", {
              defaultValue: "Allow external control",
            })}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {t("settings.sections.externalControl.enableHint", {
              defaultValue:
                "Turning this off stops the listener immediately, releases the port, and drops every connected session.",
            })}
          </p>
        </div>
        <SettingsSwitch
          checked={running}
          onCheckedChange={onToggle}
          disabled={busy}
          label={t("settings.sections.externalControl.enable", {
            defaultValue: "Allow external control",
          })}
          data-testid="external-control-toggle"
        />
      </div>

      <div className="rounded-lg border border-border/60 p-4">
        <div className="text-sm font-medium">
          {t("settings.sections.externalControl.scope", { defaultValue: "What external agents may do" })}
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          {t("settings.sections.externalControl.scopeHint", {
            defaultValue:
              "Changing this while the listener is running updates permissions in place and syncs active sessions without restarting or disconnecting clients. Downgrading immediately revokes higher privileges.",
          })}
        </p>
        <div className="mt-3 space-y-2">
          {SCOPES.map((option) => {
            const selected = currentScope === option.value
            const isFull = option.value === "full"
            return (
              <button
                key={option.value}
                type="button"
                onClick={() => handleSelectScope(option.value)}
                disabled={busy}
                aria-pressed={selected}
                data-testid={`external-control-scope-${option.value}`}
                className={
                  "flex w-full items-start gap-3 rounded-md border px-3 py-2 text-left transition-colors " +
                  (selected
                    ? isFull
                      ? "border-destructive/60 bg-destructive/5"
                      : "border-primary bg-primary/5"
                    : "border-border/60 hover:border-border")
                }
              >
                <span
                  aria-hidden
                  className={
                    "mt-1 h-3 w-3 shrink-0 rounded-full border " +
                    (selected
                      ? isFull
                        ? "border-destructive bg-destructive"
                        : "border-primary bg-primary"
                      : "border-muted-foreground/50")
                  }
                />
                <span>
                  <span className="block text-sm">{t(option.labelKey, { defaultValue: option.fallback })}</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {t(option.hintKey, { defaultValue: option.hintFallback })}
                  </span>
                </span>
              </button>
            )
          })}
        </div>
        {confirmingFullScope && currentScope !== "full" ? (
          <ExternalControlFullScopeConfirmBanner
            busy={busy}
            onAccept={() => {
              setConfirmingFullScope(false)
              onChangeScope("full")
            }}
            onCancel={() => setConfirmingFullScope(false)}
          />
        ) : null}
        <p
          className="mt-2 text-xs text-muted-foreground"
          data-testid="external-control-full-note"
        >
          {t("settings.sections.externalControl.fullNote", {
            defaultValue:
              "Direct formal-chapter/memory tools (chapter.write_direct, memory.write) and admin settings tools also require connecting with the full-legacy profile; reviewer/writer-sub profiles remain role-isolated. You can still grant or revoke Auto / Full Write per session below.",
          })}
        </p>
      </div>
    </>
  )
}

interface ExternalControlTokenRowProps {
  tokenStatus: McpTokenStatus | null
  selectedProfile: McpToolProfile
  busy: boolean
  copyTokenBusy: boolean
  copiedToken: boolean
  onSelectProfile: (profile: McpToolProfile) => void
  onCopyToken: () => void
  onRotateToken: () => void
}

function ExternalControlTokenRow({
  tokenStatus,
  selectedProfile,
  busy,
  copyTokenBusy,
  copiedToken,
  onSelectProfile,
  onCopyToken,
  onRotateToken,
}: ExternalControlTokenRowProps) {
  const { t } = useTranslation()
  const activeTokenStatus = tokenStatus?.profiles?.[selectedProfile] ?? tokenStatus

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="text-sm font-medium">
            {t("settings.sections.externalControl.token", { defaultValue: "Bearer token" })}
          </div>
          <select
            aria-label={t("settings.sections.externalControl.tokenProfileLabel", {
              defaultValue: "Bearer token profile",
            })}
            value={selectedProfile}
            onChange={(e) => onSelectProfile(e.target.value as McpToolProfile)}
            disabled={busy || copyTokenBusy}
            data-testid="external-control-token-profile"
            className="min-h-7 rounded border border-border bg-background px-2 py-1 text-xs"
          >
            <option value="writer-sub">
              {t("settings.sections.externalControl.tokenProfileWriterSub", {
                defaultValue: "writer-sub (Writer)",
              })}
            </option>
            <option value="reviewer">
              {t("settings.sections.externalControl.tokenProfileReviewer", {
                defaultValue: "reviewer (Reviewer)",
              })}
            </option>
            <option value="architect">
              {t("settings.sections.externalControl.tokenProfileArchitect", {
                defaultValue: "architect (Architect)",
              })}
            </option>
            <option value="full-legacy">
              {t("settings.sections.externalControl.tokenProfileFullLegacy", {
                defaultValue: "full-legacy (Full)",
              })}
            </option>
          </select>
        </div>
        {activeTokenStatus ? (
          <span
            data-testid="external-control-token-status"
            className="text-xs text-muted-foreground"
          >
            {activeTokenStatus.configured
              ? `${t("settings.sections.externalControl.tokenConfigured", {
                  defaultValue: "Configured (vault)",
                })}${
                  activeTokenStatus.fingerprint
                    ? ` · ${t("settings.sections.externalControl.tokenFingerprint", {
                        defaultValue: "Fingerprint {{fingerprint}}",
                        fingerprint: activeTokenStatus.fingerprint,
                      })}`
                    : ""
                }`
              : t("settings.sections.externalControl.tokenNotConfigured", {
                  defaultValue: "Not initialized",
                })}
          </span>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <code
          className="min-w-0 flex-1 overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-xs"
          data-testid="external-control-token"
        >
          {activeTokenStatus
            ? activeTokenStatus.configured
              ? activeTokenStatus.maskedPreview || "••••••••••••••••••••••••••••••••"
              : t("settings.sections.externalControl.tokenNotConfigured", {
                  defaultValue: "Not initialized",
                })
            : "••••••••••••••••••••••••••••••••"}
        </code>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onCopyToken}
          disabled={busy || copyTokenBusy}
          data-testid="external-control-copy-token"
        >
          {copyTokenBusy ? (
            <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : copiedToken ? (
            <Check className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <Copy className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          )}
          {copiedToken
            ? t("settings.sections.externalControl.copied", { defaultValue: "Copied" })
            : t("settings.sections.externalControl.copy", { defaultValue: "Copy" })}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onRotateToken}
          disabled={busy || copyTokenBusy}
          data-testid="external-control-rotate"
        >
          {busy ? (
            <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <RefreshCw className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          )}
          {t("settings.sections.externalControl.regenerate", {
            defaultValue: "Regenerate",
          })}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        {t("settings.sections.externalControl.tokenHint", {
          defaultValue:
            "Stored in the OS credential vault and never exposed to the UI. Clicking Copy writes the selected profile's token directly from the backend to your system clipboard. Regenerating revokes every existing client.",
        })}
      </p>
    </div>
  )
}

const DEFAULT_MCP_PORT = 45871
const MIN_MCP_PORT = 1024
const MAX_MCP_PORT = 65535

function extractEndpointPort(status: McpServerStatus | null): number {
  if (
    typeof status?.port === "number" &&
    status.port >= MIN_MCP_PORT &&
    status.port <= MAX_MCP_PORT
  ) {
    return status.port
  }
  const match = /:(\d+)(?:\/|$)/.exec(status?.endpoint ?? "")
  const parsed = match ? Number(match[1]) : NaN
  if (parsed >= MIN_MCP_PORT && parsed <= MAX_MCP_PORT) {
    return parsed
  }
  return DEFAULT_MCP_PORT
}

function parseValidMcpPort(raw: string): number | null {
  const trimmed = raw.trim()
  if (!/^\d{4,5}$/.test(trimmed)) return null
  const num = Number(trimmed)
  return num >= MIN_MCP_PORT && num <= MAX_MCP_PORT ? num : null
}

function ExternalControlEndpointRow({
  status,
  busy,
  copied,
  onCopyEndpoint,
  onChangePort,
}: {
  status: McpServerStatus | null
  busy: boolean
  copied: boolean
  onCopyEndpoint: () => void
  onChangePort: (port: number) => void
}) {
  const { t } = useTranslation()
  const currentPort = extractEndpointPort(status)
  const [portDraft, setPortDraft] = useState(() => String(currentPort))
  const [portValidationError, setPortValidationError] = useState<string | null>(null)

  useEffect(() => {
    setPortDraft(String(currentPort))
    setPortValidationError(null)
  }, [currentPort])

  const parsedDraft = parseValidMcpPort(portDraft)
  const isDirty = portDraft.trim() !== String(currentPort)

  const handleSubmitPort = () => {
    if (busy) return
    if (parsedDraft === null) {
      setPortValidationError(
        t("settings.sections.externalControl.portInvalid", {
          defaultValue: "Port must be an integer between 1024 and 65535.",
        }),
      )
      return
    }
    setPortValidationError(null)
    if (parsedDraft !== currentPort) {
      onChangePort(parsedDraft)
    }
  }

  return (
    <div className="space-y-2">
      <div className="text-sm font-medium">
        {t("settings.sections.externalControl.endpoint", {
          defaultValue: "Connection address",
        })}
      </div>
      <div className="flex items-center gap-2">
        <code
          className="flex-1 overflow-x-auto rounded-md bg-muted px-3 py-2 text-xs"
          data-testid="external-control-endpoint"
        >
          {status?.endpoint ?? "—"}
        </code>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onCopyEndpoint}
          disabled={!status}
          data-testid="external-control-copy"
        >
          {copied ? (
            <Check className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <Copy className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          )}
          {copied
            ? t("settings.sections.externalControl.copied", { defaultValue: "Copied" })
            : t("settings.sections.externalControl.copy", { defaultValue: "Copy" })}
        </Button>
      </div>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          handleSubmitPort()
        }}
      >
        <div className="flex items-center rounded-md border border-border/60 bg-background px-2 font-mono text-xs">
          <span className="select-none text-muted-foreground">http://127.0.0.1:</span>
          <input
            type="text"
            inputMode="numeric"
            value={portDraft}
            disabled={busy || !status}
            onChange={(e) => {
              setPortDraft(e.target.value)
              setPortValidationError(null)
            }}
            aria-label={t("settings.sections.externalControl.portLabel", {
              defaultValue: "Local listening port",
            })}
            data-testid="external-control-port-input"
            className="min-h-7 w-16 bg-transparent px-1 py-1 text-center font-mono text-xs text-foreground focus:outline-none"
          />
          <span className="select-none text-muted-foreground">/mcp</span>
        </div>
        <Button
          type="submit"
          variant="outline"
          size="sm"
          disabled={busy || !status || !isDirty}
          data-testid="external-control-port-save"
        >
          {t("settings.sections.externalControl.portSave", {
            defaultValue: "Apply port",
          })}
        </Button>
        {currentPort !== DEFAULT_MCP_PORT ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy || !status}
            onClick={() => onChangePort(DEFAULT_MCP_PORT)}
            data-testid="external-control-port-reset"
          >
            {t("settings.sections.externalControl.portReset", {
              defaultValue: "Reset default (45871)",
            })}
          </Button>
        ) : null}
      </form>
      {portValidationError ? (
        <p className="text-xs text-destructive" data-testid="external-control-port-error">
          {portValidationError}
        </p>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {t("settings.sections.externalControl.endpointHint", {
          defaultValue:
            "Loopback only (127.0.0.1). The external agent must run on this machine. You can customize the local port (1024-65535); changing it while running restarts the listener and syncs Antigravity config.",
        })}
      </p>
    </div>
  )
}

export interface ExternalControlCredentialsCardProps {
  status: McpServerStatus | null
  tokenStatus: McpTokenStatus | null
  selectedProfile: McpToolProfile
  busy: boolean
  copyTokenBusy: boolean
  copied: boolean
  copiedToken: boolean
  onSelectProfile: (profile: McpToolProfile) => void
  onCopyEndpoint: () => void
  onChangePort: (port: number) => void
  onCopyToken: () => void
  onRotateToken: () => void
}

export function ExternalControlCredentialsCard({
  status,
  tokenStatus,
  selectedProfile,
  busy,
  copyTokenBusy,
  copied,
  copiedToken,
  onSelectProfile,
  onCopyEndpoint,
  onChangePort,
  onCopyToken,
  onRotateToken,
}: ExternalControlCredentialsCardProps) {
  return (
    <>
      <ExternalControlEndpointRow
        status={status}
        busy={busy}
        copied={copied}
        onCopyEndpoint={onCopyEndpoint}
        onChangePort={onChangePort}
      />

      <ExternalControlTokenRow
        tokenStatus={tokenStatus}
        selectedProfile={selectedProfile}
        busy={busy}
        copyTokenBusy={copyTokenBusy}
        copiedToken={copiedToken}
        onSelectProfile={onSelectProfile}
        onCopyToken={onCopyToken}
        onRotateToken={onRotateToken}
      />
    </>
  )
}

function ExternalControlSessionBadges({
  session,
  effectiveProfile,
}: {
  session: McpSession
  effectiveProfile: string
}) {
  const { t } = useTranslation()

  return (
    <>
      <code className="truncate font-mono">{session.id.slice(0, 8)}</code>
      {session.client_name ? (
        <span
          className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.6875rem] text-foreground"
          data-testid="external-control-session-client"
        >
          {session.client_version
            ? `${session.client_name} v${session.client_version}`
            : session.client_name}
        </span>
      ) : null}
      <span
        className="rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[0.6875rem] text-foreground"
        data-testid="external-control-session-profile-badge"
      >
        {t("settings.sections.externalControl.sessionProfileBadge", {
          profile: effectiveProfile,
          defaultValue: `Profile ${effectiveProfile}`,
        })}
      </span>
      <span className="text-muted-foreground">{session.scope}</span>
      {session.bound_project_path?.trim() ? (
        <span
          className="max-w-[200px] truncate rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[0.6875rem] text-muted-foreground"
          title={session.bound_project_path}
          data-testid="external-control-session-project"
        >
          {session.bound_project_path}
        </span>
      ) : null}
      {typeof session.project_generation === "number" && session.project_generation > 0 ? (
        <span
          className="rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[0.6875rem] text-muted-foreground"
          data-testid="external-control-session-generation"
        >
          {t("settings.sections.externalControl.sessionGeneration", {
            generation: session.project_generation,
            defaultValue: `Gen #${session.project_generation}`,
          })}
        </span>
      ) : null}
      {session.auto_granted ? (
        <span
          className="rounded bg-info/15 px-1.5 py-0.5 text-info"
          data-testid="external-control-session-auto-badge"
        >
          {t("settings.sections.externalControl.autoGranted", {
            defaultValue: "Auto orchestration",
          })}
        </span>
      ) : null}
      {session.full_granted ? (
        <span
          className="rounded bg-warning/15 px-1.5 py-0.5 text-warning-foreground"
          data-testid="external-control-session-full-badge"
        >
          {t("settings.sections.externalControl.fullGranted", {
            defaultValue: "Full write",
          })}
        </span>
      ) : null}
    </>
  )
}

function ExternalControlSessionRow({
  session,
  busy,
  onToggleAuto,
  onToggleFull,
}: {
  session: McpSession
  busy: boolean
  onToggleAuto: (sessionId: string, grant: boolean) => void
  onToggleFull: (sessionId: string, grant: boolean) => void
}) {
  const { t } = useTranslation()
  const effectiveProfile = session.profile?.trim() || "writer-sub"
  const isFullLegacyProfile = effectiveProfile === "full-legacy"

  return (
    <li
      className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-xs"
      data-testid="external-control-session-row"
    >
      <ExternalControlSessionBadges session={session} effectiveProfile={effectiveProfile} />
      <span className="text-muted-foreground">
        {new Date(session.connected_at).toLocaleTimeString()}
      </span>
      <span className="text-muted-foreground">
        {t("settings.sections.externalControl.calls", {
          defaultValue: "{{count}} calls",
          count: session.calls,
        })}
      </span>
      <Button
        variant={session.auto_granted ? "outline" : "secondary"}
        size="sm"
        className="h-6 px-2 text-[0.6875rem]"
        data-testid="external-control-session-auto-toggle"
        aria-pressed={session.auto_granted}
        disabled={busy}
        onClick={() => onToggleAuto(session.id, !session.auto_granted)}
      >
        {session.auto_granted
          ? t("settings.sections.externalControl.revokeAuto", {
              defaultValue: "Revoke auto",
            })
          : t("settings.sections.externalControl.grantAuto", {
              defaultValue: "Grant auto (settings + actions)",
            })}
      </Button>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          variant={session.full_granted ? "outline" : "secondary"}
          size="sm"
          className="h-6 px-2 text-[0.6875rem]"
          data-testid="external-control-session-full-toggle"
          aria-pressed={session.full_granted}
          disabled={busy}
          onClick={() => onToggleFull(session.id, !session.full_granted)}
        >
          {session.full_granted
            ? t("settings.sections.externalControl.revokeFull", {
                defaultValue: "Revoke full write",
              })
            : t("settings.sections.externalControl.grantFull", {
                defaultValue: "Grant full write",
              })}
        </Button>
        {!isFullLegacyProfile ? (
          <span
            className="text-[0.6875rem] text-muted-foreground"
            data-testid="external-control-session-full-profile-hint"
          >
            {t("settings.sections.externalControl.grantFullRequiresFullLegacyHint", {
              defaultValue: "Full toolset also requires connecting with ?profile=full-legacy",
            })}
          </span>
        ) : null}
      </div>
    </li>
  )
}

export interface ExternalControlSessionsCardProps {
  toolCount: number
  sessions: McpSession[]
  busy: boolean
  onRefresh: () => void
  onToggleAuto: (sessionId: string, grant: boolean) => void
  onToggleFull: (sessionId: string, grant: boolean) => void
}

export function ExternalControlSessionsCard({
  toolCount,
  sessions,
  busy,
  onRefresh,
  onToggleAuto,
  onToggleFull,
}: ExternalControlSessionsCardProps) {
  const { t } = useTranslation()

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="text-sm font-medium">
          {t("settings.sections.externalControl.sessions", {
            defaultValue: "Connected sessions",
          })}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground" data-testid="external-control-tool-count">
            {t("settings.sections.externalControl.toolCount", {
              defaultValue: "{{count}} available tools",
              count: toolCount,
            })}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 px-2 text-[0.6875rem]"
            disabled={busy}
            onClick={onRefresh}
            data-testid="external-control-refresh"
          >
            <RefreshCw className="mr-1 h-3 w-3" aria-hidden="true" />
            {t("settings.sections.externalControl.refreshSessions", {
              defaultValue: "Refresh",
            })}
          </Button>
        </div>
      </div>
      {sessions.length === 0 ? (
        <p
          className="rounded-md border border-dashed border-border/60 px-3 py-4 text-center text-xs text-muted-foreground"
          data-testid="external-control-sessions-empty"
        >
          {t("settings.sections.externalControl.sessionsEmpty", {
            defaultValue: "No external agent connected.",
          })}
        </p>
      ) : (
        <ul className="divide-y divide-border/60 rounded-md border border-border/60">
          {sessions.map((session) => (
            <ExternalControlSessionRow
              key={session.id}
              session={session}
              busy={busy}
              onToggleAuto={onToggleAuto}
              onToggleFull={onToggleFull}
            />
          ))}
        </ul>
      )}
    </div>
  )
}
