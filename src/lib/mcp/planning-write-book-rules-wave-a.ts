// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * planning-write-book-rules-wave-a.ts — `rules.upsert_book_rules` Wave A 扩展字段解析与合并。
 */

import type { BookRules, PunctuationPolicy } from "@/lib/novel/canon"

export const WAVE_A_UPSERT_BOOK_RULES_KEYS = [
  "maxRevisionRounds",
  "stagnationFuseWindow",
  "minOverallScore",
  "minDimensionScore",
  "requireAllSixDimensions",
  "blockReadyOnQualityWarning",
  "punctuationPolicy",
] as const

const PUNCTUATION_POLICY_KEY_SET: ReadonlySet<string> = new Set([
  "narrationExclamationMaxPerK",
  "dialogueExclamationMaxPerK",
  "allowNarrationExclamation",
])

export interface ParsedWaveABookRulesPatch {
  maxRevisionRounds?: number
  stagnationFuseWindow?: number
  minOverallScore?: number
  minDimensionScore?: number
  requireAllSixDimensions?: boolean
  blockReadyOnQualityWarning?: boolean
  punctuationPolicy?: PunctuationPolicy
  hasAny: boolean
  cleanParams: Record<string, unknown>
}

function readIntInRange(
  raw: unknown,
  toolName: string,
  field: string,
  min: number,
  max: number,
): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new Error(`${toolName}: \`${field}\` 必须是 ${min}..${max} 之间的整数`)
  }
  return raw
}

function readScoreInRange(raw: unknown, toolName: string, field: string): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 10) {
    throw new Error(`${toolName}: \`${field}\` 必须是 0..10 之间的有限数字`)
  }
  return Math.round(raw * 100) / 100
}

function readBoolean(raw: unknown, toolName: string, field: string): boolean {
  if (typeof raw !== "boolean") {
    throw new Error(`${toolName}: \`${field}\` 必须是布尔值`)
  }
  return raw
}

function parsePunctuationPolicy(raw: unknown, toolName: string): PunctuationPolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${toolName}: \`punctuationPolicy\` 必须是对象`)
  }
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!PUNCTUATION_POLICY_KEY_SET.has(key)) {
      throw new Error(`${toolName}: \`punctuationPolicy\` 包含未知字段 ${key}`)
    }
  }
  const out: PunctuationPolicy = {}
  for (const rateKey of ["narrationExclamationMaxPerK", "dialogueExclamationMaxPerK"] as const) {
    if (rateKey in obj) {
      const val = obj[rateKey]
      if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 100) {
        throw new Error(`${toolName}: \`punctuationPolicy.${rateKey}\` 必须是 0..100 之间的有限数字`)
      }
      out[rateKey] = Math.round(val * 100) / 100
    }
  }
  if ("allowNarrationExclamation" in obj) {
    out.allowNarrationExclamation = readBoolean(
      obj.allowNarrationExclamation,
      toolName,
      "punctuationPolicy.allowNarrationExclamation",
    )
  }
  return out
}

export function parseWaveABookRulesParams(
  clean: Record<string, unknown>,
  toolName: string,
): ParsedWaveABookRulesPatch {
  const maxRevisionRounds =
    "maxRevisionRounds" in clean
      ? readIntInRange(clean.maxRevisionRounds, toolName, "maxRevisionRounds", 5, 15)
      : undefined
  const stagnationFuseWindow =
    "stagnationFuseWindow" in clean
      ? readIntInRange(clean.stagnationFuseWindow, toolName, "stagnationFuseWindow", 2, 6)
      : undefined
  const minOverallScore =
    "minOverallScore" in clean
      ? readScoreInRange(clean.minOverallScore, toolName, "minOverallScore")
      : undefined
  const minDimensionScore =
    "minDimensionScore" in clean
      ? readScoreInRange(clean.minDimensionScore, toolName, "minDimensionScore")
      : undefined
  const requireAllSixDimensions =
    "requireAllSixDimensions" in clean
      ? readBoolean(clean.requireAllSixDimensions, toolName, "requireAllSixDimensions")
      : undefined
  const blockReadyOnQualityWarning =
    "blockReadyOnQualityWarning" in clean
      ? readBoolean(clean.blockReadyOnQualityWarning, toolName, "blockReadyOnQualityWarning")
      : undefined
  const punctuationPolicy =
    "punctuationPolicy" in clean
      ? parsePunctuationPolicy(clean.punctuationPolicy, toolName)
      : undefined

  const cleanParams: Record<string, unknown> = {
    ...(maxRevisionRounds !== undefined ? { maxRevisionRounds } : {}),
    ...(stagnationFuseWindow !== undefined ? { stagnationFuseWindow } : {}),
    ...(minOverallScore !== undefined ? { minOverallScore } : {}),
    ...(minDimensionScore !== undefined ? { minDimensionScore } : {}),
    ...(requireAllSixDimensions !== undefined ? { requireAllSixDimensions } : {}),
    ...(blockReadyOnQualityWarning !== undefined ? { blockReadyOnQualityWarning } : {}),
    ...(punctuationPolicy !== undefined ? { punctuationPolicy } : {}),
  }

  return {
    maxRevisionRounds,
    stagnationFuseWindow,
    minOverallScore,
    minDimensionScore,
    requireAllSixDimensions,
    blockReadyOnQualityWarning,
    punctuationPolicy,
    hasAny: Object.keys(cleanParams).length > 0,
    cleanParams,
  }
}

export function applyWaveABookRulesPatch(
  merged: BookRules,
  base: BookRules,
  patch: ParsedWaveABookRulesPatch | undefined,
  mode: "merge" | "replace",
): void {
  const pick = <K extends keyof ParsedWaveABookRulesPatch>(
    key: K,
    fallback: BookRules[K & keyof BookRules],
  ) => (patch?.[key] !== undefined ? patch[key] : mode === "merge" ? fallback : undefined)

  const maxRevisionRounds = pick("maxRevisionRounds", base.maxRevisionRounds)
  if (typeof maxRevisionRounds === "number") merged.maxRevisionRounds = maxRevisionRounds

  const stagnationFuseWindow = pick("stagnationFuseWindow", base.stagnationFuseWindow)
  if (typeof stagnationFuseWindow === "number") merged.stagnationFuseWindow = stagnationFuseWindow

  const minOverallScore = pick("minOverallScore", base.minOverallScore)
  if (typeof minOverallScore === "number") merged.minOverallScore = minOverallScore

  const minDimensionScore = pick("minDimensionScore", base.minDimensionScore)
  if (typeof minDimensionScore === "number") merged.minDimensionScore = minDimensionScore

  const requireAllSixDimensions = pick("requireAllSixDimensions", base.requireAllSixDimensions)
  if (typeof requireAllSixDimensions === "boolean") merged.requireAllSixDimensions = requireAllSixDimensions

  const blockReadyOnQualityWarning = pick("blockReadyOnQualityWarning", base.blockReadyOnQualityWarning)
  if (typeof blockReadyOnQualityWarning === "boolean") {
    merged.blockReadyOnQualityWarning = blockReadyOnQualityWarning
  }

  if (patch?.punctuationPolicy !== undefined) {
    merged.punctuationPolicy =
      mode === "merge" && base.punctuationPolicy
        ? { ...base.punctuationPolicy, ...patch.punctuationPolicy }
        : { ...patch.punctuationPolicy }
  } else if (mode === "merge" && base.punctuationPolicy) {
    merged.punctuationPolicy = { ...base.punctuationPolicy }
  }
}
