// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * draft-record-review-style07.ts — `draft.record_review` 的 STYLE-07 读者沉浸三问参数校验与书规裁决辅助。
 */

import type { BookRules } from "@/lib/novel/canon"
import { evaluateStyle07Immersion, type Style07ImmersionChecks } from "@/lib/novel/review"
import type { DraftReviewGates } from "./draft-record-review-helpers"

const STYLE07_KEYS = new Set(["emotionalArc", "sensoryAnchor", "readerQuestion", "notes"])
const MAX_STYLE07_NOTES_CHARS = 1_000

/** 严格解析 `draft.record_review` 的可选 `style07Immersion` 参数。 */
export function parseStyle07ImmersionParam(
  raw: unknown,
  toolName: string,
): Style07ImmersionChecks | null {
  if (raw === undefined) return null
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${toolName} 的 style07Immersion 必须是对象`)
  }
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!STYLE07_KEYS.has(key)) {
      throw new Error(`${toolName} 的 style07Immersion 包含未知键：${key}`)
    }
  }
  for (const reqKey of ["emotionalArc", "sensoryAnchor", "readerQuestion"] as const) {
    if (typeof obj[reqKey] !== "boolean") {
      throw new Error(`${toolName} 的 style07Immersion.${reqKey} 必须是布尔值`)
    }
  }
  let notes: string | undefined
  if (obj.notes !== undefined) {
    if (typeof obj.notes !== "string" || obj.notes.includes("\0") || obj.notes.length > MAX_STYLE07_NOTES_CHARS) {
      throw new Error(`${toolName} 的 style07Immersion.notes 必须是 <= ${MAX_STYLE07_NOTES_CHARS} 字符且不含 NUL 的字符串`)
    }
    const trimmed = obj.notes.trim()
    if (trimmed) notes = trimmed
  }
  return {
    emotionalArc: obj.emotionalArc as boolean,
    sensoryAnchor: obj.sensoryAnchor as boolean,
    readerQuestion: obj.readerQuestion as boolean,
    ...(notes ? { notes } : {}),
  }
}

/**
 * 若书规启用 `requireStyle07Immersion`，核验 `style07Immersion`；
 * 未提交或任一项为 false 时追加阻断项并将 quality 覆写为 fail（永不覆盖 P0/P1）。
 */
export function applyStyle07ImmersionAdjudication(params: {
  bookRules: BookRules | null | undefined
  style07Immersion: Style07ImmersionChecks | null | undefined
  gates: DraftReviewGates
  blockingIssues: string[]
}): { overriddenQualityToFail: boolean; violation?: string } {
  if (params.bookRules?.requireStyle07Immersion !== true) {
    return { overriddenQualityToFail: false }
  }
  const evaluation = evaluateStyle07Immersion(params.style07Immersion)
  if (evaluation.passed) {
    return { overriddenQualityToFail: false }
  }
  const msg = `[STYLE-07 读者沉浸三问] ${evaluation.summary}`
  if (!params.blockingIssues.includes(msg)) params.blockingIssues.push(msg)
  let overriddenQualityToFail = false
  if (params.gates.quality !== "fail") {
    params.gates.quality = "fail"
    overriddenQualityToFail = true
  }
  return { overriddenQualityToFail, violation: msg }
}
