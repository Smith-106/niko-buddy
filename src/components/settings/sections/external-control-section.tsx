// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle } from "lucide-react"
import { copyMcpServerToken, isMcpTokenStatus, type McpTokenStatus } from "@/commands/mcp-server"
import type { McpToolProfile } from "@/lib/antigravity-acp-client"
import { toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import { ExternalControlTrustedRootsCard } from "./external-control-trusted-roots-card"
import { ExternalControlClipperCard } from "./external-control-clipper-card"
import { ExternalControlAutostartRow } from "./external-control-autostart-row"
import { ExternalControlDiagnosticsCard } from "./external-control-diagnostics-card"
import {
  ExternalControlAccessCard,
  ExternalControlCredentialsCard,
  ExternalControlSessionsCard,
} from "./external-control-cards"
import { ExternalControlAntigravityCard } from "./external-control-antigravity-card"
import {
  useExternalControlAntigravity,
  useExternalControlServer,
  useExternalControlWriterPlugin,
} from "./use-external-control"

function useExternalControlClipboard(options: {
  endpoint: string | undefined
  selectedProfile: McpToolProfile
  onError: (msg: string | null) => void
  onTokenStatus: (status: McpTokenStatus) => void
}) {
  const { endpoint, selectedProfile, onError, onTokenStatus } = options
  const [copied, setCopied] = useState(false)
  const [copiedToken, setCopiedToken] = useState(false)
  const [copyTokenBusy, setCopyTokenBusy] = useState(false)
  const mountedRef = useRef(true)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copiedTokenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = null
      }
      if (copiedTokenTimerRef.current !== null) {
        clearTimeout(copiedTokenTimerRef.current)
        copiedTokenTimerRef.current = null
      }
    }
  }, [])

  const resetCopiedToken = useCallback(() => {
    if (copiedTokenTimerRef.current !== null) {
      clearTimeout(copiedTokenTimerRef.current)
      copiedTokenTimerRef.current = null
    }
    setCopiedToken(false)
  }, [])

  const copyEndpoint = useCallback(async () => {
    if (!endpoint) return
    try {
      await navigator.clipboard.writeText(endpoint)
      if (!mountedRef.current) return
      setCopied(true)
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null
        if (mountedRef.current) setCopied(false)
      }, 1500)
    } catch (e) {
      if (mountedRef.current) onError(toErrorMessage(e))
    }
  }, [endpoint, onError])

  const copyToken = useCallback(async () => {
    if (copyTokenBusy) return
    setCopyTokenBusy(true)
    onError(null)
    try {
      const nextStatus = await copyMcpServerToken(selectedProfile)
      if (!mountedRef.current) return
      if (isMcpTokenStatus(nextStatus)) {
        onTokenStatus(nextStatus)
      }
      setCopiedToken(true)
      if (copiedTokenTimerRef.current !== null) clearTimeout(copiedTokenTimerRef.current)
      copiedTokenTimerRef.current = setTimeout(() => {
        copiedTokenTimerRef.current = null
        if (mountedRef.current) setCopiedToken(false)
      }, 1500)
    } catch (e) {
      if (mountedRef.current) onError(toErrorMessage(e))
    } finally {
      if (mountedRef.current) setCopyTokenBusy(false)
    }
  }, [copyTokenBusy, onError, onTokenStatus, selectedProfile])

  return {
    copied,
    copiedToken,
    copyTokenBusy,
    resetCopiedToken,
    copyEndpoint,
    copyToken,
  }
}

function ExternalControlHeader() {
  const { t } = useTranslation()
  return (
    <div>
      <h2 className="text-xl font-semibold">
        {t("settings.sections.externalControl.title", { defaultValue: "External Control" })}
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {t("settings.sections.externalControl.description", {
          defaultValue:
            "Let an external agent (Claude Code, PI) connect to this app over a loopback-only MCP endpoint. Read-only by default; write actions follow the scope and per-session grants below. The app must stay running.",
        })}
      </p>
    </div>
  )
}

function ExternalControlErrorBanner({ error }: { error: string | null }) {
  if (!error) return null
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive"
      data-testid="external-control-error"
    >
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
      <span>{error}</span>
    </div>
  )
}

/**
 * 「外部控制」——让 Claude Code / PI 等外部 Agent 连进来控制本应用。
 *
 * 与相邻的 MCP 分区方向相反：那个是「本应用连出去」（客户端配置），这个是
 * 「外部连进来」（服务端）。两者不共用端口，也不共用开关。
 *
 * 开关直接反映**服务端真实运行状态**（读 `mcp_server_status`），不是前端本地标记：
 * 关掉就是真的停监听、端口释放、已握手会话清空。
 */
export function ExternalControlSection() {
  const project = useWikiStore((s) => s.project)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const projectPath = project?.path?.trim() || null

  const server = useExternalControlServer()
  const plugin = useExternalControlWriterPlugin(projectPath)
  const antigravity = useExternalControlAntigravity({
    endpoint: server.status?.endpoint,
    running: server.running,
    projectPath,
    onError: server.setError,
    onTokenStatus: server.setTokenStatus,
  })
  const {
    antigravityProfile: selectedProfile,
    setAntigravityProfile: setSelectedProfile,
  } = antigravity
  const clipboard = useExternalControlClipboard({
    endpoint: server.status?.endpoint,
    selectedProfile,
    onError: server.setError,
    onTokenStatus: server.setTokenStatus,
  })
  const { resetCopiedToken } = clipboard

  const handleSelectProfile = useCallback(
    (profile: McpToolProfile) => {
      setSelectedProfile(profile)
      resetCopiedToken()
    },
    [resetCopiedToken, setSelectedProfile],
  )

  const handleOpenAntigravityAcp = useCallback(() => setActiveView("antigravityAcp"), [setActiveView])
  const sessions = server.status?.sessions ?? []

  return (
    <div className="space-y-6">
      <ExternalControlHeader />

      <ExternalControlAccessCard
        running={server.running}
        currentScope={server.currentScope}
        busy={server.busy}
        onToggle={(next) => {
          antigravity.clearWriteConfigFeedback()
          void server.toggle(next)
        }}
        onChangeScope={(next) => void server.changeScope(next)}
      />

      <ExternalControlErrorBanner error={server.error} />

      <ExternalControlCredentialsCard
        status={server.status}
        tokenStatus={server.tokenStatus}
        selectedProfile={selectedProfile}
        busy={server.busy}
        copyTokenBusy={clipboard.copyTokenBusy}
        copied={clipboard.copied}
        copiedToken={clipboard.copiedToken}
        onSelectProfile={handleSelectProfile}
        onCopyEndpoint={() => void clipboard.copyEndpoint()}
        onChangePort={(port) => {
          antigravity.clearWriteConfigFeedback()
          void server.changePort(port)
        }}
        onCopyToken={() => void clipboard.copyToken()}
        onRotateToken={() => {
          antigravity.clearWriteConfigFeedback()
          void server.rotateToken()
        }}
      />

      <ExternalControlAntigravityCard
        hasProject={Boolean(project)}
        projectPath={projectPath}
        hasStatus={Boolean(server.status)}
        running={server.running}
        currentScope={server.currentScope}
        scopeBusy={server.busy}
        copiedAntigravity={antigravity.copiedAntigravity}
        antigravityClientTab={antigravity.antigravityClientTab}
        antigravityProfile={selectedProfile}
        antigravityDualProfile={antigravity.antigravityDualProfile}
        antigravityCompactMode={antigravity.antigravityCompactMode}
        antigravityMcpSnippet={antigravity.antigravityMcpSnippet}
        antigravityCopyWarning={antigravity.antigravityCopyWarning}
        writeConfigBusy={antigravity.writeConfigBusy}
        writeConfigResult={antigravity.writeConfigResult}
        writeConfigError={antigravity.writeConfigError}
        pendingSingleOverwriteConfirm={antigravity.pendingSingleOverwriteConfirm}
        writeProjectConfigBusy={antigravity.writeProjectConfigBusy}
        writeProjectConfigResult={antigravity.writeProjectConfigResult}
        writeProjectConfigError={antigravity.writeProjectConfigError}
        writerPluginStatus={plugin.writerPluginStatus}
        includeClaudeMd={plugin.includeClaudeMd}
        pluginSyncBusy={plugin.pluginSyncBusy}
        pluginGlobalBusy={plugin.pluginGlobalBusy}
        pluginFeedback={plugin.pluginFeedback}
        pluginError={plugin.pluginError}
        onSelectClientTab={antigravity.setAntigravityClientTab}
        onSelectProfile={handleSelectProfile}
        onSelectDualProfile={antigravity.setAntigravityDualProfile}
        onToggleCompactMode={antigravity.setAntigravityCompactMode}
        onSwitchToProjectScope={() => void server.changeScope("project")}
        onWriteAntigravityConfig={() => void antigravity.writeAntigravityConfig()}
        onConfirmSingleOverwriteWrite={() => void antigravity.confirmSingleOverwriteWrite()}
        onCancelSingleOverwriteWrite={antigravity.cancelSingleOverwriteWrite}
        onSwitchToDualAndCancelOverwrite={antigravity.switchToDualAndCancelOverwrite}
        onWriteProjectAntigravityConfig={() => void antigravity.writeProjectAntigravityConfig()}
        onCopyAntigravityConfig={() => void antigravity.copyAntigravityConfig()}
        onOpenAntigravityAcp={handleOpenAntigravityAcp}
        onIncludeClaudeMdChange={plugin.setIncludeClaudeMd}
        onSyncProjectWriterPlugin={() => void plugin.handleSyncProjectWriterPlugin()}
        onInstallGlobalWriterPlugin={() => void plugin.handleInstallGlobalWriterPlugin()}
      />

      <ExternalControlAutostartRow loadEnabled={server.initialStatusSettled} />

      <ExternalControlTrustedRootsCard loadEnabled={server.initialStatusSettled} />

      <ExternalControlClipperCard loadEnabled={server.initialStatusSettled} />

      <ExternalControlDiagnosticsCard loadEnabled={server.initialStatusSettled} />

      <ExternalControlSessionsCard
        toolCount={server.status?.tool_count ?? 0}
        sessions={sessions}
        busy={server.busy}
        onRefresh={() => void server.refresh()}
        onToggleAuto={(id, grant) => void server.toggleAuto(id, grant)}
        onToggleFull={(id, grant) => void server.toggleFull(id, grant)}
      />
    </div>
  )
}
