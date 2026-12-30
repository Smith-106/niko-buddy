/**
 * format-normalizer.ts — S1b absorb + MOD-14 ftfy mojibake & 语法隔离标点归一
 *
 * 零 LLM: 纯正则+编码评分+算术, 与 mechanical-slop-detector 同一机械层。
 * draft-first: 本模块只产出规范化文本, 不直接回填正式正文。
 */

import { logger, toErrorMessage } from "@/lib/utils"

const CJK_CHAR_CLASS = "\\u2e80-\\u2eff\\u2f00-\\u2fdf\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff"
const CJK_TO_LATIN_RE = new RegExp(`([${CJK_CHAR_CLASS}])([A-Za-z0-9])`, "g")
const LATIN_TO_CJK_RE = new RegExp(`([A-Za-z0-9])([${CJK_CHAR_CLASS}])`, "g")

function spaceCjkLatin(text: string): string {
  return text.replace(CJK_TO_LATIN_RE, "$1 $2").replace(LATIN_TO_CJK_RE, "$1 $2")
}
import {
  ALL_REPLACEMENTS,
  DELETE_ON_SIGHT,
  ReplacementEntry,
  buildReplacementIndex,
} from "../kernel/replacement-dict"

// ============================================================================
// 格式规则常量
// ============================================================================

/** 感叹号上限: 每章 ≤5 (humanizer-zh 格式规范) */
export const MAX_EXCLAMATION_PER_CHAPTER = 5

const REPEATED_PUNCT_RE = /([！？。]){2,}/g
const HALF_PUNCT_RE = /[!?]{1,}/g
const ELLIPSIS_RE = /…{1,}|\.{3,}/g
const DASH_RE = /[—–-]{2,}|—(?!—)/g
const YEAR_RE = /(\d{4})年/g
const MONTH_DAY_RE = /(\d{1,2})月(\d{1,2})日/g

// ============================================================================
// 中文数字转换 (年份/月日)
// ============================================================================

const CN_DIGITS = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"] as const

/** 阿拉伯数字 → 中文数字 (简单直转, 支持 1-9999) */
export function arabicToChineseDigits(num: number): string {
  if (num < 0 || num > 9999 || !Number.isInteger(num)) return String(num)
  if (num === 0) return "零"
  if (num < 10) return CN_DIGITS[num]
  if (num < 100) {
    const tens = Math.floor(num / 10)
    const ones = num % 10
    return `${tens === 1 ? "" : CN_DIGITS[tens]}十${ones === 0 ? "" : CN_DIGITS[ones]}`
  }
  if (num < 1000) {
    const hundreds = Math.floor(num / 100)
    const rest = num % 100
    return `${CN_DIGITS[hundreds]}百${rest === 0 ? "" : arabicToChineseDigits(rest)}`
  }
  return String(num).split("").map((d) => CN_DIGITS[Number(d)]).join("")
}

/** 年份 1987 → 一九八七年; 2000 → 二零零零年 */
export function formatYearToChinese(year: number): string {
  if (year < 1000 || year > 9999) return String(year)
  return `${arabicToChineseDigits(year)}年`
}

/** 月日 3月15日 → 三月十五日 */
export function formatMonthDayToChinese(month: number, day: number): string {
  if (month < 1 || month > 12 || day < 1 || day > 31) return `${month}月${day}日`
  return `${arabicToChineseDigits(month)}月${arabicToChineseDigits(day)}日`
}

// ============================================================================
// MOD-14: ftfy 风格乱码坏度评分 + UTF-8/Latin1/GBK 乱码修复
// ============================================================================

const WIN1252_REVERSE_BYTE: Readonly<Record<number, number>> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85,
  0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88, 0x2030: 0x89, 0x0160: 0x8a,
  0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92,
  0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97,
  0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b, 0x0153: 0x9c,
  0x017e: 0x9e, 0x0178: 0x9f,
}

const MOJIBAKE_PAIR_RE = /Ã[\u0080-\u00bf©¨¼¶¤§«»°±µ·]|Â[\u0080-\u00ff]|â€[™œ\u009d\u009c\u0098\u0099\u0093\u0094\u00a6]?|æ[\u0080-\u00bf–—‡†‰]|ä[\u0080-\u00bf¸]/g

const LEGACY_MOJIBAKE_FALLBACKS: ReadonlyArray<[RegExp, string]> = [
  [/Ã©/g, "é"],
  [/Ã¨/g, "è"],
  [/Ã¼/g, "ü"],
  [/Ã¶/g, "ö"],
  [/Ã¤/g, "ä"],
  [/â€™/g, "’"],
  [/â€œ/g, "“"],
  [/â€\u009d/g, "”"],
  [/â€/g, "”"],
]

let cachedGbkReverseMap: Map<number, [number, number]> | null = null

function getGbkReverseMap(): Map<number, [number, number]> {
  if (cachedGbkReverseMap) return cachedGbkReverseMap
  const rev = new Map<number, [number, number]>()
  try {
    const dec = new TextDecoder("gbk")
    for (let b1 = 0x81; b1 <= 0xfe; b1 += 1) {
      for (let b2 = 0x40; b2 <= 0xfe; b2 += 1) {
        if (b2 === 0x7f) continue
        const s = dec.decode(new Uint8Array([b1, b2]))
        if (s.length === 1) {
          const cp = s.codePointAt(0)
          if (cp !== undefined && !rev.has(cp)) {
            rev.set(cp, [b1, b2])
          }
        }
      }
    }
  } catch (err) {
    // 非 ICU 运行时优雅退化为空表
    logger.warn("format-normalizer", "GBK TextDecoder unavailable, degrading reverse map to empty", { error: toErrorMessage(err) })
  }
  cachedGbkReverseMap = rev
  return rev
}

function containsUtf8AsGbkRun(text: string): boolean {
  const rev = getGbkReverseMap()
  if (rev.size === 0) return false
  const runs = text.match(/[\u4e00-\u9fff\u3400-\u4dbf\ue000-\uf8ff]{3,}/g)
  if (!runs) return false
  for (const run of runs) {
    if (extractUtf8FromGbkSubruns(run) !== run) return true
  }
  return false
}

/**
 * ftfy 风格乱码坏度评分（越低越干净；正常简繁中文/ASCII/法语变音符 = 0）。
 */
export function textBadnessScore(text: string): number {
  if (!text) return 0
  let score = 0
  const pairMatches = text.match(MOJIBAKE_PAIR_RE)
  if (pairMatches) {
    score += pairMatches.length * 40
  }
  const hasCjk = /[\u4e00-\u9fff]/.test(text)
  let latinExtendedBurst = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp === 0xfffd) {
      score += 1000
    } else if (
      (cp >= 0x00 && cp <= 0x08) ||
      cp === 0x0b ||
      cp === 0x0c ||
      (cp >= 0x0e && cp <= 0x1f) ||
      (cp >= 0x7f && cp <= 0x9f)
    ) {
      score += 200
    } else if (cp >= 0xe000 && cp <= 0xf8ff) {
      score += 150
    } else if (cp >= 0x00c0 && cp <= 0x00ff) {
      latinExtendedBurst += 1
      if (hasCjk || latinExtendedBurst >= 2) score += 25
    } else {
      latinExtendedBurst = 0
    }
  }
  if (containsUtf8AsGbkRun(text)) {
    score += 60
  }
  return score
}

function encodeWin1252Bytes(segment: string): Uint8Array | null {
  const bytes: number[] = []
  for (const ch of segment) {
    const cp = ch.codePointAt(0)!
    if (cp <= 0xff) {
      bytes.push(cp)
    } else if (WIN1252_REVERSE_BYTE[cp] !== undefined) {
      bytes.push(WIN1252_REVERSE_BYTE[cp])
    } else {
      return null
    }
  }
  return new Uint8Array(bytes)
}

function tryDecodeUtf8FromLatin1(segment: string): string | null {
  const bytes = encodeWin1252Bytes(segment)
  if (!bytes) return null
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch (err) {
    logger.warn("format-normalizer", "UTF-8 decode from latin1 bytes failed", { error: toErrorMessage(err) })
    return null
  }
}

function tryDecodeGbkFromLatin1(segment: string): string | null {
  const bytes = encodeWin1252Bytes(segment)
  if (!bytes || bytes.length < 2) return null
  try {
    const decoded = new TextDecoder("gbk", { fatal: true }).decode(bytes)
    return /[\u4e00-\u9fff]/.test(decoded) ? decoded : null
  } catch (err) {
    logger.warn("format-normalizer", "GBK decode from latin1 bytes failed", { error: toErrorMessage(err) })
    return null
  }
}

function isValidDecodedUtf8FromGbk(decoded: string): boolean {
  if (!decoded) return false
  for (const ch of decoded) {
    const cp = ch.codePointAt(0) ?? 0
    const isCjk = cp >= 0x4e00 && cp <= 0x9fff
    const isCjkPunct = (cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xff01 && cp <= 0xff5e)
    const isPrintableAscii = cp >= 0x20 && cp <= 0x7e
    if (!isCjk && !isCjkPunct && !isPrintableAscii) return false
  }
  return /[\u4e00-\u9fff]/.test(decoded)
}

function extendValidUtf8GbkRun(
  chars: string[],
  startEnd: number,
  initialDecoded: string,
  initialBytes: number[],
  rev: Map<number, [number, number]>,
  utf8Dec: TextDecoder,
): { end: number; decoded: string } {
  let bestEnd = startEnd
  let bestDecoded = initialDecoded
  let probe = startEnd
  const extBytes = [...initialBytes]
  while (probe < chars.length) {
    const nextPair = rev.get(chars[probe]!.codePointAt(0) ?? -1)
    if (!nextPair) break
    extBytes.push(nextPair[0], nextPair[1])
    probe += 1
    if (extBytes.length % 3 !== 0) continue
    const extDecoded = utf8Dec.decode(new Uint8Array(extBytes))
    if (!isValidDecodedUtf8FromGbk(extDecoded)) break
    bestEnd = probe
    bestDecoded = extDecoded
  }
  return { end: bestEnd, decoded: bestDecoded }
}

function tryDecodeGbkUtf8RunAt(
  chars: string[],
  idx: number,
  rev: Map<number, [number, number]>,
  utf8Dec: TextDecoder,
): { end: number; decoded: string } | null {
  if (idx + 2 >= chars.length) return null
  const firstPair = rev.get(chars[idx]!.codePointAt(0) ?? -1)
  if (!firstPair || firstPair[0] < 0xe4 || firstPair[0] > 0xe9) return null
  const bytes: number[] = []
  let end = idx
  while (end < chars.length) {
    const pair = rev.get(chars[end]!.codePointAt(0) ?? -1)
    if (!pair) break
    bytes.push(pair[0], pair[1])
    end += 1
    if (bytes.length % 3 !== 0) continue
    const decoded = utf8Dec.decode(new Uint8Array(bytes))
    if (end - idx >= 3 && isValidDecodedUtf8FromGbk(decoded)) {
      return extendValidUtf8GbkRun(chars, end, decoded, bytes, rev, utf8Dec)
    }
  }
  return null
}

function extractUtf8FromGbkSubruns(segment: string): string {
  const rev = getGbkReverseMap()
  if (rev.size === 0 || segment.length < 3) return segment
  const chars = Array.from(segment)
  // 使用 fatal: false 避免正常中文字符探测循环内用异常做控制流；非法 UTF-8 必产生 U+FFFD，会被 isValidDecodedUtf8FromGbk 拒绝
  const utf8Dec = new TextDecoder("utf-8", { fatal: false })
  let out = ""
  let idx = 0

  while (idx < chars.length) {
    const match = tryDecodeGbkUtf8RunAt(chars, idx, rev, utf8Dec)
    if (match) {
      out += match.decoded
      idx = match.end
    } else {
      out += chars[idx]
      idx += 1
    }
  }
  return out
}

function tryDecodeUtf8FromGbk(segment: string): string | null {
  const fixed = extractUtf8FromGbkSubruns(segment)
  return fixed !== segment ? fixed : null
}

function applyLegacyMojibakeFallbacks(segment: string): string {
  let out = segment
  for (const [pattern, replacement] of LEGACY_MOJIBAKE_FALLBACKS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

function repairMojibakeSegment(segment: string): string {
  let current = segment
  let currentScore = textBadnessScore(current)
  if (currentScore === 0) return current

  for (let pass = 0; pass < 2; pass += 1) {
    const candidates = [
      tryDecodeUtf8FromLatin1(current),
      tryDecodeUtf8FromGbk(current),
      tryDecodeGbkFromLatin1(current),
      applyLegacyMojibakeFallbacks(current),
    ]
    let best = current
    let bestScore = currentScore
    for (const candidate of candidates) {
      if (!candidate || candidate === current) continue
      const score = textBadnessScore(candidate)
      if (score < bestScore) {
        best = candidate
        bestScore = score
      }
    }
    if (bestScore >= currentScore) break
    current = best
    currentScore = bestScore
    if (currentScore === 0) break
  }
  return current
}

export interface MojibakeRepairResult {
  text: string
  changed: boolean
  beforeScore: number
  afterScore: number
  repairCount: number
}

/**
 * ftfy 风格乱码修复: 按非 ASCII/空白片段探测 UTF-8/Latin1/GBK 错位编码，
 * 严格要求坏度分数下降 (`afterScore < beforeScore`) 才应用替换，正常文本零误伤。
 */
export function normalizeMojibakeWithScore(text: string): MojibakeRepairResult {
  if (!text) {
    return { text, changed: false, beforeScore: 0, afterScore: 0, repairCount: 0 }
  }
  const beforeScore = textBadnessScore(text)
  if (beforeScore === 0) {
    return { text, changed: false, beforeScore: 0, afterScore: 0, repairCount: 0 }
  }
  let repairCount = 0
  const repaired = text.replace(/[^\x00-\x7F]+/g, (segment) => {
    const fixed = repairMojibakeSegment(segment)
    if (fixed !== segment && textBadnessScore(fixed) < textBadnessScore(segment)) {
      repairCount += 1
      return fixed
    }
    return segment
  })
  const afterScore = textBadnessScore(repaired)
  if (afterScore >= beforeScore) {
    return { text, changed: false, beforeScore, afterScore: beforeScore, repairCount: 0 }
  }
  return {
    text: repaired,
    changed: repaired !== text,
    beforeScore,
    afterScore,
    repairCount,
  }
}

// ============================================================================
// MOD-14: 语法隔离屏蔽（URL / Email / 小数版本号 / 时间 / 代码 / 路径）
// ============================================================================

const TECHNICAL_SPAN_RE =
  /```[\s\S]*?```|`[^`\n]+`|https?:\/\/[^\s<>()'"\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]+|www\.[^\s<>()'"\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{1,}|(?:[A-Za-z]:\\|\.{1,2}[\\/]|~\/)(?:[A-Za-z0-9_.-]+[\\/])*[A-Za-z0-9_.-]+|(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+|\bv?\d+(?:\.\d+)+(?:-[A-Za-z0-9.-]+)?\b|\b\d{1,3}(?:,\d{3})+\b|\b(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\b/g

function trimTrailingSentencePunct(token: string): { core: string; trailing: string } {
  let end = token.length
  while (end > 0 && /[.,;:!?)]/.test(token[end - 1]!)) {
    const ch = token[end - 1]!
    if (ch === ")" && (token.slice(0, end).match(/\(/g)?.length ?? 0) === (token.slice(0, end).match(/\)/g)?.length ?? 0)) {
      break
    }
    end -= 1
  }
  return { core: token.slice(0, end), trailing: token.slice(end) }
}

function maskTechnicalSpans(text: string): { masked: string; restore: (input: string) => string } {
  const spans: string[] = []
  let sentinelBase = 0xf000
  while (text.includes(String.fromCharCode(sentinelBase))) {
    sentinelBase += 0x100
  }
  const openChar = String.fromCharCode(sentinelBase)
  const closeChar = String.fromCharCode(sentinelBase + 1)

  const masked = text.replace(TECHNICAL_SPAN_RE, (rawMatch) => {
    const isQuotedCode = rawMatch.startsWith("`")
    const { core, trailing } = isQuotedCode ? { core: rawMatch, trailing: "" } : trimTrailingSentencePunct(rawMatch)
    if (!core) return rawMatch
    const idx = spans.length
    spans.push(core)
    return `${openChar}${idx}${closeChar}${trailing}`
  })

  const restoreRe = new RegExp(`${escapeRegExp(openChar)}(\\d+)${escapeRegExp(closeChar)}`, "g")
  const restore = (input: string): string => input.replace(restoreRe, (_, idxStr: string) => spans[Number(idxStr)] ?? "")
  return { masked, restore }
}

// ============================================================================
// 替换执行与格式规范化
// ============================================================================

export interface FormatNormalizeOptions {
  /** 启用口语化替换 (默认 false — 保留口癖约束, 不强制改写对话) */
  enableColloquial?: boolean
  /** 启用删除清单 (默认 true — AI 套话直接删除) */
  enableDeleteOnSight?: boolean
  /** 最大替换次数 (防无限/过度改写, 默认 200) */
  maxReplacements?: number
  /** 启用 pangu 中英文自动空格 (默认 false — 保向后兼容, 可选的排版增强) */
  enablePangu?: boolean
  /** 自定义替换索引 (默认 ALL_REPLACEMENTS) */
  replacements?: readonly ReplacementEntry[]
  /** 全角化 — 半角逗号/句号/冒号/分号/括号 → 全角（URL/小数/版本号/时间/代码/路径隔离） */
  enableFullwidth?: boolean
  /** mojibake 修复 (默认 true — 仅当 badness strictly improves 时替换) */
  enableMojibakeFix?: boolean
  /** 是否将阿拉伯年份/月日转为中文（未传时：现代/科幻/都市等题材默认 false，古典/未指定默认 true） */
  convertDatesToChinese?: boolean
  /** 作品题材（用于控制日期转中文等题材敏感策略） */
  genre?: string
  /** 是否对引号内对话也施加感叹号上限（默认 false，仅限引号外纯叙述感叹号） */
  capDialogueExclamations?: boolean
}

export interface FormatNormalizeResult {
  text: string
  replacementCount: number
  deleteCount: number
  exclamationReduced: number
  repeatedPunctFixed: number
  panguSpaced: number
  numberNormalized: number
  changed: boolean
  mojibakeRepaired?: number
}

function applyReplacements(
  text: string,
  index: Map<string, ReplacementEntry>,
  options: Pick<FormatNormalizeOptions, "enableColloquial" | "maxReplacements">,
): { text: string; count: number; deleteCount: number } {
  let out = text
  let count = 0
  let deleteCount = 0
  const max = options.maxReplacements ?? 200
  const enableColloquial = options.enableColloquial ?? false

  for (const entry of index.values()) {
    if (count >= max) break
    const from = entry.from
    const isColloquial = COLLOQUIAL_FROM.has(from)
    if (isColloquial && !enableColloquial) continue

    if (entry.deleteInstead) {
      const after = out.split(from).join("")
      const occurrences = (out.match(new RegExp(escapeRegExp(from), "g")) ?? []).length
      if (occurrences > 0) {
        deleteCount += occurrences
        count += occurrences
        out = after
      }
      continue
    }

    const replacement = entry.to[0] ?? ""
    if (!replacement || !out.includes(from)) continue
    const parts = out.split(from)
    const occurrences = parts.length - 1
    const after = parts.join(replacement)
    if (after !== out) {
      count += occurrences
      out = after
    }
  }
  return { text: out, count, deleteCount }
}

const COLLOQUIAL_FROM = new Set(
  ALL_REPLACEMENTS.slice(
    ALL_REPLACEMENTS.findIndex((e) => e.from === "非常"),
  ).map((e) => e.from),
)

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

const MODERN_DATE_PRESERVING_GENRES = new Set([
  "都市",
  "科幻",
  "现代",
  "职场商战",
  "女频现言",
  "异能末世",
  "轻小说二次元",
  "悬疑",
])

/**
 * 基于开闭栈的引号规范化（防中文多段连续对话前段仅左引号触发全章内外反转）。
 * 显式开引号（“/「、‘/『）始终产出开引号并入栈；显式闭引号（”/」、’/』）有栈配对时闭合，
 * 孤立闭引号（栈空）视为开引号容错；换行处不强行翻转后续显式开引号。
 */
function normalizeQuotes(text: string): string {
  let out = ""
  const doubleStack: boolean[] = []
  const singleStack: boolean[] = []
  for (const ch of text) {
    if (ch === "\u201C" || ch === "「") {
      out += "「"
      doubleStack.push(true)
    } else if (ch === "\u201D" || ch === "」") {
      if (doubleStack.length > 0) {
        doubleStack.pop()
        out += "」"
      } else {
        // 孤立闭引号容错：栈空时视为开引号，避免连续两个闭引号全部输出右引号
        doubleStack.push(true)
        out += "「"
      }
    } else if (ch === "\u2018" || ch === "『") {
      out += "『"
      singleStack.push(true)
    } else if (ch === "\u2019" || ch === "』") {
      if (singleStack.length > 0) {
        singleStack.pop()
        out += "』"
      } else {
        singleStack.push(true)
        out += "『"
      }
    } else {
      out += ch
    }
  }
  return out
}

/** 半角问号/感叹号转全角：保留 '?!' -> '？！' 与 '!?' -> '！？'，折叠纯重复 '!!!' -> '！' / '???' -> '？' */
function normalizeHalfExclamationQuestion(match: string): string {
  const hasQ = match.includes("?")
  const hasB = match.includes("!")
  if (hasQ && hasB) {
    return match.indexOf("?") < match.indexOf("!") ? "？！" : "！？"
  }
  return hasQ ? "？" : "！"
}

/** 感叹号上限裁剪：默认仅裁剪引号外纯叙述感叹号，不砍引号内角色对话感叹号 */
function capExclamationsByScope(
  body: string,
  capDialogue: boolean,
): { text: string; reduced: number } {
  let remaining = MAX_EXCLAMATION_PER_CHAPTER
  let reduced = 0
  let quoteDepth = 0
  let out = ""

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!
    if (ch === "「" || ch === "『" || ch === "\u201C") {
      quoteDepth += 1
      out += ch
      continue
    }
    if (ch === "」" || ch === "』" || ch === "\u201D") {
      if (quoteDepth > 0) quoteDepth -= 1
      out += ch
      continue
    }
    if (ch === "\n") {
      // 多段对话若前段未闭合，换行后仅当下一段不以开引号起始才维持在对话外；安全重置避免全章漏判
      const nextNonWs = body.slice(i + 1).match(/[^\s]/)?.[0]
      if (nextNonWs && nextNonWs !== "「" && nextNonWs !== "『" && nextNonWs !== "\u201C") {
        quoteDepth = 0
      }
      out += ch
      continue
    }
    if (ch === "！") {
      const inDialogue = quoteDepth > 0
      if (inDialogue && !capDialogue) {
        out += ch
        continue
      }
      if (remaining > 0) {
        remaining -= 1
        out += ch
      } else {
        reduced += 1
        out += "。"
      }
      continue
    }
    out += ch
  }
  return { text: out, reduced }
}

function applyDeleteOnSight(text: string): { text: string; count: number } {
  let out = text
  let count = 0
  for (const phrase of DELETE_ON_SIGHT) {
    if (!out.includes(phrase)) continue
    const parts = out.split(phrase)
    const occurrences = parts.length - 1
    out = parts.join("")
    count += occurrences
  }
  return { text: out, count }
}

function normalizePunctuationAndNumbers(
  rawText: string,
  options: FormatNormalizeOptions,
): {
  text: string
  repeatedPunctFixed: number
  numberNormalized: number
  exclamationReduced: number
  mojibakeRepaired: number
} {
  const { masked, restore } = maskTechnicalSpans(rawText)
  let body = masked

  const beforeRepeated = body
  body = body.replace(REPEATED_PUNCT_RE, (m) => m[0])
  const repeatedPunctFixed = countDiff(beforeRepeated, body)

  body = normalizeQuotes(body)
  body = body.replace(ELLIPSIS_RE, "……")
  body = body.replace(DASH_RE, "——")
  body = body.replace(HALF_PUNCT_RE, normalizeHalfExclamationQuestion)

  if (options.enableFullwidth) {
    body = body
      .replace(/,/g, "，")
      .replace(/\./g, "。")
      .replace(/:/g, "：")
      .replace(/;/g, "；")
      .replace(/\(/g, "（")
      .replace(/\)/g, "）")
  }

  let mojibakeRepaired = 0
  if (options.enableMojibakeFix !== false) {
    const fixed = normalizeMojibakeWithScore(body)
    body = fixed.text
    mojibakeRepaired = fixed.repairCount
  }

  let yearCount = 0
  let monthDayCount = 0
  const genreKey = options.genre?.trim()
  const shouldConvertDates =
    options.convertDatesToChinese !== undefined
      ? options.convertDatesToChinese
      : !(genreKey !== undefined && MODERN_DATE_PRESERVING_GENRES.has(genreKey))
  if (shouldConvertDates) {
    body = body.replace(YEAR_RE, (_m, y: string) => {
      yearCount++
      return `${formatYearToChinese(Number(y))}`
    })
    body = body.replace(MONTH_DAY_RE, (_m, mo: string, d: string) => {
      monthDayCount++
      return formatMonthDayToChinese(Number(mo), Number(d))
    })
  }
  const numberNormalized = yearCount + monthDayCount

  const capped = capExclamationsByScope(body, options.capDialogueExclamations === true)
  body = capped.text
  const exclamationReduced = capped.reduced

  return {
    text: restore(body),
    repeatedPunctFixed,
    numberNormalized,
    exclamationReduced,
    mojibakeRepaired,
  }
}

/**
 * 格式规范化 + 替换执行 (零 LLM)。
 * 顺序: 删除套话 → 替换字典 → 乱码修复 → 语法隔离标点/全角/数字/感叹号 → pangu。
 */
export function formatNormalize(rawText: string, options: FormatNormalizeOptions = {}): FormatNormalizeResult {
  if (!rawText) {
    return { text: rawText, replacementCount: 0, deleteCount: 0, exclamationReduced: 0, repeatedPunctFixed: 0, panguSpaced: 0, numberNormalized: 0, changed: false }
  }

  let text = rawText
  let deleteCount = 0
  let panguSpaced = 0

  if (options.enableDeleteOnSight !== false) {
    const del = applyDeleteOnSight(text)
    text = del.text
    deleteCount = del.count
  }

  const index = options.replacements
    ? buildReplacementIndex(options.replacements)
    : buildReplacementIndex()
  const effectiveEntries = options.enableDeleteOnSight === false
    ? [...index.values()].filter((e) => !e.deleteInstead)
    : [...index.values()]
  const effectiveIndex = new Map(effectiveEntries.map((e) => [e.from, e]))
  const rep = applyReplacements(text, effectiveIndex, options)
  text = rep.text

  const punct = normalizePunctuationAndNumbers(text, options)
  text = punct.text

  if (options.enablePangu) {
    const before = text
    text = spaceCjkLatin(text)
    if (text.length > before.length) {
      panguSpaced = Math.max(0, text.split(" ").length - before.split(" ").length)
    }
  }

  const replacementCount = rep.count
  const changed =
    replacementCount > 0 ||
    deleteCount > 0 ||
    punct.exclamationReduced > 0 ||
    punct.repeatedPunctFixed > 0 ||
    punct.numberNormalized > 0 ||
    panguSpaced > 0 ||
    text !== rawText

  const result: FormatNormalizeResult = {
    text,
    replacementCount,
    deleteCount,
    exclamationReduced: punct.exclamationReduced,
    repeatedPunctFixed: punct.repeatedPunctFixed,
    panguSpaced,
    numberNormalized: punct.numberNormalized,
    changed,
  }
  if (punct.mojibakeRepaired > 0) {
    result.mojibakeRepaired = punct.mojibakeRepaired
  }
  return result
}

function countDiff(before: string, after: string): number {
  if (before.length === after.length) return 0
  return Math.abs(before.length - after.length)
}

export const REPLACEMENT_WHITELIST: Readonly<Record<string, string[]>> = {
  "但是": ["然而"],
  "可是": ["然而"],
  "不过": ["然而"],
  "于是": ["因此"],
  "所以": ["因此"],
  "显然": ["毫无疑问"],
  "其实": ["事实上"],
  "简单来说": ["换言之"],
  "忍不住": ["不由自主", "情不自禁"],
}
