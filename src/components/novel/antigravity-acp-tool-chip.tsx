// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Rich ACP tool-call chip renderer with status icons, steward domain badge,
 * input/output preview, and structured inline diff viewer.
 */

import { memo } from "react"
import type { TFunction } from "i18next"
import { CheckCircle2, FileDiff, FileText, GitFork, Image, Loader2, Wrench, XCircle } from "lucide-react"
import { Button } from "@/components/ui/button"
import type {
  AcpConfigOption,
  AcpRoleSlotId,
  AcpToolCallDiff,
} from "@/lib/antigravity-acp-client"
import { isReviewerForbiddenMode } from "@/lib/antigravity-acp-allround-client"
import type {
  AcpTranscriptAttachments,
  AcpTranscriptTool,
} from "@/stores/antigravity-acp-store-helpers"
import {
  classifyStewardToolCall,
  resolveStewardDomainI18nKey,
} from "./antigravity-acp-view-helpers"

const ACP_FALLBACK_MODES = ["default", "plan", "accept-edits", "auto"] as const

function ToolStatusIcon({ status }: { status: string }) {
  const lower = status.toLowerCase()
  if (lower === "completed" || lower === "success" || lower === "succeeded") {
    return <CheckCircle2 className="h-3 w-3 shrink-0 text-success-foreground" aria-hidden="true" />
  }
  if (lower === "failed" || lower === "error" || lower === "rejected" || lower === "cancelled") {
    return <XCircle className="h-3 w-3 shrink-0 text-destructive" aria-hidden="true" />
  }
  if (lower === "in_progress" || lower === "running" || lower === "pending") {
    return <Loader2 className="h-3 w-3 shrink-0 animate-spin text-primary" aria-hidden="true" />
  }
  return <Wrench className="h-3 w-3 shrink-0" aria-hidden="true" />
}

function renderPrefixedDiffLines(text: string, prefix: "-" | "+"): string {
  return text
    .split(/\r?\n/)
    .map((line) => `${prefix} ${line}`)
    .join("\n")
}

function AcpStewardBadge({
  domain,
  t,
}: {
  domain: NonNullable<ReturnType<typeof classifyStewardToolCall>>["domain"]
  t: TFunction
}) {
  return (
    <span
      data-testid={`acp-tool-steward-domain-${domain}`}
      className="rounded bg-background/80 px-1 py-0.2 font-sans text-[0.625rem] font-medium text-primary"
    >
      {t(resolveStewardDomainI18nKey(domain))}
    </span>
  )
}

function AcpToolDiffBlock({ toolId, diff }: { toolId: string; diff: AcpToolCallDiff }) {
  return (
    <div
      data-testid={`acp-tool-diff-${toolId}`}
      className="space-y-1 rounded border border-border/60 bg-background/90 p-1.5"
    >
      <div className="flex items-center gap-1 font-sans text-[0.625rem] font-medium text-foreground">
        <FileDiff className="h-3 w-3 text-primary" aria-hidden="true" />
        <span className="truncate font-mono">{diff.path}</span>
      </div>
      {diff.oldText !== null && diff.oldText.length > 0 && (
        <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-all rounded bg-destructive/10 p-1 text-destructive">
          {renderPrefixedDiffLines(diff.oldText, "-")}
        </pre>
      )}
      {diff.newText !== null && diff.newText.length > 0 && (
        <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-all rounded bg-success/10 p-1 text-success-foreground">
          {renderPrefixedDiffLines(diff.newText, "+")}
        </pre>
      )}
    </div>
  )
}

function AcpToolDetailBody({ tool }: { tool: AcpTranscriptTool }) {
  return (
    <div className="space-y-1.5 border-t border-border/50 p-2 font-mono text-[0.625rem] text-muted-foreground">
      {tool.kind && (
        <div>
          <span className="font-sans font-medium text-foreground">kind:</span> {tool.kind}
        </div>
      )}
      {tool.locations && tool.locations.length > 0 && (
        <div>
          <span className="font-sans font-medium text-foreground">locations:</span>{" "}
          {tool.locations.join(", ")}
        </div>
      )}
      {tool.diff && <AcpToolDiffBlock toolId={tool.id} diff={tool.diff} />}
      {tool.rawInput && (
        <div>
          <div className="font-sans font-medium text-foreground">input:</div>
          <pre className="mt-0.5 max-h-28 overflow-auto whitespace-pre-wrap break-all rounded bg-background/80 p-1">
            {tool.rawInput}
          </pre>
        </div>
      )}
      {tool.rawOutput && (
        <div>
          <div className="font-sans font-medium text-foreground">output:</div>
          <pre className="mt-0.5 max-h-28 overflow-auto whitespace-pre-wrap break-all rounded bg-background/80 p-1">
            {tool.rawOutput}
          </pre>
        </div>
      )}
    </div>
  )
}

export interface AcpToolCallChipProps {
  tool: AcpTranscriptTool
  t: TFunction
}

export const AcpToolCallChip = memo(function AcpToolCallChip({
  tool,
  t,
}: AcpToolCallChipProps) {
  const stewardMeta = classifyStewardToolCall(tool.title, tool.rawInput)
  const hasDetails = Boolean(
    tool.kind ||
      tool.rawInput ||
      tool.rawOutput ||
      tool.diff ||
      tool.locations?.length,
  )
  const chipClass = stewardMeta?.isWrite
    ? "inline-flex items-center gap-1 rounded border border-primary/30 bg-primary/10 px-2 py-0.5 font-mono text-[0.6875rem] text-foreground"
    : "inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 font-mono text-[0.6875rem] text-muted-foreground"

  if (!hasDetails) {
    return (
      <span className={chipClass}>
        <ToolStatusIcon status={tool.status} />
        {stewardMeta && <AcpStewardBadge domain={stewardMeta.domain} t={t} />}
        {tool.title} · {tool.status}
      </span>
    )
  }

  return (
    <details
      data-testid={`acp-tool-detail-${tool.id}`}
      className="max-w-full rounded border border-border/60 bg-muted/40 text-[0.6875rem]"
    >
      <summary className={`${chipClass} cursor-pointer select-none`}>
        <ToolStatusIcon status={tool.status} />
        {stewardMeta && <AcpStewardBadge domain={stewardMeta.domain} t={t} />}
        {tool.diff && <FileDiff className="h-3 w-3 shrink-0 text-primary" aria-hidden="true" />}
        <span>
          {tool.title} · {tool.status}
        </span>
      </summary>
      <AcpToolDetailBody tool={tool} />
    </details>
  )
})

export const AcpUserAttachmentPills = memo(function AcpUserAttachmentPills({
  itemId,
  role,
  attachments,
}: {
  itemId: string
  role: "user" | "assistant" | "system"
  attachments?: AcpTranscriptAttachments
}) {
  if (role !== "user") return null
  const imageNames = attachments?.imageNames ?? []
  const fileNames = attachments?.fileNames ?? []
  if (imageNames.length === 0 && fileNames.length === 0) return null
  return (
    <div
      data-testid={`acp-msg-attachments-${itemId}`}
      className="mb-1.5 flex flex-wrap items-center gap-1 text-[0.625rem]"
    >
      {imageNames.map((name, idx) => (
        <span
          key={`img-${idx}-${name}`}
          className="inline-flex items-center gap-1 rounded border border-primary/35 bg-primary/10 px-1.5 py-0.5 font-mono text-foreground"
        >
          <Image className="h-2.5 w-2.5 text-primary" aria-hidden="true" />
          <span>{name}</span>
        </span>
      ))}
      {fileNames.map((name, idx) => (
        <span
          key={`file-${idx}-${name}`}
          className="inline-flex items-center gap-1 rounded border border-border/70 bg-background/70 px-1.5 py-0.5 font-mono text-muted-foreground"
        >
          <FileText className="h-2.5 w-2.5 text-primary" aria-hidden="true" />
          <span>@{name}</span>
        </span>
      ))}
    </div>
  )
})

function AcpSessionMetaBadges({
  currentMode,
  usageLabel,
  showForkButton,
  busy,
  prompting,
  onForkSession,
  t,
}: {
  currentMode?: string | null
  usageLabel: string | null
  showForkButton: boolean
  busy: boolean
  prompting: boolean
  onForkSession?: () => void
  t: TFunction
}) {
  if (!currentMode && !usageLabel && !showForkButton) return null
  return (
    <div className="flex flex-wrap items-center gap-2 text-[0.6875rem] text-muted-foreground">
      {currentMode && (
        <span
          data-testid="acp-current-mode-badge"
          className="rounded bg-primary/10 px-2 py-0.5 font-mono text-[0.625rem] font-medium text-primary"
        >
          {t("antigravityAcp.modeBadge", { mode: currentMode })}
        </span>
      )}
      {usageLabel && (
        <span
          data-testid="acp-cumulative-usage-badge"
          className="rounded bg-muted px-2 py-0.5 font-mono text-[0.625rem]"
        >
          {usageLabel}
        </span>
      )}
      {showForkButton && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-6 gap-1 px-2 text-[0.6875rem]"
          disabled={busy || prompting}
          onClick={onForkSession}
          data-testid="acp-fork-session-btn"
        >
          <GitFork className="h-3 w-3" aria-hidden="true" />
          <span>{t("antigravityAcp.allround.forkSessionBtn")}</span>
        </Button>
      )}
    </div>
  )
}

export const AcpSessionConfigBar = memo(function AcpSessionConfigBar({
  activeSessionId,
  activeSlot,
  busy,
  configOptions,
  currentMode,
  handleConfigChange,
  onForkSession,
  onSetMode,
  prompting,
  supportsForkSession,
  t,
  usageLabel,
}: {
  activeSessionId: string | null
  activeSlot?: AcpRoleSlotId
  busy: boolean
  configOptions: AcpConfigOption[]
  currentMode?: string | null
  handleConfigChange: (configId: string, value: string) => Promise<void>
  onForkSession?: () => void
  onSetMode?: (modeId: string) => void
  prompting: boolean
  supportsForkSession?: boolean
  t: TFunction
  usageLabel: string | null
}) {
  if (!activeSessionId) return null
  const hasModeConfigOption = configOptions.some((opt) => opt.id.trim().toLowerCase() === "mode")
  const showFallbackModeSelect = Boolean(onSetMode && !hasModeConfigOption)
  const showForkButton = Boolean(onForkSession && supportsForkSession !== false)
  const hasAnyControl =
    configOptions.length > 0 || Boolean(currentMode) || Boolean(usageLabel) || showFallbackModeSelect || showForkButton
  if (!hasAnyControl) return null

  const isModeBlocked = (val: string) => activeSlot === "reviewer" && isReviewerForbiddenMode(val)

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border/60 px-3 py-2 text-xs"
      data-testid="acp-config-options"
    >
      <div className="flex flex-wrap items-center gap-3">
        {configOptions.map((opt) => {
          const isModeOpt = opt.id.trim().toLowerCase() === "mode"
          return (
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
                  <option key={choice.value} value={choice.value} disabled={isModeOpt && isModeBlocked(choice.value)}>
                    {choice.name}
                  </option>
                ))}
              </select>
            </label>
          )
        })}
        {showFallbackModeSelect && (
          <label className="flex items-center gap-2">
            <span className="font-medium text-muted-foreground">
              {t("antigravityAcp.allround.modeLabel")}
            </span>
            <select
              value={currentMode ?? "default"}
              onChange={(e) => onSetMode?.(e.target.value)}
              disabled={prompting || busy}
              className="rounded border border-border bg-background px-2 py-1 text-xs"
              data-testid="acp-mode-select"
            >
              {ACP_FALLBACK_MODES.map((mode) => (
                <option key={mode} value={mode} disabled={isModeBlocked(mode)}>
                  {mode}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <AcpSessionMetaBadges
        currentMode={currentMode}
        usageLabel={usageLabel}
        showForkButton={showForkButton}
        busy={busy}
        prompting={prompting}
        onForkSession={onForkSession}
        t={t}
      />
    </div>
  )
})
