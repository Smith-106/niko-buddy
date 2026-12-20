// SPDX-License-Identifier: MIT
// 基于 pinyin-pro 的中文全拼、首字母与子串多维模糊匹配引擎（供斜杠命令等快捷检索复用）。

import { match as pinyinMatch, pinyin } from "pinyin-pro"

export interface PinyinSearchCandidate {
  readonly id: string
  readonly label: string
  readonly aliases?: readonly string[]
  readonly keywords?: readonly string[]
}

export interface PinyinMatchResult<T extends PinyinSearchCandidate> {
  readonly item: T
  readonly score: number
  readonly matchedIndices: readonly number[]
  readonly matchSource: "exact" | "prefix" | "substring" | "pinyin" | "initials" | "alias"
}

interface CachedPinyinTokens {
  readonly lower: string
  readonly fullPinyin: string
  readonly initials: string
}

const pinyinTokenCache = new Map<string, CachedPinyinTokens>()
const MAX_PINYIN_CACHE_SIZE = 2048

function getPinyinTokens(text: string): CachedPinyinTokens {
  const cached = pinyinTokenCache.get(text)
  if (cached) return cached

  const lower = text.trim().toLowerCase()
  const fullPinyin = pinyin(text, { toneType: "none", type: "array" })
    .join("")
    .toLowerCase()
  const initials = pinyin(text, { pattern: "first", toneType: "none", type: "array" })
    .join("")
    .toLowerCase()

  const computed: CachedPinyinTokens = { lower, fullPinyin, initials }
  if (pinyinTokenCache.size >= MAX_PINYIN_CACHE_SIZE) {
    const firstKey = pinyinTokenCache.keys().next().value
    if (firstKey !== undefined) {
      pinyinTokenCache.delete(firstKey)
    }
  }
  pinyinTokenCache.set(text, computed)
  return computed
}

function scorePinyinQuery(
  target: string,
  rawQuery: string,
): {
  score: number
  matchedIndices: number[]
  matchSource: PinyinMatchResult<PinyinSearchCandidate>["matchSource"]
} | null {
  const query = rawQuery.trim().toLowerCase()
  if (!query) {
    return { score: 1, matchedIndices: [], matchSource: "exact" }
  }
  if (!target.trim()) {
    return null
  }

  const tokens = getPinyinTokens(target)
  if (tokens.lower === query) {
    return {
      score: 120,
      matchedIndices: Array.from({ length: target.length }, (_, i) => i),
      matchSource: "exact",
    }
  }
  if (tokens.lower.startsWith(query)) {
    return {
      score: 100 - Math.min(20, tokens.lower.length - query.length),
      matchedIndices: Array.from({ length: query.length }, (_, i) => i),
      matchSource: "prefix",
    }
  }
  const subIdx = tokens.lower.indexOf(query)
  if (subIdx >= 0) {
    return {
      score: 82 - Math.min(25, subIdx),
      matchedIndices: Array.from({ length: query.length }, (_, i) => subIdx + i),
      matchSource: "substring",
    }
  }
  const nativeIndices = pinyinMatch(target, query, { precision: "start" })
  if (Array.isArray(nativeIndices) && nativeIndices.length > 0) {
    const spanBonus = nativeIndices[0] === 0 ? 12 : 0
    return {
      score: 76 + spanBonus - Math.min(18, nativeIndices[0]),
      matchedIndices: nativeIndices,
      matchSource: "pinyin",
    }
  }
  if (tokens.initials.startsWith(query)) {
    return {
      score: 72,
      matchedIndices: Array.from({ length: Math.min(query.length, target.length) }, (_, i) => i),
      matchSource: "initials",
    }
  }
  const initIdx = tokens.initials.indexOf(query)
  if (initIdx >= 0) {
    return {
      score: 64 - Math.min(15, initIdx),
      matchedIndices: Array.from(
        { length: Math.min(query.length, Math.max(0, target.length - initIdx)) },
        (_, i) => initIdx + i,
      ),
      matchSource: "initials",
    }
  }
  const fullIdx = tokens.fullPinyin.indexOf(query)
  if (fullIdx >= 0) {
    return {
      score: 58 - Math.min(15, fullIdx),
      matchedIndices: [],
      matchSource: "pinyin",
    }
  }
  return null
}

/** 批量过滤并按相关性降序排列候选项 */
export function filterByPinyin<T extends PinyinSearchCandidate>(
  items: readonly T[],
  rawQuery: string,
  limit = 50,
): PinyinMatchResult<T>[] {
  const query = rawQuery.trim()
  if (!query) {
    return items.slice(0, limit).map((item) => ({
      item,
      score: 1,
      matchedIndices: [],
      matchSource: "exact" as const,
    }))
  }

  const results: PinyinMatchResult<T>[] = []
  for (const item of items) {
    let best = scorePinyinQuery(item.label, query)
    const extras = [...(item.aliases ?? []), ...(item.keywords ?? [])]
    for (const extra of extras) {
      const candidateScore = scorePinyinQuery(extra, query)
      if (candidateScore && (!best || candidateScore.score - 4 > best.score)) {
        best = {
          score: Math.max(1, candidateScore.score - 4),
          matchedIndices: [],
          matchSource: "alias",
        }
      }
    }
    if (best) {
      results.push({
        item,
        score: best.score,
        matchedIndices: best.matchedIndices,
        matchSource: best.matchSource,
      })
    }
  }

  results.sort((a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label))
  return results.slice(0, Math.max(1, limit))
}
