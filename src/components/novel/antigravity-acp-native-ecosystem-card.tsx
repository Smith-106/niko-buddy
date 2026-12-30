// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Native `agy` Ecosystem Transparency & All-Round Launch Options card for the
 * Antigravity ACP Ops Panel.
 *
 * Security invariants:
 * - Only displays server `name`, `transport`, and `enabled` from `AcpNativeEcosystemInfo`
 *   (never URLs, commands, arguments, or env secrets).
 * - Multi-directory (`--add-dir`), custom `--agent`, and `--sandbox` launch flags
 *   are strictly user-controlled and never inject forbidden flags (`--yolo`, etc.).
 */

import { memo } from "react"
import type { TFunction } from "i18next"
import {
  Bot,
  FolderPlus,
  Loader2,
  Package,
  Plug,
  RefreshCw,
  Shield,
  X,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import type { AcpNativeEcosystemInfo } from "@/lib/antigravity-acp-client"

const MAX_EXTRA_DIRS = 8

export interface AcpNativeEcosystemCardProps {
  ecosystemInfo: AcpNativeEcosystemInfo | null
  ecosystemLoading: boolean
  onRefreshEcosystem: () => void
  additionalDirs: readonly string[]
  onAddExtraDir: () => void
  onRemoveExtraDir: (dir: string) => void
  selectedAgent: string
  onSelectedAgentChange: (agent: string) => void
  sandboxMode: boolean
  onSandboxModeChange: (sandbox: boolean) => void
  connected: boolean
  busy: boolean
  prompting: boolean
  t: TFunction
}

export const AcpNativeEcosystemCard = memo(function AcpNativeEcosystemCard({
  ecosystemInfo,
  ecosystemLoading,
  onRefreshEcosystem,
  additionalDirs,
  onAddExtraDir,
  onRemoveExtraDir,
  selectedAgent,
  onSelectedAgentChange,
  sandboxMode,
  onSandboxModeChange,
  connected,
  busy,
  prompting,
  t,
}: AcpNativeEcosystemCardProps) {
  const launchLocked = connected || busy || prompting
  const canAddDir = !busy && !prompting && additionalDirs.length < MAX_EXTRA_DIRS
  const enabledNativeMcpCount =
    ecosystemInfo?.mcpServers.filter((srv) => srv.enabled).length ?? 0
  const enabledPluginCount =
    ecosystemInfo?.plugins.filter((plg) => plg.enabled).length ?? 0

  return (
    <div
      data-testid="acp-native-ecosystem-card"
      className="space-y-3 rounded-lg border border-border/60 bg-card/70 p-3 text-xs"
    >
      {/* Part 1: Native agy ecosystem read-only status */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 font-medium text-foreground">
            <Package className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            <span>{t("antigravityAcp.ecosystem.title")}</span>
            {ecosystemInfo?.cliVersion && (
              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.625rem] text-muted-foreground">
                v{ecosystemInfo.cliVersion}
              </span>
            )}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 gap-1 px-2 text-[0.6875rem]"
            disabled={ecosystemLoading}
            onClick={onRefreshEcosystem}
            data-testid="acp-ecosystem-refresh-btn"
          >
            {ecosystemLoading ? (
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
            )}
            <span>{t("antigravityAcp.recheck")}</span>
          </Button>
        </div>

        <p className="text-[0.6875rem] text-muted-foreground">
          {t("antigravityAcp.ecosystem.hint")}
        </p>

        {ecosystemInfo?.available ? (
          <div className="grid gap-2 sm:grid-cols-3">
            <div className="space-y-1 rounded border border-border/50 bg-background/60 p-2">
              <div className="flex items-center gap-1 font-medium text-foreground">
                <Plug className="h-3 w-3 text-primary" aria-hidden="true" />
                <span>
                  {t("antigravityAcp.ecosystem.nativeMcpTitle", {
                    enabled: enabledNativeMcpCount,
                    total: ecosystemInfo.mcpServers.length,
                  })}
                </span>
              </div>
              {ecosystemInfo.mcpServers.length === 0 ? (
                <p className="text-[0.625rem] text-muted-foreground">
                  {t("antigravityAcp.ecosystem.noneDetected")}
                </p>
              ) : (
                <ul className="max-h-24 space-y-0.5 overflow-y-auto">
                  {ecosystemInfo.mcpServers.map((srv) => (
                    <li
                      key={srv.name}
                      className="flex items-center justify-between gap-1 text-[0.625rem]"
                    >
                      <span className="truncate font-mono text-foreground">{srv.name}</span>
                      <span
                        className={`shrink-0 rounded px-1 py-0.2 ${
                          srv.enabled
                            ? "bg-success/15 text-success-foreground"
                            : "bg-muted text-muted-foreground"
                        }`}
                      >
                        {srv.transport}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="space-y-1 rounded border border-border/50 bg-background/60 p-2">
              <div className="flex items-center gap-1 font-medium text-foreground">
                <Package className="h-3 w-3 text-primary" aria-hidden="true" />
                <span>
                  {t("antigravityAcp.ecosystem.pluginsTitle", {
                    enabled: enabledPluginCount,
                    total: ecosystemInfo.plugins.length,
                  })}
                </span>
              </div>
              {ecosystemInfo.plugins.length === 0 ? (
                <p className="text-[0.625rem] text-muted-foreground">
                  {t("antigravityAcp.ecosystem.noneDetected")}
                </p>
              ) : (
                <ul className="max-h-24 space-y-0.5 overflow-y-auto">
                  {ecosystemInfo.plugins.map((plg) => (
                    <li
                      key={plg.name}
                      title={plg.summary || plg.name}
                      className="flex items-center justify-between gap-1 text-[0.625rem]"
                    >
                      <span className="truncate font-mono text-foreground">{plg.name}</span>
                      <span
                        className={`shrink-0 rounded px-1 py-0.2 ${
                          plg.enabled
                            ? "bg-success/15 text-success-foreground"
                            : "bg-muted text-muted-foreground"
                        }`}
                      >
                        {plg.version || (plg.enabled ? "on" : "off")}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="space-y-1 rounded border border-border/50 bg-background/60 p-2">
              <div className="flex items-center gap-1 font-medium text-foreground">
                <Bot className="h-3 w-3 text-primary" aria-hidden="true" />
                <span>
                  {t("antigravityAcp.ecosystem.agentsTitle", {
                    count: ecosystemInfo.agents.length,
                  })}
                </span>
              </div>
              {ecosystemInfo.agents.length === 0 ? (
                <p className="text-[0.625rem] text-muted-foreground">
                  {t("antigravityAcp.ecosystem.noneDetected")}
                </p>
              ) : (
                <div className="flex max-h-24 flex-wrap gap-1 overflow-y-auto">
                  {ecosystemInfo.agents.map((agent) => {
                    const active = selectedAgent.trim() === agent
                    return (
                      <button
                        key={agent}
                        type="button"
                        disabled={launchLocked}
                        onClick={() => onSelectedAgentChange(active ? "" : agent)}
                        data-testid={`acp-ecosystem-agent-${agent}`}
                        className={`rounded border px-1.5 py-0.5 font-mono text-[0.625rem] transition-colors disabled:opacity-60 ${
                          active
                            ? "border-primary bg-primary/15 text-primary"
                            : "border-border/60 bg-muted/40 text-foreground hover:border-primary/50"
                        }`}
                      >
                        {agent}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        ) : (
          <p className="text-[0.6875rem] text-muted-foreground">
            {ecosystemLoading
              ? t("antigravityAcp.ecosystem.loading")
              : t("antigravityAcp.ecosystem.unavailable")}
          </p>
        )}
      </div>

      {/* Part 2: Multi-directory workspace, custom --agent & --sandbox launch controls */}
      <div
        data-testid="acp-allround-launch-options"
        className="space-y-2 border-t border-border/50 pt-2.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-foreground">
            {t("antigravityAcp.allround.extraDirsTitle", {
              count: additionalDirs.length,
              max: MAX_EXTRA_DIRS,
            })}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 gap-1 px-2 text-[0.6875rem]"
            disabled={!canAddDir}
            onClick={onAddExtraDir}
            data-testid="acp-add-extra-dir-btn"
          >
            <FolderPlus className="h-3 w-3" aria-hidden="true" />
            <span>{t("antigravityAcp.allround.addExtraDirBtn")}</span>
          </Button>
        </div>

        {additionalDirs.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {additionalDirs.map((dir, idx) => (
              <span
                key={dir}
                data-testid={`acp-extra-dir-chip-${idx}`}
                title={dir}
                className="inline-flex max-w-full items-center gap-1 rounded border border-border/70 bg-muted/40 px-2 py-0.5 font-mono text-[0.625rem] text-foreground"
              >
                <span className="max-w-[260px] truncate">{dir}</span>
                <button
                  type="button"
                  disabled={busy || prompting}
                  onClick={() => onRemoveExtraDir(dir)}
                  aria-label={t("antigravityAcp.allround.removeExtraDir")}
                  data-testid={`acp-remove-extra-dir-${idx}`}
                  className="rounded p-0.5 text-muted-foreground hover:bg-background/80 hover:text-foreground"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        ) : (
          <p className="text-[0.6875rem] text-muted-foreground">
            {t("antigravityAcp.allround.extraDirsHint")}
          </p>
        )}

        <div className="flex flex-wrap items-center gap-3 pt-1">
          <label className="flex items-center gap-1.5">
            <span className="font-medium text-muted-foreground">
              {t("antigravityAcp.allround.agentLabel")}
            </span>
            <input
              type="text"
              value={selectedAgent}
              onChange={(e) => onSelectedAgentChange(e.target.value)}
              disabled={launchLocked}
              placeholder={t("antigravityAcp.allround.agentPlaceholder")}
              data-testid="acp-agent-input"
              className="h-6 w-40 rounded border border-border bg-background px-2 font-mono text-[0.6875rem] disabled:opacity-60"
            />
          </label>

          <label className="flex items-center gap-1.5 text-muted-foreground">
            <input
              type="checkbox"
              checked={sandboxMode}
              onChange={(e) => onSandboxModeChange(e.target.checked)}
              disabled={launchLocked}
              data-testid="acp-sandbox-toggle"
            />
            <Shield className="h-3 w-3 text-primary" aria-hidden="true" />
            <span>{t("antigravityAcp.allround.sandboxLabel")}</span>
          </label>

          {connected && (
            <span className="text-[0.625rem] text-muted-foreground">
              {t("antigravityAcp.allround.reconnectRequiredHint")}
            </span>
          )}
        </div>
      </div>
    </div>
  )
})
