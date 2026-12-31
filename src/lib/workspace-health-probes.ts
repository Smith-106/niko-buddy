// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 工作区维护健康探测纯函数模块（Issue #210-8）：
 * 探测写作插件版本漂移（`< BUNDLED_WRITER_PLUGIN_VERSION` 或托管脚手架过期），
 * 供 Doctor 与启动/状态检查通道输出只读维护提示。
 * （自动备份保留分桶由 Rust `canon/export_retention.rs::prune_auto_backups` 执行，
 * 孤儿派生索引探测由 Rust `local_index_store::detect_orphan_project_indexes` 在启动阶段执行。）
 */

export const BUNDLED_WRITER_PLUGIN_VERSION = "1.8.0"

export interface WriterPluginDriftInput {
  pluginVersion?: string | null
  projectState: "synced" | "needs_update" | "not_synced"
  projectVersion: string | null
  isolatedPluginUpToDate?: boolean
}

export interface WriterPluginVersionDriftReport {
  severity: "warn"
  installedVersion: string | null
  expectedVersion: string
  projectState: WriterPluginDriftInput["projectState"]
  reason: string
}

export interface WorkspaceMaintenanceHint {
  kind: "writer_plugin_drift"
  severity: "info" | "warn"
  summary: string
  detail: string
}

export interface WorkspaceMaintenanceProbeInput {
  writerPluginStatus?: WriterPluginDriftInput | null
  bundledPluginVersion?: string
}

/**
 * 解析严格三段语义版本号（兼容可选 `v` 前缀与 prerelease/build 后缀）。
 */
function parseSemverCore(raw: string): [number, number, number] | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const withoutPrefix = trimmed.startsWith("v") ? trimmed.slice(1) : trimmed
  const core = withoutPrefix.split(/[-+]/, 1)[0] ?? ""
  const parts = core.split(".")
  if (parts.length !== 3) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null
    const parsed = Number.parseInt(part, 10)
    if (!Number.isSafeInteger(parsed)) return null
    nums.push(parsed)
  }
  return [nums[0]!, nums[1]!, nums[2]!]
}

/**
 * 比较两个语义版本号核心段；无法解析任一版本时返回 `null`。
 */
function compareSemver(a: string, b: string): number | null {
  const parsedA = parseSemverCore(a)
  const parsedB = parseSemverCore(b)
  if (!parsedA || !parsedB) return null
  for (let i = 0; i < 3; i += 1) {
    const diff = parsedA[i]! - parsedB[i]!
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  return 0
}

/**
 * 判断 `installed` 是否严格低于 `expected`。
 */
function isSemverOlder(installed: string, expected: string): boolean {
  const cmp = compareSemver(installed, expected)
  return cmp !== null && cmp < 0
}

/**
 * 探测当前项目写作插件是否存在版本漂移（`< WRITER_PLUGIN_VERSION` 或隔离/项目脚手架过期）。
 */
export function detectWriterPluginVersionDrift(
  status: WriterPluginDriftInput,
  bundledVersion = status.pluginVersion?.trim() || BUNDLED_WRITER_PLUGIN_VERSION,
): WriterPluginVersionDriftReport | null {
  if (status.projectState === "not_synced") {
    return null
  }
  const installed = status.projectVersion?.trim() || null
  if (installed && isSemverOlder(installed, bundledVersion)) {
    return {
      severity: "warn",
      installedVersion: installed,
      expectedVersion: bundledVersion,
      projectState: status.projectState,
      reason: `Workspace writer plugin version ${installed} is older than bundled ${bundledVersion}`,
    }
  }
  if (status.projectState === "needs_update" || status.isolatedPluginUpToDate === false) {
    return {
      severity: "warn",
      installedVersion: installed,
      expectedVersion: bundledVersion,
      projectState: status.projectState,
      reason: `Workspace writer plugin scaffold requires update to ${bundledVersion}`,
    }
  }
  return null
}

/**
 * 构建工作区写作插件漂移的只读维护提示，供 Doctor 与启动/状态检查通道消费。
 */
export function buildWorkspaceMaintenanceHints(
  input: WorkspaceMaintenanceProbeInput,
): WorkspaceMaintenanceHint[] {
  const hints: WorkspaceMaintenanceHint[] = []
  if (input.writerPluginStatus) {
    const drift = detectWriterPluginVersionDrift(
      input.writerPluginStatus,
      input.bundledPluginVersion,
    )
    if (drift) {
      hints.push({
        kind: "writer_plugin_drift",
        severity: "warn",
        summary: `Writer plugin update available (${drift.installedVersion ?? "legacy"} -> ${drift.expectedVersion})`,
        detail: drift.reason,
      })
    }
  }
  return hints
}
