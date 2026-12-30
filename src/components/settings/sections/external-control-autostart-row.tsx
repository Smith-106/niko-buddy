// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * 显式 opt-in「启动时自动恢复本地 MCP」控制行（fail-closed：仅限 `read` / `project`）。
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Power } from "lucide-react"
import {
  getMcpAutostartConfig,
  setMcpAutostartConfig,
  type McpAutostartConfigDto,
} from "@/commands/mcp-server"
import { logger, toErrorMessage } from "@/lib/utils"

export interface ExternalControlAutostartRowProps {
  /** 仅在首轮 `mcp_server_status` 探测完成后拉取，避免干扰既有启动顺序。 */
  loadEnabled?: boolean
}

type AllowedAutostartScope = "read" | "project"

function normalizeAllowedScope(raw: string): AllowedAutostartScope {
  return raw === "project" ? "project" : "read"
}

export function ExternalControlAutostartRow({
  loadEnabled = true,
}: ExternalControlAutostartRowProps) {
  const { t } = useTranslation()
  const [config, setConfig] = useState<McpAutostartConfigDto | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!loadEnabled) return
    let cancelled = false
    void getMcpAutostartConfig()
      .then((dto) => {
        if (cancelled || !mountedRef.current) return
        setConfig(dto)
        setError(null)
      })
      .catch((err: unknown) => {
        logger.warn("ExternalControlAutostart", "getMcpAutostartConfig failed", {
          error: toErrorMessage(err),
        })
        if (cancelled || !mountedRef.current) return
        setError(toErrorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [loadEnabled])

  const updateAutostart = useCallback(
    async (enabled: boolean, scope: AllowedAutostartScope) => {
      if (busy) return
      setBusy(true)
      setError(null)
      try {
        const next = await setMcpAutostartConfig(enabled, scope)
        if (mountedRef.current) setConfig(next)
      } catch (err: unknown) {
        if (mountedRef.current) setError(toErrorMessage(err))
      } finally {
        if (mountedRef.current) setBusy(false)
      }
    },
    [busy],
  )

  const enabled = config?.enabled ?? false
  const currentScope = normalizeAllowedScope(config?.scope ?? "read")

  return (
    <div
      data-testid="external-control-autostart-row"
      className="space-y-2 rounded-lg border border-border/60 p-4 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          <label
            htmlFor="external-control-autostart-toggle"
            className="flex cursor-pointer items-center gap-1.5 text-sm font-medium text-foreground"
          >
            <Power className="h-4 w-4 text-primary" aria-hidden="true" />
            <span>
              {t("settings.sections.externalControl.autostartTitle", {
                defaultValue: "Auto-resume local MCP on app startup (opt-in)",
              })}
            </span>
          </label>
          <p className="text-xs text-muted-foreground">
            {t("settings.sections.externalControl.autostartHint", {
              defaultValue:
                "Disabled by default. Fail-closed: only Read-only or Project scope is allowed; full/auto/settings scopes are rejected.",
            })}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <select
            aria-label={t("settings.sections.externalControl.autostartScopeLabel", {
              defaultValue: "Auto-resume scope",
            })}
            data-testid="external-control-autostart-scope"
            className="rounded border border-border bg-background px-2 py-1 text-xs"
            value={currentScope}
            disabled={busy || !config}
            onChange={(e) => {
              const nextScope = normalizeAllowedScope(e.target.value)
              void updateAutostart(enabled, nextScope)
            }}
          >
            <option value="read">
              {t("settings.sections.externalControl.autostartScopeRead", {
                defaultValue: "Read only (read)",
              })}
            </option>
            <option value="project">
              {t("settings.sections.externalControl.autostartScopeProject", {
                defaultValue: "Project actions (project)",
              })}
            </option>
          </select>
          <input
            id="external-control-autostart-toggle"
            type="checkbox"
            className="h-4 w-4 shrink-0 cursor-pointer"
            checked={enabled}
            disabled={busy || !config}
            data-testid="external-control-autostart-toggle"
            onChange={(e) => void updateAutostart(e.target.checked, currentScope)}
          />
        </div>
      </div>

      {config?.warning ? (
        <p
          role="status"
          data-testid="external-control-autostart-warning"
          className="rounded border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[0.6875rem] text-warning-foreground"
        >
          {config.warning}
        </p>
      ) : null}

      {error ? (
        <p
          role="alert"
          data-testid="external-control-autostart-error"
          className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[0.6875rem] text-destructive"
        >
          {error}
        </p>
      ) : null}
    </div>
  )
}
