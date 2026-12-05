// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * workflow-draft-shared.ts — workflow-draft-tools 拆分后的叶子共享原语层。
 *
 * 严格无环 DAG 叶子：仅依赖 `@/lib/novel` 顶层 barrel 与 `@/lib/path-utils`，
 * 供 `workflow-next-tool` / `draft-patch-tool` / `draft-record-review-tool` /
 * `workflow-settle-arc-tool` 复用参数校验、路径规范化与章节号解析原语。
 */

import { parseChapterOrdinal, readDraftChapterNumber } from "@/lib/novel/chapter"
import { normalizePath } from "@/lib/path-utils"

export const DRAFT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/
export const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/

export function projectRoot(projectPath: string): string {
  return normalizePath(projectPath).replace(/\/+$/, "")
}

export function assertProjectPath(projectPath: string, toolName: string): string {
  const root = projectRoot(projectPath)
  if (!root) throw new Error(`${toolName} 需要已打开的项目`)
  return root
}

export function assertObjectParams(
  params: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  toolName: string,
): Record<string, unknown> {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new Error(`${toolName} 的 params 必须是对象`)
  }
  for (const key of Object.keys(params)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`${toolName} 的参数未知：${key}`)
    }
  }
  return params
}

export function resolveChapterFileNumber(name: string): number | undefined {
  const stem = name.replace(/\.md$/i, "")
  const ordinal = parseChapterOrdinal(stem)
  if (ordinal !== null && Number.isSafeInteger(ordinal) && ordinal > 0) return ordinal
  const fromDraft = readDraftChapterNumber(stem)
  if (fromDraft !== undefined) return fromDraft
  const digits = /(\d+)/.exec(stem)
  if (!digits) return undefined
  const num = Number(digits[1])
  return Number.isSafeInteger(num) && num > 0 ? num : undefined
}

export function readOptionalIntParam(
  params: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
  toolName: string,
): number | undefined {
  const raw = params[field]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new Error(`${toolName} 的 ${field} 必须是 ${min}..=${max} 之间的整数`)
  }
  return raw
}

export function readOptionalBoolParam(
  params: Record<string, unknown>,
  field: string,
  toolName: string,
): boolean | undefined {
  const raw = params[field]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "boolean") {
    throw new Error(`${toolName} 的 ${field} 必须是 boolean`)
  }
  return raw
}

export function readOptionalNonEmptyTextParam(
  params: Record<string, unknown>,
  field: string,
  maxChars: number,
  singleLine: boolean,
  toolName: string,
): string | undefined {
  const raw = params[field]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "string") {
    throw new Error(`${toolName} 的 ${field} 必须是字符串`)
  }
  if (raw.length > maxChars || raw.includes("\0")) {
    throw new Error(`${toolName} 的 ${field} 长度不能超过 ${maxChars} 且不能包含 NUL 字节`)
  }
  if (singleLine && /[\x00-\x1f\x7f]/.test(raw)) {
    throw new Error(`${toolName} 的 ${field} 不能包含控制字符`)
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new Error(`${toolName} 的 ${field} 不能为空白字符串`)
  }
  return trimmed
}
