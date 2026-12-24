// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 运维总管（`maintenance_ops_studio`）直调桥接层：
 * 将 `export_book`、`project_create` / `project_open` / `project_switch`、
 * `delegate_antigravity_subagent` 与 `restore_trash_domain` 无缝委托至既有经过安全验证的底层工具，
 * 避免重复实现路径沙箱、受信任目录校验与 Google Antigravity ToS 合规守卫。
 */

import type { Tool, ToolExecutionContext } from "@/lib/agent/types"
import { hasUnsafeEncodedPathTokens } from "@/lib/path-utils"
import { toErrorMessage } from "@/lib/utils"
import type { LlmConfig } from "@/types/app-config"
import { DATA_DOMAINS } from "../export-kit/data-domain-registry"
import { listTrash, restoreDomainFromTrash } from "../export-kit/data-manager"
import {
  assertAntigravitySandboxParam,
  createMainControlAntigravitySubagentTools,
  type MainControlAntigravitySubagentToolDeps,
} from "./main-control-antigravity-tool"
import {
  createMainControlClosureTools,
  type MainControlClosureToolDeps,
} from "./main-control-closure-tools"
import { assertStage2ProjectPath, formatMainControlMcpOutput } from "./main-control-mcp-tools-shared"
import {
  createMainControlProjectTools,
  type MainControlProjectToolDeps,
} from "./main-control-project-tools"
import { tryStewardBumpDataVersion } from "./main-control-steward-policy"

const LOG_SCOPE = "steward-ops-bridge"
const SAFE_TRASH_STAMP_RE = /^[A-Za-z0-9._-]{1,128}$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const WINDOWS_RESERVED_CHAR_RE = /[<>:"|?*]/

const EXPORT_BOOK_PARAM_KEYS = [
  "format",
  "exportPath",
  "mode",
  "startChapter",
  "endChapter",
  "includeDrafts",
  "title",
  "author",
] as const

const SUBAGENT_PARAM_KEYS = [
  "task",
  "role",
  "contextExcerpt",
  "model",
  "effort",
  "timeoutSecs",
  "bypassCache",
] as const

const PROJECT_LIFECYCLE_OPT_IN_REQUIRED_MSG =
  "错误：项目生命周期操作（project_create / project_open / project_switch）为显式 opt-in 能力，当前未启用。请先在主控页勾选「启用项目生命周期工具」（勾选后自动记住配置），再重新发起操作。"

const ANTIGRAVITY_OPT_IN_REQUIRED_MSG =
  "错误：受控 Antigravity 子智能体委派（delegate_antigravity_subagent）为显式 opt-in 合规能力，当前未启用。请先在主控页勾选「启用受控 Antigravity 子智能体委托」（勾选后自动记住配置），再重新发起委派。"

const BRIDGED_MAINTENANCE_OPS_ACTION_SET: ReadonlySet<string> = new Set([
  "export_book",
  "project_create",
  "project_open",
  "project_switch",
  "delegate_antigravity_subagent",
  "restore_trash_domain",
])

export interface MaintenanceOpsBridgeOptions {
  llmConfig?: LlmConfig
  enableProjectLifecycleTools?: boolean
  enableAntigravitySubagentTool?: boolean
  closureToolsDeps?: Partial<MainControlClosureToolDeps>
  projectToolsDeps?: Partial<MainControlProjectToolDeps>
  antigravitySubagentDeps?: Partial<MainControlAntigravitySubagentToolDeps>
  bumpDataVersion?: () => void
}

export function isBridgedMaintenanceOpsAction(action: string): boolean {
  return BRIDGED_MAINTENANCE_OPS_ACTION_SET.has(action)
}

export function isSafeTrashStamp(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 128) return false
  if (raw !== raw.trim()) return false
  if (CONTROL_CHAR_RE.test(raw) || WINDOWS_RESERVED_CHAR_RE.test(raw)) return false
  if (hasUnsafeEncodedPathTokens(raw)) return false
  if (raw.includes("..") || raw.startsWith(".") || raw.endsWith(".")) return false
  return SAFE_TRASH_STAMP_RE.test(raw)
}

function pickDefinedParams(
  source: Record<string, unknown>,
  allowedKeys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of allowedKeys) {
    if (key in source && source[key] !== undefined) {
      out[key] = source[key]
    }
  }
  return out
}

function findToolByName(tools: readonly Tool[], name: string): Tool {
  const found = tools.find((item) => item.name === name)
  if (!found) {
    throw new Error(`内部桥接工具 ${name} 未注册`)
  }
  return found
}

function resolveExportBookTool(pp: string, options: MaintenanceOpsBridgeOptions): Tool {
  const tools = createMainControlClosureTools(pp, {
    llmConfig: options.llmConfig,
    ...options.closureToolsDeps,
  })
  return findToolByName(tools, "export_book")
}

function resolveProjectLifecycleTool(
  action: "project_create" | "project_open" | "project_switch",
  options: MaintenanceOpsBridgeOptions,
): Tool {
  const tools = createMainControlProjectTools(options.projectToolsDeps)
  return findToolByName(tools, action)
}

function resolveAntigravitySubagentTool(pp: string, options: MaintenanceOpsBridgeOptions): Tool {
  const tools = createMainControlAntigravitySubagentTools(pp, options.antigravitySubagentDeps)
  return findToolByName(tools, "delegate_antigravity_subagent")
}

function validateRestoreTrashParams(
  pp: string,
  params: Record<string, unknown>,
  options: MaintenanceOpsBridgeOptions,
) {
  const safeRoot = assertStage2ProjectPath(
    pp,
    "restore_trash_domain",
    options.closureToolsDeps?.expectedProjectPath,
  )
  if (!isSafeTrashStamp(params.stamp)) {
    throw new Error("restore_trash_domain 需要合法单层回收站批次 stamp（不含空白、保留字符、路径分隔符或编码穿越）")
  }
  const domainId = typeof params.domainId === "string" ? params.domainId.trim() : ""
  const domain = DATA_DOMAINS.find((d) => d.id === domainId)
  if (!domain) {
    throw new Error(`restore_trash_domain 未知数据域「${domainId || "(空)"}」`)
  }
  return { root: safeRoot, stamp: params.stamp, domain }
}

/** 为桥接动作生成与底层工具完全一致的安全确认预览。 */
export async function previewBridgedMaintenanceOpsAction(
  pp: string,
  action: string,
  params: Record<string, unknown>,
  options: MaintenanceOpsBridgeOptions,
  signal?: AbortSignal,
  context?: ToolExecutionContext,
): Promise<string> {
  if (action === "export_book") {
    if (!pp) throw new Error("缺少项目路径（projectPath），无法导出书稿。")
    const tool = resolveExportBookTool(pp, options)
    const forwarded = pickDefinedParams(params, EXPORT_BOOK_PARAM_KEYS)
    return tool.generatePreview ? tool.generatePreview(forwarded, signal, context) : "即将导出书稿（需确认）"
  }
  if (action === "project_create" || action === "project_open" || action === "project_switch") {
    if (options.enableProjectLifecycleTools !== true) {
      throw new Error(PROJECT_LIFECYCLE_OPT_IN_REQUIRED_MSG)
    }
    const tool = resolveProjectLifecycleTool(action, options)
    const forwarded =
      action === "project_create"
        ? pickDefinedParams(params, ["name", "parentDir"])
        : pickDefinedParams(params, ["path"])
    return tool.generatePreview
      ? tool.generatePreview(forwarded, signal, context)
      : `即将执行 ${action}（需用户确认）`
  }
  if (action === "delegate_antigravity_subagent") {
    if (options.enableAntigravitySubagentTool !== true) {
      throw new Error(ANTIGRAVITY_OPT_IN_REQUIRED_MSG)
    }
    assertAntigravitySandboxParam(params)
    const tool = resolveAntigravitySubagentTool(pp, options)
    const forwarded = pickDefinedParams(params, SUBAGENT_PARAM_KEYS)
    return tool.generatePreview
      ? tool.generatePreview(forwarded, signal, context)
      : "即将委派受控 Antigravity 子智能体（需用户确认）"
  }
  if (action === "restore_trash_domain") {
    const { stamp, domain } = validateRestoreTrashParams(pp, params, options)
    return [
      "【运维总管 · 需确认】从回收站恢复数据域（尚未写入磁盘）：",
      `- 回收站批次：${stamp}`,
      `- 目标数据域：${domain.id}（风险等级：${domain.risk}）`,
      "确认后仅将白名单内条目从回收站复制回项目数据目录，若目标已有同名数据将被替换。",
    ].join("\n")
  }
  throw new Error(`未知桥接运维动作：${action}`)
}

/** 执行桥接动作（完全复用既有沙箱导出、受信任工作区与 Antigravity ToS 安全链路）。 */
export async function executeBridgedMaintenanceOpsAction(
  pp: string,
  action: string,
  params: Record<string, unknown>,
  options: MaintenanceOpsBridgeOptions,
  signal?: AbortSignal,
  context?: ToolExecutionContext,
): Promise<string> {
  if (action === "export_book") {
    if (!pp) return "错误：缺少项目路径（projectPath），无法导出书稿。"
    const tool = resolveExportBookTool(pp, options)
    const forwarded = pickDefinedParams(params, EXPORT_BOOK_PARAM_KEYS)
    return tool.execute(forwarded, signal, context)
  }
  if (action === "project_create" || action === "project_open" || action === "project_switch") {
    if (options.enableProjectLifecycleTools !== true) {
      return PROJECT_LIFECYCLE_OPT_IN_REQUIRED_MSG
    }
    const tool = resolveProjectLifecycleTool(action, options)
    const forwarded =
      action === "project_create"
        ? pickDefinedParams(params, ["name", "parentDir"])
        : pickDefinedParams(params, ["path"])
    return tool.execute(forwarded, signal, context)
  }
  if (action === "delegate_antigravity_subagent") {
    if (options.enableAntigravitySubagentTool !== true) {
      return ANTIGRAVITY_OPT_IN_REQUIRED_MSG
    }
    try {
      assertAntigravitySandboxParam(params)
    } catch (err) {
      return `错误：delegate_antigravity_subagent 执行失败 - ${toErrorMessage(err)}`
    }
    const tool = resolveAntigravitySubagentTool(pp, options)
    const forwarded = pickDefinedParams(params, SUBAGENT_PARAM_KEYS)
    return tool.execute(forwarded, signal, context)
  }
  if (action === "restore_trash_domain") {
    try {
      const { root, stamp, domain } = validateRestoreTrashParams(pp, params, options)
      const entries = await listTrash(root)
      const matched = entries.find((e) => e.stamp === stamp && e.domainIds.includes(domain.id))
      if (!matched) {
        return `错误：回收站中未找到批次「${stamp}」下的数据域「${domain.id}」。`
      }
      await restoreDomainFromTrash(root, domain, stamp)
      tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
      return formatMainControlMcpOutput({
        ok: true,
        action: "restore_trash_domain",
        restored: true,
        stamp,
        domainId: domain.id,
      })
    } catch (err) {
      return `错误：restore_trash_domain 执行失败 - ${toErrorMessage(err)}`
    }
  }
  return `错误：未知桥接运维动作「${action}」。`
}
