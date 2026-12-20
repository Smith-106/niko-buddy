// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 主控总管家安全分层与高自主托管权限策略（Wave 0）。
 *
 * 硬边界（四大永久红线，即使在 `high_autonomy` 模式下也绝不放宽）：
 * 1. 正式正文采纳与正式记忆直写：`draft.accept` / `write_memory` 永久禁止自动执行；
 * 2. 删除与破坏性整份覆写：`delete_*` / `replace` / 清理缓存等始终强制 `confirm`；
 * 3. 备份恢复覆盖磁盘：`restore_backup` 始终强制 `confirm`；
 * 4. 密钥、模型路由、外部 MCP 开关、项目生命周期与 Antigravity 子智能体委派：
 *    密钥永不暴露给模型；修改路由/MCP/项目生命周期/委派始终强制 `confirm`。
 */

import type { Tool, ToolPermission } from "@/lib/agent/types"
import { logger, toErrorMessage } from "@/lib/utils"
import type { MainControlAutonomyMode } from "@/types/app-config"
import { getWikiStorePort } from "../host-port"

export type StewardRiskTier = "read" | "routine_write" | "hard_confirm"

export const MAIN_CONTROL_HARD_REDLINES = [
  "formal_draft_accept",
  "destructive_overwrite_or_delete",
  "backup_restore",
  "secrets_and_external_permissions",
] as const

export type MainControlHardRedline = (typeof MAIN_CONTROL_HARD_REDLINES)[number]

/**
 * 在高自主托管模式下允许降级为 auto 的既有非破坏性常规规划/闭环工具集合。
 * 严禁包含：project_create / project_open / project_switch / delegate_antigravity_subagent /
 * 外部用户 MCP 工具 / write_memory / draft.accept。
 */
const ROUTINE_WRITE_AUTO_ALLOWLIST: ReadonlySet<string> = new Set([
  "write_chapter",
  "write_outline_node",
  "director_upsert_world",
  "character_upsert",
  "foreshadowing_upsert",
  "rules_upsert_book_rules",
  "director_commit_phase",
  "compass_update",
  "subplot_upsert",
  "draft_record_review",
  "workflow_settle_arc",
  "export_book",
])

/** 携带 `mode: "replace"` 或 `overwrite: true` 时必须维持硬确认的工具。 */
const REPLACE_GUARDED_TOOLS: ReadonlySet<string> = new Set([
  "director_upsert_world",
  "rules_upsert_book_rules",
  "compass_update",
  "write_outline_node",
])

const SECRET_KEY_RE =
  /(?:api[_-]?key|token|secret|password|passwd|authorization|bearer|credential|cookie|private[_-]?key|access[_-]?key|refresh[_-]?token)/i

/** 按风险等级与当前自主模式解析工具权限（未知等级按 fail-closed 强制 confirm）。 */
export function resolveStewardPermission(
  tier: StewardRiskTier | undefined,
  mode: MainControlAutonomyMode,
): ToolPermission {
  if (tier === "read") return "auto"
  if (tier === "routine_write") {
    return mode === "high_autonomy" ? "auto" : "confirm"
  }
  return "confirm"
}

/** 按 action 映射表解析域总管工具本次调用的动态权限（未知 action 一律 fail-closed confirm）。 */
export function resolveStewardActionPermission(
  actionTiers: Readonly<Record<string, StewardRiskTier>>,
  params: Record<string, unknown>,
  mode: MainControlAutonomyMode,
): ToolPermission {
  const action = typeof params.action === "string" ? params.action.trim() : ""
  const tier = action ? actionTiers[action] : undefined
  if (!tier) return "confirm"
  const normalizedMode = typeof params.mode === "string" ? params.mode.trim().toLowerCase() : ""
  if (
    tier === "routine_write" &&
    (normalizedMode === "replace" || params.overwrite === true || params.destructive === true)
  ) {
    return "confirm"
  }
  return resolveStewardPermission(tier, mode)
}

/**
 * 为既有主控写工具叠加高自主托管动态权限判定：
 * - `standard` 模式下原样返回，零行为变更；
 * - `high_autonomy` 模式下仅对白名单内常规非破坏性写工具在非覆写路径上放行 `auto`；
 * - 任何含 `mode: "replace"` / `overwrite: true` 或不在白名单中的工具永远保持 `confirm`。
 */
export function applyAutonomyModeToTool(
  tool: Tool,
  mode: MainControlAutonomyMode,
): Tool {
  if (mode !== "high_autonomy") return tool
  if (tool.resolvePermission) return tool
  if (tool.permission !== "confirm" && tool.category !== "write") return tool
  if (!ROUTINE_WRITE_AUTO_ALLOWLIST.has(tool.name)) return tool

  const guarded = REPLACE_GUARDED_TOOLS.has(tool.name)
  return {
    ...tool,
    resolvePermission: (params) => {
      const normalizedMode = typeof params.mode === "string" ? params.mode.trim().toLowerCase() : ""
      if (guarded && (normalizedMode === "replace" || params.overwrite === true)) {
        return "confirm"
      }
      return "auto"
    },
  }
}

/** 递归脱敏任意配置/诊断对象中的密钥、Token、Authorization 等敏感字段。 */
export function redactSecretFields(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value
  if (depth > 8) {
    return typeof value === "object" || typeof value === "string" ? "[REDACTED_MAX_DEPTH]" : value
  }
  if (typeof value === "string") {
    if (/^\s*(?:Bearer|Basic)\s+\S+/i.test(value)) {
      return "[REDACTED]"
    }
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecretFields(item, depth + 1))
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(key)) {
        if (typeof entry === "string") {
          out[key] = entry.trim() ? "[REDACTED]" : ""
        } else if (entry && typeof entry === "object") {
          out[key] = "[REDACTED]"
        } else {
          out[key] = entry
        }
      } else {
        out[key] = redactSecretFields(entry, depth + 1)
      }
    }
    return out
  }
  return value
}

/** 总管家只读聚合兜底包装：记录明确告警日志后返回降级值（杜绝静默吞错）。 */
export async function stewardCatchFallback<T>(
  scope: string,
  label: string,
  promise: Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await promise
  } catch (err) {
    logger.warn(scope, `${label} 失败，已降级使用默认值`, { error: toErrorMessage(err) })
    return fallback
  }
}

/** 总管家写操作后刷新宿主 dataVersion（测试未注册 host-port 时记录告警并跳过）。 */
export function tryStewardBumpDataVersion(scope: string, bumpDataVersion?: () => void): void {
  try {
    if (bumpDataVersion) {
      bumpDataVersion()
      return
    }
    getWikiStorePort().getState().bumpDataVersion()
  } catch (err) {
    logger.warn(scope, "刷新 dataVersion 跳过（host-port 未就绪）", { error: toErrorMessage(err) })
  }
}
