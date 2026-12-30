// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import type { Dispatch, SetStateAction } from "react"
import type { TFunction } from "i18next"
import { AlertTriangle } from "lucide-react"
import type { McpScope } from "@/commands/mcp-server"
import type {
  AcpExtraMcpServerSpec,
  AcpNativeEcosystemInfo,
  AcpStatusSnapshot,
  McpToolProfile,
  WriterPluginGlobalResult,
  WriterPluginStatus,
} from "@/lib/antigravity-acp-client"
import type { AntigravityMemoryModeInfo } from "@/lib/novel/memory"
import type { WikiState } from "@/stores/wiki-store"
import type { DetectResult, LocalMcpStatus } from "./antigravity-acp-view-helpers"
import { AcpNativeEcosystemCard } from "./antigravity-acp-native-ecosystem-card"
import {
  AcpCliConnectionCard,
  AcpExternalMcpBridgeCard,
  AcpMcpReadinessStrip,
  AcpMemoryModeBanner,
  AcpWriterPluginCard,
} from "./antigravity-acp-ops-sections"

export interface AntigravityAcpOpsPanelProps {
  acpUnsupported: boolean
  additionalDirs?: readonly string[]
  allowWriterFullLegacy: boolean
  busy: boolean
  connected: boolean
  detect: DetectResult | null
  displayedMcpProfile: McpToolProfile
  ecosystemInfo?: AcpNativeEcosystemInfo | null
  ecosystemLoading?: boolean
  effectiveParentRepoWarning: string | null
  enableHttpMcp: boolean
  enabledExtraMcpNames?: readonly string[]
  externalMcpCandidates?: AcpExtraMcpServerSpec[]
  globalDisableCommand: string
  globalEnableCommand: string
  globalInstallResult: WriterPluginGlobalResult | null
  handleInstallGlobalWriterPlugin: () => Promise<void>
  handleMcpProfileChange: (nextProfile: McpToolProfile) => void
  handleNewSession: () => Promise<void>
  handlePickWorkspace: () => Promise<void>
  handleRebuildSessionWithMcp: () => Promise<void>
  handleStartLocalMcp: (scope: McpScope) => Promise<void>
  handleToggleMcpSessionFull?: (sessionId: string, grant: boolean) => Promise<void>
  handleStartMcpAndRebuildSession: () => Promise<void>
  handleSyncProjectWriterPlugin: () => Promise<void>
  includeClaudeMd: boolean
  isArchitectSlot: boolean
  isProfileLockedSlot: boolean
  isReviewerSlot: boolean
  lastLocalMcpSkipReason: string | null
  localMcpProfile: McpToolProfile | null
  mcpBusy: boolean
  mcpProfile: McpToolProfile
  mcpStatus: LocalMcpStatus | null
  memoryModeInfo: AntigravityMemoryModeInfo
  onAddExtraDir?: () => void
  onAllowWriterFullLegacyChange: (allow: boolean) => void
  onRefreshEcosystem?: () => void
  onRemoveExtraDir?: (dir: string) => void
  onSandboxModeChange?: (sandbox: boolean) => void
  onSelectedAgentChange?: (agent: string) => void
  onToggleExternalMcp?: (name: string, enabled: boolean) => void
  openExternalControlSettings: () => void
  openManualSnapshotIngest: () => void
  openMcpSettings?: () => void
  openModelRoutes: () => void
  openNovelExtractSettings: () => void
  opsExpanded: boolean
  pluginError: string | null
  pluginFeedback: string | null
  pluginGlobalBusy: boolean
  pluginSyncBusy: boolean
  profileChangePending: boolean
  project: WikiState["project"]
  prompting: boolean
  activeSessionId: string | null
  sandboxMode?: boolean
  selectedAgent?: string
  setEnableHttpMcp: Dispatch<SetStateAction<boolean>>
  setIncludeClaudeMd: Dispatch<SetStateAction<boolean>>
  setWorkspacePath: Dispatch<SetStateAction<string>>
  status: AcpStatusSnapshot | null
  t: TFunction
  workspacePath: string
  writerPluginStatus: WriterPluginStatus | null
}

/** ACP 运维折叠面板：组合 CLI 连接、本地 MCP 就绪条、记忆模式横幅与 Writer Plugin 卡片。 */
export function AntigravityAcpOpsPanel(props: AntigravityAcpOpsPanelProps) {
  const { t } = props
  const hasProjectPath = Boolean(props.project?.path?.trim())

  return (
    <div
      id="acp-ops-panel"
      role="region"
      aria-label={t("antigravityAcp.statusCapsule.showDetails")}
      data-testid="acp-ops-panel"
      hidden={!props.opsExpanded}
      className={props.opsExpanded ? "space-y-3" : "hidden"}
    >
      <AcpCliConnectionCard
        acpUnsupported={props.acpUnsupported}
        busy={props.busy}
        connected={props.connected}
        detect={props.detect}
        enableHttpMcp={props.enableHttpMcp}
        handleNewSession={props.handleNewSession}
        handlePickWorkspace={props.handlePickWorkspace}
        prompting={props.prompting}
        setEnableHttpMcp={props.setEnableHttpMcp}
        setWorkspacePath={props.setWorkspacePath}
        t={t}
        workspacePath={props.workspacePath}
      />

      <AcpMcpReadinessStrip
        activeSessionId={props.activeSessionId}
        allowWriterFullLegacy={props.allowWriterFullLegacy}
        busy={props.busy}
        connected={props.connected}
        displayedMcpProfile={props.displayedMcpProfile}
        handleMcpProfileChange={props.handleMcpProfileChange}
        handleRebuildSessionWithMcp={props.handleRebuildSessionWithMcp}
        handleStartLocalMcp={props.handleStartLocalMcp}
        handleToggleMcpSessionFull={props.handleToggleMcpSessionFull}
        handleStartMcpAndRebuildSession={props.handleStartMcpAndRebuildSession}
        isArchitectSlot={props.isArchitectSlot}
        isProfileLockedSlot={props.isProfileLockedSlot}
        isReviewerSlot={props.isReviewerSlot}
        lastLocalMcpSkipReason={props.lastLocalMcpSkipReason}
        localMcpProfile={props.localMcpProfile}
        mcpBusy={props.mcpBusy}
        mcpProfile={props.mcpProfile}
        mcpStatus={props.mcpStatus}
        onAllowWriterFullLegacyChange={props.onAllowWriterFullLegacyChange}
        openExternalControlSettings={props.openExternalControlSettings}
        profileChangePending={props.profileChangePending}
        prompting={props.prompting}
        status={props.status}
        t={t}
        workspacePath={props.workspacePath}
      />

      {props.onToggleExternalMcp && ((props.externalMcpCandidates && props.externalMcpCandidates.length > 0) || props.openMcpSettings) && (
        <AcpExternalMcpBridgeCard
          busy={props.busy}
          candidates={props.externalMcpCandidates ?? []}
          enabledNames={props.enabledExtraMcpNames ?? []}
          hasActiveSession={Boolean(props.connected && props.activeSessionId)}
          isReviewerSlot={props.isReviewerSlot}
          onOpenMcpSettings={props.openMcpSettings}
          onRebuildSession={() => void props.handleRebuildSessionWithMcp()}
          onToggleServer={props.onToggleExternalMcp}
          prompting={props.prompting}
          t={t}
          workspaceReady={Boolean(props.workspacePath.trim())}
        />
      )}

      {props.onRefreshEcosystem &&
        props.onAddExtraDir &&
        props.onRemoveExtraDir &&
        props.onSelectedAgentChange &&
        props.onSandboxModeChange && (
          <AcpNativeEcosystemCard
            ecosystemInfo={props.ecosystemInfo ?? null}
            ecosystemLoading={Boolean(props.ecosystemLoading)}
            onRefreshEcosystem={props.onRefreshEcosystem}
            additionalDirs={props.additionalDirs ?? []}
            onAddExtraDir={props.onAddExtraDir}
            onRemoveExtraDir={props.onRemoveExtraDir}
            selectedAgent={props.selectedAgent ?? ""}
            onSelectedAgentChange={props.onSelectedAgentChange}
            sandboxMode={Boolean(props.sandboxMode)}
            onSandboxModeChange={props.onSandboxModeChange}
            connected={props.connected}
            busy={props.busy}
            prompting={props.prompting}
            t={t}
          />
        )}

      <AcpMemoryModeBanner
        hasProjectPath={hasProjectPath}
        memoryModeInfo={props.memoryModeInfo}
        openManualSnapshotIngest={props.openManualSnapshotIngest}
        openModelRoutes={props.openModelRoutes}
        openNovelExtractSettings={props.openNovelExtractSettings}
        t={t}
      />

      {props.effectiveParentRepoWarning && (
        <div
          role="status"
          aria-live="polite"
          data-testid="acp-parent-repo-warning-banner"
          className="flex items-start gap-2 rounded-md border border-warning/50 bg-warning/15 px-3 py-2 text-xs text-warning-foreground"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div className="space-y-0.5">
            <div className="font-medium">{t("antigravityAcp.parentRepoWarning.title")}</div>
            <p className="break-words text-[0.6875rem]">{props.effectiveParentRepoWarning}</p>
          </div>
        </div>
      )}

      <AcpWriterPluginCard
        globalDisableCommand={props.globalDisableCommand}
        globalEnableCommand={props.globalEnableCommand}
        globalInstallResult={props.globalInstallResult}
        handleInstallGlobalWriterPlugin={props.handleInstallGlobalWriterPlugin}
        handleSyncProjectWriterPlugin={props.handleSyncProjectWriterPlugin}
        hasProjectPath={hasProjectPath}
        includeClaudeMd={props.includeClaudeMd}
        pluginError={props.pluginError}
        pluginFeedback={props.pluginFeedback}
        pluginGlobalBusy={props.pluginGlobalBusy}
        pluginSyncBusy={props.pluginSyncBusy}
        setIncludeClaudeMd={props.setIncludeClaudeMd}
        t={t}
        writerPluginStatus={props.writerPluginStatus}
      />
    </div>
  )
}
