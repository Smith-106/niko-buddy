// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * planning-write-book-rules-wave-c.ts — `rules.upsert_book_rules` Wave C 扩展字段解析与合并。
 */

import type { BookRules, ParagraphRhythmPolicy, SpoilerGuardRule } from "@/lib/novel/canon"
import {
  MAX_SPOILER_GUARDS_PER_VOLUME,
  MAX_SPOILER_GUARDS_TOTAL,
  compileSpoilerGuardsFromOutline,
} from "@/lib/novel/review"

export const WAVE_C_UPSERT_BOOK_RULES_KEYS = [
  "purgeTerms",
  "spoilerGuards",
  "forbidAsciiAndDigitsUntilChapter",
  "forbidEmDash",
  "forbidEllipsis",
  "requireStyle07Immersion",
  "paragraphRhythmPolicy",
] as const

const SPOILER_GUARD_KEY_SET: ReadonlySet<string> = new Set([
  "term",
  "unlockChapter",
  "requireAt",
  "aliases",
  "excludePattern",
  "volume",
  "severity",
  "reason",
])

const SPOILER_OUTLINE_CONTAINER_KEY_SET: ReadonlySet<string> = new Set([
  "outlineText",
  "extraGuards",
])

const EXCLUDE_REGEX_LITERAL_RE = /^\/(.+)\/([imsu]*)$/

const RHYTHM_POLICY_KEY_SET: ReadonlySet<string> = new Set([
  "enabled",
  "minParaSdError",
  "minParaSdWarn",
  "minParaAvgChars",
  "maxNonDialogueParaChars",
  "maxConsecutiveShortParas",
  "shortParaThresholdChars",
  "maxOpeningRepeatCount",
])

export interface ParsedWaveCBookRulesPatch {
  purgeTerms?: string[]
  spoilerGuards?: SpoilerGuardRule[]
  forbidAsciiAndDigitsUntilChapter?: number
  forbidEmDash?: boolean
  forbidEllipsis?: boolean
  requireStyle07Immersion?: boolean
  paragraphRhythmPolicy?: ParagraphRhythmPolicy
  hasAny: boolean
  cleanParams: Record<string, unknown>
}

function readBoolean(raw: unknown, toolName: string, field: string): boolean {
  if (typeof raw !== "boolean") {
    throw new Error(`${toolName}: \`${field}\` 必须是布尔值`)
  }
  return raw
}

function readIntInRange(raw: unknown, toolName: string, field: string, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new Error(`${toolName}: \`${field}\` 必须是 ${min}..${max} 之间的整数`)
  }
  return raw
}

function readNumInRange(raw: unknown, toolName: string, field: string, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < min || raw > max) {
    throw new Error(`${toolName}: \`${field}\` 必须是 ${min}..${max} 之间的有限数字`)
  }
  return Math.round(raw * 100) / 100
}

function parsePurgeTerms(raw: unknown, toolName: string): string[] {
  if (!Array.isArray(raw) || raw.length > 200) {
    throw new Error(`${toolName}: \`purgeTerms\` 必须是长度 <= 200 的字符串数组`)
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i]
    if (typeof item !== "string" || !item.trim() || item.length > 200 || /[\r\n\0]/.test(item)) {
      throw new Error(`${toolName}: \`purgeTerms[${i}]\` 必须是 1..200 字符的单行非空字符串`)
    }
    const trimmed = item.trim()
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  return out
}

function validateSingleSpoilerExcludePattern(raw: unknown, toolName: string, idx: number): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 400 || /[\r\n\0]/.test(raw)) {
    throw new Error(`${toolName}: \`spoilerGuards[${idx}].excludePattern\` 必须是 1..400 字符的单行非空字符串`)
  }
  const trimmed = raw.trim()
  if (trimmed.startsWith("/")) {
    const m = EXCLUDE_REGEX_LITERAL_RE.exec(trimmed)
    if (!m) {
      throw new Error(`${toolName}: \`spoilerGuards[${idx}].excludePattern\` 正则字面量格式无效`)
    }
    try {
      new RegExp(m[1]!, m[2]!)
    } catch {
      throw new Error(`${toolName}: \`spoilerGuards[${idx}].excludePattern\` 正则语法无效`)
    }
  }
  return trimmed
}

function parseSpoilerGuardAliases(raw: unknown, term: string, toolName: string, idx: number): string[] {
  if (!Array.isArray(raw) || raw.length > 20) {
    throw new Error(`${toolName}: \`spoilerGuards[${idx}].aliases\` 必须是长度 <= 20 的字符串数组`)
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (let j = 0; j < raw.length; j += 1) {
    const item = raw[j]
    if (typeof item !== "string" || !item.trim() || item.length > 200 || /[\r\n\0]/.test(item)) {
      throw new Error(`${toolName}: \`spoilerGuards[${idx}].aliases[${j}]\` 必须是 1..200 字符的单行非空字符串`)
    }
    const trimmed = item.trim()
    if (trimmed !== term && !seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  return out
}

function applyOptionalSpoilerGuardFields(
  obj: Record<string, unknown>,
  out: SpoilerGuardRule,
  cleanTerm: string,
  toolName: string,
  idx: number,
): void {
  if ("requireAt" in obj) {
    out.requireAt = readIntInRange(obj.requireAt, toolName, `spoilerGuards[${idx}].requireAt`, 1, 100_000)
  }
  if ("aliases" in obj) {
    const aliases = parseSpoilerGuardAliases(obj.aliases, cleanTerm, toolName, idx)
    if (aliases.length > 0) out.aliases = aliases
  }
  if ("excludePattern" in obj) {
    out.excludePattern = validateSingleSpoilerExcludePattern(obj.excludePattern, toolName, idx)
  }
  if ("volume" in obj) {
    out.volume = readIntInRange(obj.volume, toolName, `spoilerGuards[${idx}].volume`, 1, 1000)
  }
  if ("severity" in obj) {
    if (obj.severity !== "error" && obj.severity !== "warn") {
      throw new Error(`${toolName}: \`spoilerGuards[${idx}].severity\` 仅支持 "error" 或 "warn"`)
    }
    out.severity = obj.severity
  }
  if ("reason" in obj) {
    if (typeof obj.reason !== "string" || obj.reason.length > 400 || /[\r\n\0]/.test(obj.reason)) {
      throw new Error(`${toolName}: \`spoilerGuards[${idx}].reason\` 必须是 <= 400 字符的单行字符串`)
    }
    if (obj.reason.trim()) out.reason = obj.reason.trim()
  }
}

function parseSingleSpoilerGuardItem(item: unknown, idx: number, toolName: string): SpoilerGuardRule {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new Error(`${toolName}: \`spoilerGuards[${idx}]\` 必须是对象`)
  }
  const obj = item as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!SPOILER_GUARD_KEY_SET.has(key)) {
      throw new Error(`${toolName}: \`spoilerGuards[${idx}]\` 包含未知字段 ${key}`)
    }
  }
  const term = obj.term
  if (typeof term !== "string" || !term.trim() || term.length > 200 || /[\r\n\0]/.test(term)) {
    throw new Error(`${toolName}: \`spoilerGuards[${idx}].term\` 必须是 1..200 字符的单行非空字符串`)
  }
  const cleanTerm = term.trim()
  const unlockChapter = readIntInRange(
    obj.unlockChapter,
    toolName,
    `spoilerGuards[${idx}].unlockChapter`,
    1,
    100_000,
  )
  const out: SpoilerGuardRule = { term: cleanTerm, unlockChapter }
  applyOptionalSpoilerGuardFields(obj, out, cleanTerm, toolName, idx)
  return out
}

function enforceSpoilerGuardVolumeLimits(guards: readonly SpoilerGuardRule[], toolName: string): void {
  if (guards.length > MAX_SPOILER_GUARDS_TOTAL) {
    throw new Error(`${toolName}: \`spoilerGuards\` 总数不得超过 ${MAX_SPOILER_GUARDS_TOTAL}（当前 ${guards.length}）`)
  }
  const volumeCounts = new Map<number, number>()
  for (const g of guards) {
    const bucket = g.volume ?? 0
    const next = (volumeCounts.get(bucket) ?? 0) + 1
    if (next > MAX_SPOILER_GUARDS_PER_VOLUME) {
      const scope = bucket === 0 ? "未分卷" : `第 ${bucket} 卷`
      throw new Error(
        `${toolName}: \`spoilerGuards\` ${scope}规则数超过单卷上限 ${MAX_SPOILER_GUARDS_PER_VOLUME}（请使用 volume 分片）`,
      )
    }
    volumeCounts.set(bucket, next)
  }
}

function parseSpoilerGuards(raw: unknown, toolName: string): SpoilerGuardRule[] {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    for (const key of Object.keys(obj)) {
      if (!SPOILER_OUTLINE_CONTAINER_KEY_SET.has(key)) {
        throw new Error(`${toolName}: \`spoilerGuards\` 大纲编译对象包含未知字段 ${key}`)
      }
    }
    if (typeof obj.outlineText !== "string" || !obj.outlineText.trim()) {
      throw new Error(`${toolName}: \`spoilerGuards.outlineText\` 必须是非空字符串`)
    }
    const compiled = compileSpoilerGuardsFromOutline(obj.outlineText)
    const extra = "extraGuards" in obj ? parseSpoilerGuards(obj.extraGuards, toolName) : []
    const merged = [...compiled, ...extra]
    enforceSpoilerGuardVolumeLimits(merged, toolName)
    return merged
  }
  if (!Array.isArray(raw) || raw.length > MAX_SPOILER_GUARDS_TOTAL) {
    throw new Error(
      `${toolName}: \`spoilerGuards\` 必须是长度 <= ${MAX_SPOILER_GUARDS_TOTAL}（且单卷 <= ${MAX_SPOILER_GUARDS_PER_VOLUME}）的对象数组`,
    )
  }
  const parsed = raw.map((item, idx) => parseSingleSpoilerGuardItem(item, idx, toolName))
  enforceSpoilerGuardVolumeLimits(parsed, toolName)
  return parsed
}

function parseParagraphRhythmPolicy(raw: unknown, toolName: string): ParagraphRhythmPolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${toolName}: \`paragraphRhythmPolicy\` 必须是对象`)
  }
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!RHYTHM_POLICY_KEY_SET.has(key)) {
      throw new Error(`${toolName}: \`paragraphRhythmPolicy\` 包含未知字段 ${key}`)
    }
  }
  const out: ParagraphRhythmPolicy = {}
  if ("enabled" in obj) out.enabled = readBoolean(obj.enabled, toolName, "paragraphRhythmPolicy.enabled")
  if ("minParaSdError" in obj) out.minParaSdError = readNumInRange(obj.minParaSdError, toolName, "paragraphRhythmPolicy.minParaSdError", 0, 500)
  if ("minParaSdWarn" in obj) out.minParaSdWarn = readNumInRange(obj.minParaSdWarn, toolName, "paragraphRhythmPolicy.minParaSdWarn", 0, 500)
  if ("minParaAvgChars" in obj) out.minParaAvgChars = readNumInRange(obj.minParaAvgChars, toolName, "paragraphRhythmPolicy.minParaAvgChars", 1, 1000)
  if ("maxNonDialogueParaChars" in obj) out.maxNonDialogueParaChars = readIntInRange(obj.maxNonDialogueParaChars, toolName, "paragraphRhythmPolicy.maxNonDialogueParaChars", 50, 5000)
  if ("maxConsecutiveShortParas" in obj) out.maxConsecutiveShortParas = readIntInRange(obj.maxConsecutiveShortParas, toolName, "paragraphRhythmPolicy.maxConsecutiveShortParas", 1, 50)
  if ("shortParaThresholdChars" in obj) out.shortParaThresholdChars = readIntInRange(obj.shortParaThresholdChars, toolName, "paragraphRhythmPolicy.shortParaThresholdChars", 1, 200)
  if ("maxOpeningRepeatCount" in obj) out.maxOpeningRepeatCount = readIntInRange(obj.maxOpeningRepeatCount, toolName, "paragraphRhythmPolicy.maxOpeningRepeatCount", 1, 20)
  return out
}

export function parseWaveCBookRulesParams(
  clean: Record<string, unknown>,
  toolName: string,
): ParsedWaveCBookRulesPatch {
  const purgeTerms = "purgeTerms" in clean ? parsePurgeTerms(clean.purgeTerms, toolName) : undefined
  const spoilerGuards = "spoilerGuards" in clean ? parseSpoilerGuards(clean.spoilerGuards, toolName) : undefined
  const forbidAsciiAndDigitsUntilChapter =
    "forbidAsciiAndDigitsUntilChapter" in clean
      ? readIntInRange(clean.forbidAsciiAndDigitsUntilChapter, toolName, "forbidAsciiAndDigitsUntilChapter", 1, 100_000)
      : undefined
  const forbidEmDash = "forbidEmDash" in clean ? readBoolean(clean.forbidEmDash, toolName, "forbidEmDash") : undefined
  const forbidEllipsis = "forbidEllipsis" in clean ? readBoolean(clean.forbidEllipsis, toolName, "forbidEllipsis") : undefined
  const requireStyle07Immersion =
    "requireStyle07Immersion" in clean
      ? readBoolean(clean.requireStyle07Immersion, toolName, "requireStyle07Immersion")
      : undefined
  const paragraphRhythmPolicy =
    "paragraphRhythmPolicy" in clean
      ? parseParagraphRhythmPolicy(clean.paragraphRhythmPolicy, toolName)
      : undefined

  const cleanParams: Record<string, unknown> = {
    ...(purgeTerms !== undefined ? { purgeTerms } : {}),
    ...(spoilerGuards !== undefined ? { spoilerGuards } : {}),
    ...(forbidAsciiAndDigitsUntilChapter !== undefined ? { forbidAsciiAndDigitsUntilChapter } : {}),
    ...(forbidEmDash !== undefined ? { forbidEmDash } : {}),
    ...(forbidEllipsis !== undefined ? { forbidEllipsis } : {}),
    ...(requireStyle07Immersion !== undefined ? { requireStyle07Immersion } : {}),
    ...(paragraphRhythmPolicy !== undefined ? { paragraphRhythmPolicy } : {}),
  }

  return {
    purgeTerms,
    spoilerGuards,
    forbidAsciiAndDigitsUntilChapter,
    forbidEmDash,
    forbidEllipsis,
    requireStyle07Immersion,
    paragraphRhythmPolicy,
    hasAny: Object.keys(cleanParams).length > 0,
    cleanParams,
  }
}

function mergePurgeTerms(
  base: BookRules,
  patch: ParsedWaveCBookRulesPatch | undefined,
  mode: "merge" | "replace",
): string[] | undefined {
  if (patch?.purgeTerms !== undefined) {
    return mode === "merge"
      ? [...new Set([...(base.purgeTerms ?? []), ...patch.purgeTerms])]
      : [...patch.purgeTerms]
  }
  return mode === "merge" && base.purgeTerms?.length ? [...base.purgeTerms] : undefined
}

function cloneSpoilerGuard(g: SpoilerGuardRule): SpoilerGuardRule {
  return {
    ...g,
    ...(g.aliases ? { aliases: [...g.aliases] } : {}),
  }
}

function mergeSpoilerGuards(
  base: BookRules,
  patch: ParsedWaveCBookRulesPatch | undefined,
  mode: "merge" | "replace",
): SpoilerGuardRule[] | undefined {
  if (patch?.spoilerGuards !== undefined) {
    if (mode === "merge" && base.spoilerGuards?.length) {
      const byKey = new Map<string, SpoilerGuardRule>()
      for (const g of base.spoilerGuards) byKey.set(`${g.term}\0${g.unlockChapter}\0${g.volume ?? 0}`, cloneSpoilerGuard(g))
      for (const g of patch.spoilerGuards) byKey.set(`${g.term}\0${g.unlockChapter}\0${g.volume ?? 0}`, cloneSpoilerGuard(g))
      return [...byKey.values()]
    }
    return patch.spoilerGuards.map(cloneSpoilerGuard)
  }
  return mode === "merge" && base.spoilerGuards?.length
    ? base.spoilerGuards.map(cloneSpoilerGuard)
    : undefined
}

function mergeRhythmPolicy(
  base: BookRules,
  patch: ParsedWaveCBookRulesPatch | undefined,
  mode: "merge" | "replace",
): ParagraphRhythmPolicy | undefined {
  if (patch?.paragraphRhythmPolicy !== undefined) {
    return mode === "merge" && base.paragraphRhythmPolicy
      ? { ...base.paragraphRhythmPolicy, ...patch.paragraphRhythmPolicy }
      : { ...patch.paragraphRhythmPolicy }
  }
  return mode === "merge" && base.paragraphRhythmPolicy ? { ...base.paragraphRhythmPolicy } : undefined
}

export function applyWaveCBookRulesPatch(
  merged: BookRules,
  base: BookRules,
  patch: ParsedWaveCBookRulesPatch | undefined,
  mode: "merge" | "replace",
): void {
  const purgeTerms = mergePurgeTerms(base, patch, mode)
  if (purgeTerms !== undefined) merged.purgeTerms = purgeTerms

  const spoilerGuards = mergeSpoilerGuards(base, patch, mode)
  if (spoilerGuards !== undefined) merged.spoilerGuards = spoilerGuards

  const pick = <K extends "forbidAsciiAndDigitsUntilChapter" | "forbidEmDash" | "forbidEllipsis" | "requireStyle07Immersion">(key: K) =>
    patch?.[key] !== undefined ? patch[key] : mode === "merge" ? base[key] : undefined

  const forbidUntil = pick("forbidAsciiAndDigitsUntilChapter")
  if (typeof forbidUntil === "number") merged.forbidAsciiAndDigitsUntilChapter = forbidUntil
  const forbidEmDash = pick("forbidEmDash")
  if (typeof forbidEmDash === "boolean") merged.forbidEmDash = forbidEmDash
  const forbidEllipsis = pick("forbidEllipsis")
  if (typeof forbidEllipsis === "boolean") merged.forbidEllipsis = forbidEllipsis
  const requireStyle07 = pick("requireStyle07Immersion")
  if (typeof requireStyle07 === "boolean") merged.requireStyle07Immersion = requireStyle07

  const rhythmPolicy = mergeRhythmPolicy(base, patch, mode)
  if (rhythmPolicy !== undefined) merged.paragraphRhythmPolicy = rhythmPolicy
}
