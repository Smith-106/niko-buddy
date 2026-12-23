// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * evidence-locator.ts — 审阅证据三级归一化定位器与多引文交集消歧（Clean-Room 纯 TS）。
 *
 * 三级定位策略：
 *   1. exact：精确子串匹配；
 *   2. normalized：剥离空白与中英文标点，维护 1:1 origIndices 偏移表，并在首尾精确回扩成对引号/句末标点；
 *   3. clause：按标点与空白拆分长子句（>= 6 字符降序，无长子句时回退 >= 2 字符兼容短事实）匹配。
 *
 * 多引文消歧：
 *   对多条引文分别定位候选段落并求严格交集；交集为空时绝不静默丢弃，
 *   返回 `status: "ambiguous"` 与按原文偏移升序去重的 `candidates` 供 UI 游标循环跳转。
 */

import type { EvidenceSpan } from "./projection-audit"

export type EvidenceMatchTier = "exact" | "normalized" | "clause"
export type EvidenceLocateStatus = "matched" | "ambiguous" | "not_found"

export interface EvidenceLocateCandidatesResult {
  readonly candidates: EvidenceSpan[]
  readonly matchTier?: EvidenceMatchTier
}

export interface MultiQuoteLocateResult {
  readonly status: EvidenceLocateStatus
  readonly primary: EvidenceSpan | null
  readonly candidates: EvidenceSpan[]
  readonly matchTier?: EvidenceMatchTier
}

interface OffsetRange {
  readonly start: number
  readonly end: number
}

interface NormalizedIndex {
  readonly normalized: string
  readonly origIndices: number[]
}

const MAX_HITS_PER_QUOTE = 24
const LONG_CLAUSE_MIN_LEN = 6
const SHORT_CLAUSE_FALLBACK_MIN_LEN = 2

// 空白与常见中英文标点符号（剥离后仅保留文字/字母/数字进行归一化匹配）
const STRIP_PUNCT_RE = /[\s\u3000.,!?;:'"()[\]{}<>《》「」『』【】（）〔〕，。！？；：、…—·～~\-_/\\|`“”‘’]/
const TRAILING_SENTENCE_PUNCT = new Set(["。", "！", "？", ".", "!", "?", "；", ";"])
const ENCLOSING_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["「", "」"],
  ["『", "』"],
  ["“", "”"],
  ["‘", "’"],
  ["《", "》"],
  ["（", "）"],
  ["(", ")"],
  ["\"", "\""],
]

function buildNormalizedIndex(text: string): NormalizedIndex {
  const chars: string[] = []
  const origIndices: number[] = []
  for (let i = 0; i < text.length; i += 1) {
    const norm = text[i]!.normalize("NFKC").toLowerCase()
    for (let j = 0; j < norm.length; j += 1) {
      const piece = norm[j]!
      if (STRIP_PUNCT_RE.test(piece)) continue
      chars.push(piece)
      origIndices.push(i)
    }
  }
  return { normalized: chars.join(""), origIndices }
}

function expandBoundaryPunctuation(text: string, rawStart: number, rawEnd: number): OffsetRange {
  let start = rawStart
  let end = rawEnd
  // 若末尾紧跟单个句末标点且原区间未包含，自动包含以保持句子完整
  if (end < text.length && TRAILING_SENTENCE_PUNCT.has(text[end]!)) {
    end += 1
  }
  // 若首尾对称被同一对引号/书名号包裹，同步外扩防止半边引号断裂
  if (start > 0 && end < text.length) {
    const left = text[start - 1]!
    const right = text[end]!
    for (const [open, close] of ENCLOSING_PAIRS) {
      if (left === open && right === close) {
        start -= 1
        end += 1
        break
      }
    }
  }
  return { start, end }
}

function findAllExactOffsets(text: string, needle: string, maxHits = MAX_HITS_PER_QUOTE): OffsetRange[] {
  const hits: OffsetRange[] = []
  let cursor = 0
  while (cursor <= text.length - needle.length && hits.length < maxHits) {
    const idx = text.indexOf(needle, cursor)
    if (idx < 0) break
    hits.push({ start: idx, end: idx + needle.length })
    cursor = idx + needle.length
  }
  return hits
}

function findAllNormalizedOffsets(text: string, needle: string, maxHits = MAX_HITS_PER_QUOTE): OffsetRange[] {
  const needleIdx = buildNormalizedIndex(needle)
  if (!needleIdx.normalized) return []
  const textIdx = buildNormalizedIndex(text)
  if (textIdx.normalized.length < needleIdx.normalized.length) return []

  const hits: OffsetRange[] = []
  let cursor = 0
  const needleLen = needleIdx.normalized.length
  while (cursor <= textIdx.normalized.length - needleLen && hits.length < maxHits) {
    const pos = textIdx.normalized.indexOf(needleIdx.normalized, cursor)
    if (pos < 0) break
    const rawStart = textIdx.origIndices[pos]!
    const rawEnd = textIdx.origIndices[pos + needleLen - 1]! + 1
    hits.push(expandBoundaryPunctuation(text, rawStart, rawEnd))
    cursor = pos + needleLen
  }
  return hits
}

function splitSortedClauses(needle: string, minLen: number): string[] {
  const unique = new Set<string>()
  const parts = needle.split(/[：:，,。！？!?;；\r\n]+/)
  for (const part of parts) {
    const trimmed = part.trim()
    if (trimmed.length >= minLen) unique.add(trimmed)
  }
  return [...unique].sort((a, b) => b.length - a.length)
}

function findClauseOffsets(text: string, needle: string): OffsetRange[] {
  const longClauses = splitSortedClauses(needle, LONG_CLAUSE_MIN_LEN)
  const fallbackClauses = longClauses.length > 0
    ? longClauses
    : splitSortedClauses(needle, SHORT_CLAUSE_FALLBACK_MIN_LEN)
  for (const clause of fallbackClauses) {
    const exact = findAllExactOffsets(text, clause)
    if (exact.length > 0) return exact
    const normalized = findAllNormalizedOffsets(text, clause)
    if (normalized.length > 0) return normalized
  }
  return []
}

function buildEvidenceSpanFromRange(
  chapterText: string,
  range: OffsetRange,
  chapterNumber: number,
): EvidenceSpan {
  const prefix = chapterText.slice(0, range.start)
  const nonEmptyParasBefore = prefix.split(/\n+/).filter((p) => p.trim().length > 0).length
  const paragraphIndex = Math.max(
    1,
    prefix.endsWith("\n") || prefix.length === 0 ? nonEmptyParasBefore + 1 : nonEmptyParasBefore,
  )
  const quote = chapterText.slice(range.start, Math.min(range.end, range.start + 120))
  return {
    chapterNumber,
    paragraphIndex,
    charStart: range.start,
    charEnd: range.end,
    quote,
  }
}

function deduplicateSortedSpans(spans: readonly EvidenceSpan[]): EvidenceSpan[] {
  const sorted = [...spans].sort((a, b) => a.charStart - b.charStart || a.charEnd - b.charEnd)
  const out: EvidenceSpan[] = []
  const seen = new Set<string>()
  for (const span of sorted) {
    const key = `${span.chapterNumber}:${span.charStart}:${span.charEnd}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(span)
  }
  return out
}

/**
 * 对单条引文执行三级定位，返回所有去重候选区间及命中的定位层级。
 */
export function locateEvidenceCandidates(
  chapterText: string,
  snippetOrFact: string,
  chapterNumber: number,
): EvidenceLocateCandidatesResult {
  const needle = snippetOrFact.trim()
  if (!chapterText || !needle || !Number.isInteger(chapterNumber) || chapterNumber < 1) {
    return { candidates: [] }
  }

  const exactRanges = findAllExactOffsets(chapterText, needle)
  if (exactRanges.length > 0) {
    return {
      candidates: deduplicateSortedSpans(
        exactRanges.map((r) => buildEvidenceSpanFromRange(chapterText, r, chapterNumber)),
      ),
      matchTier: "exact",
    }
  }

  const normalizedRanges = findAllNormalizedOffsets(chapterText, needle)
  if (normalizedRanges.length > 0) {
    return {
      candidates: deduplicateSortedSpans(
        normalizedRanges.map((r) => buildEvidenceSpanFromRange(chapterText, r, chapterNumber)),
      ),
      matchTier: "normalized",
    }
  }

  const clauseRanges = findClauseOffsets(chapterText, needle)
  if (clauseRanges.length > 0) {
    return {
      candidates: deduplicateSortedSpans(
        clauseRanges.map((r) => buildEvidenceSpanFromRange(chapterText, r, chapterNumber)),
      ),
      matchTier: "clause",
    }
  }

  return { candidates: [] }
}

/**
 * 三级归一化定位单条引文的首个最佳原文区间（保持与 `EvidenceSpan` 契约完全兼容）。
 */
export function locateEvidenceSpanNormalized(
  chapterText: string,
  snippetOrFact: string,
  chapterNumber: number,
): EvidenceSpan | null {
  const { candidates } = locateEvidenceCandidates(chapterText, snippetOrFact, chapterNumber)
  return candidates[0] ?? null
}

/**
 * 多引文严格交集消歧：
 * - 多段引文候选段落存在非空交集时，锁定交集段内主引文区间；
 * - 交集为空或单引文存在多处重复候选时，不静默丢弃，返回 `status: "ambiguous"` + `candidates`。
 */
export function locateMultiQuoteEvidenceSpan(
  chapterText: string,
  quotes: readonly (string | undefined)[],
  chapterNumber: number,
): MultiQuoteLocateResult {
  if (!chapterText || !Number.isInteger(chapterNumber) || chapterNumber < 1) {
    return { status: "not_found", primary: null, candidates: [] }
  }
  const cleanQuotes = quotes
    .map((q) => (typeof q === "string" ? q.trim() : ""))
    .filter((q) => q.length > 0)
  if (cleanQuotes.length === 0) {
    return { status: "not_found", primary: null, candidates: [] }
  }

  const perQuote = cleanQuotes
    .map((quote) => locateEvidenceCandidates(chapterText, quote, chapterNumber))
    .filter((res) => res.candidates.length > 0)

  if (perQuote.length === 0) {
    return { status: "not_found", primary: null, candidates: [] }
  }

  if (perQuote.length === 1) {
    const only = perQuote[0]!
    return {
      status: only.candidates.length > 1 ? "ambiguous" : "matched",
      primary: only.candidates[0]!,
      candidates: only.candidates,
      matchTier: only.matchTier,
    }
  }

  // 多引文严格段落交集消歧
  let commonParagraphs = new Set(perQuote[0]!.candidates.map((c) => c.paragraphIndex))
  for (let i = 1; i < perQuote.length; i += 1) {
    const nextSet = new Set(perQuote[i]!.candidates.map((c) => c.paragraphIndex))
    commonParagraphs = new Set([...commonParagraphs].filter((p) => nextSet.has(p)))
  }

  if (commonParagraphs.size > 0) {
    const primaryMatches = perQuote[0]!.candidates.filter((c) => commonParagraphs.has(c.paragraphIndex))
    return {
      status: primaryMatches.length > 1 ? "ambiguous" : "matched",
      primary: primaryMatches[0]!,
      candidates: primaryMatches,
      matchTier: perQuote[0]!.matchTier,
    }
  }

  // 交集为空：保留所有候选供前端游标循环跳转，绝不静默丢弃
  const merged = deduplicateSortedSpans(perQuote.flatMap((res) => res.candidates))
  return {
    status: "ambiguous",
    primary: merged[0]!,
    candidates: merged,
    matchTier: perQuote[0]!.matchTier,
  }
}
