// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * offline-zh-proofread.ts — 零 LLM 毫秒级离线中文校对引擎（Issue #198.1）。
 *
 * 严格边界：
 *   1. 100% 离线确定性纯函数：零 LLM、零网络、零写盘、零静态导入 `src/lib/novel/canon/**`；
 *   2. 零静态导入 `pinyin-pro`：拼音能力通过可选注入 `pinyinFn` 提供，面板按需动态 `import("pinyin-pro")` 复用既有 `pinyin-vendor` chunk；
 *   3. 严格只读诊断：`autoApplyAllowed: false`，绝不自动改写正文；所有诊断固定为 P2 建议级，不覆盖 Consistency P0。
 */

import {
  ALLOWED_ONOMATOPOEIA_TRIPLE,
  BOUNDARY_SYNTAX_DIFF_CHARS,
  COMMON_IGNORE_BIGRAMS,
  DE_DI_DE_RULES,
  DERIVATIVE_ENTITY_SUFFIX_CHARS,
  GUFENG_FORBIDDEN_WORDS,
  MINGUO_FORBIDDEN_WORDS,
  XIANXIA_FORBIDDEN_WORDS,
  isAllowedFunctionDouble,
  type EraForbiddenWordEntry,
} from "./offline-zh-proofread-helpers"

export type { EraForbiddenWordEntry }

export type ProofreadRuleCategory =
  | "punctuation"
  | "de_di_de"
  | "repeated_char"
  | "era_forbidden"
  | "homophone_canon"
  | "placeholder"

export type ProofreadSeverity = "error" | "warning" | "info"

export type EraPackId = "none" | "gufeng" | "xianxia" | "minguo"

/** 将一段连续汉字拆分为等长无声调拼音数组（每字一项，小写字母）。 */
export type PinyinResolver = (text: string) => string[]

export interface ProofreadGatePolicy {
  readonly priority: "P2"
  readonly overridesConsistencyP0: false
  readonly autoApplyAllowed: false
}

export interface ProofreadIssue {
  readonly id: string
  readonly category: ProofreadRuleCategory
  readonly severity: ProofreadSeverity
  readonly start: number
  readonly end: number
  readonly line: number
  readonly column: number
  readonly matchedText: string
  readonly suggestion?: string
  readonly message: string
  readonly excerpt: string
  readonly ruleCode: string
  readonly replaceable: boolean
}

export interface PlaceholderJumpEntry {
  readonly id: string
  readonly marker: string
  readonly note: string
  readonly start: number
  readonly end: number
  readonly line: number
  readonly column: number
  readonly excerpt: string
}

export interface EraForbiddenWordPackMeta {
  readonly id: EraPackId
  readonly labelKey: string
  readonly defaultLabel: string
  readonly description: string
  readonly words: readonly EraForbiddenWordEntry[]
}

export interface HomophoneCanonOptions {
  readonly canonNames: readonly string[]
  readonly pinyinFn?: PinyinResolver
  /** 跳过已知的合法高频通用词，避免短专名误报。 */
  readonly extraIgnoreWords?: readonly string[]
}

export interface OfflineZhProofreadOptions {
  readonly eraPack?: EraPackId | readonly EraPackId[]
  readonly customForbiddenWords?: readonly string[]
  readonly canonNames?: readonly string[]
  readonly pinyinFn?: PinyinResolver
  readonly enableRules?: Readonly<Partial<Record<ProofreadRuleCategory, boolean>>>
}

export interface OfflineZhProofreadReport {
  readonly issues: readonly ProofreadIssue[]
  readonly placeholders: readonly PlaceholderJumpEntry[]
  readonly hasBlockingPlaceholders: boolean
  readonly countsByCategory: Readonly<Record<ProofreadRuleCategory, number>>
  readonly totalIssues: number
  readonly charCount: number
  readonly durationMs: number
  readonly gatePolicy: ProofreadGatePolicy
}

const PROOFREAD_GATE_POLICY: ProofreadGatePolicy = {
  priority: "P2",
  overridesConsistencyP0: false,
  autoApplyAllowed: false,
}

export const ERA_FORBIDDEN_WORD_PACKS: readonly EraForbiddenWordPackMeta[] = [
  {
    id: "none",
    labelKey: "editor.proofread.eraPack.none",
    defaultLabel: "不启用时代禁词",
    description: "现代都市、科幻等不限制现代词汇的题材",
    words: [],
  },
  {
    id: "gufeng",
    labelKey: "editor.proofread.eraPack.gufeng",
    defaultLabel: "古风 / 古代",
    description: "拦截现代电器、公制单位、生物术语与当代网语",
    words: GUFENG_FORBIDDEN_WORDS,
  },
  {
    id: "xianxia",
    labelKey: "editor.proofread.eraPack.xianxia",
    defaultLabel: "仙侠 / 玄幻",
    description: "拦截现代日常科技词与网语，保留体系/维度等常用设定词",
    words: XIANXIA_FORBIDDEN_WORDS,
  },
  {
    id: "minguo",
    labelKey: "editor.proofread.eraPack.minguo",
    defaultLabel: "民国 / 近代",
    description: "放行电话、咖啡、汽车等近代词，拦截当代互联网与电子词",
    words: MINGUO_FORBIDDEN_WORDS,
  },
] as const

const ERA_PACK_BY_ID: ReadonlyMap<EraPackId, EraForbiddenWordPackMeta> = new Map(
  ERA_FORBIDDEN_WORD_PACKS.map((pack) => [pack.id, pack]),
)

interface LineIndex {
  readonly starts: number[]
}

function buildLineIndex(text: string): LineIndex {
  const starts = [0]
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return { starts }
}

function resolveLineColumn(index: LineIndex, offset: number): { line: number; column: number } {
  const { starts } = index
  let lo = 0
  let hi = starts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (starts[mid]! <= offset) lo = mid + 1
    else hi = mid - 1
  }
  const lineIdx = Math.max(0, hi)
  return { line: lineIdx + 1, column: offset - starts[lineIdx]! + 1 }
}

function buildExcerpt(text: string, start: number, end: number, radius = 14): string {
  const from = Math.max(0, start - radius)
  const to = Math.min(text.length, end + radius)
  const prefix = from > 0 ? "…" : ""
  const suffix = to < text.length ? "…" : ""
  return `${prefix}${text.slice(from, to).replace(/\r?\n/g, "⏎")}${suffix}`
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// ──────────────────────────────────────────────────────────────────
// 规则 1：标点配对检测
// ──────────────────────────────────────────────────────────────────

const OPEN_TO_CLOSE: Readonly<Record<string, string>> = {
  "“": "”",
  "‘": "’",
  "「": "」",
  "『": "』",
  "（": "）",
  "《": "》",
  "【": "】",
  "(": ")",
}

const CLOSE_TO_OPEN: Readonly<Record<string, string>> = {
  "”": "“",
  "’": "‘",
  "」": "「",
  "』": "『",
  "）": "（",
  "》": "《",
  "】": "【",
  ")": "(",
}

const NON_NESTABLE_OPENS = new Set(["“", "‘", "《", "【"])

interface OpenMark {
  readonly open: string
  readonly close: string
  readonly pos: number
}

function pushUnclosedIssue(
  out: ProofreadIssue[],
  text: string,
  lineIndex: LineIndex,
  mark: OpenMark,
): void {
  const { line, column } = resolveLineColumn(lineIndex, mark.pos)
  out.push({
    id: `punct-unclosed-${mark.pos}`,
    category: "punctuation",
    severity: "warning",
    start: mark.pos,
    end: mark.pos + 1,
    line,
    column,
    matchedText: mark.open,
    message: `未闭合的标点「${mark.open}」（缺少配对的「${mark.close}」）`,
    excerpt: buildExcerpt(text, mark.pos, mark.pos + 1),
    ruleCode: "PUNCT_UNCLOSED",
    replaceable: false,
  })
}

function findMatchingStackIndex(stack: readonly OpenMark[], expectedOpen: string): number {
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    if (stack[i]!.open === expectedOpen) return i
  }
  return -1
}

const CONTINUABLE_PARAGRAPH_QUOTES = new Set(["“", "「"])

function isAtParagraphStart(text: string, pos: number): boolean {
  let j = pos - 1
  while (j >= 0) {
    const ch = text[j]!
    if (ch === "\n") return true
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\u3000") {
      j -= 1
      continue
    }
    return false
  }
  return true
}

function isMultiParagraphQuoteContinuation(text: string, top: OpenMark, pos: number): boolean {
  if (!CONTINUABLE_PARAGRAPH_QUOTES.has(top.open)) return false
  if (!isAtParagraphStart(text, pos)) return false
  return text.indexOf("\n", top.pos) >= 0 && text.indexOf("\n", top.pos) < pos
}

function scanPunctuationPairing(text: string, lineIndex: LineIndex): ProofreadIssue[] {
  const issues: ProofreadIssue[] = []
  const stack: OpenMark[] = []

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    const closeChar = OPEN_TO_CLOSE[ch]
    if (closeChar) {
      const top = stack[stack.length - 1]
      if (top && top.open === ch) {
        // 中文多段连续直接引语（GB/T 15834）：前段段尾不加闭引号、下段段首续开引号，合法放行不误报
        if (isMultiParagraphQuoteContinuation(text, top, i)) {
          stack[stack.length - 1] = { open: ch, close: closeChar, pos: i }
          continue
        }
        if (NON_NESTABLE_OPENS.has(ch)) {
          pushUnclosedIssue(issues, text, lineIndex, stack.pop()!)
        }
      }
      stack.push({ open: ch, close: closeChar, pos: i })
      continue
    }

    const expectedOpen = CLOSE_TO_OPEN[ch]
    if (!expectedOpen) continue

    const matchIdx = findMatchingStackIndex(stack, expectedOpen)
    if (matchIdx < 0) {
      const { line, column } = resolveLineColumn(lineIndex, i)
      issues.push({
        id: `punct-extra-${i}`,
        category: "punctuation",
        severity: "warning",
        start: i,
        end: i + 1,
        line,
        column,
        matchedText: ch,
        message: `多余的闭合标点「${ch}」（缺少前序「${expectedOpen}」）`,
        excerpt: buildExcerpt(text, i, i + 1),
        ruleCode: "PUNCT_UNMATCHED_CLOSE",
        replaceable: false,
      })
      continue
    }

    while (stack.length - 1 > matchIdx) {
      pushUnclosedIssue(issues, text, lineIndex, stack.pop()!)
    }
    stack.pop()
  }

  for (const leftover of stack) {
    pushUnclosedIssue(issues, text, lineIndex, leftover)
  }
  return issues
}

// ──────────────────────────────────────────────────────────────────
// 规则 2：的 / 得 / 地 常见高置信度误用
// ──────────────────────────────────────────────────────────────────

const HUMBLE_XIAODE_FOLLOW_RE = /^(?:明白|清楚|开心|高兴|知道|了解|感激|惶恐|害怕|不敢|遵命|告退|领命)/

function isHumbleXiaodePronoun(text: string, matchIndex: number, matchText: string): boolean {
  if (!matchText.startsWith("小的")) return false
  const prev = matchIndex > 0 ? (text[matchIndex - 1] ?? "") : ""
  const isSubjectBoundary =
    matchIndex === 0 || /[\s，。！？；：、“「『"（(—…]/.test(prev)
  const afterMatch = text.slice(matchIndex + matchText.length, matchIndex + matchText.length + 4)
  if (matchText === "小的很" && HUMBLE_XIAODE_FOLLOW_RE.test(afterMatch)) {
    return true
  }
  return isSubjectBoundary && HUMBLE_XIAODE_FOLLOW_RE.test(text.slice(matchIndex + 2, matchIndex + 6))
}

function scanDeDiDeUsage(text: string, lineIndex: LineIndex): ProofreadIssue[] {
  const issues: ProofreadIssue[] = []
  const seenOffsets = new Set<number>()

  for (const rule of DE_DI_DE_RULES) {
    rule.regex.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = rule.regex.exec(text)) !== null) {
      if (isHumbleXiaodePronoun(text, match.index, match[0])) continue
      const prefix = match[1] ?? ""
      const charPos = match.index + prefix.length
      if (seenOffsets.has(charPos)) continue
      seenOffsets.add(charPos)

      const { line, column } = resolveLineColumn(lineIndex, charPos)
      issues.push({
        id: `dedide-${charPos}`,
        category: "de_di_de",
        severity: "warning",
        start: charPos,
        end: charPos + 1,
        line,
        column,
        matchedText: rule.targetChar,
        suggestion: rule.suggestion,
        message: `「${match[0]}」中「${rule.targetChar}」疑似误用：${rule.reason}`,
        excerpt: buildExcerpt(text, match.index, match.index + match[0].length),
        ruleCode: rule.code,
        replaceable: true,
      })
    }
  }
  return issues
}

// ──────────────────────────────────────────────────────────────────
// 规则 3：高频叠字误敲检测
// ──────────────────────────────────────────────────────────────────

const FUNCTION_DOUBLE_RE =
  /([的地得了着过在是和与将把被从向给让但却而则或以及所之其此这那])(\1)/g

const TRIPLE_CJK_RE = /([\u4e00-\u9fff])\1{2,}/g

function scanRepeatedChars(text: string, lineIndex: LineIndex): ProofreadIssue[] {
  const issues: ProofreadIssue[] = []
  const coveredRanges: Array<[number, number]> = []

  TRIPLE_CJK_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = TRIPLE_CJK_RE.exec(text)) !== null) {
    const ch = match[1]!
    if (ALLOWED_ONOMATOPOEIA_TRIPLE.has(ch)) continue
    const start = match.index
    const end = start + match[0].length
    coveredRanges.push([start, end])
    const { line, column } = resolveLineColumn(lineIndex, start)
    issues.push({
      id: `repeat-triple-${start}`,
      category: "repeated_char",
      severity: "warning",
      start,
      end,
      line,
      column,
      matchedText: match[0],
      suggestion: ch,
      message: `检测到连续重复字「${match[0]}」，疑似连击误敲`,
      excerpt: buildExcerpt(text, start, end),
      ruleCode: "REPEATED_CHAR_TRIPLE",
      replaceable: true,
    })
  }

  FUNCTION_DOUBLE_RE.lastIndex = 0
  while ((match = FUNCTION_DOUBLE_RE.exec(text)) !== null) {
    const ch = match[1]!
    const start = match.index
    const end = start + 2
    if (coveredRanges.some(([s, e]) => start >= s && end <= e)) continue
    if (isAllowedFunctionDouble(text, start, ch)) continue

    const { line, column } = resolveLineColumn(lineIndex, start)
    issues.push({
      id: `repeat-double-${start}`,
      category: "repeated_char",
      severity: "warning",
      start,
      end,
      line,
      column,
      matchedText: match[0],
      suggestion: ch,
      message: `虚词叠字「${match[0]}」疑似误敲，建议精简为「${ch}」`,
      excerpt: buildExcerpt(text, start, end),
      ruleCode: "REPEATED_FUNCTION_CHAR",
      replaceable: true,
    })
  }

  return issues
}

// ──────────────────────────────────────────────────────────────────
// 规则 4：时代违和词包检测
// ──────────────────────────────────────────────────────────────────

const ASCII_WORD_RE = /^[A-Za-z0-9_-]+$/

function resolveEraWordEntries(
  eraPack?: EraPackId | readonly EraPackId[],
  customWords?: readonly string[],
): EraForbiddenWordEntry[] {
  const packIds: EraPackId[] = Array.isArray(eraPack)
    ? eraPack
    : eraPack
      ? [eraPack]
      : []

  const byKey = new Map<string, EraForbiddenWordEntry>()
  for (const id of packIds) {
    const meta = ERA_PACK_BY_ID.get(id)
    if (!meta) continue
    for (const entry of meta.words) {
      byKey.set(entry.term.toLowerCase(), entry)
    }
  }
  for (const raw of customWords ?? []) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (!byKey.has(key)) {
      byKey.set(key, { term: trimmed, reason: "命中自定义时代禁词表" })
    }
  }
  return [...byKey.values()].sort((a, b) => b.term.length - a.term.length)
}

function scanEraForbiddenWords(
  text: string,
  lineIndex: LineIndex,
  eraPack?: EraPackId | readonly EraPackId[],
  customWords?: readonly string[],
): ProofreadIssue[] {
  const entries = resolveEraWordEntries(eraPack, customWords)
  if (entries.length === 0) return []

  const entryMap = new Map<string, EraForbiddenWordEntry>()
  const patternParts: string[] = []
  for (const entry of entries) {
    entryMap.set(entry.term.toLowerCase(), entry)
    const escaped = escapeRegExp(entry.term)
    patternParts.push(ASCII_WORD_RE.test(entry.term) ? `\\b${escaped}\\b` : escaped)
  }

  const regex = new RegExp(patternParts.join("|"), "gi")
  const issues: ProofreadIssue[] = []
  let match: RegExpExecArray | null
  while ((match = regex.exec(text)) !== null) {
    const rawMatched = match[0]
    const meta = entryMap.get(rawMatched.toLowerCase())
    if (!meta) continue

    const start = match.index
    const end = start + rawMatched.length
    const { line, column } = resolveLineColumn(lineIndex, start)
    issues.push({
      id: `era-${start}-${meta.term}`,
      category: "era_forbidden",
      severity: "warning",
      start,
      end,
      line,
      column,
      matchedText: rawMatched,
      suggestion: meta.suggestion,
      message: `时代违和词「${rawMatched}」：${meta.reason}`,
      excerpt: buildExcerpt(text, start, end),
      ruleCode: "ERA_FORBIDDEN_WORD",
      replaceable: Boolean(meta.suggestion),
    })
  }
  return issues
}

// ──────────────────────────────────────────────────────────────────
// 规则 5：[待补] / [TK] / TODO 占位符跳表
// ──────────────────────────────────────────────────────────────────

const PLACEHOLDER_RE =
  /\[(?:待补|待填|待定|待查|TK|TODO|TBD)(?:[:：\s][^\]]{0,80})?\]|【(?:待补|待填|待定|待查|TK|TODO|TBD)(?:[:：\s][^】]{0,80})?】|(?<![A-Za-z0-9_])(?:TODO|TBD)[:：][^\r\n]{0,80}|<<<\s*TK\s*>>>/gi

function extractPlaceholderNote(marker: string): string {
  const inner = marker
    .replace(/^[\[【<<<]\s*/, "")
    .replace(/\s*[\]】>>>]$/, "")
    .replace(/^(?:待补|待填|待定|待查|TK|TODO|TBD)\s*[:：]?\s*/i, "")
    .trim()
  return inner
}

/**
 * 独立扫描正文中全部 `[待补]` / `【待补】` / `[TK]` / `TODO` 占位符并生成有序跳表。
 * 纯只读扫描，用于编辑器跳表定位与导出前阻断提示。
 */
export function scanPlaceholderJumpTable(text: string): PlaceholderJumpEntry[] {
  if (!text) return []
  const lineIndex = buildLineIndex(text)
  const entries: PlaceholderJumpEntry[] = []

  PLACEHOLDER_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = PLACEHOLDER_RE.exec(text)) !== null) {
    const marker = match[0]
    const start = match.index
    const end = start + marker.length
    const { line, column } = resolveLineColumn(lineIndex, start)
    entries.push({
      id: `placeholder-${start}`,
      marker,
      note: extractPlaceholderNote(marker),
      start,
      end,
      line,
      column,
      excerpt: buildExcerpt(text, start, end),
    })
  }

  return entries
}

function placeholdersToIssues(entries: readonly PlaceholderJumpEntry[]): ProofreadIssue[] {
  return entries.map((entry) => ({
    id: entry.id,
    category: "placeholder",
    severity: "error",
    start: entry.start,
    end: entry.end,
    line: entry.line,
    column: entry.column,
    matchedText: entry.marker,
    message: entry.note
      ? `存在未完稿占位符「${entry.marker}」（${entry.note}），建议补全后再导出`
      : `存在未完稿占位符「${entry.marker}」，建议补全后再导出`,
    excerpt: entry.excerpt,
    ruleCode: "PLACEHOLDER_UNRESOLVED",
    replaceable: false,
  }))
}

// ──────────────────────────────────────────────────────────────────
// 规则 6：正典专名同音（pinyin-pro 注入）+ 编辑距离 <= 1 纠错
// ──────────────────────────────────────────────────────────────────

const PURE_CJK_RE = /^[\u4e00-\u9fff]{2,8}$/
const CJK_RUN_RE = /[\u4e00-\u9fff]{2,}/g

interface CanonTypoIndex {
  readonly exactSet: ReadonlySet<string>
  readonly lengths: readonly number[]
  readonly exactRegex: RegExp | null
  readonly byPinyin: ReadonlyMap<string, readonly string[]>
  readonly byDeleteSkeleton: ReadonlyMap<string, readonly string[]>
  readonly ignoreSet: ReadonlySet<string>
}

function normalizeSyllables(raw: readonly string[]): string[] {
  return raw.map((item) => item.toLowerCase().replace(/[^a-z0-9]/g, ""))
}

function addMapList(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key)
  if (!list) {
    map.set(key, [value])
    return
  }
  if (!list.includes(value)) list.push(value)
}

function buildCanonTypoIndex(
  canonNames: readonly string[],
  pinyinFn?: PinyinResolver,
  extraIgnoreWords?: readonly string[],
): CanonTypoIndex | null {
  const uniqueNames: string[] = []
  const exactSet = new Set<string>()
  const lengthSet = new Set<number>()

  for (const raw of canonNames) {
    const name = raw.trim()
    if (!PURE_CJK_RE.test(name) || exactSet.has(name)) continue
    exactSet.add(name)
    uniqueNames.push(name)
    lengthSet.add(name.length)
  }

  if (uniqueNames.length === 0) return null

  const byPinyin = new Map<string, string[]>()
  const byDeleteSkeleton = new Map<string, string[]>()

  for (const name of uniqueNames) {
    if (pinyinFn) {
      const syllables = normalizeSyllables(pinyinFn(name))
      if (syllables.length === name.length && syllables.every(Boolean)) {
        addMapList(byPinyin, `${name.length}:${syllables.join("'")}`, name)
      }
    }
    if (name.length >= 3) {
      for (let i = 0; i < name.length; i += 1) {
        const skeleton = `${name.length}:${name.slice(0, i)}${name.slice(i + 1)}`
        addMapList(byDeleteSkeleton, skeleton, name)
      }
    }
  }

  const sortedByLen = [...uniqueNames].sort((a, b) => b.length - a.length)
  const exactRegex = new RegExp(sortedByLen.map(escapeRegExp).join("|"), "g")
  const ignoreSet = new Set([...COMMON_IGNORE_BIGRAMS, ...(extraIgnoreWords ?? [])])

  return {
    exactSet,
    lengths: [...lengthSet].sort((a, b) => b - a),
    exactRegex,
    byPinyin,
    byDeleteSkeleton,
    ignoreSet,
  }
}

function collectProtectedCanonRanges(text: string, exactRegex: RegExp | null): Array<[number, number]> {
  if (!exactRegex) return []
  const ranges: Array<[number, number]> = []
  exactRegex.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = exactRegex.exec(text)) !== null) {
    ranges.push([match.index, match.index + match[0].length])
  }
  return ranges
}

function overlapsProtected(
  start: number,
  end: number,
  protectedRanges: readonly [number, number][],
): boolean {
  // protectedRanges 按区间起点严格升序且不重叠，使用 O(log N) 二分查找定位首个 pe > start 的区间
  let lo = 0
  let hi = protectedRanges.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (protectedRanges[mid]![1] <= start) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo < protectedRanges.length && protectedRanges[lo]![0] < end
}

function findSingleDiffPosition(a: string, b: string): number {
  let diffPos = -1
  for (let i = 0; i < a.length; i += 1) {
    if (a.charCodeAt(i) !== b.charCodeAt(i)) {
      if (diffPos >= 0) return -1
      diffPos = i
    }
  }
  return diffPos
}

function isLikelyFalsePositiveEditDistanceMatch(
  candidate: string,
  canon: string,
  diffPos: number,
): boolean {
  const candDiffChar = candidate[diffPos] ?? ""
  const canonDiffChar = canon[diffPos] ?? ""
  if ((diffPos === 0 || diffPos === candidate.length - 1) && BOUNDARY_SYNTAX_DIFF_CHARS.has(candDiffChar)) {
    return true
  }
  if (
    candidate.length === 3
    && diffPos === 2
    && DERIVATIVE_ENTITY_SUFFIX_CHARS.has(candDiffChar)
    && DERIVATIVE_ENTITY_SUFFIX_CHARS.has(canonDiffChar)
  ) {
    return true
  }
  return false
}

function findEditDistanceOneCandidate(
  candidate: string,
  index: CanonTypoIndex,
): string | null {
  if (candidate.length < 3) return null
  for (let i = 0; i < candidate.length; i += 1) {
    const skeleton = `${candidate.length}:${candidate.slice(0, i)}${candidate.slice(i + 1)}`
    const matches = index.byDeleteSkeleton.get(skeleton)
    if (!matches) continue
    for (const canon of matches) {
      if (canon === candidate) continue
      const diffPos = findSingleDiffPosition(candidate, canon)
      if (diffPos >= 0 && !isLikelyFalsePositiveEditDistanceMatch(candidate, canon, diffPos)) {
        return canon
      }
    }
  }
  return null
}

function hasSharedChar(a: string, b: string): boolean {
  for (let i = 0; i < a.length; i += 1) {
    if (a.charCodeAt(i) === b.charCodeAt(i)) return true
  }
  return false
}

function matchCanonTypoCandidate(
  candidate: string,
  len: number,
  index: CanonTypoIndex,
  syllables: readonly string[] | null,
  startIdx: number,
): { canon: string; mode: "homophone" | "edit_distance" } | null {
  if (syllables) {
    const pyKey = `${len}:${syllables.slice(startIdx, startIdx + len).join("'")}`
    const pyHits = index.byPinyin.get(pyKey)
    // 对 2 字专名要求至少共享 1 个相同汉字（单字同音错写），防止「陈实↔辰时/白羽↔百余」等日常词全异偶合误杀
    const hit = pyHits && pyHits.length > 0
      ? (len === 2 ? pyHits.find((canon) => hasSharedChar(candidate, canon)) : pyHits[0])
      : undefined
    if (hit) return { canon: hit, mode: "homophone" }
  }
  const editHit = findEditDistanceOneCandidate(candidate, index)
  return editHit ? { canon: editHit, mode: "edit_distance" } : null
}

function createCanonTypoIssue(
  candidate: string,
  matchedCanon: string,
  mode: "homophone" | "edit_distance",
  start: number,
  end: number,
  text: string,
  lineIndex: LineIndex,
): ProofreadIssue {
  const { line, column } = resolveLineColumn(lineIndex, start)
  const reasonText =
    mode === "homophone"
      ? `疑似正典专名「${matchedCanon}」的同音误写`
      : `疑似正典专名「${matchedCanon}」的单字误写（编辑距离 1）`

  return {
    id: `canon-${mode}-${start}-${matchedCanon}`,
    category: "homophone_canon",
    severity: "warning",
    start,
    end,
    line,
    column,
    matchedText: candidate,
    suggestion: matchedCanon,
    message: `「${candidate}」${reasonText}`,
    excerpt: buildExcerpt(text, start, end),
    ruleCode: mode === "homophone" ? "CANON_HOMOPHONE_TYPO" : "CANON_EDIT_DISTANCE_TYPO",
    replaceable: true,
  }
}

function scanRunForCanonTypos(
  run: string,
  runOffset: number,
  text: string,
  lineIndex: LineIndex,
  index: CanonTypoIndex,
  protectedRanges: readonly [number, number][],
  pinyinFn?: PinyinResolver,
): ProofreadIssue[] {
  const issues: ProofreadIssue[] = []
  const rawSyllables = pinyinFn ? normalizeSyllables(pinyinFn(run)) : null
  const syllables = rawSyllables && rawSyllables.length === run.length ? rawSyllables : null
  const claimedRanges: Array<[number, number]> = []

  for (const len of index.lengths) {
    if (run.length < len) continue
    for (let i = 0; i <= run.length - len; i += 1) {
      const start = runOffset + i
      const end = start + len
      if (overlapsProtected(start, end, protectedRanges)) continue
      if (claimedRanges.some(([cs, ce]) => start < ce && end > cs)) continue

      const candidate = run.slice(i, i + len)
      if (index.exactSet.has(candidate) || index.ignoreSet.has(candidate)) continue

      const matched = matchCanonTypoCandidate(candidate, len, index, syllables, i)
      if (!matched) continue

      claimedRanges.push([start, end])
      issues.push(
        createCanonTypoIssue(candidate, matched.canon, matched.mode, start, end, text, lineIndex),
      )
    }
  }
  return issues
}

/**
 * 扫描正文中疑似误写的正典专名（同音匹配需注入 `pinyinFn`，3 字及以上同步覆盖编辑距离 <= 1）。
 * 严格只读，零静态引入 `src/lib/novel/canon/**` 与 `pinyin-pro`。
 */
export function detectHomophoneCanonTypos(
  text: string,
  options: HomophoneCanonOptions,
): ProofreadIssue[] {
  if (!text || options.canonNames.length === 0) return []
  const index = buildCanonTypoIndex(
    options.canonNames,
    options.pinyinFn,
    options.extraIgnoreWords,
  )
  if (!index) return []

  const lineIndex = buildLineIndex(text)
  const protectedRanges = collectProtectedCanonRanges(text, index.exactRegex)
  const issues: ProofreadIssue[] = []

  CJK_RUN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = CJK_RUN_RE.exec(text)) !== null) {
    const runIssues = scanRunForCanonTypos(
      match[0],
      match.index,
      text,
      lineIndex,
      index,
      protectedRanges,
      options.pinyinFn,
    )
    for (const item of runIssues) issues.push(item)
  }

  issues.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id))
  return issues
}

// ──────────────────────────────────────────────────────────────────
// 聚合入口
// ──────────────────────────────────────────────────────────────────

function isRuleEnabled(
  enableRules: OfflineZhProofreadOptions["enableRules"],
  category: ProofreadRuleCategory,
): boolean {
  return enableRules?.[category] !== false
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now()
}

function countByCategory(issues: readonly ProofreadIssue[]): Record<ProofreadRuleCategory, number> {
  const counts: Record<ProofreadRuleCategory, number> = {
    punctuation: 0,
    de_di_de: 0,
    repeated_char: 0,
    era_forbidden: 0,
    homophone_canon: 0,
    placeholder: 0,
  }
  for (const issue of issues) {
    counts[issue.category] += 1
  }
  return counts
}

/**
 * 执行零 LLM 毫秒级离线中文校对（标点配对 / 的得地 / 叠字 / 时代禁词 / [待补]跳表 / 正典同音纠错）。
 * 严禁自动改写正文；所有问题均以只读诊断返回，由 UI 显式点击单条建议后再替换选区。
 */
export function runOfflineZhProofread(
  text: string,
  options: OfflineZhProofreadOptions = {},
): OfflineZhProofreadReport {
  const startTime = nowMs()
  const safeText = text ?? ""
  const lineIndex = buildLineIndex(safeText)
  const issues: ProofreadIssue[] = []

  if (isRuleEnabled(options.enableRules, "punctuation")) {
    issues.push(...scanPunctuationPairing(safeText, lineIndex))
  }
  if (isRuleEnabled(options.enableRules, "de_di_de")) {
    issues.push(...scanDeDiDeUsage(safeText, lineIndex))
  }
  if (isRuleEnabled(options.enableRules, "repeated_char")) {
    issues.push(...scanRepeatedChars(safeText, lineIndex))
  }
  if (isRuleEnabled(options.enableRules, "era_forbidden")) {
    issues.push(
      ...scanEraForbiddenWords(
        safeText,
        lineIndex,
        options.eraPack,
        options.customForbiddenWords,
      ),
    )
  }

  const placeholders = isRuleEnabled(options.enableRules, "placeholder")
    ? scanPlaceholderJumpTable(safeText)
    : []
  if (placeholders.length > 0) {
    issues.push(...placeholdersToIssues(placeholders))
  }

  if (
    isRuleEnabled(options.enableRules, "homophone_canon") &&
    options.canonNames &&
    options.canonNames.length > 0
  ) {
    issues.push(
      ...detectHomophoneCanonTypos(safeText, {
        canonNames: options.canonNames,
        pinyinFn: options.pinyinFn,
      }),
    )
  }

  issues.sort((a, b) => a.start - b.start || a.category.localeCompare(b.category))
  const durationMs = Math.max(0, Math.round((nowMs() - startTime) * 100) / 100)

  return {
    issues,
    placeholders,
    hasBlockingPlaceholders: placeholders.length > 0,
    countsByCategory: countByCategory(issues),
    totalIssues: issues.length,
    charCount: safeText.length,
    durationMs,
    gatePolicy: PROOFREAD_GATE_POLICY,
  }
}
