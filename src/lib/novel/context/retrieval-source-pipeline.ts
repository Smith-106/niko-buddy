/**
 * retrieval-source-pipeline.ts — 多源检索公共层（纯函数，纯搬迁零语义变更）
 *
 * 从 search-adapter.ts 抽出（巨文件拆分 / WS2 adapter 公共层收敛，
 * swarm ts-bloat-20261017 裁决）。仅承载与 adapter 编排无关的纯函数：
 * 源权重与 RRF 融合参数 / 单源超时包装 / 源内排名标注 / 去重代表选择。
 * 检索语义与阈值一字未改；search-adapter 仍是对外唯一入口。
 */
import { RETRIEVAL_SOURCE_TIMEOUT_MS } from "./retrieval-budget"
import type { NovelSearchResult } from "./search-adapter"
import { isChapterSourceTainted, type SourceTaintLedger } from "../memory/source-taint-tracker"

export type RankedNovelSearchResult = NovelSearchResult & {
  sourceRank: number
  needs_review?: boolean
  taintReasons?: readonly string[]
  dirtySources?: readonly string[]
}

export type AuditableRetrievalResult = NovelSearchResult & {
  needs_review?: boolean
  taintReasons?: readonly string[]
  dirtySources?: readonly string[]
}

export interface DeduplicateRetrievalOptions {
  taintLedger?: SourceTaintLedger | null
  taintedPaths?: ReadonlySet<string>
  demoteTainted?: boolean
  excludeTaintedFromDirectPool?: boolean
  /** #169 Slot 2：可选 5 键源权重覆盖（keyword/vector/graph/canon/recent_chapter）。 */
  sourceWeights?: Readonly<Partial<Record<NovelSearchResult["type"], number>>>
}

/** 污点条目 RRF 降权系数（确保不进入前排直通注入池）。 */
const TAINTED_RRF_WEIGHT_FACTOR = 0.1
export const SOURCE_RRF_K_DEFAULT = 60
/** R0-d：单源封顶收编到 retrieval-budget（数值不变，2500ms）。 */
export const SEARCH_SOURCE_TIMEOUT_MS = RETRIEVAL_SOURCE_TIMEOUT_MS
export const SOURCE_WEIGHTS: Record<NovelSearchResult["type"], number> = {
  keyword: 1,
  vector: 1,
  graph: 0.95,
  canon: 0.9,
  recent_chapter: 0.75,
}

/** #169 Slot 2：合并可选 5 键源权重覆盖；无覆盖或非法值时精确回落默认 SOURCE_WEIGHTS。 */
export function resolveEffectiveSourceWeights(
  overrides?: Readonly<Partial<Record<NovelSearchResult["type"], number>>>,
): Record<NovelSearchResult["type"], number> {
  if (!overrides) return SOURCE_WEIGHTS
  const keys: readonly NovelSearchResult["type"][] = [
    "keyword",
    "vector",
    "graph",
    "canon",
    "recent_chapter",
  ]
  let changed = false
  const merged: Record<NovelSearchResult["type"], number> = { ...SOURCE_WEIGHTS }
  for (const key of keys) {
    const raw = overrides[key]
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      merged[key] = raw
      changed = true
    }
  }
  return changed ? merged : SOURCE_WEIGHTS
}

export const SOURCE_TIE_PRIORITY: Record<NovelSearchResult["type"], number> = {
  keyword: 0,
  vector: 1,
  graph: 2,
  canon: 3,
  recent_chapter: 4,
}

export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} search timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

export function rankSourceResults(items: NovelSearchResult[]): RankedNovelSearchResult[] {
  return items.map((item, sourceRank) => ({ ...item, sourceRank }))
}

export interface CandidateTaintState {
  isTainted: boolean
  taintReasons?: readonly string[]
  dirtySources?: readonly string[]
  baseWeight: number
  weight: number
  cleanResult: AuditableRetrievalResult
}

function mergeUniqueAuditStrings(
  first?: readonly string[],
  second?: readonly string[],
  third?: readonly string[],
): string[] | undefined {
  const merged = new Set<string>()
  for (const list of [first, second, third]) {
    if (!list) continue
    for (const item of list) {
      if (item) merged.add(item)
    }
  }
  return merged.size > 0 ? [...merged] : undefined
}

/**
 * 统一判定检索候选的正史污点状态、0.1x 降权权重与可审计公开字段，
 * 供 deduplicateResults 与 multi-query fuseAcrossQueries 共用，避免逻辑分叉。
 */
export function resolveCandidateTaintState(
  result: NovelSearchResult & {
    needs_review?: boolean
    taintReasons?: readonly string[]
    dirtySources?: readonly string[]
  },
  normalizedKey: string,
  options?: DeduplicateRetrievalOptions,
  existingEntry?: { tainted: boolean; result: AuditableRetrievalResult },
): CandidateTaintState {
  const demoteTainted = options?.demoteTainted !== false
  const taintEntry = isChapterSourceTainted(options?.taintLedger, result.path)
  const isTainted = Boolean(
    existingEntry?.tainted || result.needs_review || options?.taintedPaths?.has(normalizedKey) || taintEntry,
  )
  const taintReasons = mergeUniqueAuditStrings(
    existingEntry?.result.taintReasons,
    result.taintReasons,
    taintEntry?.taintReasons,
  )
  const dirtySources = mergeUniqueAuditStrings(
    existingEntry?.result.dirtySources,
    result.dirtySources,
    taintEntry?.dirtySources,
  )
  const effectiveWeights = resolveEffectiveSourceWeights(options?.sourceWeights)
  const baseWeight = effectiveWeights[result.type] ?? 0.8
  const weight = isTainted && demoteTainted ? baseWeight * TAINTED_RRF_WEIGHT_FACTOR : baseWeight
  const cleanResult = toPublicResult(
    isTainted
      ? {
          ...result,
          needs_review: true,
          ...(taintReasons?.length ? { taintReasons } : {}),
          ...(dirtySources?.length ? { dirtySources } : {}),
        }
      : result,
  )
  return { isTainted, taintReasons, dirtySources, baseWeight, weight, cleanResult }
}

/** 将新发现的正史污点标记与 0.1x 惩罚同步至已归并的融合候选条目。 */
export function applyTaintToFusedEntry<
  T extends {
    result: AuditableRetrievalResult
    fusionScore: number
    tainted: boolean
    perSourceBest?: Map<NovelSearchResult["type"], number>
    bestContribution?: number
  },
>(
  existing: T,
  taint: Pick<CandidateTaintState, "taintReasons" | "dirtySources">,
  demoteTainted: boolean,
): void {
  const wasTainted = existing.tainted
  const mergedReasons = mergeUniqueAuditStrings(existing.result.taintReasons, taint.taintReasons)
  const mergedDirty = mergeUniqueAuditStrings(existing.result.dirtySources, taint.dirtySources)

  existing.tainted = true
  existing.result = {
    ...existing.result,
    needs_review: true,
    ...(mergedReasons?.length ? { taintReasons: mergedReasons } : {}),
    ...(mergedDirty?.length ? { dirtySources: mergedDirty } : {}),
  }

  if (!wasTainted && demoteTainted) {
    existing.fusionScore *= TAINTED_RRF_WEIGHT_FACTOR
    if (typeof existing.bestContribution === "number") {
      existing.bestContribution *= TAINTED_RRF_WEIGHT_FACTOR
    }
    if (existing.perSourceBest) {
      for (const [src, val] of existing.perSourceBest) {
        existing.perSourceBest.set(src, val * TAINTED_RRF_WEIGHT_FACTOR)
      }
    }
  }
}

export function deduplicateResults(
  results: RankedNovelSearchResult[],
  rrfK: number = SOURCE_RRF_K_DEFAULT,
  options?: DeduplicateRetrievalOptions,
): AuditableRetrievalResult[] {
  const demoteTainted = options?.demoteTainted !== false
  const fused = new Map<string, {
    result: AuditableRetrievalResult
    fusionScore: number
    /** 单源同路径取最高 RRF 贡献（不叠加），跨源正常叠加（R2-M08）。 */
    perSourceBest: Map<NovelSearchResult["type"], number>
    bestContribution: number
    bestRelevance: number
    bestRank: number
    bestTypePriority: number
    tainted: boolean
  }>()

  for (const r of results) {
    const sourceRank = Math.max(0, r.sourceRank)
    const key = normalizeResultPath(r.path)
    const existing = fused.get(key)
    const taint = resolveCandidateTaintState(r, key, options, existing)
    const contribution = taint.weight / (rrfK + sourceRank + 1)
    const cleanResult = taint.cleanResult

    if (!existing) {
      const perSourceBest = new Map<NovelSearchResult["type"], number>([[r.type, contribution]])
      fused.set(key, {
        result: cleanResult,
        fusionScore: contribution,
        perSourceBest,
        bestContribution: contribution,
        bestRelevance: r.relevance,
        bestRank: sourceRank,
        bestTypePriority: SOURCE_TIE_PRIORITY[r.type] ?? 9,
        tainted: taint.isTainted,
      })
      continue
    }

    if (taint.isTainted) {
      applyTaintToFusedEntry(existing, taint, demoteTainted)
    }

    const prevSourceContribution = existing.perSourceBest.get(r.type)
    if (prevSourceContribution === undefined) {
      existing.perSourceBest.set(r.type, contribution)
      existing.fusionScore += contribution
    } else if (contribution > prevSourceContribution) {
      existing.perSourceBest.set(r.type, contribution)
      existing.fusionScore += contribution - prevSourceContribution
    }
    if (shouldReplaceRepresentative(existing, r, contribution)) {
      existing.result = cleanResult
      existing.bestContribution = contribution
      existing.bestRelevance = r.relevance
      existing.bestRank = sourceRank
      existing.bestTypePriority = SOURCE_TIE_PRIORITY[r.type] ?? 9
    }
  }

  const ordered = Array.from(fused.values()).sort((a, b) => {
    if (a.tainted !== b.tainted) return a.tainted ? 1 : -1
    if (b.fusionScore !== a.fusionScore) return b.fusionScore - a.fusionScore
    if (b.bestRelevance !== a.bestRelevance) return b.bestRelevance - a.bestRelevance
    if (a.bestRank !== b.bestRank) return a.bestRank - b.bestRank
    if (a.bestTypePriority !== b.bestTypePriority) return a.bestTypePriority - b.bestTypePriority
    return a.result.title.localeCompare(b.result.title)
  })

  const visible = options?.excludeTaintedFromDirectPool ? ordered.filter((item) => !item.tainted) : ordered
  return visible.map((item) => ({
    ...item.result,
    relevance: Math.round(item.fusionScore * 1_000_000) / 1_000_000,
  }))
}

/**
 * 将去重排序后的结果拆分为「前排直通注入池 (directPool)」与「污点滞留池 (taintedHoldout)」，
 * 确保 `needs_review: true` 章节不进入默认直通上下文且状态标志可审计保留。
 */
export function partitionDirectInjectionPool(
  results: readonly AuditableRetrievalResult[],
  taintLedger?: SourceTaintLedger | null,
): { directPool: AuditableRetrievalResult[]; taintedHoldout: AuditableRetrievalResult[] } {
  const directPool: AuditableRetrievalResult[] = []
  const taintedHoldout: AuditableRetrievalResult[] = []
  for (const item of results) {
    const taintEntry = isChapterSourceTainted(taintLedger, item.path)
    if (item.needs_review || taintEntry) {
      taintedHoldout.push({
        ...item,
        needs_review: true,
        ...(item.taintReasons?.length ? {} : taintEntry?.taintReasons.length ? { taintReasons: taintEntry.taintReasons } : {}),
        ...(item.dirtySources?.length ? {} : taintEntry?.dirtySources.length ? { dirtySources: taintEntry.dirtySources } : {}),
      })
    } else {
      directPool.push(item)
    }
  }
  return { directPool, taintedHoldout }
}

export function normalizeResultPath(path: string): string {
  return path.replace(/\\/g, "/").toLowerCase()
}

export function toPublicResult(
  result: NovelSearchResult & { needs_review?: boolean; taintReasons?: readonly string[]; dirtySources?: readonly string[] },
): AuditableRetrievalResult {
  return {
    type: result.type,
    path: result.path,
    title: result.title,
    snippet: result.snippet,
    relevance: result.relevance,
    ...(result.needs_review ? { needs_review: true } : {}),
    ...(result.needs_review && result.taintReasons?.length ? { taintReasons: [...result.taintReasons] } : {}),
    ...(result.needs_review && result.dirtySources?.length ? { dirtySources: [...result.dirtySources] } : {}),
  }
}

export function shouldReplaceRepresentative(
  existing: {
    bestContribution: number
    bestRelevance: number
    bestRank: number
    bestTypePriority: number
  },
  candidate: RankedNovelSearchResult,
  contribution: number,
): boolean {
  if (contribution !== existing.bestContribution) return contribution > existing.bestContribution
  if (candidate.relevance !== existing.bestRelevance) return candidate.relevance > existing.bestRelevance
  if (candidate.sourceRank !== existing.bestRank) return candidate.sourceRank < existing.bestRank
  return (SOURCE_TIE_PRIORITY[candidate.type] ?? 9) < existing.bestTypePriority
}
