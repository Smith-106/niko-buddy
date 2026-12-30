// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * 本地 MCP 鉴权拒登 / 限流诊断面板（最近 20 条 401/403/429 脱敏事件 + 一键清空退避桶）。
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { RefreshCw, ShieldAlert, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  clearMcpAuthBackoff,
  getMcpAuthDiagnostics,
  type McpAuthDiagnosticsSnapshot,
} from "@/commands/mcp-server"
import { toErrorMessage } from "@/lib/utils"

export interface ExternalControlDiagnosticsCardProps {
  /** 仅在首轮 `mcp_server_status` 探测完成后拉取。 */
  loadEnabled?: boolean
}

function formatDiagTime(raw: string): string {
  const dt = new Date(raw)
  if (Number.isNaN(dt.getTime())) return raw
  return dt.toLocaleTimeString(undefined, { hour12: false })
}

function DiagnosticsEventsTable({
  events,
}: {
  events: McpAuthDiagnosticsSnapshot["events"]
}) {
  const { t } = useTranslation()
  if (events.length === 0) {
    return (
      <p
        data-testid="external-control-diag-empty"
        className="rounded border border-dashed border-border/60 px-3 py-2 text-[0.6875rem] text-muted-foreground"
      >
        {t("settings.sections.externalControl.diagEmpty", {
          defaultValue: "No 401/403/429 rejection events recorded.",
        })}
      </p>
    )
  }
  return (
    <div className="overflow-x-auto rounded border border-border/60">
      <table className="w-full border-collapse text-left text-[0.6875rem]" data-testid="external-control-diag-table">
        <thead className="bg-muted/40 text-muted-foreground">
          <tr>
            <th className="px-2 py-1 font-medium">
              {t("settings.sections.externalControl.diagColTime", { defaultValue: "Time" })}
            </th>
            <th className="px-2 py-1 font-medium">
              {t("settings.sections.externalControl.diagColStatus", { defaultValue: "Status" })}
            </th>
            <th className="px-2 py-1 font-medium">
              {t("settings.sections.externalControl.diagColFingerprint", {
                defaultValue: "Token fingerprint",
              })}
            </th>
            <th className="px-2 py-1 font-medium">
              {t("settings.sections.externalControl.diagColUserAgent", {
                defaultValue: "User-Agent",
              })}
            </th>
            <th className="px-2 py-1 font-medium">
              {t("settings.sections.externalControl.diagColRetry", {
                defaultValue: "Retry (s)",
              })}
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/50">
          {events.map((ev, idx) => (
            <tr key={`${ev.timestamp}-${ev.status}-${idx}`} data-testid={`external-control-diag-row-${idx}`}>
              <td className="whitespace-nowrap px-2 py-1 font-mono">{formatDiagTime(ev.timestamp)}</td>
              <td className="whitespace-nowrap px-2 py-1 font-mono font-medium">{ev.status}</td>
              <td className="whitespace-nowrap px-2 py-1 font-mono">{ev.tokenFingerprint || "—"}</td>
              <td className="max-w-[180px] truncate px-2 py-1" title={ev.userAgent}>
                {ev.userAgent || "—"}
              </td>
              <td className="whitespace-nowrap px-2 py-1 font-mono">{ev.retryAfterSecs}s</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function ExternalControlDiagnosticsCard({
  loadEnabled = true,
}: ExternalControlDiagnosticsCardProps) {
  const { t } = useTranslation()
  const [snapshot, setSnapshot] = useState<McpAuthDiagnosticsSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadDiagnostics = useCallback(async () => {
    setLoading(true)
    try {
      const next = await getMcpAuthDiagnostics()
      if (!mountedRef.current) return
      setSnapshot(next)
      setError(null)
    } catch (err: unknown) {
      if (!mountedRef.current) return
      setError(toErrorMessage(err))
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!loadEnabled) return
    void loadDiagnostics()
  }, [loadDiagnostics, loadEnabled])

  const handleClearBackoff = useCallback(async () => {
    if (clearing) return
    setClearing(true)
    setError(null)
    setFeedback(null)
    try {
      const res = await clearMcpAuthBackoff()
      if (!mountedRef.current) return
      setFeedback(
        t("settings.sections.externalControl.diagClearedFeedback", {
          defaultValue: "Cleared {{buckets}} backoff bucket(s) and {{events}} diagnostic event(s).",
          buckets: res.clearedBuckets,
          events: res.clearedEvents,
        }),
      )
      await loadDiagnostics()
    } catch (err: unknown) {
      if (!mountedRef.current) return
      setError(toErrorMessage(err))
    } finally {
      if (mountedRef.current) setClearing(false)
    }
  }, [clearing, loadDiagnostics, t])

  const events = snapshot?.events ?? []

  return (
    <div
      data-testid="external-control-diagnostics-card"
      className="space-y-3 rounded-lg border border-border/60 p-4 text-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex items-center gap-1.5 text-sm font-medium">
            <ShieldAlert className="h-4 w-4 text-primary" aria-hidden="true" />
            <span>
              {t("settings.sections.externalControl.diagTitle", {
                defaultValue: "Auth rejection diagnostics (last 20)",
              })}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            {t("settings.sections.externalControl.diagSummary", {
              defaultValue: "Active backoff buckets: {{buckets}} · Max retry-after: {{seconds}}s",
              buckets: snapshot?.activeBackoffBuckets ?? 0,
              seconds: snapshot?.maxRetryAfterSecs ?? 0,
            })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2 text-xs"
            disabled={loading}
            onClick={() => void loadDiagnostics()}
            data-testid="external-control-diag-refresh"
          >
            <RefreshCw className={`mr-1 h-3 w-3 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
            {t("settings.sections.externalControl.diagRefreshBtn", { defaultValue: "Refresh" })}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="h-7 px-2 text-xs"
            disabled={clearing}
            onClick={() => void handleClearBackoff()}
            data-testid="external-control-diag-clear"
          >
            <Trash2 className="mr-1 h-3 w-3" aria-hidden="true" />
            {t("settings.sections.externalControl.diagClearBtn", {
              defaultValue: "Clear backoff buckets",
            })}
          </Button>
        </div>
      </div>

      {feedback ? (
        <p
          role="status"
          data-testid="external-control-diag-feedback"
          className="rounded border border-success/40 bg-success/10 px-2.5 py-1.5 text-[0.6875rem] text-success-foreground"
        >
          {feedback}
        </p>
      ) : null}

      {error ? (
        <p
          role="alert"
          data-testid="external-control-diag-error"
          className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[0.6875rem] text-destructive"
        >
          {error}
        </p>
      ) : null}

      <DiagnosticsEventsTable events={events} />
    </div>
  )
}
