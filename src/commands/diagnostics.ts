// SPDX-License-Identifier: GPL-3.0-only

import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"

/** Rust 侧近期诊断日志与 panic 摘要快照（对应 `src-tauri/src/commands/log_diagnostic.rs`）。 */
export interface RecentDiagnosticLogsResponse {
  appVersion: string
  os: string
  arch: string
  recentPanics: string[]
  logLines: string[]
}

/**
 * 读取 Rust 后端近期已脱敏日志尾部与崩溃摘要。
 * 仅在 Tauri 桌面运行时调用；参数 `maxLines` 通过 camelCase 映射至 Rust `max_lines`。
 */
export async function getRecentDiagnosticLogs(
  maxLines?: number,
): Promise<RecentDiagnosticLogsResponse> {
  if (maxLines === undefined) {
    return invokeTyped("get_recent_diagnostic_logs", {})
  }
  return invokeTyped("get_recent_diagnostic_logs", { maxLines })
}
