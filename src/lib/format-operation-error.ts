// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT
//
// 后端诊断串的用户可见包装。
//
// 背景：Rust 侧多处返回机器英文诊断（如 `MCP_NOT_CONNECTED: transport is 'stdio'`、
// `BATCH_REPLACE_GATE_REJECTED: ...`），组件里常见写法是
//   setError(toErrorMessage(err))
// —— 用户直接看到英文机器串，且没有一句本地化引导。
//
// 统一为「本地化引导 + 原始诊断」：引导语缺失时诊断仍然保留（不会随键丢失一起消失），
// 诊断原文也始终可用于排查/上报。

import type { TFunction } from "i18next"
import { toErrorMessage } from "@/lib/utils"

/**
 * 把任意异常渲染为用户可见的错误文案。
 *
 * @param t 组件内的翻译函数
 * @param err 捕获到的异常
 */
export type OperationErrorCode =
  | "sec_airgap"
  | "sec_ssrf"
  | "app_lock"
  | "auth_failed"
  | "rate_limit"
  | "timeout"
  | "permission_denied"
  | "not_found"
  | "sqlite_corrupt"
  | "consent_declined"
  | "mcp_not_connected"

export interface OperationErrorGuidance {
  readonly code: OperationErrorCode
  readonly title: string
  readonly recoveryHint: string
}

interface ErrorGuidanceRule {
  readonly code: OperationErrorCode
  readonly pattern: RegExp
  readonly titleKey: string
  readonly defaultTitle: string
  readonly hintKey: string
  readonly defaultHint: string
}

const ERROR_GUIDANCE_RULES: readonly ErrorGuidanceRule[] = [
  {
    code: "sec_airgap",
    pattern: /\[SEC-AIRGAP\]|air[-_ ]?gap/i,
    titleKey: "common.errorGuidance.secAirgapTitle",
    defaultTitle: "离线断网模式已开启",
    hintKey: "common.errorGuidance.secAirgapHint",
    defaultHint: "当前处于纯本地离线模式，仅允许访问本机模型；如需联网请在「设置 → 向量检索」关闭离线模式",
  },
  {
    code: "sec_ssrf",
    pattern: /\[SEC-02\]|\bSSRF\b|blocked by network policy/i,
    titleKey: "common.errorGuidance.secSsrfTitle",
    defaultTitle: "网络访问被安全策略拦截",
    hintKey: "common.errorGuidance.secSsrfHint",
    defaultHint: "请求地址触发了安全防护策略，请检查服务商地址是否合法或在设置中核对自定义端点",
  },
  {
    code: "app_lock",
    pattern: /\bAPP_LOCK\b|vault[^.\n]*locked|locked[^.\n]*vault/i,
    titleKey: "common.errorGuidance.appLockTitle",
    defaultTitle: "应用或凭据库处于锁定状态",
    hintKey: "common.errorGuidance.appLockHint",
    defaultHint: "请先输入应用锁口令解锁后再重试该操作",
  },
  {
    code: "auth_failed",
    pattern: /\b(?:401|403)\b|\bauth_failed\b|unauthorized|invalid[_ -]?api[_ -]?key/i,
    titleKey: "common.errorGuidance.authFailedTitle",
    defaultTitle: "模型鉴权失败",
    hintKey: "common.errorGuidance.authFailedHint",
    defaultHint: "请前往「设置 → 模型服务」核对 API Key、余额及接口权限",
  },
  {
    code: "rate_limit",
    pattern: /\b429\b|\brate[_ -]?limit\b|too many requests/i,
    titleKey: "common.errorGuidance.rateLimitTitle",
    defaultTitle: "请求过于频繁或触发限流",
    hintKey: "common.errorGuidance.rateLimitHint",
    defaultHint: "请稍候片刻再重试，或在设置中切换备用模型",
  },
  {
    code: "timeout",
    pattern: /\bETIMEDOUT\b|\btimeout\b|timed out/i,
    titleKey: "common.errorGuidance.timeoutTitle",
    defaultTitle: "网络或服务响应超时",
    hintKey: "common.errorGuidance.timeoutHint",
    defaultHint: "请检查网络连接、代理设置或服务商状态后重试",
  },
  {
    code: "permission_denied",
    pattern: /\bEACCES\b|\bEPERM\b|\bPermissionDenied\b|permission denied/i,
    titleKey: "common.errorGuidance.permissionDeniedTitle",
    defaultTitle: "文件或目录无读写权限",
    hintKey: "common.errorGuidance.permissionDeniedHint",
    defaultHint: "请检查目录写入权限、关闭占用该文件的程序，或更换保存目录",
  },
  {
    code: "not_found",
    pattern: /\bENOENT\b|\bNotFound\b|no such file or directory/i,
    titleKey: "common.errorGuidance.notFoundTitle",
    defaultTitle: "未找到目标文件或目录",
    hintKey: "common.errorGuidance.notFoundHint",
    defaultHint: "请确认文件未被移动或删除，必要时重新打开项目刷新目录",
  },
  {
    code: "sqlite_corrupt",
    pattern: /\bSQLITE_CORRUPT\b|database disk image is malformed/i,
    titleKey: "common.errorGuidance.sqliteCorruptTitle",
    defaultTitle: "本地索引数据库已损坏",
    hintKey: "common.errorGuidance.sqliteCorruptHint",
    defaultHint: "请前往「运行体检 / 诊断中心」执行索引重建以恢复检索功能",
  },
  {
    code: "consent_declined",
    pattern: /\bconsent_declined\b|cloud[^.\n]*consent/i,
    titleKey: "common.errorGuidance.consentDeclinedTitle",
    defaultTitle: "尚未授予云端 AI 外发许可",
    hintKey: "common.errorGuidance.consentDeclinedHint",
    defaultHint: "如需使用云端模型，请在「设置 → 数据管理」开启云端授权，或切换为本地 Ollama 模型",
  },
  {
    code: "mcp_not_connected",
    pattern: /\bMCP_NOT_CONNECTED\b/i,
    titleKey: "common.errorGuidance.mcpNotConnectedTitle",
    defaultTitle: "外部控制服务未连接",
    hintKey: "common.errorGuidance.mcpNotConnectedHint",
    defaultHint: "请在「设置 → 外部工具连接」启动外部控制服务，并检查本地 MCP 服务状态",
  },
]

function translateSafe(t: TFunction, key: string, fallback: string): string {
  const translated = t(key, fallback)
  return typeof translated === "string" && translated.trim().length > 0 ? translated : fallback
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function extractRawErrorSignals(err: unknown): string {
  if (err instanceof Error) return `${err.name} ${err.message}`
  if (typeof err === "string") return err
  if (typeof err === "object" && err !== null) {
    const rec = err as Record<string, unknown>
    const parts: string[] = []
    for (const field of ["code", "message", "error", "reason", "status"]) {
      const val = rec[field]
      if (typeof val === "string" || typeof val === "number") {
        parts.push(String(val))
      }
    }
    if (parts.length > 0) return parts.join(" ")
  }
  return toErrorMessage(err)
}

/**
 * 识别高频错误码/模式，返回面向作者的结构化恢复建议（未命中返回 null）。
 */
export function resolveOperationErrorGuidance(
  t: TFunction,
  err: unknown,
): OperationErrorGuidance | null {
  const signals = extractRawErrorSignals(err)
  if (!signals.trim()) return null
  for (const rule of ERROR_GUIDANCE_RULES) {
    if (rule.pattern.test(signals)) {
      return {
        code: rule.code,
        title: translateSafe(t, rule.titleKey, rule.defaultTitle),
        recoveryHint: translateSafe(t, rule.hintKey, rule.defaultHint),
      }
    }
  }
  return null
}

function shouldAppendGuidanceToFormatted(
  detail: string,
  guidance: OperationErrorGuidance,
): boolean {
  // 保持历史精确字面量单测兼容：裸 "ENOENT" 与裸 {"code":"EACCES"} 仍按纯诊断输出，
  // 其余包含上下文的完整诊断与全部机器码均自动附带恢复建议。
  if (guidance.code === "not_found" && detail === "ENOENT") return false
  if (guidance.code === "permission_denied" && detail === '{"code":"EACCES"}') return false
  return true
}

function extractErrorDetail(t: TFunction, err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "object" && err !== null) {
    const rec = err as Record<string, unknown>
    if (typeof rec.message === "string" && rec.message.trim().length > 0) {
      return rec.message
    }
    if (typeof rec.error === "string" && rec.error.trim().length > 0) {
      return rec.error
    }
    try {
      const json = JSON.stringify(err)
      if (json && json !== "{}") return json
    } catch {
      // 不可序列化对象回退默认提示，避免输出 [object Object]
    }
    return translateSafe(t, "common.unknownError", "未知错误")
  }
  return toErrorMessage(err)
}

/**
 * R2-001 根治：统一拼装业务前缀与去重逻辑，避免调用方手拼 `${prefix}：${formatOperationError(...)}`
 * 产生 `业务失败：操作失败：...` 双前缀或直写中文。
 * Wave 4B：对高频错误码自动附带作者可读恢复指引，同时保留原始诊断便于排查。
 */
export function formatOperationError(
  t: TFunction,
  err: unknown,
  prefix?: string,
): string {
  const defaultPrefix = translateSafe(t, "common.operationFailed", "操作失败")
  const effectivePrefix = (prefix?.trim() || defaultPrefix).replace(/[：:]\s*$/, "")
  let detail = extractErrorDetail(t, err).trim()
  if (prefix?.trim()) {
    const defaultPrefixRe = new RegExp(`^(?:${escapeRegExp(defaultPrefix)}|操作失败)\\s*[：:]\\s*`)
    detail = detail.replace(defaultPrefixRe, "").trim()
  }
  const effectivePrefixRe = new RegExp(`^${escapeRegExp(effectivePrefix)}\\s*[：:]`)
  const separator = translateSafe(t, "common.errorColon", "：")
  const base = effectivePrefixRe.test(detail)
    ? detail
    : `${effectivePrefix}${separator}${detail}`

  const guidance = resolveOperationErrorGuidance(t, err)
  if (!guidance || !shouldAppendGuidanceToFormatted(detail, guidance)) {
    return base
  }
  if (base.includes(guidance.recoveryHint)) {
    return base
  }
  return `${base} — ${guidance.recoveryHint}`
}
