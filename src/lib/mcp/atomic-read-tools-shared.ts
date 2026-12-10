// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * atomic-read-tools-shared.ts — Phase 2 只读 MCP 工具的共享常量、参数校验与路径守卫。
 */

import { normalizePath } from "@/lib/path-utils"
import mcpContracts from "./mcp-contracts.json"

export const READ_ONLY_META = {
  readOnly: true as const,
  llmCalls: 0 as const,
  diskWrites: 0 as const,
}

export const ATOMIC_READ_MAX_CHAPTER = mcpContracts.atomicReadMaxChapter
export const ATOMIC_READ_MAX_OFFSET = mcpContracts.atomicReadMaxOffset
export const OUTLINE_READ_MAX_OFFSET = mcpContracts.outlineReadMaxOffset
export const OUTLINE_READ_MAX_VOLUME = mcpContracts.outlineReadMaxVolume
export const CHARACTER_READ_MAX_QUERY_CHARS = mcpContracts.characterReadMaxQueryChars
export const STYLE_EXEMPLARS_MAX_TOP_K = mcpContracts.styleExemplarsMaxTopK
export const STYLE_EXEMPLARS_MIN_CHARS_PER_ITEM = mcpContracts.styleExemplarsMinCharsPerItem
export const STYLE_EXEMPLARS_MAX_CHARS_PER_ITEM = mcpContracts.styleExemplarsMaxCharsPerItem

export const DEFAULT_PAGE_LIMIT = 50
export const MAX_PAGE_LIMIT = mcpContracts.characterReadMaxLimit
export const DEFAULT_OUTLINE_FILE_LIMIT = 16_000
export const MAX_OUTLINE_FILE_LIMIT = mcpContracts.outlineReadFileMaxLimit
export const MAX_OUTLINE_FILENAME_CHARS = 128
export const MAX_OUTLINE_WINDOW = mcpContracts.outlineReadMaxWindow
export const MAX_ENTITY_MARKDOWN_CHARS = 20_000
export const DEFAULT_SEARCH_LIMIT = 20
export const MAX_SEARCH_LIMIT = mcpContracts.chapterSearchMaxLimit
export const DEFAULT_CONTEXT_CHARS = 120
export const MIN_CONTEXT_CHARS = mcpContracts.chapterSearchMinContextChars
export const MAX_CONTEXT_CHARS = mcpContracts.chapterSearchMaxContextChars
export const MAX_QUERY_CHARS = mcpContracts.chapterSearchMaxQueryChars
export const MAX_LOCAL_CHAPTER_SCAN = 200

export const WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i
export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
export const FORBIDDEN_FILENAME_CHAR_RE = /[\\/:*?"<>|]/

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

export function readOptionalBoolean(
  params: Record<string, unknown>,
  field: string,
  toolName: string,
): boolean | undefined {
  const raw = params[field]
  if (raw === undefined) return undefined
  if (typeof raw !== "boolean") {
    throw new Error(`${toolName} 的 ${field} 必须是 boolean，收到 ${typeof raw}`)
  }
  return raw
}

export function readOptionalIntInRange(
  params: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
  toolName: string,
): number | undefined {
  const raw = params[field]
  if (raw === undefined) return undefined
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new Error(`${toolName} 的 ${field} 必须是 ${min}..${max} 的整数`)
  }
  return raw
}

export function readOptionalNonEmptyString(
  params: Record<string, unknown>,
  field: string,
  toolName: string,
  maxLength = 500,
): string | undefined {
  const raw = params[field]
  if (raw === undefined) return undefined
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error(`${toolName} 的 ${field} 必须是非空字符串`)
  }
  const trimmed = raw.trim()
  if (trimmed.length > maxLength) {
    throw new Error(`${toolName} 的 ${field} 超过 ${maxLength} 字符上限`)
  }
  return trimmed
}

export function validateSafeOutlineFilename(raw: unknown, toolName: string): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error(`${toolName} 的 filename 必须是非空字符串`)
  }
  if (raw !== raw.trim()) {
    throw new Error(`${toolName} 的 filename 不允许包含首尾空白字符`)
  }
  if (raw.length > MAX_OUTLINE_FILENAME_CHARS) {
    throw new Error(`${toolName} 的 filename 超过 ${MAX_OUTLINE_FILENAME_CHARS} 字符上限`)
  }
  if (
    raw.includes("..")
    || FORBIDDEN_FILENAME_CHAR_RE.test(raw)
    || CONTROL_CHAR_RE.test(raw)
  ) {
    throw new Error(`${toolName} 的 filename 非法（禁止路径分隔符、..、冒号或控制字符）：${raw}`)
  }
  if (!raw.toLowerCase().endsWith(".md")) {
    throw new Error(`${toolName} 的 filename 必须以 .md 结尾：${raw}`)
  }
  if (raw.startsWith(".")) {
    throw new Error(`${toolName} 的 filename 不允许以点号开头：${raw}`)
  }
  const stem = raw.slice(0, -3)
  if (!stem || stem.endsWith(".")) {
    throw new Error(`${toolName} 的 filename 缺少有效文件名主体：${raw}`)
  }
  const firstSegment = (stem.split(".")[0] ?? "").trimEnd()
  if (WINDOWS_RESERVED_BASENAME_RE.test(firstSegment)) {
    throw new Error(`${toolName} 的 filename 命中 Windows 保留设备名：${raw}`)
  }
  return raw
}
