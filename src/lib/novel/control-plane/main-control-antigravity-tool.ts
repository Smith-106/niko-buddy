// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * MainControl 受控 Antigravity (`agy -p`) 子智能体工具（opt-in 确认式）。
 *
 * 合规边界（Google Antigravity Additional Terms §6，2026-11-30）：
 * - 仅以「受控工具/子智能体（`harness_tool_or_subagent`）+ 官方 headless（`cli_headless`）」
 *   方式委派给未修改官方 `agy` 二进制，绝不构造 raw model proxy 或传输 OAuth 凭据；
 * - 默认不挂载于基础 22 项 `MAIN_CONTROL_TOOLS`，需调用方显式传
 *   `enableAntigravitySubagentTool: true` 才注册；
 * - 工具级别为 `category: "action"` + `permission: "confirm"`，每次外部委派均须人工确认；
 * - 严格保持 Draft-first：子智能体仅返回结构化分析/建议，绝不自动采纳草稿或改写正式章节。
 */

import {
  ANTIGRAVITY_SUBAGENT_EFFORTS,
  ANTIGRAVITY_SUBAGENT_ROLES,
  runAntigravitySubagent,
  type AntigravitySubagentEffort,
  type AntigravitySubagentResult,
  type AntigravitySubagentRole,
  type AntigravitySubagentRunRequest,
} from "@/lib/antigravity-acp-client"
import type { Tool } from "@/lib/agent/types"
import { isTauri } from "@/lib/platform"
import {
  GOOGLE_ANTIGRAVITY_TOS_POLICY,
  isGoogleAntigravityModePermitted,
} from "@/lib/tos-trigger-monitor"
import { toErrorMessage } from "@/lib/utils"
import { formatMainControlMcpOutput } from "./main-control-mcp-tools"

export const MAIN_CONTROL_ANTIGRAVITY_SUBAGENT_TOOL_NAMES = [
  "delegate_antigravity_subagent",
] as const

export type MainControlAntigravitySubagentToolName =
  (typeof MAIN_CONTROL_ANTIGRAVITY_SUBAGENT_TOOL_NAMES)[number]

export interface MainControlAntigravitySubagentToolDeps {
  isDesktop: () => boolean
  runSubagent: (
    request: AntigravitySubagentRunRequest,
    options?: { signal?: AbortSignal },
  ) => Promise<AntigravitySubagentResult>
  maxOutputChars?: number
}

const DEFAULT_ROLE: AntigravitySubagentRole = "reviewer"
const DEFAULT_TIMEOUT_SECS = 120
const MIN_TIMEOUT_SECS = 15
const MAX_TIMEOUT_SECS = 300
const MAX_TASK_CHARS = 16_000
const MAX_CONTEXT_CHARS = 32_000
const MAX_MODEL_SLUG_CHARS = 80
const MODEL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/

const ROLE_LABELS: Record<AntigravitySubagentRole, string> = {
  reviewer: "审校（continuity / 去 AI 味评估）",
  researcher: "调研（设定核对与资料梳理）",
  architect: "架构评估（大纲节奏与伏笔回收）",
  brainstorm: "头脑风暴（剧情分支与冲突灵感）",
}

interface ValidatedSubagentArgs {
  task: string
  role: AntigravitySubagentRole
  contextExcerpt: string | null
  model: string | null
  effort: AntigravitySubagentEffort | null
  sandbox: boolean
  timeoutSecs: number
}

/** 零分配统计 Unicode 码点长度（跳过 UTF-16 代理对低位单元），避免 Array.from 产生大数组。 */
function unicodeLength(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i += 1
    }
    count += 1
  }
  return count
}

/** O(1) 短路检查 Unicode 码点长度是否超过上限（UTF-16 长度 <= 上限时必不超限）。 */
function exceedsUnicodeLength(text: string, maxChars: number): boolean {
  if (text.length <= maxChars) return false
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i += 1
    }
    count += 1
    if (count > maxChars) return true
  }
  return false
}

function assertCompliancePermitted(): void {
  if (
    !isGoogleAntigravityModePermitted("harness_tool_or_subagent") ||
    !isGoogleAntigravityModePermitted("cli_headless")
  ) {
    throw new Error(
      `当前 Google Antigravity 合规策略（${GOOGLE_ANTIGRAVITY_TOS_POLICY.policyVersion}）未放行受控 headless 子智能体模式`,
    )
  }
}

/** 强制校验受控 Antigravity 子智能体 `sandbox` 参数：仅允许缺省/null/true，禁止非布尔值或显式关闭。 */
export function assertAntigravitySandboxParam(params: Record<string, unknown>): void {
  if (params.sandbox !== undefined && params.sandbox !== null) {
    if (typeof params.sandbox !== "boolean") {
      throw new Error("sandbox 参数必须为布尔值")
    }
    if (params.sandbox === false) {
      throw new Error("安全锁定：受控 Antigravity 子智能体强制开启 --sandbox，禁止关闭沙箱")
    }
  }
}

function validateSubagentParams(params: Record<string, unknown>): ValidatedSubagentArgs {
  assertCompliancePermitted()

  if (typeof params.task !== "string") {
    throw new Error("task 参数必须为非空字符串")
  }
  if (params.task.includes("\0")) {
    throw new Error("task 参数不能包含空字节 (NUL)")
  }
  const task = params.task.trim()
  if (!task) {
    throw new Error("task 参数不能为空")
  }
  if (exceedsUnicodeLength(task, MAX_TASK_CHARS)) {
    throw new Error(`task 参数过长：超过 ${MAX_TASK_CHARS} 字符上限`)
  }

  let role: AntigravitySubagentRole = DEFAULT_ROLE
  if (params.role !== undefined && params.role !== null) {
    if (typeof params.role !== "string") {
      throw new Error("role 参数必须为字符串")
    }
    const normalizedRole = params.role.trim().toLowerCase()
    if (normalizedRole) {
      if (!(ANTIGRAVITY_SUBAGENT_ROLES as readonly string[]).includes(normalizedRole)) {
        throw new Error(
          `非法 role「${params.role}」，仅支持：${ANTIGRAVITY_SUBAGENT_ROLES.join(", ")}`,
        )
      }
      role = normalizedRole as AntigravitySubagentRole
    }
  }

  let contextExcerpt: string | null = null
  if (params.contextExcerpt !== undefined && params.contextExcerpt !== null) {
    if (typeof params.contextExcerpt !== "string") {
      throw new Error("contextExcerpt 参数必须为字符串")
    }
    if (params.contextExcerpt.includes("\0")) {
      throw new Error("contextExcerpt 参数不能包含空字节 (NUL)")
    }
    const trimmedContext = params.contextExcerpt.trim()
    if (trimmedContext) {
      if (exceedsUnicodeLength(trimmedContext, MAX_CONTEXT_CHARS)) {
        throw new Error(`contextExcerpt 参数过长：超过 ${MAX_CONTEXT_CHARS} 字符上限`)
      }
      contextExcerpt = trimmedContext
    }
  }

  let model: string | null = null
  if (params.model !== undefined && params.model !== null) {
    if (typeof params.model !== "string") {
      throw new Error("model 参数必须为字符串")
    }
    const trimmedModel = params.model.trim()
    if (trimmedModel) {
      if (trimmedModel.startsWith("-")) {
        throw new Error("非法 model 参数：不允许以 `-` 开头")
      }
      if (trimmedModel.length > MAX_MODEL_SLUG_CHARS || !MODEL_SLUG_RE.test(trimmedModel)) {
        throw new Error("非法 model 参数：仅允许 [A-Za-z0-9._:-] 模型标识")
      }
      model = trimmedModel
    }
  }

  let effort: AntigravitySubagentEffort | null = null
  if (params.effort !== undefined && params.effort !== null) {
    if (typeof params.effort !== "string") {
      throw new Error("effort 参数必须为字符串")
    }
    const normalizedEffort = params.effort.trim().toLowerCase()
    if (normalizedEffort) {
      if (!(ANTIGRAVITY_SUBAGENT_EFFORTS as readonly string[]).includes(normalizedEffort)) {
        throw new Error(
          `非法 effort「${params.effort}」，仅支持：${ANTIGRAVITY_SUBAGENT_EFFORTS.join(", ")}`,
        )
      }
      effort = normalizedEffort as AntigravitySubagentEffort
    }
  }

  assertAntigravitySandboxParam(params)
  const sandbox = true

  let timeoutSecs = DEFAULT_TIMEOUT_SECS
  if (params.timeoutSecs !== undefined && params.timeoutSecs !== null) {
    if (typeof params.timeoutSecs !== "number" || !Number.isFinite(params.timeoutSecs)) {
      throw new Error("timeoutSecs 参数必须为有限数值")
    }
    timeoutSecs = Math.min(MAX_TIMEOUT_SECS, Math.max(MIN_TIMEOUT_SECS, Math.floor(params.timeoutSecs)))
  }

  return {
    task,
    role,
    contextExcerpt,
    model,
    effort,
    sandbox,
    timeoutSecs,
  }
}

function summarizeTask(task: string, maxLen = 200): string {
  const singleLine = task.replace(/\s+/g, " ").trim()
  return singleLine.length > maxLen ? `${singleLine.slice(0, maxLen)}…` : singleLine
}

function createSubagentRunId(callId?: string): string {
  const suffix =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  const prefix = callId?.trim() ? `agy-${callId.trim()}` : "agy"
  return `${prefix}-${suffix}`
}

/**
 * 构建 MainControl opt-in 受控 Antigravity (`agy -p`) 子智能体委托工具。
 *
 * 仅应在 `enableAntigravitySubagentTool === true` 时注册；权限固定为 `confirm`。
 */
export function createMainControlAntigravitySubagentTools(
  projectPath: string,
  deps?: Partial<MainControlAntigravitySubagentToolDeps>,
): Tool[] {
  const resolvedDeps: MainControlAntigravitySubagentToolDeps = {
    isDesktop: deps?.isDesktop ?? isTauri,
    runSubagent: deps?.runSubagent ?? runAntigravitySubagent,
    maxOutputChars: deps?.maxOutputChars,
  }
  const cleanWorkspace = projectPath.trim() ? projectPath.trim() : null

  const delegateTool: Tool = {
    name: "delegate_antigravity_subagent",
    description:
      "将有界自主子任务委托给本地未修改官方 `agy` CLI 无头子智能体（`agy -p --output-format json`，默认开启 `--sandbox` 沙箱，须人工逐次确认）。仅用于分析/审校/调研/灵感，绝不作为 raw model proxy，亦不自动采纳草稿或改写正式章节。",
    category: "action",
    permission: "confirm",
    executeTimeoutMs: 0,
    parameters: {
      task: {
        type: "string",
        description: "委派给受控子智能体的有界自主任务说明（<= 16000 字符）",
        required: true,
      },
      role: {
        type: "string",
        description: "子智能体角色分工，默认 reviewer",
        enum: [...ANTIGRAVITY_SUBAGENT_ROLES],
      },
      contextExcerpt: {
        type: "string",
        description: "可选参考正文或设定摘录（<= 32000 字符）",
      },
      model: {
        type: "string",
        description: "可选指定官方 `agy models` 模型 slug（默认跟随 CLI 设置）",
      },
      effort: {
        type: "string",
        description: "可选思考强度等级",
        enum: [...ANTIGRAVITY_SUBAGENT_EFFORTS],
      },
      timeoutSecs: {
        type: "integer",
        description: "子任务超时秒数（范围 15–300，默认 120）",
      },
    },
    generatePreview: async (params) => {
      const validated = validateSubagentParams(params)
      const lines = [
        `委派受控 Antigravity 子智能体（需要用户确认后执行）`,
        `角色：${validated.role}（${ROLE_LABELS[validated.role]}）`,
        `沙箱隔离：开启（--sandbox）（强制安全锁定）`,
        `超时上限：${validated.timeoutSecs}s`,
        `目标工作区：${cleanWorkspace ?? "应用专用 cli-workspace（只读隔离）"}`,
        ...(validated.model ? [`模型：${validated.model}`] : []),
        ...(validated.effort ? [`思考强度：${validated.effort}`] : []),
        ...(validated.contextExcerpt
          ? [`附加参考摘录：${unicodeLength(validated.contextExcerpt)} 字符`]
          : []),
        `任务摘要：${summarizeTask(validated.task)}`,
        `合规依据：Google Antigravity ToS ${GOOGLE_ANTIGRAVITY_TOS_POLICY.policyVersion} 第 6 条（未修改官方 \`agy -p\` 子智能体委托，非 raw model proxy）`,
        `Draft-first 边界：仅返回结构化分析与建议，绝不自动采纳草稿或改写正式章节。`,
      ]
      return lines.join("\n")
    },
    execute: async (params, signal, context) => {
      if (signal?.aborted) {
        throw new Error("操作已取消")
      }
      try {
        const validated = validateSubagentParams(params)
        if (signal?.aborted) {
          throw new Error("操作已取消")
        }
        if (!resolvedDeps.isDesktop()) {
          return "错误：delegate_antigravity_subagent 仅可在桌面端（Tauri）环境中执行；请先安装并登录官方 `agy` CLI，或改用 Antigravity ACP 面板 / MCP 外部控制。"
        }
        const runId = createSubagentRunId(context?.callId)
        const result = await resolvedDeps.runSubagent(
          {
            task: validated.task,
            role: validated.role,
            workspacePath: cleanWorkspace,
            contextExcerpt: validated.contextExcerpt,
            model: validated.model,
            effort: validated.effort,
            sandbox: validated.sandbox,
            timeoutSecs: validated.timeoutSecs,
            runId,
          },
          { signal },
        )
        if (signal?.aborted) {
          throw new Error("操作已取消")
        }
        return formatMainControlMcpOutput(
          {
            ok: result.ok,
            compliancePolicyVersion: GOOGLE_ANTIGRAVITY_TOS_POLICY.policyVersion,
            complianceMode: "harness_tool_or_subagent",
            draftFirstNotice:
              "受控子智能体返回内容仅作分析与参考，不会自动采纳草稿或覆盖正式章节/正式记忆。",
            role: result.role,
            sandbox: result.sandbox,
            workspacePath: result.workspacePath,
            status: result.status,
            conversationId: result.conversationId,
            durationSeconds: result.durationSeconds,
            numTurns: result.numTurns,
            usage: result.usage,
            response: result.response,
            error: result.error,
            stderrSummary: result.stderrSummary,
            exitCode: result.exitCode,
          },
          resolvedDeps.maxOutputChars,
        )
      } catch (err) {
        if (signal?.aborted) {
          throw err instanceof Error ? err : new Error("操作已取消")
        }
        return `错误：delegate_antigravity_subagent 执行失败 - ${toErrorMessage(err)}`
      }
    },
  }

  return [delegateTool]
}
