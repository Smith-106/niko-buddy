// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * book-rules-wave-c.ts — Wave C 书规扩展字段规范化、校验、章节级确定性检查与 Prompt 渲染。
 *
 * 独立拆出以零新增分支复杂度挂载到 `book-rules.ts`（严守 `normalizeBookRules` CC=40 基线）。
 */

import { logger } from "@/lib/utils"
import type { BookRules, RuleFinding } from "./book-rules"

export const MAX_SPOILER_GUARDS_PER_VOLUME = 200
export const MAX_SPOILER_GUARDS_TOTAL = 2000

export interface SpoilerGuardRule {
  /** 在解锁章前禁止提前泄露的关键词/短语。 */
  term: string
  /** 解锁章号（1 起）：`chapterNumber < unlockChapter` 时命中即判违规。 */
  unlockChapter: number
  /** 正向解锁断言（可选）：当 `chapterNumber >= requireAt` 且本章未出现 `term` 或任一 `aliases` 时报违规。 */
  requireAt?: number
  /** 关键词别名列表（与 `term` 同等参与提前剧透拦截与正向解锁断言）。 */
  aliases?: string[]
  /** 豁免匹配模式（支持 `/regex/flags` 正则或普通子串；命中句/行匹配此模式时豁免提前剧透）。 */
  excludePattern?: string
  /** 按卷分片编号（1 起，用于突破单卷 200 条上限，全书总计最高 2000 条）。 */
  volume?: number
  /** 执罚级别：默认 `"error"`（P0 阻断）。 */
  severity?: "error" | "warn"
  /** 规则说明（可选，供提示词与报错上下文展示）。 */
  reason?: string
}

export interface ParagraphRhythmPolicy {
  /** 是否启用段落级韵律门（默认 true）。 */
  enabled?: boolean
  /** 段落字数标准差 error 下限（默认 30，低于此阻断豆腐块）。 */
  minParaSdError?: number
  /** 段落字数标准差 warning 下限（默认 35）。 */
  minParaSdWarn?: number
  /** 段落平均字数 warning 下限（默认 45）。 */
  minParaAvgChars?: number
  /** 非对话长段单段字数上限（默认 350）。 */
  maxNonDialogueParaChars?: number
  /** 连续短段 warning 阈值（默认 3）。 */
  maxConsecutiveShortParas?: number
  /** 短段判定字数阈值（默认 20）。 */
  shortParaThresholdChars?: number
  /** H11 同章段首前 3 汉字允许重复上限（默认 2，超出报 warning）。 */
  maxOpeningRepeatCount?: number
}

export interface WaveCBookRulesFields {
  /** 旧设定残词 P0 永久灭活表（无视 allowedDeviations，命中即 P0 error）。 */
  purgeTerms?: string[]
  /** 分章解锁防剧透词库。 */
  spoilerGuards?: SpoilerGuardRule[]
  /** 在指定章号（含）前禁止出现 ASCII 字母与阿拉伯数字。 */
  forbidAsciiAndDigitsUntilChapter?: number
  /** 禁止出现破折号（—— / — / --）。 */
  forbidEmDash?: boolean
  /** 禁止出现省略号（…… / … / ...）。 */
  forbidEllipsis?: boolean
  /** 是否要求审校提交 STYLE-07 读者沉浸三问结构化字段。 */
  requireStyle07Immersion?: boolean
  /** 段落级韵律门策略覆盖。 */
  paragraphRhythmPolicy?: ParagraphRhythmPolicy
}

export const WAVE_C_BOOK_RULES_KEYS = [
  "purgeTerms",
  "spoilerGuards",
  "forbidAsciiAndDigitsUntilChapter",
  "forbidEmDash",
  "forbidEllipsis",
  "requireStyle07Immersion",
  "paragraphRhythmPolicy",
] as const

export const WAVE_C_PARAGRAPH_RHYTHM_POLICY_KEYS = [
  "enabled",
  "minParaSdError",
  "minParaSdWarn",
  "minParaAvgChars",
  "maxNonDialogueParaChars",
  "maxConsecutiveShortParas",
  "shortParaThresholdChars",
  "maxOpeningRepeatCount",
] as const

const ASCII_AND_DIGITS_RE = /[A-Za-z0-9]+/g
const EM_DASH_RE = /——|—|--/g
const ELLIPSIS_RE = /……|…|\.\.\./g

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function readPositiveInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  const floored = Math.floor(value)
  if (floored < min || floored > max) return undefined
  return floored
}

function readBoundedNumber(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  if (value < min || value > max) return undefined
  return Math.round(value * 100) / 100
}

const REGEX_LITERAL_RE = /^\/(.+)\/([imsu]*)$/

function parseExcludePatternRegex(pattern: string): RegExp | null {
  const m = REGEX_LITERAL_RE.exec(pattern)
  if (!m) return null
  try {
    return new RegExp(m[1]!, m[2]!.replace(/g/g, ""))
  } catch (err) {
    logger.warn("book-rules-wave-c", "Invalid spoilerGuard excludePattern regex", {
      pattern,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

function isValidExcludePattern(pattern: string): boolean {
  if (!pattern.startsWith("/")) return true
  if (!REGEX_LITERAL_RE.test(pattern)) return false
  return parseExcludePatternRegex(pattern) !== null
}

function normalizeSingleSpoilerGuard(
  item: unknown,
): { rule: SpoilerGuardRule; bucket: number; key: string } | null {
  if (!isPlainRecord(item)) return null
  const term = typeof item.term === "string" ? item.term.trim() : ""
  const unlockChapter = readPositiveInt(item.unlockChapter, 1, 100_000)
  if (!term || unlockChapter === undefined) return null
  const volume = readPositiveInt(item.volume, 1, 1000)
  const bucket = volume ?? 0
  const requireAt = readPositiveInt(item.requireAt, 1, 100_000)
  const aliases = normalizeStringList(item.aliases).filter((a) => a !== term)
  const rawExclude = typeof item.excludePattern === "string" ? item.excludePattern.trim() : ""
  const excludePattern = rawExclude && isValidExcludePattern(rawExclude) ? rawExclude : undefined
  const severity = item.severity === "error" || item.severity === "warn" ? item.severity : undefined
  const reason = typeof item.reason === "string" ? item.reason.trim() : ""
  return {
    bucket,
    key: `${term}\0${unlockChapter}\0${bucket}`,
    rule: {
      term,
      unlockChapter,
      ...(requireAt !== undefined ? { requireAt } : {}),
      ...(aliases.length > 0 ? { aliases } : {}),
      ...(excludePattern ? { excludePattern } : {}),
      ...(volume !== undefined ? { volume } : {}),
      ...(severity ? { severity } : {}),
      ...(reason ? { reason } : {}),
    },
  }
}

function normalizeSpoilerGuards(raw: unknown): SpoilerGuardRule[] {
  if (!Array.isArray(raw)) return []
  const out: SpoilerGuardRule[] = []
  const seen = new Set<string>()
  const volumeCounts = new Map<number, number>()
  for (const item of raw) {
    if (out.length >= MAX_SPOILER_GUARDS_TOTAL) break
    const normalized = normalizeSingleSpoilerGuard(item)
    if (!normalized) continue
    const count = volumeCounts.get(normalized.bucket) ?? 0
    if (count >= MAX_SPOILER_GUARDS_PER_VOLUME || seen.has(normalized.key)) continue
    seen.add(normalized.key)
    volumeCounts.set(normalized.bucket, count + 1)
    out.push(normalized.rule)
  }
  return out
}

function normalizeParagraphRhythmPolicy(raw: unknown): ParagraphRhythmPolicy | undefined {
  if (!isPlainRecord(raw)) return undefined
  const out: ParagraphRhythmPolicy = {}
  if (typeof raw.enabled === "boolean") out.enabled = raw.enabled
  const minParaSdError = readBoundedNumber(raw.minParaSdError, 0, 500)
  const minParaSdWarn = readBoundedNumber(raw.minParaSdWarn, 0, 500)
  const minParaAvgChars = readBoundedNumber(raw.minParaAvgChars, 1, 1000)
  const maxNonDialogueParaChars = readPositiveInt(raw.maxNonDialogueParaChars, 50, 5000)
  const maxConsecutiveShortParas = readPositiveInt(raw.maxConsecutiveShortParas, 1, 50)
  const shortParaThresholdChars = readPositiveInt(raw.shortParaThresholdChars, 1, 200)
  const maxOpeningRepeatCount = readPositiveInt(raw.maxOpeningRepeatCount, 1, 20)

  if (minParaSdError !== undefined) out.minParaSdError = minParaSdError
  if (minParaSdWarn !== undefined) out.minParaSdWarn = minParaSdWarn
  if (minParaAvgChars !== undefined) out.minParaAvgChars = minParaAvgChars
  if (maxNonDialogueParaChars !== undefined) out.maxNonDialogueParaChars = maxNonDialogueParaChars
  if (maxConsecutiveShortParas !== undefined) out.maxConsecutiveShortParas = maxConsecutiveShortParas
  if (shortParaThresholdChars !== undefined) out.shortParaThresholdChars = shortParaThresholdChars
  if (maxOpeningRepeatCount !== undefined) out.maxOpeningRepeatCount = maxOpeningRepeatCount

  return Object.keys(out).length > 0 ? out : undefined
}

/** 供 `normalizeBookRules` 单行挂载 Wave C 扩展字段（零新增分支复杂度）。 */
export function attachNormalizedWaveCBookRules(rules: BookRules, raw: Record<string, unknown>): BookRules {
  const purgeTerms = normalizeStringList(raw.purgeTerms)
  if (purgeTerms.length > 0) rules.purgeTerms = purgeTerms
  const spoilerGuards = normalizeSpoilerGuards(raw.spoilerGuards)
  if (spoilerGuards.length > 0) rules.spoilerGuards = spoilerGuards
  const forbidUntil = readPositiveInt(raw.forbidAsciiAndDigitsUntilChapter, 1, 100_000)
  if (forbidUntil !== undefined) rules.forbidAsciiAndDigitsUntilChapter = forbidUntil
  if (typeof raw.forbidEmDash === "boolean") rules.forbidEmDash = raw.forbidEmDash
  if (typeof raw.forbidEllipsis === "boolean") rules.forbidEllipsis = raw.forbidEllipsis
  if (typeof raw.requireStyle07Immersion === "boolean") {
    rules.requireStyle07Immersion = raw.requireStyle07Immersion
  }
  const rhythmPolicy = normalizeParagraphRhythmPolicy(raw.paragraphRhythmPolicy)
  if (rhythmPolicy) rules.paragraphRhythmPolicy = rhythmPolicy
  return rules
}

function isPositiveIntegerValue(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1
}

function validateSpoilerGuardOptionalFields(
  item: Record<string, unknown>,
  basePath: string,
  issues: Array<{ path: string; key: string; message: string }>,
): void {
  if (item.requireAt !== undefined && !isPositiveIntegerValue(item.requireAt)) {
    issues.push({ path: `${basePath}.requireAt`, key: "requireAt", message: `Invalid "${basePath}.requireAt": expected integer >= 1.` })
  }
  if (item.aliases !== undefined && (!Array.isArray(item.aliases) || !item.aliases.every((s) => typeof s === "string" && s.trim().length > 0))) {
    issues.push({ path: `${basePath}.aliases`, key: "aliases", message: `Invalid "${basePath}.aliases": expected array of non-empty strings.` })
  }
  if (item.excludePattern !== undefined && (typeof item.excludePattern !== "string" || !item.excludePattern.trim() || !isValidExcludePattern(item.excludePattern.trim()))) {
    issues.push({ path: `${basePath}.excludePattern`, key: "excludePattern", message: `Invalid "${basePath}.excludePattern": expected non-empty substring or valid /regex/flags pattern.` })
  }
  if (item.volume !== undefined && !isPositiveIntegerValue(item.volume)) {
    issues.push({ path: `${basePath}.volume`, key: "volume", message: `Invalid "${basePath}.volume": expected integer >= 1.` })
  }
  if (item.severity !== undefined && item.severity !== "error" && item.severity !== "warn") {
    issues.push({ path: `${basePath}.severity`, key: "severity", message: `Invalid "${basePath}.severity": expected "error" | "warn".` })
  }
  if (item.reason !== undefined && typeof item.reason !== "string") {
    issues.push({ path: `${basePath}.reason`, key: "reason", message: `Invalid "${basePath}.reason": expected string.` })
  }
}

function validateSingleSpoilerGuardItem(
  item: unknown,
  idx: number,
  issues: Array<{ path: string; key: string; message: string }>,
): number {
  const basePath = `spoilerGuards[${idx}]`
  if (!isPlainRecord(item)) {
    issues.push({ path: basePath, key: String(idx), message: `Invalid "${basePath}": expected plain object.` })
    return 0
  }
  if (typeof item.term !== "string" || !item.term.trim()) {
    issues.push({ path: `${basePath}.term`, key: "term", message: `Invalid "${basePath}.term": expected non-empty string.` })
  }
  if (!isPositiveIntegerValue(item.unlockChapter)) {
    issues.push({ path: `${basePath}.unlockChapter`, key: "unlockChapter", message: `Invalid "${basePath}.unlockChapter": expected integer >= 1.` })
  }
  validateSpoilerGuardOptionalFields(item, basePath, issues)
  return isPositiveIntegerValue(item.volume) ? item.volume : 0
}

function validateSpoilerGuardsSchema(
  raw: unknown,
  issues: Array<{ path: string; key: string; message: string }>,
): void {
  if (raw === undefined) return
  if (!Array.isArray(raw)) {
    issues.push({
      path: "spoilerGuards",
      key: "spoilerGuards",
      message: 'Field "spoilerGuards" must be an array of objects.',
    })
    return
  }
  if (raw.length > MAX_SPOILER_GUARDS_TOTAL) {
    issues.push({
      path: "spoilerGuards",
      key: "spoilerGuards",
      message: `Field "spoilerGuards" exceeds total limit ${MAX_SPOILER_GUARDS_TOTAL} (got ${raw.length}).`,
    })
  }
  const volumeCounts = new Map<number, number>()
  raw.forEach((item, idx) => {
    const bucket = validateSingleSpoilerGuardItem(item, idx, issues)
    volumeCounts.set(bucket, (volumeCounts.get(bucket) ?? 0) + 1)
  })
  for (const [bucket, count] of volumeCounts.entries()) {
    if (count > MAX_SPOILER_GUARDS_PER_VOLUME) {
      const label = bucket === 0 ? "unsharded (no volume)" : `volume ${bucket}`
      issues.push({
        path: "spoilerGuards",
        key: "spoilerGuards",
        message: `Field "spoilerGuards" bucket "${label}" exceeds per-volume limit ${MAX_SPOILER_GUARDS_PER_VOLUME} (got ${count}).`,
      })
    }
  }
}

function validateParagraphRhythmPolicySchema(
  raw: unknown,
  issues: Array<{ path: string; key: string; message: string }>,
): void {
  if (raw === undefined) return
  if (!isPlainRecord(raw)) {
    issues.push({
      path: "paragraphRhythmPolicy",
      key: "paragraphRhythmPolicy",
      message: 'Field "paragraphRhythmPolicy" must be a plain object.',
    })
    return
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    issues.push({
      path: "paragraphRhythmPolicy.enabled",
      key: "enabled",
      message: 'Field "paragraphRhythmPolicy.enabled" must be a boolean.',
    })
  }
  const numericChecks: ReadonlyArray<[string, number, number, boolean]> = [
    ["minParaSdError", 0, 500, false],
    ["minParaSdWarn", 0, 500, false],
    ["minParaAvgChars", 1, 1000, false],
    ["maxNonDialogueParaChars", 50, 5000, true],
    ["maxConsecutiveShortParas", 1, 50, true],
    ["shortParaThresholdChars", 1, 200, true],
    ["maxOpeningRepeatCount", 1, 20, true],
  ]
  for (const [key, min, max, isInt] of numericChecks) {
    const val = raw[key]
    if (val === undefined) continue
    const ok = typeof val === "number" && Number.isFinite(val) && (!isInt || Number.isInteger(val)) && val >= min && val <= max
    if (!ok) {
      issues.push({
        path: `paragraphRhythmPolicy.${key}`,
        key,
        message: `Invalid "paragraphRhythmPolicy.${key}": expected ${isInt ? "integer" : "number"} in [${min}, ${max}].`,
      })
    }
  }
}

/** 校验 Wave C 书规扩展字段形态。 */
export function validateWaveCBookRulesSchema(
  raw: Record<string, unknown>,
): Array<{ path: string; key: string; message: string }> {
  const issues: Array<{ path: string; key: string; message: string }> = []
  if (raw.purgeTerms !== undefined && (!Array.isArray(raw.purgeTerms) || !raw.purgeTerms.every((s) => typeof s === "string"))) {
    issues.push({
      path: "purgeTerms",
      key: "purgeTerms",
      message: 'Field "purgeTerms" must be an array of strings.',
    })
  }
  validateSpoilerGuardsSchema(raw.spoilerGuards, issues)
  if (
    raw.forbidAsciiAndDigitsUntilChapter !== undefined
    && (
      typeof raw.forbidAsciiAndDigitsUntilChapter !== "number"
      || !Number.isInteger(raw.forbidAsciiAndDigitsUntilChapter)
      || raw.forbidAsciiAndDigitsUntilChapter < 1
    )
  ) {
    issues.push({
      path: "forbidAsciiAndDigitsUntilChapter",
      key: "forbidAsciiAndDigitsUntilChapter",
      message: 'Invalid "forbidAsciiAndDigitsUntilChapter": expected integer >= 1.',
    })
  }
  for (const boolKey of ["forbidEmDash", "forbidEllipsis", "requireStyle07Immersion"] as const) {
    if (raw[boolKey] !== undefined && typeof raw[boolKey] !== "boolean") {
      issues.push({
        path: boolKey,
        key: boolKey,
        message: `Field "${boolKey}" must be a boolean.`,
      })
    }
  }
  validateParagraphRhythmPolicySchema(raw.paragraphRhythmPolicy, issues)
  return issues
}

/**
 * 确定性执行 Wave C 书规章节级校验（供 `validateAgainstBookRules` 调用）：
 * - `purgeTerms`：无视 `allowedDeviations`，命中即 P0 error；
 * - `spoilerGuards`：仅当传入 `chapterNumber` 且 `< unlockChapter` 时触发；
 * - `forbidAsciiAndDigitsUntilChapter`：仅当传入 `chapterNumber` 且 `<= threshold` 时触发；
 * - `forbidEmDash` / `forbidEllipsis`：全书词面禁令，命中即 P0 error。
 */
function checkForbiddenPunctuationAndAscii(
  rules: BookRules,
  text: string,
  chapterNumber: number | undefined,
  findings: RuleFinding[],
): void {
  if (
    chapterNumber !== undefined
    && rules.forbidAsciiAndDigitsUntilChapter !== undefined
    && chapterNumber <= rules.forbidAsciiAndDigitsUntilChapter
  ) {
    const matches = text.match(ASCII_AND_DIGITS_RE)
    if (matches && matches.length > 0) {
      const unique = [...new Set(matches)].slice(0, 5)
      findings.push({
        code: "ascii_digits_forbidden_hit",
        term: unique.join(","),
        severity: "error",
        message: `第 ${chapterNumber} 章（<= ${rules.forbidAsciiAndDigitsUntilChapter}）禁止出现 ASCII 字母或阿拉伯数字，命中：${unique.join("、")}`,
      })
    }
  }

  if (rules.forbidEmDash === true) {
    const matches = text.match(EM_DASH_RE)
    if (matches && matches.length > 0) {
      findings.push({
        code: "em_dash_forbidden_hit",
        term: matches[0]!,
        severity: "error",
        message: `书规禁止破折号（命中 ${matches.length} 处）`,
      })
    }
  }

  if (rules.forbidEllipsis === true) {
    const matches = text.match(ELLIPSIS_RE)
    if (matches && matches.length > 0) {
      findings.push({
        code: "ellipsis_forbidden_hit",
        term: matches[0]!,
        severity: "error",
        message: `书规禁止省略号（命中 ${matches.length} 处）`,
      })
    }
  }
}

function matchesExcludePattern(segment: string, excludePattern: string | undefined): boolean {
  if (!excludePattern) return false
  const regex = parseExcludePatternRegex(excludePattern)
  if (regex) return regex.test(segment)
  return segment.includes(excludePattern)
}

function findNonExcludedSpoilerTerm(
  text: string,
  terms: readonly string[],
  excludePattern: string | undefined,
): string | undefined {
  const sentences = text.split(/[。！？!?\r\n]+/)
  for (const term of terms) {
    if (!term) continue
    if (!excludePattern) {
      if (text.includes(term)) return term
      continue
    }
    for (const sentence of sentences) {
      if (!sentence.includes(term)) continue
      if (!matchesExcludePattern(sentence, excludePattern)) return term
    }
  }
  return undefined
}

function evaluateSpoilerGuardsForChapter(
  guards: readonly SpoilerGuardRule[],
  text: string,
  chapterNumber: number,
  findings: RuleFinding[],
): void {
  for (const guard of guards) {
    const terms = [guard.term, ...(guard.aliases ?? [])].filter(Boolean)
    if (terms.length === 0) continue
    const severity = guard.severity === "warn" ? "warn" : "error"
    const reasonSuffix = guard.reason ? `：${guard.reason}` : ""

    if (chapterNumber < guard.unlockChapter) {
      const hitTerm = findNonExcludedSpoilerTerm(text, terms, guard.excludePattern)
      if (hitTerm) {
        const aliasNote = hitTerm !== guard.term ? `（别名命中「${hitTerm}」）` : ""
        findings.push({
          code: "spoiler_guard_hit",
          term: hitTerm,
          severity,
          message: `第 ${chapterNumber} 章提前剧透「${guard.term}」${aliasNote}（解锁章：第 ${guard.unlockChapter} 章）${reasonSuffix}`,
        })
      }
    }

    if (guard.requireAt !== undefined && chapterNumber >= guard.requireAt) {
      const present = terms.some((t) => text.includes(t))
      if (!present) {
        const aliasHint = guard.aliases && guard.aliases.length > 0 ? `或其别名（${guard.aliases.join("、")}）` : ""
        findings.push({
          code: "spoiler_guard_hit",
          term: guard.term,
          severity,
          message: `第 ${chapterNumber} 章已达正向解锁节点（requireAt=第 ${guard.requireAt} 章），但未出现「${guard.term}」${aliasHint}${reasonSuffix}`,
        })
      }
    }
  }
}

export function validateWaveCBookRulesChapter(
  rules: BookRules,
  text: string,
  chapterNumber?: number,
): RuleFinding[] {
  const findings: RuleFinding[] = []
  for (const term of rules.purgeTerms ?? []) {
    if (term && text.includes(term)) {
      findings.push({
        code: "purge_term_hit",
        term,
        severity: "error",
        message: `命中旧设定永久灭活残词（P0 不可豁免）「${term}」`,
      })
    }
  }

  if (chapterNumber !== undefined && rules.spoilerGuards?.length) {
    evaluateSpoilerGuardsForChapter(rules.spoilerGuards, text, chapterNumber, findings)
  }

  checkForbiddenPunctuationAndAscii(rules, text, chapterNumber, findings)
  return findings
}

const OUTLINE_VOLUME_HEADER_RE = /^(?:#{1,4}\s*)?(?:【)?(?:第\s*(\d+)\s*卷|卷\s*(\d+)|Volume\s*(\d+))(?:】)?/i
const INLINE_SPOILER_TAG_RE = /(?:\[spoiler\s*:\s*([^\]]+)\]|<!--\s*spoiler\s*:\s*([^-]+)-->)/giu
const CN_SPOILER_LINE_RE = /(?:防剧透|剧透锁)\s*[：:]\s*([^（(\r\n]+)(?:[（(]([^）)\r\n]+)[）)])?/gu

interface ParsedSpoilerKvAcc {
  unlockChapter?: number
  requireAt?: number
  aliases?: string[]
  excludePattern?: string
  volume?: number
  severity?: "error" | "warn"
  reason?: string
}

const SPOILER_KV_KEY_MAP: Readonly<Record<string, keyof ParsedSpoilerKvAcc>> = {
  unlock: "unlockChapter",
  unlockchapter: "unlockChapter",
  解锁: "unlockChapter",
  requireat: "requireAt",
  require: "requireAt",
  必现: "requireAt",
  aliases: "aliases",
  alias: "aliases",
  别名: "aliases",
  exclude: "excludePattern",
  excludepattern: "excludePattern",
  排除: "excludePattern",
  volume: "volume",
  vol: "volume",
  卷: "volume",
  severity: "severity",
  reason: "reason",
  说明: "reason",
}

function parsePositiveIntStr(v: string): number | undefined {
  const n = Number.parseInt(v, 10)
  return Number.isInteger(n) && n >= 1 ? n : undefined
}

function applySpoilerKvEntry(acc: ParsedSpoilerKvAcc, seg: string, term: string): void {
  const eqIdx = seg.indexOf("=")
  const sepIdx = eqIdx !== -1 ? eqIdx : seg.indexOf(":")
  if (sepIdx === -1) return
  const field = SPOILER_KV_KEY_MAP[seg.slice(0, sepIdx).trim().toLowerCase()]
  const v = seg.slice(sepIdx + 1).trim()
  if (!field || !v) return
  if (field === "unlockChapter" || field === "requireAt" || field === "volume") {
    const n = parsePositiveIntStr(v)
    if (n !== undefined) acc[field] = n
  } else if (field === "aliases") {
    acc.aliases = v.split(/[,，、/]/).map((s) => s.trim()).filter((s) => s && s !== term)
  } else if (field === "excludePattern") {
    if (isValidExcludePattern(v)) acc.excludePattern = v
  } else if (field === "severity") {
    if (v === "error" || v === "warn") acc.severity = v
  } else {
    acc.reason = v
  }
}

function parseKeyValPairsForSpoiler(parts: readonly string[], defaultVolume?: number): SpoilerGuardRule | null {
  const term = parts[0]?.trim() ?? ""
  if (!term) return null
  const acc: ParsedSpoilerKvAcc = { volume: defaultVolume }
  for (const seg of parts.slice(1)) {
    applySpoilerKvEntry(acc, seg, term)
  }
  if (acc.unlockChapter === undefined) return null
  return {
    term,
    unlockChapter: acc.unlockChapter,
    ...(acc.requireAt !== undefined ? { requireAt: acc.requireAt } : {}),
    ...(acc.aliases && acc.aliases.length > 0 ? { aliases: acc.aliases } : {}),
    ...(acc.excludePattern ? { excludePattern: acc.excludePattern } : {}),
    ...(acc.volume !== undefined ? { volume: acc.volume } : {}),
    ...(acc.severity ? { severity: acc.severity } : {}),
    ...(acc.reason ? { reason: acc.reason } : {}),
  }
}

function parseCnSpoilerSpec(termRaw: string, metaRaw: string, defaultVolume?: number): SpoilerGuardRule | null {
  const term = termRaw.trim()
  if (!term || !metaRaw) return null
  const unlockMatch = /第?\s*(\d+)\s*章\s*解锁|解锁\s*[：:=]?\s*第?\s*(\d+)\s*章?/.exec(metaRaw)
  const unlockStr = unlockMatch?.[1] ?? unlockMatch?.[2]
  const unlockChapter = unlockStr ? Number.parseInt(unlockStr, 10) : Number.NaN
  if (!Number.isInteger(unlockChapter) || unlockChapter < 1) return null

  const reqMatch = /(?:必现|解锁断言|requireAt)\s*[：:=]?\s*第?\s*(\d+)\s*章?/.exec(metaRaw)
  const requireAt = reqMatch ? Number.parseInt(reqMatch[1]!, 10) : undefined
  const aliasMatch = /别名\s*[：:=]\s*([^，,；;]+)/.exec(metaRaw)
  const aliases = aliasMatch
    ? aliasMatch[1]!.split(/[、/]/).map((s) => s.trim()).filter((s) => s && s !== term)
    : undefined
  const excludeMatch = /排除\s*[：:=]\s*([^，,；;]+)/.exec(metaRaw)
  const excludeRaw = excludeMatch?.[1]?.trim()
  const excludePattern = excludeRaw && isValidExcludePattern(excludeRaw) ? excludeRaw : undefined
  const severity: "error" | "warn" | undefined = /warn|警告/i.test(metaRaw) ? "warn" : undefined

  return {
    term,
    unlockChapter,
    ...(requireAt !== undefined && Number.isInteger(requireAt) && requireAt >= 1 ? { requireAt } : {}),
    ...(aliases && aliases.length > 0 ? { aliases } : {}),
    ...(excludePattern ? { excludePattern } : {}),
    ...(defaultVolume !== undefined ? { volume: defaultVolume } : {}),
    ...(severity ? { severity } : {}),
  }
}

/**
 * 从大纲文本中的结构化防剧透标记自动编译 `SpoilerGuardRule[]`（Issue #220-2）。
 *
 * 支持语法：
 * - 卷标题上下文自动绑定 `volume`（如 `## 第2卷` / `Volume 2`）
 * - `[spoiler: 词条 | unlock=15 | requireAt=15 | aliases=别名A,别名B | exclude=/排除/ | severity=warn | reason=说明]`
 * - `<!-- spoiler: 词条 | unlock=20 -->`
 * - `防剧透：词条（第15章解锁，别名：A、B，排除：误报词，必现：第15章）`
 */
export function compileSpoilerGuardsFromOutline(outlineText: string): SpoilerGuardRule[] {
  if (!outlineText || !outlineText.trim()) return []
  const compiled: SpoilerGuardRule[] = []
  let currentVolume: number | undefined

  for (const rawLine of outlineText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const volMatch = OUTLINE_VOLUME_HEADER_RE.exec(line)
    if (volMatch) {
      const volNum = Number.parseInt(volMatch[1] ?? volMatch[2] ?? volMatch[3] ?? "", 10)
      if (Number.isInteger(volNum) && volNum >= 1) currentVolume = volNum
      continue
    }

    INLINE_SPOILER_TAG_RE.lastIndex = 0
    let tagMatch: RegExpExecArray | null
    while ((tagMatch = INLINE_SPOILER_TAG_RE.exec(line)) !== null) {
      const body = (tagMatch[1] ?? tagMatch[2] ?? "").trim()
      const rule = parseKeyValPairsForSpoiler(body.split("|"), currentVolume)
      if (rule) compiled.push(rule)
    }

    CN_SPOILER_LINE_RE.lastIndex = 0
    let cnMatch: RegExpExecArray | null
    while ((cnMatch = CN_SPOILER_LINE_RE.exec(line)) !== null) {
      const rule = parseCnSpoilerSpec(cnMatch[1] ?? "", cnMatch[2] ?? "", currentVolume)
      if (rule) compiled.push(rule)
    }
  }
  return normalizeSpoilerGuards(compiled)
}

/** 渲染 Wave C 书规扩展为写作 Prompt 约束行。 */
export function waveCBookRulesToPromptLines(rules: BookRules, targetChapter?: number): string[] {
  const lines: string[] = []
  if (rules.purgeTerms && rules.purgeTerms.length > 0) {
    lines.push(`永久灭活旧设定残词（严禁出现）：${rules.purgeTerms.join("、")}`)
  }
  if (rules.spoilerGuards && rules.spoilerGuards.length > 0) {
    const active = rules.spoilerGuards.filter(
      (g) => targetChapter === undefined || targetChapter < g.unlockChapter,
    )
    if (active.length > 0) {
      lines.push(
        `防剧透词库（解锁章前严禁提及）：${active.map((g) => `${g.term}(第${g.unlockChapter}章解锁)`).join("、")}`,
      )
    }
    if (targetChapter !== undefined) {
      const requiredNow = rules.spoilerGuards.filter(
        (g) => g.requireAt !== undefined && targetChapter >= g.requireAt,
      )
      if (requiredNow.length > 0) {
        lines.push(
          `本章必现解锁节点（requireAt）：${requiredNow.map((g) => `${g.term}${g.aliases?.length ? `/${g.aliases.join("/")}` : ""}`).join("、")}`,
        )
      }
    }
  }
  if (
    rules.forbidAsciiAndDigitsUntilChapter !== undefined
    && (targetChapter === undefined || targetChapter <= rules.forbidAsciiAndDigitsUntilChapter)
  ) {
    lines.push(`前 ${rules.forbidAsciiAndDigitsUntilChapter} 章禁用 ASCII 字母与阿拉伯数字（数字一律写汉字）`)
  }
  if (rules.forbidEmDash === true) {
    lines.push("禁用破折号（—— / — / --），请改用逗号、句号或动作断句")
  }
  if (rules.forbidEllipsis === true) {
    lines.push("禁用省略号（…… / … / ...），留白请靠短句停顿或动作描写表达")
  }
  if (rules.requireStyle07Immersion === true) {
    lines.push("审校必答 STYLE-07 读者沉浸三问（情绪弧线、感官锚点、追读悬念）")
  }
  return lines
}
