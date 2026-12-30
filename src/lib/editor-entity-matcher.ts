// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * editor-entity-matcher.ts — 零 `[[wikilink]]` 纯文本实体最长匹配 Trie 与别名索引器（Issue #143.1）。
 *
 * 设计约束：
 * - 位于 `shared` 层，纯确定性算法，零静态导入 `src/lib/novel/**`；
 * - 支持中英文混排纯文本、别名归一映射、前缀重叠优先最长匹配；
 * - 基于 `maxTermLength` 局部窗口裁剪，偏移查询时间复杂度 O(L^2)（L 为最长实体词长），万字正文单次查表 < 0.1ms。
 */

export type EntityKind = "character" | "item"

export interface EntityMatcherEntry {
  /** 实体规范主名（用于查询角色/物品截止态真源） */
  readonly canonicalName: string
  /** 实体类别 */
  readonly kind: EntityKind
  /** 可选别称列表 */
  readonly aliases?: readonly string[]
}

export interface EntityMatcherOptions {
  /** 最小索引词长（默认 2，过滤单字噪声） */
  readonly minLength?: number
  /** 允许索引单字词条（默认 false） */
  readonly allowSingleChar?: boolean
}

export interface FindEntityMatchOptions {
  /**
   * 是否允许光标紧贴实体末尾（`end === offset`）时命中。
   * - Alt+Hover 悬停默认 `false`（要求严格覆盖 `start <= offset < end`）；
   * - F12 光标定位传 `true`（光标停在「林玄|」后立即命中「林玄」）。
   */
  readonly includeTrailingBoundary?: boolean
}

export interface EntityMatchHit {
  /** 命中的正文原文片段（主名或别称） */
  readonly matchedText: string
  /** 归一化后的实体规范主名 */
  readonly canonicalName: string
  /** 主类别（同时命中角色与物品时优先 `character`） */
  readonly kind: EntityKind
  /** 该词条对应的全部实体类别 */
  readonly kinds: readonly EntityKind[]
  /** 命中片段在正文中的起始偏移（含） */
  readonly start: number
  /** 命中片段在正文中的结束偏移（不含） */
  readonly end: number
  /** 是否通过别称命中 */
  readonly viaAlias: boolean
}

interface TrieTermPayload {
  readonly canonicalName: string
  readonly kind: EntityKind
  readonly kinds: readonly EntityKind[]
  readonly viaAlias: boolean
}

interface TrieNode {
  readonly children: Map<string, TrieNode>
  payload: TrieTermPayload | null
}

export interface EntityMatcherIndex {
  readonly size: number
  readonly entryCount: number
  readonly minTermLength: number
  readonly maxTermLength: number
  readonly root: TrieNode
}

interface CandidateMatch {
  readonly start: number
  readonly end: number
  readonly strictCover: boolean
  readonly payload: TrieTermPayload
}

function createTrieNode(): TrieNode {
  return {
    children: new Map<string, TrieNode>(),
    payload: null,
  }
}

function normalizeLookupKey(raw: string): string {
  return raw.trim().toLowerCase()
}

function isAsciiWordChar(ch: string | undefined): boolean {
  if (!ch) return false
  const code = ch.charCodeAt(0)
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  )
}

function hasValidAsciiBoundaries(text: string, start: number, end: number): boolean {
  if (isAsciiWordChar(text[start]) && start > 0 && isAsciiWordChar(text[start - 1])) {
    return false
  }
  if (isAsciiWordChar(text[end - 1]) && end < text.length && isAsciiWordChar(text[end])) {
    return false
  }
  return true
}

function mergeKinds(existing: readonly EntityKind[], incoming: EntityKind): readonly EntityKind[] {
  if (existing.includes(incoming)) return existing
  return incoming === "character" ? ["character", ...existing] : [...existing, incoming]
}

function mergeTermPayload(
  existing: TrieTermPayload | null,
  incoming: TrieTermPayload,
): TrieTermPayload {
  if (!existing) return incoming
  if (existing.canonicalName === incoming.canonicalName) {
    const kinds = mergeKinds(existing.kinds, incoming.kind)
    return {
      canonicalName: existing.canonicalName,
      kind: kinds[0]!,
      kinds,
      viaAlias: existing.viaAlias && incoming.viaAlias,
    }
  }
  // 不同规范实体共用同一表面词时：主名优先于别称，角色优先于物品，同级保持先注册确定性。
  if (existing.viaAlias && !incoming.viaAlias) return incoming
  if (!existing.viaAlias && incoming.viaAlias) return existing
  if (existing.kind !== "character" && incoming.kind === "character") return incoming
  return existing
}

function insertTermIntoTrie(
  root: TrieNode,
  rawTerm: string,
  minTermLength: number,
  payload: TrieTermPayload,
): { insertedNew: boolean; termLength: number } {
  const key = normalizeLookupKey(rawTerm)
  if (key.length < minTermLength) {
    return { insertedNew: false, termLength: 0 }
  }
  let node = root
  for (let i = 0; i < key.length; i += 1) {
    const ch = key[i]!
    let child = node.children.get(ch)
    if (!child) {
      child = createTrieNode()
      node.children.set(ch, child)
    }
    node = child
  }
  const insertedNew = node.payload === null
  node.payload = mergeTermPayload(node.payload, payload)
  return { insertedNew, termLength: key.length }
}

/**
 * 构建纯文本实体最长匹配 Trie 与别名索引。
 */
export function buildEntityMatcherIndex(
  entries: readonly EntityMatcherEntry[],
  options?: EntityMatcherOptions,
): EntityMatcherIndex {
  const defaultMin = options?.allowSingleChar ? 1 : 2
  const minTermLength = Math.max(1, Math.floor(options?.minLength ?? defaultMin))
  const root = createTrieNode()
  let size = 0
  let entryCount = 0
  let maxTermLength = 0

  for (const entry of entries) {
    const canonicalName = entry.canonicalName.trim()
    if (!canonicalName) continue
    entryCount += 1

    const primaryResult = insertTermIntoTrie(root, canonicalName, minTermLength, {
      canonicalName,
      kind: entry.kind,
      kinds: [entry.kind],
      viaAlias: false,
    })
    if (primaryResult.insertedNew) size += 1
    if (primaryResult.termLength > maxTermLength) maxTermLength = primaryResult.termLength

    if (!entry.aliases || entry.aliases.length === 0) continue
    const canonicalKey = normalizeLookupKey(canonicalName)
    for (const alias of entry.aliases) {
      const aliasKey = normalizeLookupKey(alias)
      if (!aliasKey || aliasKey === canonicalKey) continue
      const aliasResult = insertTermIntoTrie(root, alias, minTermLength, {
        canonicalName,
        kind: entry.kind,
        kinds: [entry.kind],
        viaAlias: true,
      })
      if (aliasResult.insertedNew) size += 1
      if (aliasResult.termLength > maxTermLength) maxTermLength = aliasResult.termLength
    }
  }

  return {
    size,
    entryCount,
    minTermLength,
    maxTermLength,
    root,
  }
}

function isBetterCandidate(next: CandidateMatch, current: CandidateMatch | null): boolean {
  if (!current) return true
  if (next.strictCover !== current.strictCover) return next.strictCover
  const nextLen = next.end - next.start
  const curLen = current.end - current.start
  if (nextLen !== curLen) return nextLen > curLen
  if (next.payload.viaAlias !== current.payload.viaAlias) return !next.payload.viaAlias
  return next.start < current.start
}

function scanFromStart(
  root: TrieNode,
  rawText: string,
  lowerText: string,
  start: number,
  offset: number,
  includeTrailingBoundary: boolean,
  currentBest: CandidateMatch | null,
): CandidateMatch | null {
  let node: TrieNode | undefined = root
  let best = currentBest

  for (let pos = start; pos < lowerText.length; pos += 1) {
    node = node.children.get(lowerText[pos]!)
    if (!node) break
    if (!node.payload) continue

    const end = pos + 1
    const strictCover = start <= offset && offset < end
    const trailingCover = includeTrailingBoundary && end === offset
    if (!strictCover && !trailingCover) continue
    if (!hasValidAsciiBoundaries(rawText, start, end)) continue

    const candidate: CandidateMatch = {
      start,
      end,
      strictCover,
      payload: node.payload,
    }
    if (isBetterCandidate(candidate, best)) {
      best = candidate
    }
  }

  return best
}

/**
 * 查询指定字符偏移处命中的实体（重叠时优先最长匹配，其次主名优先、起点靠左优先）。
 */
export function findEntityMatchAtOffset(
  index: EntityMatcherIndex,
  text: string,
  offset: number,
  options?: FindEntityMatchOptions,
): EntityMatchHit | null {
  if (index.size === 0 || index.maxTermLength === 0 || !text) return null
  if (!Number.isFinite(offset)) return null

  const includeTrailing = options?.includeTrailingBoundary === true
  const rawOffset = Math.floor(offset)
  if (rawOffset < 0 || rawOffset > text.length) return null
  if (rawOffset === text.length && !includeTrailing) return null

  const windowStart = Math.max(0, rawOffset - index.maxTermLength)
  const windowEnd = Math.min(text.length, rawOffset + index.maxTermLength)
  const sliceRaw = text.slice(windowStart, windowEnd)
  const sliceLower = sliceRaw.toLowerCase()
  const localOffset = rawOffset - windowStart
  const maxStart = Math.min(localOffset, sliceRaw.length - 1)

  let best: CandidateMatch | null = null
  for (let localStart = 0; localStart <= maxStart; localStart += 1) {
    best = scanFromStart(
      index.root,
      sliceRaw,
      sliceLower,
      localStart,
      localOffset,
      includeTrailing,
      best,
    )
  }

  if (!best) return null
  const globalStart = windowStart + best.start
  const globalEnd = windowStart + best.end
  return {
    matchedText: text.slice(globalStart, globalEnd),
    canonicalName: best.payload.canonicalName,
    kind: best.payload.kind,
    kinds: best.payload.kinds,
    start: globalStart,
    end: globalEnd,
    viaAlias: best.payload.viaAlias,
  }
}
