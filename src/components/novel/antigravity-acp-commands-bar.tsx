// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * 渲染 ACP 服务端推送的 `availableCommands` 快捷斜杠命令条与一键 `/compact` 按钮。
 *
 * 交互约束：
 * - 一键 `/compact` 直接发送 `"/compact"` 压缩当前会话上下文（且不附加选中文档/草稿上下文）。
 * - 其余斜杠命令点击后仅回填 `/<name> ` 到输入框并聚焦（不静默自动发送），保持人工可控。
 */

import { memo, useMemo, useState } from "react"
import type { TFunction } from "i18next"
import { AlertTriangle, Minimize2, Terminal } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { AcpAvailableCommand, AcpUsageStats } from "@/lib/antigravity-acp-client"
import { computeContextWindowFill } from "./antigravity-acp-context-helpers"

const COLLAPSED_COMMANDS_LIMIT = 6

function normalizeSlashCommandName(raw: string): string {
  return raw.trim().replace(/^\/+/, "")
}

export interface AntigravityAcpCommandsBarProps {
  activeSessionId: string | null
  availableCommands: readonly AcpAvailableCommand[]
  lastUsage?: AcpUsageStats | null
  cumulativeUsage?: AcpUsageStats | null
  contextWindowUsed?: number | null
  contextWindowSize?: number | null
  disabled: boolean
  onCompact: () => void
  onSelectCommand: (prefillText: string) => void
  t: TFunction
}

export const AntigravityAcpCommandsBar = memo(function AntigravityAcpCommandsBar({
  activeSessionId,
  availableCommands,
  lastUsage,
  cumulativeUsage,
  contextWindowUsed,
  contextWindowSize,
  disabled,
  onCompact,
  onSelectCommand,
  t,
}: AntigravityAcpCommandsBarProps) {
  const [commandsExpanded, setCommandsExpanded] = useState(false)
  const { compactCommand, otherCommands } = useMemo(() => {
    let foundCompact: { name: string; description?: string } | null = null
    const others: Array<{ name: string; description?: string }> = []
    const seen = new Set<string>()

    for (const cmd of availableCommands) {
      const normalized = normalizeSlashCommandName(cmd.name)
      if (!normalized) continue
      const lower = normalized.toLowerCase()
      if (seen.has(lower)) continue
      seen.add(lower)
      if (lower === "compact") {
        foundCompact = { name: normalized, description: cmd.description ?? undefined }
      } else {
        others.push({ name: normalized, description: cmd.description ?? undefined })
      }
    }

    return { compactCommand: foundCompact, otherCommands: others }
  }, [availableCommands])

  const contextFill = useMemo(
    () =>
      computeContextWindowFill(
        lastUsage,
        cumulativeUsage,
        undefined,
        contextWindowSize != null
          ? { used: contextWindowUsed ?? null, size: contextWindowSize }
          : null,
      ),
    [contextWindowSize, contextWindowUsed, cumulativeUsage, lastUsage],
  )

  if (!activeSessionId) return null

  const compactTitle =
    compactCommand?.description || t("antigravityAcp.commands.compactTooltip")
  const shouldNudgeCompact = Boolean(contextFill && contextFill.level !== "normal")
  const hasHiddenCommands = otherCommands.length > COLLAPSED_COMMANDS_LIMIT
  const visibleCommands =
    hasHiddenCommands && !commandsExpanded
      ? otherCommands.slice(0, COLLAPSED_COMMANDS_LIMIT)
      : otherCommands

  return (
    <div
      data-testid="acp-available-commands-bar"
      className="flex flex-wrap items-center gap-1.5 text-xs"
    >
      <Button
        type="button"
        variant={shouldNudgeCompact ? "secondary" : compactCommand ? "secondary" : "outline"}
        size="sm"
        disabled={disabled}
        title={compactTitle}
        data-testid="acp-one-click-compact-btn"
        data-command-advertised={compactCommand ? "true" : "false"}
        data-compact-nudge={shouldNudgeCompact ? contextFill?.level : "none"}
        className={
          shouldNudgeCompact
            ? "h-6 shrink-0 gap-1 border border-warning/60 bg-warning/15 px-2 text-[0.6875rem] font-medium text-warning-foreground hover:bg-warning/25"
            : "h-6 shrink-0 gap-1 px-2 text-[0.6875rem] font-medium"
        }
        onClick={onCompact}
      >
        <Minimize2 className="h-3 w-3" aria-hidden="true" />
        <span>{t("antigravityAcp.commands.compactBtn")}</span>
      </Button>

      {contextFill && (
        <span
          data-testid="acp-context-fill-meter"
          data-fill-level={contextFill.level}
          className={`inline-flex h-6 items-center gap-1 rounded px-2 font-mono text-[0.625rem] ${
            contextFill.level === "critical"
              ? "border border-destructive/40 bg-destructive/10 text-destructive"
              : contextFill.level === "warn"
                ? "border border-warning/50 bg-warning/15 text-warning-foreground"
                : "bg-muted text-muted-foreground"
          }`}
        >
          {shouldNudgeCompact && <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />}
          <span>
            {t("antigravityAcp.commands.contextFillMeter", {
              percent: contextFill.percent,
              used: contextFill.usedLabel,
              window: contextFill.windowLabel,
            })}
          </span>
          {shouldNudgeCompact && (
            <span data-testid="acp-compact-nudge-badge" className="font-sans font-medium">
              · {t("antigravityAcp.commands.compactNudge")}
            </span>
          )}
        </span>
      )}

      {otherCommands.length > 0 && (
        <div
          data-testid="acp-available-commands-list"
          aria-label={t("antigravityAcp.commands.listLabel")}
          className="flex min-w-0 flex-wrap items-center gap-1"
        >
          <span className="inline-flex items-center gap-1 text-[0.6875rem] text-muted-foreground">
            <Terminal className="h-3 w-3" aria-hidden="true" />
            <span>{t("antigravityAcp.commands.availableLabel")}</span>
          </span>
          {visibleCommands.map((cmd) => (
            <button
              key={cmd.name}
              type="button"
              disabled={disabled}
              title={cmd.description || `/${cmd.name}`}
              data-testid={`acp-command-chip-${cmd.name.toLowerCase()}`}
              onClick={() => onSelectCommand(`/${cmd.name} `)}
              className="inline-flex h-6 items-center rounded-md border border-border/70 bg-muted/40 px-2 font-mono text-[0.6875rem] text-foreground transition-colors hover:border-primary/50 hover:bg-primary/10 disabled:pointer-events-none disabled:opacity-50"
            >
              /{cmd.name}
            </button>
          ))}
          {hasHiddenCommands && (
            <button
              type="button"
              onClick={() => setCommandsExpanded((prev) => !prev)}
              data-testid="acp-commands-expand-btn"
              className="inline-flex h-6 items-center rounded-md border border-border/60 bg-background px-2 text-[0.6875rem] text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
            >
              {commandsExpanded
                ? t("antigravityAcp.commands.collapseBtn")
                : t("antigravityAcp.commands.expandMoreBtn", {
                    count: otherCommands.length - COLLAPSED_COMMANDS_LIMIT,
                  })}
            </button>
          )}
        </div>
      )}
    </div>
  )
})
