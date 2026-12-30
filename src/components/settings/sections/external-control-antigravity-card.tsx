// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Check, Copy, Download, Loader2, RefreshCw, ShieldCheck } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { McpToolProfile, WriterPluginStatus } from "@/lib/antigravity-acp-client"
import type {
  AntigravityMcpConfigWriteResult,
  McpScope,
  ProjectAntigravityMcpConfigWriteResult,
} from "@/commands/mcp-server"
import { ExternalControlProjectMcpPanel } from "./external-control-project-mcp-panel"
import {
  SCHEME_B_DRAFT_FIRST_PRETOOL_HOOK_SNIPPET,
  SCHEME_B_REVIEWER_ALLOWLIST_SNIPPET,
} from "@/components/novel/antigravity-acp-ecosystem-helpers"
import { logger, toErrorMessage } from "@/lib/utils"
import { ANTIGRAVITY_PROFILE_META, type ExternalMcpClientTab } from "./use-external-control"

const EXTERNAL_CLIENT_TABS: readonly { id: ExternalMcpClientTab; label: string }[] = [
  { id: "antigravity", label: "Antigravity" },
  { id: "claude-code", label: "Claude Code (.mcp.json)" },
  { id: "codex", label: "Codex CLI (TOML)" },
  { id: "cursor", label: "Cursor" },
]

function AntigravityStatusBanners({
  hasStatus,
  running,
  antigravityCopyWarning,
  writeConfigResult,
  writeConfigError,
  pendingSingleOverwriteConfirm = false,
  writeConfigBusy = false,
  onConfirmSingleOverwriteWrite,
  onCancelSingleOverwriteWrite,
  onSwitchToDualAndCancelOverwrite,
}: {
  hasStatus: boolean
  running: boolean
  antigravityCopyWarning: "stopped_and_masked" | "masked" | null
  writeConfigResult: AntigravityMcpConfigWriteResult | null
  writeConfigError: string | null
  pendingSingleOverwriteConfirm?: boolean
  writeConfigBusy?: boolean
  onConfirmSingleOverwriteWrite?: () => void
  onCancelSingleOverwriteWrite?: () => void
  onSwitchToDualAndCancelOverwrite?: () => void
}) {
  const { t } = useTranslation()

  return (
    <>
      {pendingSingleOverwriteConfirm ? (
        <div
          role="alert"
          data-testid="external-control-single-overwrite-confirm"
          className="space-y-2 rounded-md border border-warning/60 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
        >
          <p className="leading-relaxed">
            {t("settings.sections.externalControl.antigravitySingleOverwriteWarning", {
              defaultValue:
                "Existing global mcp_config.json uses Dual-profile isolation (including niko-buddy-reviewer). Writing Single server config will remove niko-buddy-reviewer.",
            })}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {onSwitchToDualAndCancelOverwrite ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="h-6 px-2 text-xs"
                onClick={onSwitchToDualAndCancelOverwrite}
                data-testid="external-control-single-overwrite-switch-dual"
              >
                {t("settings.sections.externalControl.antigravitySingleOverwriteSwitchDualBtn", {
                  defaultValue: "Switch to Dual-profile (Recommended)",
                })}
              </Button>
            ) : null}
            {onConfirmSingleOverwriteWrite ? (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                className="h-6 px-2 text-xs"
                disabled={writeConfigBusy}
                onClick={onConfirmSingleOverwriteWrite}
                data-testid="external-control-single-overwrite-proceed"
              >
                {t("settings.sections.externalControl.antigravitySingleOverwriteProceedBtn", {
                  defaultValue: "Overwrite with Single Server",
                })}
              </Button>
            ) : null}
            {onCancelSingleOverwriteWrite ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-xs"
                onClick={onCancelSingleOverwriteWrite}
                data-testid="external-control-single-overwrite-cancel"
              >
                {t("settings.sections.externalControl.antigravitySingleOverwriteCancelBtn", {
                  defaultValue: "Cancel",
                })}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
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
  antigravityCompactMode,
  onSelectProfile,
}: {
  antigravityProfile: McpToolProfile
  antigravityCompactMode: boolean
  onSelectProfile: (profile: McpToolProfile) => void
}) {
  const { t } = useTranslation()
  const meta = ANTIGRAVITY_PROFILE_META[antigravityProfile]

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
              count: ANTIGRAVITY_PROFILE_META["full-legacy"].toolCount,
              defaultValue: `Full legacy (${ANTIGRAVITY_PROFILE_META["full-legacy"].toolCount} tools · ?profile=full-legacy)`,
            })}
          </option>
          <option value="writer-sub">
            {t("settings.sections.externalControl.antigravityProfileWriterSub", {
              count: ANTIGRAVITY_PROFILE_META["writer-sub"].toolCount,
              defaultValue: `Recommended: Writer compact (${ANTIGRAVITY_PROFILE_META["writer-sub"].toolCount} tools · ?profile=writer-sub)`,
            })}
          </option>
          <option value="reviewer">
            {t("settings.sections.externalControl.antigravityProfileReviewer", {
              count: ANTIGRAVITY_PROFILE_META.reviewer.toolCount,
              defaultValue: `Reviewer (${ANTIGRAVITY_PROFILE_META.reviewer.toolCount} tools · ?profile=reviewer)`,
            })}
          </option>
          <option value="architect">
            {t("settings.sections.externalControl.antigravityProfileArchitect", {
              count: ANTIGRAVITY_PROFILE_META.architect.toolCount,
              defaultValue: `Architect / outline (${ANTIGRAVITY_PROFILE_META.architect.toolCount} tools · ?profile=architect)`,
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
          {antigravityCompactMode
            ? t("settings.sections.externalControl.antigravityProfileToolCountCompact", {
                compactCount: meta.compactToolCount,
                count: meta.toolCount,
                defaultValue: `${meta.compactToolCount} core / ${meta.toolCount} tools`,
              })
            : t("settings.sections.externalControl.antigravityProfileToolCount", {
                count: meta.toolCount,
                defaultValue: `${meta.toolCount} tools`,
              })}
        </span>
        <span className="min-w-0 flex-1 leading-relaxed">
          {t(meta.descKey, {
            defaultValue: meta.descFallback,
          })}
        </span>
      </div>
    </>
  )
}

function AntigravityCompactModeToggle({
  antigravityCompactMode,
  antigravityDualProfile,
  onToggleCompactMode,
}: {
  antigravityCompactMode: boolean
  antigravityDualProfile: boolean
  onToggleCompactMode?: (compact: boolean) => void
}) {
  const { t } = useTranslation()
  const dualTotalSchemas =
    ANTIGRAVITY_PROFILE_META["writer-sub"].toolCount + ANTIGRAVITY_PROFILE_META.reviewer.toolCount
  const dualCompactSchemas =
    ANTIGRAVITY_PROFILE_META["writer-sub"].compactToolCount +
    ANTIGRAVITY_PROFILE_META.reviewer.compactToolCount
  const catalogTotal = ANTIGRAVITY_PROFILE_META["full-legacy"].toolCount

  return (
    <div className="space-y-1.5 text-xs">
      {onToggleCompactMode ? (
        <label className="flex min-h-6 cursor-pointer items-center gap-2 text-muted-foreground">
          <input
            type="checkbox"
            className="h-4 w-4 shrink-0"
            checked={antigravityCompactMode}
            onChange={(e) => onToggleCompactMode(e.target.checked)}
            data-testid="external-control-antigravity-compact-toggle"
          />
          <span>
            {t("settings.sections.externalControl.antigravityCompactToggleLabel", {
              defaultValue:
                "Compact schema mode (?compact=1, Recommended — trims ~72–75% tool schema bytes; full catalog discoverable & callable on demand via tools.describe + tools.invoke)",
            })}
          </span>
        </label>
      ) : null}
      {antigravityDualProfile && !antigravityCompactMode ? (
        <p
          role="status"
          data-testid="external-control-antigravity-dual-bloat-warning"
          className="rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs text-warning-foreground"
        >
          {t("settings.sections.externalControl.antigravityDualBloatWarning", {
            totalSchemas: dualTotalSchemas,
            compactSchemas: dualCompactSchemas,
            catalogTotal,
            defaultValue: `Dual-profile without Compact mode exposes ${dualTotalSchemas} schemas per turn (from the ${catalogTotal}-tool catalog). Enable Compact schema mode (?compact=1) to shrink to ${dualCompactSchemas} core schemas while preserving 100% tool access via tools.describe + tools.invoke.`,
          })}
        </p>
      ) : null}
    </div>
  )
}

function AntigravityReadScopeAndClientTabs({
  needsProjectScope,
  scopeBusy,
  onSwitchToProjectScope,
  antigravityClientTab,
  onSelectClientTab,
}: {
  needsProjectScope: boolean
  scopeBusy: boolean
  onSwitchToProjectScope?: () => void
  antigravityClientTab: ExternalMcpClientTab
  onSelectClientTab?: (tab: ExternalMcpClientTab) => void
}) {
  const { t } = useTranslation()
  return (
    <>
      {needsProjectScope ? (
        <div
          role="status"
          data-testid="external-control-antigravity-read-scope-warning"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/50 bg-warning/10 px-2.5 py-1.5 text-xs text-warning-foreground"
        >
          <span>
            {t("settings.sections.externalControl.antigravityReadScopeWarning", {
              defaultValue:
                "External Control scope is currently Read-only; draft writes (chapter.write / draft.patch / snapshot.stage_candidate) require Project scope.",
            })}
          </span>
          {onSwitchToProjectScope ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="h-6 px-2 text-xs"
              disabled={scopeBusy}
              onClick={onSwitchToProjectScope}
              data-testid="external-control-antigravity-switch-project-scope"
            >
              {t("settings.sections.externalControl.antigravitySwitchToProjectScopeBtn", {
                defaultValue: "Switch to Project Scope",
              })}
            </Button>
          ) : null}
        </div>
      ) : null}
      {onSelectClientTab ? (
        <div
          role="tablist"
          aria-label={t("settings.sections.externalControl.externalClientTabsLabel", {
            defaultValue: "External MCP client format",
          })}
          className="flex flex-wrap items-center gap-1.5 text-xs"
          data-testid="external-control-client-tabs"
        >
          {EXTERNAL_CLIENT_TABS.map((tab) => (
            <Button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={antigravityClientTab === tab.id}
              variant={antigravityClientTab === tab.id ? "secondary" : "ghost"}
              size="sm"
              className="h-6 px-2 text-[0.6875rem]"
              data-testid={`external-control-client-tab-${tab.id}`}
              onClick={() => onSelectClientTab(tab.id)}
            >
              {tab.label}
            </Button>
          ))}
        </div>
      ) : null}
    </>
  )
}

function AntigravityModeSelector({
  antigravityDualProfile,
  onSelectDualProfile,
}: {
  antigravityDualProfile: boolean
  onSelectDualProfile: (dual: boolean) => void
}) {
  const { t } = useTranslation()
  return (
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
  )
}

function AntigravityDualProfileBanner({
  antigravityCompactMode,
}: {
  antigravityCompactMode: boolean
}) {
  const { t } = useTranslation()
  const writerMeta = ANTIGRAVITY_PROFILE_META["writer-sub"]
  const reviewerMeta = ANTIGRAVITY_PROFILE_META.reviewer
  return (
    <div
      data-testid="external-control-antigravity-dual-desc"
      className="flex flex-wrap items-start gap-2 rounded-md border border-primary/40 bg-primary/5 px-2.5 py-2 text-xs text-muted-foreground"
    >
      <span className="inline-flex shrink-0 items-center rounded bg-background px-1.5 py-0.5 font-medium text-foreground ring-1 ring-border">
        {antigravityCompactMode
          ? t("settings.sections.externalControl.antigravityDualBadgeCompact", {
              writerCompact: writerMeta.compactToolCount,
              writerCount: writerMeta.toolCount,
              reviewerCompact: reviewerMeta.compactToolCount,
              reviewerCount: reviewerMeta.toolCount,
              defaultValue: `writer-sub (${writerMeta.compactToolCount}/${writerMeta.toolCount}) + reviewer (${reviewerMeta.compactToolCount}/${reviewerMeta.toolCount})`,
            })
          : t("settings.sections.externalControl.antigravityDualBadge", {
              writerCount: writerMeta.toolCount,
              reviewerCount: reviewerMeta.toolCount,
              defaultValue: `writer-sub (${writerMeta.toolCount}) + reviewer (${reviewerMeta.toolCount})`,
            })}
      </span>
      <span className="min-w-0 flex-1 leading-relaxed">
        {t("settings.sections.externalControl.antigravityDualDesc", {
          defaultValue:
            "Registers both niko-buddy-writer (?profile=writer-sub, draft-safe writes) and niko-buddy-reviewer (?profile=reviewer, isolated read-only review + draft.record_review) in global mcp_config.json, matching the niko-buddy-writer plugin handoff protocol. Rotating the Bearer token updates both entries automatically.",
        })}
      </span>
    </div>
  )
}

function AntigravityProfileSnippetSection({
  antigravityClientTab = "antigravity",
  antigravityProfile,
  antigravityDualProfile,
  antigravityCompactMode,
  antigravityMcpSnippet,
  hasStatus,
  running,
  currentScope,
  scopeBusy = false,
  antigravityCopyWarning,
  writeConfigResult,
  writeConfigError,
  pendingSingleOverwriteConfirm = false,
  writeConfigBusy = false,
  onSelectClientTab,
  onSelectProfile,
  onSelectDualProfile,
  onToggleCompactMode,
  onSwitchToProjectScope,
  onConfirmSingleOverwriteWrite,
  onCancelSingleOverwriteWrite,
  onSwitchToDualAndCancelOverwrite,
}: {
  antigravityClientTab?: ExternalMcpClientTab
  antigravityProfile: McpToolProfile
  antigravityDualProfile: boolean
  antigravityCompactMode: boolean
  antigravityMcpSnippet: string
  hasStatus: boolean
  running: boolean
  currentScope?: McpScope
  scopeBusy?: boolean
  antigravityCopyWarning: "stopped_and_masked" | "masked" | null
  writeConfigResult: AntigravityMcpConfigWriteResult | null
  writeConfigError: string | null
  pendingSingleOverwriteConfirm?: boolean
  writeConfigBusy?: boolean
  onSelectClientTab?: (tab: ExternalMcpClientTab) => void
  onSelectProfile: (profile: McpToolProfile) => void
  onSelectDualProfile: (dual: boolean) => void
  onToggleCompactMode?: (compact: boolean) => void
  onSwitchToProjectScope?: () => void
  onConfirmSingleOverwriteWrite?: () => void
  onCancelSingleOverwriteWrite?: () => void
  onSwitchToDualAndCancelOverwrite?: () => void
}) {
  const { t } = useTranslation()
  const needsProjectScope =
    currentScope === "read" && (antigravityDualProfile || antigravityProfile !== "reviewer")

  return (
    <>
      <AntigravityModeSelector
        antigravityDualProfile={antigravityDualProfile}
        onSelectDualProfile={onSelectDualProfile}
      />
      <AntigravityCompactModeToggle
        antigravityCompactMode={antigravityCompactMode}
        antigravityDualProfile={antigravityDualProfile}
        onToggleCompactMode={onToggleCompactMode}
      />
      {antigravityDualProfile ? (
        <AntigravityDualProfileBanner antigravityCompactMode={antigravityCompactMode} />
      ) : (
        <AntigravitySingleProfileControls
          antigravityProfile={antigravityProfile}
          antigravityCompactMode={antigravityCompactMode}
          onSelectProfile={onSelectProfile}
        />
      )}
      <AntigravityReadScopeAndClientTabs
        needsProjectScope={needsProjectScope}
        scopeBusy={scopeBusy}
        onSwitchToProjectScope={onSwitchToProjectScope}
        antigravityClientTab={antigravityClientTab}
        onSelectClientTab={onSelectClientTab}
      />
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
        pendingSingleOverwriteConfirm={pendingSingleOverwriteConfirm}
        writeConfigBusy={writeConfigBusy}
        onConfirmSingleOverwriteWrite={onConfirmSingleOverwriteWrite}
        onCancelSingleOverwriteWrite={onCancelSingleOverwriteWrite}
        onSwitchToDualAndCancelOverwrite={onSwitchToDualAndCancelOverwrite}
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
              className={`inline-flex items-center rounded-full px-2 py-0.5 text-[0.6875rem] ${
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
  const copyTimerRef = useRef<number | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const handleCopySnippet = useCallback((kind: "allowlist" | "hook", text: string) => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        if (!mountedRef.current) return
        setCopiedKey(kind)
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current)
        }
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null
          setCopiedKey(null)
        }, 1800)
      })
      .catch((err) => {
        logger.warn("ExternalControlAntigravityCard", "copy Scheme B snippet failed", {
          error: toErrorMessage(err),
        })
        if (mountedRef.current) setCopiedKey(null)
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
      <div className="mt-2 space-y-2.5 text-[0.6875rem] text-muted-foreground">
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
              className="h-6 px-2 text-[0.6875rem]"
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
          <pre className="overflow-x-auto rounded bg-muted px-2.5 py-1.5 font-mono text-[0.6875rem] text-foreground">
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
              className="h-6 px-2 text-[0.6875rem]"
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
          <pre className="overflow-x-auto rounded bg-muted px-2.5 py-1.5 font-mono text-[0.6875rem] text-foreground">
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
  currentScope?: McpScope
  scopeBusy?: boolean
  copiedAntigravity: boolean
  antigravityClientTab?: ExternalMcpClientTab
  antigravityProfile: McpToolProfile
  antigravityDualProfile: boolean
  antigravityCompactMode?: boolean
  antigravityMcpSnippet: string
  antigravityCopyWarning: "stopped_and_masked" | "masked" | null
  writeConfigBusy: boolean
  writeConfigResult: AntigravityMcpConfigWriteResult | null
  writeConfigError: string | null
  pendingSingleOverwriteConfirm?: boolean
  writeProjectConfigBusy?: boolean
  writeProjectConfigResult?: ProjectAntigravityMcpConfigWriteResult | null
  writeProjectConfigError?: string | null
  writerPluginStatus: WriterPluginStatus | null
  includeClaudeMd: boolean
  pluginSyncBusy: boolean
  pluginGlobalBusy: boolean
  pluginFeedback: string | null
  pluginError: string | null
  onSelectClientTab?: (tab: ExternalMcpClientTab) => void
  onSelectProfile: (profile: McpToolProfile) => void
  onSelectDualProfile: (dual: boolean) => void
  onToggleCompactMode?: (compact: boolean) => void
  onSwitchToProjectScope?: () => void
  onWriteAntigravityConfig: () => void
  onConfirmSingleOverwriteWrite?: () => void
  onCancelSingleOverwriteWrite?: () => void
  onSwitchToDualAndCancelOverwrite?: () => void
  onWriteProjectAntigravityConfig?: () => void
  onCopyAntigravityConfig: () => void
  onOpenAntigravityAcp: () => void
  onIncludeClaudeMdChange: (next: boolean) => void
  onSyncProjectWriterPlugin: () => void
  onInstallGlobalWriterPlugin: () => void
}

function AntigravityCardHeader({
  hasProject,
  copiedAntigravity,
  writeConfigBusy,
  onWriteAntigravityConfig,
  onCopyAntigravityConfig,
  onOpenAntigravityAcp,
}: {
  hasProject: boolean
  copiedAntigravity: boolean
  writeConfigBusy: boolean
  onWriteAntigravityConfig: () => void
  onCopyAntigravityConfig: () => void
  onOpenAntigravityAcp: () => void
}) {
  const { t } = useTranslation()
  return (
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
  )
}

export function ExternalControlAntigravityCard({
  hasProject,
  projectPath,
  hasStatus,
  running,
  currentScope,
  scopeBusy,
  copiedAntigravity,
  antigravityClientTab = "antigravity",
  antigravityProfile,
  antigravityDualProfile,
  antigravityCompactMode = false,
  antigravityMcpSnippet,
  antigravityCopyWarning,
  writeConfigBusy,
  writeConfigResult,
  writeConfigError,
  pendingSingleOverwriteConfirm = false,
  writeProjectConfigBusy = false,
  writeProjectConfigResult = null,
  writeProjectConfigError = null,
  writerPluginStatus,
  includeClaudeMd,
  pluginSyncBusy,
  pluginGlobalBusy,
  pluginFeedback,
  pluginError,
  onSelectClientTab,
  onSelectProfile,
  onSelectDualProfile,
  onToggleCompactMode,
  onSwitchToProjectScope,
  onWriteAntigravityConfig,
  onConfirmSingleOverwriteWrite,
  onCancelSingleOverwriteWrite,
  onSwitchToDualAndCancelOverwrite,
  onWriteProjectAntigravityConfig,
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
      <AntigravityCardHeader
        hasProject={hasProject}
        copiedAntigravity={copiedAntigravity}
        writeConfigBusy={writeConfigBusy}
        onWriteAntigravityConfig={onWriteAntigravityConfig}
        onCopyAntigravityConfig={onCopyAntigravityConfig}
        onOpenAntigravityAcp={onOpenAntigravityAcp}
      />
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
      {onWriteProjectAntigravityConfig ? (
        <ExternalControlProjectMcpPanel
          projectPath={projectPath}
          busy={writeProjectConfigBusy}
          result={writeProjectConfigResult}
          error={writeProjectConfigError}
          onWriteProjectConfig={onWriteProjectAntigravityConfig}
        />
      ) : null}
      <AntigravityProfileSnippetSection
        antigravityClientTab={antigravityClientTab}
        antigravityProfile={antigravityProfile}
        antigravityDualProfile={antigravityDualProfile}
        antigravityCompactMode={antigravityCompactMode}
        antigravityMcpSnippet={antigravityMcpSnippet}
        hasStatus={hasStatus}
        running={running}
        currentScope={currentScope}
        scopeBusy={scopeBusy}
        antigravityCopyWarning={antigravityCopyWarning}
        writeConfigResult={writeConfigResult}
        writeConfigError={writeConfigError}
        pendingSingleOverwriteConfirm={pendingSingleOverwriteConfirm}
        writeConfigBusy={writeConfigBusy}
        onSelectClientTab={onSelectClientTab}
        onSelectProfile={onSelectProfile}
        onSelectDualProfile={onSelectDualProfile}
        onToggleCompactMode={onToggleCompactMode}
        onSwitchToProjectScope={onSwitchToProjectScope}
        onConfirmSingleOverwriteWrite={onConfirmSingleOverwriteWrite}
        onCancelSingleOverwriteWrite={onCancelSingleOverwriteWrite}
        onSwitchToDualAndCancelOverwrite={onSwitchToDualAndCancelOverwrite}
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
