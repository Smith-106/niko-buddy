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
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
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
    return t("common.unknownError", "未知错误")
  }
  return toErrorMessage(err)
}

/**
 * R2-001 根治：统一拼装业务前缀与去重逻辑，避免调用方手拼 `${prefix}：${formatOperationError(...)}`
 * 产生 `业务失败：操作失败：...` 双前缀或直写中文。
 */
export function formatOperationError(
  t: TFunction,
  err: unknown,
  prefix?: string,
): string {
  const defaultPrefix = t("common.operationFailed", "操作失败")
  const effectivePrefix = (prefix?.trim() || defaultPrefix).replace(/[：:]\s*$/, "")
  let detail = extractErrorDetail(t, err).trim()
  if (prefix?.trim()) {
    const defaultPrefixRe = new RegExp(`^(?:${escapeRegExp(defaultPrefix)}|操作失败)\\s*[：:]\\s*`)
    detail = detail.replace(defaultPrefixRe, "").trim()
  }
  const effectivePrefixRe = new RegExp(`^${escapeRegExp(effectivePrefix)}\\s*[：:]`)
  if (effectivePrefixRe.test(detail)) {
    return detail
  }
  const separator = t("common.errorColon", "：")
  return `${effectivePrefix}${separator}${detail}`
}
