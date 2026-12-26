// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * book-rules-wave-c.ts — Wave C 书规扩展字段规范化、校验、章节级确定性检查与 Prompt 渲染。
 *
 * 独立拆出以零新增分支复杂度挂载到 `book-rules.ts`（严守 `normalizeBookRules` CC=40 基线）。
 */

import type { BookRules, RuleFinding } from "./book-rules"

export interface SpoilerGuardRule {
  /** 在解锁章前禁止提前泄露的关键词/短语。 */
  term: string
  /** 解锁章号（1 起）：`chapterNumber < unlockChapter` 时命中即判违规。 */
  unlockChapter: number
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

function normalizeSpoilerGuards(raw: unknown): SpoilerGuardRule[] {
  if (!Array.isArray(raw)) return []
  const out: SpoilerGuardRule[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!isPlainRecord(item)) continue
    const term = typeof item.term === "string" ? item.term.trim() : ""
    const unlockChapter = readPositiveInt(item.unlockChapter, 1, 100_000)
    if (!term || unlockChapter === undefined) continue
    const key = `${term}\0${unlockChapter}`
    if (seen.has(key)) continue
    seen.add(key)
    const severity = item.severity === "error" || item.severity === "warn" ? item.severity : undefined
    const reason = typeof item.reason === "string" ? item.reason.trim() : ""
    out.push({
      term,
      unlockChapter,
      ...(severity ? { severity } : {}),
      ...(reason ? { reason } : {}),
    })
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
  raw.forEach((item, idx) => {
    const basePath = `spoilerGuards[${idx}]`
    if (!isPlainRecord(item)) {
      issues.push({ path: basePath, key: String(idx), message: `Invalid "${basePath}": expected plain object.` })
      return
    }
    if (typeof item.term !== "string" || !item.term.trim()) {
      issues.push({ path: `${basePath}.term`, key: "term", message: `Invalid "${basePath}.term": expected non-empty string.` })
    }
    if (typeof item.unlockChapter !== "number" || !Number.isInteger(item.unlockChapter) || item.unlockChapter < 1) {
      issues.push({
        path: `${basePath}.unlockChapter`,
        key: "unlockChapter",
        message: `Invalid "${basePath}.unlockChapter": expected integer >= 1.`,
      })
    }
    if (item.severity !== undefined && item.severity !== "error" && item.severity !== "warn") {
      issues.push({
        path: `${basePath}.severity`,
        key: "severity",
        message: `Invalid "${basePath}.severity": expected "error" | "warn".`,
      })
    }
    if (item.reason !== undefined && typeof item.reason !== "string") {
      issues.push({
        path: `${basePath}.reason`,
        key: "reason",
        message: `Invalid "${basePath}.reason": expected string.`,
      })
    }
  })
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

  if (chapterNumber !== undefined) {
    for (const guard of rules.spoilerGuards ?? []) {
      if (chapterNumber < guard.unlockChapter && guard.term && text.includes(guard.term)) {
        findings.push({
          code: "spoiler_guard_hit",
          term: guard.term,
          severity: guard.severity === "warn" ? "warn" : "error",
          message: `第 ${chapterNumber} 章提前剧透「${guard.term}」（解锁章：第 ${guard.unlockChapter} 章）${guard.reason ? `：${guard.reason}` : ""}`,
        })
      }
    }
  }

  checkForbiddenPunctuationAndAscii(rules, text, chapterNumber, findings)
  return findings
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
