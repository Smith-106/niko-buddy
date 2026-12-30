// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * 项目级本地插件隔离 MCP 配置面板。
 *
 * 推荐并支持将 Bearer Token 写入 `<book_root>/.agents/plugins/nb-local/mcp_config.json`
 * 并自动维护 `.gitignore`；端口切换、令牌轮换与 `mcp.sync_client_config` 会自动同步已登记项目。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Check, Copy, FileCode2, FolderLock, Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { ProjectAntigravityMcpConfigWriteResult } from "@/commands/mcp-server"
import type { ProjectClientMcpConfigWriteResult } from "@/lib/tauri-ipc-contracts.generated"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  buildExternalClientMcpSnippet,
  getExternalControlClientSyncContext,
  syncProjectClientMcpConfig,
  type ProjectSyncMcpClient,
} from "./use-external-control"

export interface ExternalControlProjectMcpPanelProps {
  projectPath: string | null
  busy: boolean
  result: ProjectAntigravityMcpConfigWriteResult | null
  error: string | null
  onWriteProjectConfig: () => void
  onSyncProjectClientConfig?: (client: ProjectSyncMcpClient) => Promise<ProjectClientMcpConfigWriteResult>
}

function ProjectCodexSnippetBox({
  codexSnippet,
  onError,
}: {
  codexSnippet: string
  onError: (msg: string) => void
}) {
  const { t } = useTranslation()
  const [codexCopied, setCodexCopied] = useState(false)
  const mountedRef = useRef(true)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const handleCopyCodex = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(codexSnippet)
      if (!mountedRef.current) return
      setCodexCopied(true)
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null
        if (mountedRef.current) setCodexCopied(false)
      }, 1500)
    } catch (e) {
      const msg = toErrorMessage(e)
      logger.warn("ExternalControlProjectMcp", "copy codex snippet failed", { error: msg })
      if (mountedRef.current) onError(msg)
    }
  }, [codexSnippet, onError])

  return (
    <div
      data-testid="external-control-codex-snippet-box"
      className="space-y-1.5 rounded border border-border/60 bg-background/70 px-2.5 py-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="font-medium text-foreground">
            {t("settings.sections.externalControl.projectClientSyncCodexTitle", {
              defaultValue: "Codex (Copy TOML snippet only — never writes home config)",
            })}
          </p>
          <p className="text-[0.6875rem] text-muted-foreground">
            {t("settings.sections.externalControl.projectClientSyncCodexHint", {
              defaultValue:
                "Copy this TOML snippet and paste it into your Codex config manually; Niko Buddy does not write files under your home directory for Codex.",
            })}
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 shrink-0 px-2.5 text-xs"
          onClick={() => void handleCopyCodex()}
          data-testid="external-control-copy-codex-snippet"
        >
          {codexCopied ? (
            <Check className="mr-1 h-3 w-3" aria-hidden="true" />
          ) : (
            <Copy className="mr-1 h-3 w-3" aria-hidden="true" />
          )}
          {codexCopied
            ? t("settings.sections.externalControl.projectClientSyncCodexCopied", {
                defaultValue: "Copied TOML",
              })
            : t("settings.sections.externalControl.projectClientSyncCodexCopyBtn", {
                defaultValue: "Copy Codex TOML",
              })}
        </Button>
      </div>
      <pre
        data-testid="external-control-codex-toml-snippet"
        className="max-h-32 overflow-auto rounded bg-muted/60 p-2 font-mono text-[0.6875rem] text-foreground"
      >
        {codexSnippet}
      </pre>
    </div>
  )
}

function ProjectClientMcpSyncFeedback({
  syncResult,
  syncError,
}: {
  syncResult: ProjectClientMcpConfigWriteResult | null
  syncError: string | null
}) {
  const { t } = useTranslation()
  return (
    <>
      {syncResult ? (
        <div
          role="status"
          data-testid="external-control-project-client-sync-result"
          className="space-y-0.5 rounded border border-success/40 bg-success/10 px-2.5 py-1.5 text-[0.6875rem] text-success-foreground"
        >
          <p className="break-all font-mono">
            {t("settings.sections.externalControl.projectClientSyncSuccess", {
              defaultValue: "Wrote {{client}} config ({{profile}}) to {{path}}.",
              client: syncResult.client,
              profile: syncResult.profile,
              path: syncResult.configPath,
            })}
          </p>
          <p>
            {syncResult.gitignoreUpdated
              ? t("settings.sections.externalControl.projectMcpGitignoreUpdated", {
                  defaultValue: "Updated .gitignore to exclude plugin config tokens ({{path}}).",
                  path: syncResult.gitignorePath,
                })
              : t("settings.sections.externalControl.projectMcpGitignoreUnchanged", {
                  defaultValue: ".gitignore already excludes plugin config tokens ({{path}}).",
                  path: syncResult.gitignorePath,
                })}
          </p>
        </div>
      ) : null}

      {syncError ? (
        <p
          role="alert"
          data-testid="external-control-project-client-sync-error"
          className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[0.6875rem] text-destructive"
        >
          {syncError}
        </p>
      ) : null}
    </>
  )
}

function ProjectClientMcpSyncSubpanel({
  projectPath,
  onSyncProjectClientConfig,
}: {
  projectPath: string | null
  onSyncProjectClientConfig?: (client: ProjectSyncMcpClient) => Promise<ProjectClientMcpConfigWriteResult>
}) {
  const { t } = useTranslation()
  const hasProject = Boolean(projectPath?.trim())
  const [syncBusyClient, setSyncBusyClient] = useState<ProjectSyncMcpClient | null>(null)
  const [syncResult, setSyncResult] = useState<ProjectClientMcpConfigWriteResult | null>(null)
  const [syncError, setSyncError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const syncCtx = getExternalControlClientSyncContext()
  const codexSnippet = useMemo(
    () =>
      buildExternalClientMcpSnippet(
        "codex",
        syncCtx.endpoint,
        syncCtx.profile,
        syncCtx.dualProfile,
        syncCtx.compactMode,
      ),
    [syncCtx.compactMode, syncCtx.dualProfile, syncCtx.endpoint, syncCtx.profile],
  )

  const handleWriteClient = useCallback(
    async (client: ProjectSyncMcpClient) => {
      const trimmed = projectPath?.trim()
      if (!trimmed || syncBusyClient) return
      setSyncBusyClient(client)
      setSyncResult(null)
      setSyncError(null)
      try {
        const res = onSyncProjectClientConfig
          ? await onSyncProjectClientConfig(client)
          : await syncProjectClientMcpConfig({ projectPath: trimmed, client })
        if (mountedRef.current) setSyncResult(res)
      } catch (e) {
        const msg = toErrorMessage(e)
        logger.warn("ExternalControlProjectMcp", "write project client mcp config failed", { client, error: msg })
        if (mountedRef.current) setSyncError(msg)
      } finally {
        if (mountedRef.current) setSyncBusyClient(null)
      }
    },
    [onSyncProjectClientConfig, projectPath, syncBusyClient],
  )

  return (
    <div
      data-testid="external-control-project-client-sync"
      className="space-y-2 border-t border-primary/20 pt-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <FileCode2 className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
            <span>
              {t("settings.sections.externalControl.projectClientSyncTitle", {
                defaultValue: "Project-local IDE / CLI MCP Config (Claude Code & Cursor)",
              })}
            </span>
          </div>
          <p className="text-[0.6875rem] text-muted-foreground">
            {t("settings.sections.externalControl.projectClientSyncHint", {
              defaultValue:
                "Writes only inside the current novel project (.mcp.json / .cursor/mcp.json) and updates .gitignore. Never touches your home directory.",
            })}
          </p>
          <p
            data-testid="external-control-client-sync-rotation-hint"
            className="text-[0.6875rem] text-muted-foreground"
          >
            {t("settings.sections.externalControl.projectClientSyncRotationHint", {
              defaultValue:
                "After rotating the Bearer Token or changing the port, click sync again to refresh project client configs.",
            })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 shrink-0 px-2.5 text-xs"
            disabled={!hasProject || syncBusyClient !== null}
            onClick={() => void handleWriteClient("claude-code")}
            data-testid="external-control-write-project-claude-code"
          >
            {syncBusyClient === "claude-code" ? (
              <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
            ) : (
              <FileCode2 className="mr-1 h-3 w-3" aria-hidden="true" />
            )}
            {syncBusyClient === "claude-code"
              ? t("settings.sections.externalControl.projectClientSyncWriting", {
                  defaultValue: "Syncing...",
                })
              : t("settings.sections.externalControl.projectClientSyncClaudeBtn", {
                  defaultValue: "Write .mcp.json (Claude Code)",
                })}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 shrink-0 px-2.5 text-xs"
            disabled={!hasProject || syncBusyClient !== null}
            onClick={() => void handleWriteClient("cursor")}
            data-testid="external-control-write-project-cursor"
          >
            {syncBusyClient === "cursor" ? (
              <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
            ) : (
              <FileCode2 className="mr-1 h-3 w-3" aria-hidden="true" />
            )}
            {syncBusyClient === "cursor"
              ? t("settings.sections.externalControl.projectClientSyncWriting", {
                  defaultValue: "Syncing...",
                })
              : t("settings.sections.externalControl.projectClientSyncCursorBtn", {
                  defaultValue: "Write .cursor/mcp.json (Cursor)",
                })}
          </Button>
        </div>
      </div>

      <ProjectClientMcpSyncFeedback syncResult={syncResult} syncError={syncError} />

      <ProjectCodexSnippetBox codexSnippet={codexSnippet} onError={setSyncError} />
    </div>
  )
}

export function ExternalControlProjectMcpPanel({
  projectPath,
  busy,
  result,
  error,
  onWriteProjectConfig,
  onSyncProjectClientConfig,
}: ExternalControlProjectMcpPanelProps) {
  const { t } = useTranslation()
  const hasProject = Boolean(projectPath?.trim())

  return (
    <div
      data-testid="external-control-project-mcp-panel"
      className="space-y-2 rounded-md border border-primary/35 bg-primary/5 px-3 py-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <FolderLock className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
            <span>
              {t("settings.sections.externalControl.projectMcpTitle", {
                defaultValue: "Recommended: Project-local isolated plugin config",
              })}
            </span>
          </div>
          <p className="text-[0.6875rem] text-muted-foreground">
            {t("settings.sections.externalControl.projectMcpHint", {
              defaultValue:
                "Writes <book_root>/.agents/plugins/nb-local/mcp_config.json and maintains .gitignore to prevent token leaks. Port changes, token rotation, and mcp.sync_client_config auto-sync registered projects.",
            })}
          </p>
        </div>
        <Button
          type="button"
          variant="default"
          size="sm"
          className="h-7 shrink-0 px-2.5 text-xs"
          disabled={!hasProject || busy}
          onClick={onWriteProjectConfig}
          data-testid="external-control-write-project-mcp"
        >
          {busy ? (
            <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden="true" />
          ) : (
            <FolderLock className="mr-1 h-3 w-3" aria-hidden="true" />
          )}
          {busy
            ? t("settings.sections.externalControl.projectMcpWriting", {
                defaultValue: "Writing...",
              })
            : t("settings.sections.externalControl.projectMcpWriteBtn", {
                defaultValue: "Write Project-local mcp_config.json",
              })}
        </Button>
      </div>

      {!hasProject ? (
        <p
          role="status"
          data-testid="external-control-project-mcp-no-project"
          className="text-[0.6875rem] text-muted-foreground"
        >
          {t("settings.sections.externalControl.projectMcpNoProjectHint", {
            defaultValue: "Open a novel project first to write a project-local isolated config.",
          })}
        </p>
      ) : null}

      {result ? (
        <div
          role="status"
          data-testid="external-control-project-mcp-result"
          className="space-y-0.5 rounded border border-success/40 bg-success/10 px-2.5 py-1.5 text-[0.6875rem] text-success-foreground"
        >
          <p className="break-all font-mono">
            {t("settings.sections.externalControl.projectMcpWriteSuccess", {
              defaultValue: "Wrote project-local config ({{profile}}) to {{path}}.",
              profile: result.config.profile,
              path: result.config.configPath,
            })}
          </p>
          <p data-testid="external-control-project-mcp-gitignore">
            {result.gitignoreUpdated
              ? t("settings.sections.externalControl.projectMcpGitignoreUpdated", {
                  defaultValue: "Updated .gitignore to exclude plugin config tokens ({{path}}).",
                  path: result.gitignorePath,
                })
              : t("settings.sections.externalControl.projectMcpGitignoreUnchanged", {
                  defaultValue: ".gitignore already excludes plugin config tokens ({{path}}).",
                  path: result.gitignorePath,
                })}
          </p>
          {result.registered ? (
            <p>
              {t("settings.sections.externalControl.projectMcpRegisteredHint", {
                defaultValue:
                  "Registered for automatic sync on port changes, token rotation, and mcp.sync_client_config.",
              })}
            </p>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <p
          role="alert"
          data-testid="external-control-project-mcp-error"
          className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[0.6875rem] text-destructive"
        >
          {error}
        </p>
      ) : null}

      <ProjectClientMcpSyncSubpanel
        projectPath={projectPath}
        onSyncProjectClientConfig={onSyncProjectClientConfig}
      />
    </div>
  )
}
