// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * phase3-read-tools-shared.ts — Phase 3 只读 MCP 工具的共享常量与参数校验工具。
 */

import { parseChapterOrdinal, readDraftChapterNumber } from "@/lib/novel/chapter"
import { normalizePath } from "@/lib/path-utils"

export const READ_ONLY_META = {
  readOnly: true as const,
  llmCalls: 0 as const,
  diskWrites: 0 as const,
}

export const DRAFT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/
export const MAX_CHAPTER_NUMBER = 100_000
export const MAX_VOLUME_NUMBER = 1_000

export const LONGFORM_HEALTH_SECTIONS = [
  "foreshadowing",
  "chaseDebt",
  "emotion",
  "drafts",
  "canonRisk",
] as const

export type LongformHealthSection = (typeof LONGFORM_HEALTH_SECTIONS)[number]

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
  if (raw === undefined || raw === null) return undefined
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
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new Error(`${toolName} 的 ${field} 必须是 ${min}..${max} 的整数`)
  }
  return raw
}

export function readOptionalDraftId(
  params: Record<string, unknown>,
  field: string,
  toolName: string,
): string | undefined {
  const raw = params[field]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "string" || !DRAFT_ID_PATTERN.test(raw)) {
    throw new Error(`${toolName} 的 ${field} 非法（仅允许 1-128 位字母、数字、下划线或连字符）`)
  }
  return raw
}

export function readOptionalFiniteNumberInRange(
  params: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
  toolName: string,
): number | undefined {
  const raw = params[field]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < min || raw > max) {
    throw new Error(`${toolName} 的 ${field} 必须是 ${min}..${max} 的有限数字`)
  }
  return Object.is(raw, -0) ? 0 : raw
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

export function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
