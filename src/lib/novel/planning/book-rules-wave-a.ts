// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * book-rules-wave-a.ts — Wave A 书规扩展字段规范化、校验与 Prompt 渲染。
 *
 * 独立拆出以零新增分支复杂度挂载到 `book-rules.ts`（严守 `normalizeBookRules` CC=40 基线）。
 */

import type { BookRules } from "./book-rules"

export interface PunctuationPolicy {
  /** 引号外纯叙述每千字感叹号上限（默认 0，严禁反向诱导纯叙述加叹号）。 */
  narrationExclamationMaxPerK?: number
  /** 引号内对话每千字感叹号上限（默认按情绪自由，可选约束）。 */
  dialogueExclamationMaxPerK?: number
  /** 是否允许引号外纯叙述出现感叹号（默认 false）。 */
  allowNarrationExclamation?: boolean
}

export interface WaveABookRulesFields {
  /** 项目/书规级最大修订熔断轮次（默认 5，可配置 5–15）。 */
  maxRevisionRounds?: number
  /** 停滞/退化死循环检测窗口（默认 3，可配置 2–6）。 */
  stagnationFuseWindow?: number
  /** 审稿总分最低放行门槛（0–10，可选）。 */
  minOverallScore?: number
  /** 审稿单维最低放行门槛（0–10，可选）。 */
  minDimensionScore?: number
  /** 是否强制要求提交全部六个维度分数（默认 false）。 */
  requireAllSixDimensions?: boolean
  /** 存在质量告警（quality=warning）时是否阻断 pending -> ready（默认 false）。 */
  blockReadyOnQualityWarning?: boolean
  /** 对话/叙述叹号拆分策略。 */
  punctuationPolicy?: PunctuationPolicy
}

export const WAVE_A_BOOK_RULES_KEYS = [
  "maxRevisionRounds",
  "stagnationFuseWindow",
  "minOverallScore",
  "minDimensionScore",
  "requireAllSixDimensions",
  "blockReadyOnQualityWarning",
  "punctuationPolicy",
] as const

export const WAVE_A_PUNCTUATION_POLICY_KEYS = [
  "narrationExclamationMaxPerK",
  "dialogueExclamationMaxPerK",
  "allowNarrationExclamation",
] as const

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function readClampedInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  const rounded = Math.floor(value)
  return Math.max(min, Math.min(max, rounded))
}

function readScoreThreshold(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  return Math.max(0, Math.min(10, Math.round(value * 100) / 100))
}

function readNonNegativeRate(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined
  return Math.min(100, Math.round(value * 100) / 100)
}

function normalizePunctuationPolicy(raw: unknown): PunctuationPolicy | undefined {
  if (!isPlainRecord(raw)) return undefined
  const narrationExclamationMaxPerK = readNonNegativeRate(raw.narrationExclamationMaxPerK)
  const dialogueExclamationMaxPerK = readNonNegativeRate(raw.dialogueExclamationMaxPerK)
  const allowNarrationExclamation =
    typeof raw.allowNarrationExclamation === "boolean"
      ? raw.allowNarrationExclamation
      : undefined
  if (
    narrationExclamationMaxPerK === undefined
    && dialogueExclamationMaxPerK === undefined
    && allowNarrationExclamation === undefined
  ) {
    return undefined
  }
  return {
    ...(narrationExclamationMaxPerK !== undefined ? { narrationExclamationMaxPerK } : {}),
    ...(dialogueExclamationMaxPerK !== undefined ? { dialogueExclamationMaxPerK } : {}),
    ...(allowNarrationExclamation !== undefined ? { allowNarrationExclamation } : {}),
  }
}

/** 供 `normalizeBookRules` 单行挂载 Wave A 扩展字段（零新增分支复杂度）。 */
export function attachNormalizedWaveABookRules(rules: BookRules, raw: Record<string, unknown>): BookRules {
  const maxRevisionRounds = readClampedInt(raw.maxRevisionRounds, 5, 15)
  const stagnationFuseWindow = readClampedInt(raw.stagnationFuseWindow, 2, 6)
  const minOverallScore = readScoreThreshold(raw.minOverallScore)
  const minDimensionScore = readScoreThreshold(raw.minDimensionScore)
  const punctuationPolicy = normalizePunctuationPolicy(raw.punctuationPolicy)
  if (maxRevisionRounds !== undefined) rules.maxRevisionRounds = maxRevisionRounds
  if (stagnationFuseWindow !== undefined) rules.stagnationFuseWindow = stagnationFuseWindow
  if (minOverallScore !== undefined) rules.minOverallScore = minOverallScore
  if (minDimensionScore !== undefined) rules.minDimensionScore = minDimensionScore
  if (typeof raw.requireAllSixDimensions === "boolean") {
    rules.requireAllSixDimensions = raw.requireAllSixDimensions
  }
  if (typeof raw.blockReadyOnQualityWarning === "boolean") {
    rules.blockReadyOnQualityWarning = raw.blockReadyOnQualityWarning
  }
  if (punctuationPolicy) rules.punctuationPolicy = punctuationPolicy
  return rules
}

function validateNumberRange(
  raw: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  integer: boolean,
  issues: Array<{ path: string; key: string; message: string }>,
): void {
  const value = raw[key]
  if (value === undefined) return
  const ok =
    typeof value === "number"
    && Number.isFinite(value)
    && (!integer || Number.isInteger(value))
    && value >= min
    && value <= max
  if (!ok) {
    issues.push({
      path: key,
      key,
      message: `Invalid "${key}": expected ${integer ? "integer" : "number"} in [${min}, ${max}].`,
    })
  }
}

/** 校验 Wave A 书规扩展字段形态。 */
export function validateWaveABookRulesSchema(
  raw: Record<string, unknown>,
): Array<{ path: string; key: string; message: string }> {
  const issues: Array<{ path: string; key: string; message: string }> = []
  validateNumberRange(raw, "maxRevisionRounds", 5, 15, true, issues)
  validateNumberRange(raw, "stagnationFuseWindow", 2, 6, true, issues)
  validateNumberRange(raw, "minOverallScore", 0, 10, false, issues)
  validateNumberRange(raw, "minDimensionScore", 0, 10, false, issues)
  for (const boolKey of ["requireAllSixDimensions", "blockReadyOnQualityWarning"] as const) {
    if (raw[boolKey] !== undefined && typeof raw[boolKey] !== "boolean") {
      issues.push({
        path: boolKey,
        key: boolKey,
        message: `Field "${boolKey}" must be a boolean.`,
      })
    }
  }
  if (raw.punctuationPolicy !== undefined) {
    if (!isPlainRecord(raw.punctuationPolicy)) {
      issues.push({
        path: "punctuationPolicy",
        key: "punctuationPolicy",
        message: 'Field "punctuationPolicy" must be a plain object.',
      })
    } else {
      const pp = raw.punctuationPolicy
      for (const k of ["narrationExclamationMaxPerK", "dialogueExclamationMaxPerK"] as const) {
        if (pp[k] !== undefined && (typeof pp[k] !== "number" || !Number.isFinite(pp[k]) || (pp[k] as number) < 0)) {
          issues.push({
            path: `punctuationPolicy.${k}`,
            key: k,
            message: `Invalid "punctuationPolicy.${k}": expected non-negative number.`,
          })
        }
      }
      if (pp.allowNarrationExclamation !== undefined && typeof pp.allowNarrationExclamation !== "boolean") {
        issues.push({
          path: "punctuationPolicy.allowNarrationExclamation",
          key: "allowNarrationExclamation",
          message: 'Field "punctuationPolicy.allowNarrationExclamation" must be a boolean.',
        })
      }
    }
  }
  return issues
}

/** 渲染 Wave A 书规扩展为写作 Prompt 约束行。 */
export function waveABookRulesToPromptLines(rules: BookRules): string[] {
  const lines: string[] = []
  if (rules.minOverallScore !== undefined || rules.minDimensionScore !== undefined) {
    const parts: string[] = []
    if (rules.minOverallScore !== undefined) parts.push(`总分 >= ${rules.minOverallScore}`)
    if (rules.minDimensionScore !== undefined) parts.push(`单维 >= ${rules.minDimensionScore}`)
    if (rules.requireAllSixDimensions) parts.push("需评齐全部六维")
    lines.push(`审稿放行门槛：${parts.join("，")}`)
  }
  if (rules.punctuationPolicy) {
    const pp = rules.punctuationPolicy
    if (pp.allowNarrationExclamation === false || pp.narrationExclamationMaxPerK === 0) {
      lines.push("标点约束：引号外纯叙述禁止堆砌或使用感叹号（情绪张力靠动词、短句与留白，严禁反向诱导叙述加叹号）")
    } else if (pp.narrationExclamationMaxPerK !== undefined) {
      lines.push(`标点约束：引号外纯叙述感叹号上限 ${pp.narrationExclamationMaxPerK}/千字`)
    }
    if (pp.dialogueExclamationMaxPerK !== undefined) {
      lines.push(`标点约束：引号内对话感叹号上限 ${pp.dialogueExclamationMaxPerK}/千字`)
    }
  }
  return lines
}
