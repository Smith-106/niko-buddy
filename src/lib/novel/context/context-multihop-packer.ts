// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * context-multihop-packer.ts — W1-1 / W1-2 重排池解耦与多跳互补证据打包器（零 LLM，<5ms）。
 *
 * 职责：
 *  1. `resolveDecoupledPoolSizes(limit, isBroad)`：解耦召回池（recallPool）、重排截断（rerankTopK）与输出条数（outputLimit）；
 *  2. `packMultiHopComplementaryEvidence(candidates, query, tokenBudget)`：
 *     - 限定前 12 条候选执行 O(N^2) 互补对评分（IDF 查询词联合覆盖增益 + 标题互引 `titleLink` + 跨章/跨实体多样性）；
 *     - 内置 CJK 标点 + 成对引号/书名号句界器，按预算贪心选句并还原原文偏移顺序；
 *     - 同源相邻重叠片段采用「坐标校验优先 + 有界后缀（400 字窗 / 最小重叠 12 字）回退」合并；
 *  3. 承接自 `context-retrieval.ts` 迁出的候选元数据与向量提取辅助函数，保持主检索文件在 1200 行棘轮安全区内。
 */

export interface DecoupledPoolSizes {
  readonly recallPool: number
  readonly rerankTopK: number
  readonly outputLimit: number
  readonly maxContextBudgetRatio?: number
}

/** 广度全称盘点查询允许的上下文动态预算上限（35%）。 */
const BROAD_QUERY_BUDGET_RATIO_CAP = 0.35

/**
 * 解耦三阶段池宽（恒满足 `recallPool >= rerankTopK >= outputLimit`）：
 * - 常规查询：`recallPool = max(limit * 4, 24)`，`rerankTopK = min(recallPool, max(limit * 2, 16))`，`outputLimit = limit`；
 * - 广度盘点查询（`isBroad === true`）：`recallPool = max(limit * 6, 36)`，`rerankTopK = min(recallPool, max(limit * 3, 24))`，
 *   `outputLimit = limit`，并给出 `maxContextBudgetRatio = 0.35` 动态预算上限。
 */
export function resolveDecoupledPoolSizes(limit: number, isBroad = false): DecoupledPoolSizes {
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 6
  if (isBroad) {
    const recallPool = Math.max(safeLimit * 6, 36)
    const rerankTopK = Math.min(recallPool, Math.max(safeLimit * 3, 24))
    return {
      recallPool,
      rerankTopK,
      outputLimit: safeLimit,
      maxContextBudgetRatio: BROAD_QUERY_BUDGET_RATIO_CAP,
    }
  }
  const recallPool = Math.max(safeLimit * 4, 24)
  const rerankTopK = Math.min(recallPool, Math.max(safeLimit * 2, 16))
  return {
    recallPool,
    rerankTopK,
    outputLimit: safeLimit,
  }
}

export interface MultiHopCandidate {
  readonly id?: string
  readonly title: string
  readonly snippet: string
  readonly path?: string
  readonly chapter?: number
  readonly entity?: string
  readonly score?: number
  readonly charStart?: number
  readonly charEnd?: number
}

export interface PackedEvidenceSpan {
  readonly text: string
  readonly charStart: number
  readonly charEnd: number
}

export interface PackedMultiHopItem<T extends MultiHopCandidate = MultiHopCandidate> {
  readonly candidate: T
  readonly text: string
  readonly spans: readonly PackedEvidenceSpan[]
  readonly role: "leader" | "partner" | "supplement"
}

export interface PackMultiHopResult<T extends MultiHopCandidate = MultiHopCandidate> {
  readonly items: readonly PackedMultiHopItem<T>[]
  readonly usedChars: number
  readonly budgetChars: number
  readonly leaderIndex: number
  readonly partnerIndex: number | null
}

const MAX_MULTIHOP_CANDIDATES = 12
const OVERLAP_WINDOW_CHARS = 400
const MIN_SUFFIX_OVERLAP_CHARS = 12

const PAIR_OPEN_TO_CLOSE: Readonly<Record<string, string>> = {
  "“": "”",
  "「": "」",
  "『": "』",
  "《": "》",
  "（": "）",
  '"': '"',
}

const SENTENCE_TERMINATORS = new Set(["。", "！", "？", "!", "?", "；", ";", "\n"])

function tokenizeTerms(text: string): string[] {
  const out: string[] = []
  const lower = text.toLowerCase()
  const asciiMatches = lower.match(/[a-z0-9_]{2,}/g)
  if (asciiMatches) out.push(...asciiMatches)
  const cjkRuns = lower.match(/[\u4e00-\u9fff]{2,}/g)
  if (cjkRuns) {
    for (const run of cjkRuns) {
      if (run.length <= 4) out.push(run)
      for (let i = 0; i < run.length - 1; i += 1) {
        out.push(run.slice(i, i + 2))
      }
    }
  }
  return [...new Set(out)]
}

/**
 * CJK 标点 + 成对引号/书名号句界切分器：
 * 引号与书名号内部出现句末标点时不腰斩，并精确保留每句在原片段中的 `[charStart, charEnd)` 偏移。
 */
function splitSentencesPreservingPairs(text: string): PackedEvidenceSpan[] {
  if (!text) return []
  const spans: PackedEvidenceSpan[] = []
  const stack: string[] = []
  let start = 0

  const flush = (end: number) => {
    const raw = text.slice(start, end)
    const leadWs = raw.length - raw.trimStart().length
    const trimmed = raw.trim()
    if (trimmed.length > 0) {
      spans.push({
        text: trimmed,
        charStart: start + leadWs,
        charEnd: start + leadWs + trimmed.length,
      })
    }
    start = end
  }

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (ch === "\n") {
      stack.length = 0
      flush(i + 1)
      continue
    }
    const top = stack[stack.length - 1]
    if (top && ch === top) {
      stack.pop()
      continue
    }
    if (ch in PAIR_OPEN_TO_CLOSE) {
      stack.push(PAIR_OPEN_TO_CLOSE[ch]!)
      continue
    }
    if (stack.length === 0 && SENTENCE_TERMINATORS.has(ch)) {
      flush(i + 1)
    }
  }
  if (start < text.length) flush(text.length)
  return spans
}

function mergeTwoTextSegments(
  left: string,
  right: string,
  leftCoords?: { charStart?: number; charEnd?: number },
  rightCoords?: { charStart?: number; charEnd?: number },
): string {
  if (!left) return right
  if (!right) return left
  if (
    typeof leftCoords?.charStart === "number" &&
    typeof leftCoords.charEnd === "number" &&
    typeof rightCoords?.charStart === "number" &&
    typeof rightCoords.charEnd === "number" &&
    rightCoords.charStart >= leftCoords.charStart &&
    rightCoords.charStart <= leftCoords.charEnd
  ) {
    const overlapLen = leftCoords.charEnd - rightCoords.charStart
    if (overlapLen >= right.length) return left
    return left + right.slice(Math.max(0, overlapLen))
  }
  // 回退：有界后缀重叠（最多检查 400 字窗，最小重叠 12 字，防止短台词/招式名误裁剪）
  const maxOverlap = Math.min(left.length, right.length, OVERLAP_WINDOW_CHARS)
  for (let len = maxOverlap; len >= MIN_SUFFIX_OVERLAP_CHARS; len -= 1) {
    if (left.endsWith(right.slice(0, len))) {
      return left + right.slice(len)
    }
  }
  return `${left}\n${right}`
}

function computeIdfWeights(
  queryTerms: readonly string[],
  docTermSets: readonly ReadonlySet<string>[],
): Map<string, number> {
  const n = Math.max(1, docTermSets.length)
  const idf = new Map<string, number>()
  for (const term of queryTerms) {
    let df = 0
    for (const set of docTermSets) {
      if (set.has(term)) df += 1
    }
    idf.set(term, Math.log((n + 1) / (df + 1)) + 1)
  }
  return idf
}

function computeCoverageScore(
  terms: ReadonlySet<string>,
  idf: ReadonlyMap<string, number>,
): number {
  let score = 0
  for (const [term, w] of idf) {
    if (terms.has(term)) score += w
  }
  return score
}

function hasTitleCrossLink(a: MultiHopCandidate, b: MultiHopCandidate): boolean {
  const titleA = a.title.trim()
  const titleB = b.title.trim()
  const aMentionsB = titleB.length >= 2 && a.snippet.includes(titleB)
  const bMentionsA = titleA.length >= 2 && b.snippet.includes(titleA)
  return aMentionsB || bMentionsA
}

function computeDiversityBonus(a: MultiHopCandidate, b: MultiHopCandidate): number {
  let bonus = 0
  if (a.chapter !== undefined && b.chapter !== undefined && a.chapter !== b.chapter) bonus += 0.35
  if (a.path && b.path && a.path !== b.path) bonus += 0.25
  if (a.entity && b.entity && a.entity !== b.entity) bonus += 0.25
  return bonus
}

function selectPartnerIndex<T extends MultiHopCandidate>(
  pool: readonly T[],
  docTermSets: readonly ReadonlySet<string>[],
  idf: ReadonlyMap<string, number>,
): number | null {
  if (pool.length < 2) return null
  const leader = pool[0]!
  const leaderTerms = docTermSets[0]!
  const leaderCov = computeCoverageScore(leaderTerms, idf)
  let bestIdx = 1
  let bestScore = Number.NEGATIVE_INFINITY

  for (let i = 1; i < pool.length; i += 1) {
    const partner = pool[i]!
    const partnerTerms = docTermSets[i]!
    const unionTerms = new Set([...leaderTerms, ...partnerTerms])
    const unionCov = computeCoverageScore(unionTerms, idf)
    const partnerCov = computeCoverageScore(partnerTerms, idf)
    const covGain = Math.max(0, unionCov - Math.max(leaderCov, partnerCov))
    const linkBonus = hasTitleCrossLink(leader, partner) ? 1.0 : 0
    const divBonus = computeDiversityBonus(leader, partner)
    const score = covGain + linkBonus + divBonus + (partner.score ?? 0) * 0.15
    if (score > bestScore) {
      bestScore = score
      bestIdx = i
    }
  }
  return bestIdx
}

function selectSentencesWithinBudget(
  snippet: string,
  idf: ReadonlyMap<string, number>,
  budgetChars: number,
  baseOffset = 0,
): PackedEvidenceSpan[] {
  if (budgetChars <= 0 || !snippet.trim()) return []
  const sentences = splitSentencesPreservingPairs(snippet)
  if (sentences.length === 0) return []
  const totalLen = sentences.reduce((acc, s) => acc + s.text.length, 0)
  if (totalLen <= budgetChars) {
    return sentences.map((s) => ({
      text: s.text,
      charStart: baseOffset + s.charStart,
      charEnd: baseOffset + s.charEnd,
    }))
  }

  const scored = sentences.map((s, index) => {
    const terms = new Set(tokenizeTerms(s.text))
    const cov = computeCoverageScore(terms, idf)
    return { s, index, score: cov + (index === 0 ? 0.15 : 0) }
  })
  scored.sort((a, b) => b.score - a.score || a.index - b.index)

  const picked: Array<{ s: PackedEvidenceSpan; index: number }> = []
  let used = 0
  for (const item of scored) {
    if (used + item.s.text.length <= budgetChars) {
      picked.push({ s: item.s, index: item.index })
      used += item.s.text.length
    }
  }
  if (picked.length === 0) {
    const first = sentences[0]!
    const clipped = first.text.slice(0, budgetChars)
    return [{
      text: clipped,
      charStart: baseOffset + first.charStart,
      charEnd: baseOffset + first.charStart + clipped.length,
    }]
  }
  picked.sort((a, b) => a.index - b.index)
  return picked.map(({ s }) => ({
    text: s.text,
    charStart: baseOffset + s.charStart,
    charEnd: baseOffset + s.charEnd,
  }))
}

function coalesceSamePathCandidates<T extends MultiHopCandidate>(pool: readonly T[]): T[] {
  const out: T[] = []
  for (const item of pool) {
    const prev = out[out.length - 1]
    if (prev && prev.path && item.path && prev.path === item.path) {
      const mergedText = mergeTwoTextSegments(
        prev.snippet,
        item.snippet,
        { charStart: prev.charStart, charEnd: prev.charEnd },
        { charStart: item.charStart, charEnd: item.charEnd },
      )
      const nextEnd =
        typeof prev.charEnd === "number" && typeof item.charEnd === "number"
          ? Math.max(prev.charEnd, item.charEnd)
          : prev.charEnd
      out[out.length - 1] = { ...prev, snippet: mergedText, charEnd: nextEnd }
    } else {
      out.push(item)
    }
  }
  return out
}

/**
 * 多跳互补证据打包：限定输入 `<= 12` 条，优先绑定 `leader + bestPartner` 互补对，
 * 并在 `tokenBudget`（字符预算）内按句界无腰斩打包还原原文顺序。
 */
export function packMultiHopComplementaryEvidence<T extends MultiHopCandidate>(
  candidates: readonly T[],
  query: string,
  tokenBudget: number,
): PackMultiHopResult<T> {
  const budgetChars = Number.isFinite(tokenBudget) && tokenBudget > 0 ? Math.floor(tokenBudget) : 0
  if (candidates.length === 0 || budgetChars === 0) {
    return { items: [], usedChars: 0, budgetChars, leaderIndex: -1, partnerIndex: null }
  }

  const bounded = coalesceSamePathCandidates(candidates.slice(0, MAX_MULTIHOP_CANDIDATES))
  const queryTerms = tokenizeTerms(query)
  const docTermSets = bounded.map((c) => new Set(tokenizeTerms(`${c.title} ${c.snippet}`)))
  const idf = computeIdfWeights(queryTerms, docTermSets)
  const partnerIndex = selectPartnerIndex(bounded, docTermSets, idf)

  const orderedIndices: Array<{ idx: number; role: "leader" | "partner" | "supplement" }> = [
    { idx: 0, role: "leader" },
  ]
  if (partnerIndex !== null) orderedIndices.push({ idx: partnerIndex, role: "partner" })
  for (let i = 1; i < bounded.length; i += 1) {
    if (i !== partnerIndex) orderedIndices.push({ idx: i, role: "supplement" })
  }

  const items: PackedMultiHopItem<T>[] = []
  let usedChars = 0
  for (const { idx, role } of orderedIndices) {
    const remaining = budgetChars - usedChars
    if (remaining <= 0) break
    const cand = bounded[idx]!
    // 给 leader / partner 预留相对均衡预算，避免 leader 一条吃光预算挤出互补 partner
    const itemCap =
      role === "leader" && partnerIndex !== null
        ? Math.max(1, Math.floor(budgetChars * 0.55))
        : remaining
    const spans = selectSentencesWithinBudget(
      cand.snippet,
      idf,
      Math.min(remaining, itemCap),
      cand.charStart ?? 0,
    )
    if (spans.length === 0) continue
    const text = spans.map((s) => s.text).join("")
    usedChars += text.length
    items.push({ candidate: cand, text, spans, role })
  }

  return { items, usedChars, budgetChars, leaderIndex: 0, partnerIndex }
}

/** 提取候选条目上的信任元数据（license / adrScore / 畸形标记），供 context-retrieval 复用。 */
export function pickCandidateTrustMeta(
  item: unknown,
): { license?: string; adrScore?: number; invalidTrustMeta?: boolean } {
  if (!item || typeof item !== "object") return {}
  const rec = item as { license?: unknown; adrScore?: unknown; meta?: { license?: unknown; adrScore?: unknown } }
  const hasLicense = rec.license !== undefined || rec.meta?.license !== undefined
  const rawLicense = rec.license !== undefined ? rec.license : rec.meta?.license
  const license = typeof rawLicense === "string" && rawLicense.trim().length > 0 ? rawLicense : undefined
  const hasAdr = rec.adrScore !== undefined || rec.meta?.adrScore !== undefined
  const rawAdr = rec.adrScore !== undefined ? rec.adrScore : rec.meta?.adrScore
  const adrScore = typeof rawAdr === "number" && Number.isFinite(rawAdr) ? rawAdr : undefined
  const invalidTrustMeta =
    (hasAdr && adrScore === undefined) ||
    (hasLicense && license === undefined)
  return {
    ...(license !== undefined ? { license } : {}),
    ...(adrScore !== undefined ? { adrScore } : {}),
    ...(invalidTrustMeta ? { invalidTrustMeta: true } : {}),
  }
}

/** 提取候选条目上的有效有限浮点嵌入向量，供 context-retrieval 复用。 */
export function extractCandidateEmbedding(item: unknown): number[] | undefined {
  if (!item || typeof item !== "object") return undefined
  const vec = (item as { embedding?: unknown }).embedding
  if (!Array.isArray(vec) || vec.length === 0) return undefined
  return vec.every((v) => typeof v === "number" && Number.isFinite(v)) ? (vec as number[]) : undefined
}
