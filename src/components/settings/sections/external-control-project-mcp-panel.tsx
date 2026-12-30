// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * 项目级本地插件隔离 MCP 配置面板。
 *
 * 推荐并支持将 Bearer Token 写入 `<book_root>/.agents/plugins/nb-local/mcp_config.json`
 * 并自动维护 `.gitignore`；端口切换、令牌轮换与 `mcp.sync_client_config` 会自动同步已登记项目。
 */

import { useTranslation } from "react-i18next"
import { FolderLock, Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { ProjectAntigravityMcpConfigWriteResult } from "@/commands/mcp-server"

export interface ExternalControlProjectMcpPanelProps {
  projectPath: string | null
  busy: boolean
  result: ProjectAntigravityMcpConfigWriteResult | null
  error: string | null
  onWriteProjectConfig: () => void
}

export function ExternalControlProjectMcpPanel({
  projectPath,
  busy,
  result,
  error,
  onWriteProjectConfig,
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
    </div>
  )
}
