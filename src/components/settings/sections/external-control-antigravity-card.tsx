// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useCallback, useState } from "react"
import { useTranslation } from "react-i18next"
import { Check, Copy, Download, Loader2, RefreshCw, ShieldCheck } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { McpToolProfile, WriterPluginStatus } from "@/lib/antigravity-acp-client"
import type { AntigravityMcpConfigWriteResult } from "@/commands/mcp-server"
import {
  SCHEME_B_DRAFT_FIRST_PRETOOL_HOOK_SNIPPET,
  SCHEME_B_REVIEWER_ALLOWLIST_SNIPPET,
} from "@/components/novel/antigravity-acp-ecosystem-helpers"
import { logger, toErrorMessage } from "@/lib/utils"
import { ANTIGRAVITY_PROFILE_META } from "./use-external-control"

function AntigravityStatusBanners({
  hasStatus,
  running,
  antigravityCopyWarning,
  writeConfigResult,
  writeConfigError,
}: {
  hasStatus: boolean
  running: boolean
  antigravityCopyWarning: "stopped_and_masked" | "masked" | null
  writeConfigResult: AntigravityMcpConfigWriteResult | null
  writeConfigError: string | null
}) {
  const { t } = useTranslation()

  return (
    <>
      {hasStatus && !running ? (
        <p
          role="status"
          data-testid="external-control-antigravity-stopped-hint"
          className="rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs text-warning-foreground"
        >
          {t("settings.sections.externalControl.antigravityMcpStoppedHint", {
            defaultValue:
              "External Control is currently stopped. Enable Allow external control above before connecting Antigravity.",
          })}
        </p>
      ) : null}
      {antigravityCopyWarning ? (
        <p
          role="status"
          data-testid="external-control-antigravity-copy-warning"
          className="rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs text-warning-foreground"
        >
          {antigravityCopyWarning === "stopped_and_masked"
            ? t("settings.sections.externalControl.antigravityCopyWarnStoppedAndMasked", {
                defaultValue:
                  "Copied snippet with placeholder <YOUR_BEARER_TOKEN> while the server is stopped. Start the server above and use Write Global mcp_config.json so the backend fills the token safely.",
              })
            : t("settings.sections.externalControl.antigravityCopyWarnMasked", {
                defaultValue:
                  "Copied snippet with placeholder <YOUR_BEARER_TOKEN> (plaintext Bearer tokens stay out of the UI). Use Write Global mcp_config.json so the backend writes the token directly.",
              })}
        </p>
      ) : null}
      {writeConfigResult ? (
        <p
          role="status"
          data-testid="external-control-antigravity-write-result"
          className="rounded-md border border-success/40 bg-success/10 px-2.5 py-1.5 text-xs text-success-foreground"
        >
          {t("settings.sections.externalControl.antigravityMcpWriteSuccess", {
            defaultValue: "Wrote Antigravity config ({{profile}}) to {{path}}.",
            path: writeConfigResult.configPath,
            profile: writeConfigResult.profile,
          })}
        </p>
      ) : null}
      {writeConfigError ? (
        <p
          role="alert"
          data-testid="external-control-antigravity-write-error"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
        >
          {writeConfigError}
        </p>
      ) : null}
    </>
  )
}

function AntigravitySingleProfileControls({
  antigravityProfile,
  onSelectProfile,
}: {
  antigravityProfile: McpToolProfile
  onSelectProfile: (profile: McpToolProfile) => void
}) {
  const { t } = useTranslation()

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <label
          htmlFor="external-control-antigravity-profile"
          className="font-medium text-muted-foreground"
        >
          {t("settings.sections.externalControl.antigravityProfileLabel", {
            defaultValue: "MCP tool profile (serverUrl profile)",
          })}
        </label>
        <select
          id="external-control-antigravity-profile"
          value={antigravityProfile}
          onChange={(e) => onSelectProfile(e.target.value as McpToolProfile)}
          data-testid="external-control-antigravity-profile"
          className="rounded border border-border bg-background px-2 py-1 text-xs"
        >
          <option value="full-legacy">
            {t("settings.sections.externalControl.antigravityProfileFullLegacy", {
              defaultValue: "Full legacy (98 tools · ?profile=full-legacy)",
            })}
          </option>
          <option value="writer-sub">
            {t("settings.sections.externalControl.antigravityProfileWriterSub", {
              defaultValue: "Recommended: Writer compact (83 tools · ?profile=writer-sub)",
            })}
          </option>
          <option value="reviewer">
            {t("settings.sections.externalControl.antigravityProfileReviewer", {
              defaultValue: "Reviewer (59 tools · ?profile=reviewer)",
            })}
          </option>
          <option value="architect">
            {t("settings.sections.externalControl.antigravityProfileArchitect", {
              defaultValue: "Architect / outline (74 tools · ?profile=architect)",
            })}
          </option>
        </select>
      </div>
      <div
        data-testid="external-control-antigravity-profile-desc"
        className="flex flex-wrap items-start gap-2 rounded-md border border-border/60 bg-muted/30 px-2.5 py-2 text-xs text-muted-foreground"
      >
        <span
          data-testid="external-control-antigravity-profile-count"
          className="inline-flex shrink-0 items-center rounded bg-background px-1.5 py-0.5 font-medium text-foreground ring-1 ring-border"
        >
          {t("settings.sections.externalControl.antigravityProfileToolCount", {
            count: ANTIGRAVITY_PROFILE_META[antigravityProfile].toolCount,
            defaultValue: `${ANTIGRAVITY_PROFILE_META[antigravityProfile].toolCount} tools`,
          })}
        </span>
        <span className="min-w-0 flex-1 leading-relaxed">
          {t(ANTIGRAVITY_PROFILE_META[antigravityProfile].descKey, {
            defaultValue: ANTIGRAVITY_PROFILE_META[antigravityProfile].descFallback,
          })}
        </span>
      </div>
    </>
  )
}

function AntigravityProfileSnippetSection({
  antigravityProfile,
  antigravityDualProfile,
  antigravityMcpSnippet,
  hasStatus,
  running,
  antigravityCopyWarning,
  writeConfigResult,
  writeConfigError,
  onSelectProfile,
  onSelectDualProfile,
}: {
  antigravityProfile: McpToolProfile
  antigravityDualProfile: boolean
  antigravityMcpSnippet: string
  hasStatus: boolean
  running: boolean
  antigravityCopyWarning: "stopped_and_masked" | "masked" | null
  writeConfigResult: AntigravityMcpConfigWriteResult | null
  writeConfigError: string | null
  onSelectProfile: (profile: McpToolProfile) => void
  onSelectDualProfile: (dual: boolean) => void
}) {
  const { t } = useTranslation()

  return (
    <>
      <div
        role="group"
        aria-label={t("settings.sections.externalControl.antigravityConfigModeLabel", {
          defaultValue: "Antigravity MCP configuration mode",
        })}
        className="flex flex-wrap items-center gap-2 text-xs"
      >
        <Button
          type="button"
          variant={!antigravityDualProfile ? "secondary" : "outline"}
          size="sm"
          aria-pressed={!antigravityDualProfile}
          className="h-7 px-2.5 text-xs"
          data-testid="external-control-antigravity-mode-single"
          onClick={() => onSelectDualProfile(false)}
        >
          {t("settings.sections.externalControl.antigravityModeSingle", {
            defaultValue: "Single server (niko-buddy)",
          })}
        </Button>
        <Button
          type="button"
          variant={antigravityDualProfile ? "secondary" : "outline"}
          size="sm"
          aria-pressed={antigravityDualProfile}
          className="h-7 px-2.5 text-xs"
          data-testid="external-control-antigravity-mode-dual"
          onClick={() => onSelectDualProfile(true)}
        >
          {t("settings.sections.externalControl.antigravityModeDual", {
            defaultValue: "Recommended: Dual-profile isolation (writer + reviewer)",
          })}
        </Button>
      </div>
      {antigravityDualProfile ? (
        <div
          data-testid="external-control-antigravity-dual-desc"
          className="flex flex-wrap items-start gap-2 rounded-md border border-primary/40 bg-primary/5 px-2.5 py-2 text-xs text-muted-foreground"
        >
          <span className="inline-flex shrink-0 items-center rounded bg-background px-1.5 py-0.5 font-medium text-foreground ring-1 ring-border">
            {t("settings.sections.externalControl.antigravityDualBadge", {
              defaultValue: "writer-sub (83) + reviewer (59)",
            })}
          </span>
          <span className="min-w-0 flex-1 leading-relaxed">
            {t("settings.sections.externalControl.antigravityDualDesc", {
              defaultValue:
                "Registers both niko-buddy-writer (?profile=writer-sub, draft-safe writes) and niko-buddy-reviewer (?profile=reviewer, isolated read-only review + draft.record_review) in global mcp_config.json, matching the niko-buddy-writer plugin handoff protocol. Rotating the Bearer token updates both entries automatically.",
            })}
          </span>
        </div>
      ) : (
        <AntigravitySingleProfileControls
          antigravityProfile={antigravityProfile}
          onSelectProfile={onSelectProfile}
        />
      )}
      <pre
        className="overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-xs"
        data-testid="external-control-antigravity-snippet"
      >
        {antigravityMcpSnippet}
      </pre>
      <AntigravityStatusBanners
        hasStatus={hasStatus}
        running={running}
        antigravityCopyWarning={antigravityCopyWarning}
        writeConfigResult={writeConfigResult}
        writeConfigError={writeConfigError}
      />
      <p className="text-xs text-muted-foreground">
        {t("settings.sections.externalControl.antigravityMcpPathHint", {
          defaultValue:
            "Writes to %USERPROFILE%\\.gemini\\config\\mcp_config.json (Windows global) or ~/.gemini/config/mcp_config.json (macOS/Linux global) directly from backend storage, or paste the snippet manually and replace <YOUR_BEARER_TOKEN>. Never commit a workspace mcp_config.json containing a Bearer token to Git.",
        })}
      </p>
    </>
  )
}

function WriterPluginFeedbackBanners({
  projectPath,
  writerPluginStatus,
  pluginFeedback,
  pluginError,
}: {
  projectPath: string | null
  writerPluginStatus: WriterPluginStatus | null
  pluginFeedback: string | null
  pluginError: string | null
}) {
  const { t } = useTranslation()

  return (
    <>
      {!projectPath ? (
        <p
          role="status"
          data-testid="external-control-writer-plugin-no-project-hint"
          className="text-xs text-muted-foreground"
        >
          {t("settings.sections.externalControl.writerPluginNoProjectHint", {
            defaultValue:
              "Open a novel project first to sync project-level writer agent config.",
          })}
        </p>
      ) : null}
      {writerPluginStatus?.parentCodeRepoWarning ? (
        <p
          role="status"
          data-testid="external-control-writer-plugin-repo-warning"
          className="rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs text-warning-foreground"
        >
          {writerPluginStatus.parentCodeRepoWarning}
        </p>
      ) : null}
      {pluginFeedback ? (
        <p
          role="status"
          aria-live="polite"
          data-testid="external-control-writer-plugin-feedback"
          className="rounded-md border border-success/40 bg-success/10 px-2.5 py-1.5 text-xs text-success-foreground"
        >
          {pluginFeedback}
        </p>
      ) : null}
      {pluginError ? (
        <p
          role="status"
          aria-live="polite"
          data-testid="external-control-writer-plugin-error"
          className="rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs text-warning-foreground"
        >
          {pluginError}
        </p>
      ) : null}
    </>
  )
}

function ExternalControlWriterPluginRow({
  projectPath,
  writerPluginStatus,
  includeClaudeMd,
  pluginSyncBusy,
  pluginGlobalBusy,
  pluginFeedback,
  pluginError,
  onIncludeClaudeMdChange,
  onSyncProjectWriterPlugin,
  onInstallGlobalWriterPlugin,
}: {
  projectPath: string | null
  writerPluginStatus: WriterPluginStatus | null
  includeClaudeMd: boolean
  pluginSyncBusy: boolean
  pluginGlobalBusy: boolean
  pluginFeedback: string | null
  pluginError: string | null
  onIncludeClaudeMdChange: (next: boolean) => void
  onSyncProjectWriterPlugin: () => void
  onInstallGlobalWriterPlugin: () => void
}) {
  const { t } = useTranslation()

  return (
    <div
      data-testid="external-control-writer-plugin-row"
      className="space-y-2 border-t border-border/60 pt-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">
            {t("settings.sections.externalControl.writerPluginTitle", {
              defaultValue: "Declarative Writer Agent Plugin (Project Sync / Disabled Global)",
            })}
          </span>
          {writerPluginStatus ? (
            <span
              role="status"
              data-testid="external-control-writer-plugin-state"
              className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] ${
                writerPluginStatus.projectState === "synced"
                  ? "bg-success/15 text-success-foreground"
                  : writerPluginStatus.projectState === "needs_update"
                    ? "border border-warning/50 bg-warning/15 text-warning-foreground"
                    : "bg-muted text-muted-foreground"
              }`}
            >
              {writerPluginStatus.projectState === "synced"
                ? t("settings.sections.externalControl.writerPluginStateSynced", {
                    defaultValue: "Project synced",
                  })
                : writerPluginStatus.projectState === "needs_update"
                  ? t("settings.sections.externalControl.writerPluginStateNeedsUpdate", {
                      defaultValue: "Update available",
                    })
                  : t("settings.sections.externalControl.writerPluginStateNotSynced", {
                      defaultValue: "Not synced",
                    })}
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2 text-xs"
            disabled={!projectPath || pluginSyncBusy}
            title={
              !projectPath
                ? t("settings.sections.externalControl.writerPluginNoProjectHint", {
                    defaultValue:
                      "Open a novel project first to sync project-level writer agent config.",
                  })
                : undefined
            }
            onClick={onSyncProjectWriterPlugin}
            data-testid="external-control-sync-writer-plugin"
          >
            {pluginSyncBusy ? (
              <>
                <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
                {t("settings.sections.externalControl.writerPluginSyncing", {
                  defaultValue: "Syncing...",
                })}
              </>
            ) : (
              <>
                <RefreshCw className="mr-1 h-3 w-3" aria-hidden="true" />
                {t("settings.sections.externalControl.writerPluginSyncBtn", {
                  defaultValue: "Sync Project Writer Agent Config",
                })}
              </>
            )}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            disabled={pluginGlobalBusy}
            onClick={onInstallGlobalWriterPlugin}
            data-testid="external-control-install-global-writer-plugin"
          >
            {pluginGlobalBusy ? (
              <>
                <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
                {t("settings.sections.externalControl.writerPluginInstallingGlobal", {
                  defaultValue: "Installing...",
                })}
              </>
            ) : (
              <>
                <Download className="mr-1 h-3 w-3" aria-hidden="true" />
                {t("settings.sections.externalControl.writerPluginInstallGlobalBtn", {
                  defaultValue: "Install Global Plugin (Disabled)",
                })}
              </>
            )}
          </Button>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
        <label className="flex min-h-6 cursor-pointer items-center gap-1.5">
          <input
            type="checkbox" className="h-4 w-4 shrink-0"
            checked={includeClaudeMd}
            disabled={!projectPath || pluginSyncBusy}
            onChange={(e) => onIncludeClaudeMdChange(e.target.checked)}
            data-testid="external-control-include-claude-md"
          />
          <span>
            {t("settings.sections.externalControl.writerPluginIncludeClaudeMd", {
              defaultValue: "Also write/update project CLAUDE.md mirror",
            })}
          </span>
        </label>
      </div>
      <WriterPluginFeedbackBanners
        projectPath={projectPath}
        writerPluginStatus={writerPluginStatus}
        pluginFeedback={pluginFeedback}
        pluginError={pluginError}
      />
    </div>
  )
}

function AntigravitySchemeBHardeningSection() {
  const { t } = useTranslation()
  const [copiedKey, setCopiedKey] = useState<"allowlist" | "hook" | null>(null)

  const handleCopySnippet = useCallback((kind: "allowlist" | "hook", text: string) => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopiedKey(kind)
        window.setTimeout(() => {
          setCopiedKey((prev) => (prev === kind ? null : prev))
        }, 1800)
      })
      .catch((err) => {
        logger.warn("ExternalControlAntigravityCard", "copy Scheme B snippet failed", {
          error: toErrorMessage(err),
        })
        setCopiedKey(null)
      })
  }, [])

  return (
    <details
      data-testid="external-control-antigravity-hardening-card"
      className="rounded-md border border-border/60 bg-background/60 px-3 py-2 text-xs"
    >
      <summary className="flex cursor-pointer items-center gap-1.5 font-medium text-foreground">
        <ShieldCheck className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
        <span>
          {t("settings.sections.externalControl.schemeBHardeningTitle", {
            defaultValue:
              "Scheme B Hardening: Read-only Reviewer Allowlist & Optional Draft-First PreToolUse Guard",
          })}
        </span>
      </summary>
      <div className="mt-2 space-y-2.5 text-[11px] text-muted-foreground">
        <p>
          {t("settings.sections.externalControl.schemeBHardeningHint", {
            defaultValue:
              "The niko-buddy-writer plugin stays 100% pure-declarative (.json/.md, zero scripts). If you run native Antigravity CLI/IDE (Scheme B) directly, you may optionally copy the read-only reviewer allowlist or filesystem PreToolUse guard below into your local .agents/ settings.",
          })}
        </p>
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              {t("settings.sections.externalControl.schemeBAllowlistLabel", {
                defaultValue: "1. Zero-prompt read-only reviewer allowlist (mcp(niko-buddy-reviewer/*))",
              })}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={() => handleCopySnippet("allowlist", SCHEME_B_REVIEWER_ALLOWLIST_SNIPPET)}
              data-testid="external-control-copy-scheme-b-allowlist"
            >
              {copiedKey === "allowlist" ? (
                <Check className="mr-1 h-3 w-3 text-success-foreground" aria-hidden="true" />
              ) : (
                <Copy className="mr-1 h-3 w-3" aria-hidden="true" />
              )}
              {copiedKey === "allowlist"
                ? t("settings.sections.externalControl.copied", { defaultValue: "Copied" })
                : t("settings.sections.externalControl.schemeBCopySnippet", { defaultValue: "Copy" })}
            </Button>
          </div>
          <pre className="overflow-x-auto rounded bg-muted px-2.5 py-1.5 font-mono text-[11px] text-foreground">
            {SCHEME_B_REVIEWER_ALLOWLIST_SNIPPET}
          </pre>
        </div>
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              {t("settings.sections.externalControl.schemeBPreToolHookLabel", {
                defaultValue: "2. Optional .agents/hooks.json PreToolUse Draft-first mechanical guard",
              })}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={() => handleCopySnippet("hook", SCHEME_B_DRAFT_FIRST_PRETOOL_HOOK_SNIPPET)}
              data-testid="external-control-copy-scheme-b-hook"
            >
              {copiedKey === "hook" ? (
                <Check className="mr-1 h-3 w-3 text-success-foreground" aria-hidden="true" />
              ) : (
                <Copy className="mr-1 h-3 w-3" aria-hidden="true" />
              )}
              {copiedKey === "hook"
                ? t("settings.sections.externalControl.copied", { defaultValue: "Copied" })
                : t("settings.sections.externalControl.schemeBCopySnippet", { defaultValue: "Copy" })}
            </Button>
          </div>
          <pre className="overflow-x-auto rounded bg-muted px-2.5 py-1.5 font-mono text-[11px] text-foreground">
            {SCHEME_B_DRAFT_FIRST_PRETOOL_HOOK_SNIPPET}
          </pre>
        </div>
      </div>
    </details>
  )
}

export interface ExternalControlAntigravityCardProps {
  hasProject: boolean
  projectPath: string | null
  hasStatus: boolean
  running: boolean
  copiedAntigravity: boolean
  antigravityProfile: McpToolProfile
  antigravityDualProfile: boolean
  antigravityMcpSnippet: string
  antigravityCopyWarning: "stopped_and_masked" | "masked" | null
  writeConfigBusy: boolean
  writeConfigResult: AntigravityMcpConfigWriteResult | null
  writeConfigError: string | null
  writerPluginStatus: WriterPluginStatus | null
  includeClaudeMd: boolean
  pluginSyncBusy: boolean
  pluginGlobalBusy: boolean
  pluginFeedback: string | null
  pluginError: string | null
  onSelectProfile: (profile: McpToolProfile) => void
  onSelectDualProfile: (dual: boolean) => void
  onWriteAntigravityConfig: () => void
  onCopyAntigravityConfig: () => void
  onOpenAntigravityAcp: () => void
  onIncludeClaudeMdChange: (next: boolean) => void
  onSyncProjectWriterPlugin: () => void
  onInstallGlobalWriterPlugin: () => void
}

export function ExternalControlAntigravityCard({
  hasProject,
  projectPath,
  hasStatus,
  running,
  copiedAntigravity,
  antigravityProfile,
  antigravityDualProfile,
  antigravityMcpSnippet,
  antigravityCopyWarning,
  writeConfigBusy,
  writeConfigResult,
  writeConfigError,
  writerPluginStatus,
  includeClaudeMd,
  pluginSyncBusy,
  pluginGlobalBusy,
  pluginFeedback,
  pluginError,
  onSelectProfile,
  onSelectDualProfile,
  onWriteAntigravityConfig,
  onCopyAntigravityConfig,
  onOpenAntigravityAcp,
  onIncludeClaudeMdChange,
  onSyncProjectWriterPlugin,
  onInstallGlobalWriterPlugin,
}: ExternalControlAntigravityCardProps) {
  const { t } = useTranslation()

  return (
    <div
      className="space-y-3 rounded-lg border border-border/60 bg-muted/15 p-4"
      data-testid="external-control-antigravity-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-medium">
            {t("settings.sections.externalControl.antigravityMcpTitle", {
              defaultValue: "Google Antigravity (Official MCP Integration)",
            })}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t("settings.sections.externalControl.antigravityMcpHint", {
              defaultValue:
                "Connect Antigravity App, CLI (agy), or IDE directly to Niko Buddy using your official Antigravity subscription and eligible models — zero credential extraction, no raw model proxy, following Google Antigravity's official MCP spec and Terms of Service.",
            })}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={writeConfigBusy}
            onClick={onWriteAntigravityConfig}
            data-testid="external-control-write-antigravity-mcp"
          >
            {writeConfigBusy ? (
              <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Download className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            )}
            {writeConfigBusy
              ? t("settings.sections.externalControl.antigravityMcpWriting", {
                  defaultValue: "Writing...",
                })
              : t("settings.sections.externalControl.antigravityMcpWrite", {
                  defaultValue: "Write Global mcp_config.json",
                })}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onCopyAntigravityConfig}
            data-testid="external-control-copy-antigravity-mcp"
          >
            <Copy className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {copiedAntigravity
              ? t("settings.sections.externalControl.copied", { defaultValue: "Copied" })
              : t("settings.sections.externalControl.antigravityMcpCopy", {
                  defaultValue: "Copy mcp_config.json",
                })}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={!hasProject}
            title={
              !hasProject
                ? t("settings.sections.externalControl.openAntigravityAcpRequiresProject", {
                    defaultValue:
                      "Create or open a novel project first before opening the Antigravity ACP Panel.",
                  })
                : undefined
            }
            onClick={onOpenAntigravityAcp}
            data-testid="external-control-open-acp"
          >
            {t("settings.sections.externalControl.openAntigravityAcp", {
              defaultValue: "Open Antigravity ACP Panel",
            })}
          </Button>
        </div>
      </div>
      {!hasProject ? (
        <p
          role="status"
          data-testid="external-control-open-acp-project-hint"
          className="text-xs text-muted-foreground"
        >
          {t("settings.sections.externalControl.openAntigravityAcpRequiresProject", {
            defaultValue:
              "Create or open a novel project first before opening the Antigravity ACP Panel.",
          })}
        </p>
      ) : null}
      <AntigravityProfileSnippetSection
        antigravityProfile={antigravityProfile}
        antigravityDualProfile={antigravityDualProfile}
        antigravityMcpSnippet={antigravityMcpSnippet}
        hasStatus={hasStatus}
        running={running}
        antigravityCopyWarning={antigravityCopyWarning}
        writeConfigResult={writeConfigResult}
        writeConfigError={writeConfigError}
        onSelectProfile={onSelectProfile}
        onSelectDualProfile={onSelectDualProfile}
      />
      <ExternalControlWriterPluginRow
        projectPath={projectPath}
        writerPluginStatus={writerPluginStatus}
        includeClaudeMd={includeClaudeMd}
        pluginSyncBusy={pluginSyncBusy}
        pluginGlobalBusy={pluginGlobalBusy}
        pluginFeedback={pluginFeedback}
        pluginError={pluginError}
        onIncludeClaudeMdChange={onIncludeClaudeMdChange}
        onSyncProjectWriterPlugin={onSyncProjectWriterPlugin}
        onInstallGlobalWriterPlugin={onInstallGlobalWriterPlugin}
      />
      <AntigravitySchemeBHardeningSection />
    </div>
  )
}
