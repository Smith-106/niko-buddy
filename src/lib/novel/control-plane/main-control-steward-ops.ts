// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 主控总管家 Wave 3 · 全局运维、备份、诊断、路由与配置域总管（`maintenance_ops_studio`）。
 *
 * 接管视图：
 * - `workbench`（工作台进度总览）
 * - `bookshelf`（书架项目列表只读检视）
 * - `statusDashboard`（状态总览：章节/实体/伏笔/快照/正典健康度）
 * - `antigravityAcp`（Antigravity ACP 合规策略与状态脱敏检视）
 * - `backupExport`（自动备份列表、创建自动备份、强制确认恢复）
 * - `exportCenter`（导出前置就绪检查）
 * - `diagnosticsCenter` / `moduleHeatmap`（脱敏诊断快照与模块健康巡检）
 * - `dataManager` / `trash`（各数据域占用、回收站检视与确认式安全缓存清理）
 * - `modelRoutes` / `settings`（各角色模型路由脱敏只读检视 + 确认式路由切换）
 * - `workflowEditor`（写作工作流开关检视与更新，严禁自提升托管模式）
 * - `mcpManager`（MCP 服务脱敏审计与确认式启停）
 * - `help`（总管家 38+ 视图能力目录与 4 条永久硬红线清单）
 *
 * 永久硬红线（即使高自主托管模式也永不绕过）：
 * 1. 所有密钥/Token/Header/Env 严格经 `redactSecretFields` 脱敏，绝不回传模型；
 * 2. `restore_backup`、`clean_orphan_cache`、`update_model_route`、`toggle_mcp_server` 永久 `hard_confirm`；
 * 3. `update_workflow_config` 严禁修改 `mainControlAutonomyMode`（防提示词注入自我提权）。
 */

import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { listDirectory } from "@/commands/fs"
import { getMcpServerStatus, getTrustedWorkspaceRoots } from "@/commands/mcp-server"
import type { Tool } from "@/lib/agent/types"
import type { McpConfig } from "@/lib/mcp/config"
import {
  clampChapterTargetChars,
  clampL9MaxLiftRounds,
  clampL9TargetOverall,
  clampMainControlMaxRounds,
  DEFAULT_NOVEL_CONFIG,
} from "@/lib/novel-config-defaults"
import { hasUnsafeEncodedPathTokens, isPathInside, normalizeLexicalPath, normalizePath } from "@/lib/path-utils"
import { isTauri } from "@/lib/platform"
import { getRecentProjects, loadMcpConfig, saveMcpConfig } from "@/lib/project-store"
import { GOOGLE_ANTIGRAVITY_TOS_POLICY } from "@/lib/tos-trigger-monitor"
import { toErrorMessage } from "@/lib/utils"
import type { LlmConfig, MainControlAutonomyMode, NovelConfig } from "@/types/app-config"
import { listSnapshots } from "../chapter/chapter-ingest-snapshot-io"
import { loadCharacterStates } from "../character/character-state"
import { detectDanglingAuraBindings } from "../character/character-aura-store"
import { loadEmotionalArcs } from "../planning/emotional-arcs"
import { collectReadyDraftGapStats, evaluateFormalMemoryGapWarning } from "./memory-gap-helpers"
import { DATA_DOMAINS } from "../export-kit/data-domain-registry"
import { listTrash, moveDomainToTrash, statAllDomains } from "../export-kit/data-manager"
import { buildRedactedDiagnosticBundle } from "../tools/diagnostic-bundle"
import { listChapterDrafts } from "../chapter/draft-manager"
import { inspectExportableChapters } from "../export-kit/export"
import { loadForeshadowingTracker } from "../planning/foreshadowing-tracker"
import { getOptionalWikiState } from "../host-port"
import { listStewardJobs } from "./main-control-job-hub"
import { formatMainControlMcpOutput } from "./main-control-mcp-tools-shared"
import {
  MAIN_CONTROL_HARD_REDLINES,
  redactSecretFields,
  resolveStewardActionPermission,
  stewardCatchFallback,
  tryStewardBumpDataVersion,
  type StewardRiskTier,
} from "./main-control-steward-policy"
import { ALL_STEWARD_COVERED_VIEWS, STEWARD_VIEW_CAPABILITY_MAP } from "./main-control-steward-registry"
import {
  executeBridgedMaintenanceOpsAction,
  isBridgedMaintenanceOpsAction,
  previewBridgedMaintenanceOpsAction,
  type MaintenanceOpsBridgeOptions,
} from "./main-control-steward-ops-bridge"
import { persistNovelConfigPatch } from "../novel-config-persist"
import { loadNovelSessionStatus } from "../novel-session-status"
import { loadProjectionStatusLedger, type ProjectionStatusLedger } from "../projection-status-ledger"
import { inspectWritingStyleCorruption } from "../skills/writing-style-store"
import { buildCanonIndexReconciliation, collectStatusDashboardExtras } from "./status-dashboard-extras"

function isActiveChapterDraft(draft: { status?: string }): boolean {
  return draft.status !== "saved" && draft.status !== "failed"
}

const MAINTENANCE_OPS_STUDIO_ACTION_TIERS: Readonly<Record<string, StewardRiskTier>> =
  Object.freeze({
    inspect_workbench_overview: "read",
    inspect_bookshelf: "read",
    project_create: "hard_confirm",
    project_open: "hard_confirm",
    project_switch: "hard_confirm",
    inspect_status_dashboard: "read",
    inspect_acp_status: "read",
    delegate_antigravity_subagent: "hard_confirm",
    list_backups: "read",
    create_backup: "routine_write",
    restore_backup: "hard_confirm",
    inspect_export_readiness: "read",
    export_book: "routine_write",
    run_diagnostics: "read",
    inspect_storage_stats: "read",
    clean_orphan_cache: "hard_confirm",
    restore_trash_domain: "hard_confirm",
    inspect_model_routes: "read",
    update_model_route: "hard_confirm",
    inspect_workflow_config: "read",
    update_workflow_config: "routine_write",
    inspect_mcp_servers: "read",
    toggle_mcp_server: "hard_confirm",
    list_steward_capabilities: "read",
  })

const ALLOWED_MODEL_ROUTE_FIELDS = new Set<keyof NovelConfig>([
  "reviewModel",
  "summaryModel",
  "extractModel",
  "plannerModel",
  "polishModel",
  "canonAuditModel",
])

const ALLOWED_WORKFLOW_CONFIG_KEYS = new Set<string>([
  "autoPlanningEnabled",
  "sceneBreakdownEnabled",
  "deepChapterReview",
  "literaryPolishAfterGate",
  "l9AutoLiftEnabled",
  "l9TargetOverall",
  "l9MaxLiftRounds",
  "preWriteGateMode",
  "antiAiMode",
  "reviewReasoningEffort",
  "autoGenerateChapterTitle",
  "chapterTargetChars",
  "routeShellMode",
  "enableMultiAgentOutline",
  "mainControlMaxRounds",
])

export interface MaintenanceOpsStudioOptions extends MaintenanceOpsBridgeOptions {
  autonomyMode?: MainControlAutonomyMode
  llmConfig?: LlmConfig
  novelConfig?: NovelConfig
  bumpDataVersion?: () => void
  persistConfigPatch?: typeof persistNovelConfigPatch
  invokeAutoBackup?: (request: { projectPath: string; reason: string }) => Promise<unknown>
  invokeRestoreProject?: (request: { projectPath: string; zipPath: string }) => Promise<unknown>
  loadMcp?: () => Promise<McpConfig | null>
  saveMcp?: (config: McpConfig, projectPath?: string) => Promise<void>
  getTrustedWorkspaceRoots?: () => Promise<string[]>
}

const LOG_SCOPE = "steward-ops"

const WORKFLOW_BOOLEAN_KEYS = new Set<string>([
  "autoPlanningEnabled",
  "sceneBreakdownEnabled",
  "deepChapterReview",
  "literaryPolishAfterGate",
  "l9AutoLiftEnabled",
  "autoGenerateChapterTitle",
  "enableMultiAgentOutline",
])

const WORKFLOW_ENUM_VALUES: Readonly<Record<string, ReadonlySet<string>>> = {
  preWriteGateMode: new Set(["warn", "block"]),
  antiAiMode: new Set(["off", "warn", "block"]),
  reviewReasoningEffort: new Set(["low", "medium", "high"]),
  routeShellMode: new Set(["legacy", "route", "authoritative"]),
}

interface MaintenanceOpsRuntimeOptions extends MaintenanceOpsStudioOptions {
  /** 仅用于无宿主 store（如单测）时在同一运行内维持连续配置写入的最新快照，防止互相覆写。 */
  _fallbackNovelConfigRef?: { current?: NovelConfig }
}

function isAbsolutePathLike(input: string): boolean {
  return input.startsWith("/") || /^[A-Za-z]:[\\/]/.test(input)
}

function asString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function resolveMatchingWikiState(projectPath: string) {
  const wikiState = getOptionalWikiState()
  if (!wikiState?.project?.path) return undefined
  if (projectPath && normalizePath(wikiState.project.path) !== normalizePath(projectPath)) {
    return undefined
  }
  return wikiState
}

function resolveRuntimeLlmConfig(
  projectPath: string,
  options?: MaintenanceOpsRuntimeOptions,
): LlmConfig | undefined {
  return resolveMatchingWikiState(projectPath)?.llmConfig ?? options?.llmConfig ?? getOptionalWikiState()?.llmConfig
}

function resolveRuntimeNovelConfig(
  projectPath: string,
  options?: MaintenanceOpsRuntimeOptions,
): NovelConfig | undefined {
  return (
    resolveMatchingWikiState(projectPath)?.novelConfig ??
    options?._fallbackNovelConfigRef?.current ??
    options?.novelConfig
  )
}

async function persistNovelConfigUpdate(
  projectPath: string,
  patch: Partial<NovelConfig>,
  options?: MaintenanceOpsRuntimeOptions,
): Promise<NovelConfig> {
  const wikiState = resolveMatchingWikiState(projectPath)
  const originPath = wikiState?.project?.path ? normalizePath(wikiState.project.path) : ""
  const persistFn = options?.persistConfigPatch ?? persistNovelConfigPatch
  const prev =
    wikiState?.novelConfig ??
    options?._fallbackNovelConfigRef?.current ??
    options?.novelConfig ??
    DEFAULT_NOVEL_CONFIG
  const { next } = await persistFn({
    patch,
    prev,
    projectId: wikiState?.project?.id,
    projectPath: wikiState?.project?.path ?? projectPath,
    apply: wikiState
      ? (p) => {
          const current = getOptionalWikiState()
          if (!current?.project?.path || normalizePath(current.project.path) !== originPath) return
          current.setNovelConfig(p)
        }
      : () => {},
  })
  if (options?._fallbackNovelConfigRef) {
    options._fallbackNovelConfigRef.current = next
  }
  return next
}

function sanitizeMcpServerSummary(server: McpConfig["servers"][number]): Record<string, unknown> {
  return redactSecretFields({
    id: server.id,
    name: server.name,
    enabled: server.enabled !== false,
    transport: server.transport,
    command: server.command ?? null,
    endpoint: server.endpoint ?? null,
    hasEnv: Boolean(server.env && Object.keys(server.env).length > 0),
    toolCount: server.tools?.length ?? 0,
  }) as Record<string, unknown>
}

async function handleInspectWorkbenchOverview(pp: string): Promise<string> {
  const [chapterStats, drafts, status, snapshots] = await Promise.all([
    stewardCatchFallback(LOG_SCOPE, "检查可导出章节", inspectExportableChapters(pp), null),
    stewardCatchFallback(LOG_SCOPE, "列出章节草稿", listChapterDrafts(pp), []),
    stewardCatchFallback(LOG_SCOPE, "读取会话状态", loadNovelSessionStatus(pp), null),
    stewardCatchFallback(LOG_SCOPE, "列出章节快照", listSnapshots(pp), []),
  ])
  const activeJobs = listStewardJobs(pp).filter((j) => j.status === "running")
  const wikiState = getOptionalWikiState()
  return formatMainControlMcpOutput({
    ok: true,
    action: "inspect_workbench_overview",
    projectName: wikiState?.project?.name ?? null,
    projectPath: normalizePath(pp),
    activeView: wikiState?.activeView ?? null,
    finalChapterCount: chapterStats?.finalCount ?? 0,
    totalWords: chapterStats?.totalWords ?? 0,
    snapshotCount: snapshots.length,
    pendingDraftCount: drafts.filter(isActiveChapterDraft).length,
    lifecycleStatus: status?.status ?? null,
    checkpointStage: status?.current_task?.checkpoint_stage ?? null,
    activeStewardJobs: activeJobs.map((j) => ({
      id: j.id,
      kind: j.kind,
      title: j.title,
      progressCurrent: j.progressCurrent,
      progressTotal: j.progressTotal,
      progressLabel: j.progressLabel,
    })),
  })
}

async function handleInspectStatusDashboard(pp: string): Promise<string> {
  const [chapterStats, snapshots, status, charStates, foreshadows, drafts, emotionalArcs] = await Promise.all([
    stewardCatchFallback(LOG_SCOPE, "检查可导出章节", inspectExportableChapters(pp), null),
    stewardCatchFallback(LOG_SCOPE, "列出章节快照", listSnapshots(pp), []),
    stewardCatchFallback(LOG_SCOPE, "读取会话状态", loadNovelSessionStatus(pp), null),
    stewardCatchFallback(LOG_SCOPE, "读取角色状态", loadCharacterStates(pp), null),
    stewardCatchFallback(LOG_SCOPE, "读取伏笔账本", loadForeshadowingTracker(pp), null),
    stewardCatchFallback(LOG_SCOPE, "列出章节草稿", listChapterDrafts(pp), []),
    stewardCatchFallback(LOG_SCOPE, "读取情绪曲线", loadEmotionalArcs(pp), { beats: [], lastUpdated: "" }),
  ])
  const openForeshadows = (foreshadows?.items ?? []).filter(
    (f) => f.status !== "resolved" && f.status !== "abandoned",
  )
  const activeDrafts = drafts.filter(isActiveChapterDraft)
  const finalChapterCount = chapterStats?.finalCount ?? 0
  const readyStats = collectReadyDraftGapStats(drafts, status)
  const arcBeatCount = emotionalArcs?.beats?.length ?? 0
  const memoryGapWarning = evaluateFormalMemoryGapWarning({
    readyDraftCount: readyStats.readyDraftCount,
    finalChapterCount,
    snapshotCount: snapshots.length,
    arcBeatCount,
    maxReadyChapterNumber: readyStats.maxReadyChapterNumber,
  })
  const { projectionHealth, longformAssets, styleDriftSummary } = await collectStatusDashboardExtras(
    pp,
    arcBeatCount,
  )
  return formatMainControlMcpOutput({
    ok: true,
    action: "inspect_status_dashboard",
    finalChapterCount,
    totalWords: chapterStats?.totalWords ?? 0,
    snapshotCount: snapshots.length,
    pendingDraftCount: activeDrafts.length,
    totalDraftCount: drafts.length,
    archivedDraftCount: Math.max(0, drafts.length - activeDrafts.length),
    readyDraftCount: readyStats.readyDraftCount,
    arcBeatCount,
    memoryGapWarning,
    projectionHealth,
    longformAssets,
    ...(styleDriftSummary ? { styleDriftSummary } : {}),
    characterStateCount: charStates?.characters.length ?? 0,
    foreshadowTotal: foreshadows?.items.length ?? 0,
    foreshadowOpenCount: openForeshadows.length,
    lifecycleStatus: status?.status ?? null,
    checkpointStage: status?.current_task?.checkpoint_stage ?? null,
    canonMigration: status?.canon_migration ?? null,
  })
}

async function handleInspectAcpStatus(options: MaintenanceOpsStudioOptions): Promise<string> {
  const localMcpStatus = isTauri()
    ? await stewardCatchFallback(LOG_SCOPE, "查询本地 MCP 状态", getMcpServerStatus(), null)
    : null
  const subagentEnabled = options.enableAntigravitySubagentTool === true
  return formatMainControlMcpOutput(
    redactSecretFields({
      ok: true,
      action: "inspect_acp_status",
      antigravitySubagentEnabled: subagentEnabled,
      subagentDelegateHint: subagentEnabled
        ? "已启用受控 Antigravity 子智能体委派，可直接调用 delegate_antigravity_subagent 或 maintenance_ops_studio(action='delegate_antigravity_subagent')（需逐次确认）。"
        : "受控 Antigravity 子智能体委派当前未启用（合规 opt-in）；请先在主控页勾选「启用受控 Antigravity 子智能体委托」后再委派。",
      compliancePolicy: {
        policyVersion: GOOGLE_ANTIGRAVITY_TOS_POLICY.policyVersion,
        permittedModes: GOOGLE_ANTIGRAVITY_TOS_POLICY.permittedModes,
        prohibitedModes: GOOGLE_ANTIGRAVITY_TOS_POLICY.prohibitedModes,
        requiresOfficialGuiForAcp: GOOGLE_ANTIGRAVITY_TOS_POLICY.requiresOfficialGuiForAcp,
      },
      localMcpServer: localMcpStatus
        ? {
            running: localMcpStatus.running,
            port: localMcpStatus.port,
            scope: localMcpStatus.scope,
          }
        : null,
    }),
  )
}

function validateRestoreBackupZipPath(pp: string, params: Record<string, unknown>): string {
  const zipPath = asString(params.zipPath)
  if (!zipPath) {
    throw new Error("restore_backup 必须提供项目内的 zipPath。")
  }
  if (hasUnsafeEncodedPathTokens(zipPath)) {
    throw new Error("安全拦截——restore_backup 检测到编码路径穿越字符，已拒绝执行。")
  }
  const normalizedRoot = normalizeLexicalPath(pp)
  const candidateZip = isAbsolutePathLike(zipPath)
    ? zipPath
    : normalizedRoot
      ? `${normalizedRoot}/${normalizePath(zipPath)}`
      : zipPath
  const normalizedZip = normalizeLexicalPath(candidateZip)
  if (
    !normalizedRoot ||
    !normalizedZip ||
    !normalizedZip.toLowerCase().endsWith(".zip") ||
    !isPathInside(normalizedZip, normalizedRoot)
  ) {
    throw new Error("安全拦截——restore_backup 仅允许恢复当前项目目录内的 .zip 备份包。")
  }
  return normalizedZip
}

async function handleRestoreBackup(
  pp: string,
  params: Record<string, unknown>,
  options: MaintenanceOpsRuntimeOptions,
): Promise<string> {
  let normalizedZip: string
  try {
    normalizedZip = validateRestoreBackupZipPath(pp, params)
  } catch (err) {
    return `错误：${toErrorMessage(err)}`
  }
  if (options.invokeRestoreProject) {
    const res = await options.invokeRestoreProject({ projectPath: pp, zipPath: normalizedZip })
    tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
    return formatMainControlMcpOutput(
      redactSecretFields({ ok: true, action: "restore_backup", zipPath: normalizedZip, result: res }),
    )
  }
  if (!isTauri()) {
    return "错误：当前非 Tauri 桌面运行时，无法调用本地恢复命令（canon_restore_project）。"
  }
  const result = await invokeTyped("canon_restore_project", {
    request: { projectPath: pp, zipPath: normalizedZip },
  })
  tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
  return formatMainControlMcpOutput(
    redactSecretFields({ ok: true, action: "restore_backup", zipPath: normalizedZip, result }),
  )
}

const INVALID_MODEL_ERROR_RE =
  /invalid[_ ]?model|unknown[_ ]?model|model.*not[_ ]?found|model.*does not exist|unsupported[_ ]?model|\[object\s+[^\]]+\]|HTTP\s*404/i
const MALFORMED_MODEL_VALUE_RE = /^(?:\[object\s+[^\]]+\]|undefined|null|none)$/i

interface DiagnosticsProjectionFailureItem {
  chapter: number
  projection: string
  error: string
  updatedAt: string
}

interface DiagnosticsProjectionHealthSummary {
  failedCount: number
  communitySummaryFailedCount: number
  communitySummaryConsecutiveFailures: number
  latestCommunitySummaryError: string | null
  failedProjections: DiagnosticsProjectionFailureItem[]
  warnings: string[]
}

function countCommunityConsecutiveFailures(
  ledger: ProjectionStatusLedger | null,
  communityFailedCount: number,
): number {
  const trail = ledger?.auditTrail
  if (Array.isArray(trail) && trail.length > 0) {
    const communityEvents = trail.filter((ev) => ev.projection === "community_summary")
    let streak = 0
    for (let i = communityEvents.length - 1; i >= 0; i -= 1) {
      if (communityEvents[i]!.status === "failed") streak += 1
      else break
    }
    if (streak > 0) return streak
  }
  return communityFailedCount
}

function collectFailedProjectionEntries(
  ledger: ProjectionStatusLedger | null,
  warnings: string[],
): DiagnosticsProjectionFailureItem[] {
  const failedProjections: DiagnosticsProjectionFailureItem[] = []
  for (const [chKey, cellMap] of Object.entries(ledger?.chapters ?? {})) {
    if (!cellMap || typeof cellMap !== "object") continue
    const chNum = Number(chKey)
    const chapter = Number.isFinite(chNum) ? chNum : 0
    for (const [projId, entry] of Object.entries(cellMap)) {
      if (!entry || entry.status !== "failed") continue
      const errText = entry.last_error || "unknown error"
      failedProjections.push({ chapter, projection: projId, error: errText, updatedAt: entry.updated_at || "" })
      if (INVALID_MODEL_ERROR_RE.test(errText)) {
        warnings.push(`投影 ${projId}（第${chapter}章）触发模型配置异常（${errText}），请核查模型路由配置。`)
      }
    }
  }
  failedProjections.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.chapter - a.chapter)
  return failedProjections
}

function appendMalformedModelWarnings(
  llm: LlmConfig | null,
  novel: NovelConfig | null,
  warnings: string[],
): void {
  const modelChecks: Array<[string, string | undefined]> = [
    ["llm.model", llm?.model],
    ["novel.summaryModel", novel?.summaryModel ?? novel?.taskModels?.summary],
    ["novel.extractModel", novel?.extractModel ?? novel?.taskModels?.extract],
  ]
  for (const [label, value] of modelChecks) {
    const trimmed = typeof value === "string" ? value.trim() : ""
    if (trimmed && MALFORMED_MODEL_VALUE_RE.test(trimmed)) {
      warnings.push(`${label} 包含非法模型标识 "${trimmed}"，请更正模型路由配置。`)
    }
  }
}

function summarizeDiagnosticsProjectionHealth(
  ledger: ProjectionStatusLedger | null,
  llm: LlmConfig | null,
  novel: NovelConfig | null,
): DiagnosticsProjectionHealthSummary {
  const warnings: string[] = []
  const failedProjections = collectFailedProjectionEntries(ledger, warnings)
  const communityFailed = failedProjections.filter((item) => item.projection === "community_summary")
  const communityConsecutive = countCommunityConsecutiveFailures(ledger, communityFailed.length)
  const latestCommunitySummaryError = communityFailed[0]?.error ?? null
  if (communityFailed.length > 0) {
    warnings.push(
      `社区摘要投影（community_summary）连续失败 ${communityConsecutive} 次（累计失败 ${communityFailed.length} 章，最近错误：${latestCommunitySummaryError ?? "未知错误"}），请检查 summaryModel/extractModel 配置后重建。`,
    )
  } else if (failedProjections.length > 0) {
    warnings.push(`检测到 ${failedProjections.length} 条派生投影失败，建议在记忆中心或通过 MCP 复查修复。`)
  }
  appendMalformedModelWarnings(llm, novel, warnings)
  return {
    failedCount: failedProjections.length,
    communitySummaryFailedCount: communityFailed.length,
    communitySummaryConsecutiveFailures: communityConsecutive,
    latestCommunitySummaryError,
    failedProjections: failedProjections.slice(0, 10),
    warnings,
  }
}

async function loadOptionalDiagnostic<T>(
  label: string,
  fn: ((projectPath: string) => Promise<T>) | undefined,
  pp: string,
): Promise<T | null> {
  return typeof fn === "function" ? stewardCatchFallback(LOG_SCOPE, label, fn(pp), null) : null
}

function buildDiagnosticsConfigSummary(llm: LlmConfig | null, novel: NovelConfig | null): Record<string, unknown> {
  return redactSecretFields({
    provider: llm?.provider ?? null,
    model: llm?.model ?? null,
    summaryModel: novel?.summaryModel ?? novel?.taskModels?.summary ?? null,
    extractModel: novel?.extractModel ?? novel?.taskModels?.extract ?? null,
    autoPlanningEnabled: novel?.autoPlanningEnabled ?? null,
    mainControlMaxRounds: novel?.mainControlMaxRounds ?? null,
    mainControlAutonomyMode: novel?.mainControlAutonomyMode ?? null,
  }) as Record<string, unknown>
}

function collectDiagnosticsWarnings(
  projectionHealth: DiagnosticsProjectionHealthSummary,
  writingStyleCorruption: Awaited<ReturnType<typeof inspectWritingStyleCorruption>> | null,
  canonReconciliation: Awaited<ReturnType<typeof buildCanonIndexReconciliation>> | null,
): string[] {
  const warnings = [...projectionHealth.warnings]
  if (writingStyleCorruption?.corrupted) {
    warnings.push(
      writingStyleCorruption.repairHint
        ?? `writing-style.json 检测到 ${writingStyleCorruption.corruptedSampleCount} 条污染样本。`,
    )
  }
  if (canonReconciliation?.warnings?.length) warnings.push(...canonReconciliation.warnings)
  return warnings
}

async function handleRunDiagnostics(pp: string, options: MaintenanceOpsRuntimeOptions): Promise<string> {
  const [chapterStats, snapshots, drafts, projectionLedger, writingStyleCorruption, canonReconciliation, auraBindings] = await Promise.all([
    stewardCatchFallback(LOG_SCOPE, "检查可导出章节", inspectExportableChapters(pp), null),
    stewardCatchFallback(LOG_SCOPE, "列出章节快照", listSnapshots(pp), []),
    stewardCatchFallback(LOG_SCOPE, "列出章节草稿", listChapterDrafts(pp), []),
    loadOptionalDiagnostic("读取投影状态账本", loadProjectionStatusLedger, pp),
    loadOptionalDiagnostic("检查文风预设样本完整性", inspectWritingStyleCorruption, pp),
    loadOptionalDiagnostic("对账 facts 与 LanceDB 索引状态", buildCanonIndexReconciliation, pp),
    loadOptionalDiagnostic("巡检角色灵魂悬空绑定", detectDanglingAuraBindings, pp),
  ])
  const llm = resolveRuntimeLlmConfig(pp, options) ?? null
  const novel = resolveRuntimeNovelConfig(pp, options) ?? null
  const projectionHealth = summarizeDiagnosticsProjectionHealth(projectionLedger, llm, novel)
  const diagnosticWarnings = [...collectDiagnosticsWarnings(projectionHealth, writingStyleCorruption, canonReconciliation), ...(auraBindings?.warnings ?? [])]
  const bundle = buildRedactedDiagnosticBundle({
    userAuthorized: true,
    configSummary: buildDiagnosticsConfigSummary(llm, novel),
    snapshotSummary: {
      finalChapterCount: chapterStats?.finalCount ?? 0,
      snapshotCount: snapshots.length,
      pendingDraftCount: drafts.filter(isActiveChapterDraft).length,
      projectionHealth,
      ...(writingStyleCorruption ? { writingStyleCorruption } : {}),
      ...(canonReconciliation ? { canonReconciliation } : {}),
      ...(auraBindings ? { auraBindings } : {}),
    },
  })
  return formatMainControlMcpOutput(
    redactSecretFields({
      ok: true, action: "run_diagnostics", bundle, projectionHealth,
      ...(writingStyleCorruption ? { writingStyleCorruption } : {}),
      ...(canonReconciliation ? { canonReconciliation } : {}),
      ...(auraBindings ? { auraBindings } : {}),
      warnings: diagnosticWarnings,
    }),
  )
}

async function handleCleanOrphanCache(
  pp: string,
  params: Record<string, unknown>,
  options: MaintenanceOpsStudioOptions,
): Promise<string> {
  const domainId = asString(params.domainId)
  const cacheDomains = DATA_DOMAINS.filter((d) => d.risk === "cache")
  const targetDomains = domainId ? cacheDomains.filter((d) => d.id === domainId) : cacheDomains
  if (targetDomains.length === 0) {
    return `错误：安全拦截——仅允许清理 risk="cache" 的缓存数据域（可选：${cacheDomains.map((d) => d.id).join(", ")}）。`
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const cleaned: Array<{ domainId: string; moved: boolean; error?: string }> = []
  for (const domain of targetDomains) {
    try {
      const moved = await moveDomainToTrash(pp, domain, stamp)
      cleaned.push({ domainId: domain.id, moved })
    } catch (err) {
      cleaned.push({ domainId: domain.id, moved: false, error: toErrorMessage(err) })
    }
  }
  tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
  return formatMainControlMcpOutput({
    ok: true,
    action: "clean_orphan_cache",
    stamp,
    recoverableInTrash: true,
    cleaned,
  })
}

function parseSafeModelRoutePatch(params: Record<string, unknown>): {
  safePatch: Partial<NovelConfig>
  rejectedKeys: string[]
} {
  const patchInput = asRecord(params.routePatch)
  if (!patchInput) {
    throw new Error("update_model_route 必须提供 routePatch 对象。")
  }
  const safePatch: Partial<NovelConfig> = {}
  const rejectedKeys: string[] = []
  for (const [k, v] of Object.entries(patchInput)) {
    if (!ALLOWED_MODEL_ROUTE_FIELDS.has(k as keyof NovelConfig)) {
      rejectedKeys.push(k)
      continue
    }
    if (typeof v === "string") {
      ;(safePatch as Record<string, unknown>)[k] = v.trim()
    } else {
      rejectedKeys.push(k)
    }
  }
  if (Object.keys(safePatch).length === 0) {
    throw new Error(
      `update_model_route 未包含合法角色模型字段（被拒绝字段：${rejectedKeys.join(", ") || "无"}）。`,
    )
  }
  return { safePatch, rejectedKeys }
}

async function handleUpdateModelRoute(
  pp: string,
  params: Record<string, unknown>,
  options: MaintenanceOpsRuntimeOptions,
): Promise<string> {
  let parsed: { safePatch: Partial<NovelConfig>; rejectedKeys: string[] }
  try {
    parsed = parseSafeModelRoutePatch(params)
  } catch (err) {
    return `错误：${toErrorMessage(err)}`
  }
  await persistNovelConfigUpdate(pp, parsed.safePatch, options)
  tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
  return formatMainControlMcpOutput({
    ok: true,
    action: "update_model_route",
    updatedRoutes: parsed.safePatch,
    rejectedKeys: parsed.rejectedKeys,
  })
}

const WORKFLOW_NUMERIC_CLAMPERS: Readonly<Record<string, (value: number) => number>> = {
  mainControlMaxRounds: clampMainControlMaxRounds,
  chapterTargetChars: clampChapterTargetChars,
  l9TargetOverall: clampL9TargetOverall,
  l9MaxLiftRounds: clampL9MaxLiftRounds,
}

function applyWorkflowConfigEntry(
  k: string,
  v: unknown,
  safePatch: Partial<NovelConfig>,
  rejectedKeys: string[],
): void {
  if (!ALLOWED_WORKFLOW_CONFIG_KEYS.has(k)) {
    rejectedKeys.push(k)
    return
  }
  const clamper = WORKFLOW_NUMERIC_CLAMPERS[k]
  if (clamper) {
    if (typeof v !== "number" || !Number.isFinite(v)) {
      rejectedKeys.push(k)
      return
    }
    ;(safePatch as Record<string, unknown>)[k] = clamper(v)
    return
  }
  if (WORKFLOW_BOOLEAN_KEYS.has(k)) {
    if (typeof v !== "boolean") {
      rejectedKeys.push(k)
      return
    }
    ;(safePatch as Record<string, unknown>)[k] = v
    return
  }
  if (k in WORKFLOW_ENUM_VALUES) {
    const normalized = typeof v === "string" ? v.trim() : ""
    if (!WORKFLOW_ENUM_VALUES[k].has(normalized)) {
      rejectedKeys.push(k)
      return
    }
    ;(safePatch as Record<string, unknown>)[k] = normalized
    return
  }
  rejectedKeys.push(k)
}

async function handleUpdateWorkflowConfig(
  pp: string,
  params: Record<string, unknown>,
  options: MaintenanceOpsRuntimeOptions,
): Promise<string> {
  const patchInput = asRecord(params.workflowPatch)
  if (!patchInput) return "错误：update_workflow_config 必须提供 workflowPatch 对象。"
  for (const forbiddenKey of [
    "mainControlAutonomyMode",
    "enableAntigravitySubagentTool",
    "enableProjectLifecycleTools",
    "enableUserMcpTools",
  ]) {
    if (forbiddenKey in patchInput) {
      return `错误：安全红线——禁止通过工具修改 ${forbiddenKey}，权限与托管开关只能由用户在主控界面手动切换。`
    }
  }
  const safePatch: Partial<NovelConfig> = {}
  const rejectedKeys: string[] = []
  for (const [k, v] of Object.entries(patchInput)) {
    applyWorkflowConfigEntry(k, v, safePatch, rejectedKeys)
  }
  if (Object.keys(safePatch).length === 0) {
    return `错误：update_workflow_config 未包含合法可写工作流字段（被拒绝字段：${rejectedKeys.join(", ") || "无"}）。`
  }
  await persistNovelConfigUpdate(pp, safePatch, options)
  tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
  return formatMainControlMcpOutput({
    ok: true,
    action: "update_workflow_config",
    updatedConfig: safePatch,
    rejectedKeys,
  })
}

function validateToggleMcpServerParams(params: Record<string, unknown>): {
  serverId: string
  enabled: boolean
} {
  if ("enableUserMcpTools" in params && params.enableUserMcpTools !== undefined) {
    throw new Error(
      "安全红线——禁止通过工具修改 enableUserMcpTools，该开关只能由用户在主控界面手动切换。",
    )
  }
  const serverId = asString(params.serverId)
  const enabled = asBoolean(params.enabled)
  if (!serverId) {
    throw new Error("toggle_mcp_server 必须提供非空的 serverId。")
  }
  if (enabled === undefined) {
    throw new Error("toggle_mcp_server 必须提供 boolean 类型的 enabled。")
  }
  return { serverId, enabled }
}

async function handleToggleMcpServer(
  pp: string,
  params: Record<string, unknown>,
  options: MaintenanceOpsRuntimeOptions,
): Promise<string> {
  let validated: { serverId: string; enabled: boolean }
  try {
    validated = validateToggleMcpServerParams(params)
  } catch (err) {
    return `错误：${toErrorMessage(err)}`
  }
  const loadMcpFn = options.loadMcp ?? loadMcpConfig
  const saveMcpFn = options.saveMcp ?? saveMcpConfig
  const current = (await loadMcpFn()) ?? { servers: [] }
  if (!current.servers.some((s) => s.id === validated.serverId)) {
    return `错误：未找到 MCP 服务 ${validated.serverId}。`
  }
  const nextServers = current.servers.map((s) =>
    s.id === validated.serverId ? { ...s, enabled: validated.enabled } : s,
  )
  await saveMcpFn({ ...current, servers: nextServers }, pp)
  tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
  return formatMainControlMcpOutput(
    redactSecretFields({
      ok: true,
      action: "toggle_mcp_server",
      updated: true,
      changes: { serverId: validated.serverId, enabled: validated.enabled },
    }),
  )
}

async function handleInspectBookshelf(
  pp: string,
  options: MaintenanceOpsRuntimeOptions,
): Promise<string> {
  const readRoots =
    options.getTrustedWorkspaceRoots ??
    options.projectToolsDeps?.getTrustedWorkspaceRoots ??
    getTrustedWorkspaceRoots
  const [recent, trustedRoots] = await Promise.all([
    stewardCatchFallback(LOG_SCOPE, "读取最近项目列表", getRecentProjects(), []),
    stewardCatchFallback(LOG_SCOPE, "读取受信任工作区根目录", readRoots(), []),
  ])
  const currentPath = getOptionalWikiState()?.project?.path ?? pp
  const projectLifecycleEnabled = options.enableProjectLifecycleTools === true
  return formatMainControlMcpOutput({
    ok: true,
    action: "inspect_bookshelf",
    currentProjectPath: currentPath ? normalizePath(currentPath) : null,
    totalProjects: recent.length,
    projects: recent.map((p) => ({ name: p.name, path: normalizePath(p.path) })),
    trustedWorkspaceRoots: trustedRoots.map((root) => normalizePath(root)),
    projectLifecycleEnabled,
    tip: projectLifecycleEnabled
      ? "已启用项目生命周期工具，可调用 maintenance_ops_studio(action='project_create', name, parentDir) 或 project_switch / project_open（均需人工确认）。"
      : "项目生命周期工具当前未启用（opt-in）；请先在主控页勾选「启用项目生命周期工具」后再新建或切换项目。",
  })
}

async function handleListBackups(pp: string): Promise<string> {
  const autoDir = `${normalizePath(pp).replace(/\/+$/, "")}/backups/auto`
  const entries = await stewardCatchFallback(LOG_SCOPE, "读取自动备份目录", listDirectory(autoDir), [])
  const zips = entries
    .filter((e) => !e.is_dir && e.name.toLowerCase().endsWith(".zip"))
    .sort((a, b) => b.name.localeCompare(a.name))
    .map((e) => ({ name: e.name, path: normalizePath(e.path) }))
  return formatMainControlMcpOutput({
    ok: true,
    action: "list_backups",
    backupDir: autoDir,
    total: zips.length,
    backups: zips.slice(0, 30),
  })
}

async function handleCreateBackup(
  pp: string,
  params: Record<string, unknown>,
  options: MaintenanceOpsStudioOptions,
): Promise<string> {
  const reason = asString(params.reason) ?? "main-control-steward-backup"
  if (options.invokeAutoBackup) {
    const res = await options.invokeAutoBackup({ projectPath: pp, reason })
    return formatMainControlMcpOutput(redactSecretFields({ ok: true, action: "create_backup", reason, result: res }))
  }
  if (!isTauri()) {
    return "错误：当前非 Tauri 桌面运行时，无法调用本地 zip 备份命令（canon_auto_backup）。"
  }
  const result = await invokeTyped("canon_auto_backup", {
    request: { projectPath: pp, reason },
  })
  return formatMainControlMcpOutput(redactSecretFields({ ok: true, action: "create_backup", reason, result }))
}

async function handleInspectStorageStats(pp: string): Promise<string> {
  const [domainStats, trashEntries] = await Promise.all([
    stewardCatchFallback(LOG_SCOPE, "统计数据域存储占用", statAllDomains(pp), []),
    stewardCatchFallback(LOG_SCOPE, "读取回收站列表", listTrash(pp), []),
  ])
  const domainMeta = new Map(DATA_DOMAINS.map((d) => [d.id, d]))
  return formatMainControlMcpOutput({
    ok: true,
    action: "inspect_storage_stats",
    domains: domainStats.map((s) => ({
      domainId: s.domainId,
      risk: domainMeta.get(s.domainId)?.risk ?? "unknown",
      presentPaths: s.presentPaths,
      totalBytes: s.totalBytes,
    })),
    trashCount: trashEntries.length,
    trashEntries: trashEntries.slice(0, 20),
  })
}

function handleInspectModelRoutes(pp: string, options: MaintenanceOpsRuntimeOptions): string {
  const llm = resolveRuntimeLlmConfig(pp, options)
  const novel = resolveRuntimeNovelConfig(pp, options)
  const wikiState = resolveMatchingWikiState(pp) ?? getOptionalWikiState()
  const roleRoutes: Record<string, unknown> = {}
  for (const field of ALLOWED_MODEL_ROUTE_FIELDS) {
    roleRoutes[field] = novel?.[field] ?? null
  }
  return formatMainControlMcpOutput(
    redactSecretFields({
      ok: true,
      action: "inspect_model_routes",
      activeProvider: llm?.provider ?? null,
      activeModel: llm?.model ?? null,
      aiChatModel: wikiState?.aiChatModel ?? null,
      defaultLlmModel: wikiState?.defaultLlmModel ?? null,
      roleRoutes,
      note: "所有 API Key、Token 与服务商密钥均已严格脱敏，绝不回传模型。",
    }),
  )
}

async function handleInspectMcpServers(pp: string, options: MaintenanceOpsRuntimeOptions): Promise<string> {
  const loadMcpFn = options.loadMcp ?? loadMcpConfig
  const mcpConfig =
    (await stewardCatchFallback(LOG_SCOPE, "读取 MCP 服务配置", loadMcpFn(), null)) ??
    getOptionalWikiState()?.mcpConfig ??
    null
  const novel = resolveRuntimeNovelConfig(pp, options)
  const servers = (mcpConfig?.servers ?? []).map(sanitizeMcpServerSummary)
  return formatMainControlMcpOutput(
    redactSecretFields({
      ok: true,
      action: "inspect_mcp_servers",
      enableUserMcpTools: Boolean(novel?.enableUserMcpTools),
      serverCount: servers.length,
      servers,
    }),
  )
}

async function dispatchMaintenanceOpsAction(
  pp: string,
  action: string,
  params: Record<string, unknown>,
  autonomyMode: MainControlAutonomyMode,
  options: MaintenanceOpsRuntimeOptions,
): Promise<string> {
  switch (action) {
    case "inspect_workbench_overview":
      return handleInspectWorkbenchOverview(pp)
    case "inspect_bookshelf":
      return handleInspectBookshelf(pp, options)
    case "inspect_status_dashboard":
      return handleInspectStatusDashboard(pp)
    case "inspect_acp_status":
      return handleInspectAcpStatus(options)
    case "list_backups":
      return handleListBackups(pp)
    case "create_backup":
      return handleCreateBackup(pp, params, options)
    case "restore_backup":
      return handleRestoreBackup(pp, params, options)
    case "inspect_export_readiness": {
      const inspection = await inspectExportableChapters(pp)
      const defaultExportDir = `${normalizePath(pp).replace(/\/+$/, "")}/exports`
      return formatMainControlMcpOutput({
        ok: true,
        action,
        finalCount: inspection.finalCount,
        draftCount: inspection.draftCount,
        minChapter: inspection.minChapter,
        maxChapter: inspection.maxChapter,
        totalWords: inspection.totalWords,
        ready: inspection.finalCount > 0,
        defaultExportDir,
        tip: "可继续调用 maintenance_ops_studio(action='export_book', format='docx'|'epub'|'txt'|'markdown'|'pdf'|'finalize') 或顶层 export_book 沙箱导出到项目 exports/ 目录。",
        chaptersPreview: inspection.finalChapters.slice(0, 15),
      })
    }
    case "run_diagnostics":
      return handleRunDiagnostics(pp, options)
    case "inspect_storage_stats":
      return handleInspectStorageStats(pp)
    case "clean_orphan_cache":
      return handleCleanOrphanCache(pp, params, options)
    case "inspect_model_routes":
      return handleInspectModelRoutes(pp, options)
    case "update_model_route":
      return handleUpdateModelRoute(pp, params, options)
    case "inspect_workflow_config": {
      const novel = resolveRuntimeNovelConfig(pp, options)
      const snapshot: Record<string, unknown> = {}
      for (const key of ALLOWED_WORKFLOW_CONFIG_KEYS) {
        snapshot[key] = novel ? (novel as unknown as Record<string, unknown>)[key] ?? null : null
      }
      snapshot.mainControlAutonomyMode = novel?.mainControlAutonomyMode ?? "standard"
      return formatMainControlMcpOutput({ ok: true, action, workflowConfig: snapshot })
    }
    case "update_workflow_config":
      return handleUpdateWorkflowConfig(pp, params, options)
    case "inspect_mcp_servers":
      return handleInspectMcpServers(pp, options)
    case "toggle_mcp_server":
      return handleToggleMcpServer(pp, params, options)
    case "list_steward_capabilities":
      return formatMainControlMcpOutput({
        ok: true,
        action,
        totalCoveredViews: ALL_STEWARD_COVERED_VIEWS.length,
        autonomyMode,
        permanentHardRedlines: MAIN_CONTROL_HARD_REDLINES,
        views: ALL_STEWARD_COVERED_VIEWS.map((view) => {
          const cap = STEWARD_VIEW_CAPABILITY_MAP[view]
          return {
            view: cap.view,
            label: cap.label,
            domain: cap.domain,
            primaryTool: cap.primaryTool,
            actions: cap.actions,
          }
        }),
      })
    default:
      return `错误：maintenance_ops_studio 不支持的 action「${action || "(空)"}」。`
  }
}

const MAINTENANCE_OPS_PARAMETERS: Tool["parameters"] = {
  action: {
    type: "string",
    enum: Object.keys(MAINTENANCE_OPS_STUDIO_ACTION_TIERS),
    description: "要执行的运维与系统管理操作",
    required: true,
  },
  reason: { type: "string", description: "创建自动备份的备注原因（create_backup）" },
  zipPath: {
    type: "string",
    description: "项目内待恢复的备份 zip 路径（restore_backup，强制人工确认）",
  },
  format: {
    type: "string",
    enum: ["txt", "markdown", "pdf", "docx", "epub", "finalize"],
    description: "导出格式（export_book，默认 txt；默认落盘至项目 exports/ 安全目录）",
  },
  exportPath: {
    type: "string",
    description: "项目内安全导出路径（export_book 可选，严禁指向 .novel/.git/QM/wiki/drafts 等受保护目录）",
  },
  mode: {
    type: "string",
    enum: ["all", "range"],
    description: "导出章节范围模式（export_book：all 全本 | range 指定章区间）",
  },
  startChapter: { type: "integer", description: "导出起始章号（export_book range 模式）" },
  endChapter: { type: "integer", description: "导出结束章号（export_book range 模式）" },
  includeDrafts: { type: "boolean", description: "导出是否含未终稿标注（export_book，默认 false）" },
  title: { type: "string", description: "导出书稿标题元数据（export_book 可选）" },
  author: { type: "string", description: "导出书稿作者署名（export_book 可选）" },
  name: {
    type: "string",
    description: "新项目单层安全目录名（project_create 必填，需开启 opt-in 并强制人工确认）",
  },
  parentDir: {
    type: "string",
    description: "新项目受信任工作区父目录绝对路径（project_create 必填，需开启 opt-in 并强制人工确认）",
  },
  path: {
    type: "string",
    description: "目标项目绝对目录路径（project_open / project_switch 必填，须在受信任工作区内并强制人工确认）",
  },
  task: {
    type: "string",
    description: "委派给受控 Antigravity 子智能体的有界任务说明（delegate_antigravity_subagent，需先启用 opt-in 开关并人工确认）",
  },
  role: {
    type: "string",
    enum: ["reviewer", "researcher", "architect", "brainstorm"],
    description: "受控子智能体分工角色（delegate_antigravity_subagent，默认 reviewer）",
  },
  contextExcerpt: { type: "string", description: "附带参考正文或设定摘录（delegate_antigravity_subagent 可选）" },
  model: { type: "string", description: "指定官方 agy 模型 slug（delegate_antigravity_subagent 可选）" },
  effort: {
    type: "string",
    enum: ["low", "medium", "high"],
    description: "子智能体思考强度（delegate_antigravity_subagent 可选）",
  },
  timeoutSecs: { type: "integer", description: "子智能体超时秒数 15–300（delegate_antigravity_subagent，默认 120）" },
  stamp: {
    type: "string",
    description: "回收站批次目录名（restore_trash_domain 必填，强制人工确认）",
  },
  domainId: {
    type: "string",
    description: "数据管理域 ID（clean_orphan_cache 仅限 risk=cache 域；restore_trash_domain 传回收站对应域 ID；均强制人工确认）",
  },
  routePatch: {
    type: "object",
    description:
      "模型路由补丁（仅允许 reviewModel/summaryModel/extractModel/plannerModel/polishModel/canonAuditModel，严禁密钥；强制人工确认）",
  },
  workflowPatch: {
    type: "object",
    description:
      "工作流配置补丁（autoPlanningEnabled/sceneBreakdownEnabled/deepChapterReview/literaryPolishAfterGate/mainControlMaxRounds 等，严禁修改权限/托管开关）",
  },
  serverId: { type: "string", description: "要启停的 MCP 服务 ID（toggle_mcp_server 必填，强制人工确认）" },
  enabled: { type: "boolean", description: "MCP 服务启停目标状态（toggle_mcp_server 必填）" },
}

function previewNonBridgedMaintenanceOpsAction(
  pp: string,
  action: string,
  params: Record<string, unknown>,
  perm: "auto" | "confirm",
): string {
  if (action === "restore_backup") {
    const safeZip = validateRestoreBackupZipPath(pp, params)
    return `【运维总管 · 需确认】restore_backup：将使用项目内备份包 ${safeZip} 覆盖恢复当前项目。`
  }
  if (action === "toggle_mcp_server") {
    const { serverId, enabled } = validateToggleMcpServerParams(params)
    return `【运维总管 · 需确认】toggle_mcp_server：将 MCP 服务「${serverId}」切换为「${enabled ? "启用" : "停用"}」。`
  }
  if (action === "update_model_route") {
    const { safePatch } = parseSafeModelRoutePatch(params)
    const summary = Object.entries(safePatch)
      .map(([k, v]) => `${k}=${String(v || "(默认)")}`)
      .join("，")
    return `【运维总管 · 需确认】update_model_route：更新角色模型路由（${summary}）。`
  }
  const target =
    asString(params.serverId) ??
    asString(params.domainId) ??
    asString(params.zipPath) ??
    asString(params.reason) ??
    ""
  return `【运维总管 · ${perm === "confirm" ? "需确认" : "自动执行"}】maintenance_ops_studio.${action}${target ? ` (${target})` : ""}`
}

export function createMaintenanceOpsStudioTool(
  projectPath: string,
  options: MaintenanceOpsStudioOptions = {},
): Tool {
  const autonomyMode: MainControlAutonomyMode = options.autonomyMode ?? "standard"
  const runtimeOptions: MaintenanceOpsRuntimeOptions = {
    ...options,
    _fallbackNovelConfigRef: { current: options.novelConfig },
  }

  const resolveToolPermission = (params: Record<string, unknown>): "auto" | "confirm" =>
    resolveStewardActionPermission(MAINTENANCE_OPS_STUDIO_ACTION_TIERS, params, autonomyMode)

  return {
    name: "maintenance_ops_studio",
    category: "action",
    permission: "confirm",
    executeTimeoutMs: 0,
    resolvePermission: resolveToolPermission,
    description:
      "全局运维、工作台、书架建书切书、状态总览、受控 Antigravity 子智能体委派、备份恢复、沙箱书稿导出、脱敏诊断、数据存储与回收站恢复、模型路由、运行模板、MCP 管理与总管家能力目录总管。覆盖 workbench / bookshelf / statusDashboard / antigravityAcp / backupExport / exportCenter / diagnosticsCenter / dataManager / trash / modelRoutes / workflowEditor / mcpManager / settings / help。密钥与凭据永久脱敏，绝不回传模型。",
    parameters: MAINTENANCE_OPS_PARAMETERS,
    generatePreview: async (params, signal, context) => {
      const action = asString(params.action) ?? "unknown"
      const pp = projectPath.trim()
      if (isBridgedMaintenanceOpsAction(action)) {
        return previewBridgedMaintenanceOpsAction(pp, action, params, runtimeOptions, signal, context)
      }
      return previewNonBridgedMaintenanceOpsAction(pp, action, params, resolveToolPermission(params))
    },
    execute: async (params, signal, context) => {
      const action = asString(params.action) ?? ""
      const pp = projectPath.trim()
      if (isBridgedMaintenanceOpsAction(action)) {
        return executeBridgedMaintenanceOpsAction(pp, action, params, runtimeOptions, signal, context)
      }
      if (!pp && action !== "inspect_bookshelf" && action !== "list_steward_capabilities") {
        return "错误：缺少项目路径（projectPath）。"
      }
      try {
        return await dispatchMaintenanceOpsAction(pp, action, params, autonomyMode, runtimeOptions)
      } catch (err) {
        return `错误：maintenance_ops_studio(${action}) 执行失败 - ${toErrorMessage(err)}`
      }
    },
  }
}
