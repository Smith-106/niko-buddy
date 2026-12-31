// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * chapter-body-stats.ts — 全仓统一离线章节量化契约（Issue #220-4）。
 *
 * 100% 零 LLM、零 I/O、零副作用纯函数，作为全仓计算章节字数、纯汉字数、
 * 对白占比、平均句长与段落长度 P95 的单一权威真源，消除多套口径打架。
 */

export interface AuthoritativeBodyStats {
  /** 纯汉字数（含 CJK 统一表意文字基本区与扩展区，按 Unicode 码点计数）。 */
  pureHanziCount: number
  /** 去空白有效字符数（按 Unicode 码点计数，与 mechanical-gate 非空白口径逐码点等价）。 */
  totalCharCount: number
  /** 原始字符数（传入 `options.rawText` 时为原文 UTF-16 长度，否则等于 `bodyCharCount`）。 */
  rawCharCount: number
  /** 剥离 frontmatter/标题后的正文 UTF-16 字符长度。 */
  bodyCharCount: number
  /** 正文行数（空文本为 0，非空文本为换行符数 + 1）。 */
  lineCount: number
  /** 非空段落数。 */
  paragraphCount: number
  /** 有效句子数（去空白非空句）。 */
  sentenceCount: number
  /** 引号内对白非空白字符数。 */
  dialogueCharCount: number
  /** 对白字符占比（0..1，保留 4 位小数；空文本为 0）。 */
  dialogueRatio: number
  /** 平均句长（按去空白有效字符数计算，保留 2 位小数；无句为 0）。 */
  meanSentenceLength: number
  /** 段落长度 P95（按段落去空白有效字符数线性插值计算，保留 2 位小数；无段为 0）。 */
  paragraphLengthP95: number
}

export interface ComputeBodyStatsOptions {
  /** 原始完整文本（含可选 YAML frontmatter / H1 标题），用于区分 `rawCharCount` 与 `bodyCharCount`。 */
  rawText?: string
}

const DIALOGUE_QUOTE_RE = /“[^”]*”|「[^」]*」|『[^』]*』|"[^"\r\n]*"/gu
const SENTENCE_SPLIT_RE = /[。！？!?…\r\n]+/u
const PARAGRAPH_SPLIT_RE = /\r?\n+/u

function isWhitespaceCodeUnit(c: number): boolean {
  return (
    c === 32
    || (c >= 9 && c <= 13)
    || c === 0x00a0
    || c === 0x1680
    || c === 0x3000
    || c === 0xfeff
    || (c >= 0x2000 && c <= 0x200a)
    || c === 0x2028
    || c === 0x2029
    || c === 0x202f
    || c === 0x205f
  )
}

function isHighSurrogateCode(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogateCode(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function isHanziCodePoint(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff)
    || (cp >= 0x3400 && cp <= 0x4dbf)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0x20000 && cp <= 0x2ebef)
    || (cp >= 0x30000 && cp <= 0x323af)
  )
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals
  return Math.round(value * factor) / factor
}

/** 零分配统计非空白 Unicode 码点数（全仓唯一去空白有效字符口径）。 */
export function countAuthoritativeNonWhitespaceChars(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i)
    if (isWhitespaceCodeUnit(c)) continue
    if (isHighSurrogateCode(c) && i + 1 < text.length && isLowSurrogateCode(text.charCodeAt(i + 1))) {
      i += 1
    }
    count += 1
  }
  return count
}

/** 统计纯汉字数（Unicode 码点安全，覆盖基本区与 CJK 扩展区，不含标点/数字/拉丁字母）。 */
function countPureHanziChars(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    const cp = text.codePointAt(i)
    if (cp === undefined) break
    if (cp > 0xffff) i += 1
    if (isHanziCodePoint(cp)) count += 1
  }
  return count
}

function countLineCount(text: string): number {
  if (text.length === 0) return 0
  let lines = 1
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1
  }
  return lines
}

function countDialogueNonWhitespaceChars(text: string): number {
  if (!text) return 0
  DIALOGUE_QUOTE_RE.lastIndex = 0
  let chars = 0
  let match: RegExpExecArray | null
  while ((match = DIALOGUE_QUOTE_RE.exec(text)) !== null) {
    const inner = match[0].slice(1, -1)
    chars += countAuthoritativeNonWhitespaceChars(inner)
  }
  return chars
}

function computePercentileLinear(sortedValues: readonly number[], percentile: number): number {
  const n = sortedValues.length
  if (n === 0) return 0
  if (n === 1) return sortedValues[0]!
  const pos = percentile * (n - 1)
  const lower = Math.floor(pos)
  const upper = Math.ceil(pos)
  if (lower === upper) return sortedValues[lower]!
  const weight = pos - lower
  return sortedValues[lower]! * (1 - weight) + sortedValues[upper]! * weight
}

/**
 * 全仓唯一权威章节正文量化计算函数（Issue #220-4）。
 *
 * 统一输出纯汉字数、去空白有效字符数、原始字符数、对白占比、平均句长与段落长度 P95。
 */
export function computeAuthoritativeBodyStats(
  text: string,
  options?: ComputeBodyStatsOptions,
): AuthoritativeBodyStats {
  const body = typeof text === "string" ? text : ""
  const rawText = typeof options?.rawText === "string" ? options.rawText : body

  const pureHanziCount = countPureHanziChars(body)
  const totalCharCount = countAuthoritativeNonWhitespaceChars(body)
  const rawCharCount = rawText.length
  const bodyCharCount = body.length
  const lineCount = countLineCount(body)

  const dialogueCharCount = Math.min(totalCharCount, countDialogueNonWhitespaceChars(body))
  const dialogueRatio = totalCharCount > 0 ? roundTo(dialogueCharCount / totalCharCount, 4) : 0

  const sentenceLengths: number[] = []
  for (const part of body.split(SENTENCE_SPLIT_RE)) {
    const cleaned = part.replace(/^[“”「」『』"'\s]+|[“”「」『』"'\s]+$/gu, "")
    const len = countAuthoritativeNonWhitespaceChars(cleaned)
    if (len > 0) sentenceLengths.push(len)
  }
  const sentenceCount = sentenceLengths.length
  const sentenceSum = sentenceLengths.reduce((acc, n) => acc + n, 0)
  const meanSentenceLength = sentenceCount > 0 ? roundTo(sentenceSum / sentenceCount, 2) : 0

  const paragraphLengths: number[] = []
  for (const para of body.split(PARAGRAPH_SPLIT_RE)) {
    const len = countAuthoritativeNonWhitespaceChars(para)
    if (len > 0) paragraphLengths.push(len)
  }
  paragraphLengths.sort((a, b) => a - b)
  const paragraphCount = paragraphLengths.length
  const paragraphLengthP95 = roundTo(computePercentileLinear(paragraphLengths, 0.95), 2)

  return {
    pureHanziCount,
    totalCharCount,
    rawCharCount,
    bodyCharCount,
    lineCount,
    paragraphCount,
    sentenceCount,
    dialogueCharCount,
    dialogueRatio,
    meanSentenceLength,
    paragraphLengthP95,
  }
}
